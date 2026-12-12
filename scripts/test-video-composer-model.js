'use strict';

// The Video Composer model is shared by preview, server and render page. These tests exercise its document boundary and time
// contract without a DOM or renderer: frame arithmetic, source times, all animation curves and the unchanged Image Composer helpers.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const model = require('../public/nodes/video-composer-model');
const image = require('../public/nodes/composer-model');
const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-8, `${actual} != ${expected}`);

assert.equal(model.FPS, 30);
assert.deepEqual(model.FORMATS, {
  '16:9': { width: 1920, height: 1080, format: 'landscape' },
  '9:16': { width: 1080, height: 1920, format: 'portrait' },
  '1:1': { width: 1080, height: 1080, format: 'square' }
});
assert.deepEqual(model.canvasSize({ format: '9:16' }), { width: 1080, height: 1920 });
assert.deepEqual(model.canvasSize({ format: 'constructor' }), { width: 1920, height: 1080 });
for (const key of ['hexColor', 'gradientCss', 'boxPx', 'fromPx', 'snapMove', 'snapEdges', 'freeId', 'layerText', 'layerSummary', 'FONTS']) assert.equal(model[key], image[key]);
for (const t of [0, 1 / 30, 0.02, 1.016, 1.018, 179.999]) near(model.frame(t) * 30, Math.round(t * 30));
assert.equal(model.frame('bad'), 0);
assert.equal(model.frame(Infinity), 0);
assert.equal(model.frame(-0.001), 0);

const problems = [];
const normalized = model.normalizeComposition(JSON.stringify({ layers: [
  { type: 'video', id: 'a', start: '0.02', duration: '2.02', trim_in: '1.02', volume: 9, input: 88, fit: 'bad', radius: 80, enter: { type: 'fade', duration: 90 } },
  { type: 'text', id: 'a', text_input: 80, color: 'red', font: '<Bad Font>', gradient: { type: 'linear', stops: [{ at: 0, color: '#fff' }, { at: 100, color: '#000' }] } },
  { type: 'shape', id: '<script>', fill: '#abc' },
  { type: 'audio', start: 999, duration: -9, input: 88, volume: -1, fade_in: 99, fade_out: 99, x: 20 },
  { type: 'unknown' }, null
] }), problems);
assert.equal(normalized.layers.length, 4);
const [video, text, shape, audio] = normalized.layers;
assert.equal(video.start, 1 / 30);
assert.equal(video.duration, 61 / 30);
assert.equal(video.trim_in, 31 / 30);
assert.equal(video.input, 15);
assert.equal(video.volume, 2);
assert.equal(video.fit, 'cover');
assert.equal(video.radius, 50);
assert.equal(video.enter.duration, 1, 'half-duration animation cap rounds down to a frame');
assert.equal(text.text_input, 7);
assert.equal(text.color, image.DEFAULTS.text.color);
assert.equal(text.font, 'Bad Font');
assert.equal(text.gradient.stops[0].color, '#ffffff');
assert.equal(shape.fill, '#aabbcc');
assert.equal(new Set(normalized.layers.map((layer) => layer.id)).size, 4);
assert.ok(normalized.layers.every((layer) => /^[\w-]{1,32}$/.test(layer.id)));
assert.equal(audio.start, 5399 / 30);
assert.equal(audio.duration, 1 / 30);
assert.equal(model.layerEnd(audio), 180);
assert.equal(audio.input, 7);
assert.equal(audio.volume, 0);
assert.equal(audio.fade_in, 1 / 30);
for (const key of ['x', 'y', 'w', 'h', 'rotation', 'fit', 'radius']) assert.ok(!Object.hasOwn(audio, key));
assert.ok(problems.some((s) => /unknown type/.test(s)));
assert.ok(problems.some((s) => /color must/.test(s)));
for (const invalid of [NaN, Infinity, {}, [], 'bad', null, true]) {
  const layer = model.normalizeLayer({ type: 'video', duration: invalid, start: invalid, trim_in: invalid, volume: invalid });
  assert.equal(layer.duration, 5);
  assert.equal(layer.start, 0);
  assert.equal(layer.trim_in, 0);
  assert.equal(layer.volume, 1);
}
const invalidAnimation = model.normalizeLayer({ type: 'video', enter: { type: 'bad', duration: 1 }, exit: { type: 'fade', duration: -1 } });
assert.deepEqual(invalidAnimation.enter, { type: 'none', duration: 0 });
assert.deepEqual(invalidAnimation.exit, { type: 'fade', duration: 0 });
assert.deepEqual(model.normalizeComposition('{', (s) => assert.match(s, /not JSON/)), { layers: [] });
const invalidList = [];
assert.deepEqual(model.normalizeComposition({ layers: {} }, invalidList), { layers: [] });
assert.equal(invalidList.length, 1);
assert.equal(model.normalizeComposition(Array.from({ length: 70 }, () => ({ type: 'shape' }))).layers.length, 60);
for (const [type, limit] of [['video', 16], ['image', 16], ['audio', 8]]) {
  const notices = [];
  assert.equal(model.normalizeComposition(Array.from({ length: 20 }, () => ({ type })), notices).layers.length, limit);
  assert.ok(notices.length);
}
for (const type of model.TYPES) {
  const layer = model.newLayer(type, normalized.layers);
  assert.ok(!normalized.layers.some((old) => old.id === layer.id));
  assert.equal(layer.duration, 5);
  assert.equal(layer.start, 0);
  assert.equal(layer.opacity, 1);
  assert.deepEqual(layer.enter, { type: 'none', duration: 0 });
  assert.deepEqual(layer.exit, { type: 'none', duration: 0 });
}
assert.equal(model.newLayer('video').muted, false);
assert.equal(model.newLayer('video').loop, false);
assert.equal(model.newLayer('audio').fade_out, 0);
assert.equal(model.layerSummary(model.newLayer('text', [], { text: 'First\nSecond' })), 'First');

