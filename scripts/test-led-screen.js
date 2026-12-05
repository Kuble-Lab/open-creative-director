'use strict';

// The LED screen look (lib/led-screen.js): the settings, the filter graph, the parameter of the HUD post-pass and of the node video.led_screen, and
// (with ffmpeg) a real run: the size stays, the gaps between the dots are dark and the dots keep the picture.

const assert = require('assert/strict');
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const led = require('../lib/led-screen');
const postLib = require('../lib/music-video-hud/postpass');
const ops = require('../lib/nodes/ffmpeg-ops');
const registry = require('../lib/nodes/registry');

const FILE = path.basename(__filename);

// settings
assert.deepEqual(led.normalize({}), { size: 5, strength: 0.75 });
assert.deepEqual(led.normalize({ size: 1, strength: 3 }), { size: 3, strength: 1 });
assert.deepEqual(led.normalize({ size: 99.6, strength: -1 }), { size: 24, strength: 0 });
assert.deepEqual(led.normalize({ size: '8', strength: '0.5' }), { size: 8, strength: 0.5 });
assert.deepEqual(led.grid(1920, 1080, 5), { cols: 384, rows: 216 });
assert.deepEqual(led.grid(1080, 1920, 6), { cols: 180, rows: 320 });

// the graph goes from the input label to the output label and builds its mask once
const graph = led.ledGraph({ input: 'a', output: 'b', width: 1920, height: 1080 });
assert.ok(graph.startsWith('[a]'), graph);
assert.ok(graph.endsWith('[b]'), graph);
assert.ok(graph.includes('scale=384:216:flags=area'), graph);
assert.ok(graph.includes('color=c=black:s=1920x1080:r=1:d=1'), graph);
assert.ok(graph.includes('eof_action=repeat'), graph);
assert.throws(() => led.ledGraph({ input: 'a', output: 'b', width: 0, height: 0 }), /size of the picture/);

// the HUD post-pass: off is the command of before, on puts the wall in front of the glitch and the grain
const graphics = { start: 0, endFrame: 48, theme: 'hud', cuts: [] };
const base = { listFile: 'list.txt', songFile: 'song.mp3', outFile: 'out.mp4', graphics, endcardSeconds: 0 };
const off = postLib.buildPostArgs({ ...base, params: { grain: 0.35, glitch: 0.6, effects: 'strong' } });
const offExplicit = postLib.buildPostArgs({ ...base, params: { grain: 0.35, glitch: 0.6, effects: 'strong', led_screen: 'off', led_size: 9 } });
assert.equal(offExplicit.filter, off.filter);
assert.equal(off.led, undefined, 'the result of before, without a new field');
assert.ok(!off.filter.includes('led'), off.filter);
const on = postLib.buildPostArgs({ ...base, params: { grain: 0.35, glitch: 0.6, effects: 'strong', led_screen: 'on', led_size: 6, led_strength: 0.5 } });
assert.equal(on.led, true);
assert.equal(on.filter.split('[0:v]').length, 2, 'the chunks are read once');
assert.ok(on.filter.indexOf('[ledout]') < on.filter.indexOf('noise='), on.filter);
assert.ok(on.filter.includes('scale=320:180:flags=area'), on.filter);
for (const theme of ['kuble', 'camcorder', 'zine', 'news']) {
  const filter = postLib.buildPostArgs({ ...base, graphics: { ...graphics, theme }, params: { effects: 'strong', led_screen: 'on' } }).filter;
  assert.equal(filter.split('[0:v]').length, 2, `${theme}: the chunks are read once`);
  assert.ok(filter.includes('[ledout]'), `${theme}: the wall is in the graph`);
}
assert.equal(postLib.ledOn({ led_screen: true }), true);
assert.equal(postLib.ledOn({ led_screen: 'auto' }), false);

// the parameters of the render node: off by default and left out of the cache key at their defaults
const hud = registry.get('music_video.hud_render');
const ledParam = hud.params.find((param) => param.id === 'led_screen');
assert.equal(ledParam.default, 'off');
assert.equal(ledParam.cacheOmitDefault, true);
for (const id of ['led_size', 'led_strength']) assert.equal(hud.params.find((param) => param.id === id).cacheOmitDefault, true, id);

// every HUD template offers the switch in its app form, off
for (const name of ['music-video-hud', 'music-video-hud-elevenlabs', 'music-video-hud-guest', 'music-video-hud-suno', 'music-video-hud-suno-direct']) {
  const template = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'lib', 'nodes', 'templates', `${name}.json`), 'utf8'));
  const render = template.graph.nodes.find((node) => node.type === 'music_video.hud_render');
  assert.ok(template.app.inputs.some((input) => input.node === render.id && input.param === 'led_screen'), `${name}: led_screen in the app form`);
  assert.notEqual(render.params.led_screen, 'on', `${name}: off by default`);
  assert.ok(template.i18n.de[`app.input.${render.id}.led_screen`], `${name}: German label`);
}

// the node
const node = registry.get('video.led_screen');
assert.ok(node, 'video.led_screen is registered');
const spec = ops.buildLedScreen({ size: 5, strength: 0.75 }, [{ video: { width: 1281, height: 721 } }]);
assert.ok(spec.graph.startsWith('[0:v]crop=1280:720:0:0,'), spec.graph);
assert.deepEqual(spec.outputs[0].maps, ['[out]', '0:a?']);

// a real run with ffmpeg: a flat grey picture becomes bright dots on dark gaps
const probe = spawnSync('ffmpeg', ['-version']);
if (probe.status !== 0) {
  console.log(`${FILE}: ffmpeg missing, the real run is skipped`);
  console.log(`${FILE}: ok`);
  process.exit(0);
}
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'led-screen-'));
try {
  const out = path.join(dir, 'frame.gray');
  const ledPart = led.ledGraph({ input: 'src', output: 'out', width: 320, height: 180, size: 10, strength: 1 });
  const run = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=0x808080:s=320x180:r=24:d=1', '-filter_complex', `[0:v]format=yuv420p[src];${ledPart}`, '-map', '[out]', '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'gray', out]);
  assert.equal(run.status, 0, String(run.stderr));
  const pixels = fs.readFileSync(out);
  assert.equal(pixels.length, 320 * 180);
  // the centre of a dot (cell 10: centre at 5,5 from the corner of the cell) and the corner of a cell (the gap)
  const at = (x, y) => pixels[y * 320 + x];
  const dot = at(105, 95);
  const gap = at(100, 90);
  assert.ok(dot > 120, `the dot is bright (${dot})`);
  assert.ok(gap < 60, `the gap is dark (${gap})`);
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}

console.log(`${FILE}: ok`);
