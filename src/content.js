(function () {
  'use strict';

  if (globalThis.__DY_COMPASS_DL_CONTENT_LOADED__) return;
  globalThis.__DY_COMPASS_DL_CONTENT_LOADED__ = true;

  const S = globalThis.DyCompassShared;
  if (!S) return;

  const BRIDGE_FLAG = '__dyCompassDl';
  const READY_FLAG = '__dyCompassDlBridgeReady';
  const RESCAN_FLAG = '__dyCompassDlRescan';
  const IS_TOP_FRAME = window === window.top;

  let currentSettings = Object.assign({}, S.DEFAULT_SETTINGS);
  let tabMediaCache = [];
  let mseInfoByBlob = new Map();
  let lastDomReportKeys = new Set();
  let activeHoverVideo = null;
  let pillTimer = null;
  let activePillState = null; // null | { text, kind }
  let currentPillMode = 'video'; // 'video' | 'images'
  let drawerOpen = false;
  let hostEl = null;
  let shadowRoot = null;
  let pillBtn = null;
  let badgeWrap = null;
  let badgeCountEl = null;
  let drawerEl = null;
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
      mseInfoByBlob.set(data.payload.blobUrl, data.payload);
      safeSendMessage({ action: 'REPORT_MSE_INFO', info: data.payload });
    }
  });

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

    if (items.length) {
      safeSendMessage({ action: 'REPORT_MEDIA', items: items });
    }
    return { total: videos.length, visible: visibleCount, playing: playingCount, isRecording: !!mediaRecorder };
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
    const videos = Array.from(document.querySelectorAll('video'));
    if (!videos.length) return null;

    let best = null;
    let bestScore = -1;
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    for (let i = 0; i < videos.length; i++) {
      const v = videos[i];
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
    hostEl = null;
    shadowRoot = null;
    pillBtn = null;
    badgeWrap = null;
    badgeCountEl = null;
    drawerEl = null;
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
        display: none;
        align-items: center;
        gap: 6px;
        height: 30px;
        padding: 0 11px;
        border-radius: 999px;
        border: 1px solid rgba(255,255,255,0.22);
        background: rgba(15, 23, 42, 0.84);
        backdrop-filter: blur(10px);
        -webkit-backdrop-filter: blur(10px);
        color: #f8fafc;
        font-size: 12px;
        font-weight: 600;
        cursor: pointer;
        pointer-events: auto;
        box-shadow: 0 6px 20px rgba(2, 6, 23, 0.42);
        transition: transform .15s ease, background .15s ease, border-color .15s ease;
        user-select: none;
        white-space: nowrap;
      }
      .pill:hover {
        background: rgba(6, 182, 212, 0.94);
        border-color: rgba(255,255,255,0.48);
        transform: translateY(-1px);
      }
      .pill.images {
        border-color: rgba(192, 132, 252, 0.55);
      }
      .pill.images:hover {
        background: rgba(147, 51, 234, 0.94);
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
        background: rgba(15, 23, 42, 0.88);
        backdrop-filter: blur(10px);
        color: #f1f5f9;
        font-size: 12px;
        font-weight: 600;
        cursor: pointer;
        pointer-events: auto;
        box-shadow: -4px 6px 20px rgba(2, 6, 23, 0.38);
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
        right: 12px;
        bottom: 24px;
        width: 320px;
        max-height: 380px;
        display: none;
        flex-direction: column;
        border-radius: 12px;
        border: 1px solid rgba(148, 163, 184, 0.24);
        background: rgba(15, 23, 42, 0.95);
        backdrop-filter: blur(14px);
        color: #f1f5f9;
        box-shadow: 0 18px 40px rgba(2, 6, 23, 0.58);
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
        font-size: 12px;
        font-weight: 700;
      }
      .drawer-close {
        background: transparent;
        border: none;
        color: #94a3b8;
        cursor: pointer;
        font-size: 15px;
        line-height: 1;
        padding: 2px 4px;
      }
      .drawer-close:hover { color: #f8fafc; }
      .drawer-list {
        overflow-y: auto;
        padding: 8px;
        display: flex;
        flex-direction: column;
        gap: 6px;
      }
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
      }
      .d-batch-img:hover { filter: brightness(1.08); }
      .d-item {
        display: flex;
        align-items: center;
        gap: 8px;
        padding: 7px 8px;
        border-radius: 8px;
        background: rgba(30, 41, 59, 0.8);
        border: 1px solid rgba(148, 163, 184, 0.12);
      }
      .d-info { flex: 1; min-width: 0; }
      .d-title { font-size: 12px; color: #f1f5f9; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      .d-meta { font-size: 10px; color: #94a3b8; margin-top: 2px; }
      .d-btn {
        border: none;
        border-radius: 6px;
        background: #06b6d4;
        color: #04131c;
        font-size: 11px;
        font-weight: 700;
        padding: 5px 9px;
        cursor: pointer;
        flex-shrink: 0;
      }
      .d-btn:hover { background: #22d3ee; }
      .d-empty { text-align: center; color: #94a3b8; font-size: 12px; padding: 18px 10px; }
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

      let dragging = false;
      let startY = 0;
      let startTop = 0;
      let moved = false;
      badge.addEventListener('mousedown', function (e) {
        dragging = true;
        moved = false;
        startY = e.clientY;
        const r = badgeWrap.getBoundingClientRect();
        startTop = r.top + r.height / 2;
      });
      window.addEventListener('mousemove', function (e) {
        if (!dragging) return;
        const dy = e.clientY - startY;
        if (Math.abs(dy) > 4) moved = true;
        const nextTop = Math.max(48, Math.min(window.innerHeight - 48, startTop + dy));
        badgeWrap.style.top = nextTop + 'px';
      });
      window.addEventListener('mouseup', function () { dragging = false; });
      badge.addEventListener('click', function (e) {
        e.preventDefault();
        e.stopPropagation();
        if (moved) return;
        toggleDrawer();
      });

      badgeWrap.appendChild(badge);
      shadowRoot.appendChild(badgeWrap);

      drawerEl = document.createElement('div');
      drawerEl.className = 'drawer';
      const dHead = document.createElement('div');
      dHead.className = 'drawer-head';
      const dTitle = document.createElement('span');
      dTitle.textContent = '已捕获视频与原图 · 快速下载';
      const dClose = document.createElement('button');
      dClose.type = 'button';
      dClose.className = 'drawer-close';
      dClose.textContent = '×';
      dClose.addEventListener('click', function () {
        drawerOpen = false;
        drawerEl.classList.remove('open');
      });
      dHead.appendChild(dTitle);
      dHead.appendChild(dClose);

      drawerListEl = document.createElement('div');
      drawerListEl.className = 'drawer-list';
      drawerEl.appendChild(dHead);
      drawerEl.appendChild(drawerListEl);
      shadowRoot.appendChild(drawerEl);
    }

    document.documentElement.appendChild(hostEl);
    return true;
  }

  function setPillFeedback(text, kind, durationMs) {
    if (pillTimer) {
      clearTimeout(pillTimer);
      pillTimer = null;
    }
    activePillState = { text: text, kind: kind || '' };
    updateFloatingPill();
    if (durationMs) {
      pillTimer = setTimeout(function () {
        activePillState = null;
        updateFloatingPill();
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
      if (typeof performance === 'undefined' || typeof performance.getEntriesByType !== 'function') return;
      const entries = performance.getEntriesByType('resource');
      if (!entries || !entries.length) return;
      const items = [];
      const currentId = extractCurrentNoteId();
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
    return {
      currentNoteId: extractCurrentNoteId(),
      currentSrc: src && /^https?:\/\//i.test(src) ? src : '',
      isBlob: !!(src && src.startsWith('blob:')),
      isSplitDash: !!(mse && mse.isSplitDash),
      poster: video ? (video.poster || '') : '',
      duration: video && Number.isFinite(video.duration) && video.duration > 0 ? Math.round(video.duration * 10) / 10 : 0,
      width: video ? (video.videoWidth || 0) : 0,
      height: video ? (video.videoHeight || 0) : 0,
      nearbyTitle: findNearbyTitle(video),
      pageUrl: location.href
    };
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

    const video = activeHoverVideo || pickBestVideoElement();
    const hint = getActiveVideoHint(video);
    const tryDownload = function (allowRetry) {
      setPillFeedback(allowRetry ? '匹配片源...' : '正在重新匹配...', '', 5000);
      safeSendMessage({ action: 'DOWNLOAD_ACTIVE_VIDEO', videoHint: hint }, function (res) {
        if (res && res.ok) {
          setPillFeedback('开始下载', 'success', 2000);
        } else if (res && res.suggestRecord && allowRetry) {
          triggerMainRescan();
          scanDomVideos();
          scanPerformanceResources();
          setTimeout(function () {
            tryDownload(false);
          }, 350);
        } else if (res && res.suggestRecord) {
          setPillFeedback('未抓到直链，启动录制', 'recording', 1800);
          const rec = startVideoRecording(video);
          if (!rec.ok) {
            setPillFeedback(rec.message || '录制失败', 'error', 2600);
          }
        } else {
          setPillFeedback((res && res.message) || '请先播放视频', 'error', 2400);
        }
      });
    };
    tryDownload(true);
  }

  function updateFloatingPill() {
    if (!ensureFloatingUi() || !pillBtn) return;
    const video = pickBestVideoElement();
    const label = pillBtn.querySelector('.label');
    pillBtn.classList.remove('recording', 'success', 'error', 'images');

    if (video) {
      currentPillMode = 'video';
      const rect = video.getBoundingClientRect();
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      if (rect.width < 120 || rect.height < 90 || rect.bottom < 40 || rect.top > vh - 40) {
        pillBtn.style.display = 'none';
        return;
      }

      if (mediaRecorder) {
        const elapsed = Math.floor((Date.now() - recordStartTs) / 1000);
        pillBtn.classList.add('recording');
        label.textContent = '停止保存 ' + S.formatDuration(elapsed || 1);
      } else if (activePillState) {
        if (activePillState.kind) pillBtn.classList.add(activePillState.kind);
        label.textContent = activePillState.text;
      } else {
        const hasDash = tabMediaCache.some(function (it) { return it.mediaType === 'dash'; });
        const src = video.currentSrc || video.src || '';
        const hasDirectOrCache = (/^https?:\/\//i.test(src)) || tabMediaCache.some(function (it) {
          return it.mediaType === 'dash' || it.mediaType === 'video' || it.mediaType === 'm3u8';
        });
        const mse = src.startsWith('blob:') ? mseInfoByBlob.get(src) : null;
        if (hasDash) {
          label.textContent = '⬇ 合成下载 MP4';
        } else if (!hasDirectOrCache && mse && mse.isSplitDash) {
          pillBtn.classList.add('recording');
          label.textContent = '录制保存';
        } else {
          label.textContent = '⬇ 下载视频';
        }
      }

      pillBtn.style.top = Math.max(8, Math.min(vh - 42, rect.top + 10)) + 'px';
      pillBtn.style.right = Math.max(8, Math.min(vw - 135, vw - rect.right + 10)) + 'px';
      pillBtn.style.display = 'inline-flex';
      return;
    }

    // No video element: check image carousel viewer for one-click 原图 pill
    const imgCount = getPostImageCount();
    const viewer = imgCount > 0 ? pickImageViewerElement() : null;
    if (viewer) {
      currentPillMode = 'images';
      const rect = viewer.getBoundingClientRect();
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      if (activePillState) {
        if (activePillState.kind) pillBtn.classList.add(activePillState.kind);
        label.textContent = activePillState.text;
      } else {
        pillBtn.classList.add('images');
        label.textContent = '⬇ 下载原图 (' + imgCount + '张)';
      }
      pillBtn.style.top = Math.max(12, Math.min(vh - 46, rect.top + 12)) + 'px';
      pillBtn.style.right = Math.max(12, Math.min(vw - 150, vw - rect.right + 12)) + 'px';
      pillBtn.style.display = 'inline-flex';
      return;
    }

    pillBtn.style.display = 'none';
  }

  function renderDrawerList() {
    if (!drawerListEl) return;
    drawerListEl.textContent = '';
    const items = tabMediaCache.filter(function (it) { return it.mediaType !== 'audio'; }).slice(0, 15);
    if (!items.length) {
      const empty = document.createElement('div');
      empty.className = 'd-empty';
      empty.textContent = '暂未捕获到视频或原图';
      drawerListEl.appendChild(empty);
      return;
    }

    const imgCount = getPostImageCount();
    if (imgCount > 0) {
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

    items.forEach(function (item) {
      const row = document.createElement('div');
      row.className = 'd-item';

      const info = document.createElement('div');
      info.className = 'd-info';
      const title = document.createElement('div');
      title.className = 'd-title';
      title.textContent = item.title || item.author || (item.siteLabel || '素材');
      const meta = document.createElement('div');
      meta.className = 'd-meta';
      const parts = [];
      if (item.mediaType === 'dash') parts.push(item.platform === 'bilibili' ? 'B站合成MP4' : (item.platform === 'douyin' ? '抖音合成MP4' : '音画合成MP4'));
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
      btn.textContent = '下载';
      btn.addEventListener('click', function () {
        btn.textContent = '开始...';
        safeSendMessage({ action: 'DOWNLOAD_ITEM', itemId: item.id }, function (res) {
          btn.textContent = res && res.ok ? '已加入' : '重试';
          setTimeout(function () { btn.textContent = '下载'; }, 1800);
        });
      });

      row.appendChild(info);
      row.appendChild(btn);
      drawerListEl.appendChild(row);
    });
  }

  function updateEdgeBadge() {
    if (!IS_TOP_FRAME) return;
    if (!ensureFloatingUi() || !badgeWrap || !badgeCountEl) return;
    const count = tabMediaCache.filter(function (it) { return it.mediaType !== 'audio'; }).length;
    if (count > 0) {
      badgeCountEl.textContent = String(count);
      badgeWrap.style.display = 'flex';
    } else {
      badgeWrap.style.display = 'none';
      if (drawerOpen && drawerEl) {
        drawerOpen = false;
        drawerEl.classList.remove('open');
      }
    }
    if (drawerOpen) renderDrawerList();
  }

  function toggleDrawer() {
    if (!drawerEl) return;
    drawerOpen = !drawerOpen;
    if (drawerOpen) {
      safeSendMessage({ action: 'GET_TAB_MEDIA' }, function (res) {
        if (res && Array.isArray(res.items)) tabMediaCache = res.items;
        renderDrawerList();
      });
      drawerEl.classList.add('open');
    } else {
      drawerEl.classList.remove('open');
    }
  }

  function refreshTabState() {
    safeSendMessage({ action: 'GET_SETTINGS' }, function (res) {
      if (res && res.settings) {
        currentSettings = Object.assign({}, S.DEFAULT_SETTINGS, res.settings);
        if (!S.shouldShowFloatingUi(location.href, currentSettings)) {
          removeFloatingUi();
          return;
        }
        ensureFloatingUi();
        updateFloatingPill();
        updateEdgeBadge();
      }
    });
    safeSendMessage({ action: 'GET_TAB_MEDIA' }, function (res) {
      if (res && Array.isArray(res.items)) {
        tabMediaCache = res.items;
        updateEdgeBadge();
        updateFloatingPill();
      }
    });
  }

  document.addEventListener('mouseover', function (e) {
    if (!e.target) return;
    if (e.target.tagName === 'VIDEO') {
      activeHoverVideo = e.target;
      updateFloatingPill();
      return;
    }
    if (typeof e.target.closest === 'function') {
      const inner = e.target.closest('[class*="player"],[class*="video"],[class*="Video"],[role="dialog"]');
      if (inner) {
        const v = inner.querySelector('video');
        if (v) {
          activeHoverVideo = v;
          updateFloatingPill();
        }
      }
    }
  }, { passive: true });

  window.addEventListener('scroll', updateFloatingPill, { passive: true, capture: true });
  window.addEventListener('resize', updateFloatingPill, { passive: true });

  chrome.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
    if (!msg || !msg.action) return;

    if (msg.action === 'SCAN_DOM_NOW') {
      triggerMainRescan();
      const stats = scanDomVideos();
      scanDomImages();
      scanPerformanceResources();
      sendResponse({ ok: true, stats: stats });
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
        updateEdgeBadge();
        updateFloatingPill();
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
    scanDomVideos();
    scanDomImages();
    scanPerformanceResources();

    const observer = new MutationObserver(function () {
      updateFloatingPill();
    });
    if (document.body) {
      observer.observe(document.body, { childList: true, subtree: true });
    }

    setInterval(function () {
      if (document.hidden) return;
      scanDomVideos();
      scanDomImages();
      scanPerformanceResources();
      updateFloatingPill();
    }, 1500);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', startObservers, { once: true });
  } else {
    startObservers();
  }
})();
