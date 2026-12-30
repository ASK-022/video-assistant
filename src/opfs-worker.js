(function () {
  'use strict';

  const OPFS_DIR_NAME = 'va_downloads';
  const handles = new Map(); // fileName -> { syncHandle, fileHandle }
  let dirPromise = null;

  function getDir() {
    if (dirPromise) return dirPromise;
    if (typeof navigator === 'undefined' || !navigator.storage || typeof navigator.storage.getDirectory !== 'function') {
      return Promise.resolve(null);
    }
    dirPromise = navigator.storage.getDirectory()
      .then(function (root) {
        return root.getDirectoryHandle(OPFS_DIR_NAME, { create: true });
      })
      .catch(function (err) {
        dirPromise = null;
        throw err;
      });
    return dirPromise;
  }

  function sanitizeName(name) {
    return String(name || ('va_' + Date.now())).replace(/[^a-zA-Z0-9._-]/g, '_');
  }

  function closeQuietly(entry) {
    if (!entry || !entry.syncHandle) return;
    try {
      entry.syncHandle.close();
    } catch (_) {
      // Ignore already-closed handles
    }
    entry.syncHandle = null;
  }

  async function handleMessage(msg) {
    const cmd = msg.cmd;
    const fileName = sanitizeName(msg.fileName);

    if (cmd === 'open') {
      const dir = await getDir();
      if (!dir) {
        return { ok: false, unsupported: true, error: 'OPFS unavailable' };
      }
      const prev = handles.get(fileName);
      if (prev) {
        closeQuietly(prev);
        handles.delete(fileName);
      }
      const fileHandle = await dir.getFileHandle(fileName, { create: true });
      if (typeof fileHandle.createSyncAccessHandle !== 'function') {
        return { ok: false, unsupported: true, error: 'createSyncAccessHandle unavailable' };
      }
      let syncHandle;
      try {
        syncHandle = await fileHandle.createSyncAccessHandle();
      } catch (err) {
        return { ok: false, unsupported: true, error: (err && err.message) || 'sync handle open failed' };
      }
      if (msg.truncate !== false) {
        syncHandle.truncate(0);
      }
      handles.set(fileName, { syncHandle: syncHandle, fileHandle: fileHandle });
      return { ok: true, fileName: fileName };
    }

    if (cmd === 'writeAt') {
      const entry = handles.get(fileName);
      if (!entry || !entry.syncHandle) {
        return { ok: false, error: 'File handle not open: ' + fileName };
      }
      const u8 = msg.data instanceof Uint8Array ? msg.data : new Uint8Array(msg.data);
      const baseOffset = Number(msg.offset) || 0;
      let written = 0;
      while (written < u8.byteLength) {
        const n = entry.syncHandle.write(u8.subarray(written), { at: baseOffset + written });
        if (!n || n <= 0) {
          return { ok: false, error: 'OPFS short write' };
        }
        written += n;
      }
      return { ok: true, written: written };
    }

    if (cmd === 'close') {
      const entry = handles.get(fileName);
      if (!entry || !entry.syncHandle) {
        return { ok: true, size: 0 };
      }
      entry.syncHandle.flush();
      const size = entry.syncHandle.getSize();
      closeQuietly(entry);
      handles.delete(fileName);
      return { ok: true, size: size, fileName: fileName };
    }

    if (cmd === 'abort') {
      const entry = handles.get(fileName);
      if (entry) {
        closeQuietly(entry);
        handles.delete(fileName);
      }
      try {
        const dir = await getDir();
        if (dir) await dir.removeEntry(fileName);
      } catch (err) {
        if (!err || err.name !== 'NotFoundError') {
          return { ok: false, error: (err && err.message) || 'removeEntry failed' };
        }
      }
      return { ok: true };
    }

    return { ok: false, error: 'Unknown worker cmd: ' + cmd };
  }

  self.onmessage = function (event) {
    const msg = event && event.data;
    if (!msg || !msg.reqId) return;
    handleMessage(msg)
      .then(function (res) {
        self.postMessage(Object.assign({ reqId: msg.reqId }, res));
      })
      .catch(function (err) {
        self.postMessage({
          reqId: msg.reqId,
          ok: false,
          error: (err && err.message) || String(err || 'worker error'),
          name: (err && err.name) || ''
        });
      });
  };
})();
