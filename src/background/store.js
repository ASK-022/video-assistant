import '../shared.js';

export const S = globalThis.VideoAssistantShared;
export const ACTIONS = S.ACTIONS;

export const MAX_ITEMS_PER_TAB = 100;
export const MAX_HINTS_PER_TAB = 80;
export const MAX_ACTIVE_DOWNLOADS = 50;
export const COMPLETED_DOWNLOAD_TTL_MS = 5 * 60 * 1000;
export const RULE_ID_MIN = 10001;
export const RULE_ID_MAX = 19999;

export const state = {
  hydrated: false,
  hydratePromise: null,
  tabMedia: {},
  tabMetaHints: {},
  tabMseInfo: {},
  tabLastAudioTs: {},
  tabOriginMap: {},
  tabRouteKeyMap: {},
  tabPageRouteMap: {},
  tabSplitCandidates: {},
  tabActiveVideo: {},
  tabUrlMap: {},
  cachedSettings: null,
  activeDownloads: {},
  chromeDownloadMap: new Map(),
  downloadRuleMap: new Map(),
  inFlightDownloads: new Map(),
  batchQueue: [],
  nextRuleId: RULE_ID_MIN,
  seqId: 1
};

let persistTimer = null;
let downloadPersistTimer = null;
const tabNotifyTimers = {};
let settingsChangeListener = null;

export function setOnSettingsChanged(fn) {
  settingsChangeListener = fn;
}

export function makeId(prefix) {
  return prefix + '_' + Date.now().toString(36) + '_' + (state.seqId++);
}

export function allocRuleId() {
  const id = state.nextRuleId++;
  if (state.nextRuleId > RULE_ID_MAX) state.nextRuleId = RULE_ID_MIN;
  return id;
}

function buildSessionSnapshot() {
  return {
    tabMedia: state.tabMedia,
    tabOriginMap: state.tabOriginMap,
    tabRouteKeyMap: state.tabRouteKeyMap,
    tabPageRouteMap: state.tabPageRouteMap,
    tabActiveVideo: state.tabActiveVideo,
    chromeDownloadEntries: Array.from(state.chromeDownloadMap.entries()),
    downloadRuleEntries: Array.from(state.downloadRuleMap.entries()),
    batchQueue: state.batchQueue
  };
}

function pruneSessionMediaForQuota() {
  const tabIds = Object.keys(state.tabMedia);
  if (tabIds.length > 15) {
    const scored = tabIds.map(function (tid) {
      const list = state.tabMedia[tid] || [];
      const latest = list.length ? (list[0].ts || 0) : 0;
      return { tid: tid, latest: latest };
    }).sort(function (a, b) { return b.latest - a.latest; });
    for (let i = 15; i < scored.length; i++) {
      delete state.tabMedia[scored[i].tid];
    }
  }
  Object.keys(state.tabMedia).forEach(function (tid) {
    if (Array.isArray(state.tabMedia[tid]) && state.tabMedia[tid].length > 50) {
      state.tabMedia[tid].length = 50;
    }
  });
}

function safeSessionSet(payload, isFullSnapshot, retried) {
  try {
    const res = chrome.storage.session.set(payload);
    if (res && typeof res.catch === 'function') {
      res.catch(function (err) {
        S.debugLog('store', 'storage.session.set failed', err);
        if (!retried && isFullSnapshot) {
          pruneSessionMediaForQuota();
          safeSessionSet(buildSessionSnapshot(), true, true);
        }
      });
    }
  } catch (err) {
    S.debugLog('store', 'storage.session.set threw', err);
  }
}

export function schedulePersist() {
  if (persistTimer) return;
  persistTimer = setTimeout(function () {
    persistTimer = null;
    safeSessionSet(buildSessionSnapshot(), true, false);
  }, 1500);
}

export function persistDownloadStateNow() {
  if (downloadPersistTimer) return;
  downloadPersistTimer = setTimeout(function () {
    downloadPersistTimer = null;
    safeSessionSet({
      chromeDownloadEntries: Array.from(state.chromeDownloadMap.entries()),
      downloadRuleEntries: Array.from(state.downloadRuleMap.entries()),
      batchQueue: state.batchQueue
    }, false, false);
  }, 150);
}

