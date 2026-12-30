import {
  S,
  state,
  setOnSettingsChanged,
  ensureHydrated,
  getSettings,
  syncOptionalPermissionState,
  schedulePersist,
  updateBadge,
  notifyMediaListCleared,
  notifyTabMediaUpdated,
  cleanupTabState
} from './store.js';
import { registerWebRequestListeners } from './sniffer.js';
import {
  clearStaleDnrRules,
  handleChromeDownloadChanged,
  reconcileDownloadsAfterWake
} from './downloader.js';
import { handleRuntimeMessage } from './router.js';

setOnSettingsChanged(function (nextSettings) {
  registerWebRequestListeners(!!nextSettings.universalSniff);
});

registerWebRequestListeners(false);

getSettings().then(function (s) {
  if (s && s.universalSniff) registerWebRequestListeners(true);
  syncOptionalPermissionState();
});

ensureHydrated().then(function () {
  reconcileDownloadsAfterWake();
});

chrome.runtime.onInstalled.addListener(function () {
  clearStaleDnrRules();
  syncOptionalPermissionState();
});

chrome.runtime.onStartup.addListener(function () {
  clearStaleDnrRules();
  ensureHydrated().then(reconcileDownloadsAfterWake);
});

if (chrome.permissions && chrome.permissions.onRemoved) {
  chrome.permissions.onRemoved.addListener(function () {
    syncOptionalPermissionState();
  });
}

chrome.tabs.onRemoved.addListener(function (tabId) {
  cleanupTabState(tabId);
});

chrome.tabs.onActivated.addListener(function (activeInfo) {
  ensureHydrated().then(function () {
    updateBadge(activeInfo.tabId);
  });
});

chrome.tabs.onUpdated.addListener(function (tabId, changeInfo, tab) {
  if (changeInfo.url || changeInfo.title) {
    const prev = state.tabUrlMap[tabId] || { url: '', title: '' };
    state.tabUrlMap[tabId] = {
      url: changeInfo.url || (tab && tab.url) || prev.url,
      title: changeInfo.title || (tab && tab.title) || prev.title
    };
  }
  if (!changeInfo.url) return;
  const parsed = S.safeParseUrl(changeInfo.url);
  if (!parsed) return;
  ensureHydrated().then(function () {
    const prevOrigin = state.tabOriginMap[tabId];
    const nextRouteKey = S.getTabRouteKey(changeInfo.url);
    const prevRouteKey = state.tabRouteKeyMap[tabId] || '';
    const nextPageKey = S.getTabPageRouteKey(changeInfo.url);
    const prevPageKey = state.tabPageRouteMap[tabId] || '';
    const originChanged = prevOrigin && prevOrigin !== parsed.origin;
    const pageRouteChanged = !!(prevPageKey && nextPageKey && prevPageKey !== nextPageKey);
    const detailRouteChanged = !!(nextRouteKey && prevRouteKey !== nextRouteKey);

    if (originChanged || pageRouteChanged || detailRouteChanged) {
      state.tabMedia[tabId] = [];
      state.tabMetaHints[tabId] = [];
      state.tabMseInfo[tabId] = null;
      delete state.tabLastAudioTs[tabId];
      delete state.tabSplitCandidates[tabId];
      delete state.tabActiveVideo[tabId];
      notifyMediaListCleared(tabId);
      notifyTabMediaUpdated(tabId, true);
    }
    state.tabOriginMap[tabId] = parsed.origin;
    state.tabRouteKeyMap[tabId] = nextRouteKey;
    state.tabPageRouteMap[tabId] = nextPageKey;
    schedulePersist();
  });
});

chrome.downloads.onChanged.addListener(handleChromeDownloadChanged);
chrome.runtime.onMessage.addListener(handleRuntimeMessage);
