(function () {
  'use strict';

  const core = window[Symbol.for('__va.injected.core__')];
  if (!core || !core.IS_BILI) return;

  const BILI_QN_LABELS = {
    127: '8K 超高清',
    126: '杜比视界',
    125: 'HDR 真彩',
    120: '4K 超清',
    116: '1080P 60帧',
    112: '1080P+ 高码率',
    80: '1080P 高清',
    74: '720P 60帧',
    64: '720P 高清',
    32: '480P 清晰',
    16: '360P 流畅'
  };

  const BILI_CODEC_MAP = {
    7: 'H.264',
    12: 'HEVC',
    13: 'AV1'
  };

  const biliPageMeta = {
    bvid: '',
    aid: '',
    cid: 0,
    epId: '',
    title: '',
    partTitle: '',
    partIndex: 1,
    author: '',
    cover: '',
    duration: 0,
    pages: []
  };

  let prevBiliTargetTitle = '';
  let prevBiliTargetAuthor = '';
  let lastBiliPlay = null; // newest accepted playurl response: { routeKey, data, reqUrl }

  const MAX_FEED_META = 200;
  const biliFeedMetaMap = new Map(); // bvid -> { bvid, aid, cid, title, author, cover, duration }
  const biliAidToBvidMap = new Map(); // aid str -> bvid
  const biliCidToBvidMap = new Map(); // cid str -> bvid

  const BILI_XOR_CODE = BigInt('23442827791579');
  const BILI_MAX_AID = BigInt(1) << BigInt(51);
  const BILI_BASE = BigInt(58);
  const BILI_ALPHABET = 'FcwAPNKTMug3GV5Lj7EJnHpWsx4tb8haYeviqBz6rkCy12mUSDQX9RdoZf';

  function aidToBvid(rawAid) {
    if (rawAid === null || rawAid === undefined) return '';
    const cleaned = String(rawAid).trim().replace(/^av/i, '');
    if (!/^\d+$/.test(cleaned)) return '';
    let n;
    try {
      n = BigInt(cleaned);
    } catch (_) {
      return '';
    }
    if (n <= BigInt(0) || n >= BILI_MAX_AID) return '';
    const bytes = ['B', 'V', '1', '0', '0', '0', '0', '0', '0', '0', '0', '0'];
    let idx = bytes.length - 1;
    let tmp = (n | BILI_MAX_AID) ^ BILI_XOR_CODE;
    const zero = BigInt(0);
    while (tmp > zero && idx >= 3) {
      bytes[idx] = BILI_ALPHABET[Number(tmp % BILI_BASE)];
      tmp = tmp / BILI_BASE;
      idx -= 1;
    }
    const t1 = bytes[3]; bytes[3] = bytes[9]; bytes[9] = t1;
    const t2 = bytes[4]; bytes[4] = bytes[7]; bytes[7] = t2;
    return bytes.join('');
  }

  function decodeBiliHtmlText(raw) {
    if (!raw || typeof raw !== 'string') return '';
    return raw
      .replace(/<[^>]+>/g, '')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .trim();
  }

  function parseBiliDurationVal(val) {
    if (typeof val === 'number' && Number.isFinite(val) && val > 0) return Math.round(val);
    if (typeof val === 'string' && val.trim()) {
      const s = val.trim();
      if (/^\d+$/.test(s)) return parseInt(s, 10) || 0;
      const parts = s.split(':').map(function (p) { return parseInt(p, 10) || 0; });
      if (parts.length === 2) return parts[0] * 60 + parts[1];
      if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
    }
    return 0;
  }

  function recordBiliFeedMetaItem(it) {
    if (!it || typeof it !== 'object') return;
    const rawAid = it.aid || (it.goto === 'av' ? it.id : '') || '';
    const aidStr = rawAid ? String(rawAid) : '';
    const bvid = it.bvid ? String(it.bvid) : (aidStr ? aidToBvid(aidStr) : '');
    if (!bvid) return;
    const cidStr = it.cid ? String(it.cid) : '';
    const title = decodeBiliHtmlText(it.title || '');
    const author = decodeBiliHtmlText((it.owner && it.owner.name) || it.author || '');
    const cover = it.pic ? stripBiliImageResizeLocal(it.pic) : '';
    const duration = parseBiliDurationVal(it.duration || it.length);

    if (biliFeedMetaMap.has(bvid)) biliFeedMetaMap.delete(bvid);
    biliFeedMetaMap.set(bvid, {
      bvid: bvid,
      aid: aidStr,
      cid: cidStr,
      title: title,
      author: author,
      cover: cover,
      duration: duration
    });
    if (aidStr) biliAidToBvidMap.set(aidStr, bvid);
    if (cidStr) biliCidToBvidMap.set(cidStr, bvid);
    if (biliFeedMetaMap.size > MAX_FEED_META) {
      const oldestKey = biliFeedMetaMap.keys().next().value;
      if (oldestKey !== undefined) {
        const old = biliFeedMetaMap.get(oldestKey);
        biliFeedMetaMap.delete(oldestKey);
        if (old && old.aid && biliAidToBvidMap.get(old.aid) === oldestKey) biliAidToBvidMap.delete(old.aid);
        if (old && old.cid && biliCidToBvidMap.get(old.cid) === oldestKey) biliCidToBvidMap.delete(old.cid);
      }
    }
  }

  function collectBiliFeedMeta(data) {
    if (!data || typeof data !== 'object' || !data.data || typeof data.data !== 'object') return;
    const d = data.data;
    if (Array.isArray(d.item)) d.item.forEach(recordBiliFeedMetaItem);
    if (Array.isArray(d.list)) d.list.forEach(recordBiliFeedMetaItem);
    if (d.list && Array.isArray(d.list.vlist)) d.list.vlist.forEach(recordBiliFeedMetaItem);
    if (Array.isArray(d.result)) {
      d.result.forEach(function (entry) {
        if (!entry || typeof entry !== 'object') return;
        if (entry.result_type === 'video' && Array.isArray(entry.data)) {
          entry.data.forEach(recordBiliFeedMetaItem);
        } else if (entry.bvid || entry.aid) {
          recordBiliFeedMetaItem(entry);
        }
      });
    }
  }

  const BILI_SITE_SEGMENT_RE = /\s*[-_–|]\s*(?:哔哩哔哩|bilibili)\s*$/i;

  function stripBiliImageResizeLocal(url) {
    let u = core.upgradeHttps(url);
    if (!u) return '';
    if (/hdslb\.com/i.test(u)) u = u.replace(/@[^/?#]*(\?|$)/, '$1');
    return u;
  }

  function getBiliUrlIdentity() {
    const pathname = location.pathname || '';
    const bvMatch = pathname.match(/\/video\/(BV[a-zA-Z0-9]+)/i);
    const epMatch = pathname.match(/\/bangumi\/play\/ep(\d+)/i);
    let part = 1;
    try {
      const p = parseInt(new URLSearchParams(location.search).get('p') || '1', 10);
      if (Number.isFinite(p) && p > 0) part = p;
    } catch (err) {
      core.debugLog('bilibili', 'parse ?p= failed', err);
    }
    return {
      urlBvid: bvMatch ? bvMatch[1] : '',
      urlEpId: epMatch ? epMatch[1] : '',
      urlPart: part
    };
  }

  const initialBiliIdentity = getBiliUrlIdentity();

  function cleanBiliTitle(raw) {
    if (!raw || typeof raw !== 'string') return '';
    const t = raw.trim();
    if (t.includes('干杯~') || t.includes('(゜-゜)')) return '';
    let cleaned = t.replace(/\s*[-_]\s*(?:番剧|国创|电影|电视剧|纪录片|综艺)\s*[-_].*(?:哔哩哔哩|bilibili)\s*$/i, '').trim();
    while (BILI_SITE_SEGMENT_RE.test(cleaned)) cleaned = cleaned.replace(BILI_SITE_SEGMENT_RE, '').trim();
    return /^(?:哔哩哔哩|bilibili)$/i.test(cleaned) ? '' : cleaned;
  }

  function getCurrentBiliRouteKey() {
    const id = getBiliUrlIdentity();
    if (id.urlBvid) return 'bili:' + id.urlBvid + '_p' + (id.urlPart || 1);
    if (id.urlEpId) return 'bili:ep' + id.urlEpId;
    return '';
  }

  function refreshBiliMetaFromDom() {
    if (!biliPageMeta.title) {
      const h1 = document.querySelector('h1.video-title, .video-info-title h1, #viewbox_report h1, [class*="mediainfo_mediaTitle"]');
      const domTitle = h1 && h1.textContent ? cleanBiliTitle(h1.textContent.slice(0, 120)) : '';
      if (domTitle && domTitle !== prevBiliTargetTitle) biliPageMeta.title = domTitle;
    }
    if (!biliPageMeta.author) {
      const up = document.querySelector('.up-info-container .up-name, .up-detail-top .up-name, .up-detail-top .name, .membersinfo-upcard .staff-name, [class*="upinfo_upName"]');
      const domAuthor = up && up.textContent ? up.textContent.trim().slice(0, 60) : '';
      if (domAuthor && domAuthor !== prevBiliTargetAuthor) biliPageMeta.author = domAuthor;
    }
  }

  function emitBiliCoverIfPresent(outMedia) {
    if (!biliPageMeta.cover) return;
    const origCover = stripBiliImageResizeLocal(biliPageMeta.cover);
    if (!origCover) return;
    outMedia.push({
      url: origCover,
      mediaType: 'image',
      isOriginalImage: true,
      isCover: true,
      awemeId: (biliPageMeta.bvid || 'bili') + '_cover',
      title: biliPageMeta.title || cleanBiliTitle(document.title),
      author: biliPageMeta.author || '',
      cover: origCover,
      platform: 'bilibili',
      source: 'api',
      pageUrl: location.href,
      referer: location.href,
      ts: Date.now()
    });
  }

  function resetBiliMetaIfTargetChanged(urlBvid, urlEpId, urlPart) {
    const targetChanged =
      (urlBvid && biliPageMeta.bvid && biliPageMeta.bvid !== urlBvid) ||
      (urlEpId && biliPageMeta.epId && biliPageMeta.epId !== urlEpId) ||
      (!urlBvid && !urlEpId && (biliPageMeta.bvid || biliPageMeta.epId));
    if (targetChanged) {
      if (biliPageMeta.title) prevBiliTargetTitle = biliPageMeta.title;
      if (biliPageMeta.author) prevBiliTargetAuthor = biliPageMeta.author;
      biliPageMeta.bvid = urlBvid || '';
      biliPageMeta.aid = '';
      biliPageMeta.cid = 0;
      biliPageMeta.epId = urlEpId || '';
      biliPageMeta.title = '';
      biliPageMeta.partTitle = '';
      biliPageMeta.partIndex = urlPart || 1;
      biliPageMeta.author = '';
      biliPageMeta.cover = '';
      biliPageMeta.duration = 0;
      biliPageMeta.pages = [];
      return;
    }
    if (urlBvid && !biliPageMeta.bvid) biliPageMeta.bvid = urlBvid;
    if (urlEpId && !biliPageMeta.epId) biliPageMeta.epId = urlEpId;
    if (urlPart && biliPageMeta.partIndex !== urlPart) {
      biliPageMeta.partIndex = urlPart;
      biliPageMeta.partTitle = '';
      biliPageMeta.cid = 0;
      if (Array.isArray(biliPageMeta.pages) && biliPageMeta.pages.length > 0) {
        const matched = biliPageMeta.pages.find(function (p) { return p.page === urlPart; });
        if (matched) {
          biliPageMeta.partTitle = matched.part ? String(matched.part).trim() : '';
          biliPageMeta.cid = Number(matched.cid) || 0;
          biliPageMeta.duration = Number(matched.duration) || biliPageMeta.duration;
        }
      }
    }
  }

  function getBiliCombinedTitle() {
    refreshBiliMetaFromDom();
    const docClean = cleanBiliTitle(document.title);
    let t = biliPageMeta.title || (docClean && docClean !== prevBiliTargetTitle ? docClean : '');
    if (t && biliPageMeta.partTitle && biliPageMeta.partTitle !== t) {
      t = t + '_P' + biliPageMeta.partIndex + '_' + biliPageMeta.partTitle;
    }
    return t;
  }

  function updateBiliMetaFromVideoData(rawVd, outMedia, outHints, extraCard) {
    if (!rawVd || typeof rawVd !== 'object') return;
    const vd = (rawVd.View || rawVd.view) || rawVd;
    if (!vd || typeof vd !== 'object') return;
    const id = getBiliUrlIdentity();
    resetBiliMetaIfTargetChanged(id.urlBvid, id.urlEpId, id.urlPart);
    if (id.urlBvid && vd.bvid && String(vd.bvid) !== id.urlBvid) return;

    if (vd.bvid) biliPageMeta.bvid = String(vd.bvid);
    if (vd.aid) biliPageMeta.aid = String(vd.aid);
    if (vd.cid) biliPageMeta.cid = Number(vd.cid) || biliPageMeta.cid;
    if (vd.title) biliPageMeta.title = String(vd.title).trim();
    if (vd.pic) biliPageMeta.cover = stripBiliImageResizeLocal(vd.pic);
    if (vd.duration) biliPageMeta.duration = Number(vd.duration) || biliPageMeta.duration;
    const ownerName = (vd.owner && vd.owner.name) ||
      (rawVd.Card && rawVd.Card.card && rawVd.Card.card.name) ||
      (extraCard && extraCard.name) || '';
    if (ownerName) biliPageMeta.author = String(ownerName).trim();
    if (Array.isArray(vd.pages)) biliPageMeta.pages = vd.pages;
    if (biliPageMeta.title) prevBiliTargetTitle = '';
    if (biliPageMeta.author) prevBiliTargetAuthor = '';

    const pIdx = id.urlPart || 1;
    biliPageMeta.partIndex = pIdx;
    biliPageMeta.partTitle = '';
    if (Array.isArray(vd.pages) && vd.pages.length > 1) {
      const matched = vd.pages.find(function (p) { return p.page === pIdx; }) || vd.pages[0];
      if (matched) {
        biliPageMeta.partTitle = matched.part ? String(matched.part).trim() : '';
        biliPageMeta.cid = Number(matched.cid) || biliPageMeta.cid;
        biliPageMeta.duration = Number(matched.duration) || biliPageMeta.duration;
      }
    }

    if (outHints && biliPageMeta.bvid && biliPageMeta.title) {
      outHints.push({
        awemeId: biliPageMeta.bvid + '_p' + biliPageMeta.partIndex,
        bvid: biliPageMeta.bvid,
        title: getBiliCombinedTitle(),
        author: biliPageMeta.author,
        cover: biliPageMeta.cover,
        authoritative: true,
        ts: Date.now()
      });
    }
    if (outMedia) emitBiliCoverIfPresent(outMedia);
  }

  function parseBiliRequestParams(reqUrl) {
    const out = { bvid: '', aid: '', cid: 0, epId: '' };
    if (!reqUrl) return out;
    try {
      const u = new URL(reqUrl, location.href);
      out.bvid = u.searchParams.get('bvid') || '';
      out.aid = u.searchParams.get('avid') || u.searchParams.get('aid') || '';
      out.cid = parseInt(u.searchParams.get('cid') || '0', 10) || 0;
      out.epId = u.searchParams.get('ep_id') || '';
    } catch (err) {
      core.debugLog('bilibili', 'parseBiliRequestParams failed', err);
    }
    return out;
  }

  function rankBiliCdnUrl(url) {
    let h = '';
    try {
      h = new URL(url).hostname.toLowerCase();
    } catch (_) {
      return 2;
    }
    if (
      /mcdn\.bilivideo\.cn/i.test(h) ||
      /szbdyd\.com/i.test(h) ||
      /^xy\d+x\d+/i.test(h) ||
      /pcdn/i.test(h) ||
      /^\d{1,3}(?:\.\d{1,3}){3}$/.test(h) ||
      h.includes(':')
    ) {
      return 2;
    }
    if (
      /^upos-.*mirror.*\.bilivideo\.com$/i.test(h) ||
      /^upos-.*estgoss.*\.bilivideo\.com$/i.test(h) ||
      /^upos-.*\.bilivideo\.com$/i.test(h)
    ) {
      return 0;
    }
    return 1;
  }

  function sortBiliCdnUrls(urls) {
    if (!Array.isArray(urls) || urls.length <= 1) return Array.isArray(urls) ? urls.slice() : [];
    return urls
      .map(function (u, idx) { return { u: u, r: rankBiliCdnUrl(u), idx: idx }; })
      .sort(function (a, b) { return (a.r - b.r) || (a.idx - b.idx); })
      .map(function (entry) { return entry.u; });
  }

  function pickBestBiliAudio(dash) {
    const candidates = [];
    if (Array.isArray(dash.audio)) candidates.push.apply(candidates, dash.audio);
    if (dash.dolby && Array.isArray(dash.dolby.audio)) candidates.push.apply(candidates, dash.dolby.audio);
    if (dash.flac && dash.flac.audio && typeof dash.flac.audio === 'object') candidates.push(dash.flac.audio);

    let bestAudio = null;
    candidates.forEach(function (a) {
      if (!a) return;
      const u = core.upgradeHttps(a.baseUrl || a.base_url || '');
      if (!u) return;
      const backups = core.pickAllUrlsFromArray(a.backupUrl || a.backup_url);
      const ranked = sortBiliCdnUrls([u].concat(backups.filter(function (b) { return b !== u; })));
      const isStdAac = Number(a.id) >= 30200 && Number(a.id) <= 30290;
      const score = (isStdAac ? 1e12 : 0) + (Number(a.id) || 0) * 10000000 + (Number(a.bandwidth) || 0);
      if (!bestAudio || score > bestAudio.score) {
        bestAudio = {
          url: ranked[0],
          fallbackUrls: ranked.slice(1),
          bandwidth: Number(a.bandwidth) || 0,
          score: score
        };
      }
    });
    return bestAudio;
  }

  function extractBiliPlayInfo(playData, outMedia, reqUrl) {
    if (!playData || typeof playData !== 'object') return;
    const payload = playData.data || playData.result || playData;
    if (!payload || typeof payload !== 'object') return;
    const info = payload.video_info && typeof payload.video_info === 'object' ? payload.video_info : payload;

    const pageId = getBiliUrlIdentity();
    resetBiliMetaIfTargetChanged(pageId.urlBvid, pageId.urlEpId, pageId.urlPart);
    const reqParams = parseBiliRequestParams(reqUrl);

    if (pageId.urlBvid) {
      if (reqParams.bvid && reqParams.bvid !== pageId.urlBvid) return;
      if (reqParams.aid && biliPageMeta.bvid === pageId.urlBvid && biliPageMeta.aid && reqParams.aid !== biliPageMeta.aid) return;
      if (reqParams.cid && biliPageMeta.bvid === pageId.urlBvid && biliPageMeta.cid && reqParams.cid !== biliPageMeta.cid) return;
    } else if (pageId.urlEpId) {
      if (reqParams.epId && reqParams.epId !== pageId.urlEpId) return;
    }

    const isOnDetailPage = !!(pageId.urlBvid || pageId.urlEpId);
    const resolvedFeedBvid =
      pageId.urlBvid ||
      reqParams.bvid ||
      (reqParams.aid ? (biliAidToBvidMap.get(reqParams.aid) || aidToBvid(reqParams.aid)) : '') ||
      (reqParams.cid ? (biliCidToBvidMap.get(String(reqParams.cid)) || '') : '');
    const feedMeta = !isOnDetailPage && resolvedFeedBvid ? biliFeedMetaMap.get(resolvedFeedBvid) : null;

    const title = isOnDetailPage ? getBiliCombinedTitle() : ((feedMeta && feedMeta.title) || '');
    const author = isOnDetailPage ? (biliPageMeta.author || '') : ((feedMeta && feedMeta.author) || '');
    const cover = isOnDetailPage ? (biliPageMeta.cover || '') : ((feedMeta && feedMeta.cover) || '');
    const bvid = resolvedFeedBvid || (reqParams.cid ? ('cid_' + reqParams.cid) : ('bili_' + Date.now().toString(36)));
    const epId = pageId.urlEpId || reqParams.epId || '';
    const pIdx = pageId.urlPart || 1;
    const idPrefix = epId ? ('ep' + epId) : (isOnDetailPage ? (bvid + '_p' + pIdx) : bvid);

    if (info.dash && typeof info.dash === 'object') {
      const dash = info.dash;
      const durSec = Number(dash.duration) || Number(info.timelength ? info.timelength / 1000 : 0) || biliPageMeta.duration || 0;
      const bestAudio = pickBestBiliAudio(dash);

      if (bestAudio && Array.isArray(dash.video) && dash.video.length) {
        const grouped = new Map();
        dash.video.forEach(function (v) {
          if (!v) return;
          const u = core.upgradeHttps(v.baseUrl || v.base_url || '');
          if (!u) return;
          const qn = Number(v.id) || 0;
          const cid = Number(v.codecid) || 7;
          const bw = Number(v.bandwidth) || 0;
          const key = qn + '_' + cid;
          const prev = grouped.get(key);
          if (!prev || bw > prev.bandwidth) {
            const backups = core.pickAllUrlsFromArray(v.backupUrl || v.backup_url);
            const ranked = sortBiliCdnUrls([u].concat(backups.filter(function (b) { return b !== u; })));
            grouped.set(key, {
              qn: qn,
              codecid: cid,
              codec: BILI_CODEC_MAP[cid] || 'H.264',
              quality: BILI_QN_LABELS[qn] || (v.height ? v.height + 'P' : '未知'),
              width: Number(v.width) || 0,
              height: Number(v.height) || 0,
              bandwidth: bw,
              url: ranked[0],
              fallbackUrls: ranked.slice(1)
            });
          }
        });

        const all = Array.from(grouped.values());
        const h264s = all.filter(function (x) { return x.codecid === 7; }).sort(function (a, b) { return b.qn - a.qn || b.bandwidth - a.bandwidth; });
        const others = all.filter(function (x) { return x.codecid !== 7; }).sort(function (a, b) { return b.qn - a.qn || b.bandwidth - a.bandwidth; });
        const ordered = [];
        if (h264s[0]) ordered.push(h264s[0]);
        others.forEach(function (x) {
          if (!h264s[0] || x.qn > h264s[0].qn || ordered.length < 3) ordered.push(x);
        });
        h264s.slice(1).forEach(function (x) { ordered.push(x); });

        ordered.slice(0, 5).forEach(function (v) {
          const estSize = durSec > 0 ? Math.round(((v.bandwidth + bestAudio.bandwidth) * durSec) / 8) : 0;
          outMedia.push({
            url: v.url,
            videoFallbackUrls: v.fallbackUrls,
            audioUrl: bestAudio.url,
            audioFallbackUrls: bestAudio.fallbackUrls,
            mediaType: 'dash',
            codec: v.codec,
            quality: v.quality,
            width: v.width,
            height: v.height,
            duration: Math.round(durSec * 10) / 10,
            size: estSize,
            awemeId: idPrefix + '_q' + v.qn + '_' + v.codec,
            title: title,
            author: author,
            cover: cover,
            platform: 'bilibili',
            source: 'api',
            pageUrl: location.href,
            referer: location.href,
            ts: Date.now()
          });
        });
        return;
      }
    }

    if (Array.isArray(info.durl) && info.durl.length && info.durl[0].url) {
      const d = info.durl[0];
      const u = core.upgradeHttps(d.url);
      const backups = core.pickAllUrlsFromArray(d.backup_url).filter(function (b) { return b !== u; });
      const ranked = sortBiliCdnUrls([u].concat(backups));
      outMedia.push({
        url: ranked[0],
        fallbackUrls: ranked.slice(1),
        mediaType: 'video',
        codec: 'H.264',
        quality: BILI_QN_LABELS[Number(info.quality)] || '',
        size: Number(d.size) || 0,
        duration: d.length ? Math.round((Number(d.length) / 1000) * 10) / 10 : biliPageMeta.duration || 0,
        awemeId: idPrefix + '_durl',
        title: title,
        author: author,
        cover: cover,
        platform: 'bilibili',
        source: 'api',
        pageUrl: location.href,
        referer: location.href,
        ts: Date.now()
      });
    }
  }

  function extractBiliOpus(data, outMedia) {
    if (!data || typeof data !== 'object') return;
    const item = (data.data && data.data.item) || data.item || (data.detail && data.detail.modules ? data.detail : null);
    if (!item || typeof item !== 'object') return;

    let title = '';
    let author = '';
    const id = String(item.id_str || item.id || 'opus');
    const pics = [];

    if (item.modules && !Array.isArray(item.modules)) {
      if (item.modules.module_author && item.modules.module_author.name) {
        author = String(item.modules.module_author.name).trim();
      }
      const dyn = item.modules.module_dynamic;
      if (dyn && dyn.major) {
        if (dyn.major.opus) {
          title = (dyn.major.opus.title || (dyn.major.opus.summary && dyn.major.opus.summary.text) || '').trim().slice(0, 80);
          if (Array.isArray(dyn.major.opus.pics)) {
            dyn.major.opus.pics.forEach(function (p) { if (p && p.url) pics.push(p); });
          }
        }
        if (dyn.major.draw && Array.isArray(dyn.major.draw.items)) {
          dyn.major.draw.items.forEach(function (p) { if (p && p.src) pics.push({ url: p.src, width: p.width, height: p.height }); });
        }
      }
    }

    if (Array.isArray(item.modules)) {
      item.modules.forEach(function (mod) {
        if (!mod || typeof mod !== 'object') return;
        if (mod.module_type === 'MODULE_TYPE_TITLE' && mod.module_title && mod.module_title.text) {
          title = String(mod.module_title.text).trim().slice(0, 80);
        }
        if (mod.module_type === 'MODULE_TYPE_AUTHOR' && mod.module_author && mod.module_author.name) {
          author = String(mod.module_author.name).trim();
        }
        if (mod.module_type === 'MODULE_TYPE_CONTENT' && mod.module_content && Array.isArray(mod.module_content.paragraphs)) {
          mod.module_content.paragraphs.forEach(function (para) {
            if (para && para.para_type === 2 && para.pic && Array.isArray(para.pic.pics)) {
              para.pic.pics.forEach(function (p) { if (p && p.url) pics.push(p); });
            }
          });
        }
      });
    }

    if (!pics.length) return;
    if (!title) title = cleanBiliTitle(document.title);

    pics.forEach(function (p, idx) {
      const origUrl = stripBiliImageResizeLocal(p.url);
      if (!origUrl) return;
      outMedia.push({
        url: origUrl,
        mediaType: 'image',
        isOriginalImage: true,
        imageIndex: idx,
        width: Number(p.width) || 0,
        height: Number(p.height) || 0,
        awemeId: 'opus_' + id,
        title: title,
        author: author,
        cover: origUrl,
        platform: 'bilibili',
        source: 'api',
        pageUrl: location.href,
        referer: 'https://www.bilibili.com/',
        ts: Date.now()
      });
    });
  }

  core.registerSite({
    id: 'bilibili',
    precheckUrl: function (u) {
      return /(playurl|web-interface\/(?:wbi\/)?view|web-dynamic\/v1\/detail|pgc\/view\/web\/season|web-interface\/(?:wbi\/)?index\/top\/(?:feed\/)?rcmd|web-interface\/popular|web-interface\/(?:wbi\/)?search|space\/(?:wbi\/)?arc\/search)/i.test(u);
    },
    shouldInspectText: function (reqUrl) {
      return /(playurl|web-interface\/(?:wbi\/)?view|web-dynamic\/v1\/detail|pgc\/view\/web\/season|web-interface\/(?:wbi\/)?index\/top\/(?:feed\/)?rcmd|web-interface\/popular|web-interface\/(?:wbi\/)?search|space\/(?:wbi\/)?arc\/search)/i.test(reqUrl);
    },
    processJson: function (urlStr, data) {
      const outMedia = [];
      const outHints = [];
      if (/\/x\/web-interface\/(?:wbi\/)?view/i.test(urlStr) && data.data) {
        updateBiliMetaFromVideoData(data.data, outMedia, outHints);
      } else if (/\/(?:x\/web-interface\/(?:wbi\/)?index\/top\/(?:feed\/)?rcmd|x\/web-interface\/popular|x\/web-interface\/(?:wbi\/)?search|x\/space\/(?:wbi\/)?arc\/search)/i.test(urlStr)) {
        collectBiliFeedMeta(data);
        return true;
      } else if (/\/(?:x\/player\/(?:wbi\/)?playurl|pgc\/player\/web\/(?:v2\/)?playurl|pugv\/player\/web\/playurl)/i.test(urlStr)) {
        extractBiliPlayInfo(data, outMedia, urlStr);
        const rk = getCurrentBiliRouteKey();
        if (outMedia.length && rk) lastBiliPlay = { routeKey: rk, data: data, reqUrl: urlStr };
      } else if (/\/x\/polymer\/web-dynamic\/v1\/detail/i.test(urlStr)) {
        extractBiliOpus(data, outMedia);
      } else if (/\/pgc\/view\/web\/season/i.test(urlStr) && data.result) {
        const resObj = data.result;
        const pageId = getBiliUrlIdentity();
        const seasonTitle = resObj.title ? String(resObj.title).trim() : '';
        let epTitle = '';
        let epCover = '';
        if (pageId.urlEpId && Array.isArray(resObj.episodes)) {
          const ep = resObj.episodes.find(function (e) { return e && String(e.id || e.ep_id) === pageId.urlEpId; });
          if (ep) {
            epTitle = (ep.share_copy || ep.long_title || ep.title || '').trim();
            if (ep.cover) epCover = stripBiliImageResizeLocal(ep.cover);
          }
        }
        const combined = epTitle && seasonTitle && !epTitle.includes(seasonTitle)
          ? (seasonTitle + '_' + epTitle)
          : (epTitle || seasonTitle);
        if (combined) {
          biliPageMeta.title = combined;
          prevBiliTargetTitle = '';
        }
        if (epCover || resObj.cover) {
          biliPageMeta.cover = epCover || stripBiliImageResizeLocal(resObj.cover);
          emitBiliCoverIfPresent(outMedia);
        }
        if (pageId.urlEpId && biliPageMeta.title) {
          outHints.push({
            awemeId: 'ep' + pageId.urlEpId,
            title: biliPageMeta.title,
            author: biliPageMeta.author || '',
            cover: biliPageMeta.cover || '',
            authoritative: true,
            ts: Date.now()
          });
        }
      }
      if (outHints.length) core.emitMetaHints(outHints);
      if (outMedia.length) core.emitMediaBatch(outMedia);
      return true;
    },
    scanInitialState: function () {
      try {
        const pageId = getBiliUrlIdentity();
        resetBiliMetaIfTargetChanged(pageId.urlBvid, pageId.urlEpId, pageId.urlPart);
        const outMedia = [];
        const outHints = [];
        const init = window.__INITIAL_STATE__;
        let initMatchesCurrent = false;

        if (init && typeof init === 'object') {
          if (init.videoData && (!pageId.urlBvid || String(init.videoData.bvid) === pageId.urlBvid)) {
            updateBiliMetaFromVideoData(init.videoData, outMedia, outHints);
            initMatchesCurrent = true;
          }
          if (init.epInfo && typeof init.epInfo === 'object') {
            const epIdStr = init.epInfo.id ? String(init.epInfo.id) : '';
            if (!pageId.urlEpId || epIdStr === pageId.urlEpId) {
              if (epIdStr) biliPageMeta.epId = epIdStr;
              if (init.epInfo.bvid) biliPageMeta.bvid = String(init.epInfo.bvid);
              if (init.epInfo.cid) biliPageMeta.cid = Number(init.epInfo.cid) || biliPageMeta.cid;
              const mainTitle = (init.mediaInfo && init.mediaInfo.title) || (init.h1Title || '');
              const epTitle = init.epInfo.share_copy || init.epInfo.long_title || init.epInfo.titleFormat || '';
              if (epTitle || mainTitle) biliPageMeta.title = (epTitle || mainTitle).trim();
              if (init.epInfo.cover) {
                biliPageMeta.cover = stripBiliImageResizeLocal(init.epInfo.cover);
                emitBiliCoverIfPresent(outMedia);
              }
              if (epIdStr && biliPageMeta.title) {
                prevBiliTargetTitle = '';
                outHints.push({
                  awemeId: 'ep' + epIdStr,
                  title: biliPageMeta.title,
                  author: biliPageMeta.author || '',
                  cover: biliPageMeta.cover || '',
                  authoritative: true,
                  ts: Date.now()
                });
              }
              initMatchesCurrent = true;
            }
          }
          if (init.detail && Array.isArray(init.detail.modules)) {
            extractBiliOpus({ detail: init.detail }, outMedia);
          }
        }

        const isStillInitialPart =
          (!pageId.urlBvid || pageId.urlBvid === initialBiliIdentity.urlBvid) &&
          (!pageId.urlEpId || pageId.urlEpId === initialBiliIdentity.urlEpId) &&
          pageId.urlPart === initialBiliIdentity.urlPart;

        const curRk = getCurrentBiliRouteKey();
        if (lastBiliPlay && curRk && lastBiliPlay.routeKey === curRk) {
          extractBiliPlayInfo(lastBiliPlay.data, outMedia, lastBiliPlay.reqUrl);
        } else if (isStillInitialPart && initMatchesCurrent && window.__playinfo__ && typeof window.__playinfo__ === 'object') {
          extractBiliPlayInfo(window.__playinfo__, outMedia, '');
        }
        if (outHints.length) core.emitMetaHints(outHints);
        if (outMedia.length) core.emitMediaBatch(outMedia);
      } catch (err) {
        core.debugLog('bilibili', 'scanInitialState failed', err);
      }
    },
    inspectVideo: function (videoEl) {
      const id = getBiliUrlIdentity();
      if (id.urlBvid || id.urlEpId) {
        const awId = id.urlEpId ? ('ep' + id.urlEpId) : (id.urlBvid + '_p' + (id.urlPart || 1));
        const info = {
          awemeId: awId,
          title: getBiliCombinedTitle(),
          author: biliPageMeta.author || '',
          cover: biliPageMeta.cover || videoEl.poster || '',
          duration: biliPageMeta.duration || (Number.isFinite(videoEl.duration) ? Math.round(videoEl.duration * 10) / 10 : 0)
        };
        core.cacheInspectedVideo(videoEl, info);
        core.stampAndEmitResolved(videoEl, info);
        return true;
      }
      const rawCardId = core.findCardLinkId(videoEl, 'bili');
      const cardBv = /^av\d+$/i.test(rawCardId) ? (aidToBvid(rawCardId.slice(2)) || rawCardId) : rawCardId;
      if (cardBv) {
        const meta = biliFeedMetaMap.get(cardBv);
        const info = {
          awemeId: cardBv,
          title: (meta && meta.title) || '',
          author: (meta && meta.author) || '',
          cover: (meta && meta.cover) || videoEl.poster || '',
          duration: (meta && meta.duration) || (Number.isFinite(videoEl.duration) ? Math.round(videoEl.duration * 10) / 10 : 0)
        };
        core.cacheInspectedVideo(videoEl, info);
        core.stampAndEmitResolved(videoEl, info);
        return true;
      }
      return false;
    }
  });
})();