export function ensureHydrated() {
  if (state.hydrated) return Promise.resolve();
  if (state.hydratePromise) return state.hydratePromise;
  state.hydratePromise = new Promise(function (resolve) {
    chrome.storage.session.get(
      [
        'tabMedia',
        'tabOriginMap',
        'tabRouteKeyMap',
        'tabPageRouteMap',
        'tabActiveVideo',
        'chromeDownloadEntries',
        'downloadRuleEntries',
        'batchQueue'
      ],
      function (data) {
        if (data && typeof data === 'object') {
          if (data.tabMedia && typeof data.tabMedia === 'object') state.tabMedia = data.tabMedia;
          if (data.tabOriginMap && typeof data.tabOriginMap === 'object') state.tabOriginMap = data.tabOriginMap;
          if (data.tabRouteKeyMap && typeof data.tabRouteKeyMap === 'object') state.tabRouteKeyMap = data.tabRouteKeyMap;
          if (data.tabPageRouteMap && typeof data.tabPageRouteMap === 'object') state.tabPageRouteMap = data.tabPageRouteMap;
          if (data.tabActiveVideo && typeof data.tabActiveVideo === 'object') state.tabActiveVideo = data.tabActiveVideo;
          if (Array.isArray(data.chromeDownloadEntries)) {
            state.chromeDownloadMap = new Map(data.chromeDownloadEntries);
          }
          if (Array.isArray(data.downloadRuleEntries)) {
            state.downloadRuleMap = new Map(data.downloadRuleEntries);
            let maxRule = RULE_ID_MIN - 1;
            state.downloadRuleMap.forEach(function (v) {
              if (!v) return;
              if (Array.isArray(v.ruleIds)) {
                v.ruleIds.forEach(function (rid) {
                  if (rid > maxRule && rid <= RULE_ID_MAX) maxRule = rid;
                });
              } else if (v.ruleId > maxRule && v.ruleId <= RULE_ID_MAX) {
                maxRule = v.ruleId;
              }
            });
            if (maxRule >= RULE_ID_MIN) state.nextRuleId = maxRule + 1 <= RULE_ID_MAX ? maxRule + 1 : RULE_ID_MIN;
          }
          if (Array.isArray(data.batchQueue)) {
            state.batchQueue = data.batchQueue.filter(function (t) { return t && t.item && t.item.url; });
          }
        }
        state.hydrated = true;
        resolve();
      }
    );
  });
  return state.hydratePromise;
}

export function getSettings() {
  if (state.cachedSettings) return Promise.resolve(state.cachedSettings);
  return new Promise(function (resolve) {
    chrome.storage.local.get(['settings'], function (data) {
      const next = Object.assign({}, S.DEFAULT_SETTINGS, (data && data.settings) || {});
      next.minVideoSizeKB = S.parseMinVideoSizeKB(next.minVideoSizeKB);
      S.setDebugMode(!!next.debugMode);
      state.cachedSettings = next;
      resolve(next);
    });
  });
}

export function saveSettings(partial) {
  return getSettings().then(function (curr) {
    const next = Object.assign({}, curr, partial || {});
    next.minVideoSizeKB = S.parseMinVideoSizeKB(next.minVideoSizeKB);
    next.debugMode = !!next.debugMode;
    S.setDebugMode(next.debugMode);
    state.cachedSettings = next;
    if (typeof settingsChangeListener === 'function') {
      settingsChangeListener(next);
    }
    return new Promise(function (resolve) {
      chrome.storage.local.set({ settings: next }, function () {
        chrome.tabs.query({}, function (tabs) {
          (tabs || []).forEach(function (t) {
            if (!t.id) return;
            chrome.tabs.sendMessage(t.id, { action: ACTIONS.SETTINGS_UPDATED, settings: next }, function () {
              void chrome.runtime.lastError;
            });
          });
        });
        resolve(next);
      });
    });
  });
}

