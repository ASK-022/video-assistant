(function () {
  'use strict';

  const ctx = globalThis.__VA_CONTENT__;
  if (!ctx) return;

  const S = ctx.S;
  const ACTIONS = ctx.ACTIONS;

  let mediaRecorder = null;
  let recordChunks = [];
  let recordTimer = null;
  let recordStartTs = 0;
  let recordTargetVideo = null;
  let recordFilename = '';

  function chooseRecorderMime() {
    const types = [
      'video/webm;codecs=vp9,opus',
      'video/webm;codecs=vp8,opus',
      'video/webm;codecs=vp9',
      'video/webm'
    ];
    for (let i = 0; i < types.length; i++) {
      if (typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(types[i])) {
        return types[i];
      }
    }
    return '';
  }

  function broadcastRecordState(state) {
    ctx.safeSendMessage({ action: ACTIONS.RECORD_STATE, state: state });
  }

  function stopVideoRecording() {
    if (!mediaRecorder) return { ok: false, message: '当前没有正在录制的视频' };
    try {
      if (mediaRecorder.state !== 'inactive') mediaRecorder.stop();
    } catch (err) {
      S.debugLog('recorder', 'stop error', err);
    }
    return { ok: true };
  }

  function startVideoRecording(preferredVideo) {
    if (mediaRecorder) {
      return { ok: false, message: '正在录制中，请先点击停止保存' };
    }
    const video = preferredVideo || ctx.pickBestVideoElement();
    if (!video) {
      return { ok: false, message: '未找到正在显示的视频，请先点开视频播放后再试' };
    }
    const captureFn = video.captureStream || video.mozCaptureStream;
    if (typeof captureFn !== 'function') {
      return { ok: false, message: '当前浏览器不支持 captureStream 录制' };
    }

    let stream;
    try {
      stream = captureFn.call(video);
    } catch (err) {
      S.debugLog('recorder', 'captureStream error', err);
      return { ok: false, message: '该视频受跨域保护限制，无法直接录制' };
    }

    const mimeType = chooseRecorderMime();
    const options = mimeType ? { mimeType: mimeType, videoBitsPerSecond: 6000000 } : { videoBitsPerSecond: 6000000 };

    try {
      recordChunks = [];
      mediaRecorder = new MediaRecorder(stream, options);
    } catch (err) {
      S.debugLog('recorder', 'MediaRecorder options fallback', err);
      try {
        mediaRecorder = new MediaRecorder(stream);
      } catch (err2) {
        mediaRecorder = null;
        return { ok: false, message: '创建录制器失败：' + (err2 && err2.message ? err2.message : '未知错误') };
      }
    }

    recordTargetVideo = video;
    recordStartTs = Date.now();
    const title = ctx.findNearbyTitle(video) || '录制视频';
    recordFilename = S.sanitizeFilename(title, '录制视频') + '_' + S.formatTimeStamp(recordStartTs) + '.webm';

    mediaRecorder.ondataavailable = function (e) {
      if (e.data && e.data.size > 0) recordChunks.push(e.data);
    };

    const onVideoEnded = function () {
      stopVideoRecording();
    };
    video.addEventListener('ended', onVideoEnded, { once: true });

    mediaRecorder.onstop = function () {
      video.removeEventListener('ended', onVideoEnded);
      if (recordTimer) {
        clearInterval(recordTimer);
        recordTimer = null;
      }
      const chunks = recordChunks;
      const fname = recordFilename;
      const recMime = (mediaRecorder && mediaRecorder.mimeType) || 'video/webm';
      mediaRecorder = null;
      recordTargetVideo = null;
      recordChunks = [];

      if (chunks.length) {
        const blob = new Blob(chunks, { type: recMime });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = fname;
        a.style.display = 'none';
        (document.body || document.documentElement).appendChild(a);
        a.click();
        a.remove();
        setTimeout(function () { URL.revokeObjectURL(url); }, 60000);
        ctx.setPillFeedback('✓ 已保存录屏', 'success', 2600);
        broadcastRecordState({ recording: false, elapsed: 0, saved: true, filename: fname });
      } else {
        ctx.setPillFeedback('录制数据为空', 'error', 2400);
        broadcastRecordState({ recording: false, elapsed: 0, saved: false });
      }
      ctx.updateFloatingPill();
    };

    try {
      if (video.ended || (video.duration && video.currentTime >= video.duration - 0.5)) {
        video.currentTime = 0;
      }
      if (video.paused) {
        const p = video.play();
        if (p && typeof p.catch === 'function') p.catch(function () {});
      }
    } catch (err) {
      S.debugLog('recorder', 'auto-play warning', err);
    }

    mediaRecorder.start(500);
    recordTimer = setInterval(function () {
      if (recordTargetVideo && !recordTargetVideo.isConnected) {
        stopVideoRecording();
        return;
      }
      const elapsed = Math.floor((Date.now() - recordStartTs) / 1000);
      broadcastRecordState({ recording: true, elapsed: elapsed });
      ctx.updateFloatingPill();
    }, 1000);
    broadcastRecordState({ recording: true, elapsed: 0 });
    ctx.updateFloatingPill();
    return { ok: true, filename: recordFilename };
  }

  window.addEventListener('pagehide', function () {
    if (mediaRecorder && mediaRecorder.state !== 'inactive') {
      stopVideoRecording();
    }
  });

  ctx.isRecording = function () { return !!mediaRecorder; };
  ctx.getRecordStartTs = function () { return recordStartTs; };
  ctx.startVideoRecording = startVideoRecording;
  ctx.stopVideoRecording = stopVideoRecording;
})();
