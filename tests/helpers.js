'use strict';
// Loads v2.0.0 extension scripts into isolated contexts with a mocked chrome API and page.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const SRC = path.join(ROOT, 'src');
const read = (file) => fs.readFileSync(path.join(SRC, file), 'utf8');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const event = () => ({ listeners: [], addListener(fn) { this.listeners.push(fn); }, removeListener() {} });
const baseGlobals = () => ({
  console, setTimeout, clearTimeout, setInterval: () => 1, clearInterval() {},
  URL: class extends URL {}, URLSearchParams, atob, Blob, Response, AbortController, crypto
});

function loadShared() {
  const ctx = vm.createContext(baseGlobals());
  vm.runInContext(read('shared.js'), ctx);
  return ctx.VideoAssistantShared;
}

const plain = (value) => JSON.parse(JSON.stringify(value));

function createMockChrome(settings) {
  const state = { downloads: [], tabMessages: [], errors: [], offscreenCreated: 0, onDownload: null, dnrRules: [] };
  const contexts = [];
  const chrome = {
    runtime: {
      onInstalled: event(), onStartup: event(), onMessage: event(), lastError: null,
      getPlatformInfo: (cb) => cb({}),
      getContexts: async () => { await sleep(1); return contexts.slice(); },
      sendMessage(msg, cb) {
        if (msg.action === 'OFFSCREEN_DOWNLOAD') {
          state.downloads.push(msg);
          if (state.onDownload) state.onDownload(msg);
        }
        if (msg.action === 'DOWNLOAD_PROGRESS' && msg.status === 'error') state.errors.push(msg.message);
        if (cb) setTimeout(() => cb({ ok: true }), 0);
      }
    },
    offscreen: {
      async createDocument() {
        if (state.offscreenCreated++) throw new Error('Only a single offscreen document may be created.');
        await sleep(10);
        contexts.push({});
      },
      async closeDocument() { contexts.length = 0; }
    },
    storage: {
      session: { get: (keys, cb) => cb({}), set() {} },
      local: { get: (keys, cb) => cb({ settings }), set: (value, cb) => cb() }
    },
    tabs: {
      onRemoved: event(), onActivated: event(), onUpdated: event(),
      query: (query, cb) => cb([]),
      get: (id, cb) => cb({ id, url: '' }),
      sendMessage(id, msg, cb) { state.tabMessages.push(msg); if (cb) cb(); }
    },
    action: { setBadgeText() {}, setBadgeBackgroundColor() {} },
    webRequest: { onBeforeSendHeaders: event(), onHeadersReceived: event(), onErrorOccurred: event() },
    declarativeNetRequest: {
      getSessionRules: async () => state.dnrRules.slice(),
      updateSessionRules: async ({ removeRuleIds, addRules }) => {
        if (removeRuleIds) {
          removeRuleIds.forEach((id) => {
            const idx = state.dnrRules.findIndex((r) => r.id === id);
            if (idx >= 0) state.dnrRules.splice(idx, 1);
          });
        }
        if (addRules) state.dnrRules.push(...addRules);
      }
    },
    downloads: { onChanged: event(), download() {}, search: (q, cb) => cb([]) },
    permissions: { contains: (p, cb) => cb(true), onRemoved: event() }
  };
  return { chrome, state };
}