export function syncOptionalPermissionState() {
  if (!chrome.permissions || typeof chrome.permissions.contains !== 'function') return;
  getSettings().then(function (s) {
    if (!s || !s.universalSniff) return;
    chrome.permissions.contains({ origins: S.ALL_HTTP_URL_PATTERNS }, function (granted) {
      if (!granted) {
        saveSettings({ universalSniff: false });
      }
    });
  });
}

export function updateBadge(tabId) {
  if (!tabId || tabId < 0) return;
  const list = state.tabMedia[tabId] || [];
  const count = list.filter(function (it) { return it.mediaType !== 'audio'; }).length;
  const text = count > 0 ? (count > 99 ? '99+' : String(count)) : '';
  try {
    chrome.action.setBadgeText({ tabId: tabId, text: text });
    if (count > 0) {
      chrome.action.setBadgeBackgroundColor({ tabId: tabId, color: '#06b6d4' });
    }
  } catch (err) {
    S.debugLog('store', 'updateBadge failed', err);
  }
}

function sendTabMediaUpdateNow(tabId) {
  const items = state.tabMedia[tabId] || [];
  const activeVideo = state.tabActiveVideo[tabId] || null;
  try {
    chrome.tabs.sendMessage(tabId, { action: ACTIONS.TAB_MEDIA_UPDATED, items: items, activeVideo: activeVideo }, function () {
      void chrome.runtime.lastError;
    });
  } catch (err) {
    S.debugLog('store', 'tabs.sendMessage TAB_MEDIA_UPDATED failed', err);
  }
  try {
    chrome.runtime.sendMessage({ action: ACTIONS.TAB_MEDIA_UPDATED, tabId: tabId, items: items, activeVideo: activeVideo }, function () {
      void chrome.runtime.lastError;
    });
  } catch (err) {
    S.debugLog('store', 'runtime.sendMessage TAB_MEDIA_UPDATED failed', err);
  }
}

export function notifyMediaListCleared(tabId) {
  if (!tabId || tabId < 0) return;
  try {
    chrome.tabs.sendMessage(tabId, { action: ACTIONS.MEDIA_LIST_CLEARED }, function () {
      void chrome.runtime.lastError;
    });
  } catch (err) {
    S.debugLog('store', 'notifyMediaListCleared failed', err);
  }
}

export function notifyTabMediaUpdated(tabId, immediate) {
  updateBadge(tabId);
  if (immediate) {
    if (tabNotifyTimers[tabId]) {
      clearTimeout(tabNotifyTimers[tabId]);
      delete tabNotifyTimers[tabId];
    }
    sendTabMediaUpdateNow(tabId);
    return;
  }
  if (tabNotifyTimers[tabId]) return;
  tabNotifyTimers[tabId] = setTimeout(function () {
    delete tabNotifyTimers[tabId];
    sendTabMediaUpdateNow(tabId);
  }, 40);
}

export function notifyActiveVideoUpdated(tabId) {
  const activeVideo = state.tabActiveVideo[tabId] || null;
  try {
    chrome.runtime.sendMessage({ action: ACTIONS.ACTIVE_VIDEO_UPDATED, tabId: tabId, activeVideo: activeVideo }, function () {
      void chrome.runtime.lastError;
    });
  } catch (err) {
    S.debugLog('store', 'notifyActiveVideoUpdated failed', err);
  }
}

export function pruneActiveDownloads() {
  const now = Date.now();
  const keys = Object.keys(state.activeDownloads);
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    const entry = state.activeDownloads[k];
    if (!entry) {
      delete state.activeDownloads[k];
      continue;
    }
    const isTerminal = entry.status === 'complete' || entry.status === 'error' || entry.status === 'cancelled';
    if (isTerminal && now - (entry.updatedAt || 0) > COMPLETED_DOWNLOAD_TTL_MS) {
      delete state.activeDownloads[k];
    }
  }
  const remaining = Object.keys(state.activeDownloads);
  if (remaining.length > MAX_ACTIVE_DOWNLOADS) {
    const sortedTerminal = remaining
      .filter(function (k) {
        const st = state.activeDownloads[k] && state.activeDownloads[k].status;
        return st === 'complete' || st === 'error' || st === 'cancelled';
      })
      .sort(function (a, b) {
        return (state.activeDownloads[a].updatedAt || 0) - (state.activeDownloads[b].updatedAt || 0);
      });
    let excess = remaining.length - MAX_ACTIVE_DOWNLOADS;
    for (let i = 0; i < sortedTerminal.length && excess > 0; i++) {
      delete state.activeDownloads[sortedTerminal[i]];
      excess--;
    }
  }
}

