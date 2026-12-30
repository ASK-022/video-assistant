'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadShared, plain } = require('./helpers');
const S = loadShared();

test('B站标题保留正文里的 电影/番剧/国创，只去掉网站后缀', () => {
  assert.equal(S.cleanBiliTitle('我最喜欢的电影推荐合集'), '我最喜欢的电影推荐合集');
  assert.equal(S.cleanBiliTitle('电影解说:一口气看完星际穿越'), '电影解说:一口气看完星际穿越');
  assert.equal(S.cleanBiliTitle('2026国创动画盘点_哔哩哔哩_bilibili'), '2026国创动画盘点');
  assert.equal(S.cleanBiliTitle('某动画第1话-番剧-全集-高清正版在线观看-bilibili-哔哩哔哩'), '某动画第1话');
  assert.equal(S.cleanBiliTitle('哔哩哔哩 (゜-゜)つロ 干杯~-bilibili'), '');
  const file = S.buildDownloadPath({ title: '我最喜欢的电影推荐合集', platform: 'bilibili', awemeId: 'BV1_p1', mediaType: 'dash' }, { useDateSubfolder: false });
  assert.equal(file, '视频助手/我最喜欢的电影推荐合集.mp4');
});

test('网页标题只去掉末尾的网站名', () => {
  assert.equal(S.stripSiteSuffix('A-B测试怎么做 - 抖音'), 'A-B测试怎么做');
  assert.equal(S.stripSiteSuffix('我的笔记 - 小红书'), '我的笔记');
  assert.equal(S.stripSiteSuffix('干货-抖音运营技巧'), '干货-抖音运营技巧');
  assert.equal(S.stripSiteSuffix('直播数据-抖音电商罗盘'), '直播数据');
});

test('播放器按钮文字会跳过，正常标题不会', () => {
  for (const t of ['播放', '暂停', '视频', '下载视频']) assert.equal(S.isPlayerUiLabel(t), true, t);
  for (const t of ['百万播放的秘密', '人生没有暂停键', '视频剪辑教程']) assert.equal(S.isPlayerUiLabel(t), false, t);
});

test('不同集数的标题不会匹配，缩短的标题可以匹配', () => {
  assert.equal(S.titlesMatch('重生之我在都市当神医第1集', '重生之我在都市当神医第2集'), false);
  assert.equal(S.titlesMatch('重生之我在都市当神医', '重生之我在都市当神医第2集'), false);
  assert.equal(S.titlesMatch('短剧合集更新12', '短剧合集更新123'), false);
  assert.equal(S.titlesMatch('今天教大家做一道家常菜...', '今天教大家做一道家常菜，简单又好吃 #美食'), true);
});

test('从网址识别作品 ID', () => {
  const id = (url) => S.getRouteEntityId(S.getRouteKey(url));
  assert.equal(id('https://www.douyin.com/video/7000000000000000001'), '7000000000000000001');
  assert.equal(id('https://www.douyin.com/user/abc?modal_id=7000000000000000002'), '7000000000000000002');
  assert.equal(id('https://www.xiaohongshu.com/explore/66aabb'), '66aabb');
  assert.equal(id('https://www.bilibili.com/video/BV1abc?p=3'), 'BV1abc_p3');
  assert.equal(id('https://www.bilibili.com/bangumi/play/ep123'), 'ep123');
  assert.equal(id('https://www.douyin.com/'), '');
});

test('关闭“优先 H.264”后选择更高清晰度', () => {
  const items = [
    { mediaType: 'dash', source: 'api', codec: 'H.264', quality: '1080P 高清' },
    { mediaType: 'dash', source: 'api', codec: 'HEVC', quality: '4K 超清' }
  ];
  assert.equal(S.pickPreferredVideo(items, { preferH264: false }).codec, 'HEVC');
  assert.equal(S.pickPreferredVideo(items, { preferH264: true }).codec, 'H.264');
});

test('多个帖子的图片只选当前帖子，无法判断时不选', () => {
  const img = (post, i) => ({ mediaType: 'image', platform: 'douyin', awemeId: post, imageIndex: i });
  const items = [img('a', 1), img('b', 0), img('a', 0)];
  assert.deepEqual(plain(S.selectPostImages(items, ['a'])).map((x) => x.awemeId + x.imageIndex), ['a0', 'a1']);
  assert.equal(S.selectPostImages(items, ['']).length, 0);
  assert.equal(S.selectPostImages([img('a', 0), img('a', 1)], []).length, 2);
});

test('最小体积可以设为 0', () => {
  assert.equal(S.parseMinSizeKB('0'), 0);
  assert.equal(S.parseMinSizeKB(0), 0);
  assert.equal(S.parseMinSizeKB('250'), 250);
  assert.equal(S.parseMinSizeKB(''), 100);
});

test('B站 CDN 节点按速度优先级排序且 formatSpeed 正常格式化', () => {
  const urls = [
    'https://xy123x456.mcdn.bilivideo.cn:8082/v.m4s',
    'https://upos-sz-mirrorcos.bilivideo.com/v.m4s',
    'https://cn-hb.szbdyd.com/v.m4s',
    'https://upos-sz-estgoss.bilivideo.com/v.m4s'
  ];
  const sorted = S.sortBiliCdnUrls(urls);
  assert.equal(sorted[0], 'https://upos-sz-mirrorcos.bilivideo.com/v.m4s');
  assert.equal(sorted[1], 'https://upos-sz-estgoss.bilivideo.com/v.m4s');
  assert.match(S.formatSpeed(512), /512 B\/s/);
  assert.match(S.formatSpeed(10 * 1024 * 1024), /10\.0 MB\/s/);
  assert.equal(S.formatSpeed(0), '');
});

test('B站 aidToBvid 精确转换且 findCardLinkId 支持 a 包裹 video', () => {
  assert.equal(S.aidToBvid(170001), 'BV17x411w7KC');
  assert.equal(S.aidToBvid('2'), 'BV1xx411c7mD');
  assert.equal(S.aidToBvid(455017605), 'BV1Q541167Qg');
  const wrappedVideo = {
    parentElement: null,
    closest: (sel) => sel.includes('/video/BV') ? { getAttribute: () => '//www.bilibili.com/video/BV17x411w7KC/' } : null
  };
  assert.equal(S.findCardLinkId(wrappedVideo, 'bili'), 'BV17x411w7KC');
});

test('严格平台首页未匹配当前卡片时绝不盲目 fallback 下载其他卡片', () => {
  const items = [{ id: 'm1', mediaType: 'dash', source: 'api', awemeId: 'BV17x411w7KC', title: '别的视频' }];
  const res = S.matchVideoItemByHint(items, { awemeId: 'BV1xx411c7mD', pageUrl: 'https://www.bilibili.com/' }, {}, { allowFallback: true });
  assert.equal(res, null);
});
