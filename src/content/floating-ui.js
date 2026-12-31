(function () {
  'use strict';

  const ctx = globalThis.__VA_CONTENT__;
  if (!ctx) return;

  const S = ctx.S;
  const ACTIONS = ctx.ACTIONS;
  const IS_TOP_FRAME = ctx.IS_TOP_FRAME;

  const PILL_HIDE_GRACE_MS = 280;
  const DRAWER_RENDER_INTERVAL_MS = 300;
  const EDGE_COLLAPSED_KEY = 'vaEdgeCollapsed';
  const drawerRowMap = new Map();
  let drawerSearch = '';
  let drawerFilter = 'all'; // 'all' | 'video' | 'image'
  let drawerRenderTimer = null;
  let pillTimer = null;
  let pillHideTimer = null;
  let isPointerOnPill = false;
  let lastPillStyle = { display: 'none', top: '', right: '', cls: '', label: '', title: '' };
  let pillRafId = 0;
  let pillGeomOnly = true;
  let scopedPillState = null; // null | { text, kind, mode, videoEl, itemId, awemeId, src }
  let currentPillMode = 'video'; // 'video' | 'images'
  let drawerOpen = false;
  let edgeCollapsed = true;
  let shadowRoot = null;
  let pillBtn = null;
  let badgeWrap = null;
  let edgeDockEl = null;
  let edgeHandleBtn = null;
  let handleCountEl = null;
  let badgeCountEl = null;
  let drawerEl = null;
  let drawerTitleEl = null;
  let drawerSearchEl = null;
  let drawerTabsEl = null;
  let drawerListEl = null;

  function applyEdgeCollapsedUi() {
    if (badgeWrap) badgeWrap.classList.toggle('collapsed', edgeCollapsed);
    if (edgeHandleBtn) edgeHandleBtn.setAttribute('aria-expanded', String(!edgeCollapsed));
  }

  function setEdgeCollapsed(next, persist) {
    edgeCollapsed = !!next;
    applyEdgeCollapsedUi();
    if (persist !== false && typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
      try {
        const obj = {};
        obj[EDGE_COLLAPSED_KEY] = edgeCollapsed;
        chrome.storage.local.set(obj);
      } catch (err) {
        S.debugLog('floating-ui', 'save edgeCollapsed failed', err);
      }
    }
  }

  if (IS_TOP_FRAME && typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local) {
    try {
      const defaults = {};
      defaults[EDGE_COLLAPSED_KEY] = true;
      chrome.storage.local.get(defaults, function (data) {
        edgeCollapsed = !!(data && data[EDGE_COLLAPSED_KEY]);
        applyEdgeCollapsedUi();
      });
    } catch (err) {
      S.debugLog('floating-ui', 'load edgeCollapsed failed', err);
    }
    try {
      if (chrome.storage.onChanged && typeof chrome.storage.onChanged.addListener === 'function') {
        chrome.storage.onChanged.addListener(function (changes, area) {
          if (area !== 'local' || !changes || !changes[EDGE_COLLAPSED_KEY]) return;
          edgeCollapsed = !!changes[EDGE_COLLAPSED_KEY].newValue;
          applyEdgeCollapsedUi();
        });
      }
    } catch (err) {
      S.debugLog('floating-ui', 'watch edgeCollapsed failed', err);
    }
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

  function removeFloatingUi() {
    if (ctx.hostEl && ctx.hostEl.parentNode) {
      ctx.hostEl.parentNode.removeChild(ctx.hostEl);
    }
    if (pillHideTimer) {
      clearTimeout(pillHideTimer);
      pillHideTimer = null;
    }
    if (pillRafId) {
      cancelAnimationFrame(pillRafId);
      pillRafId = 0;
    }
    isPointerOnPill = false;
    ctx.pillLock = null;
    ctx.pillVisible = false;
    lastPillStyle = { display: 'none', top: '', right: '', cls: '', label: '', title: '' };
    ctx.hostEl = null;
    shadowRoot = null;
    pillBtn = null;
    badgeWrap = null;
    edgeDockEl = null;
    edgeHandleBtn = null;
    handleCountEl = null;
    badgeCountEl = null;
    drawerEl = null;
    drawerTitleEl = null;
    drawerSearchEl = null;
    drawerTabsEl = null;
    drawerListEl = null;
  }

  function ensureFloatingUi() {
    if (!S.shouldShowFloatingUi(location.href, ctx.currentSettings)) {
      removeFloatingUi();
      return false;
    }
    if (ctx.hostEl && document.documentElement.contains(ctx.hostEl)) return true;

    const hostEl = document.createElement('div');
    hostEl.id = '__va_root__';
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
        contain: layout style paint;
      }
      .pill:hover {
        background: rgba(6, 182, 212, 0.95);
        border-color: rgba(255,255,255,0.52);
      }
      .pill.images { border-color: rgba(192, 132, 252, 0.55); }
      .pill.images:hover { background: rgba(147, 51, 234, 0.95); }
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
      .edge-dock {
        display: inline-flex;
        align-items: stretch;
        border-radius: 999px 0 0 999px;
        border: 1px solid rgba(34, 211, 238, 0.35);
        border-right: none;
        background: rgba(15, 23, 42, 0.92);
        box-shadow: -4px 6px 18px rgba(2, 6, 23, 0.38);
        overflow: hidden;
        pointer-events: auto;
        user-select: none;
        contain: layout style paint;
      }
      .edge-wrap.collapsed .edge-dock { display: none; }
      .edge-badge {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        padding: 7px 9px 7px 11px;
        border: none;
        background: transparent;
        color: #f1f5f9;
        font-size: 12px;
        font-weight: 600;
        cursor: pointer;
        transition: background .15s ease;
      }
      .edge-badge:hover { background: rgba(30, 41, 59, 0.9); }
      .edge-fold {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 22px;
        padding: 0;
        border: none;
        border-left: 1px solid rgba(148, 163, 184, 0.22);
        background: rgba(15, 23, 42, 0.5);
        color: #94a3b8;
        font-size: 14px;
        font-weight: 700;
        line-height: 1;
        cursor: pointer;
        transition: background .15s ease, color .15s ease;
      }
      .edge-fold:hover { background: rgba(34, 211, 238, 0.2); color: #f8fafc; }
      .edge-handle {
        display: none;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        gap: 2px;
        width: 22px;
        min-height: 46px;
        padding: 6px 2px 6px 3px;
        border-radius: 10px 0 0 10px;
        border: 1px solid rgba(34, 211, 238, 0.38);
        border-right: none;
        background: rgba(15, 23, 42, 0.78);
        color: #e2e8f0;
        cursor: pointer;
        pointer-events: auto;
        user-select: none;
        box-shadow: -3px 4px 14px rgba(2, 6, 23, 0.36);
        opacity: 0.78;
        transition: opacity .15s ease, width .15s ease, background .15s ease, border-color .15s ease;
        contain: layout style paint;
      }
      .edge-wrap.collapsed .edge-handle { display: inline-flex; }
      .edge-handle:hover {
        opacity: 1;
        width: 26px;
        background: rgba(15, 23, 42, 0.96);
        border-color: rgba(34, 211, 238, 0.68);
      }
      .edge-handle-arrow { font-size: 13px; font-weight: 700; line-height: 1; color: #67e8f9; }
      .edge-handle-count { font-size: 10px; font-weight: 700; line-height: 1.1; color: #f8fafc; }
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
      .d-actions { display: flex; align-items: center; gap: 4px; flex-shrink: 0; }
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
      .d-btn:disabled { opacity: 0.65; cursor: not-allowed; }
      .d-btn.done { background: #10b981; color: #031d15; }
      .d-cancel {
        border: 1px solid rgba(244, 63, 94, 0.45);
        border-radius: 6px;
        background: rgba(244, 63, 94, 0.14);
        color: #fecdd3;
        font-size: 11px;
        font-weight: 600;
        padding: 5px 7px;
        cursor: pointer;
        flex-shrink: 0;
        white-space: nowrap;
      }
      .d-cancel:hover { background: rgba(244, 63, 94, 0.28); color: #fff; }
      .d-cancel[hidden] { display: none; }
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

      let moved = false;
      const bindVerticalDrag = function (el) {
        el.addEventListener('mousedown', function (e) {
          if (e.button !== 0) return;
          const startY = e.clientY;
          const r = badgeWrap.getBoundingClientRect();
          const startTop = r.top + r.height / 2;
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
      };

      edgeDockEl = document.createElement('div');
      edgeDockEl.className = 'edge-dock';
      const badge = document.createElement('button');
      badge.type = 'button';
      badge.className = 'edge-badge';
      badge.title = '打开视频助手列表';
      const bText = document.createElement('span');
      bText.textContent = '视频助手';
      badgeCountEl = document.createElement('span');
      badgeCountEl.className = 'edge-count';
      badgeCountEl.textContent = '0';
      badge.appendChild(bText);
      badge.appendChild(badgeCountEl);

      const foldBtn = document.createElement('button');
      foldBtn.type = 'button';
      foldBtn.className = 'edge-fold';
      foldBtn.title = '折叠到侧边';
      foldBtn.setAttribute('aria-label', '折叠到侧边');
      foldBtn.textContent = '›';

      badge.addEventListener('click', function (e) {
        e.preventDefault();
        e.stopPropagation();
        if (moved) return;
        toggleDrawer();
      });
      foldBtn.addEventListener('click', function (e) {
        e.preventDefault();
        e.stopPropagation();
        if (moved) return;
        setEdgeCollapsed(true, true);
      });

      edgeDockEl.appendChild(badge);
      edgeDockEl.appendChild(foldBtn);

      edgeHandleBtn = document.createElement('button');
      edgeHandleBtn.type = 'button';
      edgeHandleBtn.className = 'edge-handle';
      edgeHandleBtn.title = '展开视频助手';
      edgeHandleBtn.setAttribute('aria-label', '展开视频助手');
      const arrowEl = document.createElement('span');
      arrowEl.className = 'edge-handle-arrow';
      arrowEl.textContent = '‹';
      handleCountEl = document.createElement('span');
      handleCountEl.className = 'edge-handle-count';
      handleCountEl.textContent = '0';
      edgeHandleBtn.appendChild(arrowEl);
      edgeHandleBtn.appendChild(handleCountEl);

      edgeHandleBtn.addEventListener('click', function (e) {
        e.preventDefault();
        e.stopPropagation();
        if (moved) return;
        setEdgeCollapsed(false, true);
      });

      bindVerticalDrag(edgeDockEl);
      bindVerticalDrag(edgeHandleBtn);

      badgeWrap.appendChild(edgeDockEl);
      badgeWrap.appendChild(edgeHandleBtn);
      applyEdgeCollapsedUi();
      shadowRoot.appendChild(badgeWrap);
    }

    ctx.hostEl = hostEl;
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
      ctx.triggerMainRescan();
      ctx.requestVideoInspect(ctx.activeHoverVideo || ctx.pickBestVideoElement());
      ctx.scanDomVideos();
      ctx.scanDomImages();
      ctx.scanPerformanceResources();
      setTimeout(function () {
        ctx.safeSendMessage({ action: ACTIONS.GET_TAB_MEDIA }, function (res) {
          if (res && Array.isArray(res.items)) {
            ctx.tabMediaCache = res.items;
            ctx.tabMediaVersion++;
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

  function formatPillProgressText(prog) {
    const sp = prog.speed > 0 && S.formatSpeed ? S.formatSpeed(prog.speed) : '';
    let text = prog.message || ('下载中 ' + (prog.percent || 0) + '%');
    if (sp && !/\/s/i.test(text)) text += ' · ' + sp;
    return text;
  }

  function makePillTarget(video, matchedItem, hint, mode) {
    const lock = ctx.pillLock || {};
    const v = video !== undefined ? video : (lock.videoEl || null);
    const mi = matchedItem !== undefined ? matchedItem : (lock.matchedItem || null);
    const h = hint !== undefined ? hint : (lock.hint || null);
    return {
      mode: mode || currentPillMode || 'video',
      videoEl: v || null,
      itemId: (mi && mi.id) || '',
      awemeId: (h && h.awemeId) || (mi && mi.awemeId) || (v && v.dataset && v.dataset.vaAwemeId) || '',
      src: v ? (v.currentSrc || v.src || '') : ''
    };
  }

  function setPillFeedback(text, kind, durationMs, target) {
    if (pillTimer) {
      clearTimeout(pillTimer);
      pillTimer = null;
    }
    const scope = target || makePillTarget();
    scopedPillState = {
      text: text,
      kind: kind || '',
      mode: scope.mode || 'video',
      videoEl: scope.videoEl || null,
      itemId: scope.itemId || '',
      awemeId: scope.awemeId || '',
      src: scope.src || ''
    };
    updateFloatingPillNow(false);
    if (durationMs) {
      const ref = scopedPillState;
      pillTimer = setTimeout(function () {
        if (scopedPillState === ref) scopedPillState = null;
        schedulePillUpdate(false);
      }, durationMs);
    }
  }

  function doesScopedStateMatchVideo(st, video, matchedItem, hint) {
    if (!st || st.mode !== 'video') return false;
    if (st.itemId && matchedItem && matchedItem.id) return st.itemId === matchedItem.id;
    const curAwemeId = (hint && hint.awemeId) || (video && video.dataset && video.dataset.vaAwemeId) || '';
    if (st.awemeId && curAwemeId) return st.awemeId === curAwemeId;
    if (st.videoEl && video === st.videoEl) {
      if (st.awemeId && !curAwemeId) return false;
      const curSrc = video ? (video.currentSrc || video.src || '') : '';
      return !st.src || !curSrc || st.src === curSrc;
    }
    return false;
  }

  function resolvePillStateForVideo(video, matchedItem, hint) {
    const progressMap = ctx.progressByItemId || {};
    let itemId = (matchedItem && matchedItem.id) || '';
    const curAwemeId = (hint && hint.awemeId) || (video && video.dataset && video.dataset.vaAwemeId) || '';
    const curSrc = video ? (video.currentSrc || video.src || '') : '';

    if ((!itemId || !progressMap[itemId]) && video && ctx.videoDownloadMap) {
      const rec = ctx.videoDownloadMap.get(video);
      if (rec && rec.itemId) {
        const sameId = rec.awemeId && curAwemeId ? rec.awemeId === curAwemeId : (!rec.awemeId || !curAwemeId);
        const sameSrc = !rec.src || !curSrc || rec.src === curSrc;
        if (sameId && (rec.awemeId || sameSrc)) itemId = rec.itemId;
      }
    }

    if ((!itemId || !progressMap[itemId]) && curAwemeId && Array.isArray(ctx.tabMediaCache)) {
      const downloadingMatch = ctx.tabMediaCache.find(function (it) {
        return it && it.id && S.itemHasId(it, curAwemeId) &&
          progressMap[it.id] && progressMap[it.id].status === 'downloading';
      });
      if (downloadingMatch) itemId = downloadingMatch.id;
    }

    const prog = itemId ? progressMap[itemId] : null;
    if (prog) {
      const age = Date.now() - (prog._ts || prog.updatedAt || 0);
      if (prog.status === 'downloading') {
        return { cls: 'pill', text: formatPillProgressText(prog), isDownloading: true, prog: prog };
      }
      if (prog.status === 'complete' && age < 2400) {
        return { cls: 'pill success', text: '✓ 已保存', isDownloading: false, prog: prog };
      }
      if (prog.status === 'error' && age < 2600) {
        return { cls: 'pill error', text: '下载失败', isDownloading: false, prog: prog };
      }
      if (prog.status === 'cancelled' && age < 1600) {
        return { cls: 'pill', text: '已取消', isDownloading: false, prog: prog };
      }
    }

    if (doesScopedStateMatchVideo(scopedPillState, video, matchedItem, hint)) {
      return {
        cls: 'pill' + (scopedPillState.kind ? ' ' + scopedPillState.kind : ''),
        text: scopedPillState.text,
        isDownloading: false,
        prog: null
      };
    }

    return null;
  }

  function onPillClick() {
    if (ctx.isRecording()) {
      ctx.stopVideoRecording();
      return;
    }
    if (currentPillMode === 'images') {
      const imgTarget = makePillTarget(null, null, null, 'images');
      setPillFeedback('加入原图队列...', '', 4000, imgTarget);
      ctx.downloadPostImages(function (res) {
        if (res && res.ok) setPillFeedback('已加入 ' + res.queued + ' 张原图', 'success', 2400, imgTarget);
        else setPillFeedback((res && res.message) || '未检测到原图', 'error', 2400, imgTarget);
      });
      return;
    }

    // Download the video the button is attached to, not whichever one was hovered or started last
    const shownVideo = ctx.pillLock && ctx.pillLock.videoEl && ctx.pillLock.videoEl.isConnected ? ctx.pillLock.videoEl : null;
    const liveVideo = shownVideo || ((ctx.activeHoverVideo && ctx.activeHoverVideo.isConnected)
      ? ctx.activeHoverVideo
      : ctx.pickBestVideoElement());

    const lockedMatched = ctx.pillLock && ctx.pillLock.matchedItem ? ctx.pillLock.matchedItem : null;
    const lockedHint = ctx.pillLock && ctx.pillLock.hint ? ctx.pillLock.hint : null;
    const curMatched = (liveVideo && liveVideo.isConnected) ? (ctx.getCachedMatchForVideo(liveVideo) || lockedMatched) : lockedMatched;
    const curHint = (liveVideo && liveVideo.isConnected) ? ctx.getActiveVideoHint(liveVideo) : lockedHint;
    const target = makePillTarget(liveVideo, curMatched, curHint, 'video');

    const activeState = resolvePillStateForVideo(liveVideo, curMatched, curHint);
    if (activeState && activeState.isDownloading) {
      return;
    }

    if ((!liveVideo || !liveVideo.isConnected) && lockedMatched) {
      setPillFeedback('开始下载...', '', 4000, target);
      ctx.safeSendMessage({ action: ACTIONS.DOWNLOAD_ITEM, itemId: lockedMatched.id }, function (res) {
        if (res && res.ok) {
          target.itemId = res.itemId || lockedMatched.id;
          setPillFeedback('开始下载', 'success', 2000, target);
        } else {
          setPillFeedback((res && res.message) || '下载失败', 'error', 2400, target);
        }
      });
      return;
    }

    const doAttempt = function (allowRetry) {
      const baseHint = liveVideo ? ctx.getActiveVideoHint(liveVideo) : (lockedHint || ctx.getActiveVideoHint(null));
      if (lockedHint) {
        if (!baseHint.awemeId && lockedHint.awemeId) baseHint.awemeId = lockedHint.awemeId;
        if (!baseHint.nearbyTitle && lockedHint.nearbyTitle) baseHint.nearbyTitle = lockedHint.nearbyTitle;
        if (!baseHint.poster && lockedHint.poster) baseHint.poster = lockedHint.poster;
        if (!baseHint.duration && lockedHint.duration) baseHint.duration = lockedHint.duration;
      }
      const attemptTarget = makePillTarget(liveVideo, curMatched, baseHint, 'video');
      setPillFeedback(allowRetry ? '匹配片源...' : '正在重新匹配...', '', 5000, attemptTarget);
      ctx.safeSendMessage({ action: ACTIONS.DOWNLOAD_ACTIVE_VIDEO, videoHint: baseHint }, function (res) {
        if (res && res.ok) {
          const boundItemId = res.itemId || (curMatched && curMatched.id) || '';
          attemptTarget.itemId = boundItemId;
          if (liveVideo && boundItemId && ctx.videoDownloadMap) {
            ctx.videoDownloadMap.set(liveVideo, {
              itemId: boundItemId,
              awemeId: baseHint.awemeId || '',
              src: liveVideo.currentSrc || liveVideo.src || ''
            });
          }
          setPillFeedback('开始下载', 'success', 2000, attemptTarget);
        } else if (res && (res.suggestRecord || res.retryable) && allowRetry && liveVideo && liveVideo.isConnected) {
          ctx.requestVideoInspect(liveVideo, true);
          ctx.triggerMainRescan();
          ctx.scanDomVideos();
          ctx.scanPerformanceResources();
          setTimeout(function () { doAttempt(false); }, 360);
        } else if (res && res.suggestRecord && liveVideo && liveVideo.isConnected) {
          setPillFeedback('未抓到直链，启动录制', 'recording', 1800, attemptTarget);
          const rec = ctx.startVideoRecording(liveVideo);
          if (!rec.ok) setPillFeedback(rec.message || '录制失败', 'error', 2600, attemptTarget);
        } else {
          setPillFeedback((res && res.message) || '请先播放视频', 'error', 2400, attemptTarget);
        }
      });
    };

    // Always force re-check the id first: sites reuse one <video> element across cards
    if (liveVideo && liveVideo.isConnected) {
      ctx.requestVideoInspect(liveVideo, true);
      setTimeout(function () { doAttempt(true); }, 100);
    } else {
      doAttempt(true);
    }
  }

  function applyPillVisual(display, top, right, cls, labelText, titleText) {
    if (!pillBtn) return;
    if (lastPillStyle.cls !== cls) {
      pillBtn.className = cls;
      lastPillStyle.cls = cls;
    }
    if (display !== 'none') {
      if (top && lastPillStyle.top !== top) {
        pillBtn.style.top = top;
        lastPillStyle.top = top;
      }
      if (right && lastPillStyle.right !== right) {
        pillBtn.style.right = right;
        lastPillStyle.right = right;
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
    ctx.pillVisible = display !== 'none';
  }

  function updateFloatingPillNow(geomOnly) {
    if (!ensureFloatingUi() || !pillBtn) return;

    if (isPointerOnPill && ctx.pillLock) {
      let cls = ctx.pillLock.pillClass || 'pill';
      let labelText = ctx.pillLock.labelText || '⬇ 下载视频';
      if (ctx.isRecording()) {
        const elapsed = Math.floor((Date.now() - ctx.getRecordStartTs()) / 1000);
        cls = 'pill recording';
        labelText = '停止保存 ' + S.formatDuration(elapsed || 1);
      } else if (ctx.pillLock.mode === 'video') {
        const pState = resolvePillStateForVideo(ctx.pillLock.videoEl, ctx.pillLock.matchedItem, ctx.pillLock.hint);
        if (pState) {
          cls = pState.cls;
          labelText = pState.text;
        }
      } else if (scopedPillState && scopedPillState.mode === 'images') {
        cls = 'pill' + (scopedPillState.kind ? ' ' + scopedPillState.kind : '');
        labelText = scopedPillState.text;
      }
      applyPillVisual('inline-flex', ctx.pillLock.top, ctx.pillLock.right, cls, labelText, ctx.pillLock.titleText || '');
      return;
    }

    if (geomOnly && ctx.pillLock && ctx.pillLock.mode === 'video' && ctx.pillLock.videoEl && ctx.pillLock.videoEl.isConnected && !ctx.isRecording() && !scopedPillState) {
      const rect = ctx.pillLock.videoEl.getBoundingClientRect();
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      if (rect.width < 120 || rect.height < 90 || rect.bottom < 40 || rect.top > vh - 40) {
        if (pillHideTimer) { clearTimeout(pillHideTimer); pillHideTimer = null; }
        ctx.pillLock = null;
        applyPillVisual('none', '', '', 'pill', '', '');
        return;
      }
      const topPx = Math.round(Math.max(8, Math.min(vh - 42, rect.top + 10))) + 'px';
      const rightPx = Math.round(Math.max(8, Math.min(vw - 135, vw - rect.right + 10))) + 'px';
      ctx.pillLock.top = topPx;
      ctx.pillLock.right = rightPx;
      applyPillVisual('inline-flex', topPx, rightPx, ctx.pillLock.pillClass, ctx.pillLock.labelText, ctx.pillLock.titleText);
      return;
    }

    const video = ctx.pickBestVideoElement();
    if (video) {
      const rect = video.getBoundingClientRect();
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      if (rect.width < 120 || rect.height < 90 || rect.bottom < 40 || rect.top > vh - 40) {
        if (!isPointerOnPill) {
          if (pillHideTimer) { clearTimeout(pillHideTimer); pillHideTimer = null; }
          ctx.pillLock = null;
          applyPillVisual('none', '', '', 'pill', '', '');
        }
        return;
      }

      if (pillHideTimer) {
        clearTimeout(pillHideTimer);
        pillHideTimer = null;
      }
      currentPillMode = 'video';
      const topPx = Math.round(Math.max(8, Math.min(vh - 42, rect.top + 10))) + 'px';
      const rightPx = Math.round(Math.max(8, Math.min(vw - 135, vw - rect.right + 10))) + 'px';

      let cls = 'pill';
      let labelText = '⬇ 下载视频';
      let titleText = '';
      const hint = (geomOnly && ctx.pillLock && ctx.pillLock.videoEl === video && ctx.pillLock.hint)
        ? ctx.pillLock.hint
        : ctx.getActiveVideoHintCached(video);
      let matchedItem = ctx.pillLock && ctx.pillLock.videoEl === video ? ctx.pillLock.matchedItem : null;
      if (!geomOnly || !matchedItem) {
        matchedItem = ctx.getCachedMatchForVideo(video);
      }

      const targetProgState = resolvePillStateForVideo(video, matchedItem, hint);
      if (ctx.isRecording()) {
        const elapsed = Math.floor((Date.now() - ctx.getRecordStartTs()) / 1000);
        cls = 'pill recording';
        labelText = '停止保存 ' + S.formatDuration(elapsed || 1);
      } else if (targetProgState) {
        cls = targetProgState.cls;
        labelText = targetProgState.text;
        const tipTitle = (matchedItem && matchedItem.title) || (video.dataset && video.dataset.vaTitle) || '';
        titleText = tipTitle ? (labelText + ' · ' + tipTitle) : labelText;
      } else if (geomOnly && ctx.pillLock && ctx.pillLock.videoEl === video && ctx.pillLock.mode === 'video') {
        cls = ctx.pillLock.pillClass;
        labelText = ctx.pillLock.labelText;
        titleText = ctx.pillLock.titleText;
      } else {
        const src = video.currentSrc || video.src || '';
        const mse = src.startsWith('blob:') ? ctx.mseInfoByBlob.get(src) : null;
        if (matchedItem && matchedItem.mediaType === 'dash') {
          labelText = '⬇ 合成下载 MP4';
        } else if (!matchedItem && !(/^https?:\/\//i.test(src)) && mse && mse.isSplitDash && !ctx.tabMediaCache.some(function (it) { return it.source === 'api'; })) {
          cls = 'pill recording';
          labelText = '录制保存';
        } else {
          labelText = '⬇ 下载视频';
        }
        const tipTitle = (matchedItem && matchedItem.title) || (video.dataset && video.dataset.vaTitle) || '';
        titleText = tipTitle ? ('下载：' + tipTitle) : '下载当前视频';
      }

      ctx.pillLock = {
        mode: 'video',
        videoEl: video,
        hint: hint,
        matchedItem: matchedItem,
        top: topPx,
        right: rightPx,
        labelText: labelText,
        pillClass: cls,
        titleText: titleText,
        lastSeenTs: Date.now()
      };
      applyPillVisual('inline-flex', topPx, rightPx, cls, labelText, titleText);
      return;
    }

    const imgCount = ctx.getPostImageCount();
    const viewer = imgCount > 0 ? pickImageViewerElement() : null;
    if (viewer) {
      if (pillHideTimer) { clearTimeout(pillHideTimer); pillHideTimer = null; }
      currentPillMode = 'images';
      const rect = viewer.getBoundingClientRect();
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const topPx = Math.round(Math.max(12, Math.min(vh - 46, rect.top + 12))) + 'px';
      const rightPx = Math.round(Math.max(12, Math.min(vw - 150, vw - rect.right + 12))) + 'px';
      let cls = 'pill images';
      let labelText = '⬇ 下载原图 (' + imgCount + '张)';
      if (scopedPillState && scopedPillState.mode === 'images') {
        cls = 'pill' + (scopedPillState.kind ? ' ' + scopedPillState.kind : '');
        labelText = scopedPillState.text;
      }
      ctx.pillLock = {
        mode: 'images',
        videoEl: null,
        hint: null,
        matchedItem: null,
        top: topPx,
        right: rightPx,
        labelText: labelText,
        pillClass: cls,
        titleText: labelText,
        lastSeenTs: Date.now()
      };
      applyPillVisual('inline-flex', topPx, rightPx, cls, labelText, labelText);
      return;
    }

    if (ctx.pillVisible && !geomOnly && ctx.pillLock && ctx.pillLock.mode === 'video') {
      if (!pillHideTimer) {
        pillHideTimer = setTimeout(function () {
          pillHideTimer = null;
          if (!isPointerOnPill && !ctx.pickBestVideoElement()) {
            ctx.pillLock = null;
            applyPillVisual('none', '', '', 'pill', '', '');
          }
        }, PILL_HIDE_GRACE_MS);
      }
      return;
    }

    if (!isPointerOnPill) {
      if (pillHideTimer) { clearTimeout(pillHideTimer); pillHideTimer = null; }
      ctx.pillLock = null;
      applyPillVisual('none', '', '', 'pill', '', '');
    }
  }

  function schedulePillUpdate(geomOnly) {
    if (geomOnly && !ctx.pillVisible) return;
    if (!geomOnly) pillGeomOnly = false;
    if (pillRafId) return;
    pillRafId = requestAnimationFrame(function () {
      const g = pillGeomOnly;
      pillRafId = 0;
      pillGeomOnly = true;
      updateFloatingPillNow(g);
    });
  }

  function applyDrawerRowProgress(entry, prog) {
    if (!entry) return;
    const status = prog && prog.status;
    const isDownloading = status === 'downloading';
    entry.btn.disabled = isDownloading;
    entry.btn.className = 'd-btn' + (status === 'complete' ? ' done' : '');
    if (isDownloading) {
      entry.btn.textContent = (prog.percent || 0) + '%';
    } else if (status === 'complete') {
      entry.btn.textContent = '已保存';
    } else if (status === 'error') {
      entry.btn.textContent = '重试';
    } else {
      entry.btn.textContent = entry.defaultLabel;
    }
    entry.cancelBtn.hidden = !isDownloading;
    entry.cancelBtn.dataset.downloadId = (prog && prog.downloadId) || '';

    if (isDownloading) {
      const sp = prog.speed > 0 && S.formatSpeed ? S.formatSpeed(prog.speed) : '';
      let txt = prog.message || ('下载中 ' + (prog.percent || 0) + '%');
      if (sp && !/\/s/i.test(txt)) txt += ' · ' + sp;
      entry.metaEl.textContent = txt;
    } else if (status === 'error') {
      entry.metaEl.textContent = prog.message || '下载失败';
    } else if (status === 'cancelled') {
      entry.metaEl.textContent = '已取消 · ' + entry.baseMeta;
    } else {
      entry.metaEl.textContent = entry.baseMeta;
    }
  }

  function updateDrawerItemProgress(prog) {
    if (!prog || !prog.itemId) return;
    const entry = drawerRowMap.get(prog.itemId);
    if (entry) applyDrawerRowProgress(entry, prog);
  }

  function buildDrawerItemRow(item, isPinned) {
    const row = document.createElement('div');
    row.className = 'd-item' + (isPinned ? ' pinned' : '');

    const thumb = document.createElement('div');
    thumb.className = 'd-thumb';
    if (item.cover && /^https?:\/\//i.test(item.cover)) {
      const img = document.createElement('img');
      img.loading = 'lazy';
      img.decoding = 'async';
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
    const displayTitle = S.formatItemDisplayTitle(item);
    title.textContent = displayTitle;
    title.title = displayTitle;

    const meta = document.createElement('div');
    meta.className = 'd-meta';
    const parts = [];
    if (item.author) parts.push(item.author);
    if (item.duration) parts.push(S.formatDuration(item.duration));
    parts.push(S.formatItemBadgeLabel(item).text);
    if (item.codec) parts.push(item.codec);
    if (item.quality) parts.push(item.quality);
    if (item.size) parts.push(S.formatBytes(item.size));
    const baseMeta = parts.join(' · ');
    meta.textContent = baseMeta;

    info.appendChild(title);
    info.appendChild(meta);

    const actions = document.createElement('div');
    actions.className = 'd-actions';

    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'd-cancel';
    cancelBtn.textContent = '取消';
    cancelBtn.hidden = true;
    cancelBtn.addEventListener('click', function () {
      const dlId = cancelBtn.dataset.downloadId || '';
      ctx.safeSendMessage({ action: ACTIONS.CANCEL_DOWNLOAD, downloadId: dlId, itemId: item.id });
    });

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'd-btn';
    const defaultLabel = item.mediaType === 'dash' ? '合成下载' : (item.mediaType === 'image' ? '下原图' : '下载');
    btn.textContent = defaultLabel;
    btn.addEventListener('click', function () {
      if (btn.disabled) return;
      btn.disabled = true;
      btn.textContent = '开始...';
      ctx.safeSendMessage({ action: ACTIONS.DOWNLOAD_ITEM, itemId: item.id }, function (res) {
        if (!res || !res.ok) {
          btn.disabled = false;
          btn.textContent = '重试';
        }
      });
    });

    actions.appendChild(cancelBtn);
    actions.appendChild(btn);

    row.appendChild(thumb);
    row.appendChild(info);
    row.appendChild(actions);

    const entry = { btn: btn, cancelBtn: cancelBtn, metaEl: meta, baseMeta: baseMeta, defaultLabel: defaultLabel };
    drawerRowMap.set(item.id, entry);
    if (ctx.progressByItemId && ctx.progressByItemId[item.id]) {
      applyDrawerRowProgress(entry, ctx.progressByItemId[item.id]);
    }
    return row;
  }

  function scheduleDrawerRender() {
    if (drawerRenderTimer) return;
    drawerRenderTimer = setTimeout(function () {
      drawerRenderTimer = null;
      if (drawerOpen) renderDrawerList();
    }, DRAWER_RENDER_INTERVAL_MS);
  }

  function renderDrawerList() {
    if (drawerRenderTimer) {
      clearTimeout(drawerRenderTimer);
      drawerRenderTimer = null;
    }
    if (!drawerListEl) return;
    drawerRowMap.clear();
    drawerListEl.textContent = '';
    const nonAudio = ctx.tabMediaCache.filter(function (it) { return it.mediaType !== 'audio'; });
    if (drawerTitleEl) drawerTitleEl.textContent = '视频助手 · 已捕获 ' + nonAudio.length;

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

    const imgCount = ctx.getPostImageCount();
    if (imgCount > 0 && drawerFilter !== 'video') {
      const batchImgBtn = document.createElement('button');
      batchImgBtn.type = 'button';
      batchImgBtn.className = 'd-batch-img';
      batchImgBtn.textContent = '⬇ 一键下载全部原图 (' + imgCount + '张)';
      batchImgBtn.addEventListener('click', function () {
        batchImgBtn.textContent = '正在加入队列...';
        ctx.downloadPostImages(function (res) {
          batchImgBtn.textContent = res && res.ok ? ('✓ 已加入 ' + res.queued + ' 张原图') : '重试下载原图';
          setTimeout(function () { batchImgBtn.textContent = '⬇ 一键下载全部原图 (' + imgCount + '张)'; }, 2000);
        });
      });
      drawerListEl.appendChild(batchImgBtn);
    }

    const activeVideoEl = ctx.activeHoverVideo || ctx.pickBestVideoElement();
    const pinnedItem = !q && drawerFilter !== 'image' ? ctx.findMatchingCachedItemForVideo(activeVideoEl) : null;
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
    const count = ctx.tabMediaCache.filter(function (it) { return it.mediaType !== 'audio'; }).length;
    if (count > 0 && !drawerOpen) {
      badgeCountEl.textContent = String(count);
      if (handleCountEl) handleCountEl.textContent = count > 99 ? '99+' : String(count);
      if (edgeHandleBtn) edgeHandleBtn.title = '展开视频助手（已捕获 ' + count + '）';
      badgeWrap.style.display = 'flex';
    } else {
      badgeWrap.style.display = 'none';
      if (count === 0 && drawerOpen && drawerEl) {
        drawerOpen = false;
        drawerEl.classList.remove('open');
      }
    }
    if (drawerOpen) scheduleDrawerRender();
  }

  function toggleDrawer() {
    if (!ensureFloatingUi()) return;
    const el = ensureDrawerUi();
    if (!el) return;
    drawerOpen = !drawerOpen;
    if (drawerOpen) {
      ctx.requestVideoInspect(ctx.activeHoverVideo || ctx.pickBestVideoElement());
      ctx.safeSendMessage({ action: ACTIONS.GET_TAB_MEDIA }, function (res) {
        if (res && Array.isArray(res.items)) {
          ctx.tabMediaCache = res.items;
          ctx.tabMediaVersion++;
        }
        renderDrawerList();
      });
      el.classList.add('open');
    } else {
      el.classList.remove('open');
    }
    updateEdgeBadge();
  }

  ctx.ensureFloatingUi = ensureFloatingUi;
  ctx.removeFloatingUi = removeFloatingUi;
  ctx.updateFloatingPill = function () { schedulePillUpdate(false); };
  ctx.schedulePillUpdate = schedulePillUpdate;
  ctx.updateEdgeBadge = updateEdgeBadge;
  ctx.setPillFeedback = setPillFeedback;
  ctx.renderDrawerList = renderDrawerList;
  ctx.scheduleDrawerRender = scheduleDrawerRender;
  ctx.updateDrawerItemProgress = updateDrawerItemProgress;
  ctx.isDrawerOpen = function () { return drawerOpen; };
})();
