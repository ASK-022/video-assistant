'use strict';
// Loads the extension scripts into isolated contexts with a mocked chrome API and page.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SRC = path.join(__dirname, '..', 'src');
const read = (file) => fs.readFileSync(path.join(SRC, file), 'utf8');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const event = () => ({ listeners: [], addListener(fn) { this.listeners.push(fn); } });
const baseGlobals = () => ({
  console, setTimeout, clearTimeout, setInterval: () => 1, clearInterval() {},
  URL: class extends URL {}, URLSearchParams, atob, Blob, Response, crypto
});

function loadShared() {
  const ctx = vm.createContext(baseGlobals());
  vm.runInContext(read('shared.js'), ctx);
  return ctx.DyCompassShared;
}

// Values built inside a vm context have other prototypes; compare them as plain data
const plain = (value) => JSON.parse(JSON.stringify(value));

function loadBackground(settings) {
  const state = { downloads: [], tabMessages: [], errors: [], offscreenCreated: 0, onDownload: null };
  const contexts = [];
  const ctx = baseGlobals();
  ctx.importScripts = (file) => vm.runInContext(read(file), ctx);
  ctx.chrome = {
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
      }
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
    webRequest: { onBeforeSendHeaders: event(), onHeadersReceived: event() },
    declarativeNetRequest: { getSessionRules: async () => [], updateSessionRules: async () => {} },
    downloads: { onChanged: event(), download() {} }
  };
  vm.createContext(ctx);
  vm.runInContext(read('background.js'), ctx);
  const send = (msg, url) => new Promise((resolve) => {
    ctx.chrome.runtime.onMessage.listeners[0](msg, url ? { tab: { id: 1, url } } : {}, resolve);
  });
  return { ctx, state, send };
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
      getElementById: () => null, querySelectorAll: () => [], querySelector: () => page.video,
      addEventListener(type, fn) { docListeners[type] = fn; }
    },
    addEventListener(type, fn) { winListeners[type] = fn; },
    postMessage: (msg) => posted.push(msg),
    fetch: async () => new Response(JSON.stringify(page.response), { headers: { 'content-type': 'application/json' } })
  });
  ctx.window = ctx;
  vm.createContext(ctx);
  vm.runInContext(read('shared.js'), ctx);
  vm.runInContext(read('injected.js'), ctx);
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

// Runs one HLS download and resolves with the saved Blob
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
