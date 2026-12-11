'use strict';

// The gesture contract is independent of pointer events and the DOM. Check frame rounding, both snap edges, source trims,
// boundaries and fixed-point stage geometry; these are the places where accumulated drag errors otherwise alter a render.
const assert = require('node:assert/strict');
const model = require('../public/nodes/video-composer-model');
const tl = require('../public/nodes/vc-timeline');
const stage = require('../public/nodes/stage-kit');
const frame = 1 / 30;
const layer = model.newLayer('video', [], { start: 2, duration: 5, trim_in: 1 });
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-8, `${a} != ${b}`);
assert.deepEqual(tl.edit(layer, 1.016), { start: 3 });
assert.deepEqual(tl.edit(layer, -10), { start: 0 });
assert.deepEqual(tl.edit(layer, 200), { start: 175 });
assert.deepEqual(tl.edit(layer, 1, 'left'), { start: 3, duration: 4, trim_in: 2 });
assert.deepEqual(tl.edit(layer, -10, 'left'), { start: 1, duration: 6, trim_in: 0 });
assert.deepEqual(tl.edit({ ...layer, type: 'image' }, -10, 'left'), { start: 0, duration: 7 });
const minimum = tl.edit(layer, 100, 'left');
near(minimum.duration, frame); near(minimum.start + minimum.duration, 7);
near(tl.edit(layer, -100, 'right').duration, frame);
assert.equal(tl.edit(layer, 200, 'right').duration, 178);
assert.deepEqual(tl.edit(layer, .92, 'move', { points: [3], threshold: .1 }), { start: 3 });
assert.deepEqual(tl.edit(layer, .92, 'move', { points: [8], threshold: .1 }), { start: 3 }, 'right edge snaps too');
near(tl.edit(layer, .92, 'move', { points: [3], threshold: .1, snapping: false }).start, model.frame(2.92));
assert.deepEqual(tl.edit(layer, .92, 'left', { points: [3], threshold: .1 }), { start: 3, duration: 4, trim_in: 2 });
assert.equal(tl.edit(layer, .92, 'right', { points: [8], threshold: .1 }).duration, 6);
const targets = tl.targets([layer, { id: 'other', start: 1.5, duration: 1.2 }], layer.id, 4.2);
for (const value of [0, 180, 1.5, 2.7, 4.2]) assert.ok(targets.includes(value));
assert.equal(targets.includes(2), true, 'whole seconds remain even for the selected layer');
assert.equal(tl.timecode(0), '00:00:00');
assert.equal(tl.timecode(61 + 29 / 30), '01:01:29');
assert.equal(tl.timecode(59 + 29.6 / 30), '01:00:00');
assert.equal(tl.timecode(180), '03:00:00');
// Repeated gesture samples always derive from the origin, and the normalized result stays on the frame grid.
for (const type of ['video', 'audio', 'image', 'text', 'shape']) {
  for (const edge of ['move', 'left', 'right']) {
    for (const delta of [-100, -2.02, -.02, 0, .02, 2.02, 200]) {
      const original = { ...layer, type }, before = JSON.stringify(original);
      const patch = tl.edit(original, delta, edge, { points: [3, 7.5], threshold: .1 });
      assert.equal(JSON.stringify(original), before);
      const result = model.normalizeLayer({ ...original, ...patch });
      assert.ok(result.duration >= frame && result.start >= 0 && model.layerEnd(result) <= 180);
      for (const key of ['start', 'duration', ...(type === 'video' || type === 'audio' ? ['trim_in'] : [])]) near(result[key] * 30, Math.round(result[key] * 30));
    }
  }
}
const origin = { x: 10, y: 20, w: 100, h: 60 };
assert.deepEqual(stage.placeResized(origin, 200, 120, 1, 1, false, true, 1, 0), { x: 10, y: 20, w: 200, h: 120 });
assert.deepEqual(stage.placeResized(origin, 200, 120, 1, 1, true, true, 1, 0), { x: -40, y: -10, w: 200, h: 120 });
const rotated = stage.placeResized(origin, 200, 120, 1, 1, false, true, 0, 1);
near(rotated.x + rotated.w / 2 + rotated.h / 2, origin.x + origin.w / 2 + origin.h / 2);
near(rotated.y + rotated.h / 2 - rotated.w / 2, origin.y + origin.h / 2 - origin.w / 2);
assert.equal(stage.stepZoom(1, 1), 1.25); assert.equal(stage.stepZoom(1, -1), .75);
assert.equal(stage.fitZoom({ width: 1920, height: 1080 }, 1104, 684), .5);
// Aspect and axis constraints stay identical between both stage editors.
const noSnap = { ctrlKey: true, shiftKey: false, altKey: false };
const resize = type => stage.resizeBox({ origin, layer: { type, rotation: 0, size: 5 }, start: { x: 0, y: 0 },
  point: { x: 50, y: 0 }, event: noSnap, hx: 1, hy: 1, targets: { x: [], y: [] }, threshold: 6 });
