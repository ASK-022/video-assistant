import {
  S,
  ACTIONS,
  RULE_ID_MIN,
  RULE_ID_MAX,
  state,
  makeId,
  allocRuleId,
  getSettings,
  enrichItemWithHints,
  persistDownloadStateNow,
  broadcastDownloadProgress
} from './store.js';

const OFFSCREEN_IDLE_CLOSE_MS = 30000;
const BATCH_STALL_MS = 120000;
let idleCloseTimer = null;
let batchWatchdogTimer = null;
let offscreenCreatePromise = null;

function updateBatchWatchdog() {
  const busy = state.inFlightDownloads.size > 0 || state.batchQueue.length > 0;
  if (busy && !batchWatchdogTimer) {
    batchWatchdogTimer = setInterval(function () {
      if (chrome.runtime && typeof chrome.runtime.getPlatformInfo === 'function') {
        chrome.runtime.getPlatformInfo(function () { void chrome.runtime.lastError; });
      }
      const cutoff = Date.now() - BATCH_STALL_MS;
      let released = false;
      for (const [dlId, info] of Array.from(state.inFlightDownloads.entries())) {
        const lastTs = (info && (info.lastProgressAt || info.startedAt)) || 0;
        if (lastTs > 0 && lastTs < cutoff) {
          state.inFlightDownloads.delete(dlId);
          released = true;
        }
      }
      if (released) {
        persistDownloadStateNow();
        processBatchQueue();
      }
      updateBatchWatchdog();
    }, 20000);
  } else if (!busy && batchWatchdogTimer) {
    clearInterval(batchWatchdogTimer);
    batchWatchdogTimer = null;
  }
}

export async function clearStaleDnrRules() {
  try {
    const rules = await chrome.declarativeNetRequest.getSessionRules();
    const removeIds = (rules || [])
      .filter(function (r) { return r.id >= RULE_ID_MIN && r.id <= RULE_ID_MAX; })
      .map(function (r) { return r.id; });
    if (removeIds.length) {
      await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: removeIds });
    }
  } catch (err) {
    S.debugLog('downloader', 'clearStaleDnrRules failed', err);
  }
}

function cancelOffscreenIdleClose() {
  if (idleCloseTimer) {
    clearTimeout(idleCloseTimer);
    idleCloseTimer = null;
  }
}

export function scheduleOffscreenIdleClose() {
  cancelOffscreenIdleClose();
  if (state.inFlightDownloads.size > 0 || state.chromeDownloadMap.size > 0 || state.batchQueue.length > 0) {
    return;
  }
  idleCloseTimer = setTimeout(async function () {
    idleCloseTimer = null;
    if (state.inFlightDownloads.size > 0 || state.chromeDownloadMap.size > 0 || state.batchQueue.length > 0) {
      return;
    }
    try {
      const contexts = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
      if (contexts && contexts.length > 0) {
        await chrome.offscreen.closeDocument();
      }
    } catch (err) {
      S.debugLog('downloader', 'closeDocument skipped', err);
    }
  }, OFFSCREEN_IDLE_CLOSE_MS);
}

export async function ensureOffscreenDocument() {
  cancelOffscreenIdleClose();
  const contexts = await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
  if (contexts && contexts.length > 0) return;
  if (offscreenCreatePromise) {
    await offscreenCreatePromise;
    return;
  }
  offscreenCreatePromise = chrome.offscreen.createDocument({
    url: 'src/offscreen.html',
    reasons: ['BLOBS'],
    justification: 'Fetch videos/images with Referer header, mux DASH fMP4, merge HLS, and stream via OPFS.'
  }).finally(function () {
    offscreenCreatePromise = null;
  });
  await offscreenCreatePromise;
}

function addExactHost(set, url, includeParent) {
  const parsed = S.safeParseUrl(url);
  if (!parsed || !parsed.hostname) return;
  const h = parsed.hostname.toLowerCase();
  set.add(h);
  if (includeParent) {
    const parts = h.split('.');
    if (parts.length >= 2) set.add(parts.slice(-2).join('.'));
  }
}

