/* global importScripts, DyCompassShared */
importScripts('shared.js');

const S = globalThis.DyCompassShared;

const MAX_ITEMS_PER_TAB = 100;
const MAX_HINTS_PER_TAB = 80;
const RULE_ID_MIN = 10001;
const RULE_ID_MAX = 19999;

const CDN_REFERER_DOMAINS = [
  'douyinvod.com',
  'bytevcloudapi.com',
  'zjcdn.com',
  'snssdk.com',
  'ixigua.com',
  'volccdn.com',
  'volces.com',
  'ecombdimg.com',
  'bytedtos.com',
  'amemv.com',
  'pstatp.com',
  'douyinpic.com',
  'byteimg.com',
  'xhscdn.com',
  'xhscdn.net',
  'xiaohongshu.com',
  'ci.xiaohongshu.com',
  'bilivideo.com',
  'bilivideo.cn',
  'hdslb.com',
  'biliapi.net',
  'akamaized.net',
  'szbdyd.com'
];

let hydrated = false;
let hydratePromise = null;
let persistTimer = null;

let tabMedia = {}; // tabId -> MediaItem[]
let tabMetaHints = {}; // tabId -> MetaHint[]
let tabMseInfo = {}; // tabId -> { blobUrl, hasVideoBuffer, hasAudioBuffer, isSplitDash, ts }
let tabLastAudioTs = {}; // tabId -> number
let tabOriginMap = {}; // tabId -> origin string
let tabRouteKeyMap = {}; // tabId -> detail-page route key (dy/xhs/bili)
let tabPageRouteMap = {}; // tabId -> page/section route key (dy/xhs/bili)
let tabSplitCandidates = {}; // tabId -> recent split DASH track candidates
let tabActiveVideo = {}; // tabId -> { awemeId, title, author, cover, duration, ts }
let tabUrlMap = {}; // tabId -> { url, title }
let cachedSettings = null;

function getTabRouteKey(url) {
  const parsed = S.safeParseUrl(url);
  if (!parsed) return '';
  if (S.isDouyinHost(parsed.hostname)) {
    const m = parsed.pathname.match(/\/(?:video|note)\/(\d{10,})/);
    if (m) return 'dy:' + m[1];
    const mid = parsed.searchParams.get('modal_id') || '';
    if (/^\d{10,}$/.test(mid)) return 'dy:' + mid;
  }
  if (S.isXhsHost(parsed.hostname)) {
    const m = parsed.pathname.match(/\/(?:explore|discovery\/item|note)\/([a-zA-Z0-9]+)/);
    if (m) return 'xhs:' + m[1];
  }
  if (S.isBiliHost(parsed.hostname)) {
    const bv = parsed.pathname.match(/\/video\/(BV[a-zA-Z0-9]+)/i);
    if (bv) {
      const p = parseInt(parsed.searchParams.get('p') || '1', 10) || 1;
      return 'bili:' + bv[1] + '_p' + p;
    }
    const ep = parsed.pathname.match(/\/bangumi\/play\/ep(\d+)/i);
    if (ep) return 'bili:ep' + ep[1];
  }
  return '';
}

function getRouteEntityId(routeKey) {
  if (!routeKey) return '';
  const idx = routeKey.indexOf(':');
  return idx >= 0 ? routeKey.slice(idx + 1) : '';
}

function getTabPageRouteKey(url) {
  const parsed = S.safeParseUrl(url);
  if (!parsed) return '';
  const path = parsed.pathname.replace(/\/+$/, '') || '/';
  if (S.isDouyinHost(parsed.hostname)) {
    const dk = getTabRouteKey(url);
    if (dk) return 'detail:' + dk;
    const um = path.match(/^\/user\/([^/]+)/i);
    if (um) return 'dy:page:/user/' + um[1] + ':' + (parsed.searchParams.get('showTab') || 'post');
    const sm = path.match(/^\/search\/([^/]+)/i);
    if (sm) return 'dy:page:/search/' + sm[1];
    return 'dy:page:' + path;
  }
  if (S.isXhsHost(parsed.hostname)) {
    const dk = getTabRouteKey(url);
    if (dk) return 'detail:' + dk;
    const um = path.match(/^\/user\/profile\/([^/]+)/i);
    if (um) return 'xhs:page:/user/' + um[1];
    if (path === '/search_result') return 'xhs:page:/search:' + (parsed.searchParams.get('keyword') || '');
    return 'xhs:page:' + path;
  }
  if (S.isBiliHost(parsed.hostname)) {
    const dk = getTabRouteKey(url);
    if (dk) return 'detail:' + dk;
    if (/^\/opus\/\d+|^\/read\/cv\d+/i.test(path)) return 'bili:detail:' + path;
    return 'bili:page:' + parsed.hostname.toLowerCase() + path;
  }
  return '';
}

const reqHeadersCache = new Map();
const activeDownloads = {};
const chromeDownloadMap = new Map();
const downloadRuleMap = new Map();

const batchQueue = [];
let activeBatchCount = 0;
let nextRuleId = RULE_ID_MIN;
let seqId = 1;

function makeId(prefix) {
  return prefix + '_' + Date.now().toString(36) + '_' + (seqId++);
}

function allocRuleId() {
  const id = nextRuleId++;
  if (nextRuleId > RULE_ID_MAX) nextRuleId = RULE_ID_MIN;
  return id;
}

function ensureHydrated() {
  if (hydrated) return Promise.resolve();
  if (hydratePromise) return hydratePromise;
  hydratePromise = new Promise(function (resolve) {
    chrome.storage.session.get(['tabMedia', 'tabOriginMap'], function (data) {
      if (data && data.tabMedia && typeof data.tabMedia === 'object') {
        tabMedia = data.tabMedia;
      }
      if (data && data.tabOriginMap && typeof data.tabOriginMap === 'object') {
        tabOriginMap = data.tabOriginMap;
      }
      hydrated = true;
      resolve();
    });
  });
  return hydratePromise;
}

function schedulePersist() {
  if (persistTimer) return;
  persistTimer = setTimeout(function () {
    persistTimer = null;
    try {
      chrome.storage.session.set({
        tabMedia: tabMedia,
        tabOriginMap: tabOriginMap
      });
    } catch (_) {}
  }, 1500);
}

function getSettings() {
  if (cachedSettings) return Promise.resolve(cachedSettings);
  return new Promise(function (resolve) {
    chrome.storage.local.get(['settings'], function (data) {
      cachedSettings = Object.assign({}, S.DEFAULT_SETTINGS, (data && data.settings) || {});
      resolve(cachedSettings);
    });
  });
}

