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

test('B站优先选择高速商业 CDN 节点并降权 mcdn/szbdyd', async () => {
  const page = loadInjected('https://www.bilibili.com/video/BV1cdn');
  const api = 'https://api.bilibili.com/x/player/wbi/playurl?bvid=BV1cdn';
  const media = await page.api(api, {
    data: {
      dash: {
        duration: 60,
        video: [{
          id: 80, codecid: 7, bandwidth: 1000,
          baseUrl: 'https://xy11x22.mcdn.bilivideo.cn/v.m4s',
          backupUrl: ['https://upos-sz-mirrorali.bilivideo.com/v.m4s', 'https://cn.szbdyd.com/v.m4s']
        }],
        audio: [{
          id: 30280,
          baseUrl: 'https://cn.szbdyd.com/a.m4s',
          backupUrl: ['https://upos-sz-mirrorhw.bilivideo.com/a.m4s']
        }]
      }
    }
  });
  assert.match(media[0].url, /upos-sz-mirrorali\.bilivideo\.com/);
  assert.match(media[0].audioUrl, /upos-sz-mirrorhw\.bilivideo\.com/);
});

test('小红书清空列表后重扫可从 noteCache 恢复笔记', async () => {
  const page = loadInjected('https://www.xiaohongshu.com/explore/66note1');
  const feedUrl = 'https://edith.xiaohongshu.com/api/sns/web/v1/feed';
  const payload = { data: { items: [{ id: '66note1', note_card: { title: '缓存测试', video: { media: { stream: { h264: [{ master_url: 'https://sns-video-bd.xhscdn.com/stream/n.mp4', duration: 5000 }] } } } } }] } };
  assert.equal((await page.api(feedUrl, payload)).length, 1);
  assert.equal((await page.api(feedUrl, payload)).length, 0);
  page.message({ __dyCompassDlReset: true });
  page.message({ __dyCompassDlRescan: true });
  assert.equal(page.takeMedia().length, 1);
});

test('B站首页 rcmd 元数据 + playurl?avid 能正确映射 BV 与标题', async () => {
  const page = loadInjected('https://www.bilibili.com/');
  await page.api('https://api.bilibili.com/x/web-interface/wbi/index/top/feed/rcmd', {
    data: {
      item: [
        { id: 170001, bvid: 'BV17x411w7KC', title: '<em>APEX</em>高能集锦', owner: { name: 'UP甲' }, pic: 'https://i0.hdslb.com/1.jpg@640w.webp', duration: 75 },
        { id: 2, bvid: 'BV1xx411c7mD', title: '滑雪游戏实测', owner: { name: 'UP乙' }, pic: 'https://i0.hdslb.com/2.jpg', duration: 99 }
      ]
    }
  });
  const m1 = await page.api('https://api.bilibili.com/x/player/wbi/playurl?avid=170001&cid=111', {
    data: { dash: { duration: 75, video: [{ id: 80, codecid: 7, bandwidth: 1000, baseUrl: 'https://upos-sz-mirrorcos.bilivideo.com/v1.m4s' }], audio: [{ id: 30280, baseUrl: 'https://upos-sz-mirrorcos.bilivideo.com/a1.m4s' }] } }
  });
  assert.equal(m1[0].awemeId.startsWith('BV17x411w7KC_'), true);
  assert.equal(m1[0].title, 'APEX高能集锦');
  assert.equal(m1[0].author, 'UP甲');
});
