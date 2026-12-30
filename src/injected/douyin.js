(function () {
  'use strict';

  const core = window[Symbol.for('__va.injected.core__')];
  if (!core || core.douyin) return;

  const MAX_AWEME_CACHE = 150;
  const awemeCache = new Map();
  const awemePage = new WeakMap();
  const ssrScanCounts = new Map();
  const DOUYIN_USER_ONLY_API_RE = /\/aweme\/v\d+\/web\/(?:aweme\/(?:post|favorite|listcollection)|history\/read|user\/profile\/self)/i;

  function pickBestDouyinImageUrls(img) {
    const candidates = [];
    const pushAll = function (arr) {
      if (!Array.isArray(arr)) return;
      for (let i = 0; i < arr.length; i++) {
        const u = core.upgradeHttps(arr[i]);
        if (u && candidates.indexOf(u) === -1) candidates.push(u);
      }
    };
    pushAll(img && img.download_url_list);
    pushAll(img && img.url_list);

    const nonWebp = [];
    const webp = [];
    candidates.forEach(function (u) {
      if (/\.webp(\?|#|$)/i.test(u) || /format=webp/i.test(u)) webp.push(u);
      else nonWebp.push(u);
    });
    return nonWebp.concat(webp);
  }

  function getDouyinDetailId() {
    if (!core.IS_DOUYIN) return '';
    const p = location.pathname || '';
    const m = p.match(/\/(?:video|note)\/(\d{10,})/);
    if (m) return m[1];
    try {
      const mid = new URLSearchParams(location.search).get('modal_id') || '';
      if (/^\d{10,}$/.test(mid)) return mid;
    } catch (err) {
      core.debugLog('douyin', 'parse modal_id failed', err);
    }
    return '';
  }

  function isOnDouyinUserPage() {
    return /^\/user\//i.test(location.pathname || '');
  }

  function decodeMaybeBase64Url(str) {
    if (typeof str !== 'string') return '';
    const s = str.trim();
    if (!s) return '';
    if (core.isHttpUrl(s)) return s;
    if (/^[A-Za-z0-9+/=_-]{24,}$/.test(s)) {
      try {
        const b64 = s.replace(/-/g, '+').replace(/_/g, '/');
        const decoded = atob(b64);
        if (core.isHttpUrl(decoded)) return decoded;
      } catch (err) {
        core.debugLog('douyin', 'base64 decode skipped', err);
      }
    }
    return '';
  }

  function extractDouyinUrlList(addr) {
    const out = [];
    const push = function (raw) {
      const u = core.normalizeNoWatermark(decodeMaybeBase64Url(raw));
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
    awemePage.set(obj, location.pathname || '');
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
      try { vm = JSON.parse(vm); } catch (err) {
        core.debugLog('douyin', 'video_model JSON parse failed', err);
        return out;
      }
    }
    if (!vm || typeof vm !== 'object') return out;

    const consider = function (bucket, cand) {
      if (!cand || !cand.url) return;
      if (!out[bucket] || cand.score > out[bucket].score) out[bucket] = cand;
    };

    const pickModelUrls = function (entry) {
      const urls = [];
      const add = function (raw) {
        const u = core.normalizeNoWatermark(decodeMaybeBase64Url(raw));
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

    const awemeId = rawId ? String(rawId) : core.pickId(target);

    if (core.IS_DOUYIN && awemeId && (target.video || Array.isArray(target.images))) {
      cacheAwemeObject(awemeId, target);
    }

    const bypassDetailGuard = options && options.bypassDetailGuard;
    const detailId = getDouyinDetailId();
    if (!bypassDetailGuard && core.IS_DOUYIN && detailId && awemeId && awemeId !== detailId) {
      return false;
    }

    const title = core.pickString(target, core.TITLE_KEYS);
    const author = core.pickAuthor(target) || (target.authorInfo && core.pickString(target.authorInfo, core.AUTHOR_KEYS)) || '';
    const cover = core.pickCover(target);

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
        // Douyin Live Photo: fix ms duration using normalizeDouyinDuration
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
              duration: core.normalizeDouyinDuration(img.video.duration),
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

    const isImagePost = Array.isArray(target.images) && target.images.length > 0;
    const v = target.video;
    if (v && typeof v === 'object' && !isImagePost) {
      const width = Number(v.width) || 0;
      const height = Number(v.height) || 0;
      const duration = core.IS_DOUYIN
        ? core.normalizeDouyinDuration(v.duration || target.duration)
        : core.normalizeDuration(v.duration || target.duration);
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
          altFallbackUrls: alt ? (alt.fallbackUrls || []) : [],
          mediaType: core.M3U8_EXT_RE.test(chosenProg.url) ? 'm3u8' : 'video',
          codec: chosenProg.codec,
          quality: core.formatQualityLabel(chosenProg.width, chosenProg.height),
          width: chosenProg.width,
          height: chosenProg.height,
          size: chosenProg.size,
          duration: duration,
          awemeId: awemeId,
          title: title,
          author: author,
          cover: cover,
          platform: core.IS_DOUYIN ? 'douyin' : '',
          source: 'api',
          pageUrl: location.href,
          referer: location.origin + '/',
          ts: Date.now()
        });
        extracted = true;
      } else if (chosenDash && dashAudioUrl) {
        const altDash = dashAny && dashAny.url !== chosenDash.url ? dashAny : null;
        outMedia.push({
          url: chosenDash.url,
          videoFallbackUrls: chosenDash.fallbackUrls || [],
          altUrl: altDash ? altDash.url : '',
          altCodec: altDash ? altDash.codec : '',
          altFallbackUrls: altDash ? (altDash.fallbackUrls || []) : [],
          audioUrl: dashAudioUrl,
          audioFallbackUrls: dashAudioFallbacks,
          mediaType: 'dash',
          codec: chosenDash.codec,
          quality: core.formatQualityLabel(chosenDash.width, chosenDash.height),
          width: chosenDash.width,
          height: chosenDash.height,
          size: chosenDash.size,
          duration: duration,
          awemeId: awemeId,
          title: title,
          author: author,
          cover: cover,
          platform: core.IS_DOUYIN ? 'douyin' : '',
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

  // Expose helper so compass.js reuses extractFromAweme without duplication
  core.douyin = {
    extractFromAweme: extractFromAweme
  };

  if (!core.IS_DOUYIN) return;

  function tryParseBalancedObject(text, start) {
    let depth = 0;
    let inStr = false;
    let esc = false;
    const limit = Math.min(text.length, start + 250000);
    for (let i = start; i < limit; i++) {
      const ch = text[i];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') inStr = true;
      else if (ch === '{') depth++;
      else if (ch === '}') {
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

  // String-aware backward brace scanner (ignores '{' and '}' inside JSON string literals)
  function extractEnclosingJsonObject(text, anchorIndex) {
    if (!text || anchorIndex <= 0) return null;
    let depth = 0;
    let inStr = false;
    for (let i = anchorIndex - 1; i >= 0 && anchorIndex - i < 50000; i--) {
      const ch = text[i];
      if (ch === '"') {
        let bs = 0;
        for (let k = i - 1; k >= 0 && text[k] === '\\'; k--) bs++;
        if ((bs & 1) === 0) inStr = !inStr;
        continue;
      }
      if (inStr) continue;
      if (ch === '}') {
        depth++;
      } else if (ch === '{') {
        if (depth === 0) {
          const obj = tryParseBalancedObject(text, i);
          if (obj && (obj.video || obj.aweme_id || obj.awemeId || Array.isArray(obj.images))) {
            return obj;
          }
        } else {
          depth--;
        }
      }
    }
    return null;
  }

  function walkNestedAwemes(root, outMedia, outHints) {
    let nodes = 0;
    const visited = new WeakSet();
    const walk = function (node, depth) {
      if (!node || typeof node !== 'object' || depth > core.MAX_DEPTH || nodes > core.MAX_NODES) return;
      if (visited.has(node)) return;
      visited.add(node);
      nodes++;
      if (Array.isArray(node)) {
        for (let i = 0; i < node.length && nodes <= core.MAX_NODES; i++) walk(node[i], depth + 1);
        return;
      }
      if ((node.aweme_id && (node.video || Array.isArray(node.images))) || node.aweme_info) {
        if (extractFromAweme(node, outMedia, outHints)) return;
      }
      const keys = Object.keys(node);
      for (let i = 0; i < keys.length && nodes <= core.MAX_NODES; i++) {
        const val = node[keys[i]];
        if (val && typeof val === 'object') walk(val, depth + 1);
      }
    };
    walk(root, 0);
  }

  function parseRenderData() {
    try {
      const el = document.getElementById('RENDER_DATA');
      if (!el || !el.textContent) return;
      const decoded = decodeURIComponent(el.textContent.trim());
      if (!decoded || decoded.length > core.MAX_JSON_BYTES) return;
      const data = JSON.parse(decoded);
      core.processJsonPayload(location.href, data);
    } catch (err) {
      core.debugLog('douyin', 'RENDER_DATA parse failed', err);
    }
  }

  function scanDouyinSsrState() {
    const detailId = getDouyinDetailId();
    const outMedia = [];
    const outHints = [];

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
    } catch (err) {
      core.debugLog('douyin', '_ROUTER_DATA scan failed', err);
    }

    try {
      const chunks = [];
      const pace = window.__pace_f;
      if (Array.isArray(pace)) {
        for (let i = 0; i < pace.length; i++) {
          const entry = pace[i];
          if (Array.isArray(entry) && typeof entry[1] === 'string') chunks.push(entry[1]);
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
            } catch (err) {
              core.debugLog('douyin', '__pace_f chunk JSON failed', err);
            }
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
          if (obj && extractFromAweme(obj, outMedia, outHints)) break;
          searchFrom = pos + match[0].length;
          tries++;
        }
      }
    } catch (err) {
      core.debugLog('douyin', '__pace_f scan failed', err);
    }

    if (outHints.length) core.emitMetaHints(outHints);
    if (outMedia.length) core.emitMediaBatch(outMedia);
  }

  const FIBER_AWEME_KEYS = [
    'awemeInfo', 'aweme_info', 'aweme', 'awemeDetail', 'aweme_detail',
    'item', 'itemData', 'videoInfo', 'feedItem', 'cardData', 'curAweme', 'data', 'info'
  ];

  function isSingleAwemeLike(obj) {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
    const rawId = obj.aweme_id || obj.awemeId;
    if (!rawId) return false;
    if (typeof rawId !== 'string' && typeof rawId !== 'number') return false;
    if (!/^\d{10,}$/.test(String(rawId))) return false;
    return !!(obj.video || obj.desc || obj.title || Array.isArray(obj.images) || obj.author || obj.authorInfo);
  }

  function findSingleAwemeInProps(props) {
    if (!props || typeof props !== 'object') return null;
    if (isSingleAwemeLike(props)) return props;
    for (let i = 0; i < FIBER_AWEME_KEYS.length; i++) {
      let val;
      try { val = props[FIBER_AWEME_KEYS[i]]; } catch (_) { continue; }
      if (!val || typeof val !== 'object' || Array.isArray(val)) continue;
      if (isSingleAwemeLike(val)) return val;
      for (let j = 0; j < FIBER_AWEME_KEYS.length; j++) {
        let nval;
        try { nval = val[FIBER_AWEME_KEYS[j]]; } catch (_) { continue; }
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
      try { keys = Object.keys(el); } catch (err) { core.debugLog('douyin', 'Object.keys(el) failed', err); }
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        if (k.startsWith('__reactProps$')) {
          try {
            const hit = findSingleAwemeInProps(el[k]);
            if (hit) return hit;
          } catch (_) { /* ignore getter exceptions */ }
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
            } catch (_) { /* ignore getter exceptions */ }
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

  function shouldScanDouyinSsr() {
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

  function reemitCachedDouyin() {
    const detailId = getDouyinDetailId();
    const objs = detailId
      ? [awemeCache.get(detailId)].filter(Boolean)
      : Array.from(awemeCache.values()).filter(function (o) { return awemePage.get(o) === (location.pathname || ''); }).slice(-60);
    const outMedia = [];
    const outHints = [];
    objs.forEach(function (o) { extractFromAweme(o, outMedia, outHints); });
    if (outHints.length) core.emitMetaHints(outHints);
    if (outMedia.length) core.emitMediaBatch(outMedia);
  }

  core.registerSite({
    id: 'douyin',
    precheckUrl: function (u) {
      if (!isOnDouyinUserPage() && DOUYIN_USER_ONLY_API_RE.test(u)) return false;
      return /\/aweme\/|\/tab\/feed|\/feed\/|\/detail|\/mix\/|\/search\/|\/jingxuan|\/module\/|\/webcast\/|\/recommend|\/channel/i.test(u);
    },
    processJson: function (urlStr, data) {
      if (!isOnDouyinUserPage() && DOUYIN_USER_ONLY_API_RE.test(urlStr)) return true;
      const outMedia = [];
      const outHints = [];
      if (data.aweme_detail || data.awemeDetail) {
        extractFromAweme(data.aweme_detail || data.awemeDetail, outMedia, outHints);
      }
      if (Array.isArray(data.aweme_list)) {
        data.aweme_list.forEach(function (a) { extractFromAweme(a, outMedia, outHints); });
      }
      if (Array.isArray(data.item_list)) {
        data.item_list.forEach(function (a) { extractFromAweme(a, outMedia, outHints); });
      }
      const onDouyinDetail = !!getDouyinDetailId();
      if (!onDouyinDetail && outMedia.length === 0) {
        walkNestedAwemes(data, outMedia, outHints);
      }
      if (outHints.length) core.emitMetaHints(outHints);
      if (outMedia.length) core.emitMediaBatch(outMedia);
      return true;
    },
    scanInitialState: function () {
      if (!shouldScanDouyinSsr()) return;
      parseRenderData();
      scanDouyinSsrState();
    },
    onRescan: reemitCachedDouyin,
    inspectVideo: function (videoEl, force) {
      let awemeObj = findAwemeViaReactFiber(videoEl);
      let resolvedId = awemeObj ? String(awemeObj.aweme_id || awemeObj.awemeId || '') : '';
      const detailId = getDouyinDetailId();
      if (!awemeObj) {
        const cardId = core.findCardLinkId(videoEl, 'douyin') || detailId;
        if (cardId) {
          resolvedId = cardId;
          if (awemeCache.has(cardId)) awemeObj = awemeCache.get(cardId);
        }
      }
      // Strict detail-page isolation: do NOT overwrite active video context when hovering sidebar recommendations
      if (detailId && resolvedId && resolvedId !== detailId) {
        return false;
      }
      if (awemeObj) {
        const outMedia = [];
        const outHints = [];
        const target = awemeObj.aweme_info || awemeObj.awemeInfo || awemeObj;
        extractFromAweme(target, outMedia, outHints, { bypassDetailGuard: true });
        if (outHints.length) core.emitMetaHints(outHints);
        if (outMedia.length) core.emitMediaBatch(outMedia, !!force);
        const info = {
          awemeId: resolvedId || core.pickId(target),
          title: core.pickString(target, core.TITLE_KEYS),
          author: core.pickAuthor(target) || (target.authorInfo && core.pickString(target.authorInfo, core.AUTHOR_KEYS)) || '',
          cover: core.pickCover(target),
          duration: core.normalizeDouyinDuration((target.video && target.video.duration) || target.duration)
        };
        core.cacheInspectedVideo(videoEl, info);
        core.stampAndEmitResolved(videoEl, info);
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
        core.cacheInspectedVideo(videoEl, info);
        core.stampAndEmitResolved(videoEl, info);
        return true;
      }
      return false;
    },
    onRouteChanged: function () {
      const detailId = getDouyinDetailId();
      if (detailId && awemeCache.has(detailId)) {
        const outMedia = [];
        const outHints = [];
        extractFromAweme(awemeCache.get(detailId), outMedia, outHints);
        if (outHints.length) core.emitMetaHints(outHints);
        if (outMedia.length) core.emitMediaBatch(outMedia, true);
      }
    }
  });
})();
