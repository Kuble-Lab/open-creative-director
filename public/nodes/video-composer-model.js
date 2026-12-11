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
  const LIMITS = Object.freeze({ ...image.LIMITS, layers: 60, duration: 180, videos: 16, images: 16, audios: 8, texts: 8, keys: 32, cues: 2000, cueChars: 300 });
  const TYPES = Object.freeze(['video', 'image', 'text', 'shape', 'subtitles', 'audio']);
  const ANIMATIONS = Object.freeze(['none', 'fade', 'slide-left', 'slide-right', 'slide-up', 'slide-down', 'zoom', 'pop', 'wipe-left', 'wipe-right', 'wipe-up', 'wipe-down', 'iris', 'blur']);
  const EASES = Object.freeze(['linear', 'ease-in', 'ease-out', 'ease-in-out', 'hold']);
  const KEY_FIELDS = Object.freeze(['x', 'y', 'w', 'h', 'rotation', 'opacity', 'scale']);
  const BLOCKS = Object.freeze(['lower-third', 'title-card', 'end-card', 'logo-bug', 'progress-bar']);
  const DEFAULT_FORMAT = '16:9';
  const DEFAULT_DURATION = 5;
  const DEFAULTS = Object.freeze(Object.fromEntries(TYPES.map((type) => [type, {
    ...(type === 'audio' ? { input: 0, asset: null, trim_in: 0, volume: 1, muted: false, loop: false, fade_in: 0, fade_out: 0 } : image.DEFAULTS[type === 'video' ? 'image' : type === 'subtitles' ? 'text' : type]),
    ...(type === 'subtitles' ? { text: '', cues: [], box_color: null, box_opacity: 0.75 } : {}),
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
      problem(`layer ${index + 1}: unknown type (video, image, text, shape, subtitles or audio)`);
      return null;
    }
    const type = raw.type;
    const layer = image.normalizeLayer({ ...raw, type: type === 'video' || type === 'audio' ? 'image' : type === 'subtitles' ? 'text' : type }, problem, index);
    layer.type = type;
    layer.start = timeIn(raw.start, LIMITS.duration - 1 / FPS, 0);
    layer.duration = timeIn(raw.duration, LIMITS.duration - layer.start, Math.min(DEFAULT_DURATION, LIMITS.duration - layer.start), 1 / FPS);
    layer.enter = animation(raw.enter, layer.duration, problem);
    layer.exit = animation(raw.exit, layer.duration, problem);
    if (type !== 'audio') {
      layer.scale = numberIn(raw.scale, 0.05, 10, 1);
      layer.keys = normalizeKeys(raw.keys, layer);
    }
    if (type === 'subtitles') {
      layer.text = '';
      layer.cues = normalizeCues(raw.cues);
      const color = image.hexColor(raw.box_color);
      layer.box_color = color && color.length === 7 ? color : null;
      layer.box_opacity = numberIn(raw.box_opacity, 0, 1, 0.75);
    }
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

  // Sparse property tracks: invalid values disappear, duplicate frame positions merge (last value wins).
  // Reuse the image boundary for geometry and angles, so keys cannot disagree with the base box.
  function normalizeKeys(raw, layer) {
    const keys = new Map();
    for (const value of Array.isArray(raw) ? raw : []) {
      if (!isObject(value) || !Number.isFinite(numberIn(value.at, 0, layer.duration, NaN))) continue;
      const at = timeIn(value.at, layer.duration, 0);
      const key = { ...(keys.get(at) || {}), at, ease: EASES.includes(value.ease) ? value.ease : 'ease-in-out' };
      const normalized = image.normalizeLayer({ ...layer, ...value, type: 'shape' });
      for (const field of KEY_FIELDS) {
        if (!Number.isFinite(numberIn(value[field], -Number.MAX_VALUE, Number.MAX_VALUE, NaN))) continue;
        key[field] = field === 'scale' ? numberIn(value.scale, 0.05, 10, 1) : normalized[field];
      }
      if (KEY_FIELDS.some(field => Object.hasOwn(key, field))) keys.set(at, key);
    }
    return [...keys.values()].sort((a, b) => a.at - b.at).slice(0, LIMITS.keys);
  }

  function keyEase(p, ease) {
    if (ease === 'hold') return 0;
    if (ease === 'ease-in') return p ** 3;
    if (ease === 'ease-out') return 1 - (1 - p) ** 3;
    if (ease === 'ease-in-out') return p < 0.5 ? 4 * p ** 3 : 1 - (-2 * p + 2) ** 3 / 2;
    return p;
  }

  // The editable values before enter/exit. Auto-key must capture these, never bake a transition into its own input.
  function keyValues(layer, elapsed) {
    const values = Object.fromEntries(KEY_FIELDS.map(field => [field, layer[field] ?? (field === 'scale' ? 1 : 0)]));
    for (const field of KEY_FIELDS) {
      const keys = (layer.keys || []).filter(key => Object.hasOwn(key, field));
      if (!keys.length) continue;
      const right = keys.findIndex(key => key.at > elapsed);
      if (right === 0) values[field] = keys[0][field];
      else if (right === -1) values[field] = keys[keys.length - 1][field];
      else {
        const a = keys[right - 1], b = keys[right];
        values[field] = a[field] + (b[field] - a[field]) * keyEase((elapsed - a.at) / (b.at - a.at), a.ease);
      }
    }
    return values;
  }

  function setKey(layer, elapsed, patch = {}) {
    if (layer.type === 'audio') return layer;
    const at = timeIn(elapsed, layer.duration, 0), keys = [...(layer.keys || [])];
    const index = keys.findIndex(key => key.at === at);
    if (index < 0 && keys.length >= LIMITS.keys) return layer;
    const key = { ...(index < 0 ? { at, ease: 'ease-in-out' } : keys[index]), ...patch, at };
    if (index < 0) keys.push(key); else keys[index] = key;
    return normalizeLayer({ ...layer, keys });
  }

  const plainText = value => Array.from(String(value ?? '').replace(/<[^>]*>/g, '').replace(/\r\n?/g, '\n')).slice(0, LIMITS.cueChars).join('');
  // Entities belong to the file format, not to already-normalized cue text. Decode once at import only.
  const decodeSubtitleText = text => text.replace(/&(amp|lt|gt|quot|apos|nbsp|#\d+|#x[0-9a-f]+);/gi, (match, entity) => {
    const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
    if (entity[0] !== '#') return named[entity.toLowerCase()];
    const n = entity[1].toLowerCase() === 'x' ? parseInt(entity.slice(2), 16) : Number(entity.slice(1));
    return n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) ? String.fromCodePoint(n) : '';
  });

  function normalizeCues(raw, duration = Number.MAX_SAFE_INTEGER / FPS) {
    const cues = [];
    for (const cue of Array.isArray(raw) ? raw : []) {
      if (!isObject(cue) || typeof cue.text !== 'string') continue;
      const start = timeIn(cue.start, duration, NaN), end = timeIn(cue.end, duration, NaN);
      const text = plainText(cue.text).trim();
      if (Number.isFinite(start) && end > start && text) cues.push({ start, end, text });
      if (cues.length === LIMITS.cues) break;
    }
    return cues.sort((a, b) => a.start - b.start || a.end - b.end);
  }

  function parseSubtitles(text) {
    if (typeof text !== 'string') return [];
    const lines = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n');
    const stamp = value => {
      const m = /^(?:(\d+):)?(\d{1,2}):(\d{2})[.,](\d{1,3})$/.exec(value);
      return m && Number(m[2]) < 60 && Number(m[3]) < 60 ? Number(m[1] || 0) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number(m[4].padEnd(3, '0')) / 1000 : NaN;
    };
    const cues = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (/^(NOTE(?:\s|$)|STYLE$|REGION$)/.test(line)) { while (i + 1 < lines.length && lines[i + 1].trim()) i++; continue; }
      const timing = /^(\S+)\s+-->\s+(\S+)/.exec(line);
      if (!timing) continue;
      const body = [];
      while (i + 1 < lines.length && lines[i + 1].trim() && !lines[i + 1].includes('-->')) {
        if (/^\d+$/.test(lines[i + 1].trim()) && lines[i + 2]?.includes('-->')) { i++; break; } // next cue identifier, with no empty separator
        body.push(lines[++i]);
      }
      cues.push({ start: stamp(timing[1]), end: stamp(timing[2]), text: decodeSubtitleText(body.join('\n')) });
      if (cues.length >= LIMITS.cues) break;
    }
    return normalizeCues(cues);
  }

  function formatSrt(cues) {
    const stamp = time => {
      const ms = Math.round(time * 1000);
      return [Math.floor(ms / 3600000), Math.floor(ms / 60000) % 60, Math.floor(ms / 1000) % 60].map(n => String(n).padStart(2, '0')).join(':') + ',' + String(ms % 1000).padStart(3, '0');
    };
    return normalizeCues(cues).map((cue, i) => `${i + 1}\n${stamp(cue.start)} --> ${stamp(cue.end)}\n${cue.text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}\n`).join('\n');
  }

  function subtitleCues(layer, texts, parsed) {
    if (Number.isInteger(layer.text_input) && Array.isArray(parsed?.[layer.text_input])) return parsed[layer.text_input];
    return Number.isInteger(layer.text_input) && typeof texts?.[layer.text_input] === 'string' ? parseSubtitles(texts[layer.text_input]) : layer.cues || [];
  }

  // A crossfade preserves the selected layer's end, making its head overlap the nearest preceding visual source.
  function crossfadeWithPrevious(layers, id, seconds = 0.5) {
    const current = layers.find(layer => layer.id === id);
    if (!current || current.locked || !['video', 'image'].includes(current.type)) return layers;
    const previous = layers.filter(layer => layer.id !== id && !layer.hidden && ['video', 'image'].includes(layer.type) && layerEnd(layer) <= current.start)
      .sort((a, b) => layerEnd(b) - layerEnd(a))[0];
    if (!previous) return layers;
    const maximum = Math.min(previous.duration / 2, current.duration / 2, layerEnd(previous));
    const overlap = timeIn(seconds, maximum, Math.min(0.5, maximum));
    if (!overlap) return layers;
    const start = frame(layerEnd(previous) - overlap), shift = frame(current.start - start);
    return layers.map(layer => layer.id === id ? normalizeLayer({ ...layer, start, duration: frame(layer.duration + shift),
      keys: (layer.keys || []).map(key => ({ ...key, at: frame(key.at + shift) })), enter: { type: 'fade', duration: overlap } }) : layer);
  }

  // Blocks return only their new layers. Passing the existing layers reserves IDs and enforces the document limit atomically.
  function blockLayers(name, { start = 0, duration = 4, canvas = FORMATS[DEFAULT_FORMAT], brand, labels = {}, layers = [] } = {}) {
    if (!BLOCKS.includes(name)) return [];
    const portrait = canvas.height > canvas.width, margin = portrait ? 8 : 6;
    const colors = image.brandColors(brand), font = image.brandFonts(brand)[0]?.family || image.DEFAULT_FONT;
    const primary = colors[0]?.hex || '#265bdb', dark = colors[1]?.hex || colors[0]?.hex || '#101827';
    const text = (label, patch) => ({ type: 'text', text: labels[label] || '', font, color: '#ffffff', size: portrait ? 7 : 4, ...patch });
    const full = { x: 0, y: 0, w: 100, h: 100 };
    const enter = { type: name === 'lower-third' ? 'slide-left' : name === 'end-card' ? 'pop' : 'fade', duration: 0.5 };
    let parts;
    if (name === 'lower-third') parts = [
      { type: 'shape', x: margin, y: 73, w: 100 - 2 * margin, h: portrait ? 17 : 20, fill: primary },
      text('name', { x: margin + 3, y: 75, w: 100 - 2 * margin - 6, h: 7, align: 'left' }),
      text('role', { x: margin + 3, y: portrait ? 82 : 84, w: 100 - 2 * margin - 6, h: 5, size: portrait ? 4 : 2.5, weight: 400, align: 'left' })
    ];
    if (name === 'title-card') parts = [{ type: 'shape', ...full, fill: dark },
      text('title', { x: margin, y: portrait ? 36 : 30, w: 100 - margin * 2, h: 20, size: portrait ? 10 : 7 }),
      text('subtitle', { x: margin, y: 57, w: 100 - margin * 2, h: 10, weight: 400 })];
    if (name === 'end-card') parts = [{ type: 'shape', ...full, fill: dark },
      text('cta', { x: margin, y: 32, w: 100 - margin * 2, h: 20, size: portrait ? 9 : 6 }),
      { type: 'shape', x: portrait ? 15 : 30, y: 62, w: portrait ? 70 : 40, h: 12, radius: 15, fill: primary },
      text('button', { x: portrait ? 18 : 33, y: 64, w: portrait ? 64 : 34, h: 8 })];
    if (name === 'logo-bug') parts = [{ type: 'image', input: 0, x: 78, y: 4, w: 17, h: portrait ? 10 : 17, fit: 'contain' }];
    // Width shares the geometry minimum (0.1%); it is visually zero at normal stage sizes.
    if (name === 'progress-bar') parts = [{ type: 'shape', enter: { type: 'none', duration: 0 }, exit: { type: 'none', duration: 0 }, x: 0, y: 99, w: 100, h: 1, fill: primary,
      keys: [{ at: 0, w: 0, ease: 'linear' }, { at: duration, w: 100, ease: 'linear' }] }];
    if (layers.length + parts.length > LIMITS.layers || (name === 'logo-bug' && layers.filter(layer => layer.type === 'image').length >= LIMITS.images)) {
      const error = new Error('Video Composer layer limit'); error.code = 'VIDEO_COMPOSER_LIMIT'; throw error;
    }
    const result = [];
    for (const part of parts) result.push(newLayer(part.type, [...layers, ...result], { start, duration, enter, exit: { type: 'fade', duration: 0.5 }, ...part }));
    return result;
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
    if (amount === 0) return;
    if (anim.type === 'fade' || anim.type === 'blur') state.opacity *= 1 - amount;
    if (anim.type === 'blur') state.blur = 24 * amount;
    if (anim.type.startsWith('wipe-') || anim.type === 'iris') state.clip = { type: anim.type, progress: 1 - amount };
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
      const elapsed = t - layer.start;
      const state = { id: layer.id, ...keyValues(layer, elapsed), dx: 0, dy: 0, mediaTime: null };
      if (layer.type === 'subtitles') {
        const cue = subtitleCues(layer, options.texts, options.parsedSubtitles).find(cue => elapsed >= cue.start && elapsed < cue.end);
        if (!cue) return null;
        state.text = layer.uppercase ? cue.text.toUpperCase() : cue.text;
      }
      if (layer.type === 'video') {
        state.mediaTime = layer.trim_in + elapsed;
        const duration = mediaDuration(layer, options);
        if (duration && layer.loop) state.mediaTime %= duration;
      }
      if (layer.enter.duration && elapsed < layer.enter.duration) transition(state, layer.enter, clamp(elapsed / layer.enter.duration, 0, 1), true);
      const remaining = layerEnd(layer) - t;
      if (layer.exit.duration && remaining <= layer.exit.duration) transition(state, layer.exit, clamp(1 - remaining / layer.exit.duration, 0, 1), false);
      return state;
    }).filter(Boolean);
  }

  function frameCss(state, canvas) {
    const clip = state.clip, hidden = clip ? (1 - clip.progress) * 100 : 0;
    let clipPath = '';
    if (clip?.type === 'iris') clipPath = `circle(${clip.progress * 71}% at 50% 50%)`;
    if (clip?.type === 'wipe-left') clipPath = `inset(0 ${hidden}% 0 0)`;
    if (clip?.type === 'wipe-right') clipPath = `inset(0 0 0 ${hidden}%)`;
    if (clip?.type === 'wipe-up') clipPath = `inset(0 0 ${hidden}% 0)`;
    if (clip?.type === 'wipe-down') clipPath = `inset(${hidden}% 0 0 0)`;
    const box = image.boxPx(state, canvas);
    return { left: `${box.x}px`, top: `${box.y}px`, width: `${box.w}px`, height: `${box.h}px`,
      opacity: String(state.opacity), clipPath, filter: state.blur ? `blur(${state.blur}px)` : '',
      transform: `translate(${state.dx * canvas.width / 100}px,${state.dy * canvas.height / 100}px) rotate(${state.rotation}deg) scale(${state.scale})` };
  }

  function subtitleBackground(layer) {
    return layer.box_color ? layer.box_color + Math.round(layer.box_opacity * 255).toString(16).padStart(2, '0') : 'transparent';
  }

  const AGENT_FORMAT =
    'Object {"layers":[...]}, bottom layer first, at most 60 layers (16 video, 16 image, 8 audio). Fixed 30 fps, max 180 seconds. ' +
    'Formats: 16:9 (1920x1080 landscape, default), 9:16 (1080x1920 portrait), 1:1 (1080x1080 square). Node duration: auto (last layer end, min 1s) or 1..180 seconds; background #rrggbb (default #000000); quality draft|standard|high (default standard). ' +
    'Common fields: id (unique letters/digits/_/-, max 32), type, name, hidden, locked, opacity 0..1. Visual boxes: x,y,w,h in stage percent, rotation in degrees. ' +
    'Timing: start>=0, duration>=1/30 second (default 5), end<=180; all times rounded to frames. ' +
    'enter and exit: {"type":"none|fade|slide-left|slide-right|slide-up|slide-down|zoom|pop|wipe-left|wipe-right|wipe-up|wipe-down|iris|blur","duration":seconds<=layer duration/2}, default none/0. ' +
    'Slide names are the stage side, one full stage away. Enter easeOutCubic, exit easeInCubic; pop backOut overshoot. Zoom scales 0.8..1, pop 0..1. ' +
    'Video: input (0..15 at videos), asset (null or 0..63, replaces input), fit cover|contain|fill, radius 0..50, trim_in>=0, volume 0..2 (default 1), muted/loop booleans. ' +
    'Image: input (0..15 at images), asset, fit, flip_x, flip_y, radius. Audio: input (0..7 at audios), asset, trim_in, volume, muted, loop, fade_in/fade_out in seconds<=duration; no box. ' +
    'Text: text, text_input (null or 0..7 at texts), font (bundled or brand family), weight 100..1000, size in stage-width percent, color #rrggbb or #rrggbbaa, ' +
    'align left|center|right, line_height, letter_spacing in em, uppercase, shadow. Shape: shape rect|ellipse, fill, radius. ' +
    'Visual keys: up to 32 {at,x?,y?,w?,h?,rotation?,opacity?,scale?,ease}; at relative to layer start, frame-rounded, scale 0.05..10; ease linear|ease-in|ease-out|ease-in-out|hold (default ease-in-out). Sparse property tracks, left key easing, first/last value outside track. ' +
    'Subtitles: text styling plus cues [{start,end,text}] (relative, at most 2000, 300 characters each) or text_input (SRT/WebVTT at texts); box_color #rrggbb or null and box_opacity 0..1. ' +
    'Blocks lower-third, title-card, end-card, logo-bug, progress-bar create ordinary editable layers. ' +
    'Text/shape gradient: null or {"type":"linear|radial","angle":CSS degrees,"stops":[{"at":0..100,"color":"#rrggbb or #rrggbbaa"},...]} (2..6 stops).';

  // Re-export shared editor helpers unchanged, with the time-specific operations replacing only their image counterparts.
  return { ...image, FORMATS, DEFAULT_FORMAT, DEFAULT_DURATION, DEFAULTS, FPS, LIMITS, TYPES, ANIMATIONS, AGENT_FORMAT,
    normalizeLayer, normalizeComposition, normalizeKeys, keyValues, setKey, EASES, KEY_FIELDS, BLOCKS, blockLayers, crossfadeWithPrevious,
    normalizeCues, parseSubtitles, formatSrt, subtitleCues, subtitleBackground, frameCss, frame, layerEnd, docDuration, newLayer, frameState, sourceKey, mediaDuration,
    canvasSize: (params = {}) => { const { width, height } = FORMATS[Object.hasOwn(FORMATS, params.format) ? params.format : DEFAULT_FORMAT]; return { width, height }; } };
});