export function broadcastDownloadProgress(payload) {
  if (payload && payload.downloadId) {
    state.activeDownloads[payload.downloadId] = Object.assign(
      {},
      state.activeDownloads[payload.downloadId] || {},
      payload,
      { updatedAt: Date.now() }
    );
    const slot = state.inFlightDownloads.get(payload.downloadId);
    if (slot) {
      slot.lastProgressAt = Date.now();
    }
    pruneActiveDownloads();
  }
  try {
    chrome.runtime.sendMessage(Object.assign({ action: ACTIONS.DOWNLOAD_PROGRESS }, payload), function () {
      void chrome.runtime.lastError;
    });
  } catch (err) {
    S.debugLog('store', 'runtime DOWNLOAD_PROGRESS failed', err);
  }
  if (payload && payload.tabId && payload.tabId > 0) {
    try {
      chrome.tabs.sendMessage(
        payload.tabId,
        Object.assign({ action: ACTIONS.DOWNLOAD_PROGRESS }, payload),
        function () {
          void chrome.runtime.lastError;
        }
      );
    } catch (err) {
      S.debugLog('store', 'tabs DOWNLOAD_PROGRESS failed', err);
    }
  }
}

export function cleanupTabState(tabId) {
  delete state.tabMedia[tabId];
  delete state.tabMetaHints[tabId];
  delete state.tabMseInfo[tabId];
  delete state.tabLastAudioTs[tabId];
  delete state.tabOriginMap[tabId];
  delete state.tabRouteKeyMap[tabId];
  delete state.tabPageRouteMap[tabId];
  delete state.tabSplitCandidates[tabId];
  delete state.tabActiveVideo[tabId];
  delete state.tabUrlMap[tabId];
  if (tabNotifyTimers[tabId]) {
    clearTimeout(tabNotifyTimers[tabId]);
    delete tabNotifyTimers[tabId];
  }
  schedulePersist();
}

export function enrichItemWithHints(tabId, item) {
  const hints = state.tabMetaHints[tabId] || [];
  if (!hints.length) return item;

  let matched = null;
  const itemAwemeId = item.awemeId ? String(item.awemeId) : '';
  for (let i = 0; i < hints.length; i++) {
    const h = hints[i];
    if (
      itemAwemeId && h.awemeId &&
      (itemAwemeId === String(h.awemeId) || itemAwemeId.startsWith(String(h.awemeId) + '_'))
    ) {
      matched = h;
      break;
    }
  }
  if (!matched && itemAwemeId) {
    for (let i = 0; i < hints.length; i++) {
      const h = hints[i];
      if (h.bvid && itemAwemeId.startsWith(String(h.bvid) + '_')) {
        matched = h;
        break;
      }
    }
  }
  if (!matched) {
    for (let i = 0; i < hints.length; i++) {
      const h = hints[i];
      if (h.awemeId && h.awemeId.length >= 6 && item.url && item.url.includes(h.awemeId)) {
        matched = h;
        break;
      }
    }
  }

  const pageParsed = S.safeParseUrl(item.pageUrl || item.referer || '');
  const pageHost = pageParsed ? pageParsed.hostname : '';
  const isStrictPlatform = S.isStrictPlatformHost(pageHost);
  const onDetailPage = !!S.getTabRouteKey(item.pageUrl || '');
  if (!matched && !isStrictPlatform && !onDetailPage && (!item.title || item.source === 'sniff')) {
    const now = item.ts || Date.now();
    let burstCount = 0;
    for (let i = 0; i < hints.length; i++) {
      if (Math.abs(now - (hints[i].ts || 0)) <= 1000) burstCount++;
    }
    if (burstCount < 4) {
      for (let i = 0; i < hints.length; i++) {
        const h = hints[i];
        if (h.title && Math.abs(now - (h.ts || 0)) <= 5000) {
          matched = h;
          break;
        }
      }
    }
  }

  if (matched) {
    if (matched.authoritative) {
      if (matched.title) item.title = matched.title;
      if (matched.author) item.author = matched.author;
      if (matched.cover) item.cover = matched.cover;
    } else {
      if (!item.title && matched.title) item.title = matched.title;
      if (!item.author && matched.author) item.author = matched.author;
      if (!item.cover && matched.cover) item.cover = matched.cover;
    }
    if (!item.awemeId && matched.awemeId) item.awemeId = matched.awemeId;
  }
  return item;
}