// Bug #2 fix: scope DNR Referer rule ONLY to domains used by this download (no cross-platform clobber)
export function buildRequestDomains(item, primaryUrl) {
  const domains = new Set();
  const isHls = item && item.mediaType === 'm3u8';
  addExactHost(domains, primaryUrl, isHls);
  if (item) {
    if (item.audioUrl) addExactHost(domains, item.audioUrl, false);
    if (Array.isArray(item.fallbackUrls)) {
      item.fallbackUrls.forEach(function (u) { addExactHost(domains, u, false); });
    }
    if (Array.isArray(item.videoFallbackUrls)) {
      item.videoFallbackUrls.forEach(function (u) { addExactHost(domains, u, false); });
    }
    if (Array.isArray(item.audioFallbackUrls)) {
      item.audioFallbackUrls.forEach(function (u) { addExactHost(domains, u, false); });
    }
    if (isHls && item.platform && S.PLATFORM_CDN_DOMAINS[item.platform]) {
      S.PLATFORM_CDN_DOMAINS[item.platform].forEach(function (d) { domains.add(d); });
    }
  }
  return Array.from(domains);
}

export async function setDnrRefererRule(ruleId, requestDomains, refererValue) {
  if (!requestDomains || !requestDomains.length) return;
  const requestHeaders = [{ header: 'Origin', operation: 'remove' }];
  if (refererValue) {
    requestHeaders.push({ header: 'Referer', operation: 'set', value: refererValue });
  } else {
    requestHeaders.push({ header: 'Referer', operation: 'remove' });
  }

  await chrome.declarativeNetRequest.updateSessionRules({
    removeRuleIds: [ruleId],
    addRules: [
      {
        id: ruleId,
        priority: 10,
        action: {
          type: 'modifyHeaders',
          requestHeaders: requestHeaders
        },
        condition: {
          tabIds: [-1],
          requestDomains: requestDomains,
          resourceTypes: ['xmlhttprequest', 'media', 'other']
        }
      }
    ]
  });
}

export async function removeDnrRule(ruleId) {
  if (!ruleId) return;
  try {
    await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [ruleId] });
  } catch (err) {
    S.debugLog('downloader', 'removeDnrRule failed', err);
  }
}

export function revokeOffscreenAsset(blobUrl, opfsFileName) {
  if (!blobUrl && !opfsFileName) return;
  chrome.runtime.sendMessage(
    {
      target: 'offscreen',
      action: ACTIONS.OFFSCREEN_REVOKE_BLOB,
      blobUrl: blobUrl || '',
      opfsFileName: opfsFileName || ''
    },
    function () { void chrome.runtime.lastError; }
  );
}

export function cleanupDownloadResources(downloadId) {
  const meta = state.downloadRuleMap.get(downloadId);
  if (meta) {
    removeDnrRule(meta.ruleId);
    state.downloadRuleMap.delete(downloadId);
  }
  state.inFlightDownloads.delete(downloadId);
  persistDownloadStateNow();
  processBatchQueue();
  updateBatchWatchdog();
  scheduleOffscreenIdleClose();
}

export function handleChromeDownloadChanged(delta) {
  if (!delta || !delta.id || !delta.state) return;
  const info = state.chromeDownloadMap.get(delta.id);
  if (!info) return;
  const st = delta.state.current;
  if (st === 'complete' || st === 'interrupted') {
    state.chromeDownloadMap.delete(delta.id);
    if (info.blobUrl || info.opfsFileName) {
      revokeOffscreenAsset(info.blobUrl, info.opfsFileName);
    }
    removeDnrRule(info.ruleId);
    state.downloadRuleMap.delete(info.downloadId);
    state.inFlightDownloads.delete(info.downloadId);
    persistDownloadStateNow();

    broadcastDownloadProgress({
      downloadId: info.downloadId,
      itemId: info.itemId,
      tabId: info.tabId,
      status: st === 'complete' ? 'complete' : 'error',
      percent: st === 'complete' ? 100 : 0,
      message: st === 'complete' ? '已保存' : '保存被中断'
    });
    processBatchQueue();
    updateBatchWatchdog();
    scheduleOffscreenIdleClose();
  }
}

