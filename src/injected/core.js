(function () {
  'use strict';

  const CORE_SYM = Symbol.for('__va.injected.core__');
  if (window[CORE_SYM]) return;

  const BRIDGE_FLAG = '__dyCompassDl';
  const READY_FLAG = '__dyCompassDlBridgeReady';
  const RESCAN_FLAG = '__dyCompassDlRescan';
  const INSPECT_VIDEO_FLAG = '__dyCompassDlInspectVideo';
  const RESET_FLAG = '__dyCompassDlReset';
  const DEBUG_FLAG = '__vaSetDebug';
  const INSPECT_CACHE_MS = 500;
  const MAX_QUEUE = 120;
  const MAX_JSON_BYTES = 5 * 1024 * 1024;
  const MAX_DEPTH = 12;
  const MAX_NODES = 6000;

  let bridgeReady = false;
  let debugEnabled = false;
  const pendingQueue = [];
  const emittedUrls = new Set();
  const emittedMetaKeys = new Set();
  const inspectedVideoMap = new WeakMap();
  const siteHandlers = [];
  let lastResolvedVideoEl = null;
  let anyMediaEmittedSinceRoute = false;

  const HOST = (location.hostname || '').toLowerCase();
  const IS_XHS = HOST === 'xiaohongshu.com' || HOST.endsWith('.xiaohongshu.com') || HOST === 'xhslink.com' || HOST.endsWith('.xhslink.com');
  const IS_BILI = HOST === 'bilibili.com' || HOST.endsWith('.bilibili.com') || HOST === 'b23.tv' || HOST.endsWith('.b23.tv');
  const IS_DOUYIN = HOST === 'douyin.com' || HOST.endsWith('.douyin.com') || HOST === 'iesdouyin.com' || HOST.endsWith('.iesdouyin.com');

  const VIDEO_CDN_RE = /(?:douyinvod\.com|bytevcloudapi\.com|zjcdn\.com|snssdk\.com|ixigua\.com|volccdn\.com|volces\.com|ecombdimg\.com|bytedtos\.com|amemv\.com|pstatp\.com|toutiaovod\.com|xhscdn\.com|xhscdn\.net|bilivideo\.com|bilivideo\.cn)/i;
  const STATIC_EXT_RE = /\.(?:jpg|jpeg|png|webp|gif|svg|heic|avif|ico|css|js|mjs|woff|woff2|ttf|otf|json|xml)(\?|#|$)/i;
  const VIDEO_EXT_RE = /\.(?:mp4|webm|mov|m4v|flv)(\?|#|$)/i;
  const M3U8_EXT_RE = /\.m3u8(\?|#|$)/i;
  const MEDIA_HINT_RE = /(?:video|aweme|item|play|material|detail|list|rank|compass|buyin|douyinvod|mp4|m3u8|creative|feed|content|playurl|dynamic|opus|season|view)/i;
  const NOISE_API_RE = /(?:slardar|mon\.zijieapi|mcs\.snssdk|log_pb|\/monitor\/|telemetry|beacon|heartbeat|abtest|\/comment\/|\/dm\/|danmaku|\/im\/|\/notice|\/unread|data\.bilibili\.com|cm\.bilibili\.com|\/x\/report|\/x\/click-interface|\/api\/sns\/web\/v\d+\/(?:comment|like|collect|unread|notification)|\/aweme\/v\d+\/web\/(?:im|notice|emoji|seo|general\/search\/sug|commit\/item\/digg|user\/following|relation\/))/i;
  const MEDIA_CDN_HOST_RE = /(?:douyinvod\.com|bytevcloudapi\.com|zjcdn\.com|ixigua\.com|volccdn\.com|volces\.com|douyinpic\.com|byteimg\.com|xhscdn\.com|xhscdn\.net|bilivideo\.com|bilivideo\.cn|hdslb\.com)/i;
  const BINARY_MEDIA_EXT_RE = /\.(?:mp4|m4s|m4a|ts|webm|mov|flv|mkv|jpg|jpeg|png|webp|gif|avif|heic|mp3|aac|ogg|woff2?|ttf|css|js|mjs)(\?|#|$)/i;

  const TITLE_KEYS = [
    'desc', 'title', 'video_title', 'item_title', 'material_title', 'material_name',
    'name', 'caption', 'content_title', 'product_title', 'aweme_title', 'short_title'
  ];
  const AUTHOR_KEYS = [
    'nickname', 'author_name', 'author_nickname', 'user_name', 'creator_name',
    'shop_name', 'nick_name', 'anchor_name', 'kol_name'
  ];
  const COVER_KEYS = [
    'cover', 'cover_url', 'origin_cover', 'dynamic_cover', 'poster', 'poster_url',
    'thumb', 'thumbnail', 'video_cover', 'first_frame', 'pic_url'
  ];
  const ID_KEYS = [
    'aweme_id', 'item_id', 'video_id', 'vid', 'material_id', 'content_id', 'creative_id'
  ];

  function getRouteSignature() {
    return (location.pathname || '') + '|' + (location.search || '');
  }

  let lastRouteSignature = getRouteSignature();

  function debugLog(scope) {
    if (!debugEnabled) return;
    try {
      const args = ['[视频助手][injected:' + (scope || 'core') + ']'];
      for (let i = 1; i < arguments.length; i++) args.push(arguments[i]);
      if (typeof console !== 'undefined' && typeof console.debug === 'function') {
        console.debug.apply(console, args);
      }
    } catch (_) {
      // Ignore console errors in restricted sandboxes
    }
  }

  function postToBridge(type, payload) {
    if (!payload) return;
    if (bridgeReady) {
      try {
        window.postMessage({ [BRIDGE_FLAG]: true, type: type, payload: payload }, '*');
      } catch (err) {
        debugLog('core', 'postMessage failed', err);
      }
      return;
    }
    if (pendingQueue.length < MAX_QUEUE) {
      pendingQueue.push({ type: type, payload: payload });
    }
  }

  function flushQueue() {
    bridgeReady = true;
    while (pendingQueue.length) {
      const msg = pendingQueue.shift();
      try {
        window.postMessage({ [BRIDGE_FLAG]: true, type: msg.type, payload: msg.payload }, '*');
      } catch (err) {
        debugLog('core', 'flushQueue postMessage failed', err);
      }
    }
  }

  function isHttpUrl(val) {
    return typeof val === 'string' && /^(?:https?:)?\/\//i.test(val) && val.length < 4096;
  }

  function upgradeHttps(url) {
    if (!isHttpUrl(url)) return '';
    let u = url.trim();
    if (u.startsWith('//')) u = 'https:' + u;
    return u.replace(/^http:\/\//i, 'https://');
  }

  function normalizeNoWatermark(url) {
    let u = upgradeHttps(url);
    if (!u) return '';
    if (u.includes('/playwm/')) u = u.replace('/playwm/', '/play/');
    return u;
  }

  function isCandidateVideoUrl(url) {
    if (!isHttpUrl(url)) return false;
    const lower = url.toLowerCase();
    if (STATIC_EXT_RE.test(lower)) return false;
    if (lower.includes('mime_type=image') && !lower.includes('mime_type=video')) return false;
    if (lower.includes('mime_type=audio') || lower.includes('audio_mp4') || lower.includes('media_type=audio')) return false;
    if (lower.endsWith('.m4s') || /\.m4s(\?|#|$)/i.test(lower)) return false;
    if (M3U8_EXT_RE.test(lower) || VIDEO_EXT_RE.test(lower)) return true;
    if (VIDEO_CDN_RE.test(lower)) {
      return (
        lower.includes('mime_type=video') ||
        lower.includes('/video/') ||
        lower.includes('tos-cn-v-') ||
        lower.includes('play') ||
        lower.includes('aweme') ||
        lower.includes('douyinvod.com') ||
        lower.includes('bytevcloudapi.com')
      );
    }
    return false;
  }

  function pickFirstUrlFromField(val) {
    if (!val) return '';
    if (typeof val === 'string') return isHttpUrl(val) ? val : '';
    if (Array.isArray(val)) {
      for (let i = 0; i < val.length; i++) {
        if (typeof val[i] === 'string' && isHttpUrl(val[i])) return val[i];
      }
      return '';
    }
    if (typeof val === 'object') {
      if (Array.isArray(val.url_list)) {
        for (let i = 0; i < val.url_list.length; i++) {
          if (typeof val.url_list[i] === 'string' && isHttpUrl(val.url_list[i])) return val.url_list[i];
        }
      }
      if (typeof val.url === 'string' && isHttpUrl(val.url)) return val.url;
      if (typeof val.main_url === 'string' && isHttpUrl(val.main_url)) return val.main_url;
      if (typeof val.backup_url === 'string' && isHttpUrl(val.backup_url)) return val.backup_url;
    }
    return '';
  }

  function pickAllUrlsFromArray(arr) {
    const out = [];
    if (!Array.isArray(arr)) return out;
    for (let i = 0; i < arr.length; i++) {
      const u = upgradeHttps(arr[i]);
      if (u && out.indexOf(u) === -1) out.push(u);
    }
    return out;
  }

  function pickCover(obj) {
    if (!obj || typeof obj !== 'object') return '';
    for (let i = 0; i < COVER_KEYS.length; i++) {
      const k = COVER_KEYS[i];
      if (obj[k]) {
        const u = pickFirstUrlFromField(obj[k]);
        if (u) return upgradeHttps(u);
      }
    }
    if (obj.video && typeof obj.video === 'object') {
      for (let i = 0; i < COVER_KEYS.length; i++) {
        const k = COVER_KEYS[i];
        if (obj.video[k]) {
          const u = pickFirstUrlFromField(obj.video[k]);
          if (u) return upgradeHttps(u);
        }
      }
    }
    return '';
  }

  function pickString(obj, keys) {
    if (!obj || typeof obj !== 'object') return '';
    for (let i = 0; i < keys.length; i++) {
      const v = obj[keys[i]];
      if (typeof v === 'string') {
        const trimmed = v.trim();
        if (trimmed && trimmed.length <= 240 && !/^https?:\/\//i.test(trimmed)) return trimmed;
      }
    }
    return '';
  }

  function pickAuthor(obj) {
    if (!obj || typeof obj !== 'object') return '';
    if (typeof obj.author === 'string' && obj.author.trim()) return obj.author.trim();
    const bags = [obj.author, obj.user, obj.owner, obj.anchor];
    for (let i = 0; i < bags.length; i++) {
      if (bags[i] && typeof bags[i] === 'object') {
        const n = pickString(bags[i], AUTHOR_KEYS);
        if (n) return n;
      }
    }
    return pickString(obj, AUTHOR_KEYS);
  }

  function pickId(obj) {
    if (!obj || typeof obj !== 'object') return '';
    for (let i = 0; i < ID_KEYS.length; i++) {
      const v = obj[ID_KEYS[i]];
      if (typeof v === 'string' && v.trim()) return v.trim();
      if (typeof v === 'number' && Number.isFinite(v) && v > 1000) return String(v);
    }
    return '';
  }

  function normalizeDuration(val) {
    const num = Number(val);
    if (!Number.isFinite(num) || num <= 0) return 0;
    if (num > 3600) return Math.round((num / 1000) * 10) / 10;
    return Math.round(num * 10) / 10;
  }

  function normalizeDouyinDuration(val) {
    const num = Number(val);
    if (!Number.isFinite(num) || num <= 0) return 0;
    return num >= 600 ? Math.round((num / 1000) * 10) / 10 : Math.round(num * 10) / 10;
  }

  function formatQualityLabel(width, height) {
    const w = Number(width) || 0;
    const h = Number(height) || 0;
    const shortSide = w && h ? Math.min(w, h) : Math.max(w, h);
    if (shortSide >= 2160) return '4K';
    if (shortSide >= 1080) return '1080p';
    if (shortSide >= 720) return '720p';
    if (shortSide >= 540) return '540p';
    if (shortSide >= 360) return '360p';
    return '';
  }

  function dedupEmitKey(url) {
    try {
      const u = new URL(url);
      // Keep query so refreshed/re-signed URLs replace expired links
      return u.hostname + u.pathname + u.search;
    } catch (_) {
      return url.slice(0, 180);
    }
  }

  function emitMediaBatch(items, forceEmit) {
    if (!items || !items.length) return;
    const fresh = [];
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (!item || !item.url) continue;
      const key =
        (item.mediaType || 'video') + '|' +
        (item.platform || '') + '|' +
        (item.mediaType === 'dash' || item.mediaType === 'image' ? (item.awemeId || '') + '|' + (item.imageIndex !== undefined ? item.imageIndex : '') + '|' : '') +
        dedupEmitKey(item.url);
      if (!forceEmit && emittedUrls.has(key)) continue;
      if (emittedUrls.size > 2000) emittedUrls.clear();
      emittedUrls.add(key);
      fresh.push(item);
    }
    if (fresh.length) {
      anyMediaEmittedSinceRoute = true;
      postToBridge('API_MEDIA', fresh);
    }
  }

  function emitMetaHints(hints) {
    if (!hints || !hints.length) return;
    const fresh = [];
    for (let i = 0; i < hints.length; i++) {
      const h = hints[i];
      if (!h || (!h.awemeId && !h.title)) continue;
      const key = (h.awemeId || '') + '|' + (h.title || '').slice(0, 40);
      if (emittedMetaKeys.has(key)) continue;
      if (emittedMetaKeys.size > 1000) emittedMetaKeys.clear();
      emittedMetaKeys.add(key);
      fresh.push(h);
    }
    if (fresh.length) postToBridge('META_HINT', fresh);
  }

  const CARD_LINK_RULES_MAIN = {
    douyin: { selector: 'a[href*="/video/"], a[href*="/note/"]', re: /\/(?:video|note)\/(\d{10,})/ },
    xhs: { selector: 'a[href*="/explore/"], a[href*="/discovery/item/"], a[href*="/note/"]', re: /\/(?:explore|discovery\/item|note)\/([a-zA-Z0-9]+)/ },
    bili: { selector: 'a[href*="/video/BV"], a[href*="/video/av"]', re: /\/video\/(BV[a-zA-Z0-9]+|av\d+)/i }
  };

  function findCardLinkId(videoEl, hostType) {
    const rule = CARD_LINK_RULES_MAIN[hostType];
    if (!rule || !videoEl) return '';
    if (videoEl.closest) {
      try {
        const directAnchor = videoEl.closest(rule.selector);
        if (directAnchor && directAnchor.getAttribute) {
          const dm = (directAnchor.getAttribute('href') || '').match(rule.re);
          if (dm) return dm[1];
        }
      } catch (err) {
        debugLog('core', 'findCardLinkId closest error', err);
      }
    }
    let el = videoEl;
    let depth = 0;
    while (el && el !== document.body && depth < 10) {
      try {
        if (el.matches && el.matches(rule.selector) && el.getAttribute) {
          const mm = (el.getAttribute('href') || '').match(rule.re);
          if (mm) return mm[1];
        }
        if (el.querySelectorAll && el.querySelectorAll('video').length >= 2) break;
        if (hostType === 'douyin') {
          const attrId = el.getAttribute && (el.getAttribute('data-aweme-id') || el.getAttribute('data-e2e-vid'));
          if (attrId && /^\d{10,}$/.test(attrId)) return attrId;
        }
        const links = el.querySelectorAll ? el.querySelectorAll(rule.selector) : [];
        const ids = new Set();
        for (let i = 0; i < links.length; i++) {
          const m = (links[i].getAttribute('href') || '').match(rule.re);
          if (m) ids.add(m[1]);
        }
        if (ids.size >= 3) break;
        if (ids.size === 1) return Array.from(ids)[0];
      } catch (err) {
        debugLog('core', 'findCardLinkId error', err);
      }
      el = el.parentElement;
      depth++;
    }
    return '';
  }

  function clearVideoStamp(videoEl) {
    if (!videoEl || !videoEl.dataset) return;
    delete videoEl.dataset.vaAwemeId;
    delete videoEl.dataset.vaTitle;
    delete videoEl.dataset.vaAuthor;
  }

  function videoSignature(videoEl) {
    return (videoEl.currentSrc || videoEl.src || '') + '|' + getRouteSignature();
  }

  function stampAndEmitResolved(videoEl, info) {
    if (!info || (!info.awemeId && !info.title)) return;
    try {
      if (info.awemeId && videoEl.dataset.vaAwemeId !== String(info.awemeId)) clearVideoStamp(videoEl);
      if (info.awemeId) videoEl.dataset.vaAwemeId = String(info.awemeId);
      if (info.title) videoEl.dataset.vaTitle = String(info.title).slice(0, 120);
      if (info.author) videoEl.dataset.vaAuthor = String(info.author).slice(0, 60);
    } catch (err) {
      debugLog('core', 'dataset stamp failed', err);
    }
    postToBridge('ACTIVE_VIDEO_RESOLVED', {
      vaVid: (videoEl.dataset && videoEl.dataset.vaVid) || '',
      awemeId: info.awemeId ? String(info.awemeId) : '',
      title: info.title ? String(info.title).slice(0, 120) : '',
      author: info.author ? String(info.author).slice(0, 60) : '',
      cover: info.cover || '',
      duration: Number(info.duration) || 0,
      ts: Date.now()
    });
  }

  function cacheInspectedVideo(videoEl, info) {
    inspectedVideoMap.set(videoEl, {
      sig: videoSignature(videoEl),
      parentEl: videoEl.parentElement || null,
      ts: Date.now(),
      info: info
    });
    lastResolvedVideoEl = videoEl;
  }

  function inspectVideoElement(videoEl, force) {
    if (!videoEl || videoEl.tagName !== 'VIDEO') return false;

    // Players reuse/move one <video> across cards, so invalidate on signature OR parent change
    const entry = inspectedVideoMap.get(videoEl);
    if (entry && (entry.sig !== videoSignature(videoEl) || entry.parentEl !== (videoEl.parentElement || null))) {
      inspectedVideoMap.delete(videoEl);
      clearVideoStamp(videoEl);
    } else if (entry && !force && Date.now() - entry.ts < INSPECT_CACHE_MS) {
      if (videoEl !== lastResolvedVideoEl) {
        lastResolvedVideoEl = videoEl;
        stampAndEmitResolved(videoEl, entry.info);
      }
      return true;
    }

    for (let i = 0; i < siteHandlers.length; i++) {
      const h = siteHandlers[i];
      if (h && typeof h.inspectVideo === 'function') {
        if (h.inspectVideo(videoEl, !!force)) return true;
      }
    }
    return false;
  }

  function resetEmitCachesIfRouteChanged() {
    const sig = getRouteSignature();
    if (sig === lastRouteSignature) return;
    lastRouteSignature = sig;
    lastResolvedVideoEl = null;
    anyMediaEmittedSinceRoute = false;
    emittedUrls.clear();
    emittedMetaKeys.clear();

    // Clear stale dataset bindings on reused <video> elements across SPA navigation
    try {
      const videos = document.getElementsByTagName('video');
      for (let i = 0; i < videos.length; i++) {
        const ds = videos[i].dataset;
        if (ds) {
          delete ds.vaAwemeId;
          delete ds.vaTitle;
          delete ds.vaAuthor;
        }
      }
    } catch (err) {
      debugLog('core', 'clear video dataset failed', err);
    }

    for (let i = 0; i < siteHandlers.length; i++) {
      const h = siteHandlers[i];
      if (h && typeof h.onRouteChanged === 'function') {
        try { h.onRouteChanged(sig); } catch (err) { debugLog('core', 'onRouteChanged error', err); }
      }
    }
  }

  function runAllStateScans() {
    resetEmitCachesIfRouteChanged();
    for (let i = 0; i < siteHandlers.length; i++) {
      const h = siteHandlers[i];
      if (h && typeof h.scanInitialState === 'function') {
        try { h.scanInitialState(); } catch (err) { debugLog(h.id, 'scanInitialState error', err); }
      }
    }
  }

  function processJsonPayload(reqUrl, data) {
    if (!data || typeof data !== 'object') return;
    for (let i = 0; i < siteHandlers.length; i++) {
      const h = siteHandlers[i];
      if (h && typeof h.processJson === 'function') {
        try {
          if (h.processJson(String(reqUrl || ''), data) === true) return;
        } catch (err) {
          debugLog(h.id, 'processJson error', err);
        }
      }
    }
  }

  function shouldPrecheckNetworkUrl(reqUrl) {
    const u = String(reqUrl || '');
    if (!u) return true;
    if (MEDIA_CDN_HOST_RE.test(u) || BINARY_MEDIA_EXT_RE.test(u)) return false;
    if (NOISE_API_RE.test(u)) return false;
    for (let i = 0; i < siteHandlers.length; i++) {
      const h = siteHandlers[i];
      if (h && typeof h.precheckUrl === 'function') {
        const res = h.precheckUrl(u);
        if (typeof res === 'boolean') return res;
      }
    }
    return true;
  }

  function shouldInspectTextResponse(reqUrl, contentType, text) {
    if (!text || text.length < 20 || text.length > MAX_JSON_BYTES) return false;
    const ct = (contentType || '').toLowerCase();
    const looksJson = ct.includes('json') || ((text[0] === '{' || text[0] === '[') && (!ct || ct.includes('text/plain')));
    if (!looksJson) return false;
    for (let i = 0; i < siteHandlers.length; i++) {
      const h = siteHandlers[i];
      if (h && typeof h.shouldInspectText === 'function') {
        const res = h.shouldInspectText(reqUrl || '', ct, text);
        if (typeof res === 'boolean') return res;
      }
    }
    if (MEDIA_HINT_RE.test(reqUrl || '')) return true;
    return /douyinvod|play_addr|play_url|video_url|m3u8|aweme_id|mp4_url|bytevcloudapi/i.test(text);
  }

  // Passive fetch hook (strictly avoids cloning opaque or binary video streams)
  if (typeof window.fetch === 'function') {
    const origFetch = window.fetch;
    window.fetch = function () {
      const args = arguments;
      const promise = origFetch.apply(this, args);
      try {
        const rawInput = args[0];
        const reqUrl = typeof rawInput === 'string'
          ? rawInput
          : (rawInput && (rawInput.url || rawInput.href)) || '';
        if (reqUrl && !shouldPrecheckNetworkUrl(reqUrl)) return promise;
        promise.then(function (response) {
          try {
            if (!response || !response.ok) return;
            if (response.type === 'opaque' || response.type === 'opaqueredirect') return;
            const effectiveUrl = reqUrl || response.url || '';
            if (!shouldPrecheckNetworkUrl(effectiveUrl)) return;
            const cl = response.headers ? parseInt(response.headers.get('content-length') || '0', 10) : 0;
            if (cl > MAX_JSON_BYTES) return;
            const ct = response.headers ? (response.headers.get('content-type') || '').toLowerCase() : '';
            const isJsonCt = ct.includes('json') || ct.includes('text/plain');
            if (ct && !isJsonCt) return;
            if (!ct && !MEDIA_HINT_RE.test(effectiveUrl)) return;
            const clone = response.clone();
            clone.text().then(function (text) {
              try {
                if (!shouldInspectTextResponse(effectiveUrl, ct, text)) return;
                const parsed = JSON.parse(text);
                processJsonPayload(effectiveUrl, parsed);
              } catch (err) {
                debugLog('fetch', 'json parse skipped', effectiveUrl, err);
              }
            }).catch(function (err) {
              debugLog('fetch', 'clone.text failed', err);
            });
          } catch (err) {
            debugLog('fetch', 'response inspect failed', err);
          }
        }).catch(function () {
          // Host page fetch rejection is normal (aborts/network errors)
        });
      } catch (err) {
        debugLog('fetch', 'hook setup error', err);
      }
      return promise;
    };
  }

  // Passive XMLHttpRequest hook ({ once: true } avoids listener stacking on reused XHR instances)
  if (typeof XMLHttpRequest === 'function') {
    const origOpen = XMLHttpRequest.prototype.open;
    const origSend = XMLHttpRequest.prototype.send;
    const xhrUrlMap = new WeakMap();

    XMLHttpRequest.prototype.open = function (method, url) {
      try {
        xhrUrlMap.set(this, typeof url === 'string' ? url : String(url || ''));
      } catch (err) {
        debugLog('xhr', 'open map failed', err);
      }
      return origOpen.apply(this, arguments);
    };

    XMLHttpRequest.prototype.send = function () {
      try {
        const xhr = this;
        xhr.addEventListener('load', function () {
          try {
            if (xhr.status < 200 || xhr.status >= 300) return;
            const reqUrl = xhrUrlMap.get(xhr) || xhr.responseURL || '';
            if (!shouldPrecheckNetworkUrl(reqUrl)) return;
            const ct = xhr.getResponseHeader('content-type') || '';
            if (xhr.responseType === 'json' && xhr.response && typeof xhr.response === 'object') {
              processJsonPayload(reqUrl, xhr.response);
              return;
            }
            if (xhr.responseType !== '' && xhr.responseType !== 'text') return;
            const text = xhr.responseText;
            if (!shouldInspectTextResponse(reqUrl, ct, text)) return;
            const parsed = JSON.parse(text);
            processJsonPayload(reqUrl, parsed);
          } catch (err) {
            debugLog('xhr', 'load inspect failed', err);
          }
        }, { once: true });
      } catch (err) {
        debugLog('xhr', 'send hook error', err);
      }
      return origSend.apply(this, arguments);
    };
  }

  window.addEventListener('message', function (event) {
    if (event.source !== window || !event.data) return;
    if (event.data[READY_FLAG] === true) {
      flushQueue();
    } else if (event.data[RESET_FLAG] === true) {
      emittedUrls.clear();
      emittedMetaKeys.clear();
    } else if (event.data[DEBUG_FLAG] === true) {
      debugEnabled = !!event.data.enabled;
    } else if (event.data[RESCAN_FLAG] === true) {
      runAllStateScans();
      for (let i = 0; i < siteHandlers.length; i++) {
        const h = siteHandlers[i];
        if (h && typeof h.onRescan === 'function') {
          try { h.onRescan(); } catch (err) { debugLog(h.id, 'onRescan error', err); }
        }
      }
    } else if (event.data[INSPECT_VIDEO_FLAG] === true) {
      const vaVid = event.data.vaVid;
      const force = !!event.data.force;
      if (vaVid && typeof vaVid === 'string' && /^[a-zA-Z0-9_-]+$/.test(vaVid)) {
        const target = document.querySelector('video[data-va-vid="' + vaVid + '"]');
        if (target) {
          inspectVideoElement(target, force);
          return;
        }
      }
      const videos = document.getElementsByTagName('video');
      for (let i = 0; i < videos.length; i++) {
        const r = videos[i].getBoundingClientRect();
        if (r.width >= 100 && r.height >= 80) inspectVideoElement(videos[i], force);
      }
    }
  });

  document.addEventListener('play', function (e) {
    if (e.target && e.target.tagName === 'VIDEO') {
      inspectVideoElement(e.target, false);
    }
  }, true);

  // Guard loadeddata so offscreen preloaded feed cards never trigger Fiber walks
  document.addEventListener('loadeddata', function (e) {
    const v = e.target;
    if (!v || v.tagName !== 'VIDEO') return;
    if (v.paused && typeof v.getBoundingClientRect === 'function') {
      const r = v.getBoundingClientRect();
      if (r.width < 100 || r.height < 80) return;
    }
    inspectVideoElement(v, false);
  }, true);

  let initialScanScheduled = false;
  function scheduleInitialScans() {
    if (initialScanScheduled) return;
    initialScanScheduled = true;
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', function () {
        runAllStateScans();
        setTimeout(function () {
          if (!anyMediaEmittedSinceRoute) runAllStateScans();
        }, 800);
      }, { once: true });
    } else {
      setTimeout(runAllStateScans, 0);
      setTimeout(function () {
        if (!anyMediaEmittedSinceRoute) runAllStateScans();
      }, 800);
    }
  }

  let spaTimer = null;
  function scheduleSpaScan() {
    if (spaTimer) clearTimeout(spaTimer);
    spaTimer = setTimeout(function () {
      spaTimer = null;
      resetEmitCachesIfRouteChanged();
      runAllStateScans();
    }, 550);
  }

  if (IS_DOUYIN || IS_XHS || IS_BILI) {
    const origPush = history.pushState;
    const origReplace = history.replaceState;
    history.pushState = function () {
      const res = origPush.apply(this, arguments);
      scheduleSpaScan();
      return res;
    };
    history.replaceState = function () {
      const res = origReplace.apply(this, arguments);
      scheduleSpaScan();
      return res;
    };
    window.addEventListener('popstate', scheduleSpaScan);
  }

  // Passive MSE / Split-DASH detector (WeakMap avoids retaining MediaSource decode buffers)
  const mseMimeMap = new WeakMap();
  const mseBlobInfoMap = new WeakMap();

  function reportMseInfo(blobUrl, mimeSet) {
    if (!blobUrl || !mimeSet) return;
    let hasVideo = false;
    let hasAudio = false;
    mimeSet.forEach(function (m) {
      if (m.startsWith('video/')) hasVideo = true;
      if (m.startsWith('audio/')) hasAudio = true;
    });
    postToBridge('MSE_INFO', {
      blobUrl: blobUrl,
      hasVideoBuffer: hasVideo,
      hasAudioBuffer: hasAudio,
      isSplitDash: hasVideo && hasAudio,
      ts: Date.now()
    });
  }

  if (typeof window.MediaSource === 'function' && window.MediaSource.prototype.addSourceBuffer) {
    const origAddSourceBuffer = window.MediaSource.prototype.addSourceBuffer;
    window.MediaSource.prototype.addSourceBuffer = function (mimeType) {
      try {
        let set = mseMimeMap.get(this);
        if (!set) {
          set = new Set();
          mseMimeMap.set(this, set);
        }
        const m = String(mimeType || '').toLowerCase();
        if (m) set.add(m);
        const knownBlob = mseBlobInfoMap.get(this);
        if (knownBlob) reportMseInfo(knownBlob, set);
      } catch (err) {
        debugLog('mse', 'addSourceBuffer hook failed', err);
      }
      return origAddSourceBuffer.apply(this, arguments);
    };
  }

  if (typeof URL === 'function' && typeof URL.createObjectURL === 'function') {
    const origCreateObjectURL = URL.createObjectURL;
    URL.createObjectURL = function (obj) {
      const result = origCreateObjectURL.apply(this, arguments);
      try {
        if (typeof window.MediaSource === 'function' && obj instanceof window.MediaSource) {
          mseBlobInfoMap.set(obj, result);
          let set = mseMimeMap.get(obj);
          if (!set) {
            set = new Set();
            mseMimeMap.set(obj, set);
          }
          reportMseInfo(result, set);
        }
      } catch (err) {
        debugLog('mse', 'createObjectURL hook failed', err);
      }
      return result;
    };
  }

  window[CORE_SYM] = {
    HOST: HOST,
    IS_XHS: IS_XHS,
    IS_BILI: IS_BILI,
    IS_DOUYIN: IS_DOUYIN,
    MAX_JSON_BYTES: MAX_JSON_BYTES,
    MAX_DEPTH: MAX_DEPTH,
    MAX_NODES: MAX_NODES,
    M3U8_EXT_RE: M3U8_EXT_RE,
    VIDEO_EXT_RE: VIDEO_EXT_RE,
    STATIC_EXT_RE: STATIC_EXT_RE,
    MEDIA_HINT_RE: MEDIA_HINT_RE,
    TITLE_KEYS: TITLE_KEYS,
    AUTHOR_KEYS: AUTHOR_KEYS,
    ID_KEYS: ID_KEYS,
    debugLog: debugLog,
    postToBridge: postToBridge,
    emitMediaBatch: emitMediaBatch,
    emitMetaHints: emitMetaHints,
    isHttpUrl: isHttpUrl,
    upgradeHttps: upgradeHttps,
    normalizeNoWatermark: normalizeNoWatermark,
    isCandidateVideoUrl: isCandidateVideoUrl,
    pickFirstUrlFromField: pickFirstUrlFromField,
    pickAllUrlsFromArray: pickAllUrlsFromArray,
    pickCover: pickCover,
    pickString: pickString,
    pickAuthor: pickAuthor,
    pickId: pickId,
    normalizeDuration: normalizeDuration,
    normalizeDouyinDuration: normalizeDouyinDuration,
    formatQualityLabel: formatQualityLabel,
    findCardLinkId: findCardLinkId,
    stampAndEmitResolved: stampAndEmitResolved,
    cacheInspectedVideo: cacheInspectedVideo,
    getRouteSignature: getRouteSignature,
    registerSite: function (handler) {
      if (handler) siteHandlers.push(handler);
    },
    scheduleInitialScans: scheduleInitialScans,
    processJsonPayload: processJsonPayload
  };

  scheduleInitialScans();
})();
