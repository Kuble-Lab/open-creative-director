'use strict';

// The time model of video.composer: a percent-based stage with visual layers and sound tracks, bottom layer first. The node, the
// editor and the render page all read this module. In particular frameState is the entire animation contract: a seek to any time
// produces the same picture without replaying earlier frames. No DOM, files, clocks or GSAP belong here.
// Geometry, text, colours, gradients and fonts come from the Image Composer rather than a second implementation. Load that module
// first in the browser. UMD exposes module.exports in Node and OCDNodes.videoComposerModel in the editor and embedded render page.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./composer-model'));
  else {
    root.OCDNodes = root.OCDNodes || {};
    root.OCDNodes.videoComposerModel = factory(root.OCDNodes.composerModel);
  }
})(typeof self !== 'undefined' ? self : this, function (image) {
  const { isObject, numberIn, intIn, clamp } = image;
  const FPS = 30;
  const FORMATS = Object.freeze({
    '16:9': Object.freeze({ width: 1920, height: 1080, format: 'landscape' }),
    '9:16': Object.freeze({ width: 1080, height: 1920, format: 'portrait' }),
    '1:1': Object.freeze({ width: 1080, height: 1080, format: 'square' })
  });
  const LIMITS = Object.freeze({ ...image.LIMITS, layers: 60, duration: 180, videos: 16, images: 16, audios: 8, texts: 8 });
  const TYPES = Object.freeze(['video', 'image', 'text', 'shape', 'audio']);
  const ANIMATIONS = Object.freeze(['none', 'fade', 'slide-left', 'slide-right', 'slide-up', 'slide-down', 'zoom', 'pop']);
  const DEFAULT_FORMAT = '16:9';
  const DEFAULT_DURATION = 5;
  const DEFAULTS = Object.freeze(Object.fromEntries(TYPES.map((type) => [type, {
    ...(type === 'audio' ? { input: 0, asset: null, trim_in: 0, volume: 1, muted: false, loop: false, fade_in: 0, fade_out: 0 } : image.DEFAULTS[type === 'video' ? 'image' : type]),
    ...(type === 'video' ? { trim_in: 0, volume: 1, muted: false, loop: false } : {}),
    start: 0, duration: DEFAULT_DURATION, enter: { type: 'none', duration: 0 }, exit: { type: 'none', duration: 0 }
  }])));

  // Seconds rounded to the nearest whole frame. Store the quotient, not a decimal rounded to milliseconds: 1/30 is recurring.
  function frame(t) {
    const n = numberIn(t, -Number.MAX_SAFE_INTEGER / FPS, Number.MAX_SAFE_INTEGER / FPS, 0, 12);
    return Math.round(n * FPS) / FPS || 0;
  }

  function timeIn(value, max, fallback, min = 0) {
    return clamp(Math.round(numberIn(value, min, max, fallback, 12) * FPS), Math.ceil(min * FPS), Math.floor(max * FPS + 1e-9)) / FPS;
  }

  function animation(raw, duration, problem) {
    const value = isObject(raw) ? raw : {};
    const type = ANIMATIONS.includes(value.type) ? value.type : 'none';
    if (raw !== undefined && (!isObject(raw) || !ANIMATIONS.includes(value.type))) problem('animation: expected a known type and duration');
    return { type, duration: type === 'none' ? 0 : timeIn(value.duration, duration / 2, 0) };
  }

  // Invalid layer kinds are omitted; other fields follow the same forgiving normalization as the Image Composer. A sound track has
  // no box. Its identity and common flags still use the shared normalizer; the temporary image fields are removed afterwards.
  function normalizeLayer(raw, problem = () => {}, index = 0) {
    if (!isObject(raw) || !TYPES.includes(raw.type)) {
      problem(`layer ${index + 1}: unknown type (video, image, text, shape or audio)`);
      return null;
    }
    const type = raw.type;
    const layer = image.normalizeLayer({ ...raw, type: type === 'video' || type === 'audio' ? 'image' : type }, problem, index);
    layer.type = type;
    layer.start = timeIn(raw.start, LIMITS.duration - 1 / FPS, 0);
    layer.duration = timeIn(raw.duration, LIMITS.duration - layer.start, Math.min(DEFAULT_DURATION, LIMITS.duration - layer.start), 1 / FPS);
    layer.enter = animation(raw.enter, layer.duration, problem);
    layer.exit = animation(raw.exit, layer.duration, problem);
    if (type === 'video' || type === 'audio') {
      layer.input = intIn(raw.input, 0, (type === 'audio' ? LIMITS.audios : LIMITS.videos) - 1, 0);
      layer.trim_in = timeIn(raw.trim_in, Number.MAX_SAFE_INTEGER / FPS, 0);
      layer.volume = numberIn(raw.volume, 0, 2, 1);
      layer.muted = raw.muted === true;
      layer.loop = raw.loop === true;
    }
    if (type === 'video') {
      delete layer.flip_x;
      delete layer.flip_y;
    }
    if (type === 'audio') {
      for (const key of ['x', 'y', 'w', 'h', 'rotation', 'fit', 'flip_x', 'flip_y', 'radius']) delete layer[key];
      layer.fade_in = timeIn(raw.fade_in, layer.duration, 0);
      layer.fade_out = timeIn(raw.fade_out, layer.duration, 0);
    }
    return layer;
  }

  // Accept the node value, a bare layer list or JSON of either. Like the Image Composer an array collects problems; a callback is
  // accepted as well so validators and agents can stream notices. Limits count layers, independently of connected input counts.
  function normalizeComposition(raw, problems) {
    const problem = typeof problems === 'function' ? problems : (text) => { if (Array.isArray(problems)) problems.push(text); };
    let value = raw;
    if (typeof value === 'string') {
      try { value = value.trim() ? JSON.parse(value) : {}; }
      catch (_) { problem('layers: the text is not JSON'); value = {}; }
    }
    const list = Array.isArray(value) ? value : isObject(value) && Array.isArray(value.layers) ? value.layers : [];
    if (isObject(value) && value.layers !== undefined && !Array.isArray(value.layers)) problem('layers: "layers" must be a list');
    if (list.length > LIMITS.layers) problem(`layers: at most ${LIMITS.layers} layers, the rest is left out`);
    const used = new Set();
    const counts = { video: 0, image: 0, audio: 0 };
    const layers = [];
    list.slice(0, LIMITS.layers).forEach((rawLayer, index) => {
      const layer = normalizeLayer(rawLayer, problem, index);
      if (!layer) return;
      if (Object.hasOwn(counts, layer.type) && ++counts[layer.type] > LIMITS[`${layer.type}s`]) {
        problem(`layers: at most ${LIMITS[`${layer.type}s`]} ${layer.type} layers, the rest is left out`);
        return;
      }
      if (!layer.id || used.has(layer.id)) layer.id = image.freeId(used);
      used.add(layer.id);
      layers.push(layer);
    });
    return { layers };
  }

  const layerEnd = (layer) => (Math.round(layer.start * FPS) + Math.round(layer.duration * FPS)) / FPS;
  function docDuration(doc, durationParam = 'auto') {
    if (durationParam !== 'auto' && durationParam !== undefined) {
      const number = numberIn(durationParam, 1, LIMITS.duration, NaN, 12);
      if (Number.isFinite(number)) return timeIn(number, LIMITS.duration, 1, 1);
    }
    return Math.max(1, ...normalizeComposition(doc).layers.map(layerEnd));
  }

  function newLayer(type, existing = [], patch = {}) {
    return normalizeLayer({ ...patch, type, id: image.freeId(new Set(existing.map((layer) => layer.id))) });
  }

  // The same source key is used by the compiler and audio collector. Asset indices replace connected input indices.
  function sourceKey(layer) {
    return layer.asset !== null && layer.asset !== undefined ? `asset:${layer.asset}` : `input:${layer.type === 'video' ? 'videos' : layer.type === 'audio' ? 'audios' : 'images'}:${layer.input}`;
  }

  // Durations may be a key-to-seconds object/Map (source key first, layer id as a convenience for previews), or durationOf(layer).
  function mediaDuration(layer, options = {}) {
    let value;
    if (typeof options.durationOf === 'function') value = options.durationOf(layer);
    else {
      const durations = options.mediaDurations || {};
      value = durations instanceof Map ? durations.get(sourceKey(layer)) ?? durations.get(layer.id) : durations[sourceKey(layer)] ?? durations[layer.id];
    }
    return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
  }

  const easeOutCubic = (p) => 1 - (1 - p) ** 3;
  const easeInCubic = (p) => p ** 3;
  const backOut = (p) => 1 + 2.70158 * (p - 1) ** 3 + 1.70158 * (p - 1) ** 2;

  // Slides move a full stage width/height, measured in stage percent, before rotation. Enter names the side it comes from; exit
  // names the side it leaves towards. Zoom starts/ends at 0.8; pop starts/ends at zero and overshoots with the back-out curve.
  function transition(state, anim, p, entering) {
    if (!anim.duration || anim.type === 'none') return;
    const progress = entering ? easeOutCubic(p) : easeInCubic(p);
    const amount = entering ? 1 - progress : progress;
    if (anim.type === 'fade') state.opacity *= 1 - amount;
    if (anim.type === 'slide-left') state.dx -= 100 * amount;
    if (anim.type === 'slide-right') state.dx += 100 * amount;
    if (anim.type === 'slide-up') state.dy -= 100 * amount;
    if (anim.type === 'slide-down') state.dy += 100 * amount;
    if (anim.type === 'zoom') state.scale *= 1 - 0.2 * amount;
    if (anim.type === 'pop') state.scale *= backOut(entering ? p : 1 - p);
  }

  // Visible visual layers only, in stacking order. Time is continuous for smooth preview scrubbing; stored layer boundaries are
  // exact frame multiples. The right boundary is excluded. Loop wraps the entire source (including trim on the first pass), just
  // as ffmpeg -stream_loop does for the sound. Non-looping media keeps its source time; the media player owns end-of-source behaviour.
  function frameState(doc, t, options = {}) {
    if (!Number.isFinite(t)) return [];
    const layers = Array.isArray(doc?.layers) ? doc.layers : [];
    return layers.filter((layer) => !layer.hidden && layer.type !== 'audio' && t >= layer.start && t < layerEnd(layer)).map((layer) => {
      const state = { id: layer.id, opacity: layer.opacity, dx: 0, dy: 0, scale: 1, rotation: layer.rotation, mediaTime: null };
      const elapsed = t - layer.start;
      if (layer.type === 'video') {
        state.mediaTime = layer.trim_in + elapsed;
        const duration = mediaDuration(layer, options);
        if (duration && layer.loop) state.mediaTime %= duration;
      }
      if (layer.enter.duration && elapsed < layer.enter.duration) transition(state, layer.enter, clamp(elapsed / layer.enter.duration, 0, 1), true);
      const remaining = layerEnd(layer) - t;
      if (layer.exit.duration && remaining <= layer.exit.duration) transition(state, layer.exit, clamp(1 - remaining / layer.exit.duration, 0, 1), false);
      return state;
    });
  }

  const AGENT_FORMAT =
    'Object {"layers":[...]}, bottom layer first, at most 60 layers (16 video, 16 image, 8 audio). Fixed 30 fps, max 180 seconds. ' +
    'Formats: 16:9 (1920x1080 landscape, default), 9:16 (1080x1920 portrait), 1:1 (1080x1080 square). Node duration: auto (last layer end, min 1s) or 1..180 seconds; background #rrggbb (default #000000); quality draft|standard|high (default standard). ' +
    'Common fields: id (unique letters/digits/_/-, max 32), type, name, hidden, locked, opacity 0..1. Visual boxes: x,y,w,h in stage percent, rotation in degrees. ' +
    'Timing: start>=0, duration>=1/30 second (default 5), end<=180; all times rounded to frames. ' +
    'enter and exit: {"type":"none|fade|slide-left|slide-right|slide-up|slide-down|zoom|pop","duration":seconds<=layer duration/2}, default none/0. ' +
    'Slide names are the stage side, one full stage away. Enter easeOutCubic, exit easeInCubic; pop backOut overshoot. Zoom scales 0.8..1, pop 0..1. ' +
    'Video: input (0..15 at videos), asset (null or 0..63, replaces input), fit cover|contain|fill, radius 0..50, trim_in>=0, volume 0..2 (default 1), muted/loop booleans. ' +
    'Image: input (0..15 at images), asset, fit, flip_x, flip_y, radius. Audio: input (0..7 at audios), asset, trim_in, volume, muted, loop, fade_in/fade_out in seconds<=duration; no box. ' +
    'Text: text, text_input (null or 0..7 at texts), font (bundled or brand family), weight 100..1000, size in stage-width percent, color #rrggbb or #rrggbbaa, ' +
    'align left|center|right, line_height, letter_spacing in em, uppercase, shadow. Shape: shape rect|ellipse, fill, radius. ' +
    'Text/shape gradient: null or {"type":"linear|radial","angle":CSS degrees,"stops":[{"at":0..100,"color":"#rrggbb or #rrggbbaa"},...]} (2..6 stops).';

  // Re-export shared editor helpers unchanged, with the time-specific operations replacing only their image counterparts.
  return { ...image, FORMATS, DEFAULT_FORMAT, DEFAULT_DURATION, DEFAULTS, FPS, LIMITS, TYPES, ANIMATIONS, AGENT_FORMAT,
    normalizeLayer, normalizeComposition, frame, layerEnd, docDuration, newLayer, frameState, sourceKey, mediaDuration,
    canvasSize: (params = {}) => { const { width, height } = FORMATS[Object.hasOwn(FORMATS, params.format) ? params.format : DEFAULT_FORMAT]; return { width, height }; } };
});