// Bug #3 fix: reconcile restored chromeDownloadMap against actual browser download states after SW restart
export function reconcileDownloadsAfterWake() {
  if (state.chromeDownloadMap.size === 0) {
    if (state.batchQueue.length > 0) processBatchQueue();
    return;
  }
  if (!chrome.downloads || typeof chrome.downloads.search !== 'function') return;
  chrome.downloads.search({}, function (results) {
    const byId = new Map();
    (results || []).forEach(function (d) { byId.set(d.id, d); });
    let changed = false;
    for (const [chromeDlId, info] of Array.from(state.chromeDownloadMap.entries())) {
      const rec = byId.get(chromeDlId);
      if (!rec || rec.state === 'complete' || rec.state === 'interrupted') {
        state.chromeDownloadMap.delete(chromeDlId);
        if (info.blobUrl || info.opfsFileName) {
          revokeOffscreenAsset(info.blobUrl, info.opfsFileName);
        }
        removeDnrRule(info.ruleId);
        state.downloadRuleMap.delete(info.downloadId);
        state.inFlightDownloads.delete(info.downloadId);
        changed = true;
      }
    }
    if (changed) persistDownloadStateNow();
    if (state.batchQueue.length > 0) processBatchQueue();
    scheduleOffscreenIdleClose();
  });
}

function buildFallbackReferers(item) {
  const list = [];
  const add = function (r) {
    if (list.indexOf(r) === -1) list.push(r);
  };
  const pageParsed = S.safeParseUrl(item.pageUrl);
  const pageHost = pageParsed ? pageParsed.hostname : '';

  if (item.platform === 'bilibili' || S.isBiliHost(pageHost)) {
    if (item.pageUrl) add(item.pageUrl);
    add('https://www.bilibili.com/');
    add('');
    return list;
  }
  if (item.platform === 'xhs' || S.isXhsHost(pageHost)) {
    add('https://www.xiaohongshu.com/');
    if (item.referer) add(item.referer);
    add('');
    return list;
  }

  if (item.referer) add(item.referer);
  if (pageParsed) add(pageParsed.origin + '/');
  add('https://compass.jinritemai.com/');
  add('https://www.douyin.com/');
  add('');
  return list;
}

function hasHostPermissionForUrl(url) {
  return new Promise(function (resolve) {
    if (!chrome.permissions || typeof chrome.permissions.contains !== 'function') {
      resolve(true);
      return;
    }
    const parsed = S.safeParseUrl(url);
    if (!parsed) {
      resolve(false);
      return;
    }
    chrome.permissions.contains({ origins: [parsed.origin + '/*'] }, function (granted) {
      resolve(!!granted);
    });
  });
}

