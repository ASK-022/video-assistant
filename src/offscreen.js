(function () {
  'use strict';

  const S = globalThis.VideoAssistantShared;
  const ACTIONS = (S && S.ACTIONS) || {};
  const SCRIPT_URL = (typeof document !== 'undefined' && document.currentScript && document.currentScript.src) || '';

  const MAX_RAM_BLOB_BYTES = 250 * 1024 * 1024; // Fallback cap when OPFS unavailable
  const MAX_RAM_DASH_BYTES = 600 * 1024 * 1024; // Fallback cap for DASH when OPFS unavailable
  const RAM_FAST_PATH_BYTES = 64 * 1024 * 1024; // <= 64 MB stays in RAM to avoid OPFS double-write
  const WRITE_BUFFER_BYTES = 4 * 1024 * 1024; // 4 MB coalescing buffer for WritableStream
  const WORKER_BATCH_BYTES = 1024 * 1024; // 1 MB batching per Range worker before OPFS writeAt IPC
  const PROBE_BYTES = 131072; // 128 KB Range probe
  const MULTI_RANGE_MIN_BYTES = 4 * 1024 * 1024; // Enable parallel Range above 4 MB
  const RANGE_CHUNK_SMALL = 4 * 1024 * 1024;
  const RANGE_CHUNK_LARGE = 8 * 1024 * 1024;
  const RANGE_CHUNK_LARGE_THRESHOLD = 128 * 1024 * 1024;
  const RANGE_MAX_RETRIES = 3;
  const CHUNK_STALL_TIMEOUT_MS = 12000;
  const HLS_CONCURRENCY = 8;
  const HLS_MAX_RETRIES = 3;
  const HLS_FLUSH_BACKPRESSURE = 16;
  const OPFS_DIR_NAME = 'va_downloads';
  const PROGRESS_THROTTLE_MS = 180;
  const SPEED_WINDOW_MS = 2500;

  const blobRegistry = new Map(); // blobUrl -> { downloadId, opfsFileName }
  const activeTempFiles = new Set(); // opfsFileName currently being written or muxed
  const activeDownloadControllers = new Map(); // downloadId -> AbortController (with .cancelled flag)
  const activeRefererByDownload = new Map(); // downloadId -> current DNR referer string

  let opfsDirPromise = null;
  let opfsWorker = null;
  let opfsWorkerUnsupported = false;
  let workerReqSeq = 1;
  const workerPending = new Map();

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

  function formatSpeed(bps) {
    if (S && typeof S.formatSpeed === 'function') return S.formatSpeed(bps);
    if (!Number.isFinite(bps) || bps <= 0) return '';
    if (bps < 1024 * 1024) return (bps / 1024).toFixed(1) + ' KB/s';
    return (bps / (1024 * 1024)).toFixed(1) + ' MB/s';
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

  function isAbortError(err) {
    return !!(err && (err.name === 'AbortError' || /aborted|取消|中止/i.test(String(err.message || ''))));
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

  function createSpeedTracker() {
    const samples = [];
    return {
      add: function (bytes) {
        if (!bytes || bytes <= 0) return;
        const now = Date.now();
        samples.push({ ts: now, bytes: bytes });
        const cutoff = now - SPEED_WINDOW_MS;
        while (samples.length > 1 && samples[0].ts < cutoff) {
          samples.shift();
        }
      },
      getSpeed: function () {
        if (!samples.length) return 0;
        const now = Date.now();
        const cutoff = now - SPEED_WINDOW_MS;
        while (samples.length > 0 && samples[0].ts < cutoff) {
          samples.shift();
        }
        if (!samples.length) return 0;
        let sum = 0;
        for (let i = 0; i < samples.length; i++) sum += samples[i].bytes;
        const elapsed = Math.max(now - samples[0].ts, 200);
        return (sum * 1000) / elapsed;
      }
    };
  }

  function mergeChunks(chunks, totalBytes) {
    if (chunks.length === 1) return chunks[0];
    const out = new Uint8Array(totalBytes);
    let pos = 0;
    for (let i = 0; i < chunks.length; i++) {
      out.set(chunks[i], pos);
      pos += chunks[i].byteLength;
    }
    return out;
  }

  function createCancelledError() {
    const err = new Error('下载已取消');
    err.name = 'AbortError';
    err.cancelled = true;
    return err;
  }

  function isControllerCancelled(ctrl) {
    return !!(ctrl && ctrl.cancelled);
  }

  // =========================================================================
  // OPFS Disk-Backed Storage + Dedicated SyncAccessHandle Worker + Tiered Sink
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

  function resolveOpfsWorkerUrl() {
    try {
      if (typeof chrome !== 'undefined' && chrome.runtime && typeof chrome.runtime.getURL === 'function') {
        return chrome.runtime.getURL('src/opfs-worker.js');
      }
    } catch (_) {
      // Fallback below
    }
    if (SCRIPT_URL) {
      try {
        return new URL('opfs-worker.js', SCRIPT_URL).href;
      } catch (_) {
        // Fallback below
      }
    }
    if (typeof location !== 'undefined' && location.href) {
      try {
        return new URL('opfs-worker.js', location.href).href;
      } catch (_) {
        // Ignore
      }
    }
    return '';
  }

  function failAllWorkerPending(err) {
    workerPending.forEach(function (entry) {
      entry.reject(err);
    });
    workerPending.clear();
  }

  function getOpfsWorker() {
    if (opfsWorkerUnsupported || typeof Worker !== 'function') return null;
    if (opfsWorker) return opfsWorker;
    const workerUrl = resolveOpfsWorkerUrl();
    if (!workerUrl) {
      opfsWorkerUnsupported = true;
      return null;
    }
    try {
      opfsWorker = new Worker(workerUrl);
      opfsWorker.onmessage = function (ev) {
        const msg = ev && ev.data;
        if (!msg || !msg.reqId) return;
        const entry = workerPending.get(msg.reqId);
        if (!entry) return;
        workerPending.delete(msg.reqId);
        if (msg.ok) {
          entry.resolve(msg);
        } else {
          const err = new Error(msg.error || 'OPFS worker error');
          if (msg.name) err.name = msg.name;
          if (msg.unsupported) err.unsupported = true;
          entry.reject(err);
        }
      };
      opfsWorker.onerror = function (ev) {
        opfsWorkerUnsupported = true;
        if (S) S.debugLog('offscreen', 'OPFS worker failed, falling back to WritableStream', ev && ev.message);
        try { opfsWorker.terminate(); } catch (_) { /* ignore */ }
        opfsWorker = null;
        failAllWorkerPending(new Error('OPFS worker crashed'));
      };
      return opfsWorker;
    } catch (err) {
      opfsWorkerUnsupported = true;
      if (S) S.debugLog('offscreen', 'OPFS worker init skipped', err);
      opfsWorker = null;
      return null;
    }
  }

  function workerCall(payload, transferList) {
    const w = getOpfsWorker();
    if (!w) return Promise.reject(Object.assign(new Error('OPFS worker unavailable'), { unsupported: true }));
    return new Promise(function (resolve, reject) {
      const reqId = workerReqSeq++;
      workerPending.set(reqId, { resolve: resolve, reject: reject });
      try {
        if (transferList && transferList.length) {
          w.postMessage(Object.assign({ reqId: reqId }, payload), transferList);
        } else {
          w.postMessage(Object.assign({ reqId: reqId }, payload));
        }
      } catch (err) {
        workerPending.delete(reqId);
        reject(err);
      }
    });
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

  function sanitizeTempName(fileName) {
    return String(fileName || ('va_' + Date.now())).replace(/[^a-zA-Z0-9._-]/g, '_');
  }

  async function createOpfsWorkerSink(safeName) {
    const dir = await getOpfsDir();
    if (!dir) return null;
    try {
      const openRes = await workerCall({ cmd: 'open', fileName: safeName, truncate: true });
      if (!openRes || !openRes.ok) return null;
      const handle = await dir.getFileHandle(safeName, { create: true });
      activeTempFiles.add(safeName);
      let maxEnd = 0;
      let seqCursor = 0;
      let closed = false;

      const sendWriteAt = async function (offset, u8) {
        if (!u8 || !u8.byteLength) return;
        let payload = u8;
        if (u8.byteOffset !== 0 || u8.byteLength !== u8.buffer.byteLength) {
          payload = u8.slice();
        }
        const byteLen = payload.byteLength;
        await workerCall(
          { cmd: 'writeAt', fileName: safeName, offset: offset, data: payload.buffer },
          [payload.buffer]
        );
        const end = offset + byteLen;
        if (end > maxEnd) maxEnd = end;
      };

      return {
        isOpfs: true,
        isWorkerOpfs: true,
        opfsFileName: safeName,
        getSize: function () { return maxEnd; },
        write: async function (u8) {
          if (!u8 || !u8.byteLength) return;
          const off = seqCursor;
          seqCursor += u8.byteLength;
          await sendWriteAt(off, u8);
        },
        writeAt: sendWriteAt,
        finalize: async function () {
          if (!closed) {
            closed = true;
            await workerCall({ cmd: 'close', fileName: safeName });
          }
          const file = await handle.getFile();
          return { blob: file, opfsFileName: safeName, isOpfs: true, size: file.size };
        },
        abort: async function () {
          if (!closed) {
            closed = true;
            try { await workerCall({ cmd: 'abort', fileName: safeName }); } catch (_) { /* ignore */ }
          }
          await deleteOpfsFile(safeName);
        }
      };
    } catch (err) {
      if (err && err.unsupported) opfsWorkerUnsupported = true;
      if (S) S.debugLog('offscreen', 'OPFS worker sink fallback to WritableStream', safeName, err);
      return null;
    }
  }

  // Buffered FileSystemWritableFileStream sink (4 MB coalescing buffer avoids 16 KB Mojo IPC storms)
  async function createOpfsWritableSink(safeName, rawUnbuffered) {
    const dir = await getOpfsDir();
    if (!dir) return null;
    try {
      const handle = await dir.getFileHandle(safeName, { create: true });
      if (typeof handle.createWritable !== 'function') return null;
      const writable = await handle.createWritable({ keepExistingData: false });
      activeTempFiles.add(safeName);
      let maxEnd = 0;
      let closed = false;
      let writeChain = Promise.resolve();
      let bufChunks = [];
      let bufBytes = 0;

      const flushSeqBuffer = async function () {
        if (!bufBytes) return;
        const merged = mergeChunks(bufChunks, bufBytes);
        bufChunks = [];
        bufBytes = 0;
        await writable.write(merged);
      };

      const enqueueOp = function (fn) {
        writeChain = writeChain.then(fn);
        return writeChain;
      };

      return {
        isOpfs: true,
        isWorkerOpfs: false,
        opfsFileName: safeName,
        handle: handle,
        writable: writable,
        getSize: function () { return maxEnd; },
        write: async function (u8) {
          if (!u8 || !u8.byteLength) return;
          maxEnd += u8.byteLength;
          if (rawUnbuffered) {
            await enqueueOp(function () { return writable.write(u8); });
            return;
          }
          if (u8.byteLength >= WRITE_BUFFER_BYTES) {
            await enqueueOp(async function () {
              await flushSeqBuffer();
              await writable.write(u8);
            });
            return;
          }
          bufChunks.push(u8);
          bufBytes += u8.byteLength;
          if (bufBytes >= WRITE_BUFFER_BYTES) {
            await enqueueOp(flushSeqBuffer);
          }
        },
        writeAt: async function (offset, u8) {
          if (!u8 || !u8.byteLength) return;
          const end = offset + u8.byteLength;
          if (end > maxEnd) maxEnd = end;
          await enqueueOp(async function () {
            await flushSeqBuffer();
            await writable.write({ type: 'write', position: offset, data: u8 });
          });
        },
        finalize: async function () {
          if (!closed) {
            closed = true;
            await enqueueOp(flushSeqBuffer);
            await writable.close();
          }
          const file = await handle.getFile();
          return { blob: file, opfsFileName: safeName, isOpfs: true, size: file.size };
        },
        abort: async function () {
          bufChunks = [];
          bufBytes = 0;
          if (!closed) {
            closed = true;
            try { await writeChain.catch(function () {}); } catch (_) { /* ignore */ }
            try { await writable.abort(); } catch (_) { /* ignore */ }
          }
          await deleteOpfsFile(safeName);
        }
      };
    } catch (err) {
      if (S) S.debugLog('offscreen', 'OPFS writable sink fallback to RAM', safeName, err);
      return null;
    }
  }

  async function createOpfsBestSink(safeName, useWorker) {
    if (useWorker !== false) {
      const ws = await createOpfsWorkerSink(safeName);
      if (ws) return ws;
    }
    return createOpfsWritableSink(safeName, false);
  }

  // Tiered sink: <= 64 MB stays in RAM (no OPFS double-write), > 64 MB uses OPFS Worker SyncAccessHandle
  async function createTieredSink(fileName, options) {
    const opts = options || {};
    const safeName = sanitizeTempName(fileName);
    const expectedSize = Number(opts.expectedSize) || 0;
    const maxRamBytes = Number(opts.maxRamBytes) || 0;
    const forceOpfs = !!opts.forceOpfs;
    const useWorker = opts.useWorker !== false;

    if (forceOpfs || expectedSize > RAM_FAST_PATH_BYTES) {
      const opfsSink = await createOpfsBestSink(safeName, useWorker);
      if (opfsSink) return opfsSink;
    }

    let ramChunks = [];
    let ramParts = []; // For random-offset writes: { offset, data }
    let ramBytes = 0;
    let isRandom = false;
    let spilledSink = null;
    let spillPromise = null;
    let aborted = false;

    const ensureSpilledToOpfs = async function () {
      if (spilledSink) return spilledSink;
      if (!spillPromise) {
        spillPromise = (async function () {
          const s = await createOpfsBestSink(safeName, useWorker);
          if (!s) return null;
          if (isRandom) {
            ramParts.sort(function (a, b) { return a.offset - b.offset; });
            for (let i = 0; i < ramParts.length; i++) {
              await s.writeAt(ramParts[i].offset, ramParts[i].data);
            }
            ramParts = [];
          } else {
            for (let i = 0; i < ramChunks.length; i++) {
              await s.write(ramChunks[i]);
            }
            ramChunks = [];
          }
          spilledSink = s;
          return s;
        })();
      }
      return spillPromise;
    };

    const enforceRamCap = function (incomingLen) {
      if (maxRamBytes > 0 && ramBytes + incomingLen > maxRamBytes) {
        const err = new Error('TOO_LARGE');
        err.tooLarge = true;
        throw err;
      }
    };

    return {
      get isOpfs() { return !!spilledSink; },
      get isWorkerOpfs() { return !!(spilledSink && spilledSink.isWorkerOpfs); },
      get opfsFileName() { return spilledSink ? spilledSink.opfsFileName : ''; },
      getSize: function () { return spilledSink ? spilledSink.getSize() : ramBytes; },
      write: async function (u8) {
        if (!u8 || !u8.byteLength || aborted) return;
        if (spilledSink) {
          await spilledSink.write(u8);
          return;
        }
        if (spillPromise) {
          const s = await spillPromise;
          if (s) {
            await s.write(u8);
            return;
          }
        }
        if (ramBytes + u8.byteLength > RAM_FAST_PATH_BYTES) {
          const s = await ensureSpilledToOpfs();
          if (s) {
            await s.write(u8);
            return;
          }
          enforceRamCap(u8.byteLength);
        }
        ramChunks.push(u8);
        ramBytes += u8.byteLength;
      },
      writeAt: async function (offset, u8) {
        if (!u8 || !u8.byteLength || aborted) return;
        if (spilledSink) {
          await spilledSink.writeAt(offset, u8);
          return;
        }
        if (spillPromise) {
          const s = await spillPromise;
          if (s) {
            await s.writeAt(offset, u8);
            return;
          }
        }
        isRandom = true;
        if (ramBytes + u8.byteLength > RAM_FAST_PATH_BYTES) {
          const s = await ensureSpilledToOpfs();
          if (s) {
            await s.writeAt(offset, u8);
            return;
          }
          enforceRamCap(u8.byteLength);
        }
        ramParts.push({ offset: offset, data: u8 });
        ramBytes += u8.byteLength;
      },
      finalize: async function (mimeType) {
        if (spilledSink) {
          return spilledSink.finalize(mimeType);
        }
        let parts;
        if (isRandom) {
          ramParts.sort(function (a, b) { return a.offset - b.offset; });
          parts = ramParts.map(function (p) { return p.data; });
          ramParts = [];
        } else {
          parts = ramChunks;
          ramChunks = [];
        }
        const blob = new Blob(parts, { type: mimeType || 'application/octet-stream' });
        return { blob: blob, opfsFileName: '', isOpfs: false, size: blob.size };
      },
      abort: async function () {
        aborted = true;
        ramChunks = [];
        ramParts = [];
        ramBytes = 0;
        if (spilledSink) {
          await spilledSink.abort();
          spilledSink = null;
        }
      }
    };
  }

  // Safely read leading bytes across multiple small stream chunks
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

  // Only send OFFSCREEN_UPDATE_REFERER IPC when the active referer actually changes
  async function ensureDownloadReferer(downloadId, referer) {
    const nextRef = referer || '';
    if (downloadId && activeRefererByDownload.get(downloadId) === nextRef) return;
    await sendBg({
      action: ACTIONS.OFFSCREEN_UPDATE_REFERER || 'OFFSCREEN_UPDATE_REFERER',
      downloadId: downloadId,
      referer: nextRef
    });
    if (downloadId) activeRefererByDownload.set(downloadId, nextRef);
  }

  async function fetchWithRefererFallback(url, referers, downloadId, extraHeaders, signal, startIdx) {
    const refList = Array.isArray(referers) && referers.length ? referers : [''];
    const first = typeof startIdx === 'number' && startIdx >= 0 && startIdx < refList.length ? startIdx : 0;
    let lastStatus = 0;

    for (let offset = 0; offset < refList.length; offset++) {
      const i = (first + offset) % refList.length;
      if (signal && signal.aborted) throw createCancelledError();
      await ensureDownloadReferer(downloadId, refList[i]);
      const opts = {
        method: 'GET',
        credentials: 'include',
        headers: extraHeaders || {}
      };
      if (signal) opts.signal = signal;
      const resp = await fetch(url, opts);
      if (resp.ok || resp.status === 206 || resp.status === 416) {
        return { resp: resp, refererIndex: i };
      }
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

  // Single-stream reader (used when server returns 200 or for image downloads)
  async function streamSingleResponseIntoSink(resp, sink, maxRamBytes, onDelta, signal) {
    const contentRange = resp.headers.get('content-range');
    const contentLength = parseInt(resp.headers.get('content-length'), 10) || 0;
    const totalSize = parseContentRangeTotal(contentRange) || contentLength || 0;

    if (!sink.isOpfs && totalSize > RAM_FAST_PATH_BYTES && maxRamBytes > 0 && totalSize > maxRamBytes) {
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
        if (signal && signal.aborted) {
          try { await reader.cancel(); } catch (_) { /* ignore */ }
          throw createCancelledError();
        }
        const res = await reader.read();
        if (res.done) break;
        const chunkLen = res.value.byteLength;
        await sink.write(res.value);
        loaded += chunkLen;
        if (onDelta) onDelta(chunkLen, loaded, totalSize);
      }
    } else {
      const buf = new Uint8Array(await resp.arrayBuffer());
      const bufLen = buf.byteLength;
      await sink.write(buf);
      loaded = bufLen;
      if (onDelta) onDelta(bufLen, loaded, totalSize || loaded);
    }
    return { loaded: loaded, totalSize: totalSize || loaded };
  }

  // Fetch a single byte range [start, end] (inclusive) with stall timeout, truncation loop, and CDN rotation
  async function fetchRangeSliceIntoSink(urls, referers, preferredRefIdx, downloadId, sink, slice, totalSize, onBytes, signal) {
    let cur = slice.start;
    const end = slice.end;
    let attempt = 0;

    while (cur <= end) {
      if (signal && signal.aborted) throw createCancelledError();
      const urlIdx = (slice.idx + attempt) % urls.length;
      const targetUrl = urls[urlIdx];
      const sliceCtrl = new AbortController();
      let stalled = false;
      let stallTimer = null;

      const resetStallTimer = function () {
        if (stallTimer) clearTimeout(stallTimer);
        stallTimer = setTimeout(function () {
          stalled = true;
          sliceCtrl.abort();
        }, CHUNK_STALL_TIMEOUT_MS);
      };

      const onParentAbort = function () {
        sliceCtrl.abort();
      };
      if (signal) signal.addEventListener('abort', onParentAbort, { once: true });

      let pendingChunks = [];
      let pendingBytes = 0;
      let inFlightWriteBytes = 0;
      let writeCursor = cur;
      let committedBytesThisAttempt = 0;
      let reader = null;

      const flushPending = async function () {
        if (!pendingBytes) return;
        const merged = mergeChunks(pendingChunks, pendingBytes);
        const byteLen = merged.byteLength;
        pendingChunks = [];
        pendingBytes = 0;
        inFlightWriteBytes = byteLen;
        try {
          await sink.writeAt(writeCursor, merged);
          writeCursor += byteLen;
          cur = writeCursor;
          committedBytesThisAttempt += byteLen;
        } finally {
          inFlightWriteBytes = 0;
        }
      };

      try {
        resetStallTimer();
        const rangeHeader = { Range: 'bytes=' + cur + '-' + end };
        // Prefer direct fetch with verified referer index to avoid unnecessary IPC
        const refList = Array.isArray(referers) && referers.length ? referers : [''];
        const refIdx = typeof preferredRefIdx === 'number' ? preferredRefIdx : 0;
        await ensureDownloadReferer(downloadId, refList[refIdx] || '');
        const resp = await fetch(targetUrl, {
          method: 'GET',
          credentials: 'include',
          headers: rangeHeader,
          signal: sliceCtrl.signal
        });

        if (resp.status === 401 || resp.status === 403) {
          throw new Error('HTTP ' + resp.status);
        }
        if (resp.status !== 206) {
          try { if (resp.body && resp.body.cancel) await resp.body.cancel(); } catch (_) { /* ignore */ }
          throw new Error('CDN 不支持 Range (HTTP ' + resp.status + ')');
        }
        const crTotal = parseContentRangeTotal(resp.headers.get('content-range'));
        if (crTotal && totalSize && crTotal !== totalSize) {
          try { if (resp.body && resp.body.cancel) await resp.body.cancel(); } catch (_) { /* ignore */ }
          throw new Error('备用节点文件大小不一致');
        }

        const expectedMax = (end - cur) + 1;
        let receivedThisResp = 0;
        reader = resp.body ? resp.body.getReader() : null;

        if (reader) {
          while (receivedThisResp < expectedMax) {
            if (signal && signal.aborted) throw createCancelledError();
            const res = await reader.read();
            if (res.done) break;
            resetStallTimer();
            let chunk = res.value;
            if (!chunk || !chunk.byteLength) continue;
            if (receivedThisResp + chunk.byteLength > expectedMax) {
              chunk = chunk.subarray(0, expectedMax - receivedThisResp);
            }
            receivedThisResp += chunk.byteLength;
            pendingChunks.push(chunk);
            pendingBytes += chunk.byteLength;
            if (onBytes) onBytes(chunk.byteLength);
            if (pendingBytes >= WORKER_BATCH_BYTES) {
              await flushPending();
            }
          }
          await flushPending();
        } else {
          const raw = new Uint8Array(await resp.arrayBuffer());
          resetStallTimer();
          const chunk = raw.byteLength > expectedMax ? raw.subarray(0, expectedMax) : raw;
          if (chunk.byteLength > 0) {
            pendingChunks.push(chunk);
            pendingBytes += chunk.byteLength;
            if (onBytes) onBytes(chunk.byteLength);
            await flushPending();
          }
        }

        if (cur <= end && receivedThisResp === 0) {
          throw new Error('分片返回空数据');
        }
        attempt = 0;
      } catch (err) {
        if (reader) {
          try { await reader.cancel(); } catch (_) { /* ignore */ }
        }
        // Roll back uncommitted bytes reported to progress tracker
        const uncommitted = pendingBytes + inFlightWriteBytes;
        if (uncommitted > 0 && onBytes) {
          onBytes(-uncommitted);
        }
        if (signal && signal.aborted) throw createCancelledError();
        if (isQuotaError(err) || (err && err.tooLarge)) throw err;
        attempt++;
        const maxRetries = Math.max(RANGE_MAX_RETRIES, urls.length);
        if (attempt >= maxRetries) {
          throw new Error(stalled ? '分片下载超时，请重试' : ('分片拉取失败（' + ((err && err.message) || '未知错误') + '）'));
        }
        if (committedBytesThisAttempt === 0) {
          await new Promise(function (resolve) { setTimeout(resolve, 200 * attempt); });
        }
      } finally {
        if (stallTimer) clearTimeout(stallTimer);
        if (signal) signal.removeEventListener('abort', onParentAbort);
      }
    }
  }

  // Adaptive multi-connection Range downloader with automatic single-stream fallback
  async function downloadUrlsFast(urls, referers, downloadId, tempName, options) {
    const opts = options || {};
    const maxRamBytes = Number(opts.maxRamBytes) || 0;
    const signal = opts.signal;
    const onProgress = opts.onProgress;
    const maxWorkersOverride = Number(opts.maxWorkers) || 0;
    let lastErr = null;

    for (let uIdx = 0; uIdx < urls.length; uIdx++) {
      if (signal && signal.aborted) throw createCancelledError();
      const primaryUrl = urls[uIdx];
      let sink = null;

      try {
        let probeRes;
        try {
          probeRes = await fetchWithRefererFallback(
            primaryUrl,
            referers,
            downloadId,
            { Range: 'bytes=0-' + (PROBE_BYTES - 1) },
            signal,
            0
          );
        } catch (err) {
          if (signal && signal.aborted) throw err;
          throw err;
        }

        let resp = probeRes.resp;
        let verifiedRefIdx = probeRes.refererIndex;

        // Server rejected Range with 416 -> retry once without Range header
        if (resp.status === 416) {
          try { if (resp.body && resp.body.cancel) await resp.body.cancel(); } catch (_) { /* ignore */ }
          probeRes = await fetchWithRefererFallback(primaryUrl, referers, downloadId, null, signal, verifiedRefIdx);
          resp = probeRes.resp;
          verifiedRefIdx = probeRes.refererIndex;
        }

        const ct = (resp.headers.get('content-type') || '').toLowerCase();
        if (isInvalidMediaContentType(ct)) throw new Error('服务器返回了非媒体内容');
        const mime = ct && !ct.includes('octet-stream') ? ct.split(';')[0] : 'video/mp4';

        // Path A: server returned 200 (ignores Range) -> stream directly into tiered sink
        if (resp.status === 200) {
          const cl = parseInt(resp.headers.get('content-length'), 10) || 0;
          sink = await createTieredSink(tempName, { expectedSize: cl, maxRamBytes: maxRamBytes });
          const res = await streamSingleResponseIntoSink(
            resp,
            sink,
            maxRamBytes,
            function (delta, loaded, total) {
              if (onProgress) onProgress(delta, loaded, total);
            },
            signal
          );
          if (res.loaded === 0) throw new Error('下载内容为空');
          const fin = await sink.finalize(mime);
          sink = null;
          return { finalized: fin, url: primaryUrl, ct: ct };
        }

        // Path B: server returned 206 Partial Content
        const totalSize = parseContentRangeTotal(resp.headers.get('content-range'));
        const probeBuf = new Uint8Array(await resp.arrayBuffer());
        const probeLen = probeBuf.byteLength;
        if (probeLen === 0 && totalSize === 0) throw new Error('下载内容为空');

        sink = await createTieredSink(tempName, {
          expectedSize: totalSize || probeLen,
          maxRamBytes: maxRamBytes
        });
        await sink.writeAt(0, probeBuf);
        let loaded = probeLen;
        if (onProgress) onProgress(probeLen, loaded, totalSize || loaded);

        if (!totalSize || loaded >= totalSize) {
          const fin = await sink.finalize(mime);
          sink = null;
          return { finalized: fin, url: primaryUrl, ct: ct };
        }

        // Build ordered URL list starting with the working primary URL
        const orderedUrls = [primaryUrl].concat(urls.filter(function (u) { return u !== primaryUrl; }));

        if (totalSize < MULTI_RANGE_MIN_BYTES) {
          await fetchRangeSliceIntoSink(
            orderedUrls,
            referers,
            verifiedRefIdx,
            downloadId,
            sink,
            { idx: 0, start: loaded, end: totalSize - 1 },
            totalSize,
            function (delta) {
              loaded += delta;
              if (onProgress) onProgress(delta, loaded, totalSize);
            },
            signal
          );
        } else {
          const chunkSize = totalSize > RANGE_CHUNK_LARGE_THRESHOLD ? RANGE_CHUNK_LARGE : RANGE_CHUNK_SMALL;
          const slices = [];
          let sliceIdx = 0;
          for (let pos = loaded; pos < totalSize; pos += chunkSize) {
            slices.push({
              idx: sliceIdx++,
              start: pos,
              end: Math.min(pos + chunkSize - 1, totalSize - 1)
            });
          }

          const workerCount = Math.min(
            slices.length,
            maxWorkersOverride || (totalSize >= 24 * 1024 * 1024 ? 6 : 4)
          );
          let nextSlice = 0;
          let fatalErr = null;
          const rangeCtrl = new AbortController();
          const onParentAbort = function () { rangeCtrl.abort(); };
          if (signal) signal.addEventListener('abort', onParentAbort, { once: true });

          try {
            const runWorker = async function () {
              while (!fatalErr && nextSlice < slices.length) {
                const slice = slices[nextSlice++];
                try {
                  await fetchRangeSliceIntoSink(
                    orderedUrls,
                    referers,
                    verifiedRefIdx,
                    downloadId,
                    sink,
                    slice,
                    totalSize,
                    function (delta) {
                      loaded += delta;
                      if (onProgress) onProgress(delta, loaded, totalSize);
                    },
                    rangeCtrl.signal
                  );
                } catch (err) {
                  if (!fatalErr) {
                    fatalErr = err;
                    rangeCtrl.abort();
                  }
                  throw err;
                }
              }
            };
            const workers = [];
            for (let w = 0; w < workerCount; w++) workers.push(runWorker());
            await Promise.all(workers);
          } finally {
            if (signal) signal.removeEventListener('abort', onParentAbort);
          }
        }

        const fin = await sink.finalize(mime);
        sink = null;
        return { finalized: fin, url: primaryUrl, ct: ct };
      } catch (err) {
        if (sink) {
          await sink.abort();
          sink = null;
        }
        if (signal && signal.aborted) throw createCancelledError();
        if (err && (err.tooLarge || isQuotaError(err))) throw err;
        lastErr = err;
      }
    }
    throw lastErr || new Error('轨道下载失败');
  }

  // =========================================================================
  // DASH Lossless MP4 Remuxing (Parallel video+audio + tiered RAM/OPFS)
  // =========================================================================
  async function downloadDashMux(ctx, ctrl) {
    const { downloadId, itemId, tabId, url, videoFallbackUrls, audioUrl, audioFallbackUrls, referers, filename } = ctx;
    const signal = ctrl.signal;
    const muxer = globalThis.VideoAssistantMp4Muxer;
    if (!muxer || typeof muxer.muxFmp4Tracks !== 'function') {
      throw new Error('MP4 合成引擎未加载');
    }
    if (!audioUrl) {
      throw new Error('缺少伴音轨地址，请刷新页面后重新播放');
    }

    const speedTracker = createSpeedTracker();
    let lastReportTs = 0;
    const report = function (percent, loaded, total, speed, message, force) {
      const now = Date.now();
      if (!force && now - lastReportTs < PROGRESS_THROTTLE_MS) return;
      lastReportTs = now;
      sendBg({
        action: ACTIONS.OFFSCREEN_PROGRESS || 'OFFSCREEN_PROGRESS',
        downloadId: downloadId,
        itemId: itemId,
        tabId: tabId,
        percent: percent,
        loaded: loaded,
        total: total,
        speed: speed || 0,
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

    let vLoaded = 0;
    let vTotal = 0;
    let aLoaded = 0;
    let aTotal = 0;

    const emitCombinedProgress = function (delta) {
      if (delta > 0) speedTracker.add(delta);
      const sumLoaded = vLoaded + aLoaded;
      const sumTotal = (vTotal > 0 && aTotal > 0) ? (vTotal + aTotal) : 0;
      const pct = sumTotal > 0
        ? Math.min(86, Math.round((sumLoaded / sumTotal) * 86))
        : (vTotal > 0 ? Math.min(72, Math.round((vLoaded / vTotal) * 72)) : 30);
      const bps = speedTracker.getSpeed();
      const spText = formatSpeed(bps);
      const msg = (sumTotal > 0 ? ('音画并行 ' + Math.round((sumLoaded / sumTotal) * 100) + '%') : '音画并行下载中') +
        (spText ? ' · ' + spText : '');
      report(pct, sumLoaded, sumTotal, bps, msg, false);
    };

    try {
      report(2, 0, 0, 0, '并行下载音视频轨...', true);

      const results = await Promise.all([
        downloadUrlsFast(videoUrls, referers, downloadId, vTempName, {
          maxRamBytes: MAX_RAM_DASH_BYTES,
          signal: signal,
          onProgress: function (delta, loaded, total) {
            vLoaded = loaded;
            if (total > 0) vTotal = total;
            emitCombinedProgress(delta);
          }
        }),
        downloadUrlsFast(audioUrls, referers, downloadId, aTempName, {
          maxRamBytes: Math.floor(MAX_RAM_DASH_BYTES / 2),
          maxWorkers: 2,
          signal: signal,
          onProgress: function (delta, loaded, total) {
            aLoaded = loaded;
            if (total > 0) aTotal = total;
            emitCombinedProgress(delta);
          }
        })
      ]);

      if (isControllerCancelled(ctrl)) throw createCancelledError();
      vFile = results[0].finalized;
      aFile = results[1].finalized;

      report(88, vFile.size + aFile.size, vFile.size + aFile.size, 0, '正在无损合成 MP4...', true);

      let finalBlob;
      let finalOpfsName = '';
      if (!vFile.isOpfs && !aFile.isOpfs) {
        // Fast path: both tracks already in RAM -> zero OPFS I/O during remux
        const videoU8 = new Uint8Array(await vFile.blob.arrayBuffer());
        const audioU8 = new Uint8Array(await aFile.blob.arrayBuffer());
        finalBlob = muxer.muxFmp4Tracks(videoU8, audioU8);
      } else if (typeof muxer.muxFmp4BlobsToWritable === 'function') {
        outSink = await createOpfsWritableSink(outTempName, true);
        if (outSink && outSink.isOpfs) {
          await muxer.muxFmp4BlobsToWritable(
            vFile.blob,
            aFile.blob,
            outSink.writable,
            function (written, total) {
              const pct = total > 0 ? 88 + Math.min(10, Math.round((written / total) * 10)) : 94;
              report(pct, written, total, 0, '正在无损合成 MP4 ' + (total > 0 ? Math.round((written / total) * 100) + '%' : ''), false);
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

      if (isControllerCancelled(ctrl)) {
        if (finalOpfsName) await deleteOpfsFile(finalOpfsName);
        throw createCancelledError();
      }

      const outFilename = swapExtension(filename, '.mp4');
      const blobUrl = URL.createObjectURL(finalBlob);
      blobRegistry.set(blobUrl, { downloadId: downloadId, opfsFileName: finalOpfsName });
      if (finalOpfsName) activeTempFiles.delete(finalOpfsName);

      report(99, finalBlob.size, finalBlob.size, 0, '正在保存 MP4...', true);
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
      if (isControllerCancelled(ctrl) || isAbortError(err)) throw createCancelledError();
      throw new Error(formatStorageError(err, '音视频合成失败'));
    } finally {
      if (vFile && vFile.opfsFileName) await deleteOpfsFile(vFile.opfsFileName);
      if (aFile && aFile.opfsFileName) await deleteOpfsFile(aFile.opfsFileName);
    }
  }

  // =========================================================================
  // Progressive Video (Adaptive Multi-Range + Tiered Sink) & Original Images
  // =========================================================================
  async function downloadProgressive(ctx, ctrl) {
    const { downloadId, itemId, tabId, url, fallbackUrls, mediaType, referers, filename, convertWebpToPng } = ctx;
    const signal = ctrl.signal;
    const isImage = mediaType === 'image';
    const candidates = uniqueUrls(url, fallbackUrls);
    const speedTracker = createSpeedTracker();
    let lastReportTs = 0;

    const reportProgress = function (loaded, total, speed, message, force) {
      const now = Date.now();
      if (!force && now - lastReportTs < PROGRESS_THROTTLE_MS) return;
      lastReportTs = now;
      const percent = total > 0 ? Math.min(99, Math.round((loaded / total) * 100)) : 0;
      const spText = formatSpeed(speed);
      const defaultMsg = (total > 0 ? ('下载中 ' + percent + '%') : '下载中...') + (spText ? ' · ' + spText : '');
      sendBg({
        action: ACTIONS.OFFSCREEN_PROGRESS || 'OFFSCREEN_PROGRESS',
        downloadId: downloadId,
        itemId: itemId,
        tabId: tabId,
        percent: percent,
        loaded: loaded,
        total: total,
        speed: speed || 0,
        message: message || defaultMsg
      });
    };

    if (!isImage) {
      try {
        const tempName = downloadId + '_p.mp4';
        const res = await downloadUrlsFast(candidates, referers, downloadId, tempName, {
          maxRamBytes: MAX_RAM_BLOB_BYTES,
          signal: signal,
          onProgress: function (delta, loaded, total) {
            if (delta > 0) speedTracker.add(delta);
            reportProgress(loaded, total, speedTracker.getSpeed(), null, false);
          }
        });
        if (isControllerCancelled(ctrl)) {
          if (res.finalized.opfsFileName) await deleteOpfsFile(res.finalized.opfsFileName);
          throw createCancelledError();
        }
        const fin = res.finalized;
        const blobUrl = URL.createObjectURL(fin.blob);
        blobRegistry.set(blobUrl, { downloadId: downloadId, opfsFileName: fin.opfsFileName });
        if (fin.opfsFileName) activeTempFiles.delete(fin.opfsFileName);
        reportProgress(fin.size, fin.size, 0, '正在保存文件...', true);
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
        if (isControllerCancelled(ctrl) || isAbortError(err)) throw createCancelledError();
        if (err && err.tooLarge) {
          sendBg({
            action: ACTIONS.OFFSCREEN_FALLBACK_DIRECT || 'OFFSCREEN_FALLBACK_DIRECT',
            downloadId: downloadId,
            itemId: itemId,
            tabId: tabId,
            url: candidates[0],
            filename: filename
          });
          return;
        }
        if (isQuotaError(err)) {
          throw new Error(formatStorageError(err));
        }
        throw new Error(
          '下载失败（' + ((err && err.message) || '未知错误') + '），链接可能已过期，请重新打开或播放后再试'
        );
      }
    }

    // Images: simple single GET with magic-byte sniffing and optional WebP -> PNG
    let lastErr = null;
    for (let i = 0; i < candidates.length; i++) {
      if (signal && signal.aborted) throw createCancelledError();
      const candUrl = candidates[i];
      try {
        const fetched = await fetchWithRefererFallback(candUrl, referers, downloadId, null, signal, 0);
        const resp = fetched.resp;
        const ct = (resp.headers.get('content-type') || '').toLowerCase();
        if (isInvalidMediaContentType(ct)) throw new Error('服务器返回了非媒体内容');

        const chunks = [];
        const sink = {
          isOpfs: false,
          write: async function (u8) { chunks.push(u8); }
        };
        const res = await streamSingleResponseIntoSink(
          resp,
          sink,
          MAX_RAM_BLOB_BYTES,
          function (delta, loaded, total) {
            if (delta > 0) speedTracker.add(delta);
            reportProgress(loaded, total, speedTracker.getSpeed(), null, false);
          },
          signal
        );
        if (res.loaded === 0) throw new Error('下载到的文件为空');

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
        reportProgress(res.loaded, res.totalSize || res.loaded, 0, '正在保存文件...', true);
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
      } catch (err) {
        if (isControllerCancelled(ctrl) || isAbortError(err)) throw createCancelledError();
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
        if (isQuotaError(err)) throw new Error(formatStorageError(err));
        lastErr = err;
      }
    }

    throw new Error(
      '下载失败（' + ((lastErr && lastErr.message) || '未知错误') + '），链接可能已过期，请重新打开或播放后再试'
    );
  }

  // =========================================================================
  // HLS / M3U8 Parser & AES-128 Merger (8x concurrency + non-blocking flush)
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
      const subRes = await fetchWithRefererFallback(bestUrl, referers, downloadId, null, signal, 0);
      const subText = await subRes.resp.text();
      return parseM3u8Playlist(subText, bestUrl, referers, downloadId, signal);
    }

    let mediaSequence = 0;
    let currentKey = null;
    let mapUrl = null;
    let mapRange = null;
    let pendingRange = '';
    const rangeEnds = new Map();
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

  async function downloadHls(ctx, ctrl) {
    const { downloadId, itemId, tabId, url, referers, filename } = ctx;
    const signal = ctrl.signal;

    const plRes = await fetchWithRefererFallback(url, referers, downloadId, null, signal, 0);
    const plText = await plRes.resp.text();
    const parsed = await parseM3u8Playlist(plText, url, referers, downloadId, signal);
    if (!parsed.segments.length) throw new Error('未在 M3U8 中找到可下载的视频分片');

    const isFmp4 = !!parsed.mapUrl;
    const outExt = isFmp4 ? '.mp4' : '.ts';
    const outMime = isFmp4 ? 'video/mp4' : 'video/mp2t';
    const outFilename = swapExtension(filename, outExt);
    const sink = await createTieredSink(downloadId + '_hls' + outExt, { maxRamBytes: MAX_RAM_BLOB_BYTES });
    const speedTracker = createSpeedTracker();
    let lastReportTs = 0;

    // Cache in-flight Promise so concurrent workers share a single AES-128 key fetch
    const keyCache = new Map();
    const getCryptoKey = function (uri) {
      if (keyCache.has(uri)) return keyCache.get(uri);
      const p = (async function () {
        const r = await fetch(uri, { credentials: 'include', signal: signal });
        if (!r.ok) throw new Error('无法获取 M3U8 解密密钥');
        const rawKey = await r.arrayBuffer();
        return crypto.subtle.importKey('raw', rawKey, { name: 'AES-CBC' }, false, ['decrypt']);
      })().catch(function (err) {
        keyCache.delete(uri);
        throw err;
      });
      keyCache.set(uri, p);
      return p;
    };

    try {
      let totalBytes = 0;
      if (parsed.mapUrl) {
        const initBuf = new Uint8Array(await fetchHlsBytes(parsed.mapUrl, parsed.mapRange, signal));
        const initLen = initBuf.byteLength;
        await sink.write(initBuf);
        totalBytes += initLen;
        speedTracker.add(initLen);
      }

      const readySegments = new Map();
      let nextFlushIdx = 0;
      let flushChain = Promise.resolve();
      let flushError = null;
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
        }).catch(function (err) {
          flushError = err;
          if (!fatalErr) {
            fatalErr = err;
            ctrl.abort();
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
          if (signal.aborted) throw fatalErr || createCancelledError();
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
            await new Promise(function (resolve) { setTimeout(resolve, 250 * (attempt + 1)); });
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
            speedTracker.add(buf.byteLength);
            readySegments.set(idx, buf);
            scheduleOrderedFlush();
            if (readySegments.size >= HLS_FLUSH_BACKPRESSURE) {
              await flushChain;
              if (flushError) throw flushError;
            }
            completed++;
            const now = Date.now();
            if (completed === parsed.segments.length || now - lastReportTs >= PROGRESS_THROTTLE_MS) {
              lastReportTs = now;
              const percent = Math.min(99, Math.round((completed / parsed.segments.length) * 100));
              const bps = speedTracker.getSpeed();
              const spText = formatSpeed(bps);
              sendBg({
                action: ACTIONS.OFFSCREEN_PROGRESS || 'OFFSCREEN_PROGRESS',
                downloadId: downloadId,
                itemId: itemId,
                tabId: tabId,
                percent: percent,
                loaded: totalBytes,
                total: 0,
                speed: bps,
                message: '分片 ' + completed + '/' + parsed.segments.length + (spText ? ' · ' + spText : '')
              });
            }
          } catch (err) {
            if (!fatalErr) {
              fatalErr = err;
              ctrl.abort();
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
      if (flushError) throw flushError;
      if (isControllerCancelled(ctrl)) throw createCancelledError();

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
      ctrl.abort();
      await sink.abort();
      if (isControllerCancelled(ctrl) || isAbortError(err)) throw createCancelledError();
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

    if (msg.action === (ACTIONS.OFFSCREEN_CANCEL || 'OFFSCREEN_CANCEL')) {
      const ctrl = msg.downloadId ? activeDownloadControllers.get(msg.downloadId) : null;
      if (ctrl) {
        ctrl.cancelled = true;
        ctrl.abort();
      }
      sendResponse({ ok: true, found: !!ctrl });
      return false;
    }

    if (msg.action === (ACTIONS.OFFSCREEN_DOWNLOAD || 'OFFSCREEN_DOWNLOAD')) {
      sendResponse({ ok: true });
      const downloadId = msg.downloadId || ('dl_' + Date.now());
      const ctrl = new AbortController();
      ctrl.cancelled = false;
      activeDownloadControllers.set(downloadId, ctrl);
      if (Array.isArray(msg.referers) && msg.referers.length > 0) {
        activeRefererByDownload.set(downloadId, msg.referers[0] || '');
      }

      let runner;
      if (msg.mediaType === 'dash') runner = downloadDashMux(msg, ctrl);
      else if (msg.mediaType === 'm3u8') runner = downloadHls(msg, ctrl);
      else runner = downloadProgressive(msg, ctrl);

      runner.catch(function (err) {
        if (isControllerCancelled(ctrl)) return;
        sendBg({
          action: ACTIONS.OFFSCREEN_ERROR || 'OFFSCREEN_ERROR',
          downloadId: msg.downloadId,
          itemId: msg.itemId,
          tabId: msg.tabId,
          message: formatStorageError(err, '下载出错')
        });
      }).finally(function () {
        activeDownloadControllers.delete(downloadId);
        activeRefererByDownload.delete(downloadId);
      });
      return false;
    }

    return false;
  });

  // Sweep any orphaned OPFS temp files left over from an abnormal browser shutdown
  gcOrphanOpfsFiles();
})();
