// The render-page adapter of video.composer, embedded by compile.js after both composer models and the chunk data. HyperFrames
// owns video playback and seeking through the clip attributes. This adapter owns only the visual boxes. Its paused GSAP timeline
// is a clock, following the music-video HUD: each seek recomputes all visual state from the shared pure model, including backwards
// seeks and the first frame of a later chunk. No animation state is carried between frames, and no text is interpreted as HTML.
(function () {
  'use strict';
  var data = window.__VIDEO_COMPOSER_DATA;
  var model = window.OCDNodes.videoComposerModel;
  var elements = data.doc.layers.map(function (layer) { return document.getElementById('vc-' + layer.id); });

  function applyAt(t) {
    var states = model.frameState(data.doc, t, { mediaDurations: data.mediaDurations });
    var byId = new Map(states.map(function (state) { return [state.id, state]; }));
    data.doc.layers.forEach(function (layer, index) {
      var element = elements[index];
      var state = byId.get(layer.id);
      element.style.visibility = state ? 'visible' : 'hidden';
      if (!state) return;
      Object.assign(element.style, model.frameCss(state, data.canvas));
      if ((layer.type === 'text' || layer.type === 'subtitles') && !layer.keys.length) element.style.height = 'auto';
      if (layer.type === 'subtitles') element.firstElementChild.firstElementChild.textContent = state.text;
      if (layer.type === 'shape' || layer.type === 'image' || layer.type === 'video') {
        element.style.borderRadius = layer.type === 'shape' && layer.shape === 'ellipse' ? '50%' :
          Math.min(state.w * data.canvas.width, state.h * data.canvas.height) / 100 * layer.radius / 100 + 'px';
      }
    });
  }

  window.__videoComposerApplyAt = applyAt;
  var clock = { t: 0 };
  var timeline = gsap.timeline({ paused: true });
  timeline.to(clock, { t: data.duration, duration: data.duration, ease: 'none', onUpdate: function () { applyAt(data.t0 + clock.t); } }, 0);
  window.__timelines = window.__timelines || {};
  window.__timelines.main = timeline;
  applyAt(data.t0);
})();
