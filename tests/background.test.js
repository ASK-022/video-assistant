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

test('关闭优先 H.264 时 altUrl 配对使用 altFallbackUrls 且 DNR 使用精确 urlFilter', async () => {
  const bg = await loadBackground({ preferH264: false });
  await bg.send({
    action: 'REPORT_MEDIA',
    items: [video(1, {
      url: 'https://v.douyinvod.com/h264/main.mp4',
      fallbackUrls: ['https://v2.douyinvod.com/h264/bak.mp4'],
      altUrl: 'https://v.douyinvod.com/hevc/main.mp4',
      altFallbackUrls: ['https://v2.douyinvod.com/hevc/bak.mp4']
    })]
  }, FEED);
  const { items } = await bg.send({ action: 'GET_TAB_MEDIA', tabId: 1 });
  await bg.send({ action: 'DOWNLOAD_ITEM', tabId: 1, itemId: items[0].id });
  await sleep(40);
  const dl = bg.state.downloads[0];
  assert.equal(dl.url, 'https://v.douyinvod.com/hevc/main.mp4');
  assert.deepEqual(dl.fallbackUrls, ['https://v2.douyinvod.com/hevc/bak.mp4']);
  assert.ok(bg.state.dnrRules.length > 0 && bg.state.dnrRules.every((r) => r.condition && !!r.condition.urlFilter));
});

test('CANCEL_DOWNLOAD 会释放并发槽位并清理 DNR 规则', async () => {
  const bg = await loadBackground();
  await bg.send({ action: 'REPORT_MEDIA', items: [video(1), video(2)] }, FEED);
  const { items } = await bg.send({ action: 'GET_TAB_MEDIA', tabId: 1 });
  await bg.send({ action: 'DOWNLOAD_ITEM', tabId: 1, itemId: items[0].id });
  await sleep(40);
  const dlId = bg.state.downloads[0].downloadId;
  const res = await bg.send({ action: 'CANCEL_DOWNLOAD', downloadId: dlId });
  assert.equal(res.ok, true);
  assert.equal(bg.state.dnrRules.length, 0);
});

test('混合批量队列独立控制视频 2 并发与原图 6 并发', async () => {
  const bg = await loadBackground();
  const img = (n) => video(n, { url: `https://p3.douyinpic.com/mix_${n}.png`, mediaType: 'image', imageIndex: n });
  const batch = [video(1), video(2), video(3), img(1), img(2), img(3), img(4), img(5), img(6), img(7)];
  await bg.send({ action: 'REPORT_MEDIA', items: batch }, FEED);
  const { items } = await bg.send({ action: 'GET_TAB_MEDIA', tabId: 1 });
  await bg.send({ action: 'BATCH_DOWNLOAD', tabId: 1, itemIds: items.map((x) => x.id) });
  await sleep(60);
  const vCount = bg.state.downloads.filter((d) => d.mediaType !== 'image').length;
  const iCount = bg.state.downloads.filter((d) => d.mediaType === 'image').length;
  assert.equal(vCount, 2);
  assert.equal(iCount, 6);
});

test('B站首页某卡片未抓到片源时不会错下另一张卡片的视频', async () => {
  const bg = await loadBackground();
  const biliHome = 'https://www.bilibili.com/';
  await bg.send({
    action: 'REPORT_MEDIA',
    items: [video(1, { url: 'https://upos.bilivideo.com/v1.m4s', audioUrl: 'https://upos.bilivideo.com/a1.m4s', mediaType: 'dash', platform: 'bilibili', awemeId: 'BV17x411w7KC_q80_H.264', title: '卡片一', pageUrl: biliHome })]
  }, biliHome);
  const res = await bg.send({
    action: 'DOWNLOAD_ACTIVE_VIDEO',
    videoHint: { awemeId: 'BV1xx411c7mD', isBlob: true, pageUrl: biliHome }
  }, biliHome);
  assert.equal(res.ok, false);
  assert.equal(res.suggestRecord, false);
  assert.equal(bg.state.downloads.length, 0);
});
