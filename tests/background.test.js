'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadBackground, sleep } = require('./helpers');
const FEED = 'https://www.douyin.com/';
const video = (n, extra) => Object.assign({
  url: `https://v.douyinvod.com/${n}/v.mp4`, mediaType: 'video', source: 'api', codec: 'H.264',
  platform: 'douyin', awemeId: String(7000000000000000000n + BigInt(n)), title: '测试视频标题' + n, pageUrl: FEED
}, extra);

test('目标集没抓到时不会下载另一集', async () => {
  const bg = await loadBackground();
  await bg.send({ action: 'REPORT_MEDIA', items: [video(1, { title: '重生之我在都市当神医第1集' })] }, FEED);
  const res = await bg.send({ action: 'DOWNLOAD_ACTIVE_VIDEO', videoHint: { awemeId: '7999999999999999999', nearbyTitle: '重生之我在都市当神医第2集', pageUrl: FEED } }, FEED);
  assert.equal(res.ok, false);
  assert.equal(bg.state.downloads.length, 0);
});

test('按作品 ID 下载正确的视频', async () => {
  const bg = await loadBackground();
  await bg.send({ action: 'REPORT_MEDIA', items: [video(1), video(2)] }, FEED);
  await bg.send({ action: 'DOWNLOAD_ACTIVE_VIDEO', videoHint: { awemeId: video(2).awemeId, pageUrl: FEED } }, FEED);
  await sleep(40);
  assert.deepEqual(bg.state.downloads.map((d) => d.url), [video(2).url]);
});

test('批量下载最多同时 2 个，成功、失败、大文件都会让出位置', async () => {
  const bg = await loadBackground();
  let live = 0, max = 0, id = 0;
  bg.ctx.chrome.downloads.download = (options, cb) => {
    const chromeId = ++id;
    cb(chromeId);
    setTimeout(() => { live--; bg.ctx.chrome.downloads.onChanged.listeners[0]({ id: chromeId, state: { current: 'complete' } }); }, 5);
  };
  bg.state.onDownload = (m) => {
    max = Math.max(max, ++live);
    const n = bg.state.downloads.length % 3;
    setTimeout(() => {
      if (n === 0) live--;
      const action = ['OFFSCREEN_ERROR', 'OFFSCREEN_BLOB_READY', 'OFFSCREEN_FALLBACK_DIRECT'][n];
      bg.send({ action, downloadId: m.downloadId, itemId: m.itemId, tabId: 1, blobUrl: 'blob:x', url: 'u', filename: m.filename });
    }, 15);
  };
  await bg.send({ action: 'REPORT_MEDIA', items: Array.from({ length: 9 }, (_, i) => video(i + 1)) }, FEED);
  const { items } = await bg.send({ action: 'GET_TAB_MEDIA', tabId: 1 });
  await bg.send({ action: 'BATCH_DOWNLOAD', tabId: 1, itemIds: items.map((x) => x.id) });
  for (let i = 0; i < 80 && bg.state.downloads.length < 9; i++) await sleep(50);
  assert.equal(bg.state.downloads.length, 9);
  assert.equal(max, 2);
  assert.ok(!bg.state.errors.some((m) => /offscreen/.test(m)));
});

test('一键下原图只下载指定帖子', async () => {
  const bg = await loadBackground();
  const img = (n, i) => video(n, { url: `https://p3.douyinpic.com/${n}_${i}.jpeg`, mediaType: 'image', imageIndex: i });
  await bg.send({ action: 'REPORT_MEDIA', items: [img(1, 0), img(1, 1), img(2, 0)] }, FEED);
  const { items } = await bg.send({ action: 'GET_TAB_MEDIA', tabId: 1 });
  assert.equal((await bg.send({ action: 'DOWNLOAD_ALL_IMAGES', tabId: 1 })).ok, false);
  const ids = items.filter((x) => x.awemeId === video(1).awemeId).map((x) => x.id);
  assert.equal((await bg.send({ action: 'DOWNLOAD_ALL_IMAGES', tabId: 1, itemIds: ids })).queued, 2);
});

test('清空列表会通知网页重新上报', async () => {
  const bg = await loadBackground();
  await bg.send({ action: 'REPORT_MEDIA', items: [video(1)] }, FEED);
  await bg.send({ action: 'CLEAR_TAB_MEDIA', tabId: 1 });
  assert.ok(bg.state.tabMessages.some((m) => m.action === 'MEDIA_LIST_CLEARED'));
});

test('最小体积 0 能保存', async () => {
  const bg = await loadBackground();
  const { settings } = await bg.send({ action: 'SAVE_SETTINGS', settings: { minVideoSizeKB: 0 } });
  assert.equal(settings.minVideoSizeKB, 0);
});
