import {
  S,
  state,
  ensureHydrated,
  getSettings,
  addOrMergeMedia,
  notifyTabMediaUpdated
} from './store.js';

const reqHeadersCache = new Map();
let currentWebRequestMode = '';

function shouldFastSkipSniff(tabId, url) {
  if (!url) return true;
  if (S.isLikelyImageOrStaticUrl(url)) return true;
  const cachedTab = state.tabUrlMap[tabId];
  if (!cachedTab || !cachedTab.url) return false;
  if (state.cachedSettings && !S.isSupportedPageUrl(cachedTab.url) && !state.cachedSettings.universalSniff) return true;
  const tabParsed = S.safeParseUrl(cachedTab.url);
  if (!tabParsed) return false;
  const tabHost = tabParsed.hostname;
  if (S.isBiliHost(tabHost) && S.isM4sUrl(url)) return true;
  if (!S.isM3u8Url(url)) {
    const routeKey = S.getTabRouteKey(cachedTab.url);
    const routeId = S.getRouteEntityId(routeKey);
    if (S.isDouyinHost(tabHost)) {
      if (!routeId) return true;
      const list = state.tabMedia[tabId];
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

function onErrorOccurredHandler(details) {
  if (details && details.requestId) {
    reqHeadersCache.delete(details.requestId);
  }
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

  const cachedTab = state.tabUrlMap[details.tabId];
  if (cachedTab && cachedTab.url && state.cachedSettings && !S.isSupportedPageUrl(cachedTab.url) && !state.cachedSettings.universalSniff) {
    return;
  }

  Promise.all([ensureHydrated(), getSettings()]).then(function (arr) {
    const settings = arr[1];
    const handleTab = function (tab) {
      if (!tab) return;
      const tabUrl = tab.url || '';
      state.tabUrlMap[details.tabId] = { url: tabUrl, title: tab.title || '' };
      if (!S.isSupportedPageUrl(tabUrl) && !settings.universalSniff) return;

      const tabParsed = S.safeParseUrl(tabUrl);
      const tabHost = tabParsed ? tabParsed.hostname : '';
      const existingList = state.tabMedia[details.tabId] || [];
      const routeKey = S.getTabRouteKey(tabUrl);
      const routeId = S.getRouteEntityId(routeKey);

      if (S.isBiliHost(tabHost) && S.isM4sUrl(url)) return;

      if (S.isDouyinHost(tabHost) && !looksM3u8) {
        if (!routeId) return;
        const hasApiPlayable = existingList.some(function (it) {
          return it.source === 'api' &&
            (it.mediaType === 'video' || it.mediaType === 'dash') &&
            (!it.awemeId || String(it.awemeId) === routeId);
        });
        if (hasApiPlayable) return;
      }

      if (S.isXhsHost(tabHost) && !looksM3u8) {
        if (!routeId) return;
        const hasXhsApiPlayable = existingList.some(function (it) {
          return it.source === 'api' &&
            it.mediaType === 'video' &&
            (!it.awemeId || String(it.awemeId) === routeId);
        });
        if (hasXhsApiPlayable) return;
      }

      // Bug #9 fix: preserve minVideoSizeKB = 0 instead of falling back to 100
      const minBytes = S.parseMinVideoSizeKB(settings.minVideoSizeKB) * 1024;
      if (!looksM3u8 && !looksAudio && totalSize > 0 && totalSize < minBytes) return;

      const hasM3u8 = existingList.some(function (it) { return it.mediaType === 'm3u8'; });
      if (S.isTsSegmentUrl(url) && hasM3u8) return;

      const now = Date.now();
      let mediaType = 'video';
      if (looksM3u8) mediaType = 'm3u8';
      else if (looksAudio) mediaType = 'audio';

      if (mediaType === 'audio') state.tabLastAudioTs[details.tabId] = now;

      const mseInfo = state.tabMseInfo[details.tabId];
      const recentAudio = state.tabLastAudioTs[details.tabId] && (now - state.tabLastAudioTs[details.tabId] <= 8000);
      const isSplitLikely = !!(mseInfo && mseInfo.isSplitDash) || !!recentAudio;
      const splitDashWarning = mediaType === 'video' && isSplitLikely;

      const fallbackRef = tabParsed ? tabParsed.origin + '/' : '';
      const referer = (reqMeta && reqMeta.referer) || fallbackRef;
      const tabTitleClean = S.stripSiteTitleSuffix(tab.title || '');
      const isByteVod = /douyinvod\.com|bytevcloudapi\.com/i.test(url);

      if (!looksM3u8 && isByteVod && (isSplitLikely || mediaType === 'audio')) {
        if (!state.tabSplitCandidates[details.tabId]) state.tabSplitCandidates[details.tabId] = [];
        const pool = state.tabSplitCandidates[details.tabId].filter(function (c) { return now - c.ts <= 15000; });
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
        state.tabSplitCandidates[details.tabId] = pool;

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
          state.tabMedia[details.tabId] = (state.tabMedia[details.tabId] || []).filter(function (it) {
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
        const updatedList = state.tabMedia[details.tabId] || [];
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

export function registerWebRequestListeners(universalMode) {
  const targetMode = universalMode ? 'all' : 'scoped';
  if (currentWebRequestMode === targetMode) return;
  try {
    chrome.webRequest.onBeforeSendHeaders.removeListener(onBeforeSendHeadersHandler);
    chrome.webRequest.onHeadersReceived.removeListener(onHeadersReceivedHandler);
    chrome.webRequest.onErrorOccurred.removeListener(onErrorOccurredHandler);
  } catch (err) {
    S.debugLog('sniffer', 'removeListener skipped', err);
  }
  const filter = {
    urls: universalMode ? S.ALL_HTTP_URL_PATTERNS : S.MEDIA_SNIFF_URL_PATTERNS,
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
  chrome.webRequest.onErrorOccurred.addListener(
    onErrorOccurredHandler,
    filter
  );
  currentWebRequestMode = targetMode;
}
