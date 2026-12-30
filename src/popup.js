(function () {
  'use strict';

  const S = globalThis.DyCompassShared;

  const state = {
    tabId: null,
    tabUrl: '',
    siteLabel: '检测中',
    isSupported: false,
    items: [],
    activeVideo: null,
    settings: Object.assign({}, S.DEFAULT_SETTINGS),
    selectedIds: new Set(),
    progressByItemId: {},
    category: 'all',
    search: '',
    isRecording: false,
    recordElapsed: 0
  };

  const els = {
    siteDot: document.getElementById('siteDot'),
    siteLabel: document.getElementById('siteLabel'),
    btnRefresh: document.getElementById('btnRefresh'),
    btnClear: document.getElementById('btnClear'),
    btnSettings: document.getElementById('btnSettings'),
    mainView: document.getElementById('mainView'),
    settingsView: document.getElementById('settingsView'),
    btnBackMain: document.getElementById('btnBackMain'),
    categoryTabs: document.getElementById('categoryTabs'),
    cntAll: document.getElementById('cntAll'),
    cntVideo: document.getElementById('cntVideo'),
    cntM3u8: document.getElementById('cntM3u8'),
    cntImage: document.getElementById('cntImage'),
    searchInput: document.getElementById('searchInput'),
    chkSelectAll: document.getElementById('chkSelectAll'),
    btnDownloadAllImages: document.getElementById('btnDownloadAllImages'),
    btnBatchDownload: document.getElementById('btnBatchDownload'),
    toastBar: document.getElementById('toastBar'),
    mediaList: document.getElementById('mediaList'),
    btnRecord: document.getElementById('btnRecord'),
    recordBtnText: document.getElementById('recordBtnText'),
    setFolderName: document.getElementById('setFolderName'),
    setDateSubfolder: document.getElementById('setDateSubfolder'),
    setFilenameTemplate: document.getElementById('setFilenameTemplate'),
    setPreferH264: document.getElementById('setPreferH264'),
    setConvertWebpToPng: document.getElementById('setConvertWebpToPng'),
    setFloatingEnabled: document.getElementById('setFloatingEnabled'),
    setUniversalSniff: document.getElementById('setUniversalSniff'),
    setMinSizeKB: document.getElementById('setMinSizeKB'),
    btnSaveSettings: document.getElementById('btnSaveSettings'),
    saveHint: document.getElementById('saveHint')
  };

  let toastTimer = null;

  function showToast(text, isError) {
    if (toastTimer) clearTimeout(toastTimer);
    els.toastBar.textContent = text;
    els.toastBar.className = 'toast' + (isError ? ' error' : '');
    els.toastBar.hidden = false;
    toastTimer = setTimeout(function () {
      els.toastBar.hidden = true;
    }, 2800);
  }

  function sendMsg(msg) {
    return new Promise(function (resolve) {
      chrome.runtime.sendMessage(msg, function (res) {
        if (chrome.runtime.lastError) {
          resolve(null);
          return;
        }
        resolve(res);
      });
    });
  }


  function isItemActive(item) {
    const av = state.activeVideo;
    if (!av || !item) return false;
    if (item.mediaType === 'image' || item.mediaType === 'audio') return false;
    if (S.itemHasId(item, av.awemeId) || S.itemHasId(item, av.currentNoteId)) return true;
    // Both ids known but different: another video, whatever its title says
    if (item.awemeId && (av.awemeId || av.currentNoteId)) return false;
    return S.titlesMatch(av.title, item.title || item.hintTitle || '');
  }

  function getPostImages() {
    const av = state.activeVideo || {};
    return S.selectPostImages(state.items, [S.getRouteEntityId(S.getRouteKey(state.tabUrl)), av.awemeId]);
  }

  function getVisibleItems() {
    const q = state.search.trim().toLowerCase();
    const filtered = state.items.filter(function (it) {
      if (it.mediaType === 'audio') return false;
      if (state.category === 'video' && it.mediaType !== 'video' && it.mediaType !== 'dash') return false;
      if (state.category === 'm3u8' && it.mediaType !== 'm3u8') return false;
      if (state.category === 'image' && it.mediaType !== 'image') return false;
      if (q) {
        const hay = [it.title, it.hintTitle, it.author, it.quality, it.codec, it.url, it.awemeId].join(' ').toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    if (state.activeVideo && !q && state.category !== 'image') {
      const activeList = [];
      const restList = [];
      filtered.forEach(function (it) {
        if (isItemActive(it)) activeList.push(it);
        else restList.push(it);
      });
      if (activeList.length) return activeList.concat(restList);
    }
    return filtered;
  }

  function updateHeader() {
    els.siteDot.className = 'site-dot';
    if (state.isSupported) {
      els.siteDot.classList.add('online');
      els.siteLabel.textContent = state.siteLabel + '已连接';
    } else if (state.settings.universalSniff) {
      els.siteDot.classList.add('universal');
      els.siteLabel.textContent = '全网嗅探已开启';
    } else {
      els.siteLabel.textContent = state.siteLabel + '（支持抖音/罗盘/小红书/B站）';
    }
  }

  function updateCounts() {
    const nonAudio = state.items.filter(function (it) { return it.mediaType !== 'audio'; });
    const videos = nonAudio.filter(function (it) { return it.mediaType === 'video' || it.mediaType === 'dash'; }).length;
    const m3u8 = nonAudio.filter(function (it) { return it.mediaType === 'm3u8'; }).length;
    const images = nonAudio.filter(function (it) { return it.mediaType === 'image'; });
    const imgBtnCount = getPostImages().length;

    els.cntAll.textContent = String(nonAudio.length);
    els.cntVideo.textContent = String(videos);
    els.cntM3u8.textContent = String(m3u8);
    els.cntImage.textContent = String(images.length);

    if (imgBtnCount > 0) {
      els.btnDownloadAllImages.hidden = false;
      els.btnDownloadAllImages.textContent = '一键下原图 (' + imgBtnCount + ')';
    } else {
      els.btnDownloadAllImages.hidden = true;
    }
  }

  function updateBatchUi(visibleItems) {
    const validIds = new Set(visibleItems.map(function (it) { return it.id; }));
    let selCount = 0;
    state.selectedIds.forEach(function (id) {
      if (validIds.has(id)) selCount++;
    });
    els.btnBatchDownload.textContent = '批量下载 (' + selCount + ')';
    els.btnBatchDownload.disabled = selCount === 0;
    els.chkSelectAll.checked = visibleItems.length > 0 && selCount === visibleItems.length;
  }

  function makeBadge(text, cls) {
    const span = document.createElement('span');
    span.className = 'badge' + (cls ? ' ' + cls : '');
    span.textContent = text;
    return span;
  }

  function renderEmptyState() {
    const wrap = document.createElement('div');
    wrap.className = 'empty-state';

    const icon = document.createElement('div');
    icon.className = 'empty-icon';
    icon.textContent = '🧭';

    const title = document.createElement('div');
    title.className = 'empty-title';
    title.textContent = '暂未检测到可下载的视频或原图';

    const desc = document.createElement('div');
    desc.className = 'empty-desc';
    desc.textContent = '在抖音 / 抖音罗盘 / 小红书 / B站打开笔记、图文动态或点击播放视频，插件会自动秒抓无水印片源与原图；如遇加密流可使用底部「录制当前播放视频」。';

    wrap.appendChild(icon);
    wrap.appendChild(title);
    wrap.appendChild(desc);
    return wrap;
  }

  function renderCard(item) {
    const activeMatch = isItemActive(item);
    const card = document.createElement('div');
    card.className = 'card' + (activeMatch ? ' is-active' : '');

    const top = document.createElement('div');
    top.className = 'card-top';

    const chk = document.createElement('input');
    chk.type = 'checkbox';
    chk.className = 'card-check';
    chk.checked = state.selectedIds.has(item.id);
    chk.addEventListener('change', function () {
      if (chk.checked) state.selectedIds.add(item.id);
      else state.selectedIds.delete(item.id);
      updateBatchUi(getVisibleItems());
    });

    const thumb = document.createElement('div');
    thumb.className = 'thumb';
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

    const body = document.createElement('div');
    body.className = 'card-body';

    const title = document.createElement('div');
    title.className = 'card-title';
    const baseTitle = item.title || item.hintTitle || (item.siteLabel || '素材') + (item.awemeId ? ' #' + String(item.awemeId).slice(-6) : '');
    const displayTitle = (item.mediaType === 'image' && !item.isCover && typeof item.imageIndex === 'number')
      ? baseTitle + ' [图' + (item.imageIndex + 1) + ']'
      : baseTitle;
    title.textContent = displayTitle;
    title.title = displayTitle;
    body.appendChild(title);

    if (item.author) {
      const author = document.createElement('div');
      author.className = 'card-author';
      author.textContent = '作者：' + item.author;
      body.appendChild(author);
    }

    const badges = document.createElement('div');
    badges.className = 'badges';
    if (activeMatch) {
      badges.appendChild(makeBadge('当前视频', 'current'));
    }
    if (item.mediaType === 'dash') {
      const dashLabel = item.platform === 'bilibili' ? 'B站合成MP4' : (item.platform === 'douyin' ? '抖音合成MP4' : '音画合成MP4');
      badges.appendChild(makeBadge(dashLabel, 'dash'));
    } else if (item.isLivePhoto) {
      badges.appendChild(makeBadge('实况图', 'live'));
    } else if (item.mediaType === 'image') {
      badges.appendChild(makeBadge(item.isCover ? '原图封面' : '原图', 'orig'));
    } else if (item.platform === 'xhs' && item.source === 'api') {
      badges.appendChild(makeBadge('小红书无水印', 'xhs'));
    } else if (item.source === 'api') {
      badges.appendChild(makeBadge('API无水印', 'api'));
    } else if (item.mediaType === 'm3u8') {
      badges.appendChild(makeBadge('HLS流', 'm3u8'));
    } else if (item.source === 'dom') {
      badges.appendChild(makeBadge('页面直链', ''));
    } else {
      badges.appendChild(makeBadge('网络嗅探', ''));
    }

    if (item.quality) badges.appendChild(makeBadge(item.quality, 'quality'));
    if (item.codec) badges.appendChild(makeBadge(item.codec, 'codec'));
    if (item.splitDashWarning) badges.appendChild(makeBadge('音画分离提示', 'warn'));
    if (item.expiresAt && item.expiresAt < Date.now()) badges.appendChild(makeBadge('可能已过期', 'expired'));
    body.appendChild(badges);

    const meta = document.createElement('div');
    meta.className = 'card-meta';
    const metaParts = [];
    if (item.width && item.height) metaParts.push(item.width + '×' + item.height);
    if (item.duration) metaParts.push(S.formatDuration(item.duration));
    if (item.size) metaParts.push(S.formatBytes(item.size));
    if (item.ts) metaParts.push(S.formatTimeAgo(item.ts));
    if (metaParts.length) {
      meta.textContent = metaParts.join(' · ');
      body.appendChild(meta);
    }

    top.appendChild(chk);
    top.appendChild(thumb);
    top.appendChild(body);
    card.appendChild(top);

    const prog = state.progressByItemId[item.id];
    card.dataset.status = (prog && prog.status) || '';
    if (prog && (prog.status === 'downloading' || prog.status === 'error' || prog.status === 'complete')) {
      const pw = document.createElement('div');
      pw.className = 'progress-wrap';
      const pb = document.createElement('div');
      pb.className = 'progress-bar';
      const fill = document.createElement('div');
      fill.className = 'progress-fill' + (prog.status === 'error' ? ' error' : '');
      fill.style.width = (prog.status === 'complete' ? 100 : (prog.percent || 5)) + '%';
      pb.appendChild(fill);
      const pt = document.createElement('div');
      pt.className = 'progress-text' + (prog.status === 'error' ? ' error' : '');
      pt.textContent = prog.message || (prog.status === 'complete' ? '已保存' : ('下载中 ' + (prog.percent || 0) + '%'));
      pw.appendChild(pb);
      pw.appendChild(pt);
      card.appendChild(pw);
    }

    const actions = document.createElement('div');
    actions.className = 'card-actions';

    const btnCopy = document.createElement('button');
    btnCopy.type = 'button';
    btnCopy.className = 'btn-copy';
    btnCopy.textContent = '复制链接';
    btnCopy.addEventListener('click', function () {
      const u = (item.mediaType === 'dash' || state.settings.preferH264 || !item.altUrl) ? item.url : item.altUrl;
      navigator.clipboard.writeText(u).then(function () {
        showToast('已复制直链地址', false);
      }).catch(function () {
        showToast('复制失败，请手动重试', true);
      });
    });

    const btnDl = document.createElement('button');
    btnDl.type = 'button';
    btnDl.className = 'btn-dl' + (prog && prog.status === 'complete' ? ' done' : '');
    btnDl.textContent = prog && prog.status === 'complete'
      ? '已保存 · 再下'
      : (prog && prog.status === 'downloading' ? '下载中...' : (item.mediaType === 'dash' ? '合成下载' : (item.mediaType === 'image' ? '下载原图' : '下载')));
    btnDl.addEventListener('click', function () {
      sendMsg({ action: 'DOWNLOAD_ITEM', itemId: item.id, tabId: state.tabId }).then(function (res) {
        if (!res || !res.ok) {
          showToast((res && res.message) || '启动下载失败', true);
        }
      });
    });

    actions.appendChild(btnCopy);
    actions.appendChild(btnDl);
    card.appendChild(actions);

    return card;
  }

  const RENDER_INTERVAL_MS = 250;
  let renderTimer = null;
  const cardById = new Map();

  function scheduleRender() {
    if (renderTimer) return;
    renderTimer = setTimeout(render, RENDER_INTERVAL_MS);
  }

  // Refresh one card in place instead of rebuilding the whole list
  function refreshCard(itemId) {
    const oldCard = cardById.get(itemId);
    const item = oldCard && state.items.find(function (it) { return it.id === itemId; });
    if (!item) return;
    const prog = state.progressByItemId[itemId];
    const fill = oldCard.querySelector('.progress-fill');
    const text = oldCard.querySelector('.progress-text');
    if (prog && prog.status === 'downloading' && oldCard.dataset.status === 'downloading' && fill && text) {
      fill.style.width = (prog.percent || 5) + '%';
      text.textContent = prog.message || ('下载中 ' + (prog.percent || 0) + '%');
      return;
    }
    const card = renderCard(item);
    cardById.set(itemId, card);
    oldCard.replaceWith(card);
  }

  function render() {
    if (renderTimer) {
      clearTimeout(renderTimer);
      renderTimer = null;
    }
    cardById.clear();
    updateHeader();
    updateCounts();
    const visible = getVisibleItems();
    updateBatchUi(visible);
    els.mediaList.textContent = '';

    if (!visible.length) {
      els.mediaList.appendChild(renderEmptyState());
      return;
    }

    const frag = document.createDocumentFragment();
    visible.forEach(function (item) {
      const card = renderCard(item);
      cardById.set(item.id, card);
      frag.appendChild(card);
    });
    els.mediaList.appendChild(frag);
  }

  function syncRecordButton() {
    if (state.isRecording) {
      els.btnRecord.classList.add('recording');
      els.recordBtnText.textContent = '停止并保存录制（' + S.formatDuration(state.recordElapsed || 1) + '）';
    } else {
      els.btnRecord.classList.remove('recording');
      els.recordBtnText.textContent = '录制当前播放视频（含声音）';
    }
  }

  function loadSettingsIntoForm(cfg) {
    els.setFolderName.value = cfg.folderName || '视频助手';
    els.setDateSubfolder.checked = !!cfg.useDateSubfolder;
    els.setFilenameTemplate.value = cfg.filenameTemplate || 'author_title';
    els.setPreferH264.checked = cfg.preferH264 !== false;
    els.setConvertWebpToPng.checked = cfg.convertWebpToPng !== false;
    els.setFloatingEnabled.checked = cfg.floatingButtonEnabled !== false && cfg.floatingButtonMode !== 'off';
    els.setUniversalSniff.checked = !!cfg.universalSniff;
    els.setMinSizeKB.value = String(cfg.minVideoSizeKB != null ? cfg.minVideoSizeKB : 100);
  }

  function refreshData() {
    sendMsg({ action: 'GET_TAB_MEDIA' }).then(function (res) {
      if (!res || !res.ok) return;
      state.tabId = res.tabId;
      state.tabUrl = res.tabUrl || '';
      state.siteLabel = res.siteLabel || '未知页面';
      state.isSupported = !!res.isSupported;
      state.items = Array.isArray(res.items) ? res.items : [];
      state.activeVideo = res.activeVideo || null;
      state.settings = Object.assign({}, S.DEFAULT_SETTINGS, res.settings || {});

      if (res.activeDownloads && typeof res.activeDownloads === 'object') {
        Object.keys(res.activeDownloads).forEach(function (dlId) {
          const p = res.activeDownloads[dlId];
          if (p && p.itemId) state.progressByItemId[p.itemId] = p;
        });
      }

      loadSettingsIntoForm(state.settings);
      render();

      if (state.tabId) {
        chrome.tabs.sendMessage(state.tabId, { action: 'GET_ACTIVE_VIDEO_CONTEXT' }, function (ctx) {
          if (chrome.runtime.lastError || !ctx || !ctx.activeVideo) return;
          if (ctx.activeVideo.awemeId || ctx.activeVideo.currentNoteId || ctx.activeVideo.title) {
            state.activeVideo = ctx.activeVideo;
            render();
          }
        });
        chrome.tabs.sendMessage(state.tabId, { action: 'GET_RECORD_STATE' }, function (rec) {
          if (chrome.runtime.lastError || !rec) return;
          state.isRecording = !!rec.recording;
          state.recordElapsed = rec.elapsed || 0;
          syncRecordButton();
        });
      }
    });
  }

  els.categoryTabs.addEventListener('click', function (e) {
    const btn = e.target.closest('.tab');
    if (!btn) return;
    state.category = btn.getAttribute('data-cat') || 'all';
    els.categoryTabs.querySelectorAll('.tab').forEach(function (t) { t.classList.remove('active'); });
    btn.classList.add('active');
    render();
  });

  els.searchInput.addEventListener('input', function () {
    state.search = els.searchInput.value || '';
    render();
  });

  els.chkSelectAll.addEventListener('change', function () {
    const visible = getVisibleItems();
    if (els.chkSelectAll.checked) {
      visible.forEach(function (it) { state.selectedIds.add(it.id); });
    } else {
      visible.forEach(function (it) { state.selectedIds.delete(it.id); });
    }
    render();
  });

  els.btnDownloadAllImages.addEventListener('click', function () {
    const ids = getPostImages().map(function (it) { return it.id; });
    sendMsg({ action: 'DOWNLOAD_ALL_IMAGES', tabId: state.tabId, itemIds: ids }).then(function (res) {
      if (res && res.ok) {
        showToast('已加入 ' + res.queued + ' 张原图到下载队列', false);
      } else {
        showToast((res && res.message) || '当前页未检测到原图', true);
      }
    });
  });

  els.btnBatchDownload.addEventListener('click', function () {
    const visibleIds = new Set(getVisibleItems().map(function (it) { return it.id; }));
    const ids = Array.from(state.selectedIds).filter(function (id) { return visibleIds.has(id); });
    if (!ids.length) return;
    sendMsg({ action: 'BATCH_DOWNLOAD', tabId: state.tabId, itemIds: ids }).then(function (res) {
      if (res && res.ok) {
        showToast('已加入 ' + res.queued + ' 个任务到下载队列', false);
      } else {
        showToast('批量下载启动失败', true);
      }
    });
  });

  els.btnRefresh.addEventListener('click', function () {
    if (state.tabId) {
      chrome.tabs.sendMessage(state.tabId, { action: 'SCAN_DOM_NOW' }, function () {
        void chrome.runtime.lastError;
        setTimeout(refreshData, 250);
      });
    } else {
      refreshData();
    }
    showToast('已重新扫描当前页面视频与原图', false);
  });

  els.btnClear.addEventListener('click', function () {
    if (!state.tabId) return;
    sendMsg({ action: 'CLEAR_TAB_MEDIA', tabId: state.tabId }).then(function () {
      state.items = [];
      state.selectedIds.clear();
      render();
      showToast('已清空当前页列表', false);
    });
  });

  els.btnSettings.addEventListener('click', function () {
    const showSettings = els.settingsView.hidden;
    els.settingsView.hidden = !showSettings;
    els.mainView.hidden = showSettings;
    els.saveHint.hidden = true;
  });

  els.btnBackMain.addEventListener('click', function () {
    els.settingsView.hidden = true;
    els.mainView.hidden = false;
  });

  els.btnSaveSettings.addEventListener('click', function () {
    const nextSettings = {
      folderName: els.setFolderName.value.trim() || '视频助手',
      useDateSubfolder: els.setDateSubfolder.checked,
      filenameTemplate: els.setFilenameTemplate.value || 'author_title',
      preferH264: els.setPreferH264.checked,
      convertWebpToPng: els.setConvertWebpToPng.checked,
      floatingButtonEnabled: els.setFloatingEnabled.checked,
      floatingButtonMode: undefined,
      universalSniff: els.setUniversalSniff.checked,
      minVideoSizeKB: S.parseMinSizeKB(els.setMinSizeKB.value)
    };
    sendMsg({ action: 'SAVE_SETTINGS', settings: nextSettings }).then(function (res) {
      if (res && res.ok) {
        state.settings = res.settings;
        els.saveHint.hidden = false;
        updateHeader();
        setTimeout(function () { els.saveHint.hidden = true; }, 2200);
      }
    });
  });

  els.btnRecord.addEventListener('click', function () {
    if (state.isRecording) {
      sendMsg({ action: 'STOP_RECORD', tabId: state.tabId }).then(function (res) {
        if (res && res.ok) showToast('正在导出录制视频...', false);
      });
      return;
    }
    sendMsg({ action: 'TRIGGER_RECORD', tabId: state.tabId }).then(function (res) {
      if (res && res.ok) {
        state.isRecording = true;
        state.recordElapsed = 0;
        syncRecordButton();
        showToast('已开始录制，视频播完自动保存或再点一次停止', false);
      } else {
        showToast((res && res.message) || '启动录制失败，请先点击播放视频', true);
      }
    });
  });

  chrome.runtime.onMessage.addListener(function (msg) {
    if (!msg || !msg.action) return;
    if (msg.action === 'TAB_MEDIA_UPDATED' && msg.tabId === state.tabId) {
      state.items = Array.isArray(msg.items) ? msg.items : [];
      if (msg.activeVideo !== undefined) state.activeVideo = msg.activeVideo;
      scheduleRender();
    } else if (msg.action === 'ACTIVE_VIDEO_UPDATED' && msg.tabId === state.tabId) {
      state.activeVideo = msg.activeVideo || null;
      scheduleRender();
    } else if (msg.action === 'DOWNLOAD_PROGRESS' && msg.itemId) {
      state.progressByItemId[msg.itemId] = msg;
      refreshCard(msg.itemId);
    } else if (msg.action === 'RECORD_STATE' && msg.state) {
      state.isRecording = !!msg.state.recording;
      state.recordElapsed = msg.state.elapsed || 0;
      syncRecordButton();
      if (msg.state.saved) {
        showToast('录制已保存：' + (msg.state.filename || ''), false);
      }
    }
  });

  refreshData();
})();
