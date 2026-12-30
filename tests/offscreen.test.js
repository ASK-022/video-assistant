'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { downloadHls } = require('./helpers');
const file = Uint8Array.from({ length: 100 }, (_, i) => i);
const playlist = '#EXTM3U\n#EXT-X-MAP:URI="all.mp4",BYTERANGE="10@0"\n#EXTINF:1,\n#EXT-X-BYTERANGE:40@10\nall.mp4\n#EXTINF:1,\n#EXT-X-BYTERANGE:50\nall.mp4\n#EXT-X-ENDLIST';

for (const honorsRange of [true, false]) {
  test(`按字节范围分片的 M3U8 能正确拼接（服务器${honorsRange ? '支持' : '忽略'} Range）`, async () => {
    const blob = await downloadHls(async (url, options) => {
      if (url.endsWith('.m3u8')) return new Response(playlist);
      const m = /bytes=(\d+)-(\d+)/.exec(options.headers.Range);
      return honorsRange ? new Response(file.slice(+m[1], +m[2] + 1), { status: 206 }) : new Response(file);
    });
    assert.deepEqual(new Uint8Array(await blob.arrayBuffer()), file);
  });
}

test('普通 M3U8 仍按顺序拼接', async () => {
  const blob = await downloadHls(async (url) => new Response(url.endsWith('.m3u8') ? '#EXTM3U\n#EXTINF:1,\na.ts\n#EXTINF:1,\nb.ts' : url.slice(-4, -3)));
  assert.equal(await blob.text(), 'ab');
});