async function loadBackground(settings) {
  const { chrome, state } = createMockChrome(settings);
  Object.assign(globalThis, { chrome });
  const storeMod = await import(path.join(SRC, 'background', 'store.js').replace(/\\/g, '/'));
  const dlMod = await import(path.join(SRC, 'background', 'downloader.js').replace(/\\/g, '/'));
  const routerMod = await import(path.join(SRC, 'background', 'router.js').replace(/\\/g, '/'));
  // Reset module-scoped state between tests sharing one Node ESM registry
  storeMod.state.tabMedia = {};
  storeMod.state.tabMetaHints = {};
  storeMod.state.tabMseInfo = {};
  storeMod.state.tabLastAudioTs = {};
  storeMod.state.tabOriginMap = {};
  storeMod.state.tabRouteKeyMap = {};
  storeMod.state.tabPageRouteMap = {};
  storeMod.state.tabSplitCandidates = {};
  storeMod.state.tabActiveVideo = {};
  storeMod.state.tabUrlMap = {};
  storeMod.state.cachedSettings = null;
  storeMod.state.activeDownloads = {};
  storeMod.state.chromeDownloadMap.clear();
  storeMod.state.downloadRuleMap.clear();
  storeMod.state.inFlightDownloads.clear();
  storeMod.state.batchQueue.length = 0;
  chrome.downloads.onChanged.addListener(dlMod.handleChromeDownloadChanged);
  chrome.runtime.onMessage.addListener(routerMod.handleRuntimeMessage);
  await import(path.join(SRC, 'background', 'index.js').replace(/\\/g, '/'));
  const send = (msg, url) => new Promise((resolve) => {
    routerMod.handleRuntimeMessage(msg, url ? { tab: { id: 1, url } } : {}, resolve);
  });
  return { ctx: { chrome }, state, send };
}

function loadInjected(href) {
  const posted = [];
  const docListeners = {};
  const winListeners = {};
  const ctx = baseGlobals();
  const page = { response: null, video: null };
  Object.assign(ctx, {
    location: new URL(href),
    history: { pushState() {}, replaceState() {} },
    document: {
      readyState: 'complete', title: '', body: {},
      getElementById: () => null,
      getElementsByTagName: () => [],
      querySelectorAll: () => [],
      querySelector: () => page.video,
      addEventListener(type, fn) { docListeners[type] = fn; }
    },
    addEventListener(type, fn) { winListeners[type] = fn; },
    postMessage: (msg) => posted.push(msg),
    fetch: async () => new Response(JSON.stringify(page.response), { headers: { 'content-type': 'application/json' } })
  });
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(read('injected/core.js'), ctx);
  const host = new URL(href).hostname.toLowerCase();
  if (host.includes('douyin.com') || host.includes('iesdouyin.com')) {
    vm.runInContext(read('injected/douyin.js'), ctx);
  } else if (host.includes('xiaohongshu.com') || host.includes('xhslink.com')) {
    vm.runInContext(read('injected/xhs.js'), ctx);
  } else if (host.includes('bilibili.com') || host.includes('b23.tv')) {
    vm.runInContext(read('injected/bilibili.js'), ctx);
  } else {
    vm.runInContext(read('injected/douyin.js'), ctx);
    vm.runInContext(read('injected/compass.js'), ctx);
  }
  const message = (data) => winListeners.message({ source: vm.runInContext('globalThis', ctx), data });
  message({ __dyCompassDlBridgeReady: true });
  const takeMedia = () => plain(posted.splice(0).filter((m) => m.type === 'API_MEDIA').flatMap((m) => m.payload));
  const api = async (url, body) => {
    page.response = body;
    posted.length = 0;
    await ctx.fetch(url);
    await sleep(25);
    return takeMedia();
  };
  return { ctx, page, message, api, takeMedia, docListeners };
}

function downloadHls(fetchMock) {
  return new Promise((resolve, reject) => {
    const onMessage = event();
    const ctx = baseGlobals();
    let blob = null;
    ctx.document = {};
    ctx.URL.createObjectURL = (b) => { blob = b; return 'blob:test'; };
    ctx.fetch = fetchMock;
    ctx.chrome = {
      runtime: {
        onMessage,
        sendMessage(msg, cb) {
          if (msg.action === 'OFFSCREEN_ERROR') reject(new Error(msg.message));
          if (msg.action === 'OFFSCREEN_BLOB_READY') resolve(blob);
          if (cb) cb({ ok: true });
        }
      }
    };
    vm.createContext(ctx);
    vm.runInContext(read('shared.js'), ctx);
    vm.runInContext(read('offscreen.js'), ctx);
    onMessage.listeners[0]({
      target: 'offscreen', action: 'OFFSCREEN_DOWNLOAD', mediaType: 'm3u8',
      url: 'https://cdn.test/x.m3u8', referers: [''], filename: 'a.ts'
    }, {}, () => {});
  });
}

module.exports = { loadShared, loadBackground, loadInjected, downloadHls, plain, sleep };