function saveSettings(partial) {
  return getSettings().then(function (curr) {
    const next = Object.assign({}, curr, partial || {});
    if (typeof next.minVideoSizeKB === 'string') {
      next.minVideoSizeKB = Math.max(0, parseInt(next.minVideoSizeKB, 10) || 100);
    }
    cachedSettings = next;
    registerWebRequestListeners(!!next.universalSniff);
    return new Promise(function (resolve) {
      chrome.storage.local.set({ settings: next }, function () {
        chrome.tabs.query({}, function (tabs) {
          (tabs || []).forEach(function (t) {
            if (!t.id) return;
            chrome.tabs.sendMessage(t.id, { action: 'SETTINGS_UPDATED', settings: next }, function () {
              void chrome.runtime.lastError;
            });
          });
        });
        resolve(next);
      });
    });
  });
}

async function clearStaleDnrRules() {
  try {
    const rules = await chrome.declarativeNetRequest.getSessionRules();
    const removeIds = (rules || [])
      .filter(function (r) { return r.id >= RULE_ID_MIN && r.id <= RULE_ID_MAX; })
      .map(function (r) { return r.id; });
    if (removeIds.length) {
      await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: removeIds });
    }
  } catch (_) {}
}

chrome.runtime.onInstalled.addListener(function () {
  clearStaleDnrRules();
});

chrome.runtime.onStartup.addListener(function () {
  clearStaleDnrRules();
});

function updateBadge(tabId) {
  if (!tabId || tabId < 0) return;
  const list = tabMedia[tabId] || [];
  const count = list.filter(function (it) { return it.mediaType !== 'audio'; }).length;
  const text = count > 0 ? (count > 99 ? '99+' : String(count)) : '';
  try {
    chrome.action.setBadgeText({ tabId: tabId, text: text });
    if (count > 0) {
      chrome.action.setBadgeBackgroundColor({ tabId: tabId, color: '#06b6d4' });
    }
  } catch (_) {}
}

const tabNotifyTimers = {};

function sendTabMediaUpdateNow(tabId) {
  const items = tabMedia[tabId] || [];
  const activeVideo = tabActiveVideo[tabId] || null;
  try {
    chrome.tabs.sendMessage(tabId, { action: 'TAB_MEDIA_UPDATED', items: items, activeVideo: activeVideo }, function () {
      void chrome.runtime.lastError;
    });
  } catch (_) {}
  try {
    chrome.runtime.sendMessage({ action: 'TAB_MEDIA_UPDATED', tabId: tabId, items: items, activeVideo: activeVideo }, function () {
      void chrome.runtime.lastError;
    });
  } catch (_) {}
}