for (const type of model.ANIMATIONS) {
  const doc = model.normalizeComposition([{ id: 'anim', type: 'shape', start: 1, duration: 4, opacity: 0.8, rotation: 45,
    enter: { type, duration: 1 }, exit: { type, duration: 1 } }]);
  const at = (t) => model.frameState(doc, t)[0];
  assert.deepEqual(model.frameState(doc, 0.99), []);
  assert.deepEqual(model.frameState(doc, 5), []);
  const start = at(1), midEnter = at(1.5), steady = at(3), midExit = at(4.5), end = at(5 - 1e-12);
  assert.deepEqual(steady, { x: 25, y: 25, w: 50, h: 50, id: 'anim', opacity: 0.8, dx: 0, dy: 0, scale: 1, rotation: 45, mediaTime: null });
  assert.deepEqual(at(2), steady);
  assert.deepEqual(at(4), steady);
  near(start.opacity, ['fade', 'blur'].includes(type) ? 0 : 0.8);
  near(midEnter.opacity, ['fade', 'blur'].includes(type) ? 0.7 : 0.8);
  near(midExit.opacity, ['fade', 'blur'].includes(type) ? 0.7 : 0.8);
  near(end.opacity, ['fade', 'blur'].includes(type) ? 0 : 0.8);
  for (const [axis, negative, positive] of [['dx', 'slide-left', 'slide-right'], ['dy', 'slide-up', 'slide-down']]) {
    const sign = type === negative ? -1 : type === positive ? 1 : 0;
    near(start[axis], sign * 100);
    near(midEnter[axis], sign * 12.5);
    near(midExit[axis], sign * 12.5);
    near(end[axis], sign * 100);
  }
  near(start.scale, type === 'pop' ? 0 : type === 'zoom' ? 0.8 : 1);
  near(midEnter.scale, type === 'pop' ? 1.0876975 : type === 'zoom' ? 0.975 : 1);
  near(midExit.scale, type === 'pop' ? 1.0876975 : type === 'zoom' ? 0.975 : 1);
  near(end.scale, type === 'pop' ? 0 : type === 'zoom' ? 0.8 : 1);
  const snapshot = JSON.stringify(doc);
  assert.deepEqual(at(1.5), midEnter, 'a backwards seek has no history');
  assert.equal(JSON.stringify(doc), snapshot);
}

