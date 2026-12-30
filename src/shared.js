(function (root) {
  'use strict';

  const DEFAULT_SETTINGS = {
    folderName: '视频助手',
    useDateSubfolder: true,
    filenameTemplate: 'author_title', // 'author_title' | 'title_time' | 'title_only'
    preferH264: true,
    convertWebpToPng: true,
    floatingButtonEnabled: true,
    universalSniff: false,
    minVideoSizeKB: 100,
    debugMode: false
  };

  const ACTIONS = {
    GET_TAB_MEDIA: 'GET_TAB_MEDIA',
    TAB_MEDIA_UPDATED: 'TAB_MEDIA_UPDATED',
    ACTIVE_VIDEO_UPDATED: 'ACTIVE_VIDEO_UPDATED',
    SET_ACTIVE_VIDEO: 'SET_ACTIVE_VIDEO',
    REPORT_MEDIA: 'REPORT_MEDIA',
    REPORT_META_HINT: 'REPORT_META_HINT',
    REPORT_MSE_INFO: 'REPORT_MSE_INFO',
    CLEAR_TAB_MEDIA: 'CLEAR_TAB_MEDIA',
    MEDIA_LIST_CLEARED: 'MEDIA_LIST_CLEARED',
    DOWNLOAD_ITEM: 'DOWNLOAD_ITEM',
    BATCH_DOWNLOAD: 'BATCH_DOWNLOAD',
    DOWNLOAD_ALL_IMAGES: 'DOWNLOAD_ALL_IMAGES',
    DOWNLOAD_ACTIVE_VIDEO: 'DOWNLOAD_ACTIVE_VIDEO',
    DOWNLOAD_PROGRESS: 'DOWNLOAD_PROGRESS',
    GET_SETTINGS: 'GET_SETTINGS',
    SAVE_SETTINGS: 'SAVE_SETTINGS',
    SETTINGS_UPDATED: 'SETTINGS_UPDATED',
    TRIGGER_RECORD: 'TRIGGER_RECORD',
    STOP_RECORD: 'STOP_RECORD',
    START_VIDEO_RECORD: 'START_VIDEO_RECORD',
    STOP_VIDEO_RECORD: 'STOP_VIDEO_RECORD',
    GET_RECORD_STATE: 'GET_RECORD_STATE',
    RECORD_STATE: 'RECORD_STATE',
    SCAN_DOM_NOW: 'SCAN_DOM_NOW',
    GET_ACTIVE_VIDEO_CONTEXT: 'GET_ACTIVE_VIDEO_CONTEXT',
    OFFSCREEN_DOWNLOAD: 'OFFSCREEN_DOWNLOAD',
    OFFSCREEN_PROGRESS: 'OFFSCREEN_PROGRESS',
    OFFSCREEN_BLOB_READY: 'OFFSCREEN_BLOB_READY',
    OFFSCREEN_FALLBACK_DIRECT: 'OFFSCREEN_FALLBACK_DIRECT',
    OFFSCREEN_ERROR: 'OFFSCREEN_ERROR',
    OFFSCREEN_UPDATE_REFERER: 'OFFSCREEN_UPDATE_REFERER',
    OFFSCREEN_REVOKE_BLOB: 'OFFSCREEN_REVOKE_BLOB',
    OFFSCREEN_GC_OPFS: 'OFFSCREEN_GC_OPFS',
    OFFSCREEN_CANCEL: 'OFFSCREEN_CANCEL',
    CANCEL_DOWNLOAD: 'CANCEL_DOWNLOAD'
  };

  const DOUYIN_DOMAINS = ['douyin.com', 'iesdouyin.com'];
  const COMPASS_SUITE_DOMAINS = [
    'jinritemai.com',
    'doudian.com',
    'oceanengine.com',
    'xingtu.cn'
  ];
  const XHS_DOMAINS = ['xiaohongshu.com', 'xhslink.com'];
  const BILI_DOMAINS = ['bilibili.com', 'b23.tv'];

  const PLATFORM_CDN_DOMAINS = {
    douyin: [
      'douyinvod.com',
      'douyinpic.com',
      'bytevcloudapi.com',
      'byteimg.com',
      'bytedtos.com',
      'ibytedtos.com',
      'bytecdn.cn',
      'bytegoofy.com',
      'zjcdn.com',
      'snssdk.com',
      'ixigua.com',
      'volccdn.com',
      'volces.com',
      'ecombdimg.com',
      'amemv.com',
      'pstatp.com',
      'toutiao.com',
      'toutiaovod.com'
    ],
    compass: [
      'douyinvod.com',
      'bytevcloudapi.com',
      'zjcdn.com',
      'snssdk.com',
      'ixigua.com',
      'volccdn.com',
      'volces.com',
      'ecombdimg.com',
      'bytedtos.com',
      'ibytedtos.com',
      'bytecdn.cn',
      'bytegoofy.com',
      'byteimg.com',
      'amemv.com',
      'pstatp.com',
      'toutiao.com',
      'toutiaovod.com',
      'akamaized.net',
      'szbdyd.com'
    ],
    xhs: [
      'xiaohongshu.com',
      'ci.xiaohongshu.com',
      'xhscdn.com',
      'xhscdn.net'
    ],
    bilibili: [
      'bilivideo.com',
      'bilivideo.cn',
      'hdslb.com',
      'biliapi.net',
      'biliapi.com',
      'acgvideo.com',
      'akamaized.net',
      'szbdyd.com'
    ]
  };

  const KNOWN_VIDEO_CDN_PATTERNS = [
    'douyinvod.com',
    'bytevcloudapi.com',
    'zjcdn.com',
    'snssdk.com',
    'ixigua.com',
    'volccdn.com',
    'volces.com',
    'ecombdimg.com',
    'bytedtos.com',
    'ibytedtos.com',
    'bytecdn.cn',
    'bytegoofy.com',
    'amemv.com',
    'pstatp.com',
    'toutiaovod.com',
    'xhscdn.com',
    'xhscdn.net',
    'bilivideo.com',
    'bilivideo.cn',
    'hdslb.com',
    'acgvideo.com',
    'akamaized.net',
    'szbdyd.com'
  ];

  const ALL_CDN_DOMAINS = Array.from(new Set(
    PLATFORM_CDN_DOMAINS.douyin
      .concat(PLATFORM_CDN_DOMAINS.compass)
      .concat(PLATFORM_CDN_DOMAINS.xhs)
      .concat(PLATFORM_CDN_DOMAINS.bilibili)
  ));

  // Scoped webRequest patterns (intentionally excludes bilivideo/xhscdn to avoid unnecessary SW wakeups)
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
    '*://*.toutiaovod.com/*',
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

  const STATIC_EXT_RE = /\.(jpg|jpeg|png|webp|gif|svg|heic|avif|ico|css|js|mjs|cjs|woff|woff2|ttf|otf|eot|json|xml|map|wasm)(\?|#|$)/i;
  const VIDEO_EXT_RE = /\.(mp4|webm|mov|m4v|flv|mkv)(\?|#|$)/i;
  const M3U8_EXT_RE = /\.m3u8(\?|#|$)/i;
  const M4S_EXT_RE = /\.m4s(\?|#|$)/i;
  const TS_EXT_RE = /\.ts(\?|#|$)/i;
  const WINDOWS_RESERVED_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
  const SITE_SEGMENT_RE = /\s*[-_–|]\s*(?:(?:抖音|抖店|罗盘|巨量)(?:网页版|电商|罗盘|商家|后台|百应|千川|星图|引擎|纵横)*|电商罗盘|小红书|哔哩哔哩|bilibili)\s*$/i;

  let debugModeEnabled = false;

  function setDebugMode(enabled) {
    debugModeEnabled = !!enabled;
  }

  function isDebugMode() {
    return debugModeEnabled;
  }

  function debugLog(scope) {
    if (!debugModeEnabled) return;
    try {
      const args = ['[视频助手][' + (scope || 'core') + ']'];
      for (let i = 1; i < arguments.length; i++) {
        args.push(arguments[i]);
      }
      if (typeof console !== 'undefined' && typeof console.debug === 'function') {
        console.debug.apply(console, args);
      }
    } catch (_) {
      // Never fail due to console availability
    }
  }

  function safeParseUrl(url) {
    if (!url || typeof url !== 'string') return null;
    try {
      return new URL(url);
    } catch (_) {
      return null;
    }
  }

  function parseMinSizeKB(val) {
    if (val === 0 || val === '0') return 0;
    const n = typeof val === 'number' ? val : parseInt(String(val == null ? '' : val).trim(), 10);
    return Number.isFinite(n) && n >= 0 ? n : DEFAULT_SETTINGS.minVideoSizeKB;
  }
  const parseMinVideoSizeKB = parseMinSizeKB;

  function hostMatches(hostname, domainList) {
    if (!hostname) return false;
    const h = hostname.toLowerCase();
    return domainList.some(function (d) { return h === d || h.endsWith('.' + d); });
  }

  function isDouyinHost(hostname) {
    return hostMatches(hostname, DOUYIN_DOMAINS);
  }

  function isCompassSuiteHost(hostname) {
    return hostMatches(hostname, COMPASS_SUITE_DOMAINS);
  }

  function isXhsHost(hostname) {
    return hostMatches(hostname, XHS_DOMAINS);
  }

  function isBiliHost(hostname) {
    return hostMatches(hostname, BILI_DOMAINS);
  }

  function getPlatform(hostname) {
    if (isDouyinHost(hostname)) return 'douyin';
    if (isXhsHost(hostname)) return 'xhs';
    if (isBiliHost(hostname)) return 'bili';
    return '';
  }

  function isStrictPlatformHost(hostname) {
    return isDouyinHost(hostname) || isXhsHost(hostname) || isBiliHost(hostname);
  }

  function isSupportedPageUrl(url) {
    const parsed = safeParseUrl(url);
    if (!parsed) return false;
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    const h = parsed.hostname;
    return isDouyinHost(h) || isCompassSuiteHost(h) || isXhsHost(h) || isBiliHost(h);
  }

  function getSiteLabel(url) {
    const parsed = safeParseUrl(url);
    if (!parsed) return '未知页面';
    const h = parsed.hostname.toLowerCase();
    if (h.includes('compass.jinritemai.com')) return '抖音罗盘';
    if (h.includes('buyin.jinritemai.com')) return '巨量百应';
    if (h.includes('fxg.jinritemai.com') || h.endsWith('doudian.com')) return '抖店后台';
    if (h.includes('qianchuan.jinritemai.com')) return '巨量千川';
    if (h.endsWith('jinritemai.com')) return '抖音电商';
    if (h.endsWith('oceanengine.com')) return '巨量引擎';
    if (h.endsWith('xingtu.cn')) return '巨量星图';
    if (isDouyinHost(h)) return '抖音网页版';
    if (isXhsHost(h)) return '小红书';
    if (isBiliHost(h)) return '哔哩哔哩';
    return '通用网页';
  }

  function getRouteKey(url) {
    const parsed = safeParseUrl(url);
    if (!parsed) return '';
    const platform = getPlatform(parsed.hostname);
    if (platform === 'douyin') {
      const m = parsed.pathname.match(/\/(?:video|note)\/(\d{10,})/);
      if (m) return 'dy:' + m[1];
      const mid = parsed.searchParams.get('modal_id') || '';
      if (/^\d{10,}$/.test(mid)) return 'dy:' + mid;
    } else if (platform === 'xhs') {
      const m = parsed.pathname.match(/\/(?:explore|discovery\/item|note)\/([a-zA-Z0-9]+)/);
      if (m) return 'xhs:' + m[1];
    } else if (platform === 'bili') {
      const bv = parsed.pathname.match(/\/video\/(BV[a-zA-Z0-9]+)/i);
      if (bv) {
        const p = parseInt(parsed.searchParams.get('p') || '1', 10);
        return 'bili:' + bv[1] + '_p' + (p > 0 ? p : 1);
      }
      const ep = parsed.pathname.match(/\/bangumi\/play\/ep(\d+)/i);
      if (ep) return 'bili:ep' + ep[1];
    }
    return '';
  }
  const getTabRouteKey = getRouteKey;

  function getRouteEntityId(routeKey) {
    if (!routeKey) return '';
    const idx = routeKey.indexOf(':');
    return idx >= 0 ? routeKey.slice(idx + 1) : '';
  }

  function extractCurrentEntityId(url) {
    return getRouteEntityId(getTabRouteKey(url));
  }

  function getTabPageRouteKey(url) {
    const parsed = safeParseUrl(url);
    if (!parsed) return '';
    const path = parsed.pathname.replace(/\/+$/, '') || '/';
    if (isDouyinHost(parsed.hostname)) {
      const dk = getTabRouteKey(url);
      if (dk) return 'detail:' + dk;
      const um = path.match(/^\/user\/([^/]+)/i);
      if (um) return 'dy:page:/user/' + um[1] + ':' + (parsed.searchParams.get('showTab') || 'post');
      const sm = path.match(/^\/search\/([^/]+)/i);
      if (sm) return 'dy:page:/search/' + sm[1];
      return 'dy:page:' + path;
    }
    if (isXhsHost(parsed.hostname)) {
      const dk = getTabRouteKey(url);
      if (dk) return 'detail:' + dk;
      const um = path.match(/^\/user\/profile\/([^/]+)/i);
      if (um) return 'xhs:page:/user/' + um[1];
      if (path === '/search_result') return 'xhs:page:/search:' + (parsed.searchParams.get('keyword') || '');
      return 'xhs:page:' + path;
    }
    if (isBiliHost(parsed.hostname)) {
      const dk = getTabRouteKey(url);
      if (dk) return 'detail:' + dk;
      if (/^\/opus\/\d+|^\/read\/cv\d+/i.test(path)) return 'bili:detail:' + path;
      return 'bili:page:' + parsed.hostname.toLowerCase() + path;
    }
    return '';
  }

  function isKnownVideoCdn(url) {
    const parsed = safeParseUrl(url);
    if (!parsed) return false;
    const h = parsed.hostname.toLowerCase();
    return KNOWN_VIDEO_CDN_PATTERNS.some(function (p) { return h === p || h.endsWith('.' + p); });
  }

  function isLikelyImageOrStaticUrl(url) {
    if (!url || typeof url !== 'string') return true;
    const lower = url.toLowerCase();
    if (STATIC_EXT_RE.test(lower)) return true;
    if (
      (lower.includes('mime_type=image') || lower.includes('format=jpeg') || lower.includes('format=webp')) &&
      !lower.includes('mime_type=video') &&
      !lower.includes('mime_type=audio')
    ) {
      return true;
    }
    return false;
  }

  function isM3u8Url(url) {
    if (!url || typeof url !== 'string') return false;
    return M3U8_EXT_RE.test(url) || url.toLowerCase().includes('mime_type=application_vnd_apple_mpegurl');
  }

  function isM4sUrl(url) {
    if (!url || typeof url !== 'string') return false;
    return M4S_EXT_RE.test(url);
  }

  function isVideoExtUrl(url) {
    if (!url || typeof url !== 'string') return false;
    return VIDEO_EXT_RE.test(url);
  }

  function isTsSegmentUrl(url) {
    if (!url || typeof url !== 'string') return false;
    return TS_EXT_RE.test(url);
  }

  function isAudioHintUrl(url) {
    if (!url || typeof url !== 'string') return false;
    const lower = url.toLowerCase();
    return (
      lower.includes('mime_type=audio') ||
      lower.includes('audio_mp4') ||
      lower.includes('audio_only') ||
      lower.includes('media_type=audio') ||
      lower.includes('media_type=2') ||
      lower.includes('v=0&a=1') ||
      lower.includes('/audio/') ||
      /\.(mp3|m4a|aac|ogg|wav|flac)(\?|#|$)/i.test(lower)
    );
  }

  // 'A-B测试 - 抖音' -> 'A-B测试'. Only whole trailing site-name segments are removed
  function stripSiteSuffix(raw) {
    let t = typeof raw === 'string' ? raw.trim() : '';
    while (SITE_SEGMENT_RE.test(t)) t = t.replace(SITE_SEGMENT_RE, '').trim();
    return t;
  }
  const stripSiteTitleSuffix = stripSiteSuffix;

  // Removes Bilibili's page-title tail, but keeps words like 电影/番剧/国创 that belong to the title
  function cleanBiliTitle(raw) {
    if (!raw || typeof raw !== 'string') return '';
    const t = raw.trim();
    if (t.includes('干杯~') || t.includes('(゜-゜)')) return '';
    const cleaned = stripSiteSuffix(
      t.replace(/\s*[-_]\s*(?:番剧|国创|电影|电视剧|纪录片|综艺)\s*[-_].*(?:哔哩哔哩|bilibili)\s*$/i, '')
    );
    return /^(?:哔哩哔哩|bilibili)$/i.test(cleaned) ? '' : cleaned;
  }

  function isPlayerUiLabel(text) {
    return /^(?:播放|暂停|重播|下载)?(?:视频)?$/.test(String(text || '').trim());
  }

  function normalizeTitleForMatch(s) {
    if (!s || typeof s !== 'string') return '';
    return s
      .toLowerCase()
      .replace(/#[^\s#]+/g, '')
      .replace(/[\s\p{P}\p{S}_]+/gu, '');
  }

  // Same title, or one is a shortened form of the other. Different episodes never match
  function titlesMatch(a, b) {
    const na = normalizeTitleForMatch(a);
    const nb = normalizeTitleForMatch(b);
    if (na.length < 6 || nb.length < 6) return false;
    if (na === nb) return true;
    const short = na.length < nb.length ? na : nb;
    const long = short === na ? nb : na;
    const at = long.indexOf(short);
    if (at < 0) return false;
    const before = long.slice(0, at);
    const after = long.slice(at + short.length);
    if (/\d$/.test(short) && /^\d/.test(after)) return false;
    if (/^\d/.test(short) && /\d$/.test(before)) return false;
    const episodeRe = /第?[0-9一二三四五六七八九十百]+[集话期章回部季]|(?:ep|p)\d+|^\d+$/;
    return !episodeRe.test(before) && !episodeRe.test(after);
  }

  const BILI_XOR_CODE = BigInt('23442827791579');
  const BILI_MAX_AID = BigInt(1) << BigInt(51);
  const BILI_BASE = BigInt(58);
  const BILI_ALPHABET = 'FcwAPNKTMug3GV5Lj7EJnHpWsx4tb8haYeviqBz6rkCy12mUSDQX9RdoZf';

  function aidToBvid(rawAid) {
    if (rawAid === null || rawAid === undefined) return '';
    const cleaned = String(rawAid).trim().replace(/^av/i, '');
    if (!/^\d+$/.test(cleaned)) return '';
    let n;
    try {
      n = BigInt(cleaned);
    } catch (_) {
      return '';
    }
    if (n <= BigInt(0) || n >= BILI_MAX_AID) return '';
    const bytes = ['B', 'V', '1', '0', '0', '0', '0', '0', '0', '0', '0', '0'];
    let idx = bytes.length - 1;
    let tmp = (n | BILI_MAX_AID) ^ BILI_XOR_CODE;
    const zero = BigInt(0);
    while (tmp > zero && idx >= 3) {
      bytes[idx] = BILI_ALPHABET[Number(tmp % BILI_BASE)];
      tmp = tmp / BILI_BASE;
      idx -= 1;
    }
    const t1 = bytes[3]; bytes[3] = bytes[9]; bytes[9] = t1;
    const t2 = bytes[4]; bytes[4] = bytes[7]; bytes[7] = t2;
    return bytes.join('');
  }

  function normalizeBiliCardId(raw) {
    if (!raw) return '';
    if (/^av\d+$/i.test(raw)) return aidToBvid(raw.slice(2)) || raw;
    return raw;
  }

  const CARD_LINK_RULES = {
    douyin: { selector: 'a[href*="/video/"], a[href*="/note/"]', re: /\/(?:video|note)\/(\d{10,})/ },
    xhs: { selector: 'a[href*="/explore/"], a[href*="/discovery/item/"], a[href*="/note/"]', re: /\/(?:explore|discovery\/item|note)\/([a-zA-Z0-9]+)/ },
    bili: { selector: 'a[href*="/video/BV"], a[href*="/video/av"]', re: /\/video\/(BV[a-zA-Z0-9]+|av\d+)/i }
  };

  function findCardLinkId(videoEl, platform) {
    const rule = CARD_LINK_RULES[platform];
    if (!rule || !videoEl || typeof videoEl.parentElement === 'undefined') return '';
    // Bilibili home cards wrap <video> directly inside <a href="//www.bilibili.com/video/BV...">
    if (videoEl.closest) {
      try {
        const directAnchor = videoEl.closest(rule.selector);
        if (directAnchor && directAnchor.getAttribute) {
          const dm = (directAnchor.getAttribute('href') || '').match(rule.re);
          if (dm) return platform === 'bili' ? normalizeBiliCardId(dm[1]) : dm[1];
        }
      } catch (err) {
        debugLog('shared', 'findCardLinkId closest error', err);
      }
    }
    let el = videoEl;
    const docBody = typeof document !== 'undefined' ? document.body : null;
    for (let depth = 0; el && el !== docBody && depth < 10; depth++) {
      try {
        if (el.matches && el.matches(rule.selector) && el.getAttribute) {
          const mm = (el.getAttribute('href') || '').match(rule.re);
          if (mm) return platform === 'bili' ? normalizeBiliCardId(mm[1]) : mm[1];
        }
        if (el.querySelectorAll && el.querySelectorAll('video').length >= 2) break;
        if (platform === 'douyin' && el.getAttribute) {
          const attrId = el.getAttribute('data-aweme-id') || el.getAttribute('data-e2e-vid');
          if (attrId && /^\d{10,}$/.test(attrId)) return attrId;
        }
        const ids = new Set();
        const links = el.querySelectorAll ? el.querySelectorAll(rule.selector) : [];
        for (let i = 0; i < links.length; i++) {
          const m = (links[i].getAttribute('href') || '').match(rule.re);
          if (m) ids.add(platform === 'bili' ? normalizeBiliCardId(m[1]) : m[1]);
        }
        if (ids.size >= 3) break;
        if (ids.size === 1) return Array.from(ids)[0];
      } catch (err) {
        debugLog('shared', 'findCardLinkId error', err);
      }
      el = el.parentElement;
    }
    return '';
  }

  function extractCardEntityIdFromDom(video, hostname) {
    return findCardLinkId(video, getPlatform(hostname));
  }

  function isVideoItem(it) {
    return !!it && (it.mediaType === 'dash' || it.mediaType === 'video' || it.mediaType === 'm3u8');
  }

  function itemHasId(item, id) {
    if (!item || !item.awemeId || !id) return false;
    const itemId = String(item.awemeId);
    return itemId === String(id) || itemId.startsWith(String(id) + '_');
  }

  function qualityRank(item) {
    const w = Number(item.width) || 0;
    const h = Number(item.height) || 0;
    if (w && h) return Math.min(w, h);
    const q = String(item.quality || '');
    if (/8K/i.test(q)) return 4320;
    if (/4K/i.test(q)) return 2160;
    const m = q.match(/(\d{3,4})P/i);
    return m ? parseInt(m[1], 10) : 0;
  }

  function pickPreferredVideo(candidates, settings) {
    if (!candidates || !candidates.length) return null;
    const api = candidates.filter(function (it) { return it.source === 'api'; });
    const pool = api.length ? api : candidates;
    if (!settings || settings.preferH264 !== false) {
      return pool.find(function (it) { return it.codec === 'H.264'; }) || pool[0];
    }
    // H.264 preference off: best resolution first, then newer codec
    return pool.reduce(function (best, it) {
      const diff = qualityRank(it) - qualityRank(best);
      if (diff !== 0) return diff > 0 ? it : best;
      return best.codec === 'H.264' && it.codec && it.codec !== 'H.264' ? it : best;
    });
  }

  // Canonical matcher: returns { item, direct, stop }
  function findVideoForHint(items, rawHint, settings) {
    const hint = rawHint || {};
    const videos = (items || []).filter(isVideoItem);
    const page = safeParseUrl(hint.pageUrl || '');
    const platform = page ? getPlatform(page.hostname) : '';
    const hit = function (item) { return { item: item, direct: false, stop: false }; };

    const ids = [hint.awemeId, hint.currentNoteId].filter(Boolean);
    for (let i = 0; i < ids.length; i++) {
      const matched = videos.filter(function (it) { return itemHasId(it, ids[i]); });
      if (matched.length) return hit(pickPreferredVideo(matched, settings));
    }
    if (hint.currentNoteId && (platform === 'bili' || platform === 'douyin')) {
      return { item: null, direct: false, stop: true };
    }

    if (hint.currentSrc && /^https?:\/\//i.test(hint.currentSrc)) {
      const key = normalizeMediaDedupKey(hint.currentSrc);
      const exact = videos.find(function (it) { return normalizeMediaDedupKey(it.url) === key; });
      return exact ? hit(exact) : { item: null, direct: true, stop: false };
    }

    // Known id not yet captured: items carrying another id belong to other videos
    const idKnown = !!platform && ids.length > 0;
    const pool = idKnown ? videos.filter(function (it) { return !it.awemeId; }) : videos;

    if (hint.nearbyTitle) {
      const matched = pool.filter(function (it) { return titlesMatch(it.title || it.hintTitle || '', hint.nearbyTitle); });
      if (matched.length) return hit(pickPreferredVideo(matched, settings));
    }
    if (hint.poster) {
      const poster = hint.poster.split('?')[0];
      const byPoster = pool.find(function (it) { return it.cover && it.cover.split('?')[0] === poster; });
      if (byPoster) return hit(byPoster);
    }
    if (hint.duration && hint.duration > 3) {
      const byDuration = pool.filter(function (it) { return it.duration > 0 && Math.abs(it.duration - hint.duration) <= 1.5; });
      if (byDuration.length === 1) return hit(byDuration[0]);
    }
    return { item: null, direct: false, stop: idKnown };
  }

  function matchVideoItemByHint(items, videoHint, settings, options) {
    const allowFallback = !options || options.allowFallback !== false;
    const allowDirectReturn = !!(options && options.allowDirectReturn);
    const makeDirectId = (options && options.makeDirectId) || function () { return 'direct_' + Date.now(); };
    const hint = videoHint || {};
    const res = findVideoForHint(items, hint, settings);
    if (res.item) return res.item;
    if (res.direct) {
      if (!allowDirectReturn) return null;
      const pageParsed = safeParseUrl(hint.pageUrl || '');
      return {
        id: makeDirectId(),
        url: hint.currentSrc,
        mediaType: isM3u8Url(hint.currentSrc) ? 'm3u8' : 'video',
        title: hint.nearbyTitle || '',
        cover: hint.poster || '',
        width: hint.width || 0,
        height: hint.height || 0,
        duration: hint.duration || 0,
        pageUrl: hint.pageUrl || '',
        referer: pageParsed ? pageParsed.origin + '/' : '',
        siteLabel: getSiteLabel(hint.pageUrl || ''),
        source: 'dom'
      };
    }
    if (res.stop || !allowFallback) return null;
    // Never blindly grab another card's video on multi-card feeds of strict platforms
    const pageParsed = safeParseUrl(hint.pageUrl || '');
    const pagePlatform = pageParsed ? getPlatform(pageParsed.hostname) : '';
    if ((pagePlatform === 'bili' || pagePlatform === 'douyin' || pagePlatform === 'xhs') && !hint.currentNoteId) {
      return null;
    }
    const videos = (items || []).filter(isVideoItem);
    const dashItems = videos.filter(function (it) { return it.mediaType === 'dash'; });
    if (dashItems.length) return pickPreferredVideo(dashItems, settings);
    const apiItems = videos.filter(function (it) { return it.source === 'api'; });
    if (apiItems.length) return pickPreferredVideo(apiItems, settings);
    if (!videos.length) return null;
    if (!videos[0].title && hint.nearbyTitle) videos[0].title = hint.nearbyTitle;
    return videos[0];
  }

  // Images of the post being viewed; returns [] on Douyin/XHS when multiple posts exist and none matches postIds
  function selectPostImages(items, postIds) {
    const images = (items || []).filter(function (it) { return it && it.mediaType === 'image'; });
    const post = images.filter(function (it) { return !it.isCover; });
    let chosen = post.length ? post : images;
    const scoped = chosen.some(function (it) { return it.platform === 'douyin' || it.platform === 'xhs'; });
    if (scoped) {
      const current = (postIds || []).filter(Boolean).find(function (id) {
        return chosen.some(function (it) { return itemHasId(it, id); });
      });
      if (current) {
        chosen = chosen.filter(function (it) { return itemHasId(it, current); });
      } else if (new Set(chosen.map(function (it) { return String(it.awemeId || ''); })).size > 1) {
        return [];
      }
    }
    return chosen.slice().sort(function (a, b) {
      return (a.imageIndex != null ? a.imageIndex : 999) - (b.imageIndex != null ? b.imageIndex : 999);
    });
  }

  function formatItemDisplayTitle(item) {
    if (!item) return '素材';
    const baseTitle = item.title || item.hintTitle || (item.siteLabel || '素材') + (item.awemeId ? ' #' + String(item.awemeId).slice(-6) : '');
    if (item.mediaType === 'image' && !item.isCover && typeof item.imageIndex === 'number') {
      return baseTitle + ' [图' + (item.imageIndex + 1) + ']';
    }
    return baseTitle;
  }

  function formatItemBadgeLabel(item) {
    if (!item) return { text: '网络嗅探', cls: '' };
    if (item.mediaType === 'dash') {
      const text = item.platform === 'bilibili' ? 'B站合成MP4' : (item.platform === 'douyin' ? '抖音合成MP4' : '音画合成MP4');
      return { text: text, cls: 'dash' };
    }
    if (item.isLivePhoto) return { text: '实况图', cls: 'live' };
    if (item.mediaType === 'image') return { text: item.isCover ? '原图封面' : '原图', cls: 'orig' };
    if (item.platform === 'xhs' && item.source === 'api') return { text: '小红书无水印', cls: 'xhs' };
    if (item.source === 'api') return { text: 'API无水印', cls: 'api' };
    if (item.mediaType === 'm3u8') return { text: 'HLS流', cls: 'm3u8' };
    if (item.source === 'dom') return { text: '页面直链', cls: '' };
    return { text: '网络嗅探', cls: '' };
  }

  // Original-image URL helpers (Xiaohongshu & Bilibili)
  function stripBiliImageResize(url) {
    if (!url || typeof url !== 'string') return '';
    let u = url.trim();
    if (u.startsWith('//')) u = 'https:' + u;
    u = u.replace(/^http:\/\//i, 'https://');
    if (/hdslb\.com/i.test(u)) {
      u = u.replace(/@[^/?#]*(\?|$)/, '$1');
    }
    return u;
  }

  function extractXhsImageKey(rawUrl, traceId) {
    if (typeof rawUrl === 'string' && rawUrl) {
      let clean = rawUrl.trim();
      if (clean.startsWith('//')) clean = 'https:' + clean;
      const specMatch = clean.match(/\/((?:spectrum|notes_pre_post)\/[a-zA-Z0-9_-]+)/i);
      if (specMatch && specMatch[1]) {
        return specMatch[1].replace(/!.*$/, '');
      }
      const gMatch = clean.match(/\/(1040g[a-zA-Z0-9_-]+)/i);
      if (gMatch && gMatch[1]) {
        return gMatch[1].replace(/!.*$/, '');
      }
    }
    if (typeof traceId === 'string' && traceId.trim()) {
      return traceId.trim().replace(/^\/+/, '').replace(/!.*$/, '');
    }
    return '';
  }

  function buildXhsOriginalImageUrls(rawUrl, traceId) {
    const urls = [];
    const pushUnique = function (u) {
      if (!u || typeof u !== 'string') return;
      let normalized = u.trim();
      if (normalized.startsWith('//')) normalized = 'https:' + normalized;
      normalized = normalized.replace(/^http:\/\//i, 'https://');
      if (/^https:\/\//i.test(normalized) && urls.indexOf(normalized) === -1) {
        urls.push(normalized);
      }
    };

    const key = extractXhsImageKey(rawUrl, traceId);
    if (key) {
      pushUnique('https://ci.xiaohongshu.com/' + key + '?imageView2/2/w/format/png');
      pushUnique('https://sns-img-hw.xhscdn.com/' + key + '?imageView2/2/w/format/png');
      pushUnique('https://sns-img-bd.xhscdn.com/' + key + '?imageView2/2/w/format/png');
    }
    pushUnique(rawUrl);
    return urls;
  }

  function normalizeMediaDedupKey(url) {
    const parsed = safeParseUrl(url);
    if (!parsed) return String(url || '');
    const path = parsed.pathname.replace(/\/+$/, '');
    const keepKeys = ['v', 'vid', 'video_id', 'a', 'br', 'bt', 'mime_type', 'uri', 'tos'];
    const parts = [];
    for (let i = 0; i < keepKeys.length; i++) {
      const k = keepKeys[i];
      const val = parsed.searchParams.get(k);
      if (val !== null && val !== '') {
        parts.push(k + '=' + val);
      }
    }
    return parsed.hostname.toLowerCase() + path + (parts.length ? '?' + parts.join('&') : '');
  }

  function parseContentRangeTotal(headerValue) {
    if (!headerValue || typeof headerValue !== 'string') return 0;
    const match = headerValue.match(/\/(\d+)\s*$/);
    if (!match) return 0;
    const total = parseInt(match[1], 10);
    return Number.isFinite(total) && total > 0 ? total : 0;
  }

  function detectUrlExpiry(url) {
    const parsed = safeParseUrl(url);
    if (!parsed) return null;
    const candidates = ['x-expires', 'expire', 'expires', 'deadline', 'exp'];
    for (let i = 0; i < candidates.length; i++) {
      const raw = parsed.searchParams.get(candidates[i]);
      if (!raw) continue;
      let num = NaN;
      if (/^\d{9,13}$/.test(raw)) {
        num = parseInt(raw, 10);
      } else if (/^[0-9a-f]{8}$/i.test(raw)) {
        num = parseInt(raw, 16);
      }
      if (!Number.isFinite(num) || num <= 0) continue;
      if (num < 1e12) num *= 1000;
      if (num > 1577836800000 && num < 4102444800000) {
        return num;
      }
    }
    return null;
  }

  function sanitizeFilename(name, fallback, maxLen) {
    const fb = fallback || 'video';
    const limit = Number.isFinite(maxLen) && maxLen > 0 ? maxLen : 80;
    if (!name || typeof name !== 'string') return fb;
    let cleaned = name
      .replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g, '')
      .replace(/[\r\n\t]+/g, ' ')
      .replace(/[\x00-\x1f\x7f]/g, '')
      .replace(/[\\/:*?"<>|]/g, '_')
      .replace(/\.{2,}/g, '_')
      .replace(/\s+/g, ' ')
      .replace(/^[.\s_]+/, '')
      .replace(/[.\s_]+$/, '');
    if (cleaned.length > limit) {
      cleaned = cleaned.slice(0, limit).replace(/[.\s_]+$/, '');
    }
    if (!cleaned || WINDOWS_RESERVED_RE.test(cleaned)) {
      cleaned = fb;
    }
    return cleaned;
  }

  function pad2(n) {
    return n < 10 ? '0' + n : String(n);
  }

  function formatDateStamp(ts) {
    const d = ts ? new Date(ts) : new Date();
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate());
  }

  function formatTimeStamp(ts) {
    const d = ts ? new Date(ts) : new Date();
    return pad2(d.getHours()) + pad2(d.getMinutes()) + pad2(d.getSeconds());
  }

  function inferExtension(item, overrideExt) {
    if (overrideExt) {
      return overrideExt.startsWith('.') ? overrideExt.toLowerCase() : '.' + overrideExt.toLowerCase();
    }
    if (!item) return '.mp4';
    if (item.mediaType === 'dash') return '.mp4';
    if (item.mediaType === 'm3u8') return '.ts';
    if (item.mediaType === 'audio') return '.m4a';
    const url = (item.url || '').toLowerCase();
    if (item.mediaType === 'image') {
      if (url.includes('format/png') || /\.png(\?|#|$)/.test(url)) return '.png';
      if (/\.jpe?g(\?|#|$)/.test(url)) return '.jpg';
      if (/\.webp(\?|#|$)/.test(url)) return '.webp';
      if (/\.gif(\?|#|$)/.test(url)) return '.gif';
      return '.jpg';
    }
    if (/\.webm(\?|#|$)/.test(url)) return '.webm';
    if (/\.mov(\?|#|$)/.test(url)) return '.mov';
    if (/\.flv(\?|#|$)/.test(url)) return '.flv';
    if (/\.ts(\?|#|$)/.test(url)) return '.ts';
    return '.mp4';
  }

  function buildDownloadPath(item, settings, overrideExt) {
    const cfg = Object.assign({}, DEFAULT_SETTINGS, settings || {});
    const folder = sanitizeFilename(cfg.folderName, '视频助手');
    const dateDir = cfg.useDateSubfolder ? formatDateStamp(Date.now()) : '';

    let rawTitle = (item && item.title) ? String(item.title).trim() : '';
    const isBili = item && item.platform === 'bilibili';
    if (isBili && rawTitle) {
      rawTitle = cleanBiliTitle(rawTitle);
    }
    const rawAuthor = (item && item.author) ? String(item.author).trim() : '';
    const rawId = item && item.awemeId ? String(item.awemeId) : '';
    const idTail = rawId
      ? (/^(?:BV|ep)/i.test(rawId) ? rawId.split('_')[0] : rawId.slice(-6))
      : formatTimeStamp(Date.now());
    const fallbackTitle = (item && item.siteLabel ? item.siteLabel : (isBili ? '哔哩哔哩' : '视频')) + '_' + idTail;

    let mainPart = '';
    if (cfg.filenameTemplate === 'author_title') {
      if (rawAuthor && rawTitle) {
        mainPart = rawAuthor + '_' + rawTitle;
      } else if (rawTitle) {
        mainPart = rawTitle;
      } else if (rawAuthor) {
        mainPart = rawAuthor + '_' + idTail;
      } else {
        mainPart = fallbackTitle;
      }
    } else if (cfg.filenameTemplate === 'title_time') {
      mainPart = (rawTitle || fallbackTitle) + '_' + formatTimeStamp(Date.now());
    } else {
      mainPart = rawTitle || fallbackTitle;
    }

    let suffixText = '';
    if (item && item.mediaType === 'dash' && item.quality) {
      const qTag = sanitizeFilename(String(item.quality).replace(/\s+/g, ''), '');
      if (qTag && !mainPart.includes(qTag)) {
        suffixText += '_' + qTag;
      }
    }

    if (item && item.isLivePhoto && typeof item.livePhotoIndex === 'number') {
      const lpTag = '实况' + (item.livePhotoIndex + 1);
      if (!mainPart.includes(lpTag)) suffixText += '_' + lpTag;
    }

    if (item && item.mediaType === 'image') {
      if (item.isCover) {
        if (!mainPart.includes('封面')) suffixText += '_封面';
      } else if (typeof item.imageIndex === 'number') {
        const imgTag = '原图' + (item.imageIndex + 1);
        if (!mainPart.includes(imgTag)) suffixText += '_' + imgTag;
      }
    }

    const mainMax = suffixText ? Math.max(40, 80 - suffixText.length) : 80;
    const safeMain = sanitizeFilename(mainPart, fallbackTitle, mainMax);
    const safeBase = sanitizeFilename(safeMain + suffixText, fallbackTitle, 96);
    const ext = inferExtension(item, overrideExt);
    const parts = [folder];
    if (dateDir) parts.push(dateDir);
    parts.push(safeBase + ext);
    return parts.join('/');
  }

  function formatBytes(bytes) {
    const num = Number(bytes);
    if (!Number.isFinite(num) || num <= 0) return '';
    if (num < 1024) return num + ' B';
    if (num < 1024 * 1024) return (num / 1024).toFixed(1) + ' KB';
    if (num < 1024 * 1024 * 1024) return (num / (1024 * 1024)).toFixed(1) + ' MB';
    return (num / (1024 * 1024 * 1024)).toFixed(2) + ' GB';
  }

  function formatSpeed(bytesPerSec) {
    const num = Number(bytesPerSec);
    if (!Number.isFinite(num) || num <= 0) return '';
    if (num < 1024) return Math.round(num) + ' B/s';
    if (num < 1024 * 1024) return (num / 1024).toFixed(num >= 100 * 1024 ? 0 : 1) + ' KB/s';
    return (num / (1024 * 1024)).toFixed(num >= 100 * 1024 * 1024 ? 0 : 1) + ' MB/s';
  }

  function rankBiliCdnUrl(url) {
    const parsed = safeParseUrl(url);
    if (!parsed) return 2;
    const h = parsed.hostname.toLowerCase();
    // Demote slow PCDN/MCDN/home-broadband/raw-IP nodes
    if (
      /mcdn\.bilivideo\.cn/i.test(h) ||
      /szbdyd\.com/i.test(h) ||
      /^xy\d+x\d+/i.test(h) ||
      /pcdn/i.test(h) ||
      /^\d{1,3}(?:\.\d{1,3}){3}$/.test(h) ||
      h.includes(':')
    ) {
      return 2;
    }
    // Prioritize official commercial mirror/OSS CDN nodes
    if (
      /^upos-.*mirror.*\.bilivideo\.com$/i.test(h) ||
      /^upos-.*estgoss.*\.bilivideo\.com$/i.test(h) ||
      /^upos-.*\.bilivideo\.com$/i.test(h)
    ) {
      return 0;
    }
    if (/(?:bilivideo\.(?:com|cn)|akamaized\.net|acgvideo\.com)$/i.test(h)) {
      return 1;
    }
    return 1;
  }

  function sortBiliCdnUrls(urls) {
    if (!Array.isArray(urls) || urls.length <= 1) return Array.isArray(urls) ? urls.slice() : [];
    return urls
      .map(function (u, idx) { return { u: u, r: rankBiliCdnUrl(u), idx: idx }; })
      .sort(function (a, b) { return (a.r - b.r) || (a.idx - b.idx); })
      .map(function (entry) { return entry.u; });
  }

  function formatDuration(seconds) {
    const s = Number(seconds);
    if (!Number.isFinite(s) || s <= 0) return '';
    const total = Math.round(s);
    const hrs = Math.floor(total / 3600);
    const mins = Math.floor((total % 3600) / 60);
    const secs = total % 60;
    if (hrs > 0) return hrs + ':' + pad2(mins) + ':' + pad2(secs);
    return pad2(mins) + ':' + pad2(secs);
  }

  function formatTimeAgo(ts) {
    const t = Number(ts);
    if (!Number.isFinite(t) || t <= 0) return '';
    const diffSec = Math.max(0, Math.floor((Date.now() - t) / 1000));
    if (diffSec < 10) return '刚刚';
    if (diffSec < 60) return diffSec + '秒前';
    const diffMin = Math.floor(diffSec / 60);
    if (diffMin < 60) return diffMin + '分钟前';
    const diffHr = Math.floor(diffMin / 60);
    if (diffHr < 24) return diffHr + '小时前';
    return Math.floor(diffHr / 24) + '天前';
  }

  function shouldShowFloatingUi(url, settingsOrFlag) {
    if (settingsOrFlag === false || settingsOrFlag === 'off') return false;
    if (settingsOrFlag && typeof settingsOrFlag === 'object') {
      if (settingsOrFlag.floatingButtonEnabled === false || settingsOrFlag.floatingButtonMode === 'off') {
        return false;
      }
    }
    const parsed = safeParseUrl(url);
    if (!parsed) return false;
    const h = parsed.hostname;
    return isDouyinHost(h) || isCompassSuiteHost(h) || isXhsHost(h) || isBiliHost(h);
  }

  root.VideoAssistantShared = {
    DEFAULT_SETTINGS,
    ACTIONS,
    DOUYIN_DOMAINS,
    COMPASS_SUITE_DOMAINS,
    XHS_DOMAINS,
    BILI_DOMAINS,
    PLATFORM_CDN_DOMAINS,
    KNOWN_VIDEO_CDN_PATTERNS,
    ALL_CDN_DOMAINS,
    MEDIA_SNIFF_URL_PATTERNS,
    ALL_HTTP_URL_PATTERNS,
    setDebugMode,
    isDebugMode,
    debugLog,
    safeParseUrl,
    parseMinSizeKB,
    parseMinVideoSizeKB,
    getPlatform,
    isDouyinHost,
    isCompassSuiteHost,
    isXhsHost,
    isBiliHost,
    isStrictPlatformHost,
    isSupportedPageUrl,
    getSiteLabel,
    getRouteKey,
    getTabRouteKey,
    getRouteEntityId,
    extractCurrentEntityId,
    getTabPageRouteKey,
    isKnownVideoCdn,
    isLikelyImageOrStaticUrl,
    isM3u8Url,
    isM4sUrl,
    isVideoExtUrl,
    isTsSegmentUrl,
    isAudioHintUrl,
    cleanBiliTitle,
    stripSiteSuffix,
    stripSiteTitleSuffix,
    isPlayerUiLabel,
    normalizeTitleForMatch,
    titlesMatch,
    aidToBvid,
    findCardLinkId,
    extractCardEntityIdFromDom,
    itemHasId,
    qualityRank,
    pickPreferredVideo,
    findVideoForHint,
    matchVideoItemByHint,
    selectPostImages,
    formatItemDisplayTitle,
    formatItemBadgeLabel,
    stripBiliImageResize,
    extractXhsImageKey,
    buildXhsOriginalImageUrls,
    normalizeMediaDedupKey,
    parseContentRangeTotal,
    detectUrlExpiry,
    sanitizeFilename,
    formatDateStamp,
    formatTimeStamp,
    inferExtension,
    buildDownloadPath,
    formatBytes,
    formatSpeed,
    rankBiliCdnUrl,
    sortBiliCdnUrls,
    formatDuration,
    formatTimeAgo,
    shouldShowFloatingUi
  };
})(globalThis);
