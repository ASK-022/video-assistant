(function () {
  'use strict';

  if (globalThis.__DY_COMPASS_DL_CONTENT_LOADED__) return;
  globalThis.__DY_COMPASS_DL_CONTENT_LOADED__ = true;

  const S = globalThis.DyCompassShared;
  if (!S) return;

  const BRIDGE_FLAG = '__dyCompassDl';
  const READY_FLAG = '__dyCompassDlBridgeReady';
  const RESCAN_FLAG = '__dyCompassDlRescan';
  const INSPECT_VIDEO_FLAG = '__dyCompassDlInspectVideo';
  const IS_TOP_FRAME = window === window.top;

  const liveVideos = document.getElementsByTagName('video');
  let currentSettings = Object.assign({}, S.DEFAULT_SETTINGS);
  let tabMediaCache = [];
  let tabMediaVersion = 0;
  let videoMatchCache = new WeakMap();
  let mseInfoByBlob = new Map();
  let lastDomReportKeys = new Set();
  let activeHoverVideo = null;
  let activeVideoContext = null;
  let vidSeq = 1;
  let lastReportedActiveKey = '';
  let lastInspectTs = 0;
  let lastHoverCheckTs = 0;
  let clickRescanTimer = null;
  let drawerSearch = '';
  let drawerFilter = 'all'; // 'all' | 'video' | 'image'
  let pillTimer = null;
  let pillHideTimer = null;
  const PILL_HIDE_GRACE_MS = 280;
  let isPointerOnPill = false;
  let pillLock = null;
  let pillVisible = false;
  let lastPillStyle = { display: 'none', transform: '', cls: '', label: '', title: '' };
  let pillRafId = 0;
  let pillGeomOnly = true;
  let activePillState = null; // null | { text, kind }
  let currentPillMode = 'video'; // 'video' | 'images'
  let drawerOpen = false;
  let hostEl = null;
  let shadowRoot = null;
  let pillBtn = null;
  let badgeWrap = null;
  let badgeCountEl = null;
  let drawerEl = null;
  let drawerTitleEl = null;
  let drawerSearchEl = null;
  let drawerTabsEl = null;
  let drawerListEl = null;

  // Recorder state
  let mediaRecorder = null;
  let recordChunks = [];
  let recordTimer = null;
  let recordStartTs = 0;
  let recordTargetVideo = null;
  let recordFilename = '';

  function safeSendMessage(msg, cb) {
    try {
      if (!chrome || !chrome.runtime || !chrome.runtime.id) return;
      chrome.runtime.sendMessage(msg, function (res) {
        if (chrome.runtime.lastError) return;
        if (typeof cb === 'function') cb(res);
      });
    } catch (_) {}
  }

  // Immediate bridge setup (runs at document_start)
  window.addEventListener('message', function (event) {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data[BRIDGE_FLAG] !== true) return;
    if (data.type === 'API_MEDIA' && Array.isArray(data.payload) && data.payload.length) {
      safeSendMessage({ action: 'REPORT_MEDIA', items: data.payload });
    } else if (data.type === 'META_HINT' && Array.isArray(data.payload) && data.payload.length) {
      safeSendMessage({ action: 'REPORT_META_HINT', hints: data.payload });
    } else if (data.type === 'MSE_INFO' && data.payload && data.payload.blobUrl) {
      if (mseInfoByBlob.size >= 30) {
        const oldest = mseInfoByBlob.keys().next().value;
        if (oldest !== undefined) mseInfoByBlob.delete(oldest);
      }
      mseInfoByBlob.set(data.payload.blobUrl, data.payload);
      safeSendMessage({ action: 'REPORT_MSE_INFO', info: data.payload });
    } else if (data.type === 'ACTIVE_VIDEO_RESOLVED' && data.payload) {
      const p = data.payload;
      const curBest = activeHoverVideo || pickBestVideoElement();
      const curVid = curBest && curBest.dataset ? curBest.dataset.vaVid : '';
      if (!activeVideoContext || !p.vaVid || p.vaVid === curVid) {
        activeVideoContext = {
          awemeId: p.awemeId || '',
          currentNoteId: extractCurrentNoteId(),
          title: p.title || '',
          author: p.author || '',
          cover: p.cover || '',
          duration: p.duration || 0
        };
        const activeKey = (activeVideoContext.awemeId || '') + '|' + (activeVideoContext.title || '');
        if (activeKey !== '|' && activeKey !== lastReportedActiveKey) {
          lastReportedActiveKey = activeKey;
          safeSendMessage({ action: 'SET_ACTIVE_VIDEO', activeVideo: activeVideoContext });
        }
        updateFloatingPill();
        if (drawerOpen) renderDrawerList();
      }
    }
  });

  function ensureVideoId(video) {
    if (!video || video.tagName !== 'VIDEO') return '';
    try {
      if (!video.dataset.vaVid) {
        video.dataset.vaVid = 'v' + (vidSeq++);
      }
      return video.dataset.vaVid;
    } catch (_) {
      return '';
    }
  }

  function requestVideoInspect(video) {
    try {
      const vaVid = video ? ensureVideoId(video) : '';
      window.postMessage({ [INSPECT_VIDEO_FLAG]: true, vaVid: vaVid }, '*');
    } catch (_) {}
  }

  function extractCardAwemeIdFromDom(video) {
    if (!video) return '';
    const host = (location.hostname || '').toLowerCase();
    let el = video;
    let depth = 0;
    while (el && el !== document.body && depth < 10) {
      try {
        if (el.querySelectorAll('video').length >= 2) break;
        if (S.isDouyinHost(host)) {
          const attrId = el.getAttribute && (el.getAttribute('data-aweme-id') || el.getAttribute('data-e2e-vid'));
          if (attrId && /^\d{10,}$/.test(attrId)) return attrId;
          const links = el.querySelectorAll('a[href*="/video/"], a[href*="/note/"]');
          const ids = new Set();
          for (let i = 0; i < links.length; i++) {
            const m = (links[i].getAttribute('href') || '').match(/\/(?:video|note)\/(\d{10,})/);
            if (m) ids.add(m[1]);
          }
          if (ids.size >= 3) break;
          if (ids.size === 1) return Array.from(ids)[0];
        } else if (S.isXhsHost(host)) {
          const links = el.querySelectorAll('a[href*="/explore/"], a[href*="/discovery/item/"], a[href*="/note/"]');
          const ids = new Set();
          for (let i = 0; i < links.length; i++) {
            const m = (links[i].getAttribute('href') || '').match(/\/(?:explore|discovery\/item|note)\/([a-zA-Z0-9]+)/);
            if (m) ids.add(m[1]);
          }
          if (ids.size >= 3) break;
          if (ids.size === 1) return Array.from(ids)[0];
        } else if (S.isBiliHost(host)) {
          const links = el.querySelectorAll('a[href*="/video/BV"]');
          const ids = new Set();
          for (let i = 0; i < links.length; i++) {
            const m = (links[i].getAttribute('href') || '').match(/\/video\/(BV[a-zA-Z0-9]+)/i);
            if (m) ids.add(m[1]);
          }
          if (ids.size >= 3) break;
          if (ids.size === 1) return Array.from(ids)[0];
        }
      } catch (_) {}
      el = el.parentElement;
      depth++;
    }
    return '';
  }

  function normalizeTitleForMatch(s) {
    if (!s || typeof s !== 'string') return '';
    return s
      .toLowerCase()
      .replace(/#[^\s#]+/g, '')
      .replace(/[\s\p{P}\p{S}_]+/gu, '');
  }

  function signalBridgeReady() {
    try {
      window.postMessage({ [READY_FLAG]: true }, '*');
    } catch (_) {}
  }

  function triggerMainRescan() {
    try {
      window.postMessage({ [RESCAN_FLAG]: true }, '*');
    } catch (_) {}
  }

  signalBridgeReady();
  document.addEventListener('DOMContentLoaded', signalBridgeReady, { once: true });

  function cleanText(t) {
    if (!t || typeof t !== 'string') return '';
    return t.replace(/\s+/g, ' ').trim().slice(0, 100);
  }

  function findNearbyTitle(video) {
    if (video && video.dataset && video.dataset.vaTitle) {
      return cleanText(video.dataset.vaTitle);
    }
    const selectors = [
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
    ];
    if (!video) {
      for (let i = 0; i < 6; i++) {
        const el = document.querySelector(selectors[i]);
        if (el) {
          const txt = cleanText(el.textContent);
          if (txt && txt.length >= 2) return txt;
        }
      }
      return cleanText(document.title.replace(/[-_–|].*(抖音|罗盘|抖店|巨量|小红书|哔哩哔哩).*$/, ''));
    }

    let el = video.parentElement;
    for (let depth = 0; depth < 7 && el; depth++) {
      if (el.querySelectorAll('video').length >= 2) break;
      const isModal = el.getAttribute('role') === 'dialog' ||
        /modal|drawer|dialog|popover/i.test(el.className || '');
      if (isModal) {
        for (let i = 0; i < selectors.length; i++) {
          const found = el.querySelector(selectors[i]);
          if (found) {
            const txt = cleanText(found.textContent);
            if (txt && txt.length >= 2 && txt.length <= 120) return txt;
          }
        }
      }
      el = el.parentElement;
    }

    el = video.parentElement;
    for (let depth = 0; depth < 5 && el; depth++) {
      if (el.querySelectorAll('video').length >= 2) break;
      for (let i = 0; i < selectors.length; i++) {
        const found = el.querySelector(selectors[i]);
        if (found) {
          const txt = cleanText(found.textContent);
          if (txt && txt.length >= 2 && txt.length <= 120 && !/^视频|播放|暂停|下载$/.test(txt)) {
            return txt;
          }
        }
      }
      el = el.parentElement;
    }
    return cleanText(document.title.replace(/[-_–|].*(抖音|罗盘|抖店|巨量|小红书|哔哩哔哩).*$/, ''));
  }

  function getVideoDirectSrc(video) {
    if (!video) return '';
    const cands = [video.currentSrc, video.src];
    const sources = video.querySelectorAll('source');
    for (let i = 0; i < sources.length; i++) {
      cands.push(sources[i].src);
    }
    for (let i = 0; i < cands.length; i++) {
      const s = cands[i];
      if (s && /^https?:\/\//i.test(s) && !S.isLikelyImageOrStaticUrl(s)) {
        return s;
      }
    }
    return '';
  }

  function scanSingleDomVideo(v) {
    if (!v || v.tagName !== 'VIDEO') return;
    const src = getVideoDirectSrc(v);
    if (!src) return;
    if (S.isBiliHost(location.hostname) && S.isM4sUrl(src)) return;
    const dedup = 'v|' + src.split('?')[0];
    if (lastDomReportKeys.has(dedup)) return;
    lastDomReportKeys.add(dedup);
    if (lastDomReportKeys.size > 400) lastDomReportKeys.clear();
    safeSendMessage({
      action: 'REPORT_MEDIA',
      items: [{
        url: src,
        mediaType: S.isM3u8Url(src) ? 'm3u8' : 'video',
        width: v.videoWidth || 0,
        height: v.videoHeight || 0,
        duration: Number.isFinite(v.duration) && v.duration > 0 ? Math.round(v.duration * 10) / 10 : 0,
        cover: v.poster || '',
        title: findNearbyTitle(v),
        source: 'dom',
        pageUrl: location.href,
        referer: location.origin + '/',
        ts: Date.now()
      }]
    });
  }

  function scanDomVideos() {
    const items = [];
    let visibleCount = 0;
    let playingCount = 0;

    for (let i = 0; i < liveVideos.length; i++) {
      const v = liveVideos[i];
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

    if (items.length) {
      safeSendMessage({ action: 'REPORT_MEDIA', items: items });
    }
    return { total: liveVideos.length, visible: visibleCount, playing: playingCount, isRecording: !!mediaRecorder };
  }

  // DOM fallback scanner for original images (XHS note modal / Bilibili Opus & Read)
  function scanDomImages() {
    const host = location.hostname.toLowerCase();
    const items = [];

    if (S.isXhsHost(host)) {
      const noteMatch = location.pathname.match(/\/(?:explore|discovery\/item|note)\/([a-zA-Z0-9]+)/);
      const noteId = noteMatch ? noteMatch[1] : '';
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

    if (items.length) {
      safeSendMessage({ action: 'REPORT_MEDIA', items: items });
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
      if (v === activeHoverVideo) score *= 3.5;
      if (!v.paused && !v.ended) score *= 2.5;
      if (v.currentSrc) score *= 1.2;
      if (score > bestScore) {
        bestScore = score;
        best = v;
      }
    }
    return best;
  }

  function pickImageViewerElement() {
    const selectors = [
      '.note-container .media-container',
      '.note-slider',
      '.bili-opus-view .opus-module-content',
      '[data-e2e="aweme-detail"] .swiper',
      '.focus-carousel'
    ];
    for (let i = 0; i < selectors.length; i++) {
      const el = document.querySelector(selectors[i]);
      if (!el) continue;
      const r = el.getBoundingClientRect();
      if (r.width >= 180 && r.height >= 160 && r.bottom > 60 && r.top < window.innerHeight - 60) {
        return el;
      }
    }
    return null;
  }

  function getPostImageCount() {
    const imgs = tabMediaCache.filter(function (it) { return it.mediaType === 'image'; });
    const nonCover = imgs.filter(function (it) { return !it.isCover; });
    return nonCover.length || imgs.length;
  }

  // Built-in fallback stream recorder
  function chooseRecorderMime() {
    const types = [
      'video/webm;codecs=vp9,opus',
      'video/webm;codecs=vp8,opus',
      'video/webm;codecs=vp9',
      'video/webm'
    ];
    for (let i = 0; i < types.length; i++) {
      if (typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(types[i])) {
        return types[i];
      }
    }
    return '';
  }

  function broadcastRecordState(state) {
    safeSendMessage({ action: 'RECORD_STATE', state: state });
  }

  function stopVideoRecording() {
    if (!mediaRecorder) return { ok: false, message: '当前没有正在录制的视频' };
    try {
      if (mediaRecorder.state !== 'inactive') {
        mediaRecorder.stop();
      }
    } catch (_) {}
    return { ok: true };
  }

  function startVideoRecording(preferredVideo) {
    if (mediaRecorder) {
      return { ok: false, message: '正在录制中，请先点击停止保存' };
    }
    const video = preferredVideo || pickBestVideoElement();
    if (!video) {
      return { ok: false, message: '未找到正在显示的视频，请先点开视频播放后再试' };
    }
    const captureFn = video.captureStream || video.mozCaptureStream;
    if (typeof captureFn !== 'function') {
      return { ok: false, message: '当前浏览器不支持 captureStream 录制' };
    }

    let stream;
    try {
      stream = captureFn.call(video);
    } catch (_) {
      return { ok: false, message: '该视频受跨域保护限制，无法直接录制' };
    }

    const mimeType = chooseRecorderMime();
    const options = mimeType ? { mimeType: mimeType, videoBitsPerSecond: 6000000 } : { videoBitsPerSecond: 6000000 };

    try {
      recordChunks = [];
      mediaRecorder = new MediaRecorder(stream, options);
    } catch (_) {
      try {
        mediaRecorder = new MediaRecorder(stream);
      } catch (err2) {
        mediaRecorder = null;
        return { ok: false, message: '创建录制器失败：' + (err2 && err2.message ? err2.message : '未知错误') };
      }
    }

    recordTargetVideo = video;
    recordStartTs = Date.now();
    const title = findNearbyTitle(video) || '录制视频';
    recordFilename = S.sanitizeFilename(title, '录制视频') + '_' + S.formatTimeStamp(recordStartTs) + '.webm';

    mediaRecorder.ondataavailable = function (e) {
      if (e.data && e.data.size > 0) recordChunks.push(e.data);
    };

    const onVideoEnded = function () {
      stopVideoRecording();
    };
    video.addEventListener('ended', onVideoEnded, { once: true });

    mediaRecorder.onstop = function () {
      video.removeEventListener('ended', onVideoEnded);
      if (recordTimer) {
        clearInterval(recordTimer);
        recordTimer = null;
      }
      const chunks = recordChunks;
      const fname = recordFilename;
      const recMime = (mediaRecorder && mediaRecorder.mimeType) || 'video/webm';
      mediaRecorder = null;
      recordTargetVideo = null;
      recordChunks = [];

      if (chunks.length) {
        const blob = new Blob(chunks, { type: recMime });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = fname;
        a.style.display = 'none';
        (document.body || document.documentElement).appendChild(a);
        a.click();
        a.remove();
        setTimeout(function () { URL.revokeObjectURL(url); }, 60000);
        setPillFeedback('✓ 已保存录屏', 'success', 2600);
        broadcastRecordState({ recording: false, elapsed: 0, saved: true, filename: fname });
      } else {
        setPillFeedback('录制数据为空', 'error', 2400);
        broadcastRecordState({ recording: false, elapsed: 0, saved: false });
      }
      updateFloatingPill();
    };

    try {
      if (video.ended || (video.duration && video.currentTime >= video.duration - 0.5)) {
        video.currentTime = 0;
      }
      if (video.paused) {
        const p = video.play();
        if (p && typeof p.catch === 'function') p.catch(function () {});
      }
    } catch (_) {}

    mediaRecorder.start(500);
    recordTimer = setInterval(function () {
      const elapsed = Math.floor((Date.now() - recordStartTs) / 1000);
      broadcastRecordState({ recording: true, elapsed: elapsed });
      updateFloatingPill();
    }, 1000);
    broadcastRecordState({ recording: true, elapsed: 0 });
    updateFloatingPill();
    return { ok: true, filename: recordFilename };
  }

  // Isolated Shadow DOM Floating UI
  function removeFloatingUi() {
    if (hostEl && hostEl.parentNode) {
      hostEl.parentNode.removeChild(hostEl);
    }
    if (pillHideTimer) {
      clearTimeout(pillHideTimer);
      pillHideTimer = null;
    }
    if (pillRafId) {
      cancelAnimationFrame(pillRafId);
      pillRafId = 0;
    }
    if (clickRescanTimer) {
      clearTimeout(clickRescanTimer);
      clickRescanTimer = null;
    }
    isPointerOnPill = false;
    pillLock = null;
    pillVisible = false;
    lastPillStyle = { display: 'none', transform: '', cls: '', label: '', title: '' };
    hostEl = null;
    shadowRoot = null;
    pillBtn = null;
    badgeWrap = null;
    badgeCountEl = null;
    drawerEl = null;
    drawerTitleEl = null;
    drawerSearchEl = null;
    drawerTabsEl = null;
    drawerListEl = null;
  }

  function ensureFloatingUi() {
    if (!S.shouldShowFloatingUi(location.href, currentSettings)) {
      removeFloatingUi();
      return false;
    }
    if (hostEl && document.documentElement.contains(hostEl)) return true;

    hostEl = document.createElement('div');
    hostEl.id = '__luopan_dy_dl_root__';
    hostEl.style.cssText = 'position:fixed;top:0;left:0;width:0;height:0;z-index:2147483640;pointer-events:none;';
    shadowRoot = hostEl.attachShadow({ mode: 'open' });

    const style = document.createElement('style');
    style.textContent = `
      * { box-sizing: border-box; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; }
      .pill {
        position: fixed;
        top: 0;
        right: 0;
        display: none;
        align-items: center;
        gap: 6px;
        height: 30px;
        padding: 0 11px;
        border-radius: 999px;
        border: 1px solid rgba(255,255,255,0.22);
        background: rgba(15, 23, 42, 0.90);
        color: #f8fafc;
        font-size: 12px;
        font-weight: 600;
        cursor: pointer;
        pointer-events: auto;
        box-shadow: 0 4px 16px rgba(2, 6, 23, 0.42);
        transition: background .15s ease, border-color .15s ease;
        user-select: none;
        white-space: nowrap;
        will-change: transform;
        contain: layout style paint;
      }
      .pill:hover {
        background: rgba(6, 182, 212, 0.95);
        border-color: rgba(255,255,255,0.52);
      }
      .pill.images {
        border-color: rgba(192, 132, 252, 0.55);
      }
      .pill.images:hover {
        background: rgba(147, 51, 234, 0.95);
      }
      .pill.recording { background: rgba(225, 29, 72, 0.92); border-color: rgba(255, 200, 210, 0.5); }
      .pill.success { background: rgba(16, 185, 129, 0.92); }
      .pill.error { background: rgba(225, 29, 72, 0.90); }
      .pill .dot { width: 7px; height: 7px; border-radius: 50%; background: #22d3ee; flex-shrink: 0; }
      .pill.images .dot { background: #d8b4fe; }
      .pill.recording .dot { background: #fff; animation: pulse 1s infinite; }
      @keyframes pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.35; } }
      .edge-wrap {
        position: fixed;
        right: 0;
        top: 52%;
        transform: translateY(-50%);
        display: none;
        flex-direction: column;
        align-items: flex-end;
        pointer-events: none;
        z-index: 2147483641;
      }
      .edge-badge {
        display: flex;
        align-items: center;
        gap: 6px;
        padding: 7px 10px 7px 11px;
        border-radius: 999px 0 0 999px;
        border: 1px solid rgba(34, 211, 238, 0.35);
        border-right: none;
        background: rgba(15, 23, 42, 0.92);
        color: #f1f5f9;
        font-size: 12px;
        font-weight: 600;
        cursor: pointer;
        pointer-events: auto;
        box-shadow: -4px 6px 18px rgba(2, 6, 23, 0.38);
        user-select: none;
        transition: background .15s ease, padding-right .15s ease;
      }
      .edge-badge:hover { background: rgba(15, 23, 42, 0.98); padding-right: 14px; }
      .edge-count {
        min-width: 18px;
        height: 18px;
        padding: 0 5px;
        border-radius: 999px;
        background: linear-gradient(135deg, #06b6d4, #f43f5e);
        color: #fff;
        font-size: 11px;
        font-weight: 700;
        display: inline-flex;
        align-items: center;
        justify-content: center;
      }
      .drawer {
        position: fixed;
        right: 14px;
        bottom: 16px;
        width: 392px;
        max-height: min(640px, calc(100vh - 68px));
        display: none;
        flex-direction: column;
        border-radius: 14px;
        border: 1px solid rgba(148, 163, 184, 0.28);
        background: rgba(11, 17, 32, 0.97);
        color: #f1f5f9;
        box-shadow: 0 18px 42px rgba(2, 6, 23, 0.68);
        pointer-events: auto;
        overflow: hidden;
      }
      .drawer.open { display: flex; }
      .drawer-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        padding: 10px 12px;
        border-bottom: 1px solid rgba(148, 163, 184, 0.16);
        background: rgba(15, 23, 42, 0.92);
        font-size: 13px;
        font-weight: 700;
        flex-shrink: 0;
      }
      .drawer-head-actions { display: flex; align-items: center; gap: 4px; }
      .drawer-icon-btn {
        background: transparent;
        border: 1px solid rgba(148, 163, 184, 0.18);
        border-radius: 6px;
        color: #cbd5e1;
        cursor: pointer;
        font-size: 13px;
        line-height: 1;
        width: 24px;
        height: 24px;
        display: inline-flex;
        align-items: center;
        justify-content: center;
      }
      .drawer-icon-btn:hover { color: #f8fafc; border-color: rgba(34, 211, 238, 0.45); background: rgba(30, 41, 59, 0.8); }
      .drawer-toolbar {
        padding: 8px 10px;
        border-bottom: 1px solid rgba(148, 163, 184, 0.14);
        display: flex;
        flex-direction: column;
        gap: 6px;
        background: rgba(15, 23, 42, 0.65);
        flex-shrink: 0;
      }
      .drawer-search {
        width: 100%;
        height: 28px;
        padding: 0 9px;
        border-radius: 7px;
        border: 1px solid rgba(148, 163, 184, 0.2);
        background: rgba(19, 28, 49, 0.9);
        color: #f1f5f9;
        font-size: 12px;
        outline: none;
      }
      .drawer-search:focus { border-color: #22d3ee; }
      .drawer-search::placeholder { color: #64748b; }
      .drawer-tabs { display: flex; gap: 5px; }
      .drawer-tab {
        flex: 1;
        height: 24px;
        border-radius: 6px;
        border: 1px solid rgba(148, 163, 184, 0.18);
        background: rgba(30, 41, 59, 0.65);
        color: #94a3b8;
        font-size: 11px;
        font-weight: 600;
        cursor: pointer;
      }
      .drawer-tab:hover { color: #f1f5f9; }
      .drawer-tab.active {
        background: rgba(6, 182, 212, 0.2);
        border-color: #06b6d4;
        color: #67e8f9;
      }
      .drawer-list {
        overflow-y: auto;
        padding: 8px 10px 10px;
        display: flex;
        flex-direction: column;
        gap: 7px;
        flex: 1;
        min-height: 0;
      }
      .drawer-list::-webkit-scrollbar { width: 5px; }
      .drawer-list::-webkit-scrollbar-thumb { background: rgba(148, 163, 184, 0.28); border-radius: 999px; }
      .d-section-label {
        font-size: 10px;
        font-weight: 700;
        color: #64748b;
        letter-spacing: 0.3px;
        padding: 2px 2px 0;
      }
      .d-section-label.active { color: #67e8f9; }
      .d-batch-img {
        width: 100%;
        border: none;
        border-radius: 8px;
        padding: 7px 10px;
        background: linear-gradient(135deg, #9333ea, #06b6d4);
        color: #fff;
        font-size: 12px;
        font-weight: 700;
        cursor: pointer;
        flex-shrink: 0;
      }
      .d-batch-img:hover { filter: brightness(1.08); }
      .d-item {
        display: flex;
        align-items: center;
        gap: 9px;
        padding: 8px;
        border-radius: 9px;
        background: rgba(25, 36, 61, 0.85);
        border: 1px solid rgba(148, 163, 184, 0.14);
      }
      .d-item:hover { border-color: rgba(34, 211, 238, 0.32); }
      .d-item.pinned {
        background: linear-gradient(135deg, rgba(6, 182, 212, 0.16), rgba(19, 28, 49, 0.96));
        border-color: rgba(34, 211, 238, 0.65);
        box-shadow: 0 0 0 1px rgba(34, 211, 238, 0.18);
      }
      .d-thumb {
        width: 44px;
        height: 44px;
        border-radius: 6px;
        background: #0f172a;
        border: 1px solid rgba(255, 255, 255, 0.06);
        overflow: hidden;
        flex-shrink: 0;
        display: flex;
        align-items: center;
        justify-content: center;
        font-size: 16px;
        color: #64748b;
      }
      .d-item.pinned .d-thumb { width: 48px; height: 48px; }
      .d-thumb img { width: 100%; height: 100%; object-fit: cover; display: block; }
      .d-info { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 3px; }
      .d-title {
        font-size: 12px;
        font-weight: 600;
        color: #f1f5f9;
        line-height: 1.35;
        display: -webkit-box;
        -webkit-line-clamp: 2;
        -webkit-box-orient: vertical;
        overflow: hidden;
        word-break: break-all;
      }
      .d-meta { font-size: 10px; color: #94a3b8; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .d-btn {
        border: none;
        border-radius: 6px;
        background: #06b6d4;
        color: #04131c;
        font-size: 11px;
        font-weight: 700;
        padding: 6px 10px;
        cursor: pointer;
        flex-shrink: 0;
        white-space: nowrap;
      }
      .d-btn:hover { background: #22d3ee; }
      .d-empty { text-align: center; color: #94a3b8; font-size: 12px; padding: 20px 10px; }
    `;
    shadowRoot.appendChild(style);

    pillBtn = document.createElement('button');
    pillBtn.type = 'button';
    pillBtn.className = 'pill';
    const dot = document.createElement('span');
    dot.className = 'dot';
    const label = document.createElement('span');
    label.className = 'label';
    label.textContent = '下载视频';
    pillBtn.appendChild(dot);
    pillBtn.appendChild(label);
    const onPillEnter = function () {
      isPointerOnPill = true;
      if (pillHideTimer) {
        clearTimeout(pillHideTimer);
        pillHideTimer = null;
      }
    };
    const onPillLeave = function () {
      isPointerOnPill = false;
      schedulePillUpdate(false);
    };
    pillBtn.addEventListener('pointerenter', onPillEnter);
    pillBtn.addEventListener('mouseenter', onPillEnter);
    pillBtn.addEventListener('pointerleave', onPillLeave);
    pillBtn.addEventListener('mouseleave', onPillLeave);
    pillBtn.addEventListener('click', function (e) {
      e.preventDefault();
      e.stopPropagation();
      onPillClick();
    });
    shadowRoot.appendChild(pillBtn);

    if (IS_TOP_FRAME) {
      badgeWrap = document.createElement('div');
      badgeWrap.className = 'edge-wrap';
      const badge = document.createElement('button');
      badge.type = 'button';
      badge.className = 'edge-badge';
      const bText = document.createElement('span');
      bText.textContent = '视频助手';
      badgeCountEl = document.createElement('span');
      badgeCountEl.className = 'edge-count';
      badgeCountEl.textContent = '0';
      badge.appendChild(bText);
      badge.appendChild(badgeCountEl);

      let moved = false;
      badge.addEventListener('mousedown', function (e) {
        let startY = e.clientY;
        const r = badgeWrap.getBoundingClientRect();
        let startTop = r.top + r.height / 2;
        moved = false;
        const onMove = function (me) {
          const dy = me.clientY - startY;
          if (Math.abs(dy) > 4) moved = true;
          const nextTop = Math.max(48, Math.min(window.innerHeight - 48, startTop + dy));
          badgeWrap.style.top = nextTop + 'px';
        };
        const onUp = function () {
          window.removeEventListener('mousemove', onMove);
          window.removeEventListener('mouseup', onUp);
        };
        window.addEventListener('mousemove', onMove, { passive: true });
        window.addEventListener('mouseup', onUp, { once: true });
      });
      badge.addEventListener('click', function (e) {
        e.preventDefault();
        e.stopPropagation();
        if (moved) return;
        toggleDrawer();
      });

      badgeWrap.appendChild(badge);
      shadowRoot.appendChild(badgeWrap);
    }

    document.documentElement.appendChild(hostEl);
    return true;
  }

  function ensureDrawerUi() {
    if (!IS_TOP_FRAME || !shadowRoot) return null;
    if (drawerEl) return drawerEl;

    drawerEl = document.createElement('div');
    drawerEl.className = 'drawer';
    const dHead = document.createElement('div');
    dHead.className = 'drawer-head';
    drawerTitleEl = document.createElement('span');
    drawerTitleEl.textContent = '视频助手 · 已捕获 0';

    const dHeadActions = document.createElement('div');
    dHeadActions.className = 'drawer-head-actions';
    const dRescan = document.createElement('button');
    dRescan.type = 'button';
    dRescan.className = 'drawer-icon-btn';
    dRescan.title = '重新扫描当前页面';
    dRescan.textContent = '↻';
    dRescan.addEventListener('click', function () {
      triggerMainRescan();
      requestVideoInspect(activeHoverVideo || pickBestVideoElement());
      scanDomVideos();
      scanDomImages();
      scanPerformanceResources();
      setTimeout(function () {
        safeSendMessage({ action: 'GET_TAB_MEDIA' }, function (res) {
          if (res && Array.isArray(res.items)) {
            tabMediaCache = res.items;
            tabMediaVersion++;
          }
          renderDrawerList();
        });
      }, 260);
    });

    const dClose = document.createElement('button');
    dClose.type = 'button';
    dClose.className = 'drawer-icon-btn';
    dClose.title = '关闭';
    dClose.textContent = '×';
    dClose.addEventListener('click', function () {
      drawerOpen = false;
      drawerEl.classList.remove('open');
      updateEdgeBadge();
    });
    dHeadActions.appendChild(dRescan);
    dHeadActions.appendChild(dClose);
    dHead.appendChild(drawerTitleEl);
    dHead.appendChild(dHeadActions);

    const dToolbar = document.createElement('div');
    dToolbar.className = 'drawer-toolbar';
    drawerSearchEl = document.createElement('input');
    drawerSearchEl.type = 'text';
    drawerSearchEl.className = 'drawer-search';
    drawerSearchEl.placeholder = '搜索当前页视频 / 作者...';
    drawerSearchEl.addEventListener('input', function () {
      drawerSearch = drawerSearchEl.value || '';
      renderDrawerList();
    });

    drawerTabsEl = document.createElement('div');
    drawerTabsEl.className = 'drawer-tabs';
    [
      { key: 'all', label: '全部' },
      { key: 'video', label: '视频' },
      { key: 'image', label: '原图' }
    ].forEach(function (def) {
      const tb = document.createElement('button');
      tb.type = 'button';
      tb.className = 'drawer-tab' + (drawerFilter === def.key ? ' active' : '');
      tb.setAttribute('data-filter', def.key);
      tb.textContent = def.label;
      tb.addEventListener('click', function () {
        drawerFilter = def.key;
        drawerTabsEl.querySelectorAll('.drawer-tab').forEach(function (b) {
          b.classList.toggle('active', b.getAttribute('data-filter') === drawerFilter);
        });
        renderDrawerList();
      });
      drawerTabsEl.appendChild(tb);
    });
    dToolbar.appendChild(drawerSearchEl);
    dToolbar.appendChild(drawerTabsEl);

    drawerListEl = document.createElement('div');
    drawerListEl.className = 'drawer-list';
    drawerEl.appendChild(dHead);
    drawerEl.appendChild(dToolbar);
    drawerEl.appendChild(drawerListEl);
    shadowRoot.appendChild(drawerEl);
    return drawerEl;
  }

  function setPillFeedback(text, kind, durationMs) {
    if (pillTimer) {
      clearTimeout(pillTimer);
      pillTimer = null;
    }
    activePillState = { text: text, kind: kind || '' };
    updateFloatingPillNow(false);
    if (durationMs) {
      pillTimer = setTimeout(function () {
        activePillState = null;
        schedulePillUpdate(false);
      }, durationMs);
    }
  }

  function extractCurrentNoteId() {
    const p = location.pathname || '';
    const xhs = p.match(/\/(?:explore|discovery\/item|note)\/([a-zA-Z0-9]+)/);
    if (xhs) return xhs[1];
    const dy = p.match(/\/video\/(\d{10,})/);
    if (dy) return dy[1];
    const bili = p.match(/\/video\/(BV[a-zA-Z0-9]+)/i);
    if (bili) {
      let part = 1;
      try {
        const pv = parseInt(new URLSearchParams(location.search).get('p') || '1', 10);
        if (Number.isFinite(pv) && pv > 0) part = pv;
      } catch (_) {}
      return bili[1] + '_p' + part;
    }
    const ep = p.match(/\/bangumi\/play\/ep(\d+)/i);
    if (ep) return 'ep' + ep[1];
    return '';
  }

  function scanPerformanceResources() {
    try {
      const host = (location.hostname || '').toLowerCase();
      const currentId = extractCurrentNoteId();
      // Prevent unattributed raw chunk pollution on Douyin & Xiaohongshu feed/grid pages
      if (S.isDouyinHost(host)) {
        if (!currentId) return;
        const hasApiPlayable = tabMediaCache.some(function (it) {
          return it.source === 'api' &&
            (it.mediaType === 'video' || it.mediaType === 'dash') &&
            (!it.awemeId || String(it.awemeId) === currentId);
        });
        if (hasApiPlayable) return;
      }
      if (S.isXhsHost(host)) {
        if (!currentId) return;
        const hasXhsApi = tabMediaCache.some(function (it) {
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
          platform: S.isXhsHost(location.hostname) ? 'xhs' : (S.isBiliHost(location.hostname) ? 'bilibili' : (S.isDouyinHost(location.hostname) ? 'douyin' : '')),
          source: 'sniff',
          pageUrl: location.href,
          referer: location.origin + '/',
          ts: Date.now()
        });
      }
      if (items.length) {
        safeSendMessage({ action: 'REPORT_MEDIA', items: items });
      }
    } catch (_) {}
  }

  function getActiveVideoHint(video) {
    const src = video ? (video.currentSrc || video.src || '') : '';
    const mse = src && src.startsWith('blob:') ? mseInfoByBlob.get(src) : null;
    const domAwemeId = video ? ((video.dataset && video.dataset.vaAwemeId) || extractCardAwemeIdFromDom(video)) : '';
    const ctxAwemeId = activeVideoContext && activeVideoContext.awemeId ? activeVideoContext.awemeId : '';
    return {
      awemeId: domAwemeId || ctxAwemeId || '',
      currentNoteId: extractCurrentNoteId(),
      currentSrc: src && /^https?:\/\//i.test(src) ? src : '',
      isBlob: !!(src && src.startsWith('blob:')),
      isSplitDash: !!(mse && mse.isSplitDash),
      poster: video ? (video.poster || '') : '',
      duration: video && Number.isFinite(video.duration) && video.duration > 0 ? Math.round(video.duration * 10) / 10 : 0,
      width: video ? (video.videoWidth || 0) : 0,
      height: video ? (video.videoHeight || 0) : 0,
      nearbyTitle: findNearbyTitle(video) || (activeVideoContext && activeVideoContext.title) || '',
      pageUrl: location.href
    };
  }

  function findMatchingCachedItemForVideo(video) {
    if (!tabMediaCache.length) return null;
    const videos = tabMediaCache.filter(function (it) {
      return it.mediaType === 'dash' || it.mediaType === 'video' || it.mediaType === 'm3u8';
    });
    if (!videos.length) return null;
    const hint = getActiveVideoHint(video);

    if (hint.awemeId) {
      const aid = String(hint.awemeId);
      const matched = videos.filter(function (it) {
        return it.awemeId && (String(it.awemeId) === aid || String(it.awemeId).startsWith(aid + '_'));
      });
      if (matched.length) return matched.find(function (it) { return it.source === 'api'; }) || matched[0];
    }
    if (hint.currentNoteId) {
      const cid = String(hint.currentNoteId);
      const matched = videos.filter(function (it) {
        return it.awemeId && (String(it.awemeId) === cid || String(it.awemeId).startsWith(cid + '_'));
      });
      if (matched.length) return matched.find(function (it) { return it.source === 'api'; }) || matched[0];
    }
    if (hint.currentSrc) {
      const key = S.normalizeMediaDedupKey(hint.currentSrc);
      const exact = videos.find(function (it) { return S.normalizeMediaDedupKey(it.url) === key; });
      if (exact) return exact;
    }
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
        if (matched.length) return matched.find(function (it) { return it.source === 'api'; }) || matched[0];
      }
    }
    if (hint.poster) {
      const pb = hint.poster.split('?')[0];
      const byPoster = videos.find(function (it) { return it.cover && it.cover.split('?')[0] === pb; });
      if (byPoster) return byPoster;
    }
    return null;
  }

  function getCachedMatchForVideo(video) {
    if (!video) return null;
    const awemeId = (video.dataset && video.dataset.vaAwemeId) || '';
    const cached = videoMatchCache.get(video);
    if (cached && cached.version === tabMediaVersion && cached.awemeId === awemeId) {
      return cached.matchedItem;
    }
    const matched = findMatchingCachedItemForVideo(video);
    videoMatchCache.set(video, {
      version: tabMediaVersion,
      awemeId: awemeId,
      matchedItem: matched
    });
    return matched;
  }

  function onPillClick() {
    if (mediaRecorder) {
      stopVideoRecording();
      return;
    }
    if (currentPillMode === 'images') {
      setPillFeedback('加入原图队列...', '', 4000);
      safeSendMessage({ action: 'DOWNLOAD_ALL_IMAGES' }, function (res) {
        if (res && res.ok) {
          setPillFeedback('已加入 ' + res.queued + ' 张原图', 'success', 2400);
        } else {
          setPillFeedback((res && res.message) || '未检测到原图', 'error', 2400);
        }
      });
      return;
    }

    const liveVideo = (activeHoverVideo && activeHoverVideo.isConnected)
      ? activeHoverVideo
      : pickBestVideoElement();

    // If the host page unmounted <video> when moving pointer onto the pill, download the locked item directly
    if ((!liveVideo || !liveVideo.isConnected) && pillLock && pillLock.matchedItem) {
      setPillFeedback('开始下载...', '', 4000);
      safeSendMessage({ action: 'DOWNLOAD_ITEM', itemId: pillLock.matchedItem.id }, function (res) {
        if (res && res.ok) {
          setPillFeedback('开始下载', 'success', 2000);
        } else {
          setPillFeedback((res && res.message) || '下载失败', 'error', 2400);
        }
      });
      return;
    }

    const lockedHint = pillLock && pillLock.hint ? pillLock.hint : null;
    const doAttempt = function (allowRetry) {
      const baseHint = liveVideo ? getActiveVideoHint(liveVideo) : (lockedHint || getActiveVideoHint(null));
      if (lockedHint) {
        if (!baseHint.awemeId && lockedHint.awemeId) baseHint.awemeId = lockedHint.awemeId;
        if (!baseHint.nearbyTitle && lockedHint.nearbyTitle) baseHint.nearbyTitle = lockedHint.nearbyTitle;
        if (!baseHint.poster && lockedHint.poster) baseHint.poster = lockedHint.poster;
        if (!baseHint.duration && lockedHint.duration) baseHint.duration = lockedHint.duration;
      }
      setPillFeedback(allowRetry ? '匹配片源...' : '正在重新匹配...', '', 5000);
      safeSendMessage({ action: 'DOWNLOAD_ACTIVE_VIDEO', videoHint: baseHint }, function (res) {
        if (res && res.ok) {
          setPillFeedback('开始下载', 'success', 2000);
        } else if (res && res.suggestRecord && allowRetry && liveVideo && liveVideo.isConnected) {
          requestVideoInspect(liveVideo);
          triggerMainRescan();
          scanDomVideos();
          scanPerformanceResources();
          setTimeout(function () {
            doAttempt(false);
          }, 360);
        } else if (res && res.suggestRecord && liveVideo && liveVideo.isConnected) {
          setPillFeedback('未抓到直链，启动录制', 'recording', 1800);
          const rec = startVideoRecording(liveVideo);
          if (!rec.ok) {
            setPillFeedback(rec.message || '录制失败', 'error', 2600);
          }
        } else {
          setPillFeedback((res && res.message) || '请先播放视频', 'error', 2400);
        }
      });
    };

    if (liveVideo && liveVideo.isConnected && !(liveVideo.dataset && liveVideo.dataset.vaAwemeId)) {
      requestVideoInspect(liveVideo);
      setTimeout(function () { doAttempt(true); }, 100);
    } else {
      doAttempt(true);
    }
  }

  function applyPillVisual(display, transformStr, cls, labelText, titleText) {
    if (!pillBtn) return;
    if (lastPillStyle.cls !== cls) {
      pillBtn.className = cls;
      lastPillStyle.cls = cls;
    }
    if (display !== 'none') {
      if (transformStr && lastPillStyle.transform !== transformStr) {
        pillBtn.style.transform = transformStr;
        lastPillStyle.transform = transformStr;
      }
      if (lastPillStyle.label !== labelText) {
        const label = pillBtn.querySelector('.label');
        if (label) label.textContent = labelText;
        lastPillStyle.label = labelText;
      }
      if (lastPillStyle.title !== titleText) {
        pillBtn.title = titleText;
        lastPillStyle.title = titleText;
      }
    }
    if (lastPillStyle.display !== display) {
      pillBtn.style.display = display;
      lastPillStyle.display = display;
    }
    pillVisible = display !== 'none';
  }

  function makePillTransform(topNum, rightNum) {
    return 'translate3d(' + (-rightNum) + 'px,' + topNum + 'px,0)';
  }

  function updateFloatingPillNow(geomOnly) {
    if (!ensureFloatingUi() || !pillBtn) return;

    // Hover lock: never hide or reposition the pill while pointer is resting on it
    if (isPointerOnPill && pillLock) {
      let cls = pillLock.pillClass || 'pill';
      let labelText = pillLock.labelText || '⬇ 下载视频';
      if (mediaRecorder) {
        const elapsed = Math.floor((Date.now() - recordStartTs) / 1000);
        cls = 'pill recording';
        labelText = '停止保存 ' + S.formatDuration(elapsed || 1);
      } else if (activePillState) {
        cls = 'pill' + (activePillState.kind ? ' ' + activePillState.kind : '');
        labelText = activePillState.text;
      }
      applyPillVisual('inline-flex', pillLock.transform, cls, labelText, pillLock.titleText || '');
      return;
    }

    // Ultra-fast O(1) scroll/resize path: reposition locked video via GPU translate3d only
    if (geomOnly && pillLock && pillLock.mode === 'video' && pillLock.videoEl && pillLock.videoEl.isConnected && !mediaRecorder && !activePillState) {
      const rect = pillLock.videoEl.getBoundingClientRect();
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      if (rect.width < 120 || rect.height < 90 || rect.bottom < 40 || rect.top > vh - 40) {
        if (pillHideTimer) { clearTimeout(pillHideTimer); pillHideTimer = null; }
        pillLock = null;
        applyPillVisual('none', '', 'pill', '', '');
        return;
      }
      const topNum = Math.round(Math.max(8, Math.min(vh - 42, rect.top + 10)));
      const rightNum = Math.round(Math.max(8, Math.min(vw - 135, vw - rect.right + 10)));
      const tf = makePillTransform(topNum, rightNum);
      pillLock.transform = tf;
      applyPillVisual('inline-flex', tf, pillLock.pillClass, pillLock.labelText, pillLock.titleText);
      return;
    }

    const video = pickBestVideoElement();
    if (video) {
      const rect = video.getBoundingClientRect();
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      if (rect.width < 120 || rect.height < 90 || rect.bottom < 40 || rect.top > vh - 40) {
        if (!isPointerOnPill) {
          if (pillHideTimer) { clearTimeout(pillHideTimer); pillHideTimer = null; }
          pillLock = null;
          applyPillVisual('none', '', 'pill', '', '');
        }
        return;
      }

      if (pillHideTimer) {
        clearTimeout(pillHideTimer);
        pillHideTimer = null;
      }
      currentPillMode = 'video';
      const topNum = Math.round(Math.max(8, Math.min(vh - 42, rect.top + 10)));
      const rightNum = Math.round(Math.max(8, Math.min(vw - 135, vw - rect.right + 10)));
      const tf = makePillTransform(topNum, rightNum);

      let cls = 'pill';
      let labelText = '⬇ 下载视频';
      let titleText = '';
      let matchedItem = pillLock && pillLock.videoEl === video ? pillLock.matchedItem : null;

      if (mediaRecorder) {
        const elapsed = Math.floor((Date.now() - recordStartTs) / 1000);
        cls = 'pill recording';
        labelText = '停止保存 ' + S.formatDuration(elapsed || 1);
      } else if (activePillState) {
        cls = 'pill' + (activePillState.kind ? ' ' + activePillState.kind : '');
        labelText = activePillState.text;
      } else if (geomOnly && pillLock && pillLock.videoEl === video && pillLock.mode === 'video') {
        cls = pillLock.pillClass;
        labelText = pillLock.labelText;
        titleText = pillLock.titleText;
      } else {
        matchedItem = getCachedMatchForVideo(video);
        const src = video.currentSrc || video.src || '';
        const mse = src.startsWith('blob:') ? mseInfoByBlob.get(src) : null;
        if (matchedItem && matchedItem.mediaType === 'dash') {
          labelText = '⬇ 合成下载 MP4';
        } else if (!matchedItem && !(/^https?:\/\//i.test(src)) && mse && mse.isSplitDash && !tabMediaCache.some(function (it) { return it.source === 'api'; })) {
          cls = 'pill recording';
          labelText = '录制保存';
        } else {
          labelText = '⬇ 下载视频';
        }
        const tipTitle = (matchedItem && matchedItem.title) || (video.dataset && video.dataset.vaTitle) || '';
        titleText = tipTitle ? ('下载：' + tipTitle) : '下载当前视频';
      }

      pillLock = {
        mode: 'video',
        videoEl: video,
        hint: (geomOnly && pillLock && pillLock.videoEl === video && pillLock.hint) ? pillLock.hint : getActiveVideoHint(video),
        matchedItem: matchedItem,
        transform: tf,
        labelText: labelText,
        pillClass: cls,
        titleText: titleText,
        lastSeenTs: Date.now()
      };
      applyPillVisual('inline-flex', tf, cls, labelText, titleText);
      return;
    }

    // No video element: check image carousel viewer for one-click 原图 pill
    const imgCount = getPostImageCount();
    const viewer = imgCount > 0 ? pickImageViewerElement() : null;
    if (viewer) {
      if (pillHideTimer) { clearTimeout(pillHideTimer); pillHideTimer = null; }
      currentPillMode = 'images';
      const rect = viewer.getBoundingClientRect();
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const topNum = Math.round(Math.max(12, Math.min(vh - 46, rect.top + 12)));
      const rightNum = Math.round(Math.max(12, Math.min(vw - 150, vw - rect.right + 12)));
      const tf = makePillTransform(topNum, rightNum);
      let cls = 'pill images';
      let labelText = '⬇ 下载原图 (' + imgCount + '张)';
      if (activePillState) {
        cls = 'pill' + (activePillState.kind ? ' ' + activePillState.kind : '');
        labelText = activePillState.text;
      }
      pillLock = {
        mode: 'images',
        videoEl: null,
        hint: null,
        matchedItem: null,
        transform: tf,
        labelText: labelText,
        pillClass: cls,
        titleText: labelText,
        lastSeenTs: Date.now()
      };
      applyPillVisual('inline-flex', tf, cls, labelText, labelText);
      return;
    }

    // Hide grace timer prevents unmount/remount flicker when pointer transitions from preview card to pill
    if (pillVisible && !geomOnly && pillLock && pillLock.mode === 'video') {
      if (!pillHideTimer) {
        pillHideTimer = setTimeout(function () {
          pillHideTimer = null;
          if (!isPointerOnPill && !pickBestVideoElement()) {
            pillLock = null;
            applyPillVisual('none', '', 'pill', '', '');
          }
        }, PILL_HIDE_GRACE_MS);
      }
      return;
    }

    if (!isPointerOnPill) {
      if (pillHideTimer) { clearTimeout(pillHideTimer); pillHideTimer = null; }
      pillLock = null;
      applyPillVisual('none', '', 'pill', '', '');
    }
  }

  function schedulePillUpdate(geomOnly) {
    if (geomOnly && !pillVisible) return;
    if (!geomOnly) pillGeomOnly = false;
    if (pillRafId) return;
    pillRafId = requestAnimationFrame(function () {
      const g = pillGeomOnly;
      pillRafId = 0;
      pillGeomOnly = true;
      updateFloatingPillNow(g);
    });
  }

  function updateFloatingPill() {
    schedulePillUpdate(false);
  }

  function buildDrawerItemRow(item, isPinned) {
    const row = document.createElement('div');
    row.className = 'd-item' + (isPinned ? ' pinned' : '');

    const thumb = document.createElement('div');
    thumb.className = 'd-thumb';
    if (item.cover && /^https?:\/\//i.test(item.cover)) {
      const img = document.createElement('img');
      img.src = item.cover;
      img.alt = '';
      img.referrerPolicy = 'no-referrer';
      img.addEventListener('error', function () {
        thumb.textContent = item.mediaType === 'image' ? '🖼' : '🎬';
      });
      thumb.appendChild(img);
    } else {
      thumb.textContent = item.mediaType === 'image' ? '🖼' : '🎬';
    }

    const info = document.createElement('div');
    info.className = 'd-info';
    const title = document.createElement('div');
    title.className = 'd-title';
    const baseTitle = item.title || item.hintTitle || item.author || (item.siteLabel || '素材');
    title.textContent = (item.mediaType === 'image' && !item.isCover && typeof item.imageIndex === 'number')
      ? baseTitle + ' [图' + (item.imageIndex + 1) + ']'
      : baseTitle;
    title.title = title.textContent;

    const meta = document.createElement('div');
    meta.className = 'd-meta';
    const parts = [];
    if (item.author) parts.push(item.author);
    if (item.duration) parts.push(S.formatDuration(item.duration));
    if (item.mediaType === 'dash') parts.push(item.platform === 'bilibili' ? 'B站合成MP4' : (item.platform === 'douyin' ? '抖音合成MP4' : '合成MP4'));
    else if (item.isLivePhoto) parts.push('实况图');
    else if (item.mediaType === 'image') parts.push(item.isCover ? '原图封面' : ('原图' + (item.imageIndex != null ? item.imageIndex + 1 : '')));
    else if (item.source === 'api') parts.push(item.platform === 'xhs' ? '小红书无水印' : 'API无水印');
    else if (item.mediaType === 'm3u8') parts.push('M3U8流');
    else parts.push('嗅探');
    if (item.codec) parts.push(item.codec);
    if (item.quality) parts.push(item.quality);
    if (item.size) parts.push(S.formatBytes(item.size));
    meta.textContent = parts.join(' · ');

    info.appendChild(title);
    info.appendChild(meta);

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'd-btn';
    const defaultLabel = item.mediaType === 'dash' ? '合成下载' : (item.mediaType === 'image' ? '下原图' : '下载');
    btn.textContent = defaultLabel;
    btn.addEventListener('click', function () {
      btn.textContent = '开始...';
      safeSendMessage({ action: 'DOWNLOAD_ITEM', itemId: item.id }, function (res) {
        btn.textContent = res && res.ok ? '已加入' : '重试';
        setTimeout(function () { btn.textContent = defaultLabel; }, 1800);
      });
    });

    row.appendChild(thumb);
    row.appendChild(info);
    row.appendChild(btn);
    return row;
  }

  function renderDrawerList() {
    if (!drawerListEl) return;
    drawerListEl.textContent = '';
    const nonAudio = tabMediaCache.filter(function (it) { return it.mediaType !== 'audio'; });
    if (drawerTitleEl) {
      drawerTitleEl.textContent = '视频助手 · 已捕获 ' + nonAudio.length;
    }

    const q = drawerSearch.trim().toLowerCase();
    const filtered = nonAudio.filter(function (it) {
      if (drawerFilter === 'video' && it.mediaType !== 'video' && it.mediaType !== 'dash' && it.mediaType !== 'm3u8') return false;
      if (drawerFilter === 'image' && it.mediaType !== 'image') return false;
      if (q) {
        const hay = [it.title, it.hintTitle, it.author, it.quality, it.codec, it.awemeId].join(' ').toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    if (!filtered.length) {
      const empty = document.createElement('div');
      empty.className = 'd-empty';
      empty.textContent = nonAudio.length ? '无匹配筛选条件的素材' : '暂未捕获到视频或原图';
      drawerListEl.appendChild(empty);
      return;
    }

    const imgCount = getPostImageCount();
    if (imgCount > 0 && drawerFilter !== 'video') {
      const batchImgBtn = document.createElement('button');
      batchImgBtn.type = 'button';
      batchImgBtn.className = 'd-batch-img';
      batchImgBtn.textContent = '⬇ 一键下载全部原图 (' + imgCount + '张)';
      batchImgBtn.addEventListener('click', function () {
        batchImgBtn.textContent = '正在加入队列...';
        safeSendMessage({ action: 'DOWNLOAD_ALL_IMAGES' }, function (res) {
          batchImgBtn.textContent = res && res.ok ? ('✓ 已加入 ' + res.queued + ' 张原图') : '重试下载原图';
          setTimeout(function () { batchImgBtn.textContent = '⬇ 一键下载全部原图 (' + imgCount + '张)'; }, 2000);
        });
      });
      drawerListEl.appendChild(batchImgBtn);
    }

    const activeVideoEl = activeHoverVideo || pickBestVideoElement();
    const pinnedItem = !q && drawerFilter !== 'image' ? findMatchingCachedItemForVideo(activeVideoEl) : null;
    if (pinnedItem) {
      const activeLabel = document.createElement('div');
      activeLabel.className = 'd-section-label active';
      activeLabel.textContent = '🎯 当前视频';
      drawerListEl.appendChild(activeLabel);
      drawerListEl.appendChild(buildDrawerItemRow(pinnedItem, true));
    }

    const rest = (pinnedItem
      ? filtered.filter(function (it) { return it.id !== pinnedItem.id; })
      : filtered
    ).slice(0, 60);

    if (rest.length) {
      if (pinnedItem) {
        const listLabel = document.createElement('div');
        listLabel.className = 'd-section-label';
        listLabel.textContent = '页面已捕获列表（' + rest.length + '）';
        drawerListEl.appendChild(listLabel);
      }
      rest.forEach(function (item) {
        drawerListEl.appendChild(buildDrawerItemRow(item, false));
      });
    }
  }

  function updateEdgeBadge() {
    if (!IS_TOP_FRAME) return;
    if (!ensureFloatingUi() || !badgeWrap || !badgeCountEl) return;
    const count = tabMediaCache.filter(function (it) { return it.mediaType !== 'audio'; }).length;
    if (count > 0 && !drawerOpen) {
      badgeCountEl.textContent = String(count);
      badgeWrap.style.display = 'flex';
    } else {
      badgeWrap.style.display = 'none';
      if (count === 0 && drawerOpen && drawerEl) {
        drawerOpen = false;
        drawerEl.classList.remove('open');
      }
    }
    if (drawerOpen) renderDrawerList();
  }

  function toggleDrawer() {
    if (!ensureFloatingUi()) return;
    const el = ensureDrawerUi();
    if (!el) return;
    drawerOpen = !drawerOpen;
    if (drawerOpen) {
      requestVideoInspect(activeHoverVideo || pickBestVideoElement());
      safeSendMessage({ action: 'GET_TAB_MEDIA' }, function (res) {
        if (res && Array.isArray(res.items)) {
          tabMediaCache = res.items;
          tabMediaVersion++;
        }
        renderDrawerList();
      });
      el.classList.add('open');
    } else {
      el.classList.remove('open');
    }
    updateEdgeBadge();
  }

  function refreshTabState() {
    safeSendMessage({ action: 'GET_TAB_MEDIA' }, function (res) {
      if (!res) return;
      if (res.settings) {
        currentSettings = Object.assign({}, S.DEFAULT_SETTINGS, res.settings);
      }
      if (Array.isArray(res.items)) {
        tabMediaCache = res.items;
        tabMediaVersion++;
      }
      if (!S.shouldShowFloatingUi(location.href, currentSettings)) {
        removeFloatingUi();
        return;
      }
      ensureFloatingUi();
      updateEdgeBadge();
      if (liveVideos.length > 0 || getPostImageCount() > 0) {
        schedulePillUpdate(false);
      }
    });
  }

  function findVideoUnderEventTarget(target) {
    if (!liveVideos.length || !target || target.nodeType !== 1) return null;
    if (target.tagName === 'VIDEO') return target;
    const maxCheck = Math.min(liveVideos.length, 8);
    for (let i = 0; i < maxCheck; i++) {
      const v = liveVideos[i];
      let p = v.parentElement;
      for (let d = 0; d < 4 && p && p !== document.body; d++) {
        if (p.getElementsByTagName('video').length >= 2) break;
        if (p.contains(target)) return v;
        p = p.parentElement;
      }
    }
    return null;
  }

  document.addEventListener('mouseover', function (e) {
    if (!e.target) return;
    if (hostEl && (e.target === hostEl || hostEl.contains(e.target))) return;
    if (liveVideos.length === 0) {
      if (pillVisible && !isPointerOnPill) schedulePillUpdate(false);
      return;
    }
    const now = Date.now();
    if (e.target.tagName !== 'VIDEO' && now - lastHoverCheckTs < 80) return;
    lastHoverCheckTs = now;

    const v = findVideoUnderEventTarget(e.target);
    if (!v) {
      if (pillVisible && !isPointerOnPill && activeHoverVideo && !activeHoverVideo.isConnected) {
        schedulePillUpdate(false);
      }
      return;
    }
    const needsInspect = v !== activeHoverVideo || (!(v.dataset && v.dataset.vaAwemeId) && now - lastInspectTs > 1200);
    if (!needsInspect) return;
    activeHoverVideo = v;
    lastInspectTs = now;
    requestVideoInspect(v);
    schedulePillUpdate(false);
  }, { passive: true });

  document.addEventListener('play', function (e) {
    if (e.target && e.target.tagName === 'VIDEO') {
      activeHoverVideo = e.target;
      lastInspectTs = Date.now();
      requestVideoInspect(e.target);
      schedulePillUpdate(false);
    }
  }, true);

  document.addEventListener('loadstart', function (e) {
    if (e.target && e.target.tagName === 'VIDEO') {
      scanSingleDomVideo(e.target);
      schedulePillUpdate(false);
    }
  }, true);

  document.addEventListener('loadedmetadata', function (e) {
    if (e.target && e.target.tagName === 'VIDEO') {
      scanSingleDomVideo(e.target);
      schedulePillUpdate(false);
    }
  }, true);

  document.addEventListener('click', function (e) {
    if (hostEl && e.target && (e.target === hostEl || hostEl.contains(e.target))) return;
    const host = (location.hostname || '').toLowerCase();
    if (!liveVideos.length && !pillVisible && !S.isXhsHost(host) && !S.isCompassSuiteHost(host)) return;
    if (clickRescanTimer) clearTimeout(clickRescanTimer);
    clickRescanTimer = setTimeout(function () {
      clickRescanTimer = null;
      schedulePillUpdate(false);
    }, 300);
  }, { passive: true, capture: true });

  window.addEventListener('scroll', function () { schedulePillUpdate(true); }, { passive: true, capture: true });
  window.addEventListener('resize', function () { schedulePillUpdate(true); }, { passive: true });

  chrome.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
    if (!msg || !msg.action) return;

    if (msg.action === 'SCAN_DOM_NOW') {
      triggerMainRescan();
      requestVideoInspect(activeHoverVideo || pickBestVideoElement());
      const stats = scanDomVideos();
      scanDomImages();
      scanPerformanceResources();
      sendResponse({ ok: true, stats: stats });
      return true;
    }
    if (msg.action === 'GET_ACTIVE_VIDEO_CONTEXT') {
      const video = activeHoverVideo || pickBestVideoElement();
      if (video) {
        requestVideoInspect(video);
        const hint = getActiveVideoHint(video);
        sendResponse({
          ok: true,
          activeVideo: {
            awemeId: hint.awemeId || '',
            currentNoteId: hint.currentNoteId || '',
            title: hint.nearbyTitle || '',
            author: (video.dataset && video.dataset.vaAuthor) || (activeVideoContext && activeVideoContext.author) || '',
            duration: hint.duration || 0
          }
        });
      } else {
        sendResponse({ ok: true, activeVideo: activeVideoContext || null });
      }
      return true;
    }
    if (msg.action === 'START_VIDEO_RECORD') {
      sendResponse(startVideoRecording(null));
      return true;
    }
    if (msg.action === 'STOP_VIDEO_RECORD') {
      sendResponse(stopVideoRecording());
      return true;
    }
    if (msg.action === 'TAB_MEDIA_UPDATED') {
      if (Array.isArray(msg.items)) {
        tabMediaCache = msg.items;
        tabMediaVersion++;
        updateEdgeBadge();
        schedulePillUpdate(false);
      }
      sendResponse({ ok: true });
      return false;
    }
    if (msg.action === 'SETTINGS_UPDATED') {
      if (msg.settings) {
        currentSettings = Object.assign({}, S.DEFAULT_SETTINGS, msg.settings);
        if (!S.shouldShowFloatingUi(location.href, currentSettings)) {
          removeFloatingUi();
        } else {
          ensureFloatingUi();
          updateFloatingPill();
          updateEdgeBadge();
        }
      }
      sendResponse({ ok: true });
      return false;
    }
    if (msg.action === 'DOWNLOAD_PROGRESS') {
      if (msg.status === 'downloading') {
        setPillFeedback(msg.message || ('下载中 ' + (msg.percent || 0) + '%'), '', 4000);
      } else if (msg.status === 'complete') {
        setPillFeedback('✓ 已保存', 'success', 2400);
      } else if (msg.status === 'error') {
        setPillFeedback('下载失败', 'error', 2600);
      }
      sendResponse({ ok: true });
      return false;
    }
    if (msg.action === 'GET_RECORD_STATE') {
      sendResponse({
        ok: true,
        recording: !!mediaRecorder,
        elapsed: mediaRecorder ? Math.floor((Date.now() - recordStartTs) / 1000) : 0
      });
      return true;
    }
  });

  function startObservers() {
    refreshTabState();
    if (liveVideos.length > 0) {
      scanDomVideos();
      schedulePillUpdate(false);
    }
    const host = (location.hostname || '').toLowerCase();
    if (S.isXhsHost(host) || S.isBiliHost(host)) {
      scanDomImages();
    }
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', startObservers, { once: true });
  } else {
    startObservers();
  }
})();
