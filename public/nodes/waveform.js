'use strict';

// Asset waveforms shared by timeline review and the video stage. Decode each URL once; failures leave an empty waveform.
// Sampling accepts a source time, letting trimmed and looping sound layers display the same samples that will be heard.
(function (root) {
  const OCD = root.OCDNodes;
  const tl = OCD.timeline;
  const peakCache = new Map(); // asset id -> Promise<number[] | null>
  let audioContext = null;
  function peaksOf(asset) {
    if (!asset || !asset.url) return Promise.resolve(null);
    const key = asset.id || asset.url;
    if (peakCache.has(key)) return peakCache.get(key);
    const Context = root.AudioContext || root.webkitAudioContext;
    const promise = !Context || typeof root.fetch !== 'function' ? Promise.resolve(null) : root.fetch(OCD.api.rel(asset.url), { credentials: 'same-origin' })
      .then((response) => (response.ok ? response.arrayBuffer() : Promise.reject(new Error(String(response.status)))))
      .then((buffer) => {
        audioContext = audioContext || new Context();
        return audioContext.decodeAudioData(buffer);
      })
      .then((decoded) => {
        const channels = [];
        for (let index = 0; index < decoded.numberOfChannels; index++) channels.push(decoded.getChannelData(index));
        return tl.peaks(channels, Math.max(200, Math.min(8192, Math.round(decoded.duration * 50))));
      })
      .catch(() => null);
    peakCache.set(key, promise);
    return promise;
  }

  function sample(peaks, time, duration, loop = false) {
    if (!peaks?.length || !(duration > 0) || time < 0) return 0;
    if (loop) time %= duration;
    if (time >= duration) return 0;
    return peaks[Math.min(peaks.length - 1, Math.floor(time / duration * peaks.length))] || 0;
  }
  OCD.waveform = { peaksOf, sample };
})(window);
