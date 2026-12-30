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
    minVideoSizeKB: 100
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
    'amemv.com',
    'pstatp.com',
    'xhscdn.com',
    'xhscdn.net',
    'bilivideo.com',
    'bilivideo.cn',
    'hdslb.com',
    'akamaized.net',
    'szbdyd.com'
  ];

  const STATIC_EXT_RE = /\.(jpg|jpeg|png|webp|gif|svg|heic|avif|ico|css|js|mjs|cjs|woff|woff2|ttf|otf|eot|json|xml|map|wasm)(\?|#|$)/i;
  const VIDEO_EXT_RE = /\.(mp4|webm|mov|m4v|flv|mkv)(\?|#|$)/i;
  const M3U8_EXT_RE = /\.m3u8(\?|#|$)/i;
  const M4S_EXT_RE = /\.m4s(\?|#|$)/i;
  const TS_EXT_RE = /\.ts(\?|#|$)/i;
  const WINDOWS_RESERVED_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

  function safeParseUrl(url) {
    if (!url || typeof url !== 'string') return null;
    try {
      return new URL(url);
    } catch (_) {
      return null;
    }
  }

  function hostMatches(hostname, domainList) {
    if (!hostname) return false;
    const h = hostname.toLowerCase();
    return domainList.some((d) => h === d || h.endsWith('.' + d));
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

  function isKnownVideoCdn(url) {
    const parsed = safeParseUrl(url);
    if (!parsed) return false;
    const h = parsed.hostname.toLowerCase();
    return KNOWN_VIDEO_CDN_PATTERNS.some((p) => h === p || h.endsWith('.' + p));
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

  // ---- Page identity ----
  function getPlatform(hostname) {
    if (isDouyinHost(hostname)) return 'douyin';
    if (isXhsHost(hostname)) return 'xhs';
    if (isBiliHost(hostname)) return 'bili';
    return '';
  }

  // Detail-page key such as dy:<id>, xhs:<id>, bili:<BV>_p<part>, bili:ep<id>; '' on feeds and lists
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

  function getRouteEntityId(routeKey) {
    if (!routeKey) return '';
    const idx = routeKey.indexOf(':');
    return idx >= 0 ? routeKey.slice(idx + 1) : '';
  }

  const CARD_LINK_RULES = {
    douyin: { selector: 'a[href*="/video/"], a[href*="/note/"]', re: /\/(?:video|note)\/(\d{10,})/ },
    xhs: { selector: 'a[href*="/explore/"], a[href*="/discovery/item/"], a[href*="/note/"]', re: /\/(?:explore|discovery\/item|note)\/([a-zA-Z0-9]+)/ },
    bili: { selector: 'a[href*="/video/BV"]', re: /\/video\/(BV[a-zA-Z0-9]+)/i }
  };

  // Id of the card that contains this <video>, read from its links
  function findCardLinkId(videoEl, platform) {
    const rule = CARD_LINK_RULES[platform];
    if (!rule) return '';
    let el = videoEl;
    for (let depth = 0; el && el !== document.body && depth < 10; depth++) {
      try {
        if (el.querySelectorAll('video').length >= 2) break;
        if (platform === 'douyin' && el.getAttribute) {
          const attrId = el.getAttribute('data-aweme-id') || el.getAttribute('data-e2e-vid');
          if (attrId && /^\d{10,}$/.test(attrId)) return attrId;
        }
        const ids = new Set();
        el.querySelectorAll(rule.selector).forEach(function (link) {
          const m = (link.getAttribute('href') || '').match(rule.re);
          if (m) ids.add(m[1]);
        });
        if (ids.size >= 3) break;
        if (ids.size === 1) return Array.from(ids)[0];
      } catch (_) {}
      el = el.parentElement;
    }
    return '';
  }

  // ---- Titles ----
  const SITE_SEGMENT_RE = /\s*[-_–|]\s*(?:(?:抖音|抖店|罗盘|巨量)(?:网页版|电商|罗盘|商家|后台|百应|千川|星图|引擎|纵横)*|电商罗盘|小红书|哔哩哔哩|bilibili)\s*$/i;

  // 'A-B测试 - 抖音' -> 'A-B测试'. Only whole trailing site-name segments are removed
  function stripSiteSuffix(raw) {
    let t = typeof raw === 'string' ? raw.trim() : '';
    while (SITE_SEGMENT_RE.test(t)) t = t.replace(SITE_SEGMENT_RE, '').trim();
    return t;
  }

  // Removes Bilibili's page-title tail, but keeps words like 电影/番剧 that belong to the title
  function cleanBiliTitle(raw) {
    if (!raw || typeof raw !== 'string') return '';
    const t = raw.trim();
    if (t.includes('干杯~') || t.includes('(゜-゜)')) return '';
    const cleaned = stripSiteSuffix(t.replace(/\s*[-_]\s*(?:番剧|国创|电影|电视剧|纪录片|综艺)\s*[-_].*(?:哔哩哔哩|bilibili)\s*$/i, ''));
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

  // ---- Matching a playing video to a captured item ----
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
    // H.264 preference off: best resolution first, then the newer codec
    return pool.reduce(function (best, it) {
      const diff = qualityRank(it) - qualityRank(best);
      if (diff !== 0) return diff > 0 ? it : best;
      return best.codec === 'H.264' && it.codec && it.codec !== 'H.264' ? it : best;
    });
  }

  // The one place that decides which captured item belongs to a <video>.
  // Returns { item, direct, stop }: direct = play its own http src, stop = do not guess any further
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

    // The id is known but was not captured: items carrying another id are other videos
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

  // Images of the post being viewed. On Douyin/XHS, returns [] when several posts were captured
  // and none of postIds says which one is meant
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

  // 0 is valid and means "no minimum"
  function parseMinSizeKB(value) {
    const n = parseInt(value, 10);
    return Number.isFinite(n) && n >= 0 ? n : DEFAULT_SETTINGS.minVideoSizeKB;
  }

  // Original-image URL helpers (Xiaohongshu & Bilibili)
  function stripBiliImageResize(url) {
    if (!url || typeof url !== 'string') return '';
    let u = url.trim();
    if (u.startsWith('//')) u = 'https:' + u;
    u = u.replace(/^http:\/\//i, 'https://');
    if (/hdslb\.com/i.test(u)) {
      // Strip trailing @640w_400h_1c.webp style resize directives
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
    const pushUnique = (u) => {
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
    for (const k of keepKeys) {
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
    for (const key of candidates) {
      const raw = parsed.searchParams.get(key);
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
    if (isBili) rawTitle = cleanBiliTitle(rawTitle);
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

  root.DyCompassShared = {
    DEFAULT_SETTINGS,
    DOUYIN_DOMAINS,
    COMPASS_SUITE_DOMAINS,
    XHS_DOMAINS,
    BILI_DOMAINS,
    KNOWN_VIDEO_CDN_PATTERNS,
    safeParseUrl,
    isDouyinHost,
    isCompassSuiteHost,
    isXhsHost,
    isBiliHost,
    isSupportedPageUrl,
    getSiteLabel,
    isKnownVideoCdn,
    isLikelyImageOrStaticUrl,
    isM3u8Url,
    isM4sUrl,
    isVideoExtUrl,
    isTsSegmentUrl,
    isAudioHintUrl,
    getPlatform,
    getRouteKey,
    getRouteEntityId,
    findCardLinkId,
    stripSiteSuffix,
    cleanBiliTitle,
    isPlayerUiLabel,
    titlesMatch,
    itemHasId,
    pickPreferredVideo,
    findVideoForHint,
    selectPostImages,
    parseMinSizeKB,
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
    formatDuration,
    formatTimeAgo,
    shouldShowFloatingUi
  };
})(globalThis);
