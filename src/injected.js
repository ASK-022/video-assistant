(function () {
  'use strict';

  // shared.js is loaded right before this file; take it off the page's global scope
  const S = window.DyCompassShared;
  try { delete window.DyCompassShared; } catch (_) {}
  if (!S || window.__DY_COMPASS_DL_INJECTED__) return;
  window.__DY_COMPASS_DL_INJECTED__ = true;

  const BRIDGE_FLAG = '__dyCompassDl';
  const READY_FLAG = '__dyCompassDlBridgeReady';
  const RESCAN_FLAG = '__dyCompassDlRescan';
  const INSPECT_VIDEO_FLAG = '__dyCompassDlInspectVideo';
  const RESET_FLAG = '__dyCompassDlReset';
  const INSPECT_CACHE_MS = 500;
  const MAX_QUEUE = 120;
  const MAX_JSON_BYTES = 5 * 1024 * 1024;
  const MAX_DEPTH = 12;
  const MAX_NODES = 6000;
  const MAX_AWEME_CACHE = 150;

  let bridgeReady = false;
  const pendingQueue = [];
  const emittedUrls = new Set();
  const emittedMetaKeys = new Set();
  const awemeCache = new Map();
  const awemePage = new WeakMap(); // aweme object -> pathname it was seen on
  let lastRouteSignature = (location.pathname || '') + '|' + (location.search || '');

  const HOST = (location.hostname || '').toLowerCase();
  const IS_XHS = HOST === 'xiaohongshu.com' || HOST.endsWith('.xiaohongshu.com') || HOST === 'xhslink.com' || HOST.endsWith('.xhslink.com');
  const IS_BILI = HOST === 'bilibili.com' || HOST.endsWith('.bilibili.com') || HOST === 'b23.tv' || HOST.endsWith('.b23.tv');
  const IS_DOUYIN = HOST === 'douyin.com' || HOST.endsWith('.douyin.com') || HOST === 'iesdouyin.com' || HOST.endsWith('.iesdouyin.com');

  const VIDEO_CDN_RE = /(?:douyinvod\.com|bytevcloudapi\.com|zjcdn\.com|snssdk\.com|ixigua\.com|volccdn\.com|volces\.com|ecombdimg\.com|bytedtos\.com|amemv\.com|pstatp\.com|xhscdn\.com|bilivideo\.com|bilivideo\.cn)/i;
  const STATIC_EXT_RE = /\.(?:jpg|jpeg|png|webp|gif|svg|heic|avif|ico|css|js|mjs|woff|woff2|ttf|otf|json|xml)(\?|#|$)/i;
  const VIDEO_EXT_RE = /\.(?:mp4|webm|mov|m4v|flv)(\?|#|$)/i;
  const M3U8_EXT_RE = /\.m3u8(\?|#|$)/i;
  const MEDIA_HINT_RE = /(?:video|aweme|item|play|material|detail|list|rank|compass|buyin|douyinvod|mp4|m3u8|creative|feed|content|playurl|dynamic|opus|season|view)/i;

  const URL_FIELD_KEYS = new Set([
    'play_url',
    'video_url',
    'video_play_url',
    'mp4_url',
    'origin_video_url',
    'main_url',
    'backup_url',
    'm3u8_url',
    'media_url',
    'video_src',
    'playaddr',
    'play_addr',
    'play_addr_h264',
    'play_addr_lowbr',
    'download_addr',
    'download_url',
    'src'
  ]);

  const TITLE_KEYS = [
    'desc',
    'title',
    'video_title',
    'item_title',
    'material_title',
    'material_name',
    'name',
    'caption',
    'content_title',
    'product_title',
    'aweme_title',
    'short_title'
  ];

  const AUTHOR_KEYS = [
    'nickname',
    'author_name',
    'author_nickname',
    'user_name',
    'creator_name',
    'shop_name',
    'nick_name',
    'anchor_name',
    'kol_name'
  ];

  const COVER_KEYS = [
    'cover',
    'cover_url',
    'origin_cover',
    'dynamic_cover',
    'poster',
    'poster_url',
    'thumb',
    'thumbnail',
    'video_cover',
    'first_frame',
    'pic_url'
  ];

  const ID_KEYS = [
    'aweme_id',
    'item_id',
    'video_id',
    'vid',
    'material_id',
    'content_id',
    'creative_id'
  ];

  const BILI_QN_LABELS = {
    127: '8K 超高清',
    126: '杜比视界',
    125: 'HDR 真彩',
    120: '4K 超清',
    116: '1080P 60帧',
    112: '1080P+ 高码率',
    80: '1080P 高清',
    74: '720P 60帧',
    64: '720P 高清',
    32: '480P 清晰',
    16: '360P 流畅'
  };

  const BILI_CODEC_MAP = {
    7: 'H.264',
    12: 'HEVC',
    13: 'AV1'
  };

  const biliPageMeta = {
    bvid: '',
    aid: '',
    cid: 0,
    epId: '',
    title: '',
    partTitle: '',
    partIndex: 1,
    author: '',
    cover: '',
    duration: 0,
    pages: []
  };

  function getBiliUrlIdentity() {
    const pathname = location.pathname || '';
    const bvMatch = pathname.match(/\/video\/(BV[a-zA-Z0-9]+)/i);
    const epMatch = pathname.match(/\/bangumi\/play\/ep(\d+)/i);
    let part = 1;
    try {
      const p = parseInt(new URLSearchParams(location.search).get('p') || '1', 10);
      if (Number.isFinite(p) && p > 0) part = p;
    } catch (_) {}
    return {
      urlBvid: bvMatch ? bvMatch[1] : '',
      urlEpId: epMatch ? epMatch[1] : '',
      urlPart: part
    };
  }

  const initialBiliIdentity = IS_BILI ? getBiliUrlIdentity() : { urlBvid: '', urlEpId: '', urlPart: 1 };

  function postToBridge(type, payload) {
    if (!payload) return;
    if (bridgeReady) {
      try {
        window.postMessage({ [BRIDGE_FLAG]: true, type: type, payload: payload }, '*');
      } catch (_) {}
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
      } catch (_) {}
    }
  }

  // Run heavy JSON work when the page is idle so it does not compete with scrolling/rendering
  function runWhenIdle(fn) {
    const safe = function () { try { fn(); } catch (_) {} };
    if (typeof window.requestIdleCallback === 'function') {
      window.requestIdleCallback(safe, { timeout: 600 });
    } else {
      setTimeout(safe, 0);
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
    if (u.includes('/playwm/')) {
      u = u.replace('/playwm/', '/play/');
    }
    return u;
  }

  function stripBiliImageResizeLocal(url) {
    return S.stripBiliImageResize(upgradeHttps(url));
  }


  const buildXhsOriginalImageUrlsLocal = S.buildXhsOriginalImageUrls;

  function isCandidateVideoUrl(url) {
    if (!isHttpUrl(url)) return false;
    const lower = url.toLowerCase();
    if (STATIC_EXT_RE.test(lower)) return false;
    if (lower.includes('mime_type=image') && !lower.includes('mime_type=video')) return false;
    if (lower.includes('mime_type=audio') || lower.includes('audio_mp4') || lower.includes('media_type=audio')) {
      return false;
    }
    if (lower.endsWith('.m4s') || /\.m4s(\?|#|$)/i.test(lower)) return false;
    if (M3U8_EXT_RE.test(lower) || VIDEO_EXT_RE.test(lower)) return true;
    if (VIDEO_CDN_RE.test(lower)) {
      if (
        lower.includes('mime_type=video') ||
        lower.includes('/video/') ||
        lower.includes('tos-cn-v-') ||
        lower.includes('play') ||
        lower.includes('aweme') ||
        lower.includes('douyinvod.com') ||
        lower.includes('bytevcloudapi.com')
      ) {
        return true;
      }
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
        if (trimmed && trimmed.length <= 240 && !/^https?:\/\//i.test(trimmed)) {
          return trimmed;
        }
      }
    }
    return '';
  }

  function pickAuthor(obj) {
    if (!obj || typeof obj !== 'object') return '';
    if (typeof obj.author === 'string' && obj.author.trim()) return obj.author.trim();
    if (obj.author && typeof obj.author === 'object') {
      const n = pickString(obj.author, AUTHOR_KEYS);
      if (n) return n;
    }
    if (obj.user && typeof obj.user === 'object') {
      const n = pickString(obj.user, AUTHOR_KEYS);
      if (n) return n;
    }
    if (obj.owner && typeof obj.owner === 'object') {
      const n = pickString(obj.owner, AUTHOR_KEYS);
      if (n) return n;
    }
    if (obj.anchor && typeof obj.anchor === 'object') {
      const n = pickString(obj.anchor, AUTHOR_KEYS);
      if (n) return n;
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

  // Douyin and XHS media objects give milliseconds, also for clips of a few seconds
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
      // Keep the query: a refreshed signature must replace the expired link
      return u.hostname + u.pathname + u.search;
    } catch (_) {
      return url.slice(0, 180);
    }
  }

  let anyMediaEmittedSinceRoute = false;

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
    if (fresh.length) {
      postToBridge('META_HINT', fresh);
    }
  }

  // =========================================================================
  // 1. DOUYIN EXTRACTOR (Video + Original Images + Live Photos)
  // =========================================================================
  function pickBestDouyinImageUrls(img) {
    const candidates = [];
    const pushAll = function (arr) {
      if (!Array.isArray(arr)) return;
      for (let i = 0; i < arr.length; i++) {
        const u = upgradeHttps(arr[i]);
        if (u && candidates.indexOf(u) === -1) candidates.push(u);
      }
    };
    // Prefer download_url_list (often full original unwatermarked) before url_list
    pushAll(img && img.download_url_list);
    pushAll(img && img.url_list);

    // Reorder so non-webp comes first while keeping original order inside each group
    const nonWebp = [];
    const webp = [];
    candidates.forEach(function (u) {
      if (/\.webp(\?|#|$)/i.test(u) || /format=webp/i.test(u)) webp.push(u);
      else nonWebp.push(u);
    });
    return nonWebp.concat(webp);
  }

  function getDouyinDetailId() {
    return IS_DOUYIN ? S.getRouteEntityId(S.getRouteKey(location.href)) : '';
  }

  function decodeMaybeBase64Url(str) {
    if (typeof str !== 'string') return '';
    const s = str.trim();
    if (!s) return '';
    if (isHttpUrl(s)) return s;
    if (/^[A-Za-z0-9+/=_-]{24,}$/.test(s)) {
      try {
        const b64 = s.replace(/-/g, '+').replace(/_/g, '/');
        const decoded = atob(b64);
        if (isHttpUrl(decoded)) return decoded;
      } catch (_) {}
    }
    return '';
  }

  function extractDouyinUrlList(addr) {
    const out = [];
    const push = function (raw) {
      const u = normalizeNoWatermark(decodeMaybeBase64Url(raw));
      if (u && out.indexOf(u) === -1) out.push(u);
    };
    if (!addr) return out;
    if (typeof addr === 'string') {
      push(addr);
      return out;
    }
    if (Array.isArray(addr)) {
      for (let i = 0; i < addr.length; i++) {
        const entry = addr[i];
        if (typeof entry === 'string') push(entry);
        else if (entry && typeof entry === 'object' && typeof entry.src === 'string') push(entry.src);
        else if (entry && typeof entry === 'object' && typeof entry.url === 'string') push(entry.url);
      }
      return out;
    }
    if (typeof addr === 'object') {
      const list = addr.url_list || addr.urlList;
      if (Array.isArray(list)) {
        for (let i = 0; i < list.length; i++) push(list[i]);
      }
      if (typeof addr.src === 'string') push(addr.src);
      if (typeof addr.url === 'string') push(addr.url);
      if (typeof addr.main_url === 'string') push(addr.main_url);
      if (typeof addr.backup_url_1 === 'string') push(addr.backup_url_1);
      if (typeof addr.backup_url_2 === 'string') push(addr.backup_url_2);
    }
    return out;
  }

  function extractDouyinPlayUrl(addr) {
    const list = extractDouyinUrlList(addr);
    return list.length ? list[0] : '';
  }

  function cacheAwemeObject(awemeId, obj) {
    if (!awemeId || !obj || typeof obj !== 'object') return;
    const id = String(awemeId);
    if (awemeCache.has(id)) awemeCache.delete(id);
    awemeCache.set(id, obj);
    awemePage.set(obj, location.pathname);
    if (awemeCache.size > MAX_AWEME_CACHE) {
      const oldest = awemeCache.keys().next().value;
      if (oldest !== undefined) awemeCache.delete(oldest);
    }
  }

  function parseDouyinVideoModel(v) {
    const out = { progH264: null, progAny: null, dashH264: null, dashAny: null, dashAudio: '', dashAudioFallbacks: [] };
    if (!v || !v.video_model) return out;
    let vm = v.video_model;
    if (typeof vm === 'string') {
      try { vm = JSON.parse(vm); } catch (_) { return out; }
    }
    if (!vm || typeof vm !== 'object') return out;

    const consider = function (bucket, cand) {
      if (!cand || !cand.url) return;
      if (!out[bucket] || cand.score > out[bucket].score) out[bucket] = cand;
    };

    const pickModelUrls = function (entry) {
      const urls = [];
      const add = function (raw) {
        const u = normalizeNoWatermark(decodeMaybeBase64Url(raw));
        if (u && urls.indexOf(u) === -1) urls.push(u);
      };
      add(entry.main_url || entry.mainUrl);
      add(entry.backup_url_1 || entry.backupUrl1);
      add(entry.backup_url_2 || entry.backupUrl2);
      add(entry.backup_url_3 || entry.backupUrl3);
      add(entry.url);
      return urls;
    };

    if (vm.video_list && typeof vm.video_list === 'object') {
      const entries = Array.isArray(vm.video_list) ? vm.video_list : Object.values(vm.video_list);
      for (let i = 0; i < entries.length; i++) {
        const e = entries[i];
        if (!e || typeof e !== 'object') continue;
        const urls = pickModelUrls(e);
        if (!urls.length) continue;
        const codecRaw = String(e.codec_type || e.codecType || '').toLowerCase();
        const isHevc = /h265|hevc|bytevc1|hvc1|hev1/.test(codecRaw);
        const cand = {
          url: urls[0],
          fallbackUrls: urls.slice(1),
          codec: isHevc ? 'HEVC' : 'H.264',
          score: Number(e.bitrate || e.bit_rate) || 0,
          size: Number(e.size || e.data_size) || 0,
          width: Number(e.vwidth || e.width) || 0,
          height: Number(e.vheight || e.height) || 0,
          isDash: false
        };
        if (!isHevc) consider('progH264', cand);
        consider('progAny', cand);
      }
    }

    if (vm.dynamic_video && typeof vm.dynamic_video === 'object') {
      const dvl = vm.dynamic_video.dynamic_video_list;
      if (Array.isArray(dvl)) {
        for (let i = 0; i < dvl.length; i++) {
          const e = dvl[i];
          if (!e || typeof e !== 'object') continue;
          const urls = pickModelUrls(e);
          if (!urls.length) continue;
          const codecRaw = String(e.codec_type || e.codecType || '').toLowerCase();
          const isHevc = /h265|hevc|bytevc1|hvc1|hev1/.test(codecRaw);
          const cand = {
            url: urls[0],
            fallbackUrls: urls.slice(1),
            codec: isHevc ? 'HEVC' : 'H.264',
            score: Number(e.bitrate || e.bit_rate) || 0,
            size: Number(e.size || e.data_size) || 0,
            width: Number(e.vwidth || e.width) || 0,
            height: Number(e.vheight || e.height) || 0,
            isDash: true
          };
          if (!isHevc) consider('dashH264', cand);
          consider('dashAny', cand);
        }
      }
      const dal = vm.dynamic_video.dynamic_audio_list;
      if (Array.isArray(dal)) {
        let bestBr = -1;
        for (let i = 0; i < dal.length; i++) {
          const e = dal[i];
          if (!e || typeof e !== 'object') continue;
          const urls = pickModelUrls(e);
          if (!urls.length) continue;
          const br = Number(e.bitrate || e.bit_rate) || 0;
          if (br >= bestBr) {
            bestBr = br;
            out.dashAudio = urls[0];
            out.dashAudioFallbacks = urls.slice(1);
          }
        }
      }
    }

    return out;
  }

  function extractDouyinDashAudio(v) {
    if (!v || typeof v !== 'object') return '';
    const lists = [v.bit_rate_audio, v.bitRateAudioList, v.dash_audio];
    let bestUrl = '';
    let bestBr = -1;
    for (let li = 0; li < lists.length; li++) {
      const arr = lists[li];
      if (!Array.isArray(arr)) continue;
      for (let i = 0; i < arr.length; i++) {
        const item = arr[i];
        if (!item || typeof item !== 'object') continue;
        const meta = item.audio_meta || item.audioMeta || item;
        const u = extractDouyinPlayUrl(meta.url_list || meta.urlList || meta.play_addr || meta.playAddr || item.url_list || item.play_addr || item.playAddr || item.src || meta.src);
        if (!u) continue;
        const br = Number(meta.bitrate || meta.bit_rate || item.bit_rate || item.bitRate || 0);
        if (br >= bestBr) {
          bestBr = br;
          bestUrl = u;
        }
      }
    }
    return bestUrl;
  }

  function extractFromAweme(aweme, outMedia, outHints, options) {
    if (!aweme || typeof aweme !== 'object') return false;
    const target = aweme.aweme_info || aweme.awemeInfo || aweme;
    if (!target || typeof target !== 'object') return false;
    const rawId = target.aweme_id || target.awemeId;
    if (!rawId && !target.video && !Array.isArray(target.images)) return false;

    const awemeId = rawId ? String(rawId) : pickId(target);

    // Cache before detail-page isolation so SPA switches resolve immediately
    if (IS_DOUYIN && awemeId && (target.video || Array.isArray(target.images))) {
      cacheAwemeObject(awemeId, target);
    }

    const bypassDetailGuard = options && options.bypassDetailGuard;
    // Strict detail-page isolation on Douyin: ignore sidebar/related/mix videos & hints
    const detailId = getDouyinDetailId();
    if (!bypassDetailGuard && IS_DOUYIN && detailId && awemeId && awemeId !== detailId) {
      return false;
    }

    const title = pickString(target, TITLE_KEYS);
    const author = pickAuthor(target) || (target.authorInfo && pickString(target.authorInfo, AUTHOR_KEYS)) || '';
    const cover = pickCover(target);

    if (awemeId || title) {
      outHints.push({
        awemeId: awemeId,
        title: title,
        author: author,
        cover: cover,
        ts: Date.now()
      });
    }

    let extracted = false;

    // ALWAYS extract image carousel (图文/图集) even when target.video exists (BGM track!)
    if (Array.isArray(target.images) && target.images.length > 0) {
      target.images.forEach(function (img, idx) {
        if (!img || typeof img !== 'object') return;
        const urls = pickBestDouyinImageUrls(img);
        if (urls.length) {
          outMedia.push({
            url: urls[0],
            fallbackUrls: urls.slice(1),
            mediaType: 'image',
            isOriginalImage: true,
            imageIndex: idx,
            width: Number(img.width) || 0,
            height: Number(img.height) || 0,
            awemeId: awemeId,
            title: title,
            author: author,
            cover: urls[0],
            platform: 'douyin',
            source: 'api',
            pageUrl: location.href,
            referer: location.origin + '/',
            ts: Date.now()
          });
          extracted = true;
        }
        // Douyin 实况图 (Live Photo video embedded inside images[i].video)
        if (img.video && typeof img.video === 'object') {
          const lpUrl = extractDouyinPlayUrl(img.video.play_addr_h264 || img.video.play_addr || img.video.playAddr);
          if (lpUrl) {
            outMedia.push({
              url: lpUrl,
              mediaType: 'video',
              isLivePhoto: true,
              livePhotoIndex: idx,
              width: Number(img.video.width) || Number(img.width) || 0,
              height: Number(img.video.height) || Number(img.height) || 0,
              duration: normalizeDouyinDuration(img.video.duration),
              awemeId: awemeId,
              title: title,
              author: author,
              cover: urls[0] || cover,
              platform: 'douyin',
              source: 'api',
              pageUrl: location.href,
              referer: location.origin + '/',
              ts: Date.now()
            });
            extracted = true;
          }
        }
      });
    }

    // Extract video if present and not purely a background audio holder for an image carousel
    const isImagePost = Array.isArray(target.images) && target.images.length > 0;
    const v = target.video;
    if (v && typeof v === 'object' && !isImagePost) {
      const width = Number(v.width) || 0;
      const height = Number(v.height) || 0;
      const duration = IS_DOUYIN
        ? normalizeDouyinDuration(v.duration || target.duration)
        : normalizeDuration(v.duration || target.duration);
      const vmParsed = parseDouyinVideoModel(v);
      const dashAudioUrl = extractDouyinDashAudio(v) || vmParsed.dashAudio || '';
      const dashAudioFallbacks = vmParsed.dashAudioFallbacks || [];

      let progH264 = vmParsed.progH264;
      let progAny = vmParsed.progAny;
      let dashH264 = vmParsed.dashH264;
      let dashAny = vmParsed.dashAny;

      const brList = Array.isArray(v.bit_rate) ? v.bit_rate : (Array.isArray(v.bitRateList) ? v.bitRateList : []);
      for (let i = 0; i < brList.length; i++) {
        const br = brList[i];
        if (!br || typeof br !== 'object') continue;
        const addrObj = br.play_addr || br.playAddr || br.playApi;
        const urls = extractDouyinUrlList(addrObj);
        if (!urls.length) continue;
        const u = urls[0];
        const isHevc = br.is_h265 === 1 || br.isH265 === 1 || br.is_bytevc1 === 1 || br.codec_type === 1;
        const isDashTrack =
          br.format === 'dash' ||
          br.is_dash === 1 ||
          br.is_dash === true ||
          (typeof br.video_extra === 'string' && /"is_dash"\s*:\s*(?:true|1)/i.test(br.video_extra)) ||
          /video_only|media_type=1|v=1&a=0/i.test(u) ||
          (Boolean(dashAudioUrl) && /dash/i.test(String(br.gear_name || br.gearName || '')));
        const score = Number(br.bit_rate || br.bitRate) || 0;
        const dataSize = Number((addrObj && (addrObj.data_size || addrObj.dataSize)) || br.dataSize || 0);
        const cand = {
          url: u,
          fallbackUrls: urls.slice(1),
          codec: isHevc ? 'HEVC' : 'H.264',
          score: score,
          size: dataSize,
          width: Number((addrObj && addrObj.width) || br.width) || width,
          height: Number((addrObj && addrObj.height) || br.height) || height,
          isDash: isDashTrack
        };
        if (isDashTrack) {
          if (!isHevc && (!dashH264 || cand.score > dashH264.score)) dashH264 = cand;
          if (!dashAny || cand.score > dashAny.score) dashAny = cand;
        } else {
          if (!isHevc && (!progH264 || cand.score > progH264.score)) progH264 = cand;
          if (!progAny || cand.score > progAny.score) progAny = cand;
        }
      }

      if (!progH264 && (v.play_addr_h264 || v.playAddr)) {
        const addrObj = v.play_addr_h264 || v.playAddr;
        const urls = extractDouyinUrlList(addrObj);
        if (urls.length && !/video_only/i.test(urls[0])) {
          progH264 = {
            url: urls[0],
            fallbackUrls: urls.slice(1),
            codec: 'H.264',
            score: 1,
            size: Number((addrObj && (addrObj.data_size || addrObj.dataSize)) || 0),
            width: Number((addrObj && addrObj.width) || width) || width,
            height: Number((addrObj && addrObj.height) || height) || height,
            isDash: false
          };
        }
      }

      if (!progAny && (v.play_addr || v.playApi)) {
        const addrObj = v.play_addr || v.playApi;
        const urls = extractDouyinUrlList(addrObj);
        if (urls.length && !/video_only/i.test(urls[0])) {
          progAny = {
            url: urls[0],
            fallbackUrls: urls.slice(1),
            codec: progH264 ? 'H.264' : '未知',
            score: 1,
            size: Number((addrObj && (addrObj.data_size || addrObj.dataSize)) || 0),
            width: Number((addrObj && addrObj.width) || width) || width,
            height: Number((addrObj && addrObj.height) || height) || height,
            isDash: false
          };
        }
      }

      // Last-resort progressive fallback via download_addr (watermarked path stripped)
      if (!progH264 && !progAny && (v.download_addr || v.downloadAddr)) {
        const addrObj = v.download_addr || v.downloadAddr;
        const urls = extractDouyinUrlList(addrObj);
        if (urls.length) {
          progAny = {
            url: urls[0],
            fallbackUrls: urls.slice(1),
            codec: 'H.264',
            score: 1,
            size: Number((addrObj && (addrObj.data_size || addrObj.dataSize)) || 0),
            width: Number((addrObj && addrObj.width) || width) || width,
            height: Number((addrObj && addrObj.height) || height) || height,
            isDash: false
          };
        }
      }

      const chosenProg = progH264 || progAny;
      const chosenDash = dashH264 || dashAny;
      if (chosenProg) {
        const alt = progAny && progAny.url !== chosenProg.url ? progAny : null;
        outMedia.push({
          url: chosenProg.url,
          fallbackUrls: chosenProg.fallbackUrls || [],
          altUrl: alt ? alt.url : '',
          altCodec: alt ? alt.codec : '',
          mediaType: M3U8_EXT_RE.test(chosenProg.url) ? 'm3u8' : 'video',
          codec: chosenProg.codec,
          quality: formatQualityLabel(chosenProg.width, chosenProg.height),
          width: chosenProg.width,
          height: chosenProg.height,
          size: chosenProg.size,
          duration: duration,
          awemeId: awemeId,
          title: title,
          author: author,
          cover: cover,
          platform: IS_DOUYIN ? 'douyin' : '',
          source: 'api',
          pageUrl: location.href,
          referer: location.origin + '/',
          ts: Date.now()
        });
        extracted = true;
      } else if (chosenDash && dashAudioUrl) {
        outMedia.push({
          url: chosenDash.url,
          videoFallbackUrls: chosenDash.fallbackUrls || [],
          audioUrl: dashAudioUrl,
          audioFallbackUrls: dashAudioFallbacks,
          mediaType: 'dash',
          codec: chosenDash.codec,
          quality: formatQualityLabel(chosenDash.width, chosenDash.height),
          width: chosenDash.width,
          height: chosenDash.height,
          size: chosenDash.size,
          duration: duration,
          awemeId: awemeId,
          title: title,
          author: author,
          cover: cover,
          platform: IS_DOUYIN ? 'douyin' : '',
          source: 'api',
          pageUrl: location.href,
          referer: location.origin + '/',
          ts: Date.now()
        });
        extracted = true;
      }
    }

    return extracted;
  }

  // =========================================================================
  // 2. XIAOHONGSHU EXTRACTOR (Video + Original Images + Live Photos)
  // =========================================================================
  function unwrapVue(val) {
    let cur = val;
    for (let i = 0; i < 4 && cur && typeof cur === 'object'; i++) {
      if (Object.prototype.hasOwnProperty.call(cur, '_rawValue') && cur._rawValue !== undefined) {
        cur = cur._rawValue;
      } else if (Object.prototype.hasOwnProperty.call(cur, '_value') && cur._value !== undefined) {
        cur = cur._value;
      } else if (cur.__v_isRef && Object.prototype.hasOwnProperty.call(cur, 'value')) {
        cur = cur.value;
      } else {
        break;
      }
    }
    return cur;
  }

  function findXhsVideoUrlFallback(obj, depth, seen) {
    if (!obj || typeof obj !== 'object' || depth > 8) return '';
    if (seen.has(obj)) return '';
    seen.add(obj);
    const keys = Object.keys(obj);
    for (let i = 0; i < keys.length; i++) {
      const val = unwrapVue(obj[keys[i]]);
      if (typeof val === 'string') {
        const u = upgradeHttps(val);
        if (u && /xhscdn\.(?:com|net)/i.test(u) && !STATIC_EXT_RE.test(u) && (VIDEO_EXT_RE.test(u) || M3U8_EXT_RE.test(u) || /\/stream\/|sns-video-|sns-bak-v/i.test(u))) {
          return u;
        }
      } else if (val && typeof val === 'object') {
        const found = findXhsVideoUrlFallback(val, depth + 1, seen);
        if (found) return found;
      }
    }
    return '';
  }

  function pickXhsBestStreams(rawVideoObj) {
    const out = { bestH264: null, bestAlt: null };
    const videoObj = unwrapVue(rawVideoObj);
    if (!videoObj || typeof videoObj !== 'object') return out;
    const media = unwrapVue(videoObj.media) || {};
    const stream = unwrapVue(media.stream) || unwrapVue(videoObj.stream) || {};

    const collectGroup = function (rawArr, codecLabel) {
      const arr = unwrapVue(rawArr);
      if (!Array.isArray(arr)) return null;
      let best = null;
      for (let i = 0; i < arr.length; i++) {
        const s = unwrapVue(arr[i]);
        if (!s || typeof s !== 'object') continue;
        const primary = upgradeHttps(unwrapVue(s.masterUrl || s.master_url || s.url || ''));
        const backups = pickAllUrlsFromArray(unwrapVue(s.backupUrls || s.backup_urls));
        const urls = [];
        if (primary) urls.push(primary);
        backups.forEach(function (u) {
          if (urls.indexOf(u) === -1) urls.push(u);
        });
        if (!urls.length) continue;
        const width = Number(unwrapVue(s.width)) || 0;
        const height = Number(unwrapVue(s.height)) || 0;
        const bitrate = Number(unwrapVue(s.videoBitrate || s.video_bitrate || s.avgBitrate || s.avg_bitrate)) || 0;
        const size = Number(unwrapVue(s.size)) || 0;
        const capa = unwrapVue(videoObj.capa);
        const duration = normalizeDouyinDuration(unwrapVue(s.duration)) || normalizeDuration(capa && unwrapVue(capa.duration));
        const score = (Math.min(width || 0, height || 0) * 10000000) + bitrate + (size ? 1 : 0);
        const cand = {
          url: urls[0],
          fallbackUrls: urls.slice(1),
          codec: codecLabel,
          width: width,
          height: height,
          size: size,
          duration: duration,
          score: score
        };
        if (!best || cand.score > best.score) best = cand;
      }
      return best;
    };

    const h264 = collectGroup(stream.h264, 'H.264');
    const h265 = collectGroup(stream.h265, 'HEVC');
    const h266 = collectGroup(stream.h266, 'H.266');
    const av1 = collectGroup(stream.av1, 'AV1');

    // Also include originVideoKey / origin_video_key CDN mirrors as fallbacks
    const consumer = unwrapVue(videoObj.consumer) || {};
    const originKey = unwrapVue(consumer.originVideoKey || consumer.origin_video_key || videoObj.originVideoKey || videoObj.origin_video_key || '');
    const originFallbacks = [];
    if (typeof originKey === 'string' && originKey.trim()) {
      const k = originKey.trim().replace(/^\/+/, '');
      originFallbacks.push('https://sns-video-bd.xhscdn.com/' + k);
      originFallbacks.push('https://sns-video-al.xhscdn.com/' + k);
      originFallbacks.push('https://sns-video-hw.xhscdn.com/' + k);
    }

    if (h264) {
      originFallbacks.forEach(function (u) {
        if (u !== h264.url && h264.fallbackUrls.indexOf(u) === -1) h264.fallbackUrls.push(u);
      });
      out.bestH264 = h264;
      out.bestAlt = h265 || h266 || av1 || null;
    } else if (h265 || h266 || av1) {
      const chosen = h265 || h266 || av1;
      originFallbacks.forEach(function (u) {
        if (u !== chosen.url && chosen.fallbackUrls.indexOf(u) === -1) chosen.fallbackUrls.push(u);
      });
      out.bestH264 = chosen;
    } else if (originFallbacks.length) {
      const capa = unwrapVue(videoObj.capa);
      out.bestH264 = {
        url: originFallbacks[0],
        fallbackUrls: originFallbacks.slice(1),
        codec: 'H.264',
        width: 0,
        height: 0,
        size: 0,
        duration: normalizeDuration(capa && unwrapVue(capa.duration))
      };
    } else {
      const fbUrl = findXhsVideoUrlFallback(videoObj, 0, new WeakSet());
      if (fbUrl) {
        out.bestH264 = {
          url: fbUrl,
          fallbackUrls: [],
          codec: '',
          width: 0,
          height: 0,
          size: 0,
          duration: 0
        };
      }
    }

    return out;
  }

  function pickXhsImageRawUrl(imgObj) {
    if (!imgObj || typeof imgObj !== 'object') return '';
    const infoList = imgObj.infoList || imgObj.info_list;
    if (Array.isArray(infoList)) {
      for (let i = 0; i < infoList.length; i++) {
        const info = infoList[i];
        if (!info || !info.url) continue;
        const scene = info.imageScene || info.image_scene || '';
        if (scene === 'WB_DFT' || scene === 'CRD_WM_DFT') {
          return upgradeHttps(info.url);
        }
      }
      for (let i = 0; i < infoList.length; i++) {
        if (infoList[i] && infoList[i].url) return upgradeHttps(infoList[i].url);
      }
    }
    return upgradeHttps(imgObj.urlDefault || imgObj.url_default || imgObj.url || imgObj.urlPre || imgObj.url_pre || '');
  }

  function extractXhsNote(rawNote, emitMedia, outMedia, outHints, fallbackId) {
    const note = unwrapVue(rawNote);
    if (!note || typeof note !== 'object') return;
    const noteId = String(unwrapVue(note.noteId || note.note_id || note.id) || fallbackId || '');
    const rawTitle = String(unwrapVue(note.title) || '').trim();
    const rawDesc = String(unwrapVue(note.desc) || '').replace(/\s+/g, ' ').trim().slice(0, 80);
    const title = rawTitle || rawDesc;
    const userObj = unwrapVue(note.user);
    const author = (userObj && String(unwrapVue(userObj.nickname || userObj.nickName || userObj.nick_name) || '')) || '';
    const imageList = unwrapVue(note.imageList || note.image_list) || [];
    const firstImgUrl = Array.isArray(imageList) && imageList[0] ? pickXhsImageRawUrl(unwrapVue(imageList[0])) : '';
    const coverObj = unwrapVue(note.cover);
    const cover = firstImgUrl || upgradeHttps((coverObj && unwrapVue(coverObj.urlDefault || coverObj.url_default || coverObj.urlPre || coverObj.url)) || '');

    if (noteId || title) {
      outHints.push({
        awemeId: noteId,
        title: title,
        author: author,
        cover: cover,
        ts: Date.now()
      });
    }

    if (!emitMedia) return;

    // Video note
    if (note.video && typeof note.video === 'object') {
      const streams = pickXhsBestStreams(note.video);
      if (streams.bestH264 && streams.bestH264.url) {
        const s = streams.bestH264;
        outMedia.push({
          url: s.url,
          fallbackUrls: s.fallbackUrls || [],
          altUrl: streams.bestAlt ? streams.bestAlt.url : '',
          altCodec: streams.bestAlt ? streams.bestAlt.codec : '',
          mediaType: M3U8_EXT_RE.test(s.url) ? 'm3u8' : 'video',
          codec: s.codec,
          quality: formatQualityLabel(s.width, s.height),
          width: s.width,
          height: s.height,
          size: s.size,
          duration: s.duration,
          awemeId: noteId,
          title: title,
          author: author,
          cover: cover,
          platform: 'xhs',
          source: 'api',
          pageUrl: location.href,
          referer: 'https://www.xiaohongshu.com/',
          ts: Date.now()
        });
      }
    }

    // Image carousel (Original unwatermarked PNG chain) + 实况图 (Live Photo)
    if (Array.isArray(imageList) && imageList.length > 0 && !(note.type === 'video' && note.video)) {
      imageList.forEach(function (img, idx) {
        if (!img || typeof img !== 'object') return;
        const signedRaw = pickXhsImageRawUrl(img);
        const traceId = img.traceId || img.trace_id || img.fileId || img.file_id || '';
        const origChain = buildXhsOriginalImageUrlsLocal(signedRaw, traceId);
        if (origChain.length) {
          outMedia.push({
            url: origChain[0],
            fallbackUrls: origChain.slice(1),
            mediaType: 'image',
            isOriginalImage: true,
            imageIndex: idx,
            width: Number(img.width) || 0,
            height: Number(img.height) || 0,
            awemeId: noteId,
            title: title,
            author: author,
            cover: signedRaw || origChain[0],
            platform: 'xhs',
            source: 'api',
            pageUrl: location.href,
            referer: 'https://www.xiaohongshu.com/',
            ts: Date.now()
          });
        }

        // XHS Live Photo (实况图)
        const isLive = !!(img.livePhoto || img.live_photo);
        if (isLive && img.stream) {
          const lp = pickXhsBestStreams({ stream: img.stream });
          if (lp.bestH264 && lp.bestH264.url) {
            outMedia.push({
              url: lp.bestH264.url,
              fallbackUrls: lp.bestH264.fallbackUrls || [],
              mediaType: 'video',
              isLivePhoto: true,
              livePhotoIndex: idx,
              codec: lp.bestH264.codec,
              width: lp.bestH264.width || Number(img.width) || 0,
              height: lp.bestH264.height || Number(img.height) || 0,
              duration: lp.bestH264.duration || 0,
              awemeId: noteId,
              title: title,
              author: author,
              cover: signedRaw || cover,
              platform: 'xhs',
              source: 'api',
              pageUrl: location.href,
              referer: 'https://www.xiaohongshu.com/',
              ts: Date.now()
            });
          }
        }
      });
    }
  }

  function scanXhsScriptFallback(outMedia, outHints) {
    try {
      const scripts = document.querySelectorAll('script');
      for (let i = 0; i < scripts.length; i++) {
        const text = scripts[i].textContent || '';
        const idx = text.indexOf('window.__INITIAL_STATE__=');
        if (idx === -1) continue;
        const braceStart = text.indexOf('{', idx);
        if (braceStart === -1) continue;
        let jsonStr = text.slice(braceStart).trim().replace(/;\s*$/, '').replace(/\bundefined\b/g, 'null');
        if (jsonStr.length > MAX_JSON_BYTES) continue;
        const parsed = JSON.parse(jsonStr);
        const noteMod = parsed && parsed.note;
        const detailMap = noteMod && (noteMod.noteDetailMap || noteMod.note_detail_map);
        if (!detailMap || typeof detailMap !== 'object') continue;
        const keys = Object.keys(detailMap);
        for (let k = 0; k < keys.length; k++) {
          const entry = detailMap[keys[k]];
          if (entry && entry.note) {
            extractXhsNote(entry.note, true, outMedia, outHints);
          }
        }
        return true;
      }
    } catch (_) {}
    return false;
  }

  function scanXhsInitialState() {
    if (!IS_XHS) return;
    try {
      const outMedia = [];
      const outHints = [];
      const state = unwrapVue(window.__INITIAL_STATE__);
      const noteMod = state && typeof state === 'object' ? unwrapVue(state.note) : null;
      const detailMap = noteMod && typeof noteMod === 'object' ? unwrapVue(noteMod.noteDetailMap || noteMod.note_detail_map) : null;

      if (detailMap && typeof detailMap === 'object') {
        const urlMatch = location.pathname.match(/\/(?:explore|discovery\/item|note)\/([a-zA-Z0-9]+)/);
        const currentId = urlMatch ? urlMatch[1] : '';
        let foundCurrent = false;

        if (currentId && detailMap[currentId]) {
          const curEntry = unwrapVue(detailMap[currentId]);
          if (curEntry && curEntry.note) {
            extractXhsNote(curEntry.note, true, outMedia, outHints);
            foundCurrent = true;
          }
        }

        if (!foundCurrent) {
          const keys = Object.keys(detailMap);
          for (let i = 0; i < keys.length; i++) {
            const entry = unwrapVue(detailMap[keys[i]]);
            const noteObj = entry && unwrapVue(entry.note);
            if (!noteObj || typeof noteObj !== 'object') continue;
            const imgList = unwrapVue(noteObj.imageList || noteObj.image_list);
            if (noteObj.video || (Array.isArray(imgList) && imgList.length)) {
              extractXhsNote(noteObj, true, outMedia, outHints);
            }
          }
        }
      }

      // Fallback to raw SSR <script> tag if Vue cleared window.__INITIAL_STATE__
      if (!outMedia.length) {
        scanXhsScriptFallback(outMedia, outHints);
      }

      if (outHints.length) emitMetaHints(outHints);
      if (outMedia.length) emitMediaBatch(outMedia);
    } catch (_) {}
  }

  // =========================================================================
  // 3. BILIBILI EXTRACTOR (DASH Lossless Mux + Direct DURL + Covers + Opus)
  // =========================================================================
  function getBiliPartIndex() {
    try {
      const u = new URL(location.href);
      const p = parseInt(u.searchParams.get('p') || '1', 10);
      return Number.isFinite(p) && p > 0 ? p : 1;
    } catch (_) {
      return 1;
    }
  }

  let prevBiliTargetTitle = '';
  let prevBiliTargetAuthor = '';

  const cleanBiliTitle = S.cleanBiliTitle;

  function refreshBiliMetaFromDom() {
    if (!IS_BILI) return;
    if (!biliPageMeta.title) {
      const h1 = document.querySelector('h1.video-title, .video-info-title h1, #viewbox_report h1, [class*="mediainfo_mediaTitle"]');
      const domTitle = h1 && h1.textContent ? cleanBiliTitle(h1.textContent.slice(0, 120)) : '';
      if (domTitle && domTitle !== prevBiliTargetTitle) biliPageMeta.title = domTitle;
    }
    if (!biliPageMeta.author) {
      const up = document.querySelector('.up-info-container .up-name, .up-detail-top .up-name, .up-detail-top .name, .membersinfo-upcard .staff-name, [class*="upinfo_upName"]');
      const domAuthor = up && up.textContent ? up.textContent.trim().slice(0, 60) : '';
      if (domAuthor && domAuthor !== prevBiliTargetAuthor) biliPageMeta.author = domAuthor;
    }
  }

  function emitBiliCoverIfPresent(outMedia) {
    if (!biliPageMeta.cover) return;
    const origCover = stripBiliImageResizeLocal(biliPageMeta.cover);
    if (!origCover) return;
    outMedia.push({
      url: origCover,
      mediaType: 'image',
      isOriginalImage: true,
      isCover: true,
      awemeId: (biliPageMeta.bvid || 'bili') + '_cover',
      title: biliPageMeta.title || cleanBiliTitle(document.title),
      author: biliPageMeta.author || '',
      cover: origCover,
      platform: 'bilibili',
      source: 'api',
      pageUrl: location.href,
      referer: location.href,
      ts: Date.now()
    });
  }

  function resetBiliMetaIfTargetChanged(urlBvid, urlEpId, urlPart) {
    const targetChanged =
      (urlBvid && biliPageMeta.bvid && biliPageMeta.bvid !== urlBvid) ||
      (urlEpId && biliPageMeta.epId && biliPageMeta.epId !== urlEpId) ||
      (!urlBvid && !urlEpId && (biliPageMeta.bvid || biliPageMeta.epId));
    if (targetChanged) {
      if (biliPageMeta.title) prevBiliTargetTitle = biliPageMeta.title;
      if (biliPageMeta.author) prevBiliTargetAuthor = biliPageMeta.author;
      biliPageMeta.bvid = urlBvid || '';
      biliPageMeta.aid = '';
      biliPageMeta.cid = 0;
      biliPageMeta.epId = urlEpId || '';
      biliPageMeta.title = '';
      biliPageMeta.partTitle = '';
      biliPageMeta.partIndex = urlPart || 1;
      biliPageMeta.author = '';
      biliPageMeta.cover = '';
      biliPageMeta.duration = 0;
      biliPageMeta.pages = [];
      return;
    }
    if (urlBvid && !biliPageMeta.bvid) biliPageMeta.bvid = urlBvid;
    if (urlEpId && !biliPageMeta.epId) biliPageMeta.epId = urlEpId;
    if (urlPart && biliPageMeta.partIndex !== urlPart) {
      biliPageMeta.partIndex = urlPart;
      biliPageMeta.partTitle = '';
      biliPageMeta.cid = 0;
      if (Array.isArray(biliPageMeta.pages) && biliPageMeta.pages.length > 0) {
        const matched = biliPageMeta.pages.find(function (p) { return p.page === urlPart; });
        if (matched) {
          biliPageMeta.partTitle = matched.part ? String(matched.part).trim() : '';
          biliPageMeta.cid = Number(matched.cid) || 0;
          biliPageMeta.duration = Number(matched.duration) || biliPageMeta.duration;
        }
      }
    }
  }

  function updateBiliMetaFromVideoData(rawVd, outMedia, outHints, extraCard) {
    if (!rawVd || typeof rawVd !== 'object') return;
    const vd = (rawVd.View || rawVd.view) || rawVd;
    if (!vd || typeof vd !== 'object') return;
    const id = getBiliUrlIdentity();
    resetBiliMetaIfTargetChanged(id.urlBvid, id.urlEpId, id.urlPart);
    // Reject prefetched/hovered video metadata that does not match the current video page
    if (id.urlBvid && vd.bvid && String(vd.bvid) !== id.urlBvid) return;

    if (vd.bvid) biliPageMeta.bvid = String(vd.bvid);
    if (vd.aid) biliPageMeta.aid = String(vd.aid);
    if (vd.cid) biliPageMeta.cid = Number(vd.cid) || biliPageMeta.cid;
    if (vd.title) biliPageMeta.title = String(vd.title).trim();
    if (vd.pic) biliPageMeta.cover = stripBiliImageResizeLocal(vd.pic);
    if (vd.duration) biliPageMeta.duration = Number(vd.duration) || biliPageMeta.duration;
    const ownerName = (vd.owner && vd.owner.name) ||
      (rawVd.Card && rawVd.Card.card && rawVd.Card.card.name) ||
      (extraCard && extraCard.name) || '';
    if (ownerName) biliPageMeta.author = String(ownerName).trim();
    if (Array.isArray(vd.pages)) biliPageMeta.pages = vd.pages;
    if (biliPageMeta.title) prevBiliTargetTitle = '';
    if (biliPageMeta.author) prevBiliTargetAuthor = '';

    const pIdx = id.urlPart || getBiliPartIndex();
    biliPageMeta.partIndex = pIdx;
    biliPageMeta.partTitle = '';
    if (Array.isArray(vd.pages) && vd.pages.length > 1) {
      const matched = vd.pages.find(function (p) { return p.page === pIdx; }) || vd.pages[0];
      if (matched) {
        biliPageMeta.partTitle = matched.part ? String(matched.part).trim() : '';
        biliPageMeta.cid = Number(matched.cid) || biliPageMeta.cid;
        biliPageMeta.duration = Number(matched.duration) || biliPageMeta.duration;
      }
    }

    if (outHints && biliPageMeta.bvid && biliPageMeta.title) {
      outHints.push({
        awemeId: biliPageMeta.bvid + '_p' + biliPageMeta.partIndex,
        bvid: biliPageMeta.bvid,
        title: getBiliCombinedTitle(),
        author: biliPageMeta.author,
        cover: biliPageMeta.cover,
        authoritative: true,
        ts: Date.now()
      });
    }
    if (outMedia) emitBiliCoverIfPresent(outMedia);
  }

  function getBiliCombinedTitle() {
    refreshBiliMetaFromDom();
    const docClean = cleanBiliTitle(document.title);
    let t = biliPageMeta.title || (docClean && docClean !== prevBiliTargetTitle ? docClean : '');
    if (t && biliPageMeta.partTitle && biliPageMeta.partTitle !== t) {
      t = t + '_P' + biliPageMeta.partIndex + '_' + biliPageMeta.partTitle;
    }
    return t;
  }

  function parseBiliRequestParams(reqUrl) {
    const out = { bvid: '', aid: '', cid: 0, epId: '' };
    if (!reqUrl) return out;
    try {
      const u = new URL(reqUrl, location.href);
      out.bvid = u.searchParams.get('bvid') || '';
      out.aid = u.searchParams.get('avid') || u.searchParams.get('aid') || '';
      out.cid = parseInt(u.searchParams.get('cid') || '0', 10) || 0;
      out.epId = u.searchParams.get('ep_id') || '';
    } catch (_) {}
    return out;
  }

  let lastBiliPlay = null; // newest accepted playurl response: { routeKey, data, reqUrl }

  function extractBiliPlayInfo(playData, outMedia, reqUrl) {
    if (!playData || typeof playData !== 'object') return;
    const payload = playData.data || playData.result || playData;
    if (!payload || typeof payload !== 'object') return;
    const info = payload.video_info && typeof payload.video_info === 'object' ? payload.video_info : payload;

    const pageId = getBiliUrlIdentity();
    resetBiliMetaIfTargetChanged(pageId.urlBvid, pageId.urlEpId, pageId.urlPart);
    const reqParams = parseBiliRequestParams(reqUrl);

    // Strictly reject prefetched / hover-preview / next-episode playurl responses
    if (pageId.urlBvid) {
      if (reqParams.bvid && reqParams.bvid !== pageId.urlBvid) return;
      if (reqParams.aid && biliPageMeta.bvid === pageId.urlBvid && biliPageMeta.aid && reqParams.aid !== biliPageMeta.aid) return;
      if (reqParams.cid && biliPageMeta.bvid === pageId.urlBvid && biliPageMeta.cid && reqParams.cid !== biliPageMeta.cid) return;
    } else if (pageId.urlEpId) {
      if (reqParams.epId && reqParams.epId !== pageId.urlEpId) return;
    }

    const isOnDetailPage = !!(pageId.urlBvid || pageId.urlEpId);
    const title = isOnDetailPage ? getBiliCombinedTitle() : '';
    const author = isOnDetailPage ? (biliPageMeta.author || '') : '';
    const cover = isOnDetailPage ? (biliPageMeta.cover || '') : '';
    const bvid = pageId.urlBvid || reqParams.bvid || (reqParams.aid ? 'aid_' + reqParams.aid : 'bili');
    const epId = pageId.urlEpId || reqParams.epId || '';
    const pIdx = pageId.urlPart || getBiliPartIndex();
    const idPrefix = epId ? ('ep' + epId) : (bvid + '_p' + pIdx);

    if (info.dash && typeof info.dash === 'object') {
      const dash = info.dash;
      const durSec = Number(dash.duration) || Number(info.timelength ? info.timelength / 1000 : 0) || biliPageMeta.duration || 0;

      // Pick best standard AAC audio (30280 > 30232 > 30216)
      let bestAudio = null;
      if (Array.isArray(dash.audio) && dash.audio.length) {
        dash.audio.forEach(function (a) {
          if (!a) return;
          const u = upgradeHttps(a.baseUrl || a.base_url || '');
          if (!u) return;
          const backups = pickAllUrlsFromArray(a.backupUrl || a.backup_url);
          const score = (Number(a.id) || 0) * 10000000 + (Number(a.bandwidth) || 0);
          if (!bestAudio || score > bestAudio.score) {
            bestAudio = {
              url: u,
              fallbackUrls: backups.filter(function (b) { return b !== u; }),
              bandwidth: Number(a.bandwidth) || 0,
              score: score
            };
          }
        });
      }

      if (bestAudio && Array.isArray(dash.video) && dash.video.length) {
        // Group by (qn, codecid) keeping highest bandwidth per group
        const grouped = new Map();
        dash.video.forEach(function (v) {
          if (!v) return;
          const u = upgradeHttps(v.baseUrl || v.base_url || '');
          if (!u) return;
          const qn = Number(v.id) || 0;
          const cid = Number(v.codecid) || 7;
          const bw = Number(v.bandwidth) || 0;
          const key = qn + '_' + cid;
          const prev = grouped.get(key);
          if (!prev || bw > prev.bandwidth) {
            const backups = pickAllUrlsFromArray(v.backupUrl || v.backup_url);
            grouped.set(key, {
              qn: qn,
              codecid: cid,
              codec: BILI_CODEC_MAP[cid] || 'H.264',
              quality: BILI_QN_LABELS[qn] || (v.height ? v.height + 'P' : '未知'),
              width: Number(v.width) || 0,
              height: Number(v.height) || 0,
              bandwidth: bw,
              url: u,
              fallbackUrls: backups.filter(function (b) { return b !== u; })
            });
          }
        });

        const all = Array.from(grouped.values());
        // Sort: highest H.264 first, then highest qn overall, then rest
        const h264s = all.filter(function (x) { return x.codecid === 7; }).sort(function (a, b) { return b.qn - a.qn || b.bandwidth - a.bandwidth; });
        const others = all.filter(function (x) { return x.codecid !== 7; }).sort(function (a, b) { return b.qn - a.qn || b.bandwidth - a.bandwidth; });
        const ordered = [];
        if (h264s[0]) ordered.push(h264s[0]);
        others.forEach(function (x) {
          if (!h264s[0] || x.qn > h264s[0].qn || ordered.length < 3) ordered.push(x);
        });
        h264s.slice(1).forEach(function (x) { ordered.push(x); });

        ordered.slice(0, 5).forEach(function (v) {
          const estSize = durSec > 0 ? Math.round(((v.bandwidth + bestAudio.bandwidth) * durSec) / 8) : 0;
          outMedia.push({
            url: v.url,
            videoFallbackUrls: v.fallbackUrls,
            audioUrl: bestAudio.url,
            audioFallbackUrls: bestAudio.fallbackUrls,
            mediaType: 'dash',
            codec: v.codec,
            quality: v.quality,
            width: v.width,
            height: v.height,
            duration: Math.round(durSec * 10) / 10,
            size: estSize,
            awemeId: idPrefix + '_q' + v.qn + '_' + v.codec,
            title: title,
            author: author,
            cover: cover,
            platform: 'bilibili',
            source: 'api',
            pageUrl: location.href,
            referer: location.href,
            ts: Date.now()
          });
        });
        return;
      }
    }

    // Direct durl fallback (legacy MP4 / FLV)
    if (Array.isArray(info.durl) && info.durl.length && info.durl[0].url) {
      const d = info.durl[0];
      const u = upgradeHttps(d.url);
      const backups = pickAllUrlsFromArray(d.backup_url).filter(function (b) { return b !== u; });
      outMedia.push({
        url: u,
        fallbackUrls: backups,
        mediaType: 'video',
        codec: 'H.264',
        quality: BILI_QN_LABELS[Number(info.quality)] || '',
        size: Number(d.size) || 0,
        duration: d.length ? Math.round((Number(d.length) / 1000) * 10) / 10 : biliPageMeta.duration || 0,
        awemeId: idPrefix + '_durl',
        title: title,
        author: author,
        cover: cover,
        platform: 'bilibili',
        source: 'api',
        pageUrl: location.href,
        referer: location.href,
        ts: Date.now()
      });
    }
  }

  function extractBiliOpus(data, outMedia) {
    if (!data || typeof data !== 'object') return;
    const item = (data.data && data.data.item) || data.item || (data.detail && data.detail.modules ? data.detail : null);
    if (!item || typeof item !== 'object') return;

    let title = '';
    let author = '';
    let id = String(item.id_str || item.id || 'opus');
    const pics = [];

    // Dynamic v1 format
    if (item.modules) {
      if (item.modules.module_author && item.modules.module_author.name) {
        author = String(item.modules.module_author.name).trim();
      }
      const dyn = item.modules.module_dynamic;
      if (dyn && dyn.major) {
        if (dyn.major.opus) {
          title = (dyn.major.opus.title || (dyn.major.opus.summary && dyn.major.opus.summary.text) || '').trim().slice(0, 80);
          if (Array.isArray(dyn.major.opus.pics)) {
            dyn.major.opus.pics.forEach(function (p) { if (p && p.url) pics.push(p); });
          }
        }
        if (dyn.major.draw && Array.isArray(dyn.major.draw.items)) {
          dyn.major.draw.items.forEach(function (p) { if (p && p.src) pics.push({ url: p.src, width: p.width, height: p.height }); });
        }
      }
    }

    // Opus __INITIAL_STATE__.detail.modules array format
    if (Array.isArray(item.modules)) {
      item.modules.forEach(function (mod) {
        if (!mod || typeof mod !== 'object') return;
        if (mod.module_type === 'MODULE_TYPE_TITLE' && mod.module_title && mod.module_title.text) {
          title = String(mod.module_title.text).trim().slice(0, 80);
        }
        if (mod.module_type === 'MODULE_TYPE_AUTHOR' && mod.module_author && mod.module_author.name) {
          author = String(mod.module_author.name).trim();
        }
        if (mod.module_type === 'MODULE_TYPE_CONTENT' && mod.module_content && Array.isArray(mod.module_content.paragraphs)) {
          mod.module_content.paragraphs.forEach(function (para) {
            if (para && para.para_type === 2 && para.pic && Array.isArray(para.pic.pics)) {
              para.pic.pics.forEach(function (p) { if (p && p.url) pics.push(p); });
            }
          });
        }
      });
    }

    if (!pics.length) return;
    if (!title) title = cleanBiliTitle(document.title);

    pics.forEach(function (p, idx) {
      const origUrl = stripBiliImageResizeLocal(p.url);
      if (!origUrl) return;
      outMedia.push({
        url: origUrl,
        mediaType: 'image',
        isOriginalImage: true,
        imageIndex: idx,
        width: Number(p.width) || 0,
        height: Number(p.height) || 0,
        awemeId: 'opus_' + id,
        title: title,
        author: author,
        cover: origUrl,
        platform: 'bilibili',
        source: 'api',
        pageUrl: location.href,
        referer: 'https://www.bilibili.com/',
        ts: Date.now()
      });
    });
  }

  function scanBiliInitialState() {
    if (!IS_BILI) return;
    try {
      const pageId = getBiliUrlIdentity();
      resetBiliMetaIfTargetChanged(pageId.urlBvid, pageId.urlEpId, pageId.urlPart);
      const outMedia = [];
      const outHints = [];
      const init = window.__INITIAL_STATE__;
      let initMatchesCurrent = false;

      if (init && typeof init === 'object') {
        if (init.videoData && (!pageId.urlBvid || String(init.videoData.bvid) === pageId.urlBvid)) {
          updateBiliMetaFromVideoData(init.videoData, outMedia, outHints);
          initMatchesCurrent = true;
        }
        if (init.epInfo && typeof init.epInfo === 'object') {
          const epIdStr = init.epInfo.id ? String(init.epInfo.id) : '';
          if (!pageId.urlEpId || epIdStr === pageId.urlEpId) {
            if (epIdStr) biliPageMeta.epId = epIdStr;
            if (init.epInfo.bvid) biliPageMeta.bvid = String(init.epInfo.bvid);
            if (init.epInfo.cid) biliPageMeta.cid = Number(init.epInfo.cid) || biliPageMeta.cid;
            const mainTitle = (init.mediaInfo && init.mediaInfo.title) || (init.h1Title || '');
            const epTitle = init.epInfo.share_copy || init.epInfo.long_title || init.epInfo.titleFormat || '';
            if (epTitle || mainTitle) biliPageMeta.title = (epTitle || mainTitle).trim();
            if (init.epInfo.cover) {
              biliPageMeta.cover = stripBiliImageResizeLocal(init.epInfo.cover);
              emitBiliCoverIfPresent(outMedia);
            }
            if (epIdStr && biliPageMeta.title) {
              prevBiliTargetTitle = '';
              outHints.push({
                awemeId: 'ep' + epIdStr,
                title: biliPageMeta.title,
                author: biliPageMeta.author || '',
                cover: biliPageMeta.cover || '',
                authoritative: true,
                ts: Date.now()
              });
            }
            initMatchesCurrent = true;
          }
        }
        if (init.detail && Array.isArray(init.detail.modules)) {
          extractBiliOpus({ detail: init.detail }, outMedia);
        }
      }

      // Only read SSR window.__playinfo__ when it strictly matches the initial page load & part
      const isStillInitialPart =
        (!pageId.urlBvid || pageId.urlBvid === initialBiliIdentity.urlBvid) &&
        (!pageId.urlEpId || pageId.urlEpId === initialBiliIdentity.urlEpId) &&
        pageId.urlPart === initialBiliIdentity.urlPart;

      if (lastBiliPlay && lastBiliPlay.routeKey === S.getRouteKey(location.href)) {
        // Fresher than the SSR copy, and the only source after in-page navigation
        extractBiliPlayInfo(lastBiliPlay.data, outMedia, lastBiliPlay.reqUrl);
      } else if (isStillInitialPart && initMatchesCurrent && window.__playinfo__ && typeof window.__playinfo__ === 'object') {
        extractBiliPlayInfo(window.__playinfo__, outMedia, '');
      }
      if (outHints.length) emitMetaHints(outHints);
      if (outMedia.length) emitMediaBatch(outMedia);
    } catch (_) {}
  }

  // =========================================================================
  // 4. GENERIC COMPASS / JINRITEMAI / OCEANENGINE / XINGTU EXTRACTOR
  // =========================================================================
  function scanGenericJson(root, outMedia, outHints) {
    let nodes = 0;
    const visited = new WeakSet();

    function walk(node, depth, context) {
      if (!node || typeof node !== 'object' || depth > MAX_DEPTH || nodes > MAX_NODES) return;
      if (visited.has(node)) return;
      visited.add(node);
      nodes++;

      if (Array.isArray(node)) {
        for (let i = 0; i < node.length && nodes <= MAX_NODES; i++) {
          walk(node[i], depth + 1, context);
        }
        return;
      }

      if ((node.aweme_id && (node.video || Array.isArray(node.images))) || node.aweme_info) {
        if (extractFromAweme(node, outMedia, outHints)) return;
      }

      const localTitle = pickString(node, TITLE_KEYS) || context.title;
      const localAuthor = pickAuthor(node) || context.author;
      const localCover = pickCover(node) || context.cover;
      const localId = pickId(node) || context.awemeId;
      const localDuration = normalizeDuration(node.duration || node.video_duration || node.duration_ms) || context.duration;
      const localWidth = Number(node.width || node.video_width) || context.width;
      const localHeight = Number(node.height || node.video_height) || context.height;
      const nextCtx = {
        title: localTitle,
        author: localAuthor,
        cover: localCover,
        awemeId: localId,
        duration: localDuration,
        width: localWidth,
        height: localHeight
      };

      if (node.aweme_id || node.item_id || node.video_id || node.vid || node.material_id) {
        const ownTitle = pickString(node, TITLE_KEYS);
        if (ownTitle) {
          outHints.push({
            awemeId: pickId(node),
            title: ownTitle,
            author: pickAuthor(node),
            cover: pickCover(node),
            ts: Date.now()
          });
        }
      }

      const keys = Object.keys(node);
      for (let i = 0; i < keys.length && nodes <= MAX_NODES; i++) {
        const key = keys[i];
        const lowerKey = key.toLowerCase();
        const val = node[key];

        if (typeof val === 'string') {
          if ((URL_FIELD_KEYS.has(lowerKey) || isCandidateVideoUrl(val)) && isCandidateVideoUrl(val)) {
            const cleanUrl = normalizeNoWatermark(val);
            outMedia.push({
              url: cleanUrl,
              mediaType: M3U8_EXT_RE.test(cleanUrl) ? 'm3u8' : 'video',
              codec: /h265|hevc|bytevc1/i.test(cleanUrl) ? 'HEVC' : '',
              quality: formatQualityLabel(nextCtx.width, nextCtx.height),
              width: nextCtx.width || 0,
              height: nextCtx.height || 0,
              duration: nextCtx.duration || 0,
              awemeId: nextCtx.awemeId || '',
              title: nextCtx.title || '',
              author: nextCtx.author || '',
              cover: nextCtx.cover || '',
              source: 'api',
              pageUrl: location.href,
              referer: location.origin + '/',
              ts: Date.now()
            });
          }
        } else if (val && typeof val === 'object') {
          if (URL_FIELD_KEYS.has(lowerKey)) {
            const candidate = pickFirstUrlFromField(val);
            if (isCandidateVideoUrl(candidate)) {
              const cleanUrl = normalizeNoWatermark(candidate);
              outMedia.push({
                url: cleanUrl,
                mediaType: M3U8_EXT_RE.test(cleanUrl) ? 'm3u8' : 'video',
                codec: lowerKey.includes('h264') ? 'H.264' : '',
                quality: formatQualityLabel(nextCtx.width, nextCtx.height),
                width: nextCtx.width || 0,
                height: nextCtx.height || 0,
                duration: nextCtx.duration || 0,
                awemeId: nextCtx.awemeId || '',
                title: nextCtx.title || '',
                author: nextCtx.author || '',
                cover: nextCtx.cover || '',
                source: 'api',
                pageUrl: location.href,
                referer: location.origin + '/',
                ts: Date.now()
              });
              continue;
            }
          }
          walk(val, depth + 1, nextCtx);
        }
      }
    }

    walk(root, 0, {
      title: '',
      author: '',
      cover: '',
      awemeId: '',
      duration: 0,
      width: 0,
      height: 0
    });
  }

  function processJsonPayload(reqUrl, data) {
    if (!data || typeof data !== 'object') return;
    const urlStr = String(reqUrl || '');
    const outMedia = [];
    const outHints = [];

    // Xiaohongshu targeted routing (prevent homepage feed spam)
    if (IS_XHS) {
      const items = data.data && Array.isArray(data.data.items) ? data.data.items : [];
      if (/\/api\/sns\/web\/v\d+\/(?:feed|note)/i.test(urlStr)) {
        items.forEach(function (it) {
          if (it) extractXhsNote(it.note_card || it.noteCard || it, true, outMedia, outHints, it.id || it.note_id || '');
        });
        if (!outMedia.length && data.data && (data.data.note_card || data.data.noteCard || data.data.video)) {
          extractXhsNote(data.data.note_card || data.data.noteCard || data.data, true, outMedia, outHints, data.data.id || '');
        }
      } else if (/homefeed|search\/notes|user_posted/i.test(urlStr)) {
        items.forEach(function (it) {
          if (it) extractXhsNote(it.note_card || it.noteCard || it, false, outMedia, outHints, it.id || it.note_id || '');
        });
        const notes = data.data && Array.isArray(data.data.notes) ? data.data.notes : [];
        notes.forEach(function (n) {
          extractXhsNote(n, false, outMedia, outHints, n && (n.id || n.note_id || ''));
        });
      } else {
        // Fallback: any non-list XHS JSON response carrying video stream metadata
        if (items.length) {
          items.forEach(function (it) {
            const card = it && (it.note_card || it.noteCard || it);
            if (card && card.video) extractXhsNote(card, true, outMedia, outHints, it.id || it.note_id || '');
          });
        } else if (data.data && (data.data.note_card || data.data.noteCard || data.data.video)) {
          extractXhsNote(data.data.note_card || data.data.noteCard || data.data, true, outMedia, outHints, data.data.id || '');
        }
      }
      if (outHints.length) emitMetaHints(outHints);
      if (outMedia.length) emitMediaBatch(outMedia);
      return;
    }

    // Bilibili targeted routing
    if (IS_BILI) {
      if (/\/x\/web-interface\/(?:wbi\/)?view/i.test(urlStr) && data.data) {
        updateBiliMetaFromVideoData(data.data, outMedia, outHints);
      } else if (/\/(?:x\/player\/(?:wbi\/)?playurl|pgc\/player\/web\/(?:v2\/)?playurl|pugv\/player\/web\/playurl)/i.test(urlStr)) {
        extractBiliPlayInfo(data, outMedia, urlStr);
        const routeKey = S.getRouteKey(location.href);
        if (outMedia.length && routeKey) lastBiliPlay = { routeKey: routeKey, data: data, reqUrl: urlStr };
      } else if (/\/x\/polymer\/web-dynamic\/v1\/detail/i.test(urlStr)) {
        extractBiliOpus(data, outMedia);
      } else if (/\/pgc\/view\/web\/season/i.test(urlStr) && data.result) {
        const resObj = data.result;
        const pageId = getBiliUrlIdentity();
        const seasonTitle = resObj.title ? String(resObj.title).trim() : '';
        let epTitle = '';
        let epCover = '';
        if (pageId.urlEpId && Array.isArray(resObj.episodes)) {
          const ep = resObj.episodes.find(function (e) { return e && String(e.id || e.ep_id) === pageId.urlEpId; });
          if (ep) {
            epTitle = (ep.share_copy || ep.long_title || ep.title || '').trim();
            if (ep.cover) epCover = stripBiliImageResizeLocal(ep.cover);
          }
        }
        const combined = epTitle && seasonTitle && !epTitle.includes(seasonTitle)
          ? (seasonTitle + '_' + epTitle)
          : (epTitle || seasonTitle);
        if (combined) {
          biliPageMeta.title = combined;
          prevBiliTargetTitle = '';
        }
        if (epCover || resObj.cover) {
          biliPageMeta.cover = epCover || stripBiliImageResizeLocal(resObj.cover);
          emitBiliCoverIfPresent(outMedia);
        }
        if (pageId.urlEpId && biliPageMeta.title) {
          outHints.push({
            awemeId: 'ep' + pageId.urlEpId,
            title: biliPageMeta.title,
            author: biliPageMeta.author || '',
            cover: biliPageMeta.cover || '',
            authoritative: true,
            ts: Date.now()
          });
        }
      }
      if (outHints.length) emitMetaHints(outHints);
      if (outMedia.length) emitMediaBatch(outMedia);
      return;
    }

    // Douyin + Compass suite
    if (IS_DOUYIN && !isOnDouyinUserPage() && DOUYIN_USER_ONLY_API_RE.test(urlStr)) {
      return;
    }
    if (data.aweme_detail || data.awemeDetail) {
      extractFromAweme(data.aweme_detail || data.awemeDetail, outMedia, outHints);
    }
    if (Array.isArray(data.aweme_list)) {
      data.aweme_list.forEach(function (a) {
        extractFromAweme(a, outMedia, outHints);
      });
    }
    if (Array.isArray(data.item_list)) {
      data.item_list.forEach(function (a) {
        extractFromAweme(a, outMedia, outHints);
      });
    }

    const onDouyinDetail = IS_DOUYIN && !!getDouyinDetailId();
    // Skip redundant 6000-node generic scan on Douyin when structured extractor already extracted media
    const shouldGenericScan = !IS_DOUYIN || (!onDouyinDetail && outMedia.length === 0);
    if (shouldGenericScan) {
      scanGenericJson(data, outMedia, outHints);
    }

    if (outHints.length) emitMetaHints(outHints);
    if (outMedia.length) emitMediaBatch(outMedia);
  }

  function shouldInspectTextResponse(reqUrl, contentType, text) {
    if (!text || text.length < 20 || text.length > MAX_JSON_BYTES) return false;
    const ct = (contentType || '').toLowerCase();
    const looksJson = ct.includes('json') || ((text[0] === '{' || text[0] === '[') && (!ct || ct.includes('text/plain')));
    if (!looksJson) return false;
    if (IS_XHS) {
      if (/\/api\/sns\/web\/v\d+\/(?:feed|note|homefeed|search\/notes|user_posted)/i.test(reqUrl || '')) return true;
      return !/homefeed|search\/notes|user_posted/i.test(reqUrl || '') &&
        /(master_url|masterUrl|origin_video_key|originVideoKey|sns-video-)/i.test(text);
    }
    if (IS_BILI) {
      return /(playurl|web-interface\/(?:wbi\/)?view|web-dynamic\/v1\/detail|pgc\/view\/web\/season)/i.test(reqUrl || '');
    }
    if (MEDIA_HINT_RE.test(reqUrl || '')) return true;
    return /douyinvod|play_addr|play_url|video_url|m3u8|aweme_id|mp4_url|bytevcloudapi/i.test(text);
  }

  const NOISE_API_RE = /(?:slardar|mon\.zijieapi|mcs\.snssdk|log_pb|\/monitor\/|telemetry|beacon|heartbeat|abtest|\/comment\/|\/dm\/|danmaku|\/im\/|\/notice|\/unread|data\.bilibili\.com|cm\.bilibili\.com|\/x\/report|\/x\/click-interface|\/api\/sns\/web\/v\d+\/(?:comment|like|collect|unread|notification)|\/aweme\/v\d+\/web\/(?:im|notice|emoji|seo|general\/search\/sug|commit\/item\/digg|user\/following|relation\/))/i;
  const MEDIA_CDN_HOST_RE = /(?:douyinvod\.com|bytevcloudapi\.com|zjcdn\.com|ixigua\.com|volccdn\.com|volces\.com|douyinpic\.com|byteimg\.com|xhscdn\.com|xhscdn\.net|bilivideo\.com|bilivideo\.cn|hdslb\.com)/i;
  const BINARY_MEDIA_EXT_RE = /\.(?:mp4|m4s|m4a|ts|webm|mov|flv|mkv|jpg|jpeg|png|webp|gif|avif|heic|mp3|aac|ogg|woff2?|ttf|css|js|mjs)(\?|#|$)/i;
  const DOUYIN_USER_ONLY_API_RE = /\/aweme\/v\d+\/web\/(?:aweme\/(?:post|favorite|listcollection)|history\/read|user\/profile\/self)/i;

  function isOnDouyinUserPage() {
    return /^\/user\//i.test(location.pathname || '');
  }

  function shouldPrecheckNetworkUrl(reqUrl) {
    const u = String(reqUrl || '');
    if (!u) return true;
    if (MEDIA_CDN_HOST_RE.test(u) || BINARY_MEDIA_EXT_RE.test(u)) return false;
    if (NOISE_API_RE.test(u)) return false;
    if (IS_BILI) {
      return /(playurl|web-interface\/(?:wbi\/)?view|web-dynamic\/v1\/detail|pgc\/view\/web\/season)/i.test(u);
    }
    if (IS_XHS) {
      return /\/api\/sns\/web\//i.test(u);
    }
    if (IS_DOUYIN) {
      if (!isOnDouyinUserPage() && DOUYIN_USER_ONLY_API_RE.test(u)) return false;
      return /\/aweme\/|\/tab\/feed|\/feed\/|\/detail|\/mix\/|\/search\/|\/jingxuan|\/module\/|\/webcast\/|\/recommend|\/channel/i.test(u);
    }
    return true;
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
                runWhenIdle(function () { processJsonPayload(effectiveUrl, JSON.parse(text)); });
              } catch (_) {}
            }).catch(function () {});
          } catch (_) {}
        }).catch(function () {});
      } catch (_) {}
      return promise;
    };
  }

  // Passive XMLHttpRequest hook
  if (typeof XMLHttpRequest === 'function') {
    const origOpen = XMLHttpRequest.prototype.open;
    const origSend = XMLHttpRequest.prototype.send;
    const xhrUrlMap = new WeakMap();

    XMLHttpRequest.prototype.open = function (method, url) {
      try {
        xhrUrlMap.set(this, typeof url === 'string' ? url : String(url || ''));
      } catch (_) {}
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
              const json = xhr.response;
              runWhenIdle(function () { processJsonPayload(reqUrl, json); });
              return;
            }
            if (xhr.responseType !== '' && xhr.responseType !== 'text') return;
            const text = xhr.responseText;
            if (!shouldInspectTextResponse(reqUrl, ct, text)) return;
            runWhenIdle(function () { processJsonPayload(reqUrl, JSON.parse(text)); });
          } catch (_) {}
        });
      } catch (_) {}
      return origSend.apply(this, arguments);
    };
  }

  // SSR parsers
  function parseRenderData() {
    if (!IS_DOUYIN && (IS_XHS || IS_BILI)) return;
    try {
      const el = document.getElementById('RENDER_DATA');
      if (!el || !el.textContent) return;
      const decoded = decodeURIComponent(el.textContent.trim());
      if (!decoded || decoded.length > MAX_JSON_BYTES) return;
      const data = JSON.parse(decoded);
      processJsonPayload(location.href, data);
    } catch (_) {}
  }

  function extractEnclosingJsonObject(text, anchorIndex) {
    if (!text || anchorIndex < 0) return null;
    // Walk backward to nearest '{' that starts an object containing the anchor
    let start = anchorIndex;
    let depth = 0;
    let inStr = false;
    let esc = false;
    for (let i = anchorIndex; i >= 0 && anchorIndex - i < 50000; i--) {
      const ch = text[i];
      if (ch === '{') {
        if (depth === 0) {
          start = i;
          // Verify this object spans across the anchor and parses cleanly
          const obj = tryParseBalancedObject(text, start);
          if (obj && (obj.video || obj.aweme_id || obj.awemeId || Array.isArray(obj.images))) {
            return obj;
          }
        } else {
          depth--;
        }
      } else if (ch === '}') {
        depth++;
      }
    }
    void inStr; void esc;
    return null;
  }

  function tryParseBalancedObject(text, start) {
    let depth = 0;
    let inStr = false;
    let esc = false;
    const limit = Math.min(text.length, start + 250000);
    for (let i = start; i < limit; i++) {
      const ch = text[i];
      if (inStr) {
        if (esc) {
          esc = false;
        } else if (ch === '\\') {
          esc = true;
        } else if (ch === '"') {
          inStr = false;
        }
        continue;
      }
      if (ch === '"') {
        inStr = true;
      } else if (ch === '{') {
        depth++;
      } else if (ch === '}') {
        depth--;
        if (depth === 0) {
          try {
            return JSON.parse(text.slice(start, i + 1));
          } catch (_) {
            return null;
          }
        }
      }
    }
    return null;
  }

  function scanDouyinSsrState() {
    if (!IS_DOUYIN) return;
    const detailId = getDouyinDetailId();
    const outMedia = [];
    const outHints = [];

    // 1. window._ROUTER_DATA
    try {
      const rd = window._ROUTER_DATA;
      if (rd && typeof rd === 'object') {
        const seen = new WeakSet();
        const walkRd = function (node, depth) {
          if (!node || typeof node !== 'object' || depth > 8 || seen.has(node)) return;
          seen.add(node);
          if (Array.isArray(node)) {
            for (let i = 0; i < node.length; i++) walkRd(node[i], depth + 1);
            return;
          }
          if (node.aweme_detail || node.awemeDetail) {
            extractFromAweme(node.aweme_detail || node.awemeDetail, outMedia, outHints);
            return;
          }
          if ((node.aweme_id || node.awemeId) && (node.video || Array.isArray(node.images))) {
            extractFromAweme(node, outMedia, outHints);
            return;
          }
          const keys = Object.keys(node);
          for (let i = 0; i < keys.length; i++) walkRd(node[keys[i]], depth + 1);
        };
        walkRd(rd, 0);
      }
    } catch (_) {}

    // 2. self.__pace_f React Flight SSR chunks
    try {
      const chunks = [];
      const pace = window.__pace_f;
      if (Array.isArray(pace)) {
        for (let i = 0; i < pace.length; i++) {
          const entry = pace[i];
          if (Array.isArray(entry) && typeof entry[1] === 'string') {
            chunks.push(entry[1]);
          }
        }
      }
      if (!chunks.length) {
        const scripts = document.querySelectorAll('script');
        for (let i = 0; i < scripts.length; i++) {
          const t = scripts[i].textContent || '';
          if (t.indexOf('__pace_f.push') === -1) continue;
          const re = /__pace_f\.push\(\[\s*\d+\s*,\s*("(?:\\.|[^"\\])*")\s*\]\)/g;
          let m;
          while ((m = re.exec(t)) !== null) {
            try {
              const decoded = JSON.parse(m[1]);
              if (typeof decoded === 'string') chunks.push(decoded);
            } catch (_) {}
          }
        }
      }

      const pacePattern = detailId
        ? new RegExp('"aweme(?:Id|_id)"\\s*:\\s*"' + detailId + '"')
        : /"(?:bitRateList|playAddr|bit_rate)"\s*:/;

      for (let c = 0; c < chunks.length && !outMedia.length; c++) {
        const chunk = chunks[c];
        if (!chunk || chunk.length < 30) continue;
        let searchFrom = 0;
        let tries = 0;
        while (tries < 8) {
          const match = pacePattern.exec(chunk.slice(searchFrom));
          if (!match) break;
          const pos = searchFrom + match.index;
          const obj = extractEnclosingJsonObject(chunk, pos);
          if (obj && extractFromAweme(obj, outMedia, outHints)) {
            break;
          }
          searchFrom = pos + match[0].length;
          tries++;
        }
      }
    } catch (_) {}

    if (outHints.length) emitMetaHints(outHints);
    if (outMedia.length) emitMediaBatch(outMedia);
  }

  // =========================================================================
  // 5. LAYER 1: DOM-BOUND REACT FIBER / VUE 3 / CARD LINK INSPECTOR
  // =========================================================================
  const FIBER_AWEME_KEYS = [
    'awemeInfo',
    'aweme_info',
    'aweme',
    'awemeDetail',
    'aweme_detail',
    'item',
    'itemData',
    'videoInfo',
    'feedItem',
    'cardData',
    'curAweme',
    'data',
    'info'
  ];

  function isSingleAwemeLike(obj) {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
    const rawId = obj.aweme_id || obj.awemeId;
    if (!rawId) return false;
    if (typeof rawId !== 'string' && typeof rawId !== 'number') return false;
    const idStr = String(rawId);
    if (!/^\d{10,}$/.test(idStr)) return false;
    return !!(obj.video || obj.desc || obj.title || Array.isArray(obj.images) || obj.author || obj.authorInfo);
  }

  function findSingleAwemeInProps(props) {
    if (!props || typeof props !== 'object') return null;
    if (isSingleAwemeLike(props)) return props;
    for (let i = 0; i < FIBER_AWEME_KEYS.length; i++) {
      const k = FIBER_AWEME_KEYS[i];
      let val;
      try { val = props[k]; } catch (_) { continue; }
      if (!val || typeof val !== 'object' || Array.isArray(val)) continue;
      if (isSingleAwemeLike(val)) return val;
      for (let j = 0; j < FIBER_AWEME_KEYS.length; j++) {
        const nk = FIBER_AWEME_KEYS[j];
        let nval;
        try { nval = val[nk]; } catch (_) { continue; }
        if (isSingleAwemeLike(nval)) return nval;
      }
    }
    return null;
  }

  function findAwemeViaReactFiber(videoEl) {
    if (!videoEl) return null;
    let el = videoEl;
    let depth = 0;
    while (el && el !== document.body && depth < 16) {
      let keys = [];
      try { keys = Object.keys(el); } catch (_) {}
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        if (k.startsWith('__reactProps$')) {
          try {
            const hit = findSingleAwemeInProps(el[k]);
            if (hit) return hit;
          } catch (_) {}
        } else if (k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$')) {
          let fiber;
          try { fiber = el[k]; } catch (_) { continue; }
          const visited = new Set();
          let steps = 0;
          while (fiber && steps < 45 && !visited.has(fiber)) {
            visited.add(fiber);
            try {
              const hit = findSingleAwemeInProps(fiber.memoizedProps) || findSingleAwemeInProps(fiber.pendingProps);
              if (hit) return hit;
            } catch (_) {}
            try { fiber = fiber.return; } catch (_) { break; }
            steps++;
          }
        }
      }
      el = el.parentElement;
      depth++;
    }
    return null;
  }

  const findCardLinkId = S.findCardLinkId;

  function findXhsNoteViaVue(videoEl) {
    if (!videoEl) return null;
    const keys = ['note', 'noteDetail', 'noteInfo', 'noteCard', 'note_card', 'item', 'data'];
    const isNoteObj = function (o) {
      if (!o || typeof o !== 'object' || Array.isArray(o)) return false;
      const nid = unwrapVue(o.noteId || o.note_id || o.id);
      if (!nid || (typeof nid !== 'string' && typeof nid !== 'number')) return false;
      return !!(o.video || o.imageList || o.image_list || o.title || o.desc);
    };
    let el = videoEl;
    let depth = 0;
    while (el && el !== document.body && depth < 15) {
      let comp = null;
      try { comp = el.__vueParentComponent; } catch (_) {}
      let steps = 0;
      const visited = new Set();
      while (comp && steps < 25 && !visited.has(comp)) {
        visited.add(comp);
        const sources = [comp.props, comp.setupState, comp.ctx];
        for (let s = 0; s < sources.length; s++) {
          const bag = sources[s];
          if (!bag || typeof bag !== 'object') continue;
          for (let i = 0; i < keys.length; i++) {
            let v;
            try { v = unwrapVue(bag[keys[i]]); } catch (_) { continue; }
            if (isNoteObj(v)) return v;
            if (v && typeof v === 'object') {
              try {
                const inner = unwrapVue(v.note || v.note_card || v.noteCard);
                if (isNoteObj(inner)) return inner;
              } catch (_) {}
            }
          }
        }
        try { comp = comp.parent; } catch (_) { break; }
        steps++;
      }
      el = el.parentElement;
      depth++;
    }
    return null;
  }

  function stampAndEmitResolved(videoEl, info) {
    if (!info || (!info.awemeId && !info.title)) return;
    try {
      if (info.awemeId && videoEl.dataset.vaAwemeId !== String(info.awemeId)) clearVideoStamp(videoEl);
      if (info.awemeId) videoEl.dataset.vaAwemeId = String(info.awemeId);
      if (info.title) videoEl.dataset.vaTitle = String(info.title).slice(0, 120);
      if (info.author) videoEl.dataset.vaAuthor = String(info.author).slice(0, 60);
    } catch (_) {}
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

  const inspectedVideoMap = new WeakMap();
  let lastResolvedVideoEl = null;

  function clearVideoStamp(videoEl) {
    delete videoEl.dataset.vaAwemeId;
    delete videoEl.dataset.vaTitle;
    delete videoEl.dataset.vaAuthor;
  }

  function videoSignature(videoEl) {
    return (videoEl.currentSrc || videoEl.src || '') + '|' + location.href;
  }

  function rememberInspected(videoEl, info) {
    inspectedVideoMap.set(videoEl, { info: info, sig: videoSignature(videoEl), ts: Date.now() });
  }

  function inspectVideoElement(videoEl, force) {
    if (!videoEl || videoEl.tagName !== 'VIDEO') return false;

    // Players reuse one <video> for the next item, so an old answer is only good for a moment
    const cached = inspectedVideoMap.get(videoEl);
    if (cached && cached.sig !== videoSignature(videoEl)) {
      inspectedVideoMap.delete(videoEl);
      clearVideoStamp(videoEl);
    } else if (cached && !force && Date.now() - cached.ts < INSPECT_CACHE_MS) {
      if (videoEl !== lastResolvedVideoEl) {
        lastResolvedVideoEl = videoEl;
        stampAndEmitResolved(videoEl, cached.info);
      }
      return true;
    }

    if (IS_DOUYIN) {
      let awemeObj = findAwemeViaReactFiber(videoEl);
      let resolvedId = awemeObj ? String(awemeObj.aweme_id || awemeObj.awemeId || '') : '';
      if (!awemeObj) {
        const cardId = findCardLinkId(videoEl, 'douyin') || getDouyinDetailId();
        if (cardId) {
          resolvedId = cardId;
          if (awemeCache.has(cardId)) awemeObj = awemeCache.get(cardId);
        }
      }
      if (awemeObj) {
        const outMedia = [];
        const outHints = [];
        const target = awemeObj.aweme_info || awemeObj.awemeInfo || awemeObj;
        const detailId = getDouyinDetailId();
        const shouldEmitMedia = !detailId || !resolvedId || resolvedId === detailId;
        extractFromAweme(target, outMedia, outHints, { bypassDetailGuard: !shouldEmitMedia ? false : true });
        if (outHints.length && shouldEmitMedia) emitMetaHints(outHints);
        if (outMedia.length && shouldEmitMedia) emitMediaBatch(outMedia, !!force);
        const info = {
          awemeId: resolvedId || pickId(target),
          title: pickString(target, TITLE_KEYS),
          author: pickAuthor(target) || (target.authorInfo && pickString(target.authorInfo, AUTHOR_KEYS)) || '',
          cover: pickCover(target),
          duration: normalizeDouyinDuration((target.video && target.video.duration) || target.duration)
        };
        rememberInspected(videoEl, info);
        lastResolvedVideoEl = videoEl;
        stampAndEmitResolved(videoEl, info);
        return true;
      }
      if (resolvedId) {
        const info = {
          awemeId: resolvedId,
          title: '',
          author: '',
          cover: videoEl.poster || '',
          duration: Number.isFinite(videoEl.duration) ? Math.round(videoEl.duration * 10) / 10 : 0
        };
        rememberInspected(videoEl, info);
        lastResolvedVideoEl = videoEl;
        stampAndEmitResolved(videoEl, info);
        return true;
      }
      return false;
    }

    if (IS_XHS) {
      const noteObj = findXhsNoteViaVue(videoEl);
      if (noteObj) {
        const outMedia = [];
        const outHints = [];
        extractXhsNote(noteObj, true, outMedia, outHints, '');
        if (outHints.length) emitMetaHints(outHints);
        if (outMedia.length) emitMediaBatch(outMedia, !!force);
        const nid = String(unwrapVue(noteObj.noteId || noteObj.note_id || noteObj.id) || '');
        const rawT = String(unwrapVue(noteObj.title) || '').trim();
        const rawD = String(unwrapVue(noteObj.desc) || '').replace(/\s+/g, ' ').trim().slice(0, 80);
        const userObj = unwrapVue(noteObj.user);
        const info = {
          awemeId: nid,
          title: rawT || rawD,
          author: (userObj && String(unwrapVue(userObj.nickname || userObj.nickName || userObj.nick_name) || '')) || '',
          cover: videoEl.poster || '',
          duration: Number.isFinite(videoEl.duration) ? Math.round(videoEl.duration * 10) / 10 : 0
        };
        rememberInspected(videoEl, info);
        lastResolvedVideoEl = videoEl;
        stampAndEmitResolved(videoEl, info);
        return true;
      }
      const urlMatch = location.pathname.match(/\/(?:explore|discovery\/item|note)\/([a-zA-Z0-9]+)/);
      const cardId = findCardLinkId(videoEl, 'xhs') || (urlMatch ? urlMatch[1] : '');
      if (cardId) {
        const info = {
          awemeId: cardId,
          title: '',
          author: '',
          cover: videoEl.poster || '',
          duration: Number.isFinite(videoEl.duration) ? Math.round(videoEl.duration * 10) / 10 : 0
        };
        rememberInspected(videoEl, info);
        lastResolvedVideoEl = videoEl;
        stampAndEmitResolved(videoEl, info);
        return true;
      }
      return false;
    }

    if (IS_BILI) {
      const id = getBiliUrlIdentity();
      if (id.urlBvid || id.urlEpId) {
        const awId = id.urlEpId ? ('ep' + id.urlEpId) : (id.urlBvid + '_p' + (id.urlPart || 1));
        const info = {
          awemeId: awId,
          title: getBiliCombinedTitle(),
          author: biliPageMeta.author || '',
          cover: biliPageMeta.cover || videoEl.poster || '',
          duration: biliPageMeta.duration || (Number.isFinite(videoEl.duration) ? Math.round(videoEl.duration * 10) / 10 : 0)
        };
        rememberInspected(videoEl, info);
        lastResolvedVideoEl = videoEl;
        stampAndEmitResolved(videoEl, info);
        return true;
      }
      const cardBv = findCardLinkId(videoEl, 'bili');
      if (cardBv) {
        const info = {
          awemeId: cardBv,
          title: '',
          author: '',
          cover: videoEl.poster || '',
          duration: Number.isFinite(videoEl.duration) ? Math.round(videoEl.duration * 10) / 10 : 0
        };
        rememberInspected(videoEl, info);
        lastResolvedVideoEl = videoEl;
        stampAndEmitResolved(videoEl, info);
        return true;
      }
      return false;
    }

    return false;
  }

  function resetEmitCachesIfRouteChanged() {
    const sig = (location.pathname || '') + '|' + (location.search || '');
    if (sig === lastRouteSignature) return;
    lastRouteSignature = sig;
    lastResolvedVideoEl = null;
    anyMediaEmittedSinceRoute = false;
    emittedUrls.clear();
    emittedMetaKeys.clear();
    if (IS_DOUYIN) {
      const detailId = getDouyinDetailId();
      if (detailId && awemeCache.has(detailId)) {
        const outMedia = [];
        const outHints = [];
        extractFromAweme(awemeCache.get(detailId), outMedia, outHints);
        if (outHints.length) emitMetaHints(outHints);
        if (outMedia.length) emitMediaBatch(outMedia, true);
      }
    }
  }

  // SSR data does not change after load, so each Douyin page state is parsed at most twice
  const ssrScanCounts = new Map();

  function shouldScanDouyinSsr() {
    if (!IS_DOUYIN) return true;
    const detailId = getDouyinDetailId();
    if (detailId && awemeCache.has(detailId)) return false;
    const pace = window.__pace_f;
    const key = detailId + '|' + (Array.isArray(pace) ? pace.length : 0);
    const n = ssrScanCounts.get(key) || 0;
    if (n >= 2) return false;
    if (ssrScanCounts.size > 200) ssrScanCounts.clear();
    ssrScanCounts.set(key, n + 1);
    return true;
  }

  // Manual rescan: report again what this page already showed (duplicates are filtered on emit)
  function reemitCachedDouyin() {
    if (!IS_DOUYIN) return;
    const detailId = getDouyinDetailId();
    const objs = detailId
      ? [awemeCache.get(detailId)].filter(Boolean)
      : Array.from(awemeCache.values()).filter(function (o) { return awemePage.get(o) === location.pathname; }).slice(-60);
    const outMedia = [];
    const outHints = [];
    objs.forEach(function (o) { extractFromAweme(o, outMedia, outHints); });
    if (outHints.length) emitMetaHints(outHints);
    if (outMedia.length) emitMediaBatch(outMedia);
  }

  function runAllStateScans() {
    resetEmitCachesIfRouteChanged();
    if (shouldScanDouyinSsr()) {
      parseRenderData();
      scanDouyinSsrState();
    }
    scanXhsInitialState();
    scanBiliInitialState();
  }

  window.addEventListener('message', function (event) {
    if (event.source !== window || !event.data) return;
    if (event.data[READY_FLAG] === true) {
      flushQueue();
    } else if (event.data[RESET_FLAG] === true) {
      emittedUrls.clear();
      emittedMetaKeys.clear();
    } else if (event.data[RESCAN_FLAG] === true) {
      runAllStateScans();
      reemitCachedDouyin();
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
      const videos = document.querySelectorAll('video');
      for (let i = 0; i < videos.length; i++) {
        const r = videos[i].getBoundingClientRect();
        if (r.width >= 100 && r.height >= 80) inspectVideoElement(videos[i], force);
      }
    }
  });

  ['play', 'loadeddata'].forEach(function (type) {
    document.addEventListener(type, function (e) {
      if (e.target && e.target.tagName === 'VIDEO') {
        inspectVideoElement(e.target);
      }
    }, true);
  });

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

  // Lightweight SPA navigation hook for XHS & Bilibili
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
      } catch (_) {}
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
      } catch (_) {}
      return result;
    };
  }
})();
