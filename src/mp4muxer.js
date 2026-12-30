(function (root) {
  'use strict';

  // Pure-JS lossless ISO-BMFF remuxer for DASH fMP4 (video + audio)
  // Supports both synchronous in-memory remuxing and OPFS disk-backed streaming remuxing.

  const STREAM_SLICE_BYTES = 4 * 1024 * 1024;
  const FLUSH_BUF_BYTES = 4 * 1024 * 1024;
  const PREFETCH_MOOF_MAX_BYTES = 512 * 1024;
  const UINT32_MAX = 0xffffffff;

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

  function findFtypOffset(rawU8) {
    if (!rawU8 || rawU8.byteLength < 12) {
      throw new Error('媒体轨道数据过短，无法解析');
    }
    if (readAscii4(rawU8, 4) === 'ftyp') {
      return 0;
    }
    const limit = Math.min(rawU8.byteLength - 8, 128);
    for (let i = 4; i <= limit; i++) {
      if (
        rawU8[i] === 0x66 && // 'f'
        rawU8[i + 1] === 0x74 && // 't'
        rawU8[i + 2] === 0x79 && // 'y'
        rawU8[i + 3] === 0x70 // 'p'
      ) {
        return i - 4;
      }
    }
    return 0;
  }

  function stripLeadingGarbage(rawU8) {
    const off = findFtypOffset(rawU8);
    return off > 0 ? rawU8.subarray(off) : rawU8;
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

  function parseMoovTrackInfo(u8, moovBox) {
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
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

    const mvexBox = findChild(moovChildren, 'mvex');
    if (mvexBox) {
      const trexBox = findChild(parseBoxes(u8, mvexBox.dataStart, mvexBox.end), 'trex');
      if (trexBox && trexBox.end - trexBox.dataStart >= 24) {
        const p = trexBox.dataStart + 4;
        trackInfo.trex.trackId = dv.getUint32(p, false);
        trackInfo.trex.defaultSampleDescriptionIndex = dv.getUint32(p + 4, false);
        trackInfo.trex.defaultSampleDuration = dv.getUint32(p + 8, false);
        trackInfo.trex.defaultSampleSize = dv.getUint32(p + 12, false);
        trackInfo.trex.defaultSampleFlags = dv.getUint32(p + 16, false);
      }
    }

    const trakChildren = parseBoxes(u8, trakBox.dataStart, trakBox.end);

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

    const mdiaBox = findChild(trakChildren, 'mdia');
    if (!mdiaBox) throw new Error('未找到 mdia 节点');
    const mdiaChildren = parseBoxes(u8, mdiaBox.dataStart, mdiaBox.end);

    const mdhdBox = findChild(mdiaChildren, 'mdhd');
    if (mdhdBox) {
      const ver = u8[mdhdBox.dataStart];
      if (ver === 1 && mdhdBox.end - mdhdBox.dataStart >= 34) {
        trackInfo.timescale = dv.getUint32(mdhdBox.dataStart + 20, false) || 1000;
        trackInfo.language = dv.getUint16(mdhdBox.dataStart + 32, false) || 0x55c4;
      } else if (ver === 0 && mdhdBox.end - mdhdBox.dataStart >= 24) {
        trackInfo.timescale = dv.getUint32(mdhdBox.dataStart + 12, false) || 1000;
        trackInfo.language = dv.getUint16(mdhdBox.dataStart + 20, false) || 0x55c4;
      }
    }

    const hdlrBox = findChild(mdiaChildren, 'hdlr');
    if (!hdlrBox || hdlrBox.end - hdlrBox.dataStart < 12) {
      throw new Error('未找到 hdlr 轨道类型描述');
    }
    trackInfo.hdlrRaw = u8.slice(hdlrBox.start, hdlrBox.end);
    trackInfo.handlerType = readAscii4(u8, hdlrBox.dataStart + 8);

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

    return trackInfo;
  }

  function appendMoofSamples(moofU8, moofLocalBox, moofFileStart, fallbackMdatDataStart, totalFileSize, trackInfo, onSample) {
    const dv = new DataView(moofU8.buffer, moofU8.byteOffset, moofU8.byteLength);
    const moofChildren = parseBoxes(moofU8, moofLocalBox.dataStart, moofLocalBox.end);
    const trafBox = findChild(moofChildren, 'traf');
    if (!trafBox) return;

    const trafChildren = parseBoxes(moofU8, trafBox.dataStart, trafBox.end);
    const tfhdBox = findChild(trafChildren, 'tfhd');
    if (!tfhdBox) return;

    const tfhdFlags = dv.getUint32(tfhdBox.dataStart, false) & 0xffffff;
    let tp = tfhdBox.dataStart + 4;
    tp += 4; // track_id

    let baseDataOffset = moofFileStart;
    if (tfhdFlags & 0x000001) {
      baseDataOffset = readU64(dv, tp);
      tp += 8;
    } else if (tfhdFlags & 0x020000) {
      baseDataOffset = moofFileStart;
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

    let trunCursor = fallbackMdatDataStart >= 0 ? fallbackMdatDataStart : baseDataOffset;

    for (let c = 0; c < trafChildren.length; c++) {
      const trunBox = trafChildren[c];
      if (trunBox.type !== 'trun') continue;

      const trunVer = moofU8[trunBox.dataStart];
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

        if (sz <= 0 || sampleDataOffset < 0 || sampleDataOffset + sz > totalFileSize) {
          throw new Error('m4s 分片边界校验失败，可能下载不完整');
        }

        const isSync = (flg & 0x00010000) === 0;
        if (cto !== 0) trackInfo.hasCto = true;
        if (cto < 0) trackInfo.hasNegativeCto = true;

        onSample(sampleDataOffset, sz, dur, cto, isSync);
        trackInfo.totalDuration += dur;
        sampleDataOffset += sz;
      }
      trunCursor = sampleDataOffset;
    }
  }

  function parseFmp4Track(inputU8) {
    const u8 = stripLeadingGarbage(inputU8);
    const topBoxes = parseBoxes(u8, 0, u8.byteLength);

    const moovBox = findChild(topBoxes, 'moov');
    if (!moovBox) {
      throw new Error('未在 m4s 流中找到 moov 头信息');
    }
    const trackInfo = parseMoovTrackInfo(u8, moovBox);

    for (let i = 0; i < topBoxes.length; i++) {
      const b = topBoxes[i];
      if (b.type !== 'moof') continue;
      let fallbackMdatDataStart = -1;
      if (i + 1 < topBoxes.length && topBoxes[i + 1].type === 'mdat') {
        fallbackMdatDataStart = topBoxes[i + 1].dataStart;
      }
      appendMoofSamples(u8, b, b.start, fallbackMdatDataStart, u8.byteLength, trackInfo, function (off, sz, dur, cto, isSync) {
        trackInfo.samples.push({
          bytes: u8.subarray(off, off + sz),
          duration: dur,
          size: sz,
          cto: cto,
          isSync: isSync
        });
      });
    }

    if (!trackInfo.samples.length) {
      throw new Error('m4s 轨道中未解析到任何音视频样本');
    }
    return trackInfo;
  }

  async function parseFmp4TrackFromBlob(rawBlob) {
    if (!rawBlob || rawBlob.size < 12) {
      throw new Error('媒体轨道数据过短，无法解析');
    }
    const headLen = Math.min(rawBlob.size, 136);
    const headU8 = new Uint8Array(await rawBlob.slice(0, headLen).arrayBuffer());
    const ftypOffset = findFtypOffset(headU8);
    const blob = ftypOffset > 0 ? rawBlob.slice(ftypOffset) : rawBlob;
    const fileSize = blob.size;

    const topBoxes = [];
    const prefetchedMoofs = new Map();
    let prefetchedHdr = null;
    let prefetchedPos = -1;
    let pos = 0;

    while (pos + 8 <= fileSize) {
      let hdr;
      if (prefetchedHdr && prefetchedPos === pos) {
        hdr = prefetchedHdr;
        prefetchedHdr = null;
        prefetchedPos = -1;
      } else {
        const hdrLen = Math.min(16, fileSize - pos);
        hdr = new Uint8Array(await blob.slice(pos, pos + hdrLen).arrayBuffer());
      }
      const dv = new DataView(hdr.buffer, hdr.byteOffset, hdr.byteLength);
      let size = dv.getUint32(0, false);
      const type = readAscii4(hdr, 4);
      let headerSize = 8;
      if (size === 1) {
        if (hdr.byteLength < 16) {
          const fullHdr = new Uint8Array(await blob.slice(pos, Math.min(fileSize, pos + 16)).arrayBuffer());
          if (fullHdr.byteLength < 16) break;
          size = readU64(new DataView(fullHdr.buffer, fullHdr.byteOffset, fullHdr.byteLength), 8);
        } else {
          size = readU64(dv, 8);
        }
        headerSize = 16;
      } else if (size === 0) {
        size = fileSize - pos;
      }
      if (size < headerSize || pos + size > fileSize) break;

      const boxEntry = {
        type: type,
        start: pos,
        dataStart: pos + headerSize,
        end: pos + size,
        size: size
      };
      topBoxes.push(boxEntry);

      // Prefetch small moof + the immediately following box header (typically mdat) in a single slice
      if (type === 'moof' && size <= PREFETCH_MOOF_MAX_BYTES) {
        const fetchEnd = Math.min(fileSize, boxEntry.end + 16);
        const combined = new Uint8Array(await blob.slice(pos, fetchEnd).arrayBuffer());
        prefetchedMoofs.set(pos, combined.subarray(0, size));
        if (combined.byteLength >= size + 8) {
          prefetchedHdr = combined.subarray(size);
          prefetchedPos = boxEntry.end;
        }
      }
      pos += size;
    }

    const moovBox = findChild(topBoxes, 'moov');
    if (!moovBox) {
      throw new Error('未在 m4s 流中找到 moov 头信息');
    }
    const moovU8 = new Uint8Array(await blob.slice(moovBox.start, moovBox.end).arrayBuffer());
    const moovLocal = {
      type: 'moov',
      start: 0,
      dataStart: moovBox.dataStart - moovBox.start,
      end: moovU8.byteLength,
      size: moovU8.byteLength
    };
    const trackInfo = parseMoovTrackInfo(moovU8, moovLocal);

    for (let i = 0; i < topBoxes.length; i++) {
      const b = topBoxes[i];
      if (b.type !== 'moof') continue;
      let fallbackMdatDataStart = -1;
      if (i + 1 < topBoxes.length && topBoxes[i + 1].type === 'mdat') {
        fallbackMdatDataStart = topBoxes[i + 1].dataStart;
      }
      const moofU8 = prefetchedMoofs.get(b.start) || new Uint8Array(await blob.slice(b.start, b.end).arrayBuffer());
      prefetchedMoofs.delete(b.start);
      const moofLocal = {
        type: 'moof',
        start: 0,
        dataStart: b.dataStart - b.start,
        end: moofU8.byteLength,
        size: moofU8.byteLength
      };
      appendMoofSamples(moofU8, moofLocal, b.start, fallbackMdatDataStart, fileSize, trackInfo, function (off, sz, dur, cto, isSync) {
        trackInfo.samples.push({
          offset: off,
          duration: dur,
          size: sz,
          cto: cto,
          isSync: isSync
        });
      });
    }

    if (!trackInfo.samples.length) {
      throw new Error('m4s 轨道中未解析到任何音视频样本');
    }
    return { track: trackInfo, blob: blob };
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
    if (syncNums.length === samples.length) return null;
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
    dv.setUint32(0, 0, false);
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
    if (movieDuration > UINT32_MAX) {
      const p = new Uint8Array(108);
      const dv = new DataView(p.buffer);
      dv.setUint32(16, movieTimescale >>> 0, false);
      writeU64(dv, 20, movieDuration);
      dv.setUint32(28, 0x00010000, false);
      dv.setUint16(32, 0x0100, false);
      dv.setUint32(44, 0x00010000, false);
      dv.setUint32(60, 0x00010000, false);
      dv.setUint32(76, 0x40000000, false);
      dv.setUint32(104, nextTrackId >>> 0, false);
      return fullBox('mvhd', 1, 0, p);
    }
    const p = new Uint8Array(96);
    const dv = new DataView(p.buffer);
    dv.setUint32(8, movieTimescale >>> 0, false);
    dv.setUint32(12, movieDuration >>> 0, false);
    dv.setUint32(16, 0x00010000, false);
    dv.setUint16(20, 0x0100, false);
    dv.setUint32(32, 0x00010000, false);
    dv.setUint32(48, 0x00010000, false);
    dv.setUint32(64, 0x40000000, false);
    dv.setUint32(92, nextTrackId >>> 0, false);
    return fullBox('mvhd', 0, 0, p);
  }

  function buildTkhd(track, trackId, movieDuration) {
    if (movieDuration > UINT32_MAX) {
      const p = new Uint8Array(92);
      const dv = new DataView(p.buffer);
      dv.setUint32(16, trackId >>> 0, false);
      writeU64(dv, 24, movieDuration);
      dv.setUint16(42, track.handlerType === 'soun' ? 1 : 0, false);
      dv.setUint16(44, track.handlerType === 'soun' ? 0x0100 : 0, false);
      p.set(track.matrix, 48);
      dv.setUint32(84, track.handlerType === 'vide' ? track.width >>> 0 : 0, false);
      dv.setUint32(88, track.handlerType === 'vide' ? track.height >>> 0 : 0, false);
      return fullBox('tkhd', 1, 3, p);
    }
    const p = new Uint8Array(80);
    const dv = new DataView(p.buffer);
    dv.setUint32(8, trackId >>> 0, false);
    dv.setUint32(16, movieDuration >>> 0, false);
    dv.setUint16(30, track.handlerType === 'soun' ? 1 : 0, false);
    dv.setUint16(32, track.handlerType === 'soun' ? 0x0100 : 0, false);
    p.set(track.matrix, 36);
    dv.setUint32(72, track.handlerType === 'vide' ? track.width >>> 0 : 0, false);
    dv.setUint32(76, track.handlerType === 'vide' ? track.height >>> 0 : 0, false);
    return fullBox('tkhd', 0, 3, p);
  }

  function buildEdts(movieDuration, mediaTime) {
    const p = new Uint8Array(16);
    const dv = new DataView(p.buffer);
    dv.setUint32(0, 1, false);
    dv.setUint32(4, Math.min(movieDuration, UINT32_MAX) >>> 0, false);
    dv.setInt32(8, mediaTime | 0, false);
    dv.setInt16(12, 1, false);
    dv.setInt16(14, 0, false);
    return box('edts', [fullBox('elst', 0, 0, p)]);
  }

  function buildMdhd(track) {
    if (track.totalDuration > UINT32_MAX) {
      const p = new Uint8Array(32);
      const dv = new DataView(p.buffer);
      dv.setUint32(16, track.timescale >>> 0, false);
      writeU64(dv, 20, track.totalDuration);
      dv.setUint16(28, track.language || 0x55c4, false);
      return fullBox('mdhd', 1, 0, p);
    }
    const p = new Uint8Array(20);
    const dv = new DataView(p.buffer);
    dv.setUint32(8, track.timescale >>> 0, false);
    dv.setUint32(12, track.totalDuration >>> 0, false);
    dv.setUint16(16, track.language || 0x55c4, false);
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

  function pairTracksAndBuildLayout(t1, t2) {
    let videoTrack = null;
    let audioTrack = null;
    let videoFirstArg = true;

    if (t1.handlerType === 'vide' && t2.handlerType === 'soun') {
      videoTrack = t1;
      audioTrack = t2;
      videoFirstArg = true;
    } else if (t1.handlerType === 'soun' && t2.handlerType === 'vide') {
      videoTrack = t2;
      audioTrack = t1;
      videoFirstArg = false;
    } else {
      throw new Error(
        '未检测到匹配的音视频双轨（检测到 ' + t1.handlerType + ' + ' + t2.handlerType + '），无法合成'
      );
    }

    const vChunks = groupSamplesIntoChunks(videoTrack, 2.0);
    const aChunks = groupSamplesIntoChunks(audioTrack, 2.0);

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

    let totalMdatPayload = 0;
    const vRelOffsets = new Array(vChunks.length);
    const aRelOffsets = new Array(aChunks.length);
    for (let i = 0; i < timeline.length; i++) {
      const entry = timeline[i];
      if (entry.kind === 'v') vRelOffsets[entry.idx] = totalMdatPayload;
      else aRelOffsets[entry.idx] = totalMdatPayload;
      const samples = entry.chunk.samples;
      for (let s = 0; s < samples.length; s++) {
        totalMdatPayload += samples[s].size;
      }
    }

    const movieTimescale = 1000;
    const videoDurMs = Math.round((videoTrack.totalDuration / videoTrack.timescale) * movieTimescale);
    const audioDurMs = Math.round((audioTrack.totalDuration / audioTrack.timescale) * movieTimescale);
    const movieDuration = Math.max(videoDurMs, audioDurMs);

    const ftyp = buildFtyp();
    const mdatHeaderSize = totalMdatPayload + 8 > UINT32_MAX ? 16 : 8;

    const buildMoovWithOffsets = function (vOffs, aOffs, useCo64Flag) {
      const mvhd = buildMvhd(movieTimescale, movieDuration, 3);
      const vTrak = buildTrak(videoTrack, 1, vChunks, vOffs, movieTimescale, useCo64Flag);
      const aTrak = buildTrak(audioTrack, 2, aChunks, aOffs, movieTimescale, useCo64Flag);
      return box('moov', [mvhd, vTrak, aTrak]);
    };

    // Pass 1: measure moov length and dynamically escalate to co64 if any chunk offset exceeds uint32
    let useCo64 = totalMdatPayload >= 0xf0000000;
    let dummyMoov = buildMoovWithOffsets(vRelOffsets, aRelOffsets, useCo64);
    if (!useCo64 && ftyp.byteLength + dummyMoov.byteLength + mdatHeaderSize + totalMdatPayload > UINT32_MAX) {
      useCo64 = true;
      dummyMoov = buildMoovWithOffsets(vRelOffsets, aRelOffsets, true);
    }
    const mdatDataStart = ftyp.byteLength + dummyMoov.byteLength + mdatHeaderSize;

    // Pass 2: fill exact absolute file offsets
    const vAbsOffsets = vRelOffsets.map(function (o) { return mdatDataStart + o; });
    const aAbsOffsets = aRelOffsets.map(function (o) { return mdatDataStart + o; });
    const moov = buildMoovWithOffsets(vAbsOffsets, aAbsOffsets, useCo64);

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

    return {
      videoFirstArg: videoFirstArg,
      timeline: timeline,
      totalMdatPayload: totalMdatPayload,
      ftyp: ftyp,
      moov: moov,
      mdatHeader: mdatHeader
    };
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
    const layout = pairTracksAndBuildLayout(t1, t2);

    const blobParts = [layout.ftyp, layout.moov, layout.mdatHeader];
    for (let i = 0; i < layout.timeline.length; i++) {
      const samples = layout.timeline[i].chunk.samples;
      for (let s = 0; s < samples.length; s++) {
        blobParts.push(samples[s].bytes);
      }
    }
    return new Blob(blobParts, { type: 'video/mp4' });
  }

  function createBufferedWriter(writable, bufSize) {
    let pending = [];
    let pendingBytes = 0;

    const flush = async function () {
      if (!pendingBytes) return;
      if (pending.length === 1) {
        const single = pending[0];
        pending = [];
        pendingBytes = 0;
        await writable.write(single);
        return;
      }
      const merged = new Uint8Array(pendingBytes);
      let pos = 0;
      for (let i = 0; i < pending.length; i++) {
        merged.set(pending[i], pos);
        pos += pending[i].byteLength;
      }
      pending = [];
      pendingBytes = 0;
      await writable.write(merged);
    };

    return {
      write: async function (u8) {
        if (!u8 || !u8.byteLength) return;
        if (u8.byteLength >= bufSize) {
          await flush();
          await writable.write(u8);
          return;
        }
        pending.push(u8);
        pendingBytes += u8.byteLength;
        if (pendingBytes >= bufSize) {
          await flush();
        }
      },
      flush: flush
    };
  }

  async function writeBlobRangeInSlices(srcBlob, start, end, bufWriter, onChunkWritten) {
    let cur = start;
    while (cur < end) {
      const sliceEnd = Math.min(cur + STREAM_SLICE_BYTES, end);
      const buf = new Uint8Array(await srcBlob.slice(cur, sliceEnd).arrayBuffer());
      await bufWriter.write(buf);
      cur = sliceEnd;
      if (onChunkWritten) onChunkWritten(buf.byteLength);
    }
  }

  async function muxFmp4BlobsToWritable(blobA, blobB, writable, onProgress) {
    if (!blobA || !blobA.size) {
      throw new Error('缺少视频轨数据');
    }
    if (!blobB || !blobB.size) {
      throw new Error('缺少音频轨数据');
    }
    if (!writable || typeof writable.write !== 'function') {
      throw new Error('缺少可写输出流');
    }

    const p1 = await parseFmp4TrackFromBlob(blobA);
    const p2 = await parseFmp4TrackFromBlob(blobB);
    const layout = pairTracksAndBuildLayout(p1.track, p2.track);
    const videoBlob = layout.videoFirstArg ? p1.blob : p2.blob;
    const audioBlob = layout.videoFirstArg ? p2.blob : p1.blob;

    const bufWriter = createBufferedWriter(writable, FLUSH_BUF_BYTES);
    await bufWriter.write(layout.ftyp);
    await bufWriter.write(layout.moov);
    await bufWriter.write(layout.mdatHeader);

    let written = 0;
    const total = layout.totalMdatPayload;
    const reportDelta = function (delta) {
      written += delta;
      if (onProgress) onProgress(written, total);
    };

    for (let i = 0; i < layout.timeline.length; i++) {
      const entry = layout.timeline[i];
      const srcBlob = entry.kind === 'v' ? videoBlob : audioBlob;
      const samples = entry.chunk.samples;
      if (!samples.length) continue;

      let runStart = samples[0].offset;
      let runEnd = runStart + samples[0].size;
      for (let s = 1; s < samples.length; s++) {
        const samp = samples[s];
        if (samp.offset === runEnd) {
          runEnd += samp.size;
        } else {
          await writeBlobRangeInSlices(srcBlob, runStart, runEnd, bufWriter, reportDelta);
          runStart = samp.offset;
          runEnd = runStart + samp.size;
        }
      }
      await writeBlobRangeInSlices(srcBlob, runStart, runEnd, bufWriter, reportDelta);
    }

    await bufWriter.flush();
    return { bytesWritten: layout.ftyp.byteLength + layout.moov.byteLength + layout.mdatHeader.byteLength + written };
  }

  root.VideoAssistantMp4Muxer = {
    muxFmp4Tracks: muxFmp4Tracks,
    muxFmp4BlobsToWritable: muxFmp4BlobsToWritable
  };
})(globalThis);
