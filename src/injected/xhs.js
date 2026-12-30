(function () {
  'use strict';

  const core = window[Symbol.for('__va.injected.core__')];
  if (!core || !core.IS_XHS) return;

  const MAX_NOTE_CACHE = 100;
  const noteCache = new Map();
  const notePage = new WeakMap();

  function getXhsRouteNoteId() {
    const m = (location.pathname || '').match(/\/(?:explore|discovery\/item|note)\/([a-zA-Z0-9]+)/);
    return m ? m[1] : '';
  }

  function cacheXhsNote(noteId, noteObj) {
    if (!noteId || !noteObj || typeof noteObj !== 'object') return;
    const id = String(noteId);
    if (noteCache.has(id)) noteCache.delete(id);
    noteCache.set(id, noteObj);
    notePage.set(noteObj, location.pathname || '');
    if (noteCache.size > MAX_NOTE_CACHE) {
      const oldest = noteCache.keys().next().value;
      if (oldest !== undefined) noteCache.delete(oldest);
    }
  }

  function extractXhsImageKeyLocal(rawUrl, traceId) {
    if (typeof rawUrl === 'string' && rawUrl) {
      const clean = core.upgradeHttps(rawUrl);
      const specMatch = clean.match(/\/((?:spectrum|notes_pre_post)\/[a-zA-Z0-9_-]+)/i);
      if (specMatch && specMatch[1]) return specMatch[1].replace(/!.*$/, '');
      const gMatch = clean.match(/\/(1040g[a-zA-Z0-9_-]+)/i);
      if (gMatch && gMatch[1]) return gMatch[1].replace(/!.*$/, '');
    }
    if (typeof traceId === 'string' && traceId.trim()) {
      return traceId.trim().replace(/^\/+/, '').replace(/!.*$/, '');
    }
    return '';
  }

  function buildXhsOriginalImageUrlsLocal(rawUrl, traceId) {
    const urls = [];
    const push = function (u) {
      const n = core.upgradeHttps(u);
      if (n && urls.indexOf(n) === -1) urls.push(n);
    };
    const key = extractXhsImageKeyLocal(rawUrl, traceId);
    if (key) {
      push('https://ci.xiaohongshu.com/' + key + '?imageView2/2/w/format/png');
      push('https://sns-img-hw.xhscdn.com/' + key + '?imageView2/2/w/format/png');
      push('https://sns-img-bd.xhscdn.com/' + key + '?imageView2/2/w/format/png');
    }
    push(rawUrl);
    return urls;
  }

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
        const u = core.upgradeHttps(val);
        if (u && /xhscdn\.(?:com|net)/i.test(u) && !core.STATIC_EXT_RE.test(u) && (core.VIDEO_EXT_RE.test(u) || core.M3U8_EXT_RE.test(u) || /\/stream\/|sns-video-|sns-bak-v/i.test(u))) {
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
        const primary = core.upgradeHttps(unwrapVue(s.masterUrl || s.master_url || s.url || ''));
        const backups = core.pickAllUrlsFromArray(unwrapVue(s.backupUrls || s.backup_urls));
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
        const duration = core.normalizeDouyinDuration(unwrapVue(s.duration)) || core.normalizeDuration(capa && unwrapVue(capa.duration));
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
        duration: core.normalizeDuration(capa && unwrapVue(capa.duration))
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
        if (scene === 'WB_DFT' || scene === 'CRD_WM_DFT') return core.upgradeHttps(info.url);
      }
      for (let i = 0; i < infoList.length; i++) {
        if (infoList[i] && infoList[i].url) return core.upgradeHttps(infoList[i].url);
      }
    }
    return core.upgradeHttps(imgObj.urlDefault || imgObj.url_default || imgObj.url || imgObj.urlPre || imgObj.url_pre || '');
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
    const cover = firstImgUrl || core.upgradeHttps((coverObj && unwrapVue(coverObj.urlDefault || coverObj.url_default || coverObj.urlPre || coverObj.url)) || '');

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

    if (noteId && (note.video || (Array.isArray(imageList) && imageList.length > 0))) {
      cacheXhsNote(noteId, note);
    }

    if (note.video && typeof note.video === 'object') {
      const streams = pickXhsBestStreams(note.video);
      if (streams.bestH264 && streams.bestH264.url) {
        const s = streams.bestH264;
        outMedia.push({
          url: s.url,
          fallbackUrls: s.fallbackUrls || [],
          altUrl: streams.bestAlt ? streams.bestAlt.url : '',
          altCodec: streams.bestAlt ? streams.bestAlt.codec : '',
          altFallbackUrls: streams.bestAlt ? (streams.bestAlt.fallbackUrls || []) : [],
          mediaType: core.M3U8_EXT_RE.test(s.url) ? 'm3u8' : 'video',
          codec: s.codec,
          quality: core.formatQualityLabel(s.width, s.height),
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
        const jsonStr = text.slice(braceStart).trim().replace(/;\s*$/, '').replace(/\bundefined\b/g, 'null');
        if (jsonStr.length > core.MAX_JSON_BYTES) continue;
        const parsed = JSON.parse(jsonStr);
        const noteMod = parsed && parsed.note;
        const detailMap = noteMod && (noteMod.noteDetailMap || noteMod.note_detail_map);
        if (!detailMap || typeof detailMap !== 'object') continue;
        const keys = Object.keys(detailMap);
        for (let k = 0; k < keys.length; k++) {
          const entry = detailMap[keys[k]];
          if (entry && entry.note) extractXhsNote(entry.note, true, outMedia, outHints);
        }
        return true;
      }
    } catch (err) {
      core.debugLog('xhs', 'script fallback parse failed', err);
    }
    return false;
  }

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
      try { comp = el.__vueParentComponent; } catch (_) { /* ignore */ }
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
              } catch (_) { /* ignore */ }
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

  function reemitCachedXhs(forceEmit) {
    const routeId = getXhsRouteNoteId();
    const objs = routeId
      ? [noteCache.get(routeId)].filter(Boolean)
      : Array.from(noteCache.values()).filter(function (o) { return notePage.get(o) === (location.pathname || ''); }).slice(-30);
    if (!objs.length) return;
    const outMedia = [];
    const outHints = [];
    objs.forEach(function (n) { extractXhsNote(n, true, outMedia, outHints, ''); });
    if (outHints.length) core.emitMetaHints(outHints);
    if (outMedia.length) core.emitMediaBatch(outMedia, !!forceEmit);
  }

  core.registerSite({
    id: 'xhs',
    onRescan: function () { reemitCachedXhs(false); },
    onRouteChanged: function () { reemitCachedXhs(true); },
    precheckUrl: function (u) {
      return /\/api\/sns\/web\//i.test(u);
    },
    shouldInspectText: function (reqUrl, ct, text) {
      if (/\/api\/sns\/web\/v\d+\/(?:feed|note|homefeed|search\/notes|user_posted)/i.test(reqUrl)) return true;
      return !/homefeed|search\/notes|user_posted/i.test(reqUrl) &&
        /(master_url|masterUrl|origin_video_key|originVideoKey|sns-video-)/i.test(text);
    },
    processJson: function (urlStr, data) {
      const outMedia = [];
      const outHints = [];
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
        if (items.length) {
          items.forEach(function (it) {
            const card = it && (it.note_card || it.noteCard || it);
            if (card && card.video) extractXhsNote(card, true, outMedia, outHints, it.id || it.note_id || '');
          });
        } else if (data.data && (data.data.note_card || data.data.noteCard || data.data.video)) {
          extractXhsNote(data.data.note_card || data.data.noteCard || data.data, true, outMedia, outHints, data.data.id || '');
        }
      }
      if (outHints.length) core.emitMetaHints(outHints);
      if (outMedia.length) core.emitMediaBatch(outMedia);
      return true;
    },
    scanInitialState: function () {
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
        if (!outMedia.length) scanXhsScriptFallback(outMedia, outHints);
        if (outHints.length) core.emitMetaHints(outHints);
        if (outMedia.length) core.emitMediaBatch(outMedia);
      } catch (err) {
        core.debugLog('xhs', 'scanInitialState failed', err);
      }
    },
    inspectVideo: function (videoEl, force) {
      const noteObj = findXhsNoteViaVue(videoEl);
      if (noteObj) {
        const outMedia = [];
        const outHints = [];
        extractXhsNote(noteObj, true, outMedia, outHints, '');
        if (outHints.length) core.emitMetaHints(outHints);
        if (outMedia.length) core.emitMediaBatch(outMedia, !!force);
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
        core.cacheInspectedVideo(videoEl, info);
        core.stampAndEmitResolved(videoEl, info);
        return true;
      }
      const urlMatch = location.pathname.match(/\/(?:explore|discovery\/item|note)\/([a-zA-Z0-9]+)/);
      const cardId = core.findCardLinkId(videoEl, 'xhs') || (urlMatch ? urlMatch[1] : '');
      if (cardId) {
        const info = {
          awemeId: cardId,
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
    }
  });
})();
