(function () {
  'use strict';

  const S = globalThis.VideoAssistantShared;
  const ACTIONS = (S && S.ACTIONS) || {};

  const MAX_RAM_BLOB_BYTES = 250 * 1024 * 1024; // 250 MB fallback cap when OPFS unavailable
  const MAX_RAM_DASH_BYTES = 600 * 1024 * 1024; // 600 MB fallback cap for DASH when OPFS unavailable
  const RANGE_CHUNK_BYTES = 4 * 1024 * 1024;
  const RANGE_MAX_RETRIES = 3;
  const HLS_CONCURRENCY = 4;
  const HLS_MAX_RETRIES = 3;
  const OPFS_DIR_NAME = 'va_downloads';

  const blobRegistry = new Map(); // blobUrl -> { downloadId, opfsFileName }
  const activeTempFiles = new Set(); // opfsFileName currently being written or muxed
  let opfsDirPromise = null;

  function sendBg(msg) {
    return new Promise(function (resolve) {
      try {
        chrome.runtime.sendMessage(msg, function (res) {
          if (chrome.runtime.lastError) {
            resolve(null);
            return;
          }
          resolve(res);
        });
      } catch (err) {
        if (S) S.debugLog('offscreen', 'sendBg failed', err);
        resolve(null);
      }
    });
  }

  function parseContentRangeTotal(headerValue) {
    if (S && typeof S.parseContentRangeTotal === 'function') {
      return S.parseContentRangeTotal(headerValue);
    }
    if (!headerValue) return 0;
    const m = headerValue.match(/\/(\d+)\s*$/);
    if (!m) return 0;
    const n = parseInt(m[1], 10);
    return Number.isFinite(n) && n > 0 ? n : 0;
  }

  function swapExtension(filename, newExt) {
    if (!filename) return 'file' + newExt;
    return filename.replace(/\.[^./\\]+$/, '') + newExt;
  }

  function resolveUrl(rel, baseUrl) {
    try {
      return new URL(rel, baseUrl).href;
    } catch (_) {
      return rel;
    }
  }

  function uniqueUrls(primary, fallbacks) {
    const out = [];
    const add = function (u) {
      if (u && typeof u === 'string' && /^https?:\/\//i.test(u) && out.indexOf(u) === -1) {
        out.push(u);
      }
    };
    add(primary);
    if (Array.isArray(fallbacks)) fallbacks.forEach(add);
    return out;
  }

  function isQuotaError(err) {
    return !!(err && (err.name === 'QuotaExceededError' || /quota/i.test(String(err.message || ''))));
  }

  function formatStorageError(err, fallbackMsg) {
    if (isQuotaError(err)) {
      return '视频体积超出浏览器可用存储上限，请释放磁盘空间后重试';
    }
    if (err && err.tooLarge) {
      return '视频体积超出当前环境内存上限，请释放空间或使用录制保存';
    }
    return (err && err.message) || fallbackMsg || '下载出错';
  }

  // =========================================================================
  // Phase 4: OPFS Disk-Backed Temp Storage (with transparent RAM fallback)
  // =========================================================================
  function getOpfsDir() {
    if (opfsDirPromise) return opfsDirPromise;
    if (typeof navigator === 'undefined' || !navigator.storage || typeof navigator.storage.getDirectory !== 'function') {
      return Promise.resolve(null);
    }
    opfsDirPromise = navigator.storage.getDirectory()
      .then(function (root) {
        return root.getDirectoryHandle(OPFS_DIR_NAME, { create: true });
      })
      .catch(function (err) {
        if (S) S.debugLog('offscreen', 'OPFS unavailable, falling back to RAM', err);
        opfsDirPromise = null;
        return null;
      });
    return opfsDirPromise;
  }

  async function deleteOpfsFile(fileName) {
    if (!fileName) return;
    activeTempFiles.delete(fileName);
    const dir = await getOpfsDir();
    if (!dir) return;
    try {
      await dir.removeEntry(fileName);
    } catch (err) {
      if (err && err.name !== 'NotFoundError' && S) {
        S.debugLog('offscreen', 'deleteOpfsFile skipped', fileName, err);
      }
    }
  }

  async function gcOrphanOpfsFiles() {
    const dir = await getOpfsDir();
    if (!dir || typeof dir.entries !== 'function') return 0;
    const keep = new Set(activeTempFiles);
    blobRegistry.forEach(function (meta) {
      if (meta && meta.opfsFileName) keep.add(meta.opfsFileName);
    });
    const toRemove = [];
    try {
      for await (const entry of dir.entries()) {
        const name = entry[0];
        if (!keep.has(name)) toRemove.push(name);
      }
    } catch (err) {
      if (S) S.debugLog('offscreen', 'gcOrphanOpfsFiles scan failed', err);
      return 0;
    }
    for (let i = 0; i < toRemove.length; i++) {
      await deleteOpfsFile(toRemove[i]);
    }
    return toRemove.length;
  }

  async function createTempSink(fileName, maxRamBytes, preferOpfs) {
    const safeName = String(fileName || ('va_' + Date.now())).replace(/[^a-zA-Z0-9._-]/g, '_');
    const dir = preferOpfs !== false ? await getOpfsDir() : null;
    if (dir) {
      try {
        const handle = await dir.getFileHandle(safeName, { create: true });
        if (typeof handle.createWritable === 'function') {
          const writable = await handle.createWritable({ keepExistingData: false });
          activeTempFiles.add(safeName);
          let bytes = 0;
          let closed = false;
          return {
            isOpfs: true,
            opfsFileName: safeName,
            handle: handle,
            writable: writable,
            getSize: function () { return bytes; },
            write: async function (u8) {
              if (!u8 || !u8.byteLength) return;
              await writable.write(u8);
              bytes += u8.byteLength;
            },
            finalize: async function (mimeType) {
              if (!closed) {
                closed = true;
                await writable.close();
              }
              const file = await handle.getFile();
              void mimeType;
              return { blob: file, opfsFileName: safeName, isOpfs: true, size: file.size };
            },
            abort: async function () {
              if (!closed) {
                closed = true;
                try { await writable.abort(); } catch (_) { /* ignore */ }
              }
              await deleteOpfsFile(safeName);
            }
          };
        }
      } catch (err) {
        if (S) S.debugLog('offscreen', 'OPFS sink fallback to RAM', safeName, err);
      }
    }

    // Transparent RAM fallback
    let chunks = [];
    let bytes = 0;
    return {
      isOpfs: false,
      opfsFileName: '',
      getSize: function () { return bytes; },
      write: async function (u8) {
        if (!u8 || !u8.byteLength) return;
        if (maxRamBytes > 0 && bytes + u8.byteLength > maxRamBytes) {
          const err = new Error('TOO_LARGE');
          err.tooLarge = true;
          throw err;
        }
        chunks.push(u8);
        bytes += u8.byteLength;
      },
      finalize: async function (mimeType) {
        const blob = new Blob(chunks, { type: mimeType || 'application/octet-stream' });
        chunks = [];
        return { blob: blob, opfsFileName: '', isOpfs: false, size: blob.size };
      },
      abort: async function () {
        chunks = [];
        bytes = 0;
      }
    };
  }

  // Bug #11b fix: safely read leading bytes across multiple small stream chunks
  function readHeadBytes(chunks, maxCount) {
    const out = new Uint8Array(maxCount);
    let pos = 0;
    for (let i = 0; i < chunks.length && pos < maxCount; i++) {
      const c = chunks[i];
      if (!c || !c.byteLength) continue;
      const take = Math.min(c.byteLength, maxCount - pos);
      out.set(c.subarray(0, take), pos);
      pos += take;
    }
    return out.subarray(0, pos);
  }

  function detectImageMimeFromBytes(u8) {
    if (!u8 || u8.byteLength < 12) return '';
    if (u8[0] === 0x89 && u8[1] === 0x50 && u8[2] === 0x4e && u8[3] === 0x47) return 'image/png';
    if (u8[0] === 0xff && u8[1] === 0xd8 && u8[2] === 0xff) return 'image/jpeg';
    if (u8[0] === 0x47 && u8[1] === 0x49 && u8[2] === 0x46 && u8[3] === 0x38) return 'image/gif';
    if (
      u8[0] === 0x52 && u8[1] === 0x49 && u8[2] === 0x46 && u8[3] === 0x46 &&
      u8[8] === 0x57 && u8[9] === 0x45 && u8[10] === 0x42 && u8[11] === 0x50
    ) {
      return 'image/webp';
    }
    return '';
  }

  function mimeToImageExt(mime) {
    const m = (mime || '').toLowerCase();
    if (m.includes('png')) return '.png';
    if (m.includes('webp')) return '.webp';
    if (m.includes('gif')) return '.gif';
    return '.jpg';
  }

  async function convertWebpBlobToPng(blob) {
    const bitmap = await createImageBitmap(blob);
    try {
      const canvas = document.createElement('canvas');
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(bitmap, 0, 0);
      return await new Promise(function (resolve, reject) {
        canvas.toBlob(function (b) {
          if (b) resolve(b);
          else reject(new Error('PNG 转换失败'));
        }, 'image/png');
      });
    } finally {
      if (bitmap && typeof bitmap.close === 'function') bitmap.close();
    }
  }

  async function fetchWithRefererFallback(url, referers, downloadId, extraHeaders, signal) {
    const refList = Array.isArray(referers) && referers.length ? referers : [''];
    let lastStatus = 0;

    for (let i = 0; i < refList.length; i++) {
      await sendBg({
        action: ACTIONS.OFFSCREEN_UPDATE_REFERER || 'OFFSCREEN_UPDATE_REFERER',
        downloadId: downloadId,
        referer: refList[i]
      });
      const opts = {
        method: 'GET',
        credentials: 'include',
        headers: extraHeaders || {}
      };
      if (signal) opts.signal = signal;
      const resp = await fetch(url, opts);
      if (resp.ok || resp.status === 206) return resp;
      lastStatus = resp.status;
      if (resp.status !== 401 && resp.status !== 403) break;
    }
    throw new Error('HTTP ' + lastStatus);
  }

  function isInvalidMediaContentType(ct) {
    if (!ct) return false;
    const lower = ct.toLowerCase();
    return lower.includes('text/html') || lower.includes('application/json');
  }

  // Bug #11a fix: streaming write + 206 multi-range maxBytes check + per-range retry
  async function streamResponseIntoSink(resp, url, referers, downloadId, sink, maxRamBytes, onProgress, signal) {
    const contentRange = resp.headers.get('content-range');
    const contentLength = parseInt(resp.headers.get('content-length'), 10) || 0;
    const totalFromRange = parseContentRangeTotal(contentRange);
    const totalSize = totalFromRange || contentLength || 0;
    const enforceMaxBytes = !sink.isOpfs && maxRamBytes > 0 ? maxRamBytes : 0;

    if (enforceMaxBytes > 0 && totalSize > enforceMaxBytes) {
      try {
        if (resp.body && resp.body.cancel) await resp.body.cancel();
      } catch (_) { /* ignore */ }
      const err = new Error('TOO_LARGE');
      err.tooLarge = true;
      throw err;
    }

    let loaded = 0;
    const reader = resp.body ? resp.body.getReader() : null;
    if (reader) {
      while (true) {
        if (signal && signal.aborted) throw new Error('下载已取消');
        const res = await reader.read();
        if (res.done) break;
        if (enforceMaxBytes > 0 && loaded + res.value.byteLength > enforceMaxBytes) {
          await reader.cancel();
          const err = new Error('TOO_LARGE');
          err.tooLarge = true;
          throw err;
        }
        await sink.write(res.value);
        loaded += res.value.byteLength;
        if (onProgress) onProgress(loaded, totalSize);
      }
    } else {
      const buf = new Uint8Array(await resp.arrayBuffer());
      if (enforceMaxBytes > 0 && buf.byteLength > enforceMaxBytes) {
        const err = new Error('TOO_LARGE');
        err.tooLarge = true;
        throw err;
      }
      await sink.write(buf);
      loaded = buf.byteLength;
      if (onProgress) onProgress(loaded, totalSize || loaded);
    }

    if (resp.status === 206 && totalFromRange > 0 && loaded < totalFromRange) {
      while (loaded < totalFromRange) {
        if (signal && signal.aborted) throw new Error('下载已取消');
        const end = Math.min(loaded + RANGE_CHUNK_BYTES - 1, totalFromRange - 1);
        const rangeHeader = { Range: 'bytes=' + loaded + '-' + end };
        let rangeBuf = null;
        let lastRangeErr = null;

        for (let attempt = 0; attempt < RANGE_MAX_RETRIES; attempt++) {
          try {
            const rangeResp = await fetchWithRefererFallback(url, referers, downloadId, rangeHeader, signal);
            if (rangeResp.status !== 206 && !rangeResp.ok) {
              throw new Error('HTTP ' + rangeResp.status);
            }
            rangeBuf = new Uint8Array(await rangeResp.arrayBuffer());
            break;
          } catch (err) {
            if (signal && signal.aborted) throw err;
            lastRangeErr = err;
            await new Promise(function (resolve) { setTimeout(resolve, 250 * (attempt + 1)); });
          }
        }
        if (!rangeBuf) {
          throw new Error('分段拉取失败（' + ((lastRangeErr && lastRangeErr.message) || '未知错误') + '）');
        }
        if (rangeBuf.byteLength === 0) break;
        if (enforceMaxBytes > 0 && loaded + rangeBuf.byteLength > enforceMaxBytes) {
          const err = new Error('TOO_LARGE');
          err.tooLarge = true;
          throw err;
        }
        await sink.write(rangeBuf);
        loaded += rangeBuf.byteLength;
        if (onProgress) onProgress(loaded, totalFromRange);
      }
    }

    return { loaded: loaded, totalSize: totalSize };
  }

  async function downloadUrlsToSink(urls, referers, downloadId, tempName, maxRamBytes, onProgress, signal) {
    let lastErr = null;
    for (let i = 0; i < urls.length; i++) {
      const url = urls[i];
      const sink = await createTempSink(tempName, maxRamBytes, true);
      try {
        const resp = await fetchWithRefererFallback(url, referers, downloadId, null, signal);
        const ct = (resp.headers.get('content-type') || '').toLowerCase();
        if (isInvalidMediaContentType(ct)) throw new Error('服务器返回了非媒体内容');
        const res = await streamResponseIntoSink(resp, url, referers, downloadId, sink, maxRamBytes, onProgress, signal);
        if (res.loaded === 0) throw new Error('下载内容为空');
        const finalized = await sink.finalize(ct && !ct.includes('octet-stream') ? ct.split(';')[0] : 'video/mp4');
        return { finalized: finalized, url: url, ct: ct };
      } catch (err) {
        await sink.abort();
        if (err && (err.tooLarge || isQuotaError(err))) throw err;
        lastErr = err;
      }
    }
    throw lastErr || new Error('轨道下载失败');
  }

  // =========================================================================
  // DASH Lossless MP4 Remuxing (OPFS streaming or RAM fallback)
  // =========================================================================
  async function downloadDashMux(ctx) {
    const { downloadId, itemId, tabId, url, videoFallbackUrls, audioUrl, audioFallbackUrls, referers, filename } = ctx;
    const muxer = globalThis.VideoAssistantMp4Muxer;
    if (!muxer || typeof muxer.muxFmp4Tracks !== 'function') {
      throw new Error('MP4 合成引擎未加载');
    }
    if (!audioUrl) {
      throw new Error('缺少伴音轨地址，请刷新页面后重新播放');
    }

    let lastReportTs = 0;
    const report = function (percent, loaded, total, message, force) {
      const now = Date.now();
      if (!force && now - lastReportTs < 180) return;
      lastReportTs = now;
      sendBg({
        action: ACTIONS.OFFSCREEN_PROGRESS || 'OFFSCREEN_PROGRESS',
        downloadId: downloadId,
        itemId: itemId,
        tabId: tabId,
        percent: percent,
        loaded: loaded,
        total: total,
        message: message
      });
    };

    const videoUrls = uniqueUrls(url, videoFallbackUrls);
    const audioUrls = uniqueUrls(audioUrl, audioFallbackUrls);
    const vTempName = downloadId + '_v.m4s';
    const aTempName = downloadId + '_a.m4s';
    const outTempName = downloadId + '_out.mp4';
    let vFile = null;
    let aFile = null;
    let outSink = null;

    try {
      report(2, 0, 0, '准备下载视频轨...', true);
      const vRes = await downloadUrlsToSink(
        videoUrls,
        referers,
        downloadId,
        vTempName,
        MAX_RAM_DASH_BYTES,
        function (loaded, total) {
          const pct = total > 0 ? Math.min(68, Math.round((loaded / total) * 68)) : 28;
          report(pct, loaded, total, '下载视频轨 ' + (total > 0 ? Math.round((loaded / total) * 100) + '%' : ''), false);
        }
      );
      vFile = vRes.finalized;

      report(68, vFile.size, 0, '正在下载音频轨...', true);
      const maxAudioRam = vFile.isOpfs ? 0 : Math.max(20 * 1024 * 1024, MAX_RAM_DASH_BYTES - vFile.size);
      const aRes = await downloadUrlsToSink(
        audioUrls,
        referers,
        downloadId,
        aTempName,
        maxAudioRam,
        function (loaded, total) {
          const pct = total > 0 ? 68 + Math.min(18, Math.round((loaded / total) * 18)) : 78;
          report(pct, vFile.size + loaded, 0, '下载音频轨 ' + (total > 0 ? Math.round((loaded / total) * 100) + '%' : ''), false);
        }
      );
      aFile = aRes.finalized;

      report(88, vFile.size + aFile.size, vFile.size + aFile.size, '正在流式无损合成 MP4...', true);

      let finalBlob;
      let finalOpfsName = '';
      if (vFile.isOpfs && aFile.isOpfs && typeof muxer.muxFmp4BlobsToWritable === 'function') {
        outSink = await createTempSink(outTempName, 0, true);
        if (outSink.isOpfs) {
          await muxer.muxFmp4BlobsToWritable(
            vFile.blob,
            aFile.blob,
            outSink.writable,
            function (written, total) {
              const pct = total > 0 ? 88 + Math.min(10, Math.round((written / total) * 10)) : 94;
              report(pct, written, total, '正在无损合成 MP4 ' + (total > 0 ? Math.round((written / total) * 100) + '%' : ''), false);
            }
          );
          const outFin = await outSink.finalize('video/mp4');
          outSink = null;
          finalBlob = outFin.blob;
          finalOpfsName = outFin.opfsFileName;
        }
      }

      if (!finalBlob) {
        const videoU8 = new Uint8Array(await vFile.blob.arrayBuffer());
        const audioU8 = new Uint8Array(await aFile.blob.arrayBuffer());
        finalBlob = muxer.muxFmp4Tracks(videoU8, audioU8);
      }

      const outFilename = swapExtension(filename, '.mp4');
      const blobUrl = URL.createObjectURL(finalBlob);
      blobRegistry.set(blobUrl, { downloadId: downloadId, opfsFileName: finalOpfsName });
      if (finalOpfsName) activeTempFiles.delete(finalOpfsName);

      report(99, finalBlob.size, finalBlob.size, '正在保存 MP4...', true);
      sendBg({
        action: ACTIONS.OFFSCREEN_BLOB_READY || 'OFFSCREEN_BLOB_READY',
        downloadId: downloadId,
        itemId: itemId,
        tabId: tabId,
        blobUrl: blobUrl,
        opfsFileName: finalOpfsName,
        filename: outFilename
      });
    } catch (err) {
      if (outSink) await outSink.abort();
      // Bug #10 fix: never expose raw 'TOO_LARGE' English error code
      throw new Error(formatStorageError(err, '音视频合成失败'));
    } finally {
      if (vFile && vFile.opfsFileName) await deleteOpfsFile(vFile.opfsFileName);
      if (aFile && aFile.opfsFileName) await deleteOpfsFile(aFile.opfsFileName);
    }
  }

  // =========================================================================
  // Progressive Video (OPFS streaming) & Original Images (multi-chunk sniff)
  // =========================================================================
  async function downloadProgressive(ctx) {
    const { downloadId, itemId, tabId, url, fallbackUrls, mediaType, referers, filename, convertWebpToPng } = ctx;
    const isImage = mediaType === 'image';
    const candidates = uniqueUrls(url, fallbackUrls);
    let lastReportTs = 0;

    const reportProgress = function (loaded, total, message, force) {
      const now = Date.now();
      if (!force && now - lastReportTs < 200) return;
      lastReportTs = now;
      const percent = total > 0 ? Math.min(99, Math.round((loaded / total) * 100)) : 0;
      sendBg({
        action: ACTIONS.OFFSCREEN_PROGRESS || 'OFFSCREEN_PROGRESS',
        downloadId: downloadId,
        itemId: itemId,
        tabId: tabId,
        percent: percent,
        loaded: loaded,
        total: total,
        message: message || (total > 0 ? ('下载中 ' + percent + '%') : '下载中...')
      });
    };

    let lastErr = null;
    for (let i = 0; i < candidates.length; i++) {
      const candUrl = candidates[i];
      try {
        if (isImage) {
          const resp = await fetchWithRefererFallback(candUrl, referers, downloadId);
          const ct = (resp.headers.get('content-type') || '').toLowerCase();
          if (isInvalidMediaContentType(ct)) throw new Error('服务器返回了非媒体内容');

          const chunks = [];
          const sink = {
            isOpfs: false,
            write: async function (u8) { chunks.push(u8); }
          };
          const res = await streamResponseIntoSink(
            resp, candUrl, referers, downloadId, sink, MAX_RAM_BLOB_BYTES,
            function (loaded, total) { reportProgress(loaded, total, null, false); }
          );
          if (res.loaded === 0) throw new Error('下载到的文件为空');

          // Bug #11b fix: inspect leading 12 bytes across chunk boundaries
          const headBytes = readHeadBytes(chunks, 12);
          const sniffMime = detectImageMimeFromBytes(headBytes);
          const actualMime = sniffMime || (ct.startsWith('image/') ? ct.split(';')[0] : '');
          if (!actualMime) throw new Error('返回的不是有效图片文件');

          let finalFilename = filename;
          let finalBlob;
          const rawBlob = new Blob(chunks, { type: actualMime });
          if (actualMime === 'image/webp' && convertWebpToPng !== false) {
            try {
              finalBlob = await convertWebpBlobToPng(rawBlob);
              finalFilename = swapExtension(filename, '.png');
            } catch (err) {
              if (S) S.debugLog('offscreen', 'WebP->PNG fallback to WebP', err);
              finalBlob = rawBlob;
              finalFilename = swapExtension(filename, '.webp');
            }
          } else {
            finalBlob = rawBlob;
            finalFilename = swapExtension(filename, mimeToImageExt(actualMime));
          }

          const blobUrl = URL.createObjectURL(finalBlob);
          blobRegistry.set(blobUrl, { downloadId: downloadId, opfsFileName: '' });
          reportProgress(res.loaded, res.totalSize || res.loaded, '正在保存文件...', true);
          sendBg({
            action: ACTIONS.OFFSCREEN_BLOB_READY || 'OFFSCREEN_BLOB_READY',
            downloadId: downloadId,
            itemId: itemId,
            tabId: tabId,
            blobUrl: blobUrl,
            opfsFileName: '',
            filename: finalFilename
          });
          return;
        }

        // Video: stream directly to OPFS temp file (no 250 MB cap when OPFS active)
        const tempName = downloadId + '_p.mp4';
        const res = await downloadUrlsToSink(
          [candUrl],
          referers,
          downloadId,
          tempName,
          MAX_RAM_BLOB_BYTES,
          function (loaded, total) { reportProgress(loaded, total, null, false); }
        );
        const fin = res.finalized;
        const blobUrl = URL.createObjectURL(fin.blob);
        blobRegistry.set(blobUrl, { downloadId: downloadId, opfsFileName: fin.opfsFileName });
        if (fin.opfsFileName) activeTempFiles.delete(fin.opfsFileName);
        reportProgress(fin.size, fin.size, '正在保存文件...', true);
        sendBg({
          action: ACTIONS.OFFSCREEN_BLOB_READY || 'OFFSCREEN_BLOB_READY',
          downloadId: downloadId,
          itemId: itemId,
          tabId: tabId,
          blobUrl: blobUrl,
          opfsFileName: fin.opfsFileName,
          filename: filename
        });
        return;
      } catch (err) {
        if (err && err.tooLarge) {
          sendBg({
            action: ACTIONS.OFFSCREEN_FALLBACK_DIRECT || 'OFFSCREEN_FALLBACK_DIRECT',
            downloadId: downloadId,
            itemId: itemId,
            tabId: tabId,
            url: candUrl,
            filename: filename
          });
          return;
        }
        if (isQuotaError(err)) {
          throw new Error(formatStorageError(err));
        }
        lastErr = err;
      }
    }

    throw new Error(
      '下载失败（' + ((lastErr && lastErr.message) || '未知错误') + '），链接可能已过期，请重新打开或播放后再试'
    );
  }

  // =========================================================================
  // HLS / M3U8 Parser & AES-128 Merger (OPFS ordered flush + AbortController)
  // =========================================================================
  function parseAttrs(line) {
    const attrs = {};
    const re = /([A-Z0-9-]+)=("([^"]*)"|[^,]*)/g;
    let m;
    while ((m = re.exec(line)) !== null) {
      attrs[m[1]] = m[3] !== undefined ? m[3] : m[2];
    }
    return attrs;
  }

  function hexToBytes(hex) {
    const clean = hex.replace(/^0x/i, '').padStart(32, '0');
    const out = new Uint8Array(16);
    for (let i = 0; i < 16; i++) {
      out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16) || 0;
    }
    return out;
  }

  function sequenceToIv(seq) {
    const iv = new Uint8Array(16);
    let n = seq;
    for (let i = 15; i >= 0 && n > 0; i--) {
      iv[i] = n & 0xff;
      n = Math.floor(n / 256);
    }
    return iv;
  }

  // '<length>[@<offset>]'; without an offset the range continues after the previous one
  function parseByteRange(text, prevEnd) {
    const m = String(text || '').trim().match(/^(\d+)(?:@(\d+))?/);
    if (!m) return null;
    const start = m[2] !== undefined ? parseInt(m[2], 10) : prevEnd;
    return { start: start, end: start + parseInt(m[1], 10) };
  }

  async function fetchHlsBytes(url, range, signal) {
    const opts = {
      credentials: 'include',
      headers: range ? { Range: 'bytes=' + range.start + '-' + (range.end - 1) } : {}
    };
    if (signal) opts.signal = signal;
    const r = await fetch(url, opts);
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const data = await r.arrayBuffer();
    // Servers that ignore Range reply 200 with the full file
    return range && r.status !== 206 ? data.slice(range.start, range.end) : data;
  }

  async function parseM3u8Playlist(playlistText, baseUrl, referers, downloadId, signal) {
    const lines = playlistText.split(/\r?\n/).map(function (l) { return l.trim(); }).filter(Boolean);

    if (playlistText.includes('#EXT-X-STREAM-INF')) {
      let bestUrl = '';
      let bestBw = -1;
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].startsWith('#EXT-X-STREAM-INF')) {
          const attrs = parseAttrs(lines[i]);
          const bw = parseInt(attrs.BANDWIDTH, 10) || 0;
          const next = lines[i + 1];
          if (next && !next.startsWith('#') && bw >= bestBw) {
            bestBw = bw;
            bestUrl = resolveUrl(next, baseUrl);
          }
        }
      }
      if (!bestUrl) throw new Error('M3U8 主播放列表解析失败');
      const subResp = await fetchWithRefererFallback(bestUrl, referers, downloadId, null, signal);
      const subText = await subResp.text();
      return parseM3u8Playlist(subText, bestUrl, referers, downloadId, signal);
    }

    let mediaSequence = 0;
    let currentKey = null;
    let mapUrl = null;
    let mapRange = null;
    let pendingRange = '';
    const rangeEnds = new Map(); // url -> end of its previous byte range
    const segments = [];

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
        mediaSequence = parseInt(line.split(':')[1], 10) || 0;
      } else if (line.startsWith('#EXT-X-KEY:')) {
        const attrs = parseAttrs(line.slice('#EXT-X-KEY:'.length));
        if (attrs.METHOD === 'NONE') {
          currentKey = null;
        } else if (attrs.METHOD === 'AES-128' && attrs.URI) {
          currentKey = {
            method: 'AES-128',
            uri: resolveUrl(attrs.URI, baseUrl),
            iv: attrs.IV ? hexToBytes(attrs.IV) : null
          };
        } else {
          currentKey = { method: attrs.METHOD || 'UNKNOWN' };
        }
      } else if (line.startsWith('#EXT-X-MAP:')) {
        const attrs = parseAttrs(line.slice('#EXT-X-MAP:'.length));
        if (attrs.URI) {
          mapUrl = resolveUrl(attrs.URI, baseUrl);
          mapRange = attrs.BYTERANGE ? parseByteRange(attrs.BYTERANGE, 0) : null;
        }
      } else if (line.startsWith('#EXT-X-BYTERANGE:')) {
        pendingRange = line.slice('#EXT-X-BYTERANGE:'.length);
      } else if (!line.startsWith('#')) {
        const seq = mediaSequence + segments.length;
        const segUrl = resolveUrl(line, baseUrl);
        const range = pendingRange ? parseByteRange(pendingRange, rangeEnds.get(segUrl) || 0) : null;
        pendingRange = '';
        if (range) rangeEnds.set(segUrl, range.end);
        segments.push({
          url: segUrl,
          range: range,
          seq: seq,
          key: currentKey ? Object.assign({}, currentKey) : null
        });
      }
    }

    return { segments: segments, mapUrl: mapUrl, mapRange: mapRange };
  }

  async function downloadHls(ctx) {
    const { downloadId, itemId, tabId, url, referers, filename } = ctx;
    // Bug #11c fix: AbortController cancels all sibling workers immediately on failure/limit
    const abortController = new AbortController();
    const signal = abortController.signal;

    const plResp = await fetchWithRefererFallback(url, referers, downloadId, null, signal);
    const plText = await plResp.text();
    const parsed = await parseM3u8Playlist(plText, url, referers, downloadId, signal);
    if (!parsed.segments.length) throw new Error('未在 M3U8 中找到可下载的视频分片');

    const isFmp4 = !!parsed.mapUrl;
    const outExt = isFmp4 ? '.mp4' : '.ts';
    const outMime = isFmp4 ? 'video/mp4' : 'video/mp2t';
    const outFilename = swapExtension(filename, outExt);
    const sink = await createTempSink(downloadId + '_hls' + outExt, MAX_RAM_BLOB_BYTES, true);

    const keyCache = new Map();
    const getCryptoKey = async function (uri) {
      if (keyCache.has(uri)) return keyCache.get(uri);
      const r = await fetch(uri, { credentials: 'include', signal: signal });
      if (!r.ok) throw new Error('无法获取 M3U8 解密密钥');
      const rawKey = await r.arrayBuffer();
      const cryptoKey = await crypto.subtle.importKey('raw', rawKey, { name: 'AES-CBC' }, false, ['decrypt']);
      keyCache.set(uri, cryptoKey);
      return cryptoKey;
    };

    try {
      let totalBytes = 0;
      if (parsed.mapUrl) {
        const initBuf = new Uint8Array(await fetchHlsBytes(parsed.mapUrl, parsed.mapRange, signal));
        await sink.write(initBuf);
        totalBytes += initBuf.byteLength;
      }

      const readySegments = new Map();
      let nextFlushIdx = 0;
      let flushChain = Promise.resolve();
      let completed = 0;
      let nextIdx = 0;
      let fatalErr = null;

      const scheduleOrderedFlush = function () {
        flushChain = flushChain.then(async function () {
          while (readySegments.has(nextFlushIdx)) {
            const buf = readySegments.get(nextFlushIdx);
            readySegments.delete(nextFlushIdx);
            nextFlushIdx++;
            if (buf) await sink.write(buf);
          }
        });
        return flushChain;
      };

      const fetchSegmentWithRetry = async function (seg) {
        if (seg.key && seg.key.method && seg.key.method !== 'AES-128') {
          throw new Error('暂不支持的加密方式：' + seg.key.method + '，请使用底部录制功能');
        }
        let lastErr = null;
        for (let attempt = 0; attempt < HLS_MAX_RETRIES; attempt++) {
          if (signal.aborted) throw fatalErr || new Error('下载已中止');
          try {
            let data = await fetchHlsBytes(seg.url, seg.range, signal);
            if (seg.key && seg.key.method === 'AES-128') {
              const cryptoKey = await getCryptoKey(seg.key.uri);
              const iv = seg.key.iv || sequenceToIv(seg.seq);
              data = await crypto.subtle.decrypt({ name: 'AES-CBC', iv: iv }, cryptoKey, data);
            }
            return new Uint8Array(data);
          } catch (err) {
            if (signal.aborted) throw fatalErr || err;
            lastErr = err;
            await new Promise(function (resolve) { setTimeout(resolve, 300 * (attempt + 1)); });
          }
        }
        throw lastErr || new Error('分片下载失败');
      };

      const worker = async function () {
        while (!fatalErr && nextIdx < parsed.segments.length) {
          const idx = nextIdx++;
          try {
            const buf = await fetchSegmentWithRetry(parsed.segments[idx]);
            if (fatalErr) return;
            totalBytes += buf.byteLength;
            if (!sink.isOpfs && totalBytes > MAX_RAM_BLOB_BYTES) {
              throw new Error('视频流超过 250MB 内存合并上限，请使用底部录制保存');
            }
            readySegments.set(idx, buf);
            await scheduleOrderedFlush();
            completed++;
            const percent = Math.min(99, Math.round((completed / parsed.segments.length) * 100));
            sendBg({
              action: ACTIONS.OFFSCREEN_PROGRESS || 'OFFSCREEN_PROGRESS',
              downloadId: downloadId,
              itemId: itemId,
              tabId: tabId,
              percent: percent,
              loaded: totalBytes,
              total: 0,
              message: '分片 ' + completed + '/' + parsed.segments.length
            });
          } catch (err) {
            if (!fatalErr) {
              fatalErr = err;
              abortController.abort();
            }
            throw err;
          }
        }
      };

      const workers = [];
      for (let w = 0; w < Math.min(HLS_CONCURRENCY, parsed.segments.length); w++) {
        workers.push(worker());
      }
      await Promise.all(workers);
      await flushChain;

      const fin = await sink.finalize(outMime);
      const blobUrl = URL.createObjectURL(fin.blob);
      blobRegistry.set(blobUrl, { downloadId: downloadId, opfsFileName: fin.opfsFileName });
      if (fin.opfsFileName) activeTempFiles.delete(fin.opfsFileName);

      sendBg({
        action: ACTIONS.OFFSCREEN_BLOB_READY || 'OFFSCREEN_BLOB_READY',
        downloadId: downloadId,
        itemId: itemId,
        tabId: tabId,
        blobUrl: blobUrl,
        opfsFileName: fin.opfsFileName,
        filename: outFilename
      });
    } catch (err) {
      abortController.abort();
      await sink.abort();
      throw new Error(formatStorageError(err, 'M3U8 下载失败'));
    }
  }

  chrome.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
    if (!msg || msg.target !== 'offscreen') return false;

    if (msg.action === (ACTIONS.OFFSCREEN_REVOKE_BLOB || 'OFFSCREEN_REVOKE_BLOB')) {
      const reg = msg.blobUrl ? blobRegistry.get(msg.blobUrl) : null;
      const opfsName = msg.opfsFileName || (reg && reg.opfsFileName) || '';
      if (msg.blobUrl) {
        try { URL.revokeObjectURL(msg.blobUrl); } catch (_) { /* ignore */ }
        blobRegistry.delete(msg.blobUrl);
      }
      if (opfsName) {
        deleteOpfsFile(opfsName).then(function () { sendResponse({ ok: true }); });
        return true;
      }
      sendResponse({ ok: true });
      return false;
    }

    if (msg.action === (ACTIONS.OFFSCREEN_GC_OPFS || 'OFFSCREEN_GC_OPFS')) {
      gcOrphanOpfsFiles().then(function (removed) {
        sendResponse({ ok: true, removed: removed });
      });
      return true;
    }

    if (msg.action === (ACTIONS.OFFSCREEN_DOWNLOAD || 'OFFSCREEN_DOWNLOAD')) {
      sendResponse({ ok: true });
      let runner;
      if (msg.mediaType === 'dash') runner = downloadDashMux(msg);
      else if (msg.mediaType === 'm3u8') runner = downloadHls(msg);
      else runner = downloadProgressive(msg);

      runner.catch(function (err) {
        sendBg({
          action: ACTIONS.OFFSCREEN_ERROR || 'OFFSCREEN_ERROR',
          downloadId: msg.downloadId,
          itemId: msg.itemId,
          tabId: msg.tabId,
          message: formatStorageError(err, '下载出错')
        });
      });
      return false;
    }

    return false;
  });

  // Sweep any orphaned OPFS temp files left over from an abnormal browser shutdown
  gcOrphanOpfsFiles();
})();
