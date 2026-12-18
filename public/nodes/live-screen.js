'use strict';

// Screen selection is a separate user gesture. The muted video stays local until
// a connected voice session requests a JPEG. No camera, system audio or file storage.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.OCDNodes.liveScreen = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  function captureError(error) {
    switch (error?.name) {
      case 'NotAllowedError':
      case 'AbortError': return 'screenDenied';
      case 'NotReadableError': return 'screenSystem';
      case 'InvalidStateError': return 'screenFocus';
      case 'NotFoundError':
      case 'NotSupportedError': return 'screenUnavailable';
      default: return 'screenFailed';
    }
  }

  function createScreen({ video, onState }, env = window) {
    let stream, canvas, version = 0, active = false, timer, sending = false;
    const available = () => Boolean(env.isSecureContext !== false && env.navigator?.mediaDevices?.getDisplayMedia);
    const release = media => media?.getTracks().forEach(track => {
      track.onended = null;
      track.stop();
    });
    const leave = () => stop();

    function stop(reason = '') {
      version++;
      active = sending = false;
      clearTimeout(timer);
      env.removeEventListener('pagehide', leave);
      release(stream);
      stream = null;
      canvas = null;
      if (video.srcObject) {
        video.pause();
        video.srcObject = null;
      }
      onState('idle', reason);
    }

    async function choose() {
      if (!available()) return stop('screenUnavailable');
      stop();
      const id = version;
      env.addEventListener('pagehide', leave);
      onState('selecting');
      try {
        // Call the picker synchronously inside the click. Some browsers reject
        // getDisplayMedia after awaiting getUserMedia or a network preflight.
        const selected = await env.navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
        if (id !== version) return release(selected);
        stream = selected;
        const track = stream.getVideoTracks()[0];
        if (!track || track.readyState === 'ended') return stop('screenFailed');
        track.onended = leave;
        video.muted = true;
        onState('preparing');
        video.srcObject = stream;
        timer = setTimeout(() => { if (id === version) stop('screenSystem'); }, 10000);
        await video.play();
        if (id !== version) return;
        clearTimeout(timer);
        active = true;
        onState('preview');
      } catch (error) {
        if (id === version) stop(captureError(error));
      }
    }

    // Google accepts input.video.append at 1 FPS. Stay under the negotiated
    // single-message limit, including base64 expansion and the JSON envelope.
    function frame(maxMessageSize) {
      if (!active || !stream) return null;
      const track = stream.getVideoTracks()[0];
      if (!track || track.readyState === 'ended') { stop(); return null; }
      if (track.muted || video.readyState < 2 || !video.videoWidth || !video.videoHeight) return null;
      const limit = Math.min(maxMessageSize || 65536, 65536) - 256;
      canvas ||= env.document.createElement('canvas');
      const ctx = canvas.getContext('2d', { alpha: false });
      for (const [edge, quality] of [[1280, 0.78], [960, 0.65], [720, 0.56], [480, 0.48], [320, 0.4]]) {
        const scale = Math.min(1, edge / Math.max(video.videoWidth, video.videoHeight));
        canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
        canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        const data = canvas.toDataURL('image/jpeg', quality).split(',')[1];
        if (data && data.length <= limit) return data;
      }
      throw new Error('Frame too large');
    }

    function sent() {
      if (!active || sending) return;
      sending = true;
      onState('sending');
    }
    return { available, choose, stop, frame, sent };
  }

  return { createScreen, captureError };
});