const media = model.normalizeComposition([
  { id: 'v', type: 'video', start: 2, duration: 10, trim_in: 1, loop: true },
  { id: 'hidden', type: 'shape', hidden: true }, { id: 'sound', type: 'audio' }
]);
assert.equal(model.frameState(media, 2)[0].mediaTime, 1);
assert.equal(model.frameState(media, 6)[0].mediaTime, 5, 'unknown source length keeps absolute source time');
assert.equal(model.frameState(media, 6, { mediaDurations: { 'input:videos:0': 3 } })[0].mediaTime, 2);
assert.equal(model.frameState(media, 6, { mediaDurations: new Map([['v', 3]]) })[0].mediaTime, 2);
assert.equal(model.frameState(media, 6, { durationOf: (layer) => layer.id === 'v' ? 3 : null })[0].mediaTime, 2);
assert.equal(model.frameState(media, 4, { mediaDurations: { v: 3 } })[0].mediaTime, 0);
const unlooped = { layers: [{ ...media.layers[0], loop: false }] };
assert.equal(model.frameState(unlooped, 6, { mediaDurations: { v: 3 } })[0].mediaTime, 5);
assert.deepEqual(model.frameState(media, NaN), []);
assert.deepEqual(model.frameState(media, -1), []);
assert.equal(model.docDuration(media, 'auto'), 12);
assert.equal(model.docDuration({}, 'auto'), 1);
assert.equal(model.docDuration(media, 7.02), 211 / 30);
assert.equal(model.docDuration(media, '3'), 3);
assert.equal(model.docDuration(media, 999), 180);
assert.equal(model.docDuration(media, 0), 1);
assert.equal(model.docDuration(media, 'bad'), 12);
assert.equal(model.docDuration([{ type: 'audio', start: 10, duration: 2 }]), 12);
assert.equal(model.layerEnd(model.normalizeLayer({ type: 'shape', start: 0.1, duration: 0.2 })), 0.3);

// Sparse tracks are normalized once and independently interpolated; transitions compose on top of keyed values.
const keyed = model.normalizeLayer({ type: 'shape', duration: 4, x: 7, y: 9, opacity: .8, keys: [
  null, { at: 'bad', x: 20 }, { at: 3, x: 90, scale: 12, ease: 'hold' },
  { at: 1.01, x: 10, ease: 'linear' }, { at: 1, y: 20, ease: 'linear' },
  { at: 2, opacity: .4 }, { at: 4, y: 40, rotation: 450 }, { at: 0, x: 'bad' }
] });
assert.deepEqual(keyed.keys.map(key => key.at), [1, 2, 3, 4]);
assert.equal(keyed.keys[0].x, 10); assert.equal(keyed.keys[0].y, 20);
assert.equal(keyed.keys[2].scale, 10); assert.equal(keyed.keys[3].rotation, 90);
assert.equal(keyed.keys[1].ease, 'ease-in-out');
assert.deepEqual(model.normalizeLayer(keyed), keyed, 'normalization is idempotent');
assert.equal(model.keyValues(keyed, 0).x, 10); assert.equal(model.keyValues(keyed, 2).x, 50);
assert.equal(model.keyValues(keyed, 4).x, 90); assert.equal(model.keyValues(keyed, 2).opacity, .4);
assert.equal(model.keyValues(keyed, 2).w, keyed.w);
assert.equal(model.normalizeLayer({ type: 'audio', keys: [{ at: 0, x: 1 }] }).keys, undefined);
assert.equal(model.normalizeLayer({ type: 'shape', duration: 4, keys: Array.from({ length: 60 }, (_, i) => ({ at: i / 30, x: i })) }).keys.length, 32);
const bounded = model.normalizeLayer({ type: 'shape', keys: [{ at: -1, x: -1000, w: 0, opacity: 2, scale: 0 }, { at: 99, y: 999 }] });
assert.deepEqual(bounded.keys, [{ at: 0, ease: 'ease-in-out', x: -500, w: .1, opacity: 1, scale: .05 }, { at: 5, ease: 'ease-in-out', y: 600 }]);
for (const [ease, expected] of [['linear', .25], ['ease-in', .015625], ['ease-out', .578125], ['ease-in-out', .0625], ['hold', 0]]) {
  const layer = model.normalizeLayer({ type: 'shape', keys: [{ at: 0, x: 0, ease }, { at: 4, x: 100 }] });
  near(model.keyValues(layer, 1).x, expected * 100);
  near(model.keyValues(layer, 4).x, 100, 'hold jumps exactly on the next key');
}
const inserted = model.setKey(keyed, 2.02, { x: 42 });
assert.equal(inserted.keys.find(key => key.at === 61 / 30).x, 42);
assert.equal(keyed.keys.length, 4, 'key insertion never mutates the input');
const animatedKey = model.normalizeLayer({ type: 'shape', opacity: .8, keys: [{ at: 0, opacity: .4, scale: 2, x: 11 }], enter: { type: 'fade', duration: 1 } });
const animatedState = model.frameState({ layers: [animatedKey] }, .5)[0];
near(animatedState.opacity, .35); near(animatedState.scale, 2); near(animatedState.x, 11);

