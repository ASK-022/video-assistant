(function (root) {
  'use strict';

  // Pure-JS lossless ISO-BMFF remuxer for Bilibili DASH fMP4 (video.m4s + audio.m4s)
  // Outputs a standard non-fragmented interleaved MP4 compatible with Jianying/PR/WMP/VLC.

  function readAscii4(u8, offset) {
    return (
      String.fromCharCode(u8[offset]) +
      String.fromCharCode(u8[offset + 1]) +
      String.fromCharCode(u8[offset + 2]) +
      String.fromCharCode(u8[offset + 3])
    );
  }

  function writeAscii4(u8, offset, str) {
    u8[offset] = str.charCodeAt(0) & 0xff;
    u8[offset + 1] = str.charCodeAt(1) & 0xff;
    u8[offset + 2] = str.charCodeAt(2) & 0xff;
    u8[offset + 3] = str.charCodeAt(3) & 0xff;
  }

  function readU64(dv, offset) {
    const hi = dv.getUint32(offset, false);
    const lo = dv.getUint32(offset + 4, false);
    return hi * 4294967296 + lo;
  }

  function writeU64(dv, offset, value) {
    const hi = Math.floor(value / 4294967296);
    const lo = value - hi * 4294967296;
    dv.setUint32(offset, hi >>> 0, false);
    dv.setUint32(offset + 4, lo >>> 0, false);
  }

  function box(type, payloads) {
    let totalPayload = 0;
    for (let i = 0; i < payloads.length; i++) {
      totalPayload += payloads[i].byteLength;
    }
    const out = new Uint8Array(8 + totalPayload);
    const dv = new DataView(out.buffer);
    dv.setUint32(0, out.byteLength, false);
    writeAscii4(out, 4, type);
    let pos = 8;
    for (let i = 0; i < payloads.length; i++) {
      out.set(payloads[i], pos);
      pos += payloads[i].byteLength;
    }
    return out;
  }

  function fullBox(type, version, flags, payload) {
    const body = new Uint8Array(4 + payload.byteLength);
    body[0] = version & 0xff;
    body[1] = (flags >>> 16) & 0xff;
    body[2] = (flags >>> 8) & 0xff;
    body[3] = flags & 0xff;
    body.set(payload, 4);
    return box(type, [body]);
  }

  function stripLeadingGarbage(rawU8) {
    if (!rawU8 || rawU8.byteLength < 12) {
      throw new Error('媒体轨道数据过短，无法解析');
    }
    if (readAscii4(rawU8, 4) === 'ftyp') {
      return rawU8;
    }
    const limit = Math.min(rawU8.byteLength - 8, 64);
    for (let i = 4; i <= limit; i++) {
      if (
        rawU8[i] === 0x66 && // 'f'
        rawU8[i + 1] === 0x74 && // 't'
        rawU8[i + 2] === 0x79 && // 'y'
        rawU8[i + 3] === 0x70 // 'p'
      ) {
        return rawU8.subarray(i - 4);
      }
    }
    return rawU8;
  }

  function parseBoxes(u8, start, end) {
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    const boxes = [];
    let pos = start;
    while (pos + 8 <= end) {
      let size = dv.getUint32(pos, false);
      const type = readAscii4(u8, pos + 4);
      let headerSize = 8;
      if (size === 1) {
        if (pos + 16 > end) break;
        size = readU64(dv, pos + 8);
        headerSize = 16;
      } else if (size === 0) {
        size = end - pos;
      }
      if (size < headerSize || pos + size > end) {
        break;
      }
      boxes.push({
        type: type,
        start: pos,
        dataStart: pos + headerSize,
        end: pos + size,
        size: size
      });
      pos += size;
    }
    return boxes;
  }

  function findChild(boxes, type) {
    for (let i = 0; i < boxes.length; i++) {
      if (boxes[i].type === type) return boxes[i];
    }
    return null;
  }

  function parseFmp4Track(inputU8) {
    const u8 = stripLeadingGarbage(inputU8);
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    const topBoxes = parseBoxes(u8, 0, u8.byteLength);

    const moovBox = findChild(topBoxes, 'moov');
    if (!moovBox) {
      throw new Error('未在 m4s 流中找到 moov 头信息');
    }

    const moovChildren = parseBoxes(u8, moovBox.dataStart, moovBox.end);
    const trakBox = findChild(moovChildren, 'trak');
    if (!trakBox) {
      throw new Error('未在 m4s 流中找到 trak 轨道信息');
    }

    const trackInfo = {
      width: 0,
      height: 0,
      volume: 0,
      matrix: new Uint8Array([
        0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
        0x00, 0x00, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
        0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x40, 0x00, 0x00, 0x00
      ]),
      timescale: 1000,
      language: 0x55c4, // 'und'
      handlerType: 'vide',
      hdlrRaw: null,
      mediaHeaderRaw: null, // vmhd or smhd
      dinfRaw: null,
      stsdRaw: null,
      editMediaTime: 0,
      trex: {
        trackId: 1,
        defaultSampleDescriptionIndex: 1,
        defaultSampleDuration: 0,
        defaultSampleSize: 0,
        defaultSampleFlags: 0
      },
      samples: [],
      totalDuration: 0,
      hasCto: false,
      hasNegativeCto: false
    };

    // Parse mvex/trex defaults
    const mvexBox = findChild(moovChildren, 'mvex');
    if (mvexBox) {
      const trexBox = findChild(parseBoxes(u8, mvexBox.dataStart, mvexBox.end), 'trex');
      if (trexBox && trexBox.end - trexBox.dataStart >= 24) {
        const p = trexBox.dataStart + 4; // skip version+flags
        trackInfo.trex.trackId = dv.getUint32(p, false);
        trackInfo.trex.defaultSampleDescriptionIndex = dv.getUint32(p + 4, false);
        trackInfo.trex.defaultSampleDuration = dv.getUint32(p + 8, false);
        trackInfo.trex.defaultSampleSize = dv.getUint32(p + 12, false);
        trackInfo.trex.defaultSampleFlags = dv.getUint32(p + 16, false);
      }
    }

    const trakChildren = parseBoxes(u8, trakBox.dataStart, trakBox.end);

    // tkhd
    const tkhdBox = findChild(trakChildren, 'tkhd');
    if (tkhdBox) {
      const ver = u8[tkhdBox.dataStart];
      const base = tkhdBox.dataStart;
      if (ver === 1 && tkhdBox.end - base >= 96) {
        trackInfo.volume = dv.getUint16(base + 48, false);
        trackInfo.matrix = u8.slice(base + 52, base + 88);
        trackInfo.width = dv.getUint32(base + 88, false);
        trackInfo.height = dv.getUint32(base + 92, false);
      } else if (ver === 0 && tkhdBox.end - base >= 84) {
        trackInfo.volume = dv.getUint16(base + 36, false);
        trackInfo.matrix = u8.slice(base + 40, base + 76);
        trackInfo.width = dv.getUint32(base + 76, false);
        trackInfo.height = dv.getUint32(base + 80, false);
      }
    }

    // edts / elst (preserve first non-empty mediaTime offset for B-frame A/V sync)
    const edtsBox = findChild(trakChildren, 'edts');
    if (edtsBox) {
      const elstBox = findChild(parseBoxes(u8, edtsBox.dataStart, edtsBox.end), 'elst');
      if (elstBox) {
        const ver = u8[elstBox.dataStart];
        const entryCount = dv.getUint32(elstBox.dataStart + 4, false);
        let p = elstBox.dataStart + 8;
        for (let i = 0; i < entryCount; i++) {
          if (ver === 1) {
            if (p + 20 > elstBox.end) break;
            const mediaTime = readU64(dv, p + 8);
            const isEmpty = dv.getInt32(p + 8, false) === -1 && dv.getUint32(p + 12, false) === 0xffffffff;
            if (!isEmpty && mediaTime > 0 && mediaTime < 0x7fffffff) {
              trackInfo.editMediaTime = mediaTime;
              break;
            }
            p += 20;
          } else {
            if (p + 12 > elstBox.end) break;
            const mediaTime = dv.getInt32(p + 4, false);
            if (mediaTime > 0) {
              trackInfo.editMediaTime = mediaTime;
              break;
            }
            p += 12;
          }
        }
      }
    }

    // mdia
    const mdiaBox = findChild(trakChildren, 'mdia');
    if (!mdiaBox) throw new Error('未找到 mdia 节点');
    const mdiaChildren = parseBoxes(u8, mdiaBox.dataStart, mdiaBox.end);

    const mdhdBox = findChild(mdiaChildren, 'mdhd');
    if (mdhdBox) {
      const ver = u8[mdhdBox.dataStart];
      if (ver === 1 && mdhdBox.end - mdhdBox.dataStart >= 32) {
        trackInfo.timescale = dv.getUint32(mdhdBox.dataStart + 20, false) || 1000;
        trackInfo.language = dv.getUint16(mdhdBox.dataStart + 32, false) || 0x55c4;
      } else if (ver === 0 && mdhdBox.end - mdhdBox.dataStart >= 24) {
        trackInfo.timescale = dv.getUint32(mdhdBox.dataStart + 12, false) || 1000;
        trackInfo.language = dv.getUint16(mdhdBox.dataStart + 20, false) || 0x55c4;
      }
    }

    const hdlrBox = findChild(mdiaChildren, 'hdlr');
    if (hdlrBox && hdlrBox.end - hdlrBox.dataStart >= 12) {
      trackInfo.hdlrRaw = u8.slice(hdlrBox.start, hdlrBox.end);
      trackInfo.handlerType = readAscii4(u8, hdlrBox.dataStart + 8);
    }

    const minfBox = findChild(mdiaChildren, 'minf');
    if (!minfBox) throw new Error('未找到 minf 节点');
    const minfChildren = parseBoxes(u8, minfBox.dataStart, minfBox.end);

    const vmhdBox = findChild(minfChildren, 'vmhd');
    const smhdBox = findChild(minfChildren, 'smhd');
    if (vmhdBox) trackInfo.mediaHeaderRaw = u8.slice(vmhdBox.start, vmhdBox.end);
    else if (smhdBox) trackInfo.mediaHeaderRaw = u8.slice(smhdBox.start, smhdBox.end);

    const dinfBox = findChild(minfChildren, 'dinf');
    if (dinfBox) trackInfo.dinfRaw = u8.slice(dinfBox.start, dinfBox.end);

    const stblBox = findChild(minfChildren, 'stbl');
    if (!stblBox) throw new Error('未找到 stbl 节点');
    const stsdBox = findChild(parseBoxes(u8, stblBox.dataStart, stblBox.end), 'stsd');
    if (!stsdBox) throw new Error('未找到 stsd 编解码描述');
    trackInfo.stsdRaw = u8.slice(stsdBox.start, stsdBox.end);

    // Walk top-level moof + mdat pairs
    for (let i = 0; i < topBoxes.length; i++) {
      const b = topBoxes[i];
      if (b.type !== 'moof') continue;

      const moofChildren = parseBoxes(u8, b.dataStart, b.end);
      const trafBox = findChild(moofChildren, 'traf');
      if (!trafBox) continue;

      const trafChildren = parseBoxes(u8, trafBox.dataStart, trafBox.end);
      const tfhdBox = findChild(trafChildren, 'tfhd');
      if (!tfhdBox) continue;

      const tfhdVerFlags = dv.getUint32(tfhdBox.dataStart, false);
      const tfhdFlags = tfhdVerFlags & 0xffffff;
      let tp = tfhdBox.dataStart + 4;
      tp += 4; // track_id

      let baseDataOffset = b.start;
      if (tfhdFlags & 0x000001) {
        baseDataOffset = readU64(dv, tp);
        tp += 8;
      } else if (tfhdFlags & 0x020000) {
        baseDataOffset = b.start;
      }
      if (tfhdFlags & 0x000002) tp += 4; // sample_description_index

      let defaultDuration = trackInfo.trex.defaultSampleDuration;
      if (tfhdFlags & 0x000008) {
        defaultDuration = dv.getUint32(tp, false);
        tp += 4;
      }
      let defaultSize = trackInfo.trex.defaultSampleSize;
      if (tfhdFlags & 0x000010) {
        defaultSize = dv.getUint32(tp, false);
        tp += 4;
      }
      let defaultFlags = trackInfo.trex.defaultSampleFlags;
      if (tfhdFlags & 0x000020) {
        defaultFlags = dv.getUint32(tp, false);
        tp += 4;
      }

      // If no explicit base_data_offset & no default-base-is-moof, fall back to adjacent mdat
      let fallbackMdatDataStart = -1;
      if (i + 1 < topBoxes.length && topBoxes[i + 1].type === 'mdat') {
        fallbackMdatDataStart = topBoxes[i + 1].dataStart;
      }

      let trunCursor = fallbackMdatDataStart >= 0 ? fallbackMdatDataStart : baseDataOffset;

      for (let c = 0; c < trafChildren.length; c++) {
        const trunBox = trafChildren[c];
        if (trunBox.type !== 'trun') continue;

        const trunVer = u8[trunBox.dataStart];
        const trunFlags = dv.getUint32(trunBox.dataStart, false) & 0xffffff;
        const sampleCount = dv.getUint32(trunBox.dataStart + 4, false);
        let p = trunBox.dataStart + 8;

        let sampleDataOffset = trunCursor;
        if (trunFlags & 0x000001) {
          const relOffset = dv.getInt32(p, false);
          sampleDataOffset = baseDataOffset + relOffset;
          p += 4;
        }
        let firstSampleFlags = null;
        if (trunFlags & 0x000004) {
          firstSampleFlags = dv.getUint32(p, false);
          p += 4;
        }

        const hasDur = (trunFlags & 0x000100) !== 0;
        const hasSz = (trunFlags & 0x000200) !== 0;
        const hasFlg = (trunFlags & 0x000400) !== 0;
        const hasCto = (trunFlags & 0x000800) !== 0;

        for (let s = 0; s < sampleCount; s++) {
          let dur = defaultDuration;
          let sz = defaultSize;
          let flg = (s === 0 && firstSampleFlags !== null) ? firstSampleFlags : defaultFlags;
          let cto = 0;

          if (hasDur) {
            dur = dv.getUint32(p, false);
            p += 4;
          }
          if (hasSz) {
            sz = dv.getUint32(p, false);
            p += 4;
          }
          if (hasFlg) {
            flg = dv.getUint32(p, false);
            p += 4;
          }
          if (hasCto) {
            cto = trunVer === 1 ? dv.getInt32(p, false) : dv.getUint32(p, false);
            p += 4;
          }

          if (sz <= 0 || sampleDataOffset < 0 || sampleDataOffset + sz > u8.byteLength) {
            throw new Error('m4s 分片边界校验失败，可能下载不完整');
          }

          // sample_is_non_sync_sample is bit 16 (0x00010000) of sample_flags
          const isSync = (flg & 0x00010000) === 0;
          if (cto !== 0) trackInfo.hasCto = true;
          if (cto < 0) trackInfo.hasNegativeCto = true;

          trackInfo.samples.push({
            bytes: u8.subarray(sampleDataOffset, sampleDataOffset + sz),
            duration: dur,
            size: sz,
            cto: cto,
            isSync: isSync
          });
          trackInfo.totalDuration += dur;
          sampleDataOffset += sz;
        }
        trunCursor = sampleDataOffset;
      }
    }

    if (!trackInfo.samples.length) {
      throw new Error('m4s 轨道中未解析到任何音视频样本');
    }
    return trackInfo;
  }

  function groupSamplesIntoChunks(track, targetSec) {
    const chunks = [];
    const targetTicks = Math.max(1, Math.round(track.timescale * targetSec));
    let i = 0;
    let dts = 0;
    while (i < track.samples.length) {
      const startSample = i;
      const startDts = dts;
      let chunkTicks = 0;
      const chunkSamples = [];
      while (i < track.samples.length && (chunkSamples.length === 0 || chunkTicks < targetTicks)) {
        const samp = track.samples[i];
        chunkSamples.push(samp);
        chunkTicks += samp.duration;
        dts += samp.duration;
        i++;
      }
      chunks.push({
        startSampleIndex: startSample,
        startSec: startDts / track.timescale,
        samples: chunkSamples
      });
    }
    return chunks;
  }

  function buildStts(samples) {
    const entries = [];
    for (let i = 0; i < samples.length; i++) {
      const dur = samples[i].duration >>> 0;
      if (entries.length && entries[entries.length - 1].delta === dur) {
        entries[entries.length - 1].count++;
      } else {
        entries.push({ count: 1, delta: dur });
      }
    }
    const payload = new Uint8Array(4 + entries.length * 8);
    const dv = new DataView(payload.buffer);
    dv.setUint32(0, entries.length, false);
    for (let i = 0; i < entries.length; i++) {
      dv.setUint32(4 + i * 8, entries[i].count, false);
      dv.setUint32(8 + i * 8, entries[i].delta, false);
    }
    return fullBox('stts', 0, 0, payload);
  }

  function buildCtts(samples, useSignedV1) {
    const entries = [];
    for (let i = 0; i < samples.length; i++) {
      const cto = samples[i].cto | 0;
      if (entries.length && entries[entries.length - 1].offset === cto) {
        entries[entries.length - 1].count++;
      } else {
        entries.push({ count: 1, offset: cto });
      }
    }
    const payload = new Uint8Array(4 + entries.length * 8);
    const dv = new DataView(payload.buffer);
    dv.setUint32(0, entries.length, false);
    for (let i = 0; i < entries.length; i++) {
      dv.setUint32(4 + i * 8, entries[i].count, false);
      if (useSignedV1) {
        dv.setInt32(8 + i * 8, entries[i].offset, false);
      } else {
        dv.setUint32(8 + i * 8, entries[i].offset >>> 0, false);
      }
    }
    return fullBox('ctts', useSignedV1 ? 1 : 0, 0, payload);
  }

  function buildStss(samples) {
    const syncNums = [];
    for (let i = 0; i < samples.length; i++) {
      if (samples[i].isSync) syncNums.push(i + 1);
    }
    if (syncNums.length === samples.length) return null; // All keyframes
    const payload = new Uint8Array(4 + syncNums.length * 4);
    const dv = new DataView(payload.buffer);
    dv.setUint32(0, syncNums.length, false);
    for (let i = 0; i < syncNums.length; i++) {
      dv.setUint32(4 + i * 4, syncNums[i], false);
    }
    return fullBox('stss', 0, 0, payload);
  }

  function buildStsc(trackChunks) {
    const entries = [];
    for (let i = 0; i < trackChunks.length; i++) {
      const spc = trackChunks[i].samples.length;
      if (!entries.length || entries[entries.length - 1].samplesPerChunk !== spc) {
        entries.push({ firstChunk: i + 1, samplesPerChunk: spc, sdi: 1 });
      }
    }
    const payload = new Uint8Array(4 + entries.length * 12);
    const dv = new DataView(payload.buffer);
    dv.setUint32(0, entries.length, false);
    for (let i = 0; i < entries.length; i++) {
      dv.setUint32(4 + i * 12, entries[i].firstChunk, false);
      dv.setUint32(8 + i * 12, entries[i].samplesPerChunk, false);
      dv.setUint32(12 + i * 12, entries[i].sdi, false);
    }
    return fullBox('stsc', 0, 0, payload);
  }

  function buildStsz(samples) {
    const payload = new Uint8Array(8 + samples.length * 4);
    const dv = new DataView(payload.buffer);
    dv.setUint32(0, 0, false); // variable sample sizes
    dv.setUint32(4, samples.length, false);
    for (let i = 0; i < samples.length; i++) {
      dv.setUint32(8 + i * 4, samples[i].size >>> 0, false);
    }
    return fullBox('stsz', 0, 0, payload);
  }

  function buildChunkOffsetBox(offsets, useCo64) {
    const entrySize = useCo64 ? 8 : 4;
    const payload = new Uint8Array(4 + offsets.length * entrySize);
    const dv = new DataView(payload.buffer);
    dv.setUint32(0, offsets.length, false);
    for (let i = 0; i < offsets.length; i++) {
      if (useCo64) {
        writeU64(dv, 4 + i * 8, offsets[i]);
      } else {
        dv.setUint32(4 + i * 4, offsets[i] >>> 0, false);
      }
    }
    return fullBox(useCo64 ? 'co64' : 'stco', 0, 0, payload);
  }

  function buildDefaultDinf() {
    const urlPayload = fullBox('url ', 0, 1, new Uint8Array(0));
    const drefPayload = new Uint8Array(4 + urlPayload.byteLength);
    new DataView(drefPayload.buffer).setUint32(0, 1, false);
    drefPayload.set(urlPayload, 4);
    return box('dinf', [fullBox('dref', 0, 0, drefPayload)]);
  }

  function buildDefaultVmhd() {
    return fullBox('vmhd', 0, 1, new Uint8Array(8));
  }

  function buildDefaultSmhd() {
    return fullBox('smhd', 0, 0, new Uint8Array(4));
  }

  function buildFtyp() {
    const p = new Uint8Array(24);
    writeAscii4(p, 0, 'isom');
    new DataView(p.buffer).setUint32(4, 512, false);
    writeAscii4(p, 8, 'isom');
    writeAscii4(p, 12, 'iso2');
    writeAscii4(p, 16, 'avc1');
    writeAscii4(p, 20, 'mp41');
    return box('ftyp', [p]);
  }

  function buildMvhd(movieTimescale, movieDuration, nextTrackId) {
    const p = new Uint8Array(96);
    const dv = new DataView(p.buffer);
    dv.setUint32(0, 0, false); // creation_time
    dv.setUint32(4, 0, false); // modification_time
    dv.setUint32(8, movieTimescale >>> 0, false);
    dv.setUint32(12, Math.min(movieDuration, 0xffffffff) >>> 0, false);
    dv.setUint32(16, 0x00010000, false); // rate 1.0
    dv.setUint16(20, 0x0100, false); // volume 1.0
    // reserved 10 bytes (22..31)
    // matrix (32..67)
    dv.setUint32(32, 0x00010000, false);
    dv.setUint32(48, 0x00010000, false);
    dv.setUint32(64, 0x40000000, false);
    // pre_defined 24 bytes (68..91)
    dv.setUint32(92, nextTrackId >>> 0, false);
    return fullBox('mvhd', 0, 0, p);
  }

  function buildTkhd(track, trackId, movieDuration) {
    const p = new Uint8Array(80);
    const dv = new DataView(p.buffer);
    dv.setUint32(0, 0, false); // creation_time
    dv.setUint32(4, 0, false); // modification_time
    dv.setUint32(8, trackId >>> 0, false);
    dv.setUint32(12, 0, false); // reserved
    dv.setUint32(16, Math.min(movieDuration, 0xffffffff) >>> 0, false);
    // reserved 8 bytes (20..27)
    dv.setUint16(28, 0, false); // layer
    dv.setUint16(30, track.handlerType === 'soun' ? 1 : 0, false); // alternate_group
    dv.setUint16(32, track.handlerType === 'soun' ? 0x0100 : 0, false); // volume
    dv.setUint16(34, 0, false); // reserved
    p.set(track.matrix, 36); // 36..71
    dv.setUint32(72, track.handlerType === 'vide' ? track.width >>> 0 : 0, false);
    dv.setUint32(76, track.handlerType === 'vide' ? track.height >>> 0 : 0, false);
    return fullBox('tkhd', 0, 3, p); // enabled + in_movie
  }

  function buildEdts(movieDuration, mediaTime) {
    const p = new Uint8Array(16);
    const dv = new DataView(p.buffer);
    dv.setUint32(0, 1, false); // entry_count
    dv.setUint32(4, Math.min(movieDuration, 0xffffffff) >>> 0, false); // segment_duration
    dv.setInt32(8, mediaTime | 0, false); // media_time
    dv.setInt16(12, 1, false); // media_rate_integer
    dv.setInt16(14, 0, false); // media_rate_fraction
    return box('edts', [fullBox('elst', 0, 0, p)]);
  }

  function buildMdhd(track) {
    const p = new Uint8Array(20);
    const dv = new DataView(p.buffer);
    dv.setUint32(0, 0, false);
    dv.setUint32(4, 0, false);
    dv.setUint32(8, track.timescale >>> 0, false);
    dv.setUint32(12, Math.min(track.totalDuration, 0xffffffff) >>> 0, false);
    dv.setUint16(16, track.language || 0x55c4, false);
    dv.setUint16(18, 0, false);
    return fullBox('mdhd', 0, 0, p);
  }

  function buildTrak(track, trackId, trackChunks, offsets, movieTimescale, useCo64) {
    const trackMovieDuration = Math.round((track.totalDuration / track.timescale) * movieTimescale);
    const children = [buildTkhd(track, trackId, trackMovieDuration)];

    if (track.editMediaTime > 0) {
      children.push(buildEdts(trackMovieDuration, track.editMediaTime));
    }

    const stblChildren = [
      track.stsdRaw,
      buildStts(track.samples)
    ];
    if (track.hasCto) {
      stblChildren.push(buildCtts(track.samples, track.hasNegativeCto));
    }
    if (track.handlerType === 'vide') {
      const stss = buildStss(track.samples);
      if (stss) stblChildren.push(stss);
    }
    stblChildren.push(buildStsc(trackChunks));
    stblChildren.push(buildStsz(track.samples));
    stblChildren.push(buildChunkOffsetBox(offsets, useCo64));

    const mediaHeader = track.mediaHeaderRaw ||
      (track.handlerType === 'soun' ? buildDefaultSmhd() : buildDefaultVmhd());
    const dinf = track.dinfRaw || buildDefaultDinf();
    const minf = box('minf', [mediaHeader, dinf, box('stbl', stblChildren)]);
    const mdia = box('mdia', [buildMdhd(track), track.hdlrRaw, minf]);

    children.push(mdia);
    return box('trak', children);
  }

  function muxFmp4Tracks(trackAU8, trackBU8) {
    if (!trackAU8 || !trackAU8.byteLength) {
      throw new Error('缺少视频轨数据');
    }
    if (!trackBU8 || !trackBU8.byteLength) {
      throw new Error('缺少音频轨数据');
    }

    const t1 = parseFmp4Track(trackAU8);
    const t2 = parseFmp4Track(trackBU8);

    let videoTrack = null;
    let audioTrack = null;
    if (t1.handlerType === 'vide' && t2.handlerType === 'soun') {
      videoTrack = t1;
      audioTrack = t2;
    } else if (t1.handlerType === 'soun' && t2.handlerType === 'vide') {
      videoTrack = t2;
      audioTrack = t1;
    } else {
      throw new Error(
        '未检测到匹配的音视频双轨（检测到 ' + t1.handlerType + ' + ' + t2.handlerType + '），无法合成'
      );
    }

    const vChunks = groupSamplesIntoChunks(videoTrack, 1.0);
    const aChunks = groupSamplesIntoChunks(audioTrack, 1.0);

    // Interleave chronologically (video first on ties)
    const timeline = [];
    for (let i = 0; i < vChunks.length; i++) {
      timeline.push({ kind: 'v', idx: i, startSec: vChunks[i].startSec, chunk: vChunks[i] });
    }
    for (let i = 0; i < aChunks.length; i++) {
      timeline.push({ kind: 'a', idx: i, startSec: aChunks[i].startSec, chunk: aChunks[i] });
    }
    timeline.sort(function (x, y) {
      if (x.startSec !== y.startSec) return x.startSec - y.startSec;
      return x.kind === y.kind ? x.idx - y.idx : (x.kind === 'v' ? -1 : 1);
    });

    // Collect sample subarrays in interleaved mdat order + compute relative offsets
    let totalMdatPayload = 0;
    const mdatParts = [];
    const vRelOffsets = new Array(vChunks.length);
    const aRelOffsets = new Array(aChunks.length);

    for (let i = 0; i < timeline.length; i++) {
      const entry = timeline[i];
      if (entry.kind === 'v') vRelOffsets[entry.idx] = totalMdatPayload;
      else aRelOffsets[entry.idx] = totalMdatPayload;
      const samples = entry.chunk.samples;
      for (let s = 0; s < samples.length; s++) {
        mdatParts.push(samples[s].bytes);
        totalMdatPayload += samples[s].size;
      }
    }

    const movieTimescale = 1000;
    const videoDurMs = Math.round((videoTrack.totalDuration / videoTrack.timescale) * movieTimescale);
    const audioDurMs = Math.round((audioTrack.totalDuration / audioTrack.timescale) * movieTimescale);
    const movieDuration = Math.max(videoDurMs, audioDurMs);

    const ftyp = buildFtyp();
    const useCo64 = totalMdatPayload >= 0xf0000000;
    const mdatHeaderSize = totalMdatPayload + 8 > 0xffffffff ? 16 : 8;

    const buildMoovWithOffsets = function (vOffs, aOffs) {
      const mvhd = buildMvhd(movieTimescale, movieDuration, 3);
      const vTrak = buildTrak(videoTrack, 1, vChunks, vOffs, movieTimescale, useCo64);
      const aTrak = buildTrak(audioTrack, 2, aChunks, aOffs, movieTimescale, useCo64);
      return box('moov', [mvhd, vTrak, aTrak]);
    };

    // Pass 1: measure moov length
    const dummyMoov = buildMoovWithOffsets(vRelOffsets, aRelOffsets);
    const mdatDataStart = ftyp.byteLength + dummyMoov.byteLength + mdatHeaderSize;

    // Pass 2: fill exact absolute file offsets
    const vAbsOffsets = vRelOffsets.map(function (o) { return mdatDataStart + o; });
    const aAbsOffsets = aRelOffsets.map(function (o) { return mdatDataStart + o; });
    const moov = buildMoovWithOffsets(vAbsOffsets, aAbsOffsets);

    const mdatHeader = new Uint8Array(mdatHeaderSize);
    const mdatDv = new DataView(mdatHeader.buffer);
    if (mdatHeaderSize === 16) {
      mdatDv.setUint32(0, 1, false);
      writeAscii4(mdatHeader, 4, 'mdat');
      writeU64(mdatDv, 8, totalMdatPayload + 16);
    } else {
      mdatDv.setUint32(0, (totalMdatPayload + 8) >>> 0, false);
      writeAscii4(mdatHeader, 4, 'mdat');
    }

    const blobParts = [ftyp, moov, mdatHeader];
    for (let i = 0; i < mdatParts.length; i++) {
      blobParts.push(mdatParts[i]);
    }
    return new Blob(blobParts, { type: 'video/mp4' });
  }

  root.DyCompassMp4Muxer = {
    muxFmp4Tracks: muxFmp4Tracks
  };
})(globalThis);