export async function startDownloadForItem(item, tabId, preallocatedId) {
  const downloadId = preallocatedId || makeId('dl');
  // Reserve concurrency slot synchronously before any await
  const nowTs = Date.now();
  state.inFlightDownloads.set(downloadId, { itemId: item.id, tabId: tabId, startedAt: nowTs, lastProgressAt: nowTs });
  updateBatchWatchdog();

  const settings = await getSettings();
  enrichItemWithHints(tabId, item);
  const pageParsed = S.safeParseUrl(item.pageUrl || '');
  const isBiliItem = item.platform === 'bilibili' || (pageParsed && S.isBiliHost(pageParsed.hostname));
  if (isBiliItem && (!item.title || !S.cleanBiliTitle(item.title))) {
    const cachedTab = tabId >= 0 ? state.tabUrlMap[tabId] : null;
    const rawTabTitle = cachedTab && cachedTab.title ? S.cleanBiliTitle(cachedTab.title) : '';
    if (rawTabTitle) item.title = rawTabTitle;
  }

  const isDash = item.mediaType === 'dash';
  const useUrl = (isDash || settings.preferH264 || !item.altUrl) ? item.url : item.altUrl;
  const ruleId = allocRuleId();
  const requestDomains = buildRequestDomains(item, useUrl);
  const fallbackReferers = buildFallbackReferers(item);
  const initialReferer = fallbackReferers[0] || '';
  const filename = S.buildDownloadPath(item, settings);

  // Graceful Phase 3 fallback: if a non-DASH exotic host lacks permission, download directly via browser manager
  if (!isDash && item.mediaType !== 'm3u8') {
    const permitted = await hasHostPermissionForUrl(useUrl);
    if (!permitted) {
      broadcastDownloadProgress({
        downloadId: downloadId,
        itemId: item.id,
        tabId: tabId,
        status: 'downloading',
        percent: 5,
        message: '直链下载中...'
      });
      chrome.downloads.download(
        { url: useUrl, filename: filename, saveAs: false, conflictAction: 'uniquify' },
        function (chromeDownloadId) {
          if (chrome.runtime.lastError || !chromeDownloadId) {
            state.inFlightDownloads.delete(downloadId);
            broadcastDownloadProgress({
              downloadId: downloadId,
              itemId: item.id,
              tabId: tabId,
              status: 'error',
              percent: 0,
              message: (chrome.runtime.lastError && chrome.runtime.lastError.message) || '当前站点未授权后台拉流，直链下载失败'
            });
            processBatchQueue();
            return;
          }
          state.chromeDownloadMap.set(chromeDownloadId, {
            downloadId: downloadId,
            itemId: item.id,
            tabId: tabId,
            blobUrl: '',
            opfsFileName: '',
            ruleId: 0
          });
          persistDownloadStateNow();
        }
      );
      return { ok: true, downloadId: downloadId, filename: filename };
    }
  }

  state.downloadRuleMap.set(downloadId, { ruleId: ruleId, requestDomains: requestDomains });
  persistDownloadStateNow();

  const initMsg = isDash
    ? '准备下载并合成 MP4...'
    : (item.mediaType === 'm3u8' ? '正在解析 M3U8...' : (item.mediaType === 'image' ? '正在下载原图...' : '准备下载...'));

  broadcastDownloadProgress({
    downloadId: downloadId,
    itemId: item.id,
    tabId: tabId,
    status: 'downloading',
    percent: 0,
    loaded: 0,
    total: item.size || 0,
    message: initMsg
  });

  try {
    await ensureOffscreenDocument();
    await setDnrRefererRule(ruleId, requestDomains, initialReferer);

    chrome.runtime.sendMessage(
      {
        target: 'offscreen',
        action: ACTIONS.OFFSCREEN_DOWNLOAD,
        downloadId: downloadId,
        itemId: item.id,
        tabId: tabId,
        url: useUrl,
        fallbackUrls: item.fallbackUrls || [],
        audioUrl: item.audioUrl || '',
        videoFallbackUrls: item.videoFallbackUrls || [],
        audioFallbackUrls: item.audioFallbackUrls || [],
        mediaType: item.mediaType || 'video',
        convertWebpToPng: settings.convertWebpToPng !== false,
        referers: fallbackReferers,
        filename: filename
      },
      function () {
        if (chrome.runtime.lastError) {
          cleanupDownloadResources(downloadId);
          broadcastDownloadProgress({
            downloadId: downloadId,
            itemId: item.id,
            tabId: tabId,
            status: 'error',
            percent: 0,
            message: '后台下载通道启动失败'
          });
        }
      }
    );
    return { ok: true, downloadId: downloadId, filename: filename };
  } catch (err) {
    cleanupDownloadResources(downloadId);
    broadcastDownloadProgress({
      downloadId: downloadId,
      itemId: item.id,
      tabId: tabId,
      status: 'error',
      percent: 0,
      message: (err && err.message) || '启动下载失败'
    });
    return { ok: false, message: (err && err.message) || '启动下载失败' };
  }
}

// Bug #1 fix: real concurrency cap driven by inFlightDownloads.size (released on complete/error/interrupted)
export function processBatchQueue() {
  if (!state.batchQueue.length) return;
  const maxConc = state.batchQueue[0].item && state.batchQueue[0].item.mediaType === 'image' ? 3 : 2;
  while (state.inFlightDownloads.size < maxConc && state.batchQueue.length > 0) {
    const task = state.batchQueue.shift();
    if (!task || !task.item) continue;
    const downloadId = makeId('dl');
    const nowTs = Date.now();
    state.inFlightDownloads.set(downloadId, { itemId: task.item.id, tabId: task.tabId, startedAt: nowTs, lastProgressAt: nowTs });
    persistDownloadStateNow();
    startDownloadForItem(task.item, task.tabId, downloadId);
  }
  updateBatchWatchdog();
}