for (const type of ['wipe-left', 'wipe-right', 'wipe-up', 'wipe-down', 'iris', 'blur']) {
  const layer = model.normalizeLayer({ type: 'shape', enter: { type, duration: 1 }, exit: { type, duration: 1 } });
  const start = model.frameState({ layers: [layer] }, 0)[0];
  const middle = model.frameState({ layers: [layer] }, .5)[0];
  const css = model.frameCss(middle, { width: 1920, height: 1080 });
  if (type === 'blur') { near(start.blur, 24); near(middle.blur, 3); assert.equal(css.filter, 'blur(3px)'); }
  else { assert.equal(start.clip.progress, 0); near(middle.clip.progress, .875); assert.match(css.clipPath, type === 'iris' ? /^circle/ : /^inset/); }
  assert.equal(model.frameCss(model.frameState({ layers: [layer] }, 2)[0], { width: 1080, height: 1920 }).clipPath, '');
}

const srt = '\uFEFF1\r\n00:00:01,000 --> 00:00:02,500\r\n<i>Hello</i> &amp; welcome\r\nSecond line\r\n\r\n00:03.000 --> 00:04.000\r\nNo number';
const cues = model.parseSubtitles(srt);
assert.deepEqual(cues, [{ start: 1, end: 2.5, text: 'Hello & welcome\nSecond line' }, { start: 3, end: 4, text: 'No number' }]);
assert.deepEqual(model.parseSubtitles(model.formatSrt(cues)), cues);
assert.deepEqual(model.parseSubtitles('WEBVTT\n\nNOTE a comment\n00:00.000 --> 00:01.000\nignored\n\nSTYLE\n::cue { color: red; }\n\nintro\n00:00.020 --> 00:01.020 align:start\n<b>Hola</b>\n\n00:01.020 --> 00:02.020\nAdiós'),
  [{ start: 1 / 30, end: 31 / 30, text: 'Hola' }, { start: 31 / 30, end: 61 / 30, text: 'Adiós' }]);
assert.deepEqual(model.parseSubtitles('01:02:03,000 --> 01:02:04,000\nHour mark'), [{ start: 3723, end: 3724, text: 'Hour mark' }]);
assert.deepEqual(model.parseSubtitles('00:00.000 --> 00:01.000\nFirst\n00:01.000 --> 00:02.000\nSecond'), [{ start: 0, end: 1, text: 'First' }, { start: 1, end: 2, text: 'Second' }]);
const literalCue = model.normalizeCues([{ start: 0, end: 1, text: '&amp; literal' }]);
assert.deepEqual(model.normalizeCues(literalCue), literalCue);
assert.deepEqual(model.parseSubtitles(model.formatSrt(literalCue)), literalCue);
assert.deepEqual(model.parseSubtitles('nonsense\n99:99.000 --> 99:99.001\nx'), []);
const captions = model.normalizeLayer({ id: 'subs', type: 'subtitles', start: 2, duration: 4, cues, box_color: '#abcdef', box_opacity: 2 });
assert.equal(captions.box_opacity, 1); assert.equal(model.subtitleBackground(captions), '#abcdefff');
assert.deepEqual(model.frameState({ layers: [captions] }, 2.9), []);
assert.equal(model.frameState({ layers: [captions] }, 3)[0].text, 'Hello & welcome\nSecond line');
assert.deepEqual(model.frameState({ layers: [captions] }, 4.5), []);
const external = { ...captions, text_input: 0 };
assert.equal(model.frameState({ layers: [external] }, 5, { texts: [srt] })[0].text, 'No number');
assert.equal(model.normalizeLayer({ type: 'subtitles', cues: [{ start: 0, end: 1, text: '<i>' + 'a'.repeat(400) + '</i>' }, { start: 2, end: 1, text: 'bad' }] }).cues[0].text.length, 300);
assert.equal(model.normalizeCues(Array.from({ length: 2001 }, () => ({ start: 0, end: 1, text: 'a' }))).length, 2000);