assert.deepEqual(resize('video').box, resize('image').box);
near(resize('image').box.w / resize('image').box.h, origin.w / origin.h);
assert.equal(resize('shape').box.h, origin.h);
assert.equal(resize('text').size, 7.5);
const shifted = stage.moveBox(origin, 0, 10, 30, { x: [], y: [] }, 6, { ...noSnap, shiftKey: true });
assert.equal(shifted.box.x, origin.x); assert.equal(shifted.box.y, origin.y + 30);
assert.equal(stage.rotateValue(0, Math.PI / 2 - .01, false), 90);
assert.equal(stage.rotateValue(0, Math.PI / 6 + .01, true), 30);
// Connected media use the same ordered inputs as the run path, including lists and not-yet-run input nodes.
const run = require('../public/nodes/run');
const state = { graph: { nodes: [
  { id: 'v', type: 'input.video', params: { asset: { url: '/v.mp4' } } },
  { id: 'a', type: 'input.audio', params: { asset: { url: '/a.wav' } } },
  { id: 'list', type: 'input.media_list', params: { assets: [{ type: 'video', url: '/v2.mp4' }, { type: 'audio', url: '/a2.wav' }] } },
  { id: 'pending', type: 'test.video', params: {} }
], edges: [
  { from: { node: 'v', port: 'video' }, to: { node: 'vc', port: 'videos' } },
  { from: { node: 'list', port: 'items' }, to: { node: 'vc', port: 'videos' } },
  { from: { node: 'pending', port: 'video' }, to: { node: 'vc', port: 'videos' } },
  { from: { node: 'a', port: 'audio' }, to: { node: 'vc', port: 'audios' } }
] }, results: {} };
const controller = run.createController({ OCD: { ui: { T: key => key }, editor: { getState: () => state } } });
const inputs = controller.inspectorApi.composerSources('vc');
assert.deepEqual(inputs.videos.map(entry => entry.value?.url || null), ['/v.mp4', '/v2.mp4', null]);
assert.equal(inputs.audios[0].value.type, 'audio'); assert.equal(inputs.audios[0].value.url, '/a.wav');
// Key retiming is frame-exact, bounded and collision-safe; delete never alters the layer geometry.
const keyed = model.newLayer('shape', [], { start: 2, duration: 3, x: 12, keys: [{ at: 0, x: 10 }, { at: 1, x: 20 }, { at: 3, x: 40 }] });
const beforeKeys = JSON.stringify(keyed);
assert.deepEqual(tl.moveKey(keyed, 1, .02).keys.map(key => key.at), [0, 31 / 30, 3]);
assert.deepEqual(tl.moveKey(keyed, 1, -100).keys.map(key => [key.at, key.x]), [[0, 20], [3, 40]]);
assert.deepEqual(tl.moveKey(keyed, 1, 100).keys.map(key => [key.at, key.x]), [[0, 10], [3, 20]]);
assert.deepEqual(tl.deleteKey(keyed, 1).keys.map(key => key.at), [0, 3]);
assert.equal(JSON.stringify(keyed), beforeKeys);
assert.equal(keyed.x, 12);
assert.deepEqual(tl.moveKey(keyed, 99, 1).keys, keyed.keys);
console.log('test-video-composer-ui.js: ok');
