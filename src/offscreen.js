(function () {
  'use strict';

  const MAX_BLOB_BYTES = 250 * 1024 * 1024; // 250 MB safety cap for single progressive/HLS file
  const MAX_DASH_BYTES = 600 * 1024 * 1024; // 600 MB safety cap for combined DASH tracks (Bilibili & Douyin long videos)
  const RANGE_CHUNK_BYTES = 4 * 1024 * 1024;
  const HLS_CONCURRENCY = 4;
  const HLS_MAX_RETRIES = 3;

  const blobRegistry = new Map();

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
      } catch (_) {
        resolve(null);
      }
    });
  }

  const parseContentRangeTotal = globalThis.DyCompassShared.parseContentRangeTotal;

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
    if (Array.isArray(fallbacks)) {
      fallbacks.forEach(add);
    }
    return out;
  }

  function concatUint8Arrays(chunks, totalLength) {
    const merged = new Uint8Array(totalLength);
    let offset = 0;
    for (let i = 0; i < chunks.length; i++) {
      merged.set(chunks[i], offset);
      offset += chunks[i].byteLength;
    }
    return merged;
  }

  function detectImageMimeFromBytes(u8) {
    if (!u8 || u8.byteLength < 12) return '';
    // PNG: 89 50 4E 47
    if (u8[0] === 0x89 && u8[1] === 0x50 && u8[2] === 0x4e && u8[3] === 0x47) return 'image/png';
    // JPEG: FF D8 FF
    if (u8[0] === 0xff && u8[1] === 0xd8 && u8[2] === 0xff) return 'image/jpeg';
    // GIF: 47 49 46 38
    if (u8[0] === 0x47 && u8[1] === 0x49 && u8[2] === 0x46 && u8[3] === 0x38) return 'image/gif';
    // WebP: RIFF....WEBP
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
      const pngBlob = await new Promise(function (resolve, reject) {
        canvas.toBlob(function (b) {
          if (b) resolve(b);
          else reject(new Error('PNG 转换失败'));
        }, 'image/png');
      });
      return pngBlob;
    } finally {
      if (bitmap && typeof bitmap.close === 'function') bitmap.close();
    }
  }

  async function fetchWithRefererFallback(url, referers, downloadId, extraHeaders) {
    const refList = Array.isArray(referers) && referers.length ? referers : [''];
    let lastStatus = 0;

    for (let i = 0; i < refList.length; i++) {
      await sendBg({
        action: 'OFFSCREEN_UPDATE_REFERER',
        downloadId: downloadId,
        referer: refList[i]
      });
      const resp = await fetch(url, {
        method: 'GET',
        credentials: 'include',
        headers: extraHeaders || {}
      });
      if (resp.ok || resp.status === 206) {
        return resp;
      }
      lastStatus = resp.status;
      if (resp.status !== 401 && resp.status !== 403) {
        break;
      }
    }
    throw new Error('HTTP ' + lastStatus);
  }

  function isInvalidMediaContentType(ct) {
    if (!ct) return false;
    const lower = ct.toLowerCase();
    return lower.includes('text/html') || lower.includes('application/json');
  }

  async function fetchResponseChunks(resp, url, maxBytes, onProgress) {
    const contentRange = resp.headers.get('content-range');
    const contentLength = parseInt(resp.headers.get('content-length'), 10) || 0;
    const totalFromRange = parseContentRangeTotal(contentRange);
    const totalSize = totalFromRange || contentLength || 0;

    if (totalSize > maxBytes) {
      try {
        if (resp.body && resp.body.cancel) await resp.body.cancel();
      } catch (_) {}
      const err = new Error('TOO_LARGE');
      err.tooLarge = true;
      throw err;
    }

    const chunks = [];
    let loaded = 0;
    const reader = resp.body ? resp.body.getReader() : null;
    if (reader) {
      while (true) {
        const res = await reader.read();
        if (res.done) break;
        chunks.push(res.value);
        loaded += res.value.byteLength;
        if (loaded > maxBytes) {
          await reader.cancel();
          const err = new Error('TOO_LARGE');
          err.tooLarge = true;
          throw err;
        }
        if (onProgress) onProgress(loaded, totalSize);
      }
    } else {
      const buf = new Uint8Array(await resp.arrayBuffer());
      chunks.push(buf);
      loaded = buf.byteLength;
      if (onProgress) onProgress(loaded, totalSize || loaded);
    }

    // Automatic 206 multi-range assembly
    if (resp.status === 206 && totalFromRange > 0 && loaded < totalFromRange) {
      while (loaded < totalFromRange) {
        const end = Math.min(loaded + RANGE_CHUNK_BYTES - 1, totalFromRange - 1);
        const rangeResp = await fetch(url, {
          method: 'GET',
          credentials: 'include',
          headers: { Range: 'bytes=' + loaded + '-' + end }
        });
        if (rangeResp.status !== 206 && !rangeResp.ok) {
          throw new Error('分段拉取失败（HTTP ' + rangeResp.status + '）');
        }
        const buf = new Uint8Array(await rangeResp.arrayBuffer());
        if (buf.byteLength === 0) break;
        chunks.push(buf);
        loaded += buf.byteLength;
        if (onProgress) onProgress(loaded, totalFromRange);
      }
    }

    return { chunks: chunks, loaded: loaded, totalSize: totalSize };
  }

  async function fetchStreamToUint8Array(urls, referers, downloadId, maxBytes, onProgress) {
    let lastErr = null;
    for (let i = 0; i < urls.length; i++) {
      const url = urls[i];
      try {
        const resp = await fetchWithRefererFallback(url, referers, downloadId);
        const ct = (resp.headers.get('content-type') || '').toLowerCase();
        if (isInvalidMediaContentType(ct)) {
          throw new Error('服务器返回了非媒体内容');
        }
        const res = await fetchResponseChunks(resp, url, maxBytes, onProgress);
        if (res.loaded === 0) throw new Error('下载内容为空');
        return concatUint8Arrays(res.chunks, res.loaded);
      } catch (err) {
        if (err && err.tooLarge) throw err;
        lastErr = err;
      }
    }
    throw lastErr || new Error('轨道下载失败');
  }

  // Bilibili DASH lossless pure-JS MP4 remuxing
  async function downloadDashMux(ctx) {
    const { downloadId, itemId, tabId, url, videoFallbackUrls, audioUrl, audioFallbackUrls, referers, filename } = ctx;
    if (!globalThis.DyCompassMp4Muxer || typeof globalThis.DyCompassMp4Muxer.muxFmp4Tracks !== 'function') {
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
        action: 'OFFSCREEN_PROGRESS',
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

    report(2, 0, 0, '准备下载视频轨...', true);
    const videoU8 = await fetchStreamToUint8Array(
      videoUrls,
      referers,
      downloadId,
      MAX_DASH_BYTES,
      function (loaded, total) {
        const pct = total > 0 ? Math.min(72, Math.round((loaded / total) * 72)) : 30;
        report(pct, loaded, total, '下载视频轨 ' + (total > 0 ? Math.round((loaded / total) * 100) + '%' : ''), false);
      }
    );

    report(72, videoU8.byteLength, 0, '正在下载音频轨...', true);
    const maxAudio = Math.max(20 * 1024 * 1024, MAX_DASH_BYTES - videoU8.byteLength);
    const audioU8 = await fetchStreamToUint8Array(
      audioUrls,
      referers,
      downloadId,
      maxAudio,
      function (loaded, total) {
        const pct = total > 0 ? 72 + Math.min(20, Math.round((loaded / total) * 20)) : 82;
        report(pct, videoU8.byteLength + loaded, 0, '下载音频轨 ' + (total > 0 ? Math.round((loaded / total) * 100) + '%' : ''), false);
      }
    );

    report(95, videoU8.byteLength + audioU8.byteLength, videoU8.byteLength + audioU8.byteLength, '正在无损合成 MP4...', true);
    const mp4Blob = globalThis.DyCompassMp4Muxer.muxFmp4Tracks(videoU8, audioU8);
    const outFilename = swapExtension(filename, '.mp4');
    const blobUrl = URL.createObjectURL(mp4Blob);
    blobRegistry.set(blobUrl, downloadId);

    report(99, mp4Blob.size, mp4Blob.size, '正在保存 MP4...', true);
    sendBg({
      action: 'OFFSCREEN_BLOB_READY',
      downloadId: downloadId,
      itemId: itemId,
      tabId: tabId,
      blobUrl: blobUrl,
      filename: outFilename
    });
  }

  // Progressive MP4 / Image (with fallback URLs + WebP -> PNG conversion)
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
        action: 'OFFSCREEN_PROGRESS',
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
        const resp = await fetchWithRefererFallback(candUrl, referers, downloadId);
        const ct = (resp.headers.get('content-type') || '').toLowerCase();
        if (isInvalidMediaContentType(ct)) {
          throw new Error('服务器返回了非媒体内容');
        }

        const res = await fetchResponseChunks(
          resp,
          candUrl,
          MAX_BLOB_BYTES,
          function (loaded, total) {
            reportProgress(loaded, total, null, false);
          }
        );
        if (res.loaded === 0) {
          throw new Error('下载到的文件为空');
        }

        let finalFilename = filename;
        let finalBlob;

        if (isImage) {
          const headBytes = res.chunks[0];
          const sniffMime = detectImageMimeFromBytes(headBytes);
          const actualMime = sniffMime || (ct.startsWith('image/') ? ct.split(';')[0] : '');
          if (!actualMime) {
            throw new Error('返回的不是有效图片文件');
          }

          const rawBlob = new Blob(res.chunks, { type: actualMime });
          if (actualMime === 'image/webp' && convertWebpToPng !== false) {
            try {
              finalBlob = await convertWebpBlobToPng(rawBlob);
              finalFilename = swapExtension(filename, '.png');
            } catch (_) {
              finalBlob = rawBlob;
              finalFilename = swapExtension(filename, '.webp');
            }
          } else {
            finalBlob = rawBlob;
            finalFilename = swapExtension(filename, mimeToImageExt(actualMime));
          }
        } else {
          const mime = ct && !ct.includes('octet-stream') ? ct.split(';')[0] : 'video/mp4';
          finalBlob = new Blob(res.chunks, { type: mime });
        }

        const blobUrl = URL.createObjectURL(finalBlob);
        blobRegistry.set(blobUrl, downloadId);
        reportProgress(res.loaded, res.totalSize || res.loaded, '正在保存文件...', true);

        sendBg({
          action: 'OFFSCREEN_BLOB_READY',
          downloadId: downloadId,
          itemId: itemId,
          tabId: tabId,
          blobUrl: blobUrl,
          filename: finalFilename
        });
        return;
      } catch (err) {
        if (err && err.tooLarge) {
          sendBg({
            action: 'OFFSCREEN_FALLBACK_DIRECT',
            downloadId: downloadId,
            itemId: itemId,
            tabId: tabId,
            url: candUrl,
            filename: filename
          });
          return;
        }
        lastErr = err;
      }
    }

    throw new Error(
      '下载失败（' + ((lastErr && lastErr.message) || '未知错误') + '），链接可能已过期，请重新打开或播放后再试'
    );
  }

  // HLS / M3U8 parser & AES-128 merger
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

  async function fetchHlsBytes(url, range) {
    const r = await fetch(url, {
      credentials: 'include',
      headers: range ? { Range: 'bytes=' + range.start + '-' + (range.end - 1) } : {}
    });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const data = await r.arrayBuffer();
    // Servers that ignore Range answer 200 with the whole file
    return range && r.status !== 206 ? data.slice(range.start, range.end) : data;
  }

  async function parseM3u8Playlist(playlistText, baseUrl, referers, downloadId) {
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
      const subResp = await fetchWithRefererFallback(bestUrl, referers, downloadId);
      const subText = await subResp.text();
      return parseM3u8Playlist(subText, bestUrl, referers, downloadId);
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
    const plResp = await fetchWithRefererFallback(url, referers, downloadId);
    const plText = await plResp.text();
    const parsed = await parseM3u8Playlist(plText, url, referers, downloadId);

    if (!parsed.segments.length) {
      throw new Error('未在 M3U8 中找到可下载的视频分片');
    }

    const keyCache = new Map();
    const getCryptoKey = async function (uri) {
      if (keyCache.has(uri)) return keyCache.get(uri);
      const r = await fetch(uri, { credentials: 'include' });
      if (!r.ok) throw new Error('无法获取 M3U8 解密密钥');
      const rawKey = await r.arrayBuffer();
      const cryptoKey = await crypto.subtle.importKey('raw', rawKey, { name: 'AES-CBC' }, false, ['decrypt']);
      keyCache.set(uri, cryptoKey);
      return cryptoKey;
    };

    const parts = [];
    let totalBytes = 0;

    if (parsed.mapUrl) {
      const initBuf = new Uint8Array(await fetchHlsBytes(parsed.mapUrl, parsed.mapRange));
      parts.push(initBuf);
      totalBytes += initBuf.byteLength;
    }

    const segBuffers = new Array(parsed.segments.length);
    let completed = 0;
    let nextIdx = 0;

    const fetchSegmentWithRetry = async function (seg) {
      if (seg.key && seg.key.method && seg.key.method !== 'AES-128') {
        throw new Error('暂不支持的加密方式：' + seg.key.method + '，请使用底部录制功能');
      }
      let lastErr = null;
      for (let attempt = 0; attempt < HLS_MAX_RETRIES; attempt++) {
        try {
          let data = await fetchHlsBytes(seg.url, seg.range);
          if (seg.key && seg.key.method === 'AES-128') {
            const cryptoKey = await getCryptoKey(seg.key.uri);
            const iv = seg.key.iv || sequenceToIv(seg.seq);
            data = await crypto.subtle.decrypt({ name: 'AES-CBC', iv: iv }, cryptoKey, data);
          }
          return new Uint8Array(data);
        } catch (err) {
          lastErr = err;
          await new Promise(function (resolve) { setTimeout(resolve, 300 * (attempt + 1)); });
        }
      }
      throw lastErr || new Error('分片下载失败');
    };

    const worker = async function () {
      while (nextIdx < parsed.segments.length) {
        const idx = nextIdx++;
        const buf = await fetchSegmentWithRetry(parsed.segments[idx]);
        segBuffers[idx] = buf;
        completed++;
        totalBytes += buf.byteLength;
        if (totalBytes > MAX_BLOB_BYTES) {
          throw new Error('视频流超过 250MB 内存合并上限，请使用底部录制保存');
        }
        const percent = Math.min(99, Math.round((completed / parsed.segments.length) * 100));
        sendBg({
          action: 'OFFSCREEN_PROGRESS',
          downloadId: downloadId,
          itemId: itemId,
          tabId: tabId,
          percent: percent,
          loaded: totalBytes,
          total: 0,
          message: '分片 ' + completed + '/' + parsed.segments.length
        });
      }
    };

    const workers = [];
    for (let w = 0; w < Math.min(HLS_CONCURRENCY, parsed.segments.length); w++) {
      workers.push(worker());
    }
    await Promise.all(workers);

    for (let i = 0; i < segBuffers.length; i++) {
      if (segBuffers[i]) parts.push(segBuffers[i]);
    }

    const isFmp4 = !!parsed.mapUrl;
    const outMime = isFmp4 ? 'video/mp4' : 'video/mp2t';
    const outFilename = swapExtension(filename, isFmp4 ? '.mp4' : '.ts');
    const blob = new Blob(parts, { type: outMime });
    const blobUrl = URL.createObjectURL(blob);
    blobRegistry.set(blobUrl, downloadId);

    sendBg({
      action: 'OFFSCREEN_BLOB_READY',
      downloadId: downloadId,
      itemId: itemId,
      tabId: tabId,
      blobUrl: blobUrl,
      filename: outFilename
    });
  }

  chrome.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
    if (!msg || msg.target !== 'offscreen') return false;

    if (msg.action === 'OFFSCREEN_REVOKE_BLOB') {
      if (msg.blobUrl && blobRegistry.has(msg.blobUrl)) {
        try { URL.revokeObjectURL(msg.blobUrl); } catch (_) {}
        blobRegistry.delete(msg.blobUrl);
      }
      sendResponse({ ok: true });
      return false;
    }

    if (msg.action === 'OFFSCREEN_DOWNLOAD') {
      sendResponse({ ok: true });
      let runner;
      if (msg.mediaType === 'dash') runner = downloadDashMux(msg);
      else if (msg.mediaType === 'm3u8') runner = downloadHls(msg);
      else runner = downloadProgressive(msg);

      runner.catch(function (err) {
        sendBg({
          action: 'OFFSCREEN_ERROR',
          downloadId: msg.downloadId,
          itemId: msg.itemId,
          tabId: msg.tabId,
          message: (err && err.message) || '下载出错'
        });
      });
      return false;
    }

    return false;
  });
})();