function notifyTabMediaUpdated(tabId, immediate) {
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

function notifyActiveVideoUpdated(tabId) {
  const activeVideo = tabActiveVideo[tabId] || null;
  try {
    chrome.runtime.sendMessage({ action: 'ACTIVE_VIDEO_UPDATED', tabId: tabId, activeVideo: activeVideo }, function () {
      void chrome.runtime.lastError;
    });
  } catch (_) {}
}

function broadcastDownloadProgress(payload) {
  if (payload && payload.downloadId) {
    activeDownloads[payload.downloadId] = Object.assign(
      {},
      activeDownloads[payload.downloadId] || {},
      payload
    );
  }
  try {
    chrome.runtime.sendMessage(Object.assign({ action: 'DOWNLOAD_PROGRESS' }, payload), function () {
      void chrome.runtime.lastError;
    });
  } catch (_) {}
  if (payload && payload.tabId && payload.tabId > 0) {
    try {
      chrome.tabs.sendMessage(
        payload.tabId,
        Object.assign({ action: 'DOWNLOAD_PROGRESS' }, payload),
        function () {
          void chrome.runtime.lastError;
        }
      );
    } catch (_) {}
  }
}

chrome.tabs.onRemoved.addListener(function (tabId) {
  delete tabMedia[tabId];
  delete tabMetaHints[tabId];
  delete tabMseInfo[tabId];
  delete tabLastAudioTs[tabId];
  delete tabOriginMap[tabId];
  delete tabRouteKeyMap[tabId];
  delete tabPageRouteMap[tabId];
  delete tabSplitCandidates[tabId];
  delete tabActiveVideo[tabId];
  delete tabUrlMap[tabId];
  if (tabNotifyTimers[tabId]) {
    clearTimeout(tabNotifyTimers[tabId]);
    delete tabNotifyTimers[tabId];
  }
  schedulePersist();
});

chrome.tabs.onActivated.addListener(function (activeInfo) {
  ensureHydrated().then(function () {
    updateBadge(activeInfo.tabId);
  });
});

chrome.tabs.onUpdated.addListener(function (tabId, changeInfo, tab) {
  if (changeInfo.url || changeInfo.title) {
    const prev = tabUrlMap[tabId] || { url: '', title: '' };
    tabUrlMap[tabId] = {
      url: changeInfo.url || (tab && tab.url) || prev.url,
      title: changeInfo.title || (tab && tab.title) || prev.title
    };
  }
  if (!changeInfo.url) return;
  const parsed = S.safeParseUrl(changeInfo.url);
  if (!parsed) return;
  ensureHydrated().then(function () {
    const prevOrigin = tabOriginMap[tabId];
    const nextRouteKey = getTabRouteKey(changeInfo.url);
    const prevRouteKey = tabRouteKeyMap[tabId] || '';
    const nextPageKey = getTabPageRouteKey(changeInfo.url);
    const prevPageKey = tabPageRouteMap[tabId] || '';
    const originChanged = prevOrigin && prevOrigin !== parsed.origin;
    const pageRouteChanged = !!(prevPageKey && nextPageKey && prevPageKey !== nextPageKey);
    const detailRouteChanged = !!(nextRouteKey && prevRouteKey !== nextRouteKey);

    if (originChanged || pageRouteChanged || detailRouteChanged) {
      tabMedia[tabId] = [];
      tabMetaHints[tabId] = [];
      tabMseInfo[tabId] = null;
      delete tabLastAudioTs[tabId];
      delete tabSplitCandidates[tabId];
      delete tabActiveVideo[tabId];
      notifyTabMediaUpdated(tabId, true);
    }
    tabOriginMap[tabId] = parsed.origin;
    tabRouteKeyMap[tabId] = nextRouteKey;
    tabPageRouteMap[tabId] = nextPageKey;
    schedulePersist();
  });
});

function enrichItemWithHints(tabId, item) {
  const hints = tabMetaHints[tabId] || [];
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

  // On Douyin/XHS/Bilibili or detail pages, NEVER hijack titles from unrelated nearby META_HINTs
  const pageParsed = S.safeParseUrl(item.pageUrl || item.referer || '');
  const pageHost = pageParsed ? pageParsed.hostname : '';
  const isStrictPlatform = S.isDouyinHost(pageHost) || S.isXhsHost(pageHost) || S.isBiliHost(pageHost);
  const onDetailPage = !!getTabRouteKey(item.pageUrl || '');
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

function addOrMergeMedia(tabId, incoming) {
  if (!tabId || tabId < 0 || !incoming || !incoming.url) return false;
  if (!/^https?:\/\//i.test(incoming.url)) return false;

  if (!tabMedia[tabId]) tabMedia[tabId] = [];
  const list = tabMedia[tabId];
  const dedupKey = (incoming.mediaType || 'video') + '|' + S.normalizeMediaDedupKey(incoming.url);

  const now = Date.now();
  const normalized = {
    id: makeId('m'),
    url: incoming.url,
    altUrl: incoming.altUrl || '',
    altCodec: incoming.altCodec || '',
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

  // When a clean API playable arrives for a Douyin detail page, drop stale raw sniff chunks
  if (
    normalized.source === 'api' &&
    (normalized.mediaType === 'video' || normalized.mediaType === 'dash') &&
    normalized.awemeId
  ) {
    const routeKey = getTabRouteKey(normalized.pageUrl || '');
    const routeId = getRouteEntityId(routeKey);
    if (routeId && routeKey.startsWith('dy:') && String(normalized.awemeId) === routeId) {
      for (let i = list.length - 1; i >= 0; i--) {
        const existing = list[i];
        if (
          existing.source === 'sniff' &&
          (!existing.awemeId || String(existing.awemeId) === routeId)
        ) {
          list.splice(i, 1);
        }
      }
    }
  }

  const existingIdx = list.findIndex(function (it) {
    if (it.dedupKey === dedupKey) return true;
    // Bilibili DASH: deduplicate by encoded awemeId (bvid + part + qn + codec)
    if (normalized.mediaType === 'dash' && it.mediaType === 'dash' && normalized.awemeId && it.awemeId === normalized.awemeId) {
      return true;
    }
    // Original images: deduplicate same note + same imageIndex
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
    // Douyin/XHS API video dedup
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
    // Keep the most recently encountered video/dash/m3u8 at index 0
    if (existingIdx > 0 && normalized.mediaType !== 'image') {
      list.splice(existingIdx, 1);
      list.unshift(prev);
    }
    schedulePersist();
    return true;
  }

  list.unshift(normalized);
  if (list.length > MAX_ITEMS_PER_TAB) {
    list.length = MAX_ITEMS_PER_TAB;
  }
  schedulePersist();
  return true;
}

// Network request sniffer (scoped to video/Compass CDNs by default; excludes bilivideo/xhscdn to avoid unnecessary SW wakeups)
const MEDIA_SNIFF_URL_PATTERNS = [
  '*://*.douyinvod.com/*',
  '*://*.bytevcloudapi.com/*',
  '*://*.zjcdn.com/*',
  '*://*.snssdk.com/*',
  '*://*.ixigua.com/*',
  '*://*.volccdn.com/*',
  '*://*.volces.com/*',
  '*://*.ecombdimg.com/*',
  '*://*.bytedtos.com/*',
  '*://*.amemv.com/*',
  '*://*.pstatp.com/*',
  '*://*.akamaized.net/*',
  '*://*.szbdyd.com/*',
  '*://*.jinritemai.com/*',
  '*://*.doudian.com/*',
  '*://*.oceanengine.com/*',
  '*://*.xingtu.cn/*',
  '*://*/*.mp4*',
  '*://*/*.m3u8*'
];
const ALL_HTTP_URL_PATTERNS = ['http://*/*', 'https://*/*'];
let currentWebRequestMode = '';

function shouldFastSkipSniff(tabId, url) {
  if (!url) return true;
  if (S.isLikelyImageOrStaticUrl(url)) return true;
  const cachedTab = tabUrlMap[tabId];
  if (!cachedTab || !cachedTab.url) return false;
  if (cachedSettings && !S.isSupportedPageUrl(cachedTab.url) && !cachedSettings.universalSniff) return true;
  const tabParsed = S.safeParseUrl(cachedTab.url);
  if (!tabParsed) return false;
  const tabHost = tabParsed.hostname;
  if (S.isBiliHost(tabHost) && S.isM4sUrl(url)) return true;
  const isM3u8 = S.isM3u8Url(url);
  if (!isM3u8) {
    const routeKey = getTabRouteKey(cachedTab.url);
    const routeId = getRouteEntityId(routeKey);
    if (S.isDouyinHost(tabHost)) {
      if (!routeId) return true;
      const list = tabMedia[tabId];
      if (list && list.some(function (it) {
        return it.source === 'api' &&
          (it.mediaType === 'video' || it.mediaType === 'dash') &&
          (!it.awemeId || String(it.awemeId) === routeId);
      })) return true;
    } else if (S.isXhsHost(tabHost) && !routeId) {
      return true;
    }
  }
  return false;
}

function pruneReqCache() {
  if (reqHeadersCache.size <= 200) return;
  const cutoff = Date.now() - 20000;
  for (const [key, val] of reqHeadersCache.entries()) {
    if (val.ts < cutoff || reqHeadersCache.size > 200) {
      reqHeadersCache.delete(key);
    }
  }
}

function getHeaderValue(headers, targetName) {
  if (!Array.isArray(headers)) return '';
  const target = targetName.toLowerCase();
  for (let i = 0; i < headers.length; i++) {
    if (headers[i].name && headers[i].name.toLowerCase() === target) {
      return headers[i].value || '';
    }
  }
  return '';
}

function onBeforeSendHeadersHandler(details) {
  if (!details || details.tabId < 0) return;
  if (shouldFastSkipSniff(details.tabId, details.url)) return;
  pruneReqCache();
  reqHeadersCache.set(details.requestId, {
    referer: getHeaderValue(details.requestHeaders, 'referer'),
    origin: getHeaderValue(details.requestHeaders, 'origin'),
    url: details.url,
    tabId: details.tabId,
    ts: Date.now()
  });
}

function onHeadersReceivedHandler(details) {
  if (!details || details.tabId < 0) return;
  if (details.statusCode !== 200 && details.statusCode !== 206) return;

  const url = details.url || '';
  if (!/^https?:\/\//i.test(url)) return;
  if (shouldFastSkipSniff(details.tabId, url)) {
    reqHeadersCache.delete(details.requestId);
    return;
  }

    const reqMeta = reqHeadersCache.get(details.requestId);
    reqHeadersCache.delete(details.requestId);

    const contentType = getHeaderValue(details.responseHeaders, 'content-type').toLowerCase();
    const contentLength = parseInt(getHeaderValue(details.responseHeaders, 'content-length'), 10) || 0;
    const contentRange = getHeaderValue(details.responseHeaders, 'content-range');
    const totalSize = S.parseContentRangeTotal(contentRange) || contentLength || 0;

    const looksM3u8 = contentType.includes('mpegurl') || S.isM3u8Url(url);
    const looksAudio = contentType.startsWith('audio/') || S.isAudioHintUrl(url);
    const looksVideoCt = contentType.startsWith('video/');
    const looksOctetVideo =
      (!contentType || contentType.includes('octet-stream') || contentType.includes('binary')) &&
      (S.isVideoExtUrl(url) || S.isKnownVideoCdn(url));

    if (!looksM3u8 && !looksAudio && !looksVideoCt && !looksOctetVideo) return;

    // Fast skip using cached tab URL & settings before touching chrome.tabs.get()
    const cachedTab = tabUrlMap[details.tabId];
    if (cachedTab && cachedTab.url && cachedSettings && !S.isSupportedPageUrl(cachedTab.url) && !cachedSettings.universalSniff) {
      return;
    }

    Promise.all([ensureHydrated(), getSettings()]).then(function (arr) {
      const settings = arr[1];
      const handleTab = function (tab) {
        if (!tab) return;
        const tabUrl = tab.url || '';
        tabUrlMap[details.tabId] = { url: tabUrl, title: tab.title || '' };
        const isSupported = S.isSupportedPageUrl(tabUrl);
        if (!isSupported && !settings.universalSniff) return;

        const tabParsed = S.safeParseUrl(tabUrl);
        const tabHost = tabParsed ? tabParsed.hostname : '';
        const existingList = tabMedia[details.tabId] || [];
        const routeKey = getTabRouteKey(tabUrl);
        const routeId = getRouteEntityId(routeKey);

        // Always suppress raw .m4s fragments on Bilibili (incomplete single-track chunks)
        if (S.isBiliHost(tabHost) && S.isM4sUrl(url)) {
          return;
        }

        // On Douyin: never pollute feed/精选/search/profile pages with unattributed raw sniff chunks;
        // on detail pages, skip raw sniff chunks once a clean API playable exists
        if (S.isDouyinHost(tabHost) && !looksM3u8) {
          if (!routeId) return;
          const hasApiPlayable = existingList.some(function (it) {
            return it.source === 'api' &&
              (it.mediaType === 'video' || it.mediaType === 'dash') &&
              (!it.awemeId || String(it.awemeId) === routeId);
          });
          if (hasApiPlayable) return;
        }

        // On Xiaohongshu: never pollute explore/search grids with unattributed raw sniff chunks;
        // on detail pages, skip raw sniff chunks once a clean API playable exists
        if (S.isXhsHost(tabHost) && !looksM3u8) {
          if (!routeId) return;
          const hasXhsApiPlayable = existingList.some(function (it) {
            return it.source === 'api' &&
              it.mediaType === 'video' &&
              (!it.awemeId || String(it.awemeId) === routeId);
          });
          if (hasXhsApiPlayable) return;
        }

        const minBytes = Math.max(0, Number(settings.minVideoSizeKB) || 100) * 1024;
        if (!looksM3u8 && !looksAudio && totalSize > 0 && totalSize < minBytes) return;

        const hasM3u8 = existingList.some(function (it) { return it.mediaType === 'm3u8'; });
        if (S.isTsSegmentUrl(url) && hasM3u8) return;

        const now = Date.now();
        let mediaType = 'video';
        if (looksM3u8) mediaType = 'm3u8';
        else if (looksAudio) mediaType = 'audio';

        if (mediaType === 'audio') {
          tabLastAudioTs[details.tabId] = now;
        }

        const mseInfo = tabMseInfo[details.tabId];
        const recentAudio = tabLastAudioTs[details.tabId] && (now - tabLastAudioTs[details.tabId] <= 8000);
        const isSplitLikely = !!(mseInfo && mseInfo.isSplitDash) || !!recentAudio;
        const splitDashWarning = mediaType === 'video' && isSplitLikely;

        const fallbackRef = tabParsed ? tabParsed.origin + '/' : '';
        const referer = (reqMeta && reqMeta.referer) || fallbackRef;
        const tabTitleClean = (tab.title || '').replace(/[-_–|].*(抖音|罗盘|抖店|巨量|小红书|哔哩哔哩).*$/, '').trim();
        const isByteVod = /douyinvod\.com|bytevcloudapi\.com/i.test(url);

        // Auto-pair sniffed Douyin/ByteDance split-DASH tracks into ONE lossless MP4 mux item
        if (!looksM3u8 && isByteVod && (isSplitLikely || mediaType === 'audio')) {
          if (!tabSplitCandidates[details.tabId]) tabSplitCandidates[details.tabId] = [];
          const pool = tabSplitCandidates[details.tabId].filter(function (c) { return now - c.ts <= 15000; });
          const candKey = S.normalizeMediaDedupKey(url);
          const dupIdx = pool.findIndex(function (c) { return c.dedupKey === candKey; });
          const entry = {
            url: url,
            dedupKey: candKey,
            size: totalSize,
            mediaType: mediaType,
            referer: referer,
            pageUrl: tabUrl,
            title: tabTitleClean,
            ts: now
          };
          if (dupIdx >= 0) {
            pool[dupIdx].url = url;
            pool[dupIdx].size = Math.max(pool[dupIdx].size || 0, totalSize);
            pool[dupIdx].ts = now;
          } else {
            pool.push(entry);
          }
          if (pool.length > 6) pool.splice(0, pool.length - 6);
          tabSplitCandidates[details.tabId] = pool;

          // Look for a distinct pair: either video+audio OR two streams with clearly different sizes (e.g. 118MB + 40MB)
          let pairA = null;
          let pairB = null;
          for (let i = 0; i < pool.length && !pairA; i++) {
            for (let j = i + 1; j < pool.length; j++) {
              const a = pool[i];
              const b = pool[j];
              const explicitPair = (a.mediaType === 'audio' && b.mediaType === 'video') || (a.mediaType === 'video' && b.mediaType === 'audio');
              const larger = (a.size || 0) >= (b.size || 0) ? a : b;
              const smaller = larger === a ? b : a;
              const sizePair = isSplitLikely && smaller.size > 0 && larger.size >= smaller.size * 1.15;
              if (explicitPair || sizePair) {
                pairA = explicitPair ? (a.mediaType === 'video' ? a : b) : larger;
                pairB = explicitPair ? (a.mediaType === 'audio' ? a : b) : smaller;
                break;
              }
            }
          }

          if (pairA && pairB) {
            // Remove the two raw single-track sniff entries from the list
            tabMedia[details.tabId] = (tabMedia[details.tabId] || []).filter(function (it) {
              if (it.source !== 'sniff') return true;
              const k = S.normalizeMediaDedupKey(it.url);
              return k !== pairA.dedupKey && k !== pairB.dedupKey;
            });
            addOrMergeMedia(details.tabId, {
              url: pairA.url,
              audioUrl: pairB.url,
              mediaType: 'dash',
              platform: S.isDouyinHost(tabHost) ? 'douyin' : '',
              source: 'sniff',
              size: (pairA.size || 0) + (pairB.size || 0),
              awemeId: routeId || '',
              pageUrl: tabUrl,
              referer: pairA.referer || fallbackRef,
              siteLabel: S.getSiteLabel(tabUrl),
              title: tabTitleClean,
              splitDashWarning: false,
              ts: now
            });
            notifyTabMediaUpdated(details.tabId);
            return;
          }
        }

        const added = addOrMergeMedia(details.tabId, {
          url: url,
          mediaType: mediaType,
          source: 'sniff',
          size: totalSize,
          awemeId: routeId || '',
          pageUrl: tabUrl,
          referer: referer,
          siteLabel: S.getSiteLabel(tabUrl),
          title: routeId && tabTitleClean && tabTitleClean.length >= 2 ? tabTitleClean : '',
          splitDashWarning: splitDashWarning,
          ts: now
        });

        if (added) {
          const updatedList = tabMedia[details.tabId] || [];
          const top = updatedList[0];
          if (top && !top.title && tabTitleClean && tabTitleClean.length >= 2) {
            top.hintTitle = tabTitleClean;
          }
          notifyTabMediaUpdated(details.tabId);
        }
      };

      if (cachedTab && cachedTab.url) {
        handleTab(cachedTab);
      } else {
        chrome.tabs.get(details.tabId, function (tab) {
          if (chrome.runtime.lastError || !tab) return;
          handleTab(tab);
        });
      }
    });
}

function registerWebRequestListeners(universalMode) {
  const targetMode = universalMode ? 'all' : 'scoped';
  if (currentWebRequestMode === targetMode) return;
  try {
    chrome.webRequest.onBeforeSendHeaders.removeListener(onBeforeSendHeadersHandler);
    chrome.webRequest.onHeadersReceived.removeListener(onHeadersReceivedHandler);
  } catch (_) {}
  const filter = {
    urls: universalMode ? ALL_HTTP_URL_PATTERNS : MEDIA_SNIFF_URL_PATTERNS,
    types: ['media', 'xmlhttprequest', 'other']
  };
  chrome.webRequest.onBeforeSendHeaders.addListener(
    onBeforeSendHeadersHandler,
    filter,
    ['requestHeaders', 'extraHeaders']
  );
  chrome.webRequest.onHeadersReceived.addListener(
    onHeadersReceivedHandler,
    filter,
    ['responseHeaders', 'extraHeaders']
  );
  currentWebRequestMode = targetMode;
}

registerWebRequestListeners(false);
getSettings().then(function (s) {
  if (s && s.universalSniff) registerWebRequestListeners(true);
});

// Offscreen document & DNR Referer rules
async function ensureOffscreenDocument() {
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT']
  });
  if (contexts && contexts.length > 0) return;
  await chrome.offscreen.createDocument({
    url: 'src/offscreen.html',
    reasons: ['BLOBS'],
    justification: 'Fetch videos/images with Referer header, mux Bilibili DASH fMP4, merge HLS, and build Blob URLs.'
  });
}

function addHostToDomainSet(set, url) {
  const parsed = S.safeParseUrl(url);
  if (!parsed || !parsed.hostname) return;
  const h = parsed.hostname.toLowerCase();
  set.add(h);
  const parts = h.split('.');
  if (parts.length >= 2) {
    set.add(parts.slice(-2).join('.'));
  }
}

function buildRequestDomains(item, primaryUrl) {
  const domains = new Set(CDN_REFERER_DOMAINS);
  addHostToDomainSet(domains, primaryUrl);
  if (item) {
    if (item.audioUrl) addHostToDomainSet(domains, item.audioUrl);
    if (Array.isArray(item.fallbackUrls)) item.fallbackUrls.forEach(function (u) { addHostToDomainSet(domains, u); });
    if (Array.isArray(item.videoFallbackUrls)) item.videoFallbackUrls.forEach(function (u) { addHostToDomainSet(domains, u); });
    if (Array.isArray(item.audioFallbackUrls)) item.audioFallbackUrls.forEach(function (u) { addHostToDomainSet(domains, u); });
  }
  return Array.from(domains);
}

async function setDnrRefererRule(ruleId, requestDomains, refererValue) {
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

async function removeDnrRule(ruleId) {
  if (!ruleId) return;
  try {
    await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [ruleId] });
  } catch (_) {}
}

function cleanupDownloadResources(downloadId) {
  const meta = downloadRuleMap.get(downloadId);
  if (meta) {
    removeDnrRule(meta.ruleId);
    downloadRuleMap.delete(downloadId);
  }
}

chrome.downloads.onChanged.addListener(function (delta) {
  if (!delta || !delta.id || !delta.state) return;
  const info = chromeDownloadMap.get(delta.id);
  if (!info) return;
  const st = delta.state.current;
  if (st === 'complete' || st === 'interrupted') {
    chromeDownloadMap.delete(delta.id);
    if (info.blobUrl) {
      chrome.runtime.sendMessage(
        { target: 'offscreen', action: 'OFFSCREEN_REVOKE_BLOB', blobUrl: info.blobUrl },
        function () { void chrome.runtime.lastError; }
      );
    }
    removeDnrRule(info.ruleId);
    downloadRuleMap.delete(info.downloadId);
    broadcastDownloadProgress({
      downloadId: info.downloadId,
      itemId: info.itemId,
      tabId: info.tabId,
      status: st === 'complete' ? 'complete' : 'error',
      percent: st === 'complete' ? 100 : 0,
      message: st === 'complete' ? '已保存' : '保存被中断'
    });
  }
});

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

async function startDownloadForItem(item, tabId) {
  const settings = await getSettings();
  enrichItemWithHints(tabId, item);
  const pageParsed = S.safeParseUrl(item.pageUrl || '');
  const isBiliItem = item.platform === 'bilibili' || (pageParsed && S.isBiliHost(pageParsed.hostname));
  if (isBiliItem && (!item.title || /^(?:哔哩哔哩|bilibili)/i.test(item.title) || item.title.includes('干杯'))) {
    const cachedTab = tabId >= 0 ? tabUrlMap[tabId] : null;
    const rawTabTitle = cachedTab && cachedTab.title
      ? String(cachedTab.title).replace(/[\s_-]*(?:哔哩哔哩|bilibili|番剧|国创|电影).*$/i, '').trim()
      : '';
    if (rawTabTitle && !/^(?:哔哩哔哩|bilibili)/i.test(rawTabTitle) && !rawTabTitle.includes('干杯')) {
      item.title = rawTabTitle;
    }
  }
  const isDash = item.mediaType === 'dash';
  const useUrl = (isDash || settings.preferH264 || !item.altUrl) ? item.url : item.altUrl;
  const downloadId = makeId('dl');
  const ruleId = allocRuleId();
  const requestDomains = buildRequestDomains(item, useUrl);
  const fallbackReferers = buildFallbackReferers(item);
  const initialReferer = fallbackReferers[0] || '';
  const filename = S.buildDownloadPath(item, settings);

  downloadRuleMap.set(downloadId, { ruleId: ruleId, requestDomains: requestDomains });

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
        action: 'OFFSCREEN_DOWNLOAD',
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

function processBatchQueue() {
  const maxConc = batchQueue.length && batchQueue[0].item && batchQueue[0].item.mediaType === 'image' ? 3 : 2;
  while (activeBatchCount < maxConc && batchQueue.length > 0) {
    const task = batchQueue.shift();
    activeBatchCount++;
    startDownloadForItem(task.item, task.tabId).finally(function () {
      activeBatchCount = Math.max(0, activeBatchCount - 1);
      setTimeout(processBatchQueue, 200);
    });
  }
}

function findItemById(tabId, itemId) {
  if (tabId && tabMedia[tabId]) {
    const found = tabMedia[tabId].find(function (it) { return it.id === itemId; });
    if (found) return { item: found, tabId: tabId };
  }
  const keys = Object.keys(tabMedia);
  for (let i = 0; i < keys.length; i++) {
    const tid = Number(keys[i]);
    const found = (tabMedia[tid] || []).find(function (it) { return it.id === itemId; });
    if (found) return { item: found, tabId: tid };
  }
  return null;
}

function normalizeTitleForMatch(s) {
  if (!s || typeof s !== 'string') return '';
  return s
    .toLowerCase()
    .replace(/#[^\s#]+/g, '')
    .replace(/[\s\p{P}\p{S}_]+/gu, '');
}

function pickPreferredVideo(candidates, settings) {
  if (!candidates || !candidates.length) return null;
  const apiFirst = candidates.filter(function (it) { return it.source === 'api'; });
  const pool = apiFirst.length ? apiFirst : candidates;
  if (!settings || settings.preferH264 !== false) {
    const h264 = pool.find(function (it) { return it.codec === 'H.264'; });
    if (h264) return h264;
  }
  return pool[0];
}

function resolveActiveVideoItem(tabId, videoHint, settings) {
  const list = tabMedia[tabId] || [];
  const videos = list.filter(function (it) {
    return it.mediaType === 'dash' || it.mediaType === 'video' || it.mediaType === 'm3u8';
  });
  const hint = videoHint || {};
  const pageParsed = S.safeParseUrl(hint.pageUrl || '');
  const pageHost = pageParsed ? pageParsed.hostname : '';
  const isStrictPlatform = S.isDouyinHost(pageHost) || S.isXhsHost(pageHost) || S.isBiliHost(pageHost);

  // 1. Exact awemeId from React Fiber / Vue component / card link
  if (hint.awemeId) {
    const aid = String(hint.awemeId);
    const matched = videos.filter(function (it) {
      return it.awemeId && (String(it.awemeId) === aid || String(it.awemeId).startsWith(aid + '_'));
    });
    if (matched.length) return pickPreferredVideo(matched, settings);
  }

  // 2. Exact note/video ID from URL
  if (hint.currentNoteId) {
    const cid = String(hint.currentNoteId);
    const matched = videos.filter(function (it) {
      return it.awemeId && (String(it.awemeId) === cid || String(it.awemeId).startsWith(cid + '_'));
    });
    if (matched.length) return pickPreferredVideo(matched, settings);
    if (
      (pageParsed && S.isBiliHost(pageHost) && (cid.startsWith('BV') || cid.startsWith('ep'))) ||
      (pageParsed && S.isDouyinHost(pageHost) && /^\d{10,}$/.test(cid))
    ) {
      return null;
    }
  }

  // 3. Exact direct HTTP(S) currentSrc
  if (hint.currentSrc && /^https?:\/\//i.test(hint.currentSrc)) {
    const key = S.normalizeMediaDedupKey(hint.currentSrc);
    const exact = videos.find(function (it) { return S.normalizeMediaDedupKey(it.url) === key; });
    if (exact) return exact;
    return {
      id: makeId('direct'),
      url: hint.currentSrc,
      mediaType: S.isM3u8Url(hint.currentSrc) ? 'm3u8' : 'video',
      title: hint.nearbyTitle || '',
      cover: hint.poster || '',
      width: hint.width || 0,
      height: hint.height || 0,
      duration: hint.duration || 0,
      pageUrl: hint.pageUrl || '',
      referer: (pageParsed ? pageParsed.origin + '/' : ''),
      siteLabel: S.getSiteLabel(hint.pageUrl || ''),
      source: 'dom'
    };
  }

  // 4. Title similarity match (handles blob: cards even without Fiber ID)
  if (hint.nearbyTitle) {
    const normHint = normalizeTitleForMatch(hint.nearbyTitle);
    if (normHint.length >= 6) {
      const matched = videos.filter(function (it) {
        const normItem = normalizeTitleForMatch(it.title || it.hintTitle || '');
        if (normItem.length < 6) return false;
        return (
          normItem.includes(normHint) ||
          normHint.includes(normItem) ||
          normItem.slice(0, 10) === normHint.slice(0, 10)
        );
      });
      if (matched.length) return pickPreferredVideo(matched, settings);
    }
  }

  // 5. Exact poster match
  if (hint.poster) {
    const posterBase = hint.poster.split('?')[0];
    const byPoster = videos.find(function (it) { return it.cover && it.cover.split('?')[0] === posterBase; });
    if (byPoster) return byPoster;
  }

  // 6. Unique duration match (> 3s, within ±1.5s)
  if (hint.duration && hint.duration > 3) {
    const durMatched = videos.filter(function (it) {
      return it.duration && it.duration > 0 && Math.abs(it.duration - hint.duration) <= 1.5;
    });
    if (durMatched.length === 1) return durMatched[0];
  }

  // 7. Safety guard: if an explicit awemeId was supplied on Douyin/XHS/Bili and did not match,
  // return null so content.js runs one inspect+rescan retry instead of grabbing a wrong video
  if (hint.awemeId && isStrictPlatform) {
    return null;
  }

  // 8. Fallback (Compass / generic sites)
  const dashItems = videos.filter(function (it) { return it.mediaType === 'dash'; });
  if (dashItems.length) return pickPreferredVideo(dashItems, settings);

  const apiItems = videos.filter(function (it) { return it.source === 'api'; });
  if (apiItems.length) return pickPreferredVideo(apiItems, settings);

  if (videos.length > 0) {
    const best = videos[0];
    if (!best.title && hint.nearbyTitle) {
      best.title = hint.nearbyTitle;
    }
    return best;
  }
  return null;
}

// Unified Message Handler
chrome.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
  if (!msg || !msg.action) return false;

  if (msg.action === 'OFFSCREEN_UPDATE_REFERER') {
    const meta = downloadRuleMap.get(msg.downloadId);
    if (!meta) {
      sendResponse({ ok: false });
      return false;
    }
    setDnrRefererRule(meta.ruleId, meta.requestDomains, msg.referer || '')
      .then(function () { sendResponse({ ok: true }); })
      .catch(function () { sendResponse({ ok: false }); });
    return true;
  }

  if (msg.action === 'OFFSCREEN_PROGRESS') {
    broadcastDownloadProgress({
      downloadId: msg.downloadId,
      itemId: msg.itemId,
      tabId: msg.tabId,
      status: 'downloading',
      percent: msg.percent || 0,
      loaded: msg.loaded || 0,
      total: msg.total || 0,
      message: msg.message || ''
    });
    sendResponse({ ok: true });
    return false;
  }

  if (msg.action === 'OFFSCREEN_BLOB_READY') {
    const meta = downloadRuleMap.get(msg.downloadId);
    chrome.downloads.download(
      {
        url: msg.blobUrl,
        filename: msg.filename,
        saveAs: false,
        conflictAction: 'uniquify'
      },
      function (chromeDownloadId) {
        if (chrome.runtime.lastError || !chromeDownloadId) {
          chrome.runtime.sendMessage(
            { target: 'offscreen', action: 'OFFSCREEN_REVOKE_BLOB', blobUrl: msg.blobUrl },
            function () { void chrome.runtime.lastError; }
          );
          cleanupDownloadResources(msg.downloadId);
          broadcastDownloadProgress({
            downloadId: msg.downloadId,
            itemId: msg.itemId,
            tabId: msg.tabId,
            status: 'error',
            percent: 0,
            message: (chrome.runtime.lastError && chrome.runtime.lastError.message) || '保存文件失败'
          });
          return;
        }
        chromeDownloadMap.set(chromeDownloadId, {
          downloadId: msg.downloadId,
          itemId: msg.itemId,
          tabId: msg.tabId,
          blobUrl: msg.blobUrl,
          ruleId: meta ? meta.ruleId : 0
        });
      }
    );
    sendResponse({ ok: true });
    return false;
  }

  if (msg.action === 'OFFSCREEN_FALLBACK_DIRECT') {
    const meta = downloadRuleMap.get(msg.downloadId);
    chrome.downloads.download(
      {
        url: msg.url,
        filename: msg.filename,
        saveAs: false,
        conflictAction: 'uniquify'
      },
      function (chromeDownloadId) {
        if (chrome.runtime.lastError || !chromeDownloadId) {
          cleanupDownloadResources(msg.downloadId);
          broadcastDownloadProgress({
            downloadId: msg.downloadId,
            itemId: msg.itemId,
            tabId: msg.tabId,
            status: 'error',
            percent: 0,
            message: '大文件直链下载失败'
          });
          return;
        }
        chromeDownloadMap.set(chromeDownloadId, {
          downloadId: msg.downloadId,
          itemId: msg.itemId,
          tabId: msg.tabId,
          blobUrl: '',
          ruleId: meta ? meta.ruleId : 0
        });
      }
    );
    sendResponse({ ok: true });
    return false;
  }

  if (msg.action === 'OFFSCREEN_ERROR') {
    cleanupDownloadResources(msg.downloadId);
    broadcastDownloadProgress({
      downloadId: msg.downloadId,
      itemId: msg.itemId,
      tabId: msg.tabId,
      status: 'error',
      percent: 0,
      message: msg.message || '下载失败'
    });
    sendResponse({ ok: true });
    return false;
  }

  if (msg.action === 'RECORD_STATE') {
    sendResponse({ ok: true });
    return false;
  }

  if (msg.action === 'REPORT_MEDIA') {
    const tabId = sender && sender.tab ? sender.tab.id : -1;
    if (tabId < 0 || !Array.isArray(msg.items)) {
      sendResponse({ ok: false });
      return false;
    }
    ensureHydrated().then(function () {
      const senderUrl = sender && sender.tab && sender.tab.url;
      if (senderUrl) {
        const sp = S.safeParseUrl(senderUrl);
        if (sp && !tabOriginMap[tabId]) tabOriginMap[tabId] = sp.origin;
        if (!tabPageRouteMap[tabId]) {
          const pk = getTabPageRouteKey(senderUrl);
          if (pk) tabPageRouteMap[tabId] = pk;
        }
      }
      let changed = false;
      // Insert in reverse so msg.items[0] (highest-priority H.264 / quality) stays at index 0
      for (let i = msg.items.length - 1; i >= 0; i--) {
        if (addOrMergeMedia(tabId, msg.items[i])) changed = true;
      }
      if (changed) notifyTabMediaUpdated(tabId);
      sendResponse({ ok: true });
    });
    return true;
  }

  if (msg.action === 'REPORT_META_HINT') {
    const tabId = sender && sender.tab ? sender.tab.id : -1;
    if (tabId < 0 || !Array.isArray(msg.hints)) {
      sendResponse({ ok: false });
      return false;
    }
    ensureHydrated().then(function () {
      if (!tabMetaHints[tabId]) tabMetaHints[tabId] = [];
      const arr = tabMetaHints[tabId];
      msg.hints.forEach(function (h) {
        if (!h || (!h.awemeId && !h.title)) return;
        arr.unshift(h);
      });
      if (arr.length > MAX_HINTS_PER_TAB) arr.length = MAX_HINTS_PER_TAB;

      const list = tabMedia[tabId] || [];
      const hasAuthoritativeHint = msg.hints.some(function (h) { return h && h.authoritative; });
      let updated = false;
      list.forEach(function (item) {
        if (!item.title || !item.author || !item.cover || hasAuthoritativeHint) {
          const prevTitle = item.title;
          const prevAuthor = item.author;
          const prevCover = item.cover;
          enrichItemWithHints(tabId, item);
          if (item.title !== prevTitle || item.author !== prevAuthor || item.cover !== prevCover) {
            updated = true;
          }
        }
      });
      if (updated) {
        schedulePersist();
        notifyTabMediaUpdated(tabId);
      }
      sendResponse({ ok: true });
    });
    return true;
  }

  if (msg.action === 'REPORT_MSE_INFO') {
    const tabId = sender && sender.tab ? sender.tab.id : -1;
    if (tabId >= 0 && msg.info) {
      tabMseInfo[tabId] = msg.info;
    }
    sendResponse({ ok: true });
    return false;
  }

  if (msg.action === 'SET_ACTIVE_VIDEO') {
    const tabId = sender && sender.tab ? sender.tab.id : msg.tabId;
    const av = msg.activeVideo;
    if (tabId >= 0 && av && (av.awemeId || av.title)) {
      tabActiveVideo[tabId] = Object.assign({}, av, { ts: Date.now() });
      notifyActiveVideoUpdated(tabId);
    }
    sendResponse({ ok: true });
    return false;
  }

  if (msg.action === 'GET_TAB_MEDIA') {
    const requestedTabId = msg.tabId || (sender && sender.tab ? sender.tab.id : null);
    Promise.all([ensureHydrated(), getSettings()]).then(function (arr) {
      const settings = arr[1];
      const handleWithTab = function (tab) {
        const tid = tab ? tab.id : requestedTabId;
        const tUrl = tab ? (tab.url || '') : '';
        sendResponse({
          ok: true,
          tabId: tid,
          tabUrl: tUrl,
          siteLabel: S.getSiteLabel(tUrl),
          isSupported: S.isSupportedPageUrl(tUrl),
          items: (tid && tabMedia[tid]) ? tabMedia[tid] : [],
          activeVideo: (tid && tabActiveVideo[tid]) ? tabActiveVideo[tid] : null,
          mseInfo: (tid && tabMseInfo[tid]) ? tabMseInfo[tid] : null,
          settings: settings,
          activeDownloads: activeDownloads
        });
      };

      if (requestedTabId) {
        chrome.tabs.get(requestedTabId, function (tab) {
          if (chrome.runtime.lastError) handleWithTab(null);
          else handleWithTab(tab);
        });
      } else {
        chrome.tabs.query({ active: true, currentWindow: true }, function (tabs) {
          handleWithTab((tabs && tabs[0]) || null);
        });
      }
    });
    return true;
  }

  if (msg.action === 'CLEAR_TAB_MEDIA') {
    const tid = msg.tabId || (sender && sender.tab ? sender.tab.id : -1);
    ensureHydrated().then(function () {
      if (tid >= 0) {
        tabMedia[tid] = [];
        tabMetaHints[tid] = [];
        delete tabLastAudioTs[tid];
        delete tabActiveVideo[tid];
        schedulePersist();
        notifyTabMediaUpdated(tid, true);
      }
      sendResponse({ ok: true });
    });
    return true;
  }

  if (msg.action === 'DOWNLOAD_ITEM') {
    ensureHydrated().then(function () {
      let target = null;
      let tid = msg.tabId || (sender && sender.tab ? sender.tab.id : -1);
      if (msg.itemId) {
        const found = findItemById(tid, msg.itemId);
        if (found) {
          target = found.item;
          tid = found.tabId;
        }
      } else if (msg.item && msg.item.url) {
        target = msg.item;
      }
      if (!target) {
        sendResponse({ ok: false, message: '未找到该记录，请刷新页面后重试' });
        return;
      }
      startDownloadForItem(target, tid).then(sendResponse);
    });
    return true;
  }

  if (msg.action === 'BATCH_DOWNLOAD') {
    const tid = msg.tabId || -1;
    const itemIds = Array.isArray(msg.itemIds) ? msg.itemIds : [];
    ensureHydrated().then(function () {
      let queued = 0;
      itemIds.forEach(function (id) {
        const found = findItemById(tid, id);
        if (found && found.item) {
          batchQueue.push({ item: found.item, tabId: found.tabId });
          queued++;
        }
      });
      processBatchQueue();
      sendResponse({ ok: queued > 0, queued: queued });
    });
    return true;
  }

  if (msg.action === 'DOWNLOAD_ALL_IMAGES') {
    const tid = msg.tabId || (sender && sender.tab ? sender.tab.id : -1);
    ensureHydrated().then(function () {
      const list = (tid >= 0 && tabMedia[tid]) ? tabMedia[tid] : [];
      const allImages = list.filter(function (it) { return it.mediaType === 'image'; });
      const postImages = allImages.filter(function (it) { return !it.isCover; });
      const targetImages = (postImages.length ? postImages : allImages).slice().sort(function (a, b) {
        return (a.imageIndex != null ? a.imageIndex : 999) - (b.imageIndex != null ? b.imageIndex : 999);
      });
      if (!targetImages.length) {
        sendResponse({ ok: false, message: '当前页面暂未捕获到原图' });
        return;
      }
      targetImages.forEach(function (it) {
        batchQueue.push({ item: it, tabId: tid });
      });
      processBatchQueue();
      sendResponse({ ok: true, queued: targetImages.length });
    });
    return true;
  }

  if (msg.action === 'DOWNLOAD_ACTIVE_VIDEO') {
    const tid = sender && sender.tab ? sender.tab.id : msg.tabId;
    Promise.all([ensureHydrated(), getSettings()]).then(function (arr) {
      const item = resolveActiveVideoItem(tid, msg.videoHint || {}, arr[1]);
      if (!item) {
        sendResponse({ ok: false, suggestRecord: true, message: '暂未抓到直链，建议直接录制' });
        return;
      }
      startDownloadForItem(item, tid).then(sendResponse);
    });
    return true;
  }

  if (msg.action === 'GET_SETTINGS') {
    getSettings().then(function (settings) {
      sendResponse({ ok: true, settings: settings });
    });
    return true;
  }

  if (msg.action === 'SAVE_SETTINGS') {
    saveSettings(msg.settings || {}).then(function (settings) {
      sendResponse({ ok: true, settings: settings });
    });
    return true;
  }

  if (msg.action === 'TRIGGER_RECORD' || msg.action === 'STOP_RECORD') {
    const targetAction = msg.action === 'TRIGGER_RECORD' ? 'START_VIDEO_RECORD' : 'STOP_VIDEO_RECORD';
    const sendToTab = function (tabId) {
      chrome.tabs.sendMessage(tabId, { action: targetAction }, function (res) {
        if (chrome.runtime.lastError) {
          if (msg.action === 'TRIGGER_RECORD') {
            chrome.scripting.executeScript(
              { target: { tabId: tabId, allFrames: false }, files: ['src/shared.js', 'src/content.js'] },
              function () {
                if (chrome.runtime.lastError) {
                  sendResponse({ ok: false, message: '当前页面不允许注入录制脚本' });
                  return;
                }
                setTimeout(function () {
                  chrome.tabs.sendMessage(tabId, { action: targetAction }, function (res2) {
                    sendResponse(res2 || { ok: false, message: '录制启动失败' });
                  });
                }, 150);
              }
            );
          } else {
            sendResponse({ ok: false, message: '未找到正在录制的标签页' });
          }
          return;
        }
        sendResponse(res || { ok: false });
      });
    };

    if (msg.tabId) {
      sendToTab(msg.tabId);
    } else {
      chrome.tabs.query({ active: true, currentWindow: true }, function (tabs) {
        if (tabs && tabs[0] && tabs[0].id) {
          sendToTab(tabs[0].id);
        } else {
          sendResponse({ ok: false, message: '未找到当前标签页' });
        }
      });
    }
    return true;
  }

  return false;
});
