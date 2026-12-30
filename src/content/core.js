(function () {
  'use strict';

  if (globalThis.__VA_CONTENT_LOADED__) return;
  globalThis.__VA_CONTENT_LOADED__ = true;

  const S = globalThis.VideoAssistantShared;
  if (!S) return;

  const ACTIONS = S.ACTIONS;
  const BRIDGE_FLAG = '__dyCompassDl';
  const READY_FLAG = '__dyCompassDlBridgeReady';
  const RESCAN_FLAG = '__dyCompassDlRescan';
  const INSPECT_VIDEO_FLAG = '__dyCompassDlInspectVideo';
  const RESET_FLAG = '__dyCompassDlReset';
  const DEBUG_FLAG = '__vaSetDebug';
  const HINT_CACHE_MS = 1500;
  const IS_TOP_FRAME = window === window.top;

  const liveVideos = document.getElementsByTagName('video');
  const videoContainerMap = new WeakMap();
  let indexedVideoCount = -1;
  let videoMatchCache = new WeakMap();
  let videoHintCache = new WeakMap();
  const mseInfoByBlob = new Map();
  const lastDomReportKeys = new Set();

  let vidSeq = 1;
  let lastReportedActiveKey = '';
  let lastInspectTs = 0;
  let lastInspectSrc = '';
  let lastHoverCheckTs = 0;
  let lastObservedVideoCount = 0;
  let mutationDebounceTimer = null;

  const ctx = {
    S: S,
    ACTIONS: ACTIONS,
    IS_TOP_FRAME: IS_TOP_FRAME,
    liveVideos: liveVideos,
    mseInfoByBlob: mseInfoByBlob,
    currentSettings: Object.assign({}, S.DEFAULT_SETTINGS),
    tabMediaCache: [],
    tabMediaVersion: 0,
    progressByItemId: {},
    videoDownloadMap: new WeakMap(),
    activeHoverVideo: null,
    activeVideoContext: null,
    hostEl: null,
    pillVisible: false,
    pillLock: null,
    // Wired by recorder.js and floating-ui.js
    isRecording: function () { return false; },
    getRecordStartTs: function () { return 0; },
    startVideoRecording: function () { return { ok: false, message: '录制模块未加载' }; },
    stopVideoRecording: function () { return { ok: false, message: '录制模块未加载' }; },
    ensureFloatingUi: function () { return false; },
    removeFloatingUi: function () {},
    updateFloatingPill: function () {},
    schedulePillUpdate: function () {},
    updateEdgeBadge: function () {},
    setPillFeedback: function () {},
    renderDrawerList: function () {},
    scheduleDrawerRender: function () {},
    updateDrawerItemProgress: function () {},
    isDrawerOpen: function () { return false; }
  };

  function safeSendMessage(msg, cb) {
    try {
      if (!chrome || !chrome.runtime || !chrome.runtime.id) return;
      chrome.runtime.sendMessage(msg, function (res) {
        if (chrome.runtime.lastError) return;
        if (typeof cb === 'function') cb(res);
      });
    } catch (err) {
      S.debugLog('content', 'sendMessage failed', err);
    }
  }

  function syncDebugMode(enabled) {
    S.setDebugMode(!!enabled);
    try {
      window.postMessage({ [DEBUG_FLAG]: true, enabled: !!enabled }, '*');
    } catch (err) {
      S.debugLog('content', 'syncDebugMode postMessage failed', err);
    }
  }

  function signalBridgeReady() {
    try {
      window.postMessage({ [READY_FLAG]: true }, '*');
    } catch (err) {
      S.debugLog('content', 'signalBridgeReady failed', err);
    }
  }

  function triggerMainRescan() {
    try {
      window.postMessage({ [RESCAN_FLAG]: true }, '*');
    } catch (err) {
      S.debugLog('content', 'triggerMainRescan failed', err);
    }
  }

  function ensureVideoId(video) {
    if (!video || video.tagName !== 'VIDEO') return '';
    try {
      if (!video.dataset.vaVid) video.dataset.vaVid = 'v' + (vidSeq++);
      return video.dataset.vaVid;
    } catch (err) {
      S.debugLog('content', 'ensureVideoId failed', err);
      return '';
    }
  }

  function requestVideoInspect(video, force) {
    try {
      const vaVid = video ? ensureVideoId(video) : '';
      window.postMessage({ [INSPECT_VIDEO_FLAG]: true, vaVid: vaVid, force: !!force }, '*');
    } catch (err) {
      S.debugLog('content', 'requestVideoInspect failed', err);
    }
  }

  // O(1) hover index mapping each <video> and up to 2 ancestor wrappers -> HTMLVideoElement (no 6-video cap!)
  function refreshVideoContainerIndex() {
    const count = liveVideos.length;
    indexedVideoCount = count;
    const body = document.body;
    for (let i = 0; i < count; i++) {
      const v = liveVideos[i];
      videoContainerMap.set(v, v);
      const p1 = v.parentElement;
      if (p1 && p1 !== body) {
        videoContainerMap.set(p1, v);
        const p2 = p1.parentElement;
        if (p2 && p2 !== body) {
          videoContainerMap.set(p2, v);
        }
      }
    }
  }

  function findVideoNearTarget(target) {
    const count = liveVideos.length;
    if (!count || !target || target.nodeType !== 1) return null;
    if (target.tagName === 'VIDEO') return target;
    if (indexedVideoCount !== count) refreshVideoContainerIndex();
    let el = target;
    const body = document.body;
    for (let d = 0; d < 3 && el && el !== body; d++) {
      const mapped = videoContainerMap.get(el);
      if (mapped && mapped.isConnected) return mapped;
      el = el.parentElement;
    }
    return null;
  }

  function cleanText(t) {
    if (!t || typeof t !== 'string') return '';
    return t.replace(/\s+/g, ' ').trim().slice(0, 100);
  }

  const NEARBY_TITLE_SELECTOR = [
    '#detail-title',
    '.note-content .title',
    '.note-content .desc',
    'h1.video-title',
    '.video-title',
    '[class*="mediainfo_mediaTitle"]',
    '.title',
    '[class*="title"]',
    '[class*="Title"]',
    '[class*="desc"]',
    '[class*="Desc"]',
    '[data-e2e="video-desc"]',
    '[data-e2e="detail-video-info"]',
    'a[href*="/video/"]',
    'h1',
    'h2',
    'h3'
  ].join(',');

  function findNearbyTitle(video) {
    if (video && video.dataset && video.dataset.vaTitle) {
      return cleanText(video.dataset.vaTitle);
    }
    if (!video) {
      const el = document.querySelector('#detail-title,.note-content .title,.note-content .desc,h1.video-title,.video-title,[class*="mediainfo_mediaTitle"]');
      if (el) {
        const txt = cleanText(el.textContent);
        if (txt && txt.length >= 2) return txt;
      }
      return cleanText(S.stripSiteTitleSuffix(document.title));
    }

    let el = video.parentElement;
    for (let depth = 0; depth < 7 && el; depth++) {
      if (el.getElementsByTagName('video').length >= 2) break;
      const isModal = el.getAttribute('role') === 'dialog' ||
        /modal|drawer|dialog|popover/i.test(el.className || '');
      if (isModal) {
        const found = el.querySelector(NEARBY_TITLE_SELECTOR);
        if (found) {
          const txt = cleanText(found.textContent);
          if (txt && txt.length >= 2 && txt.length <= 120) return txt;
        }
      }
      el = el.parentElement;
    }

    el = video.parentElement;
    for (let depth = 0; depth < 5 && el; depth++) {
      if (el.getElementsByTagName('video').length >= 2) break;
      const found = el.querySelector(NEARBY_TITLE_SELECTOR);
      if (found) {
        const txt = cleanText(found.textContent);
        if (txt && txt.length >= 2 && txt.length <= 120 && !S.isPlayerUiLabel(txt)) {
          return txt;
        }
      }
      el = el.parentElement;
    }
    return cleanText(S.stripSiteTitleSuffix(document.title));
  }

  function getVideoDirectSrc(video) {
    if (!video) return '';
    const cands = [video.currentSrc, video.src];
    const sources = video.querySelectorAll('source');
    for (let i = 0; i < sources.length; i++) cands.push(sources[i].src);
    for (let i = 0; i < cands.length; i++) {
      const s = cands[i];
      if (s && /^https?:\/\//i.test(s) && !S.isLikelyImageOrStaticUrl(s)) return s;
    }
    return '';
  }

  function extractCurrentNoteId() {
    return S.extractCurrentEntityId(location.href);
  }

  function scanDomVideos() {
    const videos = document.querySelectorAll('video');
    const items = [];
    let visibleCount = 0;
    let playingCount = 0;

    for (let i = 0; i < videos.length; i++) {
      const v = videos[i];
      const rect = v.getBoundingClientRect();
      if (rect.width >= 100 && rect.height >= 80) visibleCount++;
      if (!v.paused && !v.ended && v.readyState >= 2) playingCount++;

      const src = getVideoDirectSrc(v);
      if (!src) continue;
      if (S.isBiliHost(location.hostname) && S.isM4sUrl(src)) continue;
      const dedup = 'v|' + src.split('?')[0];
      if (lastDomReportKeys.has(dedup)) continue;
      lastDomReportKeys.add(dedup);
      if (lastDomReportKeys.size > 400) lastDomReportKeys.clear();

      items.push({
        url: src,
        mediaType: S.isM3u8Url(src) ? 'm3u8' : 'video',
        width: v.videoWidth || Math.round(rect.width) || 0,
        height: v.videoHeight || Math.round(rect.height) || 0,
        duration: Number.isFinite(v.duration) && v.duration > 0 ? Math.round(v.duration * 10) / 10 : 0,
        cover: v.poster || '',
        title: findNearbyTitle(v),
        source: 'dom',
        pageUrl: location.href,
        referer: location.origin + '/',
        ts: Date.now()
      });
    }

    if (items.length) safeSendMessage({ action: ACTIONS.REPORT_MEDIA, items: items });
    return { total: videos.length, visible: visibleCount, playing: playingCount, isRecording: ctx.isRecording() };
  }

  function scanDomImages() {
    const host = (location.hostname || '').toLowerCase();
    const items = [];

    if (S.isXhsHost(host)) {
      const noteId = S.extractCurrentEntityId(location.href);
      const imgs = document.querySelectorAll('.note-container .swiper-slide:not(.swiper-slide-duplicate) img, .note-slider-img, .media-container .swiper-slide:not(.swiper-slide-duplicate) img');
      const seen = new Set();
      let idx = 0;
      imgs.forEach(function (img) {
        const raw = img.currentSrc || img.getAttribute('src') || '';
        if (!raw || !/xhscdn|xiaohongshu/i.test(raw) || /avatar|emoji/i.test(raw)) return;
        const key = S.extractXhsImageKey(raw, '') || raw.split('?')[0];
        if (seen.has(key)) return;
        seen.add(key);
        const dedup = 'ximg|' + noteId + '|' + key;
        if (lastDomReportKeys.has(dedup)) {
          idx++;
          return;
        }
        lastDomReportKeys.add(dedup);
        const chain = S.buildXhsOriginalImageUrls(raw, '');
        if (!chain.length) return;
        items.push({
          url: chain[0],
          fallbackUrls: chain.slice(1),
          mediaType: 'image',
          isOriginalImage: true,
          imageIndex: idx++,
          width: img.naturalWidth || 0,
          height: img.naturalHeight || 0,
          awemeId: noteId,
          title: findNearbyTitle(null),
          cover: raw,
          platform: 'xhs',
          source: 'dom',
          pageUrl: location.href,
          referer: 'https://www.xiaohongshu.com/',
          ts: Date.now()
        });
      });
    } else if (S.isBiliHost(host)) {
      const imgs = document.querySelectorAll('.bili-opus-view img, .opus-module-content img, #read-article-holder img, .bili-album__preview__picture img');
      const seen = new Set();
      let idx = 0;
      imgs.forEach(function (img) {
        const raw = img.currentSrc || img.getAttribute('data-src') || img.getAttribute('src') || '';
        if (!raw || !/hdslb\.com/i.test(raw) || /face|garb|bfs\/emote|vip|icon/i.test(raw)) return;
        if (img.naturalWidth && img.naturalWidth < 180 && img.naturalHeight < 180) return;
        const orig = S.stripBiliImageResize(raw);
        if (!orig || seen.has(orig)) return;
        seen.add(orig);
        const dedup = 'bimg|' + orig;
        if (lastDomReportKeys.has(dedup)) {
          idx++;
          return;
        }
        lastDomReportKeys.add(dedup);
        items.push({
          url: orig,
          mediaType: 'image',
          isOriginalImage: true,
          imageIndex: idx++,
          width: img.naturalWidth || 0,
          height: img.naturalHeight || 0,
          awemeId: 'bdom_' + location.pathname.replace(/[^a-zA-Z0-9]/g, '').slice(-12),
          title: findNearbyTitle(null),
          cover: orig,
          platform: 'bilibili',
          source: 'dom',
          pageUrl: location.href,
          referer: 'https://www.bilibili.com/',
          ts: Date.now()
        });
      });
    }

    if (items.length) safeSendMessage({ action: ACTIONS.REPORT_MEDIA, items: items });
  }

  function scanPerformanceResources() {
    try {
      const host = (location.hostname || '').toLowerCase();
      const currentId = extractCurrentNoteId();
      if (S.isDouyinHost(host)) {
        if (!currentId) return;
        const hasApiPlayable = ctx.tabMediaCache.some(function (it) {
          return it.source === 'api' &&
            (it.mediaType === 'video' || it.mediaType === 'dash') &&
            (!it.awemeId || String(it.awemeId) === currentId);
        });
        if (hasApiPlayable) return;
      }
      if (S.isXhsHost(host)) {
        if (!currentId) return;
        const hasXhsApi = ctx.tabMediaCache.some(function (it) {
          return it.source === 'api' && it.mediaType === 'video' && (!it.awemeId || String(it.awemeId) === currentId);
        });
        if (hasXhsApi) return;
      }

      if (typeof performance === 'undefined' || typeof performance.getEntriesByType !== 'function') return;
      const entries = performance.getEntriesByType('resource');
      if (!entries || !entries.length) return;
      const items = [];
      const seen = new Set();

      for (let i = entries.length - 1; i >= 0 && items.length < 6; i--) {
        const name = entries[i] && entries[i].name;
        if (!name || !/^https?:\/\//i.test(name)) continue;
        if (S.isLikelyImageOrStaticUrl(name) || S.isAudioHintUrl(name) || S.isM4sUrl(name)) continue;
        const isXhsVideo = /xhscdn\.(?:com|net)/i.test(name) && (/sns-video-|sns-bak-v|fe-video-|\/stream\//i.test(name) || S.isVideoExtUrl(name));
        const isGenericVideo = S.isVideoExtUrl(name) || S.isM3u8Url(name) || (/douyinvod\.com|bytevcloudapi\.com/i.test(name) && !S.isAudioHintUrl(name));
        if (!isXhsVideo && !isGenericVideo) continue;
        const dedup = 'perf|' + name.split('?')[0];
        if (seen.has(dedup) || lastDomReportKeys.has(dedup)) continue;
        seen.add(dedup);
        lastDomReportKeys.add(dedup);
        items.push({
          url: name,
          mediaType: S.isM3u8Url(name) ? 'm3u8' : 'video',
          awemeId: currentId,
          title: findNearbyTitle(null),
          platform: S.isXhsHost(host) ? 'xhs' : (S.isBiliHost(host) ? 'bilibili' : (S.isDouyinHost(host) ? 'douyin' : '')),
          source: 'sniff',
          pageUrl: location.href,
          referer: location.origin + '/',
          ts: Date.now()
        });
      }
      if (items.length) safeSendMessage({ action: ACTIONS.REPORT_MEDIA, items: items });
    } catch (err) {
      S.debugLog('content', 'scanPerformanceResources failed', err);
    }
  }

  function pickBestVideoElement() {
    if (!liveVideos.length) return null;
    let best = null;
    let bestScore = -1;
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    for (let i = 0; i < liveVideos.length; i++) {
      const v = liveVideos[i];
      const rect = v.getBoundingClientRect();
      if (rect.width < 120 || rect.height < 90) continue;
      const visibleW = Math.min(rect.right, vw) - Math.max(rect.left, 0);
      const visibleH = Math.min(rect.bottom, vh) - Math.max(rect.top, 0);
      if (visibleW <= 30 || visibleH <= 30) continue;

      let score = visibleW * visibleH;
      if (v === ctx.activeHoverVideo) score *= 3.5;
      if (!v.paused && !v.ended) score *= 2.5;
      if (v.currentSrc) score *= 1.2;
      if (score > bestScore) {
        bestScore = score;
        best = v;
      }
    }
    return best;
  }

  function getPostImages() {
    return S.selectPostImages(ctx.tabMediaCache, [extractCurrentNoteId(), ctx.activeVideoContext && ctx.activeVideoContext.awemeId]);
  }

  function getPostImageCount() {
    return getPostImages().length;
  }

  function downloadPostImages(cb) {
    const ids = getPostImages().map(function (it) { return it.id; });
    safeSendMessage({ action: ACTIONS.DOWNLOAD_ALL_IMAGES, itemIds: ids }, cb);
  }

  function getActiveVideoHint(video) {
    const src = video ? (video.currentSrc || video.src || '') : '';
    const mse = src && src.startsWith('blob:') ? mseInfoByBlob.get(src) : null;
    // Prefer live card DOM link ID over dataset so reused <video> elements never keep a stale ID
    const domLinkId = video ? S.extractCardEntityIdFromDom(video, location.hostname) : '';
    const domAwemeId = domLinkId || (video && video.dataset ? video.dataset.vaAwemeId : '') || '';
    // Only trust activeVideoContext when it describes this very <video>
    const av = ctx.activeVideoContext && (!video || !ctx.activeVideoContext.vaVid ||
      ctx.activeVideoContext.vaVid === (video.dataset && video.dataset.vaVid)) ? ctx.activeVideoContext : null;
    return {
      awemeId: domAwemeId || (av && av.awemeId) || '',
      currentNoteId: extractCurrentNoteId(),
      currentSrc: src && /^https?:\/\//i.test(src) ? src : '',
      isBlob: !!(src && src.startsWith('blob:')),
      isSplitDash: !!(mse && mse.isSplitDash),
      poster: video ? (video.poster || '') : '',
      duration: video && Number.isFinite(video.duration) && video.duration > 0 ? Math.round(video.duration * 10) / 10 : 0,
      width: video ? (video.videoWidth || 0) : 0,
      height: video ? (video.videoHeight || 0) : 0,
      nearbyTitle: findNearbyTitle(video) || (av && av.title) || '',
      pageUrl: location.href
    };
  }

  function getActiveVideoHintCached(video) {
    if (!video) return getActiveVideoHint(video);
    const key = [
      video.currentSrc || video.src || '',
      (video.dataset && video.dataset.vaAwemeId) || '',
      (ctx.activeVideoContext && ctx.activeVideoContext.awemeId) || '',
      location.href
    ].join('|');
    const now = Date.now();
    const cached = videoHintCache.get(video);
    if (cached && cached.key === key && cached.parentEl === (video.parentElement || null) && now - cached.ts < HINT_CACHE_MS) {
      return cached.hint;
    }
    const hint = getActiveVideoHint(video);
    videoHintCache.set(video, { key: key, parentEl: video.parentElement || null, ts: now, hint: hint });
    return hint;
  }

  function findMatchingCachedItemForVideo(video) {
    if (!ctx.tabMediaCache.length) return null;
    return S.findVideoForHint(ctx.tabMediaCache, getActiveVideoHintCached(video), ctx.currentSettings).item;
  }

  function getCachedMatchForVideo(video) {
    if (!video) return null;
    const awemeId = [(video.dataset && video.dataset.vaAwemeId) || '', video.currentSrc || video.src || '', location.href].join('|');
    const cached = videoMatchCache.get(video);
    if (cached && cached.version === ctx.tabMediaVersion && cached.awemeId === awemeId && cached.parentEl === (video.parentElement || null)) {
      return cached.matchedItem;
    }
    const matched = findMatchingCachedItemForVideo(video);
    videoMatchCache.set(video, {
      version: ctx.tabMediaVersion,
      awemeId: awemeId,
      parentEl: video.parentElement || null,
      matchedItem: matched
    });
    return matched;
  }

  function refreshTabState() {
    safeSendMessage({ action: ACTIONS.GET_TAB_MEDIA }, function (res) {
      if (!res) return;
      if (res.settings) {
        ctx.currentSettings = Object.assign({}, S.DEFAULT_SETTINGS, res.settings);
        syncDebugMode(ctx.currentSettings.debugMode);
      }
      if (Array.isArray(res.items)) {
        ctx.tabMediaCache = res.items;
        ctx.tabMediaVersion++;
      }
      if (res.activeDownloads && typeof res.activeDownloads === 'object') {
        Object.keys(res.activeDownloads).forEach(function (dlId) {
          const p = res.activeDownloads[dlId];
          if (p && p.itemId) ctx.progressByItemId[p.itemId] = p;
        });
      }
      if (!S.shouldShowFloatingUi(location.href, ctx.currentSettings)) {
        ctx.removeFloatingUi();
        return;
      }
      ctx.ensureFloatingUi();
      ctx.updateEdgeBadge();
      if (liveVideos.length > 0 || getPostImageCount() > 0) {
        ctx.schedulePillUpdate(false);
      }
    });
  }

  // Immediate bridge setup (runs at document_start)
  window.addEventListener('message', function (event) {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data[BRIDGE_FLAG] !== true) return;
    if (data.type === 'API_MEDIA' && Array.isArray(data.payload) && data.payload.length) {
      safeSendMessage({ action: ACTIONS.REPORT_MEDIA, items: data.payload });
    } else if (data.type === 'META_HINT' && Array.isArray(data.payload) && data.payload.length) {
      safeSendMessage({ action: ACTIONS.REPORT_META_HINT, hints: data.payload });
    } else if (data.type === 'MSE_INFO' && data.payload && data.payload.blobUrl) {
      if (mseInfoByBlob.size >= 30) {
        const oldest = mseInfoByBlob.keys().next().value;
        if (oldest !== undefined) mseInfoByBlob.delete(oldest);
      }
      mseInfoByBlob.set(data.payload.blobUrl, data.payload);
      safeSendMessage({ action: ACTIONS.REPORT_MSE_INFO, info: data.payload });
    } else if (data.type === 'ACTIVE_VIDEO_RESOLVED' && data.payload) {
      const p = data.payload;
      const curBest = ctx.activeHoverVideo || pickBestVideoElement();
      const curVid = curBest && curBest.dataset ? curBest.dataset.vaVid : '';
      if (!ctx.activeVideoContext || !p.vaVid || p.vaVid === curVid) {
        ctx.activeVideoContext = {
          vaVid: p.vaVid || '',
          awemeId: p.awemeId || '',
          currentNoteId: extractCurrentNoteId(),
          title: p.title || '',
          author: p.author || '',
          cover: p.cover || '',
          duration: p.duration || 0
        };
        const activeKey = (ctx.activeVideoContext.awemeId || '') + '|' + (ctx.activeVideoContext.title || '');
        if (activeKey !== '|' && activeKey !== lastReportedActiveKey) {
          lastReportedActiveKey = activeKey;
          safeSendMessage({ action: ACTIONS.SET_ACTIVE_VIDEO, activeVideo: ctx.activeVideoContext });
        }
        ctx.updateFloatingPill();
        if (ctx.isDrawerOpen()) ctx.scheduleDrawerRender();
      }
    }
  });

  document.addEventListener('mouseover', function (e) {
    if (liveVideos.length === 0 || !e.target) return;
    if (ctx.hostEl && (e.target === ctx.hostEl || ctx.hostEl.contains(e.target))) return;
    const now = Date.now();
    if (e.target.tagName !== 'VIDEO' && now - lastHoverCheckTs < 60) return;
    lastHoverCheckTs = now;
    const v = findVideoNearTarget(e.target);
    if (!v) return;
    const src = v.currentSrc || v.src || '';
    const needsInspect = v !== ctx.activeHoverVideo || src !== lastInspectSrc || (!(v.dataset && v.dataset.vaAwemeId) && now - lastInspectTs > 1200);
    if (!needsInspect) return;
    ctx.activeHoverVideo = v;
    lastInspectTs = now;
    lastInspectSrc = src;
    requestVideoInspect(v);
    ctx.schedulePillUpdate(false);
  }, { passive: true });

  document.addEventListener('play', function (e) {
    if (e.target && e.target.tagName === 'VIDEO') {
      ctx.activeHoverVideo = e.target;
      lastInspectTs = Date.now();
      lastInspectSrc = e.target.currentSrc || e.target.src || '';
      refreshVideoContainerIndex();
      requestVideoInspect(e.target);
      ctx.schedulePillUpdate(false);
    }
  }, true);

  window.addEventListener('scroll', function () { ctx.schedulePillUpdate(true); }, { passive: true, capture: true });
  window.addEventListener('resize', function () { ctx.schedulePillUpdate(true); }, { passive: true });

  chrome.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
    if (!msg || !msg.action) return;

    if (msg.action === ACTIONS.SCAN_DOM_NOW) {
      triggerMainRescan();
      requestVideoInspect(ctx.activeHoverVideo || pickBestVideoElement());
      const stats = scanDomVideos();
      scanDomImages();
      scanPerformanceResources();
      sendResponse({ ok: true, stats: stats });
      return true;
    }
    if (msg.action === ACTIONS.GET_ACTIVE_VIDEO_CONTEXT) {
      const video = ctx.activeHoverVideo || pickBestVideoElement();
      if (video) {
        requestVideoInspect(video);
        const hint = getActiveVideoHint(video);
        sendResponse({
          ok: true,
          activeVideo: {
            awemeId: hint.awemeId || '',
            currentNoteId: hint.currentNoteId || '',
            title: hint.nearbyTitle || '',
            author: (video.dataset && video.dataset.vaAuthor) || (ctx.activeVideoContext && ctx.activeVideoContext.author) || '',
            duration: hint.duration || 0
          }
        });
      } else {
        sendResponse({ ok: true, activeVideo: ctx.activeVideoContext || null });
      }
      return true;
    }
    if (msg.action === ACTIONS.START_VIDEO_RECORD) {
      sendResponse(ctx.startVideoRecording(null));
      return true;
    }
    if (msg.action === ACTIONS.STOP_VIDEO_RECORD) {
      sendResponse(ctx.stopVideoRecording());
      return true;
    }
    if (msg.action === ACTIONS.MEDIA_LIST_CLEARED) {
      lastDomReportKeys.clear();
      try { window.postMessage({ [RESET_FLAG]: true }, '*'); } catch (err) {
        S.debugLog('content', 'reset postMessage failed', err);
      }
      sendResponse({ ok: true });
      return false;
    }
    if (msg.action === ACTIONS.TAB_MEDIA_UPDATED) {
      if (Array.isArray(msg.items)) {
        ctx.tabMediaCache = msg.items;
        ctx.tabMediaVersion++;
        ctx.updateEdgeBadge();
        ctx.schedulePillUpdate(false);
      }
      sendResponse({ ok: true });
      return false;
    }
    if (msg.action === ACTIONS.SETTINGS_UPDATED) {
      if (msg.settings) {
        ctx.currentSettings = Object.assign({}, S.DEFAULT_SETTINGS, msg.settings);
        syncDebugMode(ctx.currentSettings.debugMode);
        if (!S.shouldShowFloatingUi(location.href, ctx.currentSettings)) {
          ctx.removeFloatingUi();
        } else {
          ctx.ensureFloatingUi();
          ctx.updateFloatingPill();
          ctx.updateEdgeBadge();
        }
      }
      sendResponse({ ok: true });
      return false;
    }
    if (msg.action === ACTIONS.DOWNLOAD_PROGRESS) {
      if (msg.itemId) {
        ctx.progressByItemId[msg.itemId] = Object.assign({}, msg, { _ts: Date.now() });
        ctx.updateDrawerItemProgress(msg);
      }
      // Re-evaluate floating pill strictly for the video currently under it (never leak progress across cards)
      ctx.schedulePillUpdate(false);
      if (msg.status === 'complete' || msg.status === 'error' || msg.status === 'cancelled') {
        setTimeout(function () { ctx.schedulePillUpdate(false); }, 2600);
      }
      sendResponse({ ok: true });
      return false;
    }
    if (msg.action === ACTIONS.GET_RECORD_STATE) {
      sendResponse({
        ok: true,
        recording: ctx.isRecording(),
        elapsed: ctx.isRecording() ? Math.floor((Date.now() - ctx.getRecordStartTs()) / 1000) : 0
      });
      return true;
    }
  });

  function startObservers() {
    refreshTabState();
    refreshVideoContainerIndex();
    if (liveVideos.length > 0) {
      scanDomVideos();
      ctx.schedulePillUpdate(false);
    }
    const host = (location.hostname || '').toLowerCase();
    const isMajor = S.isStrictPlatformHost(host);
    if (S.isXhsHost(host) || S.isBiliHost(host)) {
      scanDomImages();
    }

    // O(1) danmaku-proof observer; also handles pure-image modal open/close when liveVideos.length === 0
    lastObservedVideoCount = liveVideos.length;
    const observer = new MutationObserver(function () {
      const cnt = liveVideos.length;
      const lockedDisconnected = !!(ctx.pillVisible && ctx.pillLock && ctx.pillLock.videoEl && !ctx.pillLock.videoEl.isConnected);
      const imageModalPossible = cnt === 0 && getPostImageCount() > 0;
      if (cnt === lastObservedVideoCount && !lockedDisconnected && !imageModalPossible) return;
      if (cnt !== lastObservedVideoCount) {
        lastObservedVideoCount = cnt;
        refreshVideoContainerIndex();
      }
      if (mutationDebounceTimer) return;
      mutationDebounceTimer = setTimeout(function () {
        mutationDebounceTimer = null;
        ctx.schedulePillUpdate(false);
      }, imageModalPossible ? 300 : 120);
    });
    if (document.body) {
      observer.observe(document.body, { childList: true, subtree: true });
    }

    // Zero polling timers on Douyin/Bilibili/XHS; gentle 8s fallback only for Compass/generic sites
    if (!isMajor) {
      setInterval(function () {
        if (document.hidden || ctx.tabMediaCache.length > 0) return;
        scanDomVideos();
        scanPerformanceResources();
        if (liveVideos.length > 0 || ctx.pillVisible) ctx.schedulePillUpdate(false);
      }, 8000);
    }
  }

  Object.assign(ctx, {
    safeSendMessage: safeSendMessage,
    signalBridgeReady: signalBridgeReady,
    triggerMainRescan: triggerMainRescan,
    requestVideoInspect: requestVideoInspect,
    findNearbyTitle: findNearbyTitle,
    extractCurrentNoteId: extractCurrentNoteId,
    scanDomVideos: scanDomVideos,
    scanDomImages: scanDomImages,
    scanPerformanceResources: scanPerformanceResources,
    pickBestVideoElement: pickBestVideoElement,
    getPostImages: getPostImages,
    getPostImageCount: getPostImageCount,
    downloadPostImages: downloadPostImages,
    getActiveVideoHint: getActiveVideoHint,
    getActiveVideoHintCached: getActiveVideoHintCached,
    findMatchingCachedItemForVideo: findMatchingCachedItemForVideo,
    getCachedMatchForVideo: getCachedMatchForVideo,
    findVideoNearTarget: findVideoNearTarget,
    refreshVideoContainerIndex: refreshVideoContainerIndex,
    startObservers: startObservers
  });

  globalThis.__VA_CONTENT__ = ctx;

  signalBridgeReady();
  document.addEventListener('DOMContentLoaded', signalBridgeReady, { once: true });

  // Defer observer boot by a microtask so recorder.js & floating-ui.js finish attaching hooks
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', startObservers, { once: true });
  } else {
    Promise.resolve().then(startObservers);
  }
})();