const clips = model.normalizeComposition([{ type: 'video', id: 'first', duration: 2 }, { type: 'image', id: 'second', start: 2, duration: 4 },
  { type: 'image', id: 'hidden', start: 1, duration: 1, hidden: true }]).layers;
const faded = model.crossfadeWithPrevious(clips, 'second', .5);
assert.equal(faded[1].start, 1.5); assert.equal(model.layerEnd(faded[1]), 6);
assert.deepEqual(faded[1].enter, { type: 'fade', duration: .5 });
assert.equal(clips[1].start, 2); assert.equal(faded[0], clips[0]);
assert.equal(model.crossfadeWithPrevious(clips, 'first'), clips);
assert.equal(model.crossfadeWithPrevious(clips.map(layer => layer.id === 'second' ? { ...layer, locked: true } : layer), 'second')[1].start, 2);
assert.equal(model.crossfadeWithPrevious(clips.map(layer => ({ ...layer, duration: .2 })), 'second', .5)[1].enter.duration, .1);

const brand = { colors: [{ hex: '#123456' }], fonts: [{ family: 'Brand Face', asset: { branding: 'b', file: 'f.woff2' } }] };
for (const name of model.BLOCKS) {
  const before = JSON.stringify(clips);
  const block = model.blockLayers(name, { start: 1, duration: 3, layers: clips, canvas: model.canvasSize({ format: '9:16' }), brand,
    labels: { name: 'Ada', role: 'Engineer', title: 'Title', subtitle: 'Subtitle', cta: 'Go', button: 'Here' } });
  assert.ok(block.length > 0);
  assert.equal(new Set([...clips, ...block].map(layer => layer.id)).size, clips.length + block.length);
  assert.ok(block.every(layer => layer.start === 1 && layer.duration === 3));
  assert.equal(JSON.stringify(clips), before);
  assert.deepEqual(model.normalizeComposition(block).layers, block);
  if (name !== 'logo-bug') assert.ok(block.some(layer => layer.fill === '#123456'));
  for (const layer of block.filter(layer => layer.type === 'text')) assert.equal(layer.font, 'Brand Face');
  assert.throws(() => model.blockLayers(name, { layers: Array.from({ length: 60 }, (_, i) => ({ id: 'id' + i })) }), error => error.code === 'VIDEO_COMPOSER_LIMIT');
}
assert.notEqual(model.blockLayers('title-card', { canvas: { width: 1920, height: 1080 } })[1].y,
  model.blockLayers('title-card', { canvas: { width: 1080, height: 1920 } })[1].y);

// Load the UMD source as browser modules, not compiled HTML. Browser and server must normalize and animate the same document.
const context = vm.createContext({});
for (const file of ['composer-model.js', 'video-composer-model.js']) vm.runInContext(fs.readFileSync(require.resolve('../public/nodes/' + file), 'utf8'), context);
assert.equal(JSON.stringify(context.OCDNodes.videoComposerModel.normalizeComposition(media)), JSON.stringify(media));
assert.equal(JSON.stringify(context.OCDNodes.videoComposerModel.frameState(media, 6)), JSON.stringify(model.frameState(media, 6)));
console.log('test-video-composer-model.js: ok');
