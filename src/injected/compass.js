(function () {
  'use strict';

  const core = window[Symbol.for('__va.injected.core__')];
  if (!core || core.IS_DOUYIN || core.IS_XHS || core.IS_BILI) return;

  const URL_FIELD_KEYS = new Set([
    'play_url', 'video_url', 'video_play_url', 'mp4_url', 'origin_video_url',
    'main_url', 'backup_url', 'm3u8_url', 'media_url', 'video_src',
    'playaddr', 'play_addr', 'play_addr_h264', 'play_addr_lowbr',
    'download_addr', 'download_url', 'src'
  ]);

  function scanGenericJson(root, outMedia, outHints) {
    let nodes = 0;
    const visited = new WeakSet();
    const extractFromAweme = core.douyin && core.douyin.extractFromAweme;

    function walk(node, depth, context) {
      if (!node || typeof node !== 'object' || depth > core.MAX_DEPTH || nodes > core.MAX_NODES) return;
      if (visited.has(node)) return;
      visited.add(node);
      nodes++;

      if (Array.isArray(node)) {
        for (let i = 0; i < node.length && nodes <= core.MAX_NODES; i++) {
          walk(node[i], depth + 1, context);
        }
        return;
      }

      if (extractFromAweme && ((node.aweme_id && (node.video || Array.isArray(node.images))) || node.aweme_info)) {
        if (extractFromAweme(node, outMedia, outHints)) return;
      }

      const nextCtx = {
        title: core.pickString(node, core.TITLE_KEYS) || context.title,
        author: core.pickAuthor(node) || context.author,
        cover: core.pickCover(node) || context.cover,
        awemeId: core.pickId(node) || context.awemeId,
        duration: core.normalizeDuration(node.duration || node.video_duration || node.duration_ms) || context.duration,
        width: Number(node.width || node.video_width) || context.width,
        height: Number(node.height || node.video_height) || context.height
      };

      if (node.aweme_id || node.item_id || node.video_id || node.vid || node.material_id) {
        const ownTitle = core.pickString(node, core.TITLE_KEYS);
        if (ownTitle) {
          outHints.push({
            awemeId: core.pickId(node),
            title: ownTitle,
            author: core.pickAuthor(node),
            cover: core.pickCover(node),
            ts: Date.now()
          });
        }
      }

      const keys = Object.keys(node);
      for (let i = 0; i < keys.length && nodes <= core.MAX_NODES; i++) {
        const key = keys[i];
        const lowerKey = key.toLowerCase();
        const val = node[key];

        if (typeof val === 'string') {
          if ((URL_FIELD_KEYS.has(lowerKey) || core.isCandidateVideoUrl(val)) && core.isCandidateVideoUrl(val)) {
            const cleanUrl = core.normalizeNoWatermark(val);
            outMedia.push({
              url: cleanUrl,
              mediaType: core.M3U8_EXT_RE.test(cleanUrl) ? 'm3u8' : 'video',
              codec: /h265|hevc|bytevc1/i.test(cleanUrl) ? 'HEVC' : '',
              quality: core.formatQualityLabel(nextCtx.width, nextCtx.height),
              width: nextCtx.width || 0,
              height: nextCtx.height || 0,
              duration: nextCtx.duration || 0,
              awemeId: nextCtx.awemeId || '',
              title: nextCtx.title || '',
              author: nextCtx.author || '',
              cover: nextCtx.cover || '',
              source: 'api',
              pageUrl: location.href,
              referer: location.origin + '/',
              ts: Date.now()
            });
          }
        } else if (val && typeof val === 'object') {
          if (URL_FIELD_KEYS.has(lowerKey)) {
            const candidate = core.pickFirstUrlFromField(val);
            if (core.isCandidateVideoUrl(candidate)) {
              const cleanUrl = core.normalizeNoWatermark(candidate);
              outMedia.push({
                url: cleanUrl,
                mediaType: core.M3U8_EXT_RE.test(cleanUrl) ? 'm3u8' : 'video',
                codec: lowerKey.includes('h264') ? 'H.264' : '',
                quality: core.formatQualityLabel(nextCtx.width, nextCtx.height),
                width: nextCtx.width || 0,
                height: nextCtx.height || 0,
                duration: nextCtx.duration || 0,
                awemeId: nextCtx.awemeId || '',
                title: nextCtx.title || '',
                author: nextCtx.author || '',
                cover: nextCtx.cover || '',
                source: 'api',
                pageUrl: location.href,
                referer: location.origin + '/',
                ts: Date.now()
              });
              continue;
            }
          }
          walk(val, depth + 1, nextCtx);
        }
      }
    }

    walk(root, 0, { title: '', author: '', cover: '', awemeId: '', duration: 0, width: 0, height: 0 });
  }

  function parseRenderData() {
    try {
      const el = document.getElementById('RENDER_DATA');
      if (!el || !el.textContent) return;
      const decoded = decodeURIComponent(el.textContent.trim());
      if (!decoded || decoded.length > core.MAX_JSON_BYTES) return;
      const data = JSON.parse(decoded);
      core.processJsonPayload(location.href, data);
    } catch (err) {
      core.debugLog('compass', 'RENDER_DATA parse failed', err);
    }
  }

  core.registerSite({
    id: 'compass',
    processJson: function (urlStr, data) {
      const outMedia = [];
      const outHints = [];
      const extractFromAweme = core.douyin && core.douyin.extractFromAweme;
      if (extractFromAweme) {
        if (data.aweme_detail || data.awemeDetail) {
          extractFromAweme(data.aweme_detail || data.awemeDetail, outMedia, outHints);
        }
        if (Array.isArray(data.aweme_list)) {
          data.aweme_list.forEach(function (a) { extractFromAweme(a, outMedia, outHints); });
        }
        if (Array.isArray(data.item_list)) {
          data.item_list.forEach(function (a) { extractFromAweme(a, outMedia, outHints); });
        }
      }
      scanGenericJson(data, outMedia, outHints);
      if (outHints.length) core.emitMetaHints(outHints);
      if (outMedia.length) core.emitMediaBatch(outMedia);
      return true;
    },
    scanInitialState: parseRenderData
  });
})();
