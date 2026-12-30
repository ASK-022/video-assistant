import {
  S,
  ACTIONS,
  MAX_HINTS_PER_TAB,
  state,
  makeId,
  ensureHydrated,
  getSettings,
  saveSettings,
  schedulePersist,
  persistDownloadStateNow,
  notifyMediaListCleared,
  notifyTabMediaUpdated,
  notifyActiveVideoUpdated,
  broadcastDownloadProgress,
  enrichItemWithHints,
  addOrMergeMedia,
  findItemById
} from './store.js';
import {
  setDnrRefererRules,
  revokeOffscreenAsset,
  cleanupDownloadResources,
  cancelDownload,
  startDownloadForItem,
  processBatchQueue
} from './downloader.js';

const CONTENT_SCRIPT_FILES = [
  'src/shared.js',
  'src/content/core.js',
  'src/content/recorder.js',
  'src/content/floating-ui.js'
];

function handleRecordCommand(msg, sendResponse) {
  const targetAction = msg.action === ACTIONS.TRIGGER_RECORD ? ACTIONS.START_VIDEO_RECORD : ACTIONS.STOP_VIDEO_RECORD;
  const sendToTab = function (tabId) {
    chrome.tabs.sendMessage(tabId, { action: targetAction }, function (res) {
      if (chrome.runtime.lastError) {
        if (msg.action === ACTIONS.TRIGGER_RECORD) {
          chrome.scripting.executeScript(
            { target: { tabId: tabId, allFrames: false }, files: CONTENT_SCRIPT_FILES },
            function () {
              if (chrome.runtime.lastError) {
                sendResponse({ ok: false, message: '当前页面不允许注入录制脚本' });
                return;
              }
              setTimeout(function () {
                chrome.tabs.sendMessage(tabId, { action: targetAction }, function (res2) {
                  sendResponse(res2 || { ok: false, message: '录制启动失败' });
                });
              }, 150);
            }
          );
        } else {
          sendResponse({ ok: false, message: '未找到正在录制的标签页' });
        }
        return;
      }
      sendResponse(res || { ok: false });
    });
  };

  if (msg.tabId) {
    sendToTab(msg.tabId);
  } else {
    chrome.tabs.query({ active: true, currentWindow: true }, function (tabs) {
      if (tabs && tabs[0] && tabs[0].id) sendToTab(tabs[0].id);
      else sendResponse({ ok: false, message: '未找到当前标签页' });
    });
  }
  return true;
}

