'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadInjected, sleep } = require('./helpers');
const FEED_API = 'https://www.douyin.com/aweme/v1/web/tab/feed/';
const ID1 = '7000000000000000001';
const ID2 = '7000000000000000002';
const aweme = (id) => ({ aweme_id: id, desc: 'video ' + id, video: { duration: 15000, play_addr_h264: { url_list: [`https://v.douyinvod.com/${id}/v.mp4`] } } });

test('公共规则不会留在网页的全局变量里', () => {
  const { ctx } = loadInjected('https://www.douyin.com/');
  assert.equal(ctx.VideoAssistantShared, undefined);
  assert.equal(ctx.DyCompassShared, undefined);
});

test('抖音实况图时长按毫秒换算', async () => {
  const page = loadInjected('https://www.douyin.com/');
  const media = await page.api(FEED_API, { aweme_list: [{ aweme_id: ID1, desc: 'live', images: [{ url_list: ['https://p3.douyinpic.com/a.jpeg'], video: { duration: 2800, play_addr: { url_list: ['https://v.douyinvod.com/live/v.mp4'] } } }] }] });
  assert.equal(media.find((m) => m.isLivePhoto).duration, 2.8);
});

test('小红书短视频时长按毫秒换算', async () => {
  const page = loadInjected('https://www.xiaohongshu.com/explore/66aabb');
  const media = await page.api('https://edith.xiaohongshu.com/api/sns/web/v1/feed', { data: { items: [{ id: '66aabb', note_card: { title: 't', video: { media: { stream: { h264: [{ master_url: 'https://sns-video-bd.xhscdn.com/stream/a.mp4', duration: 3000 }] } } } } }] } });
  assert.equal(media[0].duration, 3);
});

test('清空列表后重新扫描能找回视频，平时不会重复上报', async () => {
  const page = loadInjected('https://www.douyin.com/');
  assert.equal((await page.api(FEED_API, { aweme_list: [aweme(ID1)] })).length, 1);
  assert.equal((await page.api(FEED_API, { aweme_list: [aweme(ID1)] })).length, 0);
  page.message({ __dyCompassDlReset: true });
  page.message({ __dyCompassDlRescan: true });
  assert.deepEqual(page.takeMedia().map((m) => m.awemeId), [ID1]);
});

test('B站刷新后的链接会替换旧链接，清空后也能找回', async () => {
  const page = loadInjected('https://www.bilibili.com/video/BV1abc');
  const api = 'https://api.bilibili.com/x/player/wbi/playurl?bvid=BV1abc';
  const play = (d) => ({ data: { dash: { duration: 60, video: [{ id: 80, codecid: 7, bandwidth: 1, baseUrl: `https://x.bilivideo.com/v.m4s?deadline=${d}` }], audio: [{ id: 30280, baseUrl: `https://x.bilivideo.com/a.m4s?deadline=${d}` }] } } });
  await page.api(api, play(1000));
  assert.match((await page.api(api, play(9999)))[0].url, /deadline=9999/);
  page.message({ __dyCompassDlReset: true });
  page.message({ __dyCompassDlRescan: true });
  assert.match(page.takeMedia()[0].url, /deadline=9999/);
});

test('网页复用同一个播放器时会更新作品 ID', async () => {
  const page = loadInjected('https://www.douyin.com/');
  const video = { tagName: 'VIDEO', src: 'blob:1', dataset: { vaVid: 'v1' }, parentElement: null, querySelectorAll: () => [], __reactProps$x: { awemeInfo: aweme(ID1) } };
  page.page.video = video;
  const inspect = () => page.message({ __dyCompassDlInspectVideo: true, vaVid: 'v1' });
  inspect();
  assert.equal(video.dataset.vaAwemeId, ID1);
  // New source: refreshed at once
  video.src = 'blob:2';
  video.__reactProps$x = { awemeInfo: aweme(ID2) };
  page.docListeners.loadeddata({ target: video });
  assert.equal(video.dataset.vaAwemeId, ID2);
  // Same source string: refreshed after the short cache expires
  video.__reactProps$x = { awemeInfo: aweme(ID1) };
  await sleep(550);
  inspect();
  assert.equal(video.dataset.vaAwemeId, ID1);
});

test('MAIN 世界按平台按需注入 core.js，ISOLATED 先加载 shared.js', () => {
  const manifest = JSON.parse(require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'manifest.json'), 'utf8'));
  for (const entry of manifest.content_scripts) {
    if (entry.world === 'MAIN') {
      assert.equal(entry.js[0], 'src/injected/core.js');
    } else {
      assert.equal(entry.js[0], 'src/shared.js');
    }
  }
});
