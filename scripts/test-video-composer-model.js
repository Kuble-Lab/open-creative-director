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
  assert.deepEqual(steady, { id: 'anim', opacity: 0.8, dx: 0, dy: 0, scale: 1, rotation: 45, mediaTime: null });
  assert.deepEqual(at(2), steady);
  assert.deepEqual(at(4), steady);
  near(start.opacity, type === 'fade' ? 0 : 0.8);
  near(midEnter.opacity, type === 'fade' ? 0.7 : 0.8);
  near(midExit.opacity, type === 'fade' ? 0.7 : 0.8);
  near(end.opacity, type === 'fade' ? 0 : 0.8);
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

// Load the UMD source as browser modules, not compiled HTML. Browser and server must normalize and animate the same document.
const context = vm.createContext({});
for (const file of ['composer-model.js', 'video-composer-model.js']) vm.runInContext(fs.readFileSync(require.resolve('../public/nodes/' + file), 'utf8'), context);
assert.equal(JSON.stringify(context.OCDNodes.videoComposerModel.normalizeComposition(media)), JSON.stringify(media));
assert.equal(JSON.stringify(context.OCDNodes.videoComposerModel.frameState(media, 6)), JSON.stringify(model.frameState(media, 6)));
console.log('test-video-composer-model.js: ok');