const ACTION_HANDLERS = {
  [ACTIONS.OFFSCREEN_UPDATE_REFERER]: function (msg, sender, sendResponse) {
    const meta = state.downloadRuleMap.get(msg.downloadId);
    if (!meta) {
      sendResponse({ ok: false });
      return false;
    }
    setDnrRefererRules(meta, msg.referer || '')
      .then(function () { sendResponse({ ok: true }); })
      .catch(function () { sendResponse({ ok: false }); });
    return true;
  },

  [ACTIONS.OFFSCREEN_PROGRESS]: function (msg, sender, sendResponse) {
    broadcastDownloadProgress({
      downloadId: msg.downloadId,
      itemId: msg.itemId,
      tabId: msg.tabId,
      status: 'downloading',
      percent: msg.percent || 0,
      loaded: msg.loaded || 0,
      total: msg.total || 0,
      speed: msg.speed || 0,
      message: msg.message || ''
    });
    sendResponse({ ok: true });
    return false;
  },

  [ACTIONS.OFFSCREEN_BLOB_READY]: function (msg, sender, sendResponse) {
    const meta = state.downloadRuleMap.get(msg.downloadId);
    chrome.downloads.download(
      {
        url: msg.blobUrl,
        filename: msg.filename,
        saveAs: false,
        conflictAction: 'uniquify'
      },
      function (chromeDownloadId) {
        if (chrome.runtime.lastError || !chromeDownloadId) {
          revokeOffscreenAsset(msg.blobUrl, msg.opfsFileName);
          cleanupDownloadResources(msg.downloadId);
          broadcastDownloadProgress({
            downloadId: msg.downloadId,
            itemId: msg.itemId,
            tabId: msg.tabId,
            status: 'error',
            percent: 0,
            speed: 0,
            message: (chrome.runtime.lastError && chrome.runtime.lastError.message) || '保存文件失败'
          });
          return;
        }
        state.chromeDownloadMap.set(chromeDownloadId, {
          downloadId: msg.downloadId,
          itemId: msg.itemId,
          tabId: msg.tabId,
          blobUrl: msg.blobUrl || '',
          opfsFileName: msg.opfsFileName || '',
          ruleId: meta ? (meta.ruleId || 0) : 0,
          ruleIds: meta && Array.isArray(meta.ruleIds) ? meta.ruleIds : (meta && meta.ruleId ? [meta.ruleId] : [])
        });
        persistDownloadStateNow();
      }
    );
    sendResponse({ ok: true });
    return false;
  },

  [ACTIONS.OFFSCREEN_FALLBACK_DIRECT]: function (msg, sender, sendResponse) {
    const meta = state.downloadRuleMap.get(msg.downloadId);
    chrome.downloads.download(
      {
        url: msg.url,
        filename: msg.filename,
        saveAs: false,
        conflictAction: 'uniquify'
      },
      function (chromeDownloadId) {
        if (chrome.runtime.lastError || !chromeDownloadId) {
          cleanupDownloadResources(msg.downloadId);
          broadcastDownloadProgress({
            downloadId: msg.downloadId,
            itemId: msg.itemId,
            tabId: msg.tabId,
            status: 'error',
            percent: 0,
            speed: 0,
            message: '大文件直链下载失败'
          });
          return;
        }
        state.chromeDownloadMap.set(chromeDownloadId, {
          downloadId: msg.downloadId,
          itemId: msg.itemId,
          tabId: msg.tabId,
          blobUrl: '',
          opfsFileName: '',
          ruleId: meta ? (meta.ruleId || 0) : 0,
          ruleIds: meta && Array.isArray(meta.ruleIds) ? meta.ruleIds : (meta && meta.ruleId ? [meta.ruleId] : [])
        });
        // Browser streams this file to disk itself; release batch slot so queued items proceed
        state.inFlightDownloads.delete(msg.downloadId);
        persistDownloadStateNow();
        processBatchQueue();
      }
    );
    sendResponse({ ok: true });
    return false;
  },

  [ACTIONS.CANCEL_DOWNLOAD]: function (msg, sender, sendResponse) {
    let cancelled = false;
    if (msg.downloadId) {
      cancelled = cancelDownload(msg.downloadId, '已取消');
    } else if (msg.itemId) {
      for (const [dlId, info] of Array.from(state.inFlightDownloads.entries())) {
        if (info && info.itemId === msg.itemId) {
          cancelDownload(dlId, '已取消');
          cancelled = true;
        }
      }
      const beforeLen = state.batchQueue.length;
      state.batchQueue = state.batchQueue.filter(function (t) { return !t || !t.item || t.item.id !== msg.itemId; });
      if (state.batchQueue.length !== beforeLen) {
        cancelled = true;
        persistDownloadStateNow();
        broadcastDownloadProgress({
          downloadId: '',
          itemId: msg.itemId,
          tabId: msg.tabId || (sender && sender.tab ? sender.tab.id : -1),
          status: 'cancelled',
          percent: 0,
          speed: 0,
          message: '已从队列取消'
        });
      }
    }
    sendResponse({ ok: cancelled });
    return false;
  },

  [ACTIONS.OFFSCREEN_ERROR]: function (msg, sender, sendResponse) {
    cleanupDownloadResources(msg.downloadId);
    broadcastDownloadProgress({
      downloadId: msg.downloadId,
      itemId: msg.itemId,
      tabId: msg.tabId,
      status: 'error',
      percent: 0,
      message: msg.message || '下载失败'
    });
    sendResponse({ ok: true });
    return false;
  },

  // Bug #13 fix: re-broadcast RECORD_STATE tagged with sender tabId so popup ignores other tabs
  [ACTIONS.RECORD_STATE]: function (msg, sender, sendResponse) {
    const tabId = sender && sender.tab ? sender.tab.id : msg.tabId;
    if (sender && sender.tab && tabId >= 0 && msg.state) {
      try {
        chrome.runtime.sendMessage(
          { action: ACTIONS.RECORD_STATE, tabId: tabId, state: msg.state },
          function () { void chrome.runtime.lastError; }
        );
      } catch (err) {
        S.debugLog('router', 'relay RECORD_STATE failed', err);
      }
    }
    sendResponse({ ok: true });
    return false;
  },

  [ACTIONS.REPORT_MEDIA]: function (msg, sender, sendResponse) {
    const tabId = sender && sender.tab ? sender.tab.id : -1;
    if (tabId < 0 || !Array.isArray(msg.items)) {
      sendResponse({ ok: false });
      return false;
    }
    ensureHydrated().then(function () {
      const senderUrl = sender && sender.tab && sender.tab.url;
      if (senderUrl) {
        const sp = S.safeParseUrl(senderUrl);
        if (sp && !state.tabOriginMap[tabId]) state.tabOriginMap[tabId] = sp.origin;
        if (!state.tabPageRouteMap[tabId]) {
          const pk = S.getTabPageRouteKey(senderUrl);
          if (pk) state.tabPageRouteMap[tabId] = pk;
        }
      }
      let changed = false;
      for (let i = msg.items.length - 1; i >= 0; i--) {
        if (addOrMergeMedia(tabId, msg.items[i])) changed = true;
      }
      if (changed) notifyTabMediaUpdated(tabId);
      sendResponse({ ok: true });
    });
    return true;
  },

  [ACTIONS.REPORT_META_HINT]: function (msg, sender, sendResponse) {
    const tabId = sender && sender.tab ? sender.tab.id : -1;
    if (tabId < 0 || !Array.isArray(msg.hints)) {
      sendResponse({ ok: false });
      return false;
    }
    ensureHydrated().then(function () {
      if (!state.tabMetaHints[tabId]) state.tabMetaHints[tabId] = [];
      const arr = state.tabMetaHints[tabId];
      msg.hints.forEach(function (h) {
        if (!h || (!h.awemeId && !h.title)) return;
        arr.unshift(h);
      });
      if (arr.length > MAX_HINTS_PER_TAB) arr.length = MAX_HINTS_PER_TAB;

      const list = state.tabMedia[tabId] || [];
      const hasAuthoritativeHint = msg.hints.some(function (h) { return h && h.authoritative; });
      let updated = false;
      list.forEach(function (item) {
        if (!item.title || !item.author || !item.cover || hasAuthoritativeHint) {
          const prevTitle = item.title;
          const prevAuthor = item.author;
          const prevCover = item.cover;
          enrichItemWithHints(tabId, item);
          if (item.title !== prevTitle || item.author !== prevAuthor || item.cover !== prevCover) {
            updated = true;
          }
        }
      });
      if (updated) {
        schedulePersist();
        notifyTabMediaUpdated(tabId);
      }
      sendResponse({ ok: true });
    });
    return true;
  },

  [ACTIONS.REPORT_MSE_INFO]: function (msg, sender, sendResponse) {
    const tabId = sender && sender.tab ? sender.tab.id : -1;
    if (tabId >= 0 && msg.info) {
      state.tabMseInfo[tabId] = msg.info;
    }
    sendResponse({ ok: true });
    return false;
  },

  [ACTIONS.SET_ACTIVE_VIDEO]: function (msg, sender, sendResponse) {
    const tabId = sender && sender.tab ? sender.tab.id : msg.tabId;
    const av = msg.activeVideo;
    if (tabId >= 0 && av && (av.awemeId || av.title)) {
      state.tabActiveVideo[tabId] = Object.assign({}, av, { ts: Date.now() });
      schedulePersist();
      notifyActiveVideoUpdated(tabId);
    }
    sendResponse({ ok: true });
    return false;
  },

  [ACTIONS.GET_TAB_MEDIA]: function (msg, sender, sendResponse) {
    const requestedTabId = msg.tabId || (sender && sender.tab ? sender.tab.id : null);
    Promise.all([ensureHydrated(), getSettings()]).then(function (arr) {
      const settings = arr[1];
      const handleWithTab = function (tab) {
        const tid = tab ? tab.id : requestedTabId;
        const tUrl = tab ? (tab.url || '') : '';
        sendResponse({
          ok: true,
          tabId: tid,
          tabUrl: tUrl,
          siteLabel: S.getSiteLabel(tUrl),
          isSupported: S.isSupportedPageUrl(tUrl),
          items: (tid && state.tabMedia[tid]) ? state.tabMedia[tid] : [],
          activeVideo: (tid && state.tabActiveVideo[tid]) ? state.tabActiveVideo[tid] : null,
          mseInfo: (tid && state.tabMseInfo[tid]) ? state.tabMseInfo[tid] : null,
          settings: settings,
          activeDownloads: state.activeDownloads
        });
      };

      if (requestedTabId) {
        chrome.tabs.get(requestedTabId, function (tab) {
          if (chrome.runtime.lastError) handleWithTab(null);
          else handleWithTab(tab);
        });
      } else {
        chrome.tabs.query({ active: true, currentWindow: true }, function (tabs) {
          handleWithTab((tabs && tabs[0]) || null);
        });
      }
    });
    return true;
  },

  [ACTIONS.CLEAR_TAB_MEDIA]: function (msg, sender, sendResponse) {
    const tid = msg.tabId || (sender && sender.tab ? sender.tab.id : -1);
    ensureHydrated().then(function () {
      if (tid >= 0) {
        state.tabMedia[tid] = [];
        state.tabMetaHints[tid] = [];
        delete state.tabLastAudioTs[tid];
        delete state.tabActiveVideo[tid];
        schedulePersist();
        notifyMediaListCleared(tid);
        notifyTabMediaUpdated(tid, true);
      }
      sendResponse({ ok: true });
    });
    return true;
  },

  [ACTIONS.DOWNLOAD_ITEM]: function (msg, sender, sendResponse) {
    ensureHydrated().then(function () {
      let target = null;
      let tid = msg.tabId || (sender && sender.tab ? sender.tab.id : -1);
      if (msg.itemId) {
        const found = findItemById(tid, msg.itemId);
        if (found) {
          target = found.item;
          tid = found.tabId;
        }
      } else if (msg.item && msg.item.url) {
        target = msg.item;
      }
      if (!target) {
        sendResponse({ ok: false, message: '未找到该记录，请刷新页面后重试' });
        return;
      }
      startDownloadForItem(target, tid).then(sendResponse);
    });
    return true;
  },

  [ACTIONS.BATCH_DOWNLOAD]: function (msg, sender, sendResponse) {
    const tid = msg.tabId || -1;
    const itemIds = Array.isArray(msg.itemIds) ? msg.itemIds : [];
    ensureHydrated().then(function () {
      let queued = 0;
      itemIds.forEach(function (id) {
        const found = findItemById(tid, id);
        if (found && found.item) {
          state.batchQueue.push({ item: found.item, tabId: found.tabId });
          queued++;
        }
      });
      persistDownloadStateNow();
      processBatchQueue();
      sendResponse({ ok: queued > 0, queued: queued });
    });
    return true;
  },

  [ACTIONS.DOWNLOAD_ALL_IMAGES]: function (msg, sender, sendResponse) {
    const tid = msg.tabId || (sender && sender.tab ? sender.tab.id : -1);
    ensureHydrated().then(function () {
      const list = (tid >= 0 && state.tabMedia[tid]) ? state.tabMedia[tid] : [];
      const ids = Array.isArray(msg.itemIds) ? new Set(msg.itemIds) : null;
      const pageUrl = (sender && sender.tab && sender.tab.url) || (state.tabUrlMap[tid] && state.tabUrlMap[tid].url) || '';
      const activeId = state.tabActiveVideo[tid] ? state.tabActiveVideo[tid].awemeId : '';
      const targetImages = ids
        ? list.filter(function (it) { return ids.has(it.id); })
        : S.selectPostImages(list, [S.getRouteEntityId(S.getRouteKey(pageUrl)), activeId]);
      if (!targetImages.length) {
        const hasImages = list.some(function (it) { return it.mediaType === 'image'; });
        sendResponse({
          ok: false,
          message: hasImages ? '抓到了多个帖子的图片，请先点开要下载的帖子' : '当前页面暂未捕获到原图'
        });
        return;
      }
      targetImages.forEach(function (it) {
        state.batchQueue.push({ item: it, tabId: tid });
      });
      persistDownloadStateNow();
      processBatchQueue();
      sendResponse({ ok: true, queued: targetImages.length });
    });
    return true;
  },

  [ACTIONS.DOWNLOAD_ACTIVE_VIDEO]: function (msg, sender, sendResponse) {
    const tid = sender && sender.tab ? sender.tab.id : msg.tabId;
    const hint = msg.videoHint || {};
    Promise.all([ensureHydrated(), getSettings()]).then(function (arr) {
      const item = S.matchVideoItemByHint(state.tabMedia[tid] || [], hint, arr[1], {
        allowFallback: true,
        allowDirectReturn: true,
        makeDirectId: function () { return makeId('direct'); }
      });
      if (!item) {
        const pageParsed = S.safeParseUrl(hint.pageUrl || '');
        const pagePlatform = pageParsed ? S.getPlatform(pageParsed.hostname) : '';
        if ((pagePlatform === 'bili' || pagePlatform === 'douyin' || pagePlatform === 'xhs') && !hint.currentNoteId && hint.isBlob) {
          sendResponse({
            ok: false,
            suggestRecord: false,
            retryable: true,
            message: '该视频片源尚未就绪，请稍候片刻或点进视频页下载'
          });
          return;
        }
        sendResponse({ ok: false, suggestRecord: true, message: '暂未抓到直链，建议直接录制' });
        return;
      }
      const targetItem = (!item.title && hint.nearbyTitle) ? Object.assign({}, item, { title: hint.nearbyTitle }) : item;
      startDownloadForItem(targetItem, tid).then(sendResponse);
    });
    return true;
  },

  [ACTIONS.GET_SETTINGS]: function (msg, sender, sendResponse) {
    getSettings().then(function (settings) {
      sendResponse({ ok: true, settings: settings });
    });
    return true;
  },

  [ACTIONS.SAVE_SETTINGS]: function (msg, sender, sendResponse) {
    saveSettings(msg.settings || {}).then(function (settings) {
      sendResponse({ ok: true, settings: settings });
    });
    return true;
  },

  [ACTIONS.TRIGGER_RECORD]: handleRecordCommand,
  [ACTIONS.STOP_RECORD]: handleRecordCommand
};

export function handleRuntimeMessage(msg, sender, sendResponse) {
  if (!msg || !msg.action) return false;
  const handler = ACTION_HANDLERS[msg.action];
  if (!handler) return false;
  return handler(msg, sender, sendResponse);
}