export function addOrMergeMedia(tabId, incoming) {
  if (!tabId || tabId < 0 || !incoming || !incoming.url) return false;
  if (!/^https?:\/\//i.test(incoming.url)) return false;

  if (!state.tabMedia[tabId]) state.tabMedia[tabId] = [];
  const list = state.tabMedia[tabId];
  const dedupKey = (incoming.mediaType || 'video') + '|' + S.normalizeMediaDedupKey(incoming.url);

  const now = Date.now();
  const normalized = {
    id: makeId('m'),
    url: incoming.url,
    altUrl: incoming.altUrl || '',
    altCodec: incoming.altCodec || '',
    altFallbackUrls: Array.isArray(incoming.altFallbackUrls) ? incoming.altFallbackUrls : [],
    audioUrl: incoming.audioUrl || '',
    videoFallbackUrls: Array.isArray(incoming.videoFallbackUrls) ? incoming.videoFallbackUrls : [],
    audioFallbackUrls: Array.isArray(incoming.audioFallbackUrls) ? incoming.audioFallbackUrls : [],
    fallbackUrls: Array.isArray(incoming.fallbackUrls) ? incoming.fallbackUrls : [],
    mediaType: incoming.mediaType || 'video',
    platform: incoming.platform || '',
    source: incoming.source || 'sniff',
    title: incoming.title || '',
    author: incoming.author || '',
    cover: incoming.cover || '',
    awemeId: incoming.awemeId || '',
    imageIndex: typeof incoming.imageIndex === 'number' ? incoming.imageIndex : undefined,
    isOriginalImage: !!incoming.isOriginalImage,
    isCover: !!incoming.isCover,
    isLivePhoto: !!incoming.isLivePhoto,
    livePhotoIndex: typeof incoming.livePhotoIndex === 'number' ? incoming.livePhotoIndex : undefined,
    codec: incoming.codec || '',
    quality: incoming.quality || '',
    width: Number(incoming.width) || 0,
    height: Number(incoming.height) || 0,
    size: Number(incoming.size) || 0,
    duration: Number(incoming.duration) || 0,
    pageUrl: incoming.pageUrl || '',
    referer: incoming.referer || '',
    siteLabel: incoming.siteLabel || S.getSiteLabel(incoming.pageUrl || incoming.referer || ''),
    splitDashWarning: !!incoming.splitDashWarning,
    expiresAt: S.detectUrlExpiry(incoming.url),
    dedupKey: dedupKey,
    ts: incoming.ts || now
  };

  enrichItemWithHints(tabId, normalized);

  if (
    normalized.source === 'api' &&
    (normalized.mediaType === 'video' || normalized.mediaType === 'dash') &&
    normalized.awemeId
  ) {
    const routeKey = S.getTabRouteKey(normalized.pageUrl || '');
    const routeId = S.getRouteEntityId(routeKey);
    if (routeId && routeKey.startsWith('dy:') && String(normalized.awemeId) === routeId) {
      for (let i = list.length - 1; i >= 0; i--) {
        const existing = list[i];
        if (existing.source === 'sniff' && (!existing.awemeId || String(existing.awemeId) === routeId)) {
          list.splice(i, 1);
        }
      }
    }
  }

  const existingIdx = list.findIndex(function (it) {
    if (it.dedupKey === dedupKey) return true;
    if (normalized.mediaType === 'dash' && it.mediaType === 'dash' && normalized.awemeId && it.awemeId === normalized.awemeId) {
      return true;
    }
    if (
      normalized.mediaType === 'image' &&
      it.mediaType === 'image' &&
      normalized.awemeId &&
      it.awemeId === normalized.awemeId &&
      normalized.imageIndex !== undefined &&
      it.imageIndex === normalized.imageIndex
    ) {
      return true;
    }
    if (
      normalized.mediaType === 'video' &&
      it.mediaType === 'video' &&
      !normalized.isLivePhoto &&
      !it.isLivePhoto &&
      normalized.source === 'api' &&
      it.source === 'api' &&
      normalized.awemeId &&
      it.awemeId === normalized.awemeId
    ) {
      return true;
    }
    return false;
  });

  if (existingIdx >= 0) {
    const prev = list[existingIdx];
    const preferIncoming = (normalized.source === 'api' && prev.source !== 'api') ||
      (normalized.isOriginalImage && !prev.isOriginalImage);

    if (preferIncoming || normalized.source === prev.source) {
      prev.url = normalized.url;
      if (normalized.audioUrl) prev.audioUrl = normalized.audioUrl;
      if (normalized.videoFallbackUrls.length) prev.videoFallbackUrls = normalized.videoFallbackUrls;
      if (normalized.audioFallbackUrls.length) prev.audioFallbackUrls = normalized.audioFallbackUrls;
      if (normalized.fallbackUrls.length) prev.fallbackUrls = normalized.fallbackUrls;
      if (normalized.altUrl) prev.altUrl = normalized.altUrl;
      if (normalized.altCodec) prev.altCodec = normalized.altCodec;
      if (normalized.altFallbackUrls.length) prev.altFallbackUrls = normalized.altFallbackUrls;
    }
    prev.expiresAt = normalized.expiresAt || prev.expiresAt;
    prev.ts = normalized.ts;
    if (normalized.size > (prev.size || 0)) prev.size = normalized.size;
    if (preferIncoming) {
      prev.source = normalized.source;
      if (normalized.isOriginalImage) prev.isOriginalImage = true;
    }
    if (normalized.platform && !prev.platform) prev.platform = normalized.platform;
    if (normalized.title && (!prev.title || prev.source !== 'api')) prev.title = normalized.title;
    if (normalized.author && !prev.author) prev.author = normalized.author;
    if (normalized.cover && !prev.cover) prev.cover = normalized.cover;
    if (normalized.awemeId && !prev.awemeId) prev.awemeId = normalized.awemeId;
    if (normalized.codec && !prev.codec) prev.codec = normalized.codec;
    if (normalized.quality && !prev.quality) prev.quality = normalized.quality;
    if (normalized.width && !prev.width) prev.width = normalized.width;
    if (normalized.height && !prev.height) prev.height = normalized.height;
    if (normalized.duration && !prev.duration) prev.duration = normalized.duration;
    if (normalized.referer) prev.referer = normalized.referer;
    if (normalized.splitDashWarning) prev.splitDashWarning = true;
    if (existingIdx > 0 && normalized.mediaType !== 'image') {
      list.splice(existingIdx, 1);
      list.unshift(prev);
    }
    schedulePersist();
    return true;
  }

  list.unshift(normalized);
  if (list.length > MAX_ITEMS_PER_TAB) list.length = MAX_ITEMS_PER_TAB;
  schedulePersist();
  return true;
}

export function findItemById(tabId, itemId) {
  if (tabId && state.tabMedia[tabId]) {
    const found = state.tabMedia[tabId].find(function (it) { return it.id === itemId; });
    if (found) return { item: found, tabId: tabId };
  }
  const keys = Object.keys(state.tabMedia);
  for (let i = 0; i < keys.length; i++) {
    const tid = Number(keys[i]);
    const found = (state.tabMedia[tid] || []).find(function (it) { return it.id === itemId; });
    if (found) return { item: found, tabId: tid };
  }
  return null;
}
