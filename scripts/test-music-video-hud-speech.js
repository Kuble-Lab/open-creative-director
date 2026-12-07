'use strict';

const assert = require('node:assert/strict');
const lib = require('../lib/music-video-hud/graphics');
const composition = require('../lib/music-video-hud/composition');
const registry = require('../lib/nodes/registry');
const engine = require('../lib/nodes/engine');
const templates = require('../lib/nodes/templates');
const { textValue } = require('../lib/nodes/types');
const pageSandbox = require('./support/hud-page-sandbox');

const raw = lib.demoGraphics({ duration: 64 });
// the plan of a song carries a face tag (brackets and a line to the face) and a high energy: speech must drop both effects
assert.ok(raw.graphics.some((device) => device.type === 'tag'), 'the demo plan has a face tag');
raw.music = { ...raw.music, energy: (raw.music.energy || []).map(() => 0.9) };
const before = JSON.stringify(raw);
const filtered = lib.speechGraphics(raw);
assert.equal(JSON.stringify(raw), before, 'filter does not mutate saved plan');
assert.deepEqual(filtered.graphics, []);
assert.deepEqual(filtered.hud.drops, []);
assert.equal(filtered.hud.counter, null);
for (const id of ['beats', 'downbeats', 'hits', 'energy']) assert.deepEqual(filtered.music[id], []);
assert.equal(filtered.lines, raw.lines, 'word timing is retained');
assert.ok(filtered.cuts.every((cut) => cut.transition === 'cut'));
assert.equal(lib.graphicsForMode(raw, 'music'), raw, 'music passes the exact same object');
assert.equal(lib.graphicsForMode(raw), raw);
assert.deepEqual(lib.speechGraphics({}).graphics, []);
const definition = registry.get('music_video.hud_render');
const mode = definition.params.find((param) => param.id === 'mode');
assert.deepEqual(mode.options, ['music', 'speech']);
assert.equal(mode.default, 'music');
assert.equal(mode.cacheOmitDefault, true);
const legacy = { ...definition, params: definition.params.filter((param) => param.id !== 'mode') };
const inputs = { graphics: textValue(before) };
const params = registry.normalizeParams(definition, { theme: 'news' });
const oldParams = registry.normalizeParams(legacy, { theme: 'news' });
assert.equal(engine.computeCacheKey(definition, params, inputs), engine.computeCacheKey(legacy, oldParams, inputs), 'default music cache key stays byte-identical');
assert.notEqual(engine.computeCacheKey(definition, { ...params, mode: 'speech' }, inputs), engine.computeCacheKey(definition, params, inputs));
assert.deepEqual(definition.cacheStamp(params, { inputs }), definition.cacheStamp(oldParams, { inputs }), 'music cache stamp unchanged');

for (const theme of ['hud', 'kuble', 'camcorder', 'zine', 'news']) {
  const normal = lib.prepareGraphics(raw, { theme }).graphics;
  const music = lib.prepareGraphics(lib.graphicsForMode(raw, 'music'), { theme }).graphics;
  const chunk = { start: 24, duration: 12, clipSeconds: 12 };
  const base = composition.buildChunkHtml({ graphics: normal, chunk, options: { effects: 'strong', karaoke: true } });
  const selected = composition.buildChunkHtml({ graphics: music, chunk, options: { mode: 'music', effects: 'strong', karaoke: true } });
  assert.equal(selected, base, `${theme}: music page bytes unchanged`);
  assert.doesNotMatch(base, /Empty beat arrays otherwise/);
}
const speech = lib.prepareGraphics(filtered, { theme: 'news', slots: { show: 'Breaking Slop', channel: 'BS News', lead: 'Anchor', guest: 'Claudia', headlines: 'First fact\nSecond fact' } }).graphics;
assert.deepEqual(speech.devices, []);
assert.deepEqual(speech.music.energy, []);
const page = (start, karaoke = false) => composition.buildChunkHtml({ graphics: speech, chunk: { start, duration: 12, clipSeconds: 12 }, options: { mode: 'speech', effects: 'wild', glitch: 1, chorus_words: 'on', karaoke } });
assert.doesNotMatch(page(0), /window.__HUD_FX=|id="l-words"|HudTargets/);
assert.match(page(0), /#l-news \.breaking-banner-wrap/);
const runtime = pageSandbox(page(0));
for (const at of [0, 0.5, 1, 3.2, 8, 11, 2, 0]) {
  runtime.draw(at);
  const { sandbox, elements } = runtime;
  const state = sandbox.HudState.frameState(sandbox.__HUD_DATA.graphics, at, sandbox.__HUD_DATA.options);
  assert.equal(state.kick, 0, `no fallback kick at ${at}`);
  assert.equal(state.camera.kick, 0);
  assert.equal(state.hud.title.pulse, 0);
  assert.equal(state.transition, null);
  assert.equal(state.karaoke, null);
  assert.equal(state.devices.length, 0);
  assert.match(elements.stage.attributes.style, /^transform:scale\(1\)/);
  assert.equal(elements['news-live-dot'].style.opacity, '1');
  assert.equal(elements['news-alert'].style.opacity, '1');
  assert.equal(elements['l-dev'].innerHTML, '');
  assert.doesNotMatch(elements['l-dev'].innerHTML, /class="subj"/);
}
const later = pageSandbox(page(24));
later.draw(3);
assert.equal(later.elements['news-live-dot'].style.opacity, '1');
const karaoke = pageSandbox(page(0, true));
const karData = karaoke.sandbox.__HUD_DATA;
const line = karData.graphics.lines[0];
assert.ok(karaoke.sandbox.HudState.frameState(karData.graphics, line.start + 0.2, karData.options).karaoke, 'karaoke remains selectable');

// Template contract, including the actual registry-driven MCP catalogue and localized application fields.
assert.ok(registry.publicRegistry().nodeTypes.find((node) => node.type === 'audio.dialogue').params.some((param) => param.id === 'voice_b'));
assert.ok(registry.publicRegistry().nodeTypes.find((node) => node.type === 'audio.mix_bed').params.some((param) => param.id === 'ducking'));
const template = templates.loadTemplates().find((item) => item.id === 'news-show-spoken');
assert.ok(template);
const nodes = Object.fromEntries(template.graph.nodes.map((node) => [node.id, node]));
assert.equal(nodes.n41.type, 'audio.dialogue');
assert.equal(nodes.n34.params.influencer, 'claudia');
assert.equal(nodes.n4.params.duet_scenes, 'off');
assert.equal(nodes.n4.params.official_images, false);
assert.match(nodes.n4.params.figure, /fictional adult/);
assert.equal(nodes.n17.params.mode, 'speech');
assert.equal(nodes.n17.params.slot_lead, 'Anchor');
assert.equal(nodes.n17.params.slot_guest, 'Claudia');
assert.ok(!template.graph.nodes.some((node) => node.type === 'fal.h3_reference'));
const wired = (from, port, to, input) => template.graph.edges.some((edge) => edge.from.node === from && edge.from.port === port && edge.to.node === to && edge.to.port === input);
for (const [node, port] of [['n2', 'audio'], ['n3', 'audio'], ['n4', 'song'], ['n16', 'song'], ['n44', 'voice'], ['n45', 'inputs']]) assert.ok(wired('n41', 'audio', node, port));
assert.ok(wired('n41', 'lyrics', 'n3', 'lyrics'));
assert.ok(wired('n41', 'duration', 'n43', 'length'));
assert.ok(wired('n43', 'audio', 'n44', 'bed'));
assert.ok(wired('n44', 'audio', 'n17', 'audio'));
assert.ok(wired('n40', 'text', 'n42', 'a'));
assert.ok(wired('n42', 'text', 'n4', 'brief'));
assert.ok(wired('n33', 'voice', 'n41', 'voice_a'));
assert.ok(wired('n34', 'voice', 'n41', 'voice_b'));
assert.ok(wired('n4', 'performance_audio', 'n12', 'audio'));
assert.match(nodes.n6.params.template, /calm, attentive news-presenter expression, mouth slightly open/);
assert.deepEqual(template.app.outputs.filter((output) => output.approve).map((output) => output.node), ['n30', 'n20', 'n21', 'n36', 'n22', 'n23', 'n24']);
for (const lang of ['en', 'de', 'es']) {
  const doc = templates.resolveTemplate('news-show-spoken', { lang });
  const planned = doc.graph.nodes.find((node) => node.id === 'n4');
  assert.equal(planned.params.hud_language, lang);
  assert.equal(planned.params.brief_language, lang);
  assert.ok(doc.app.inputs.some((input) => input.node === 'n41' && input.param === 'text'));
  if (lang !== 'en') {
    for (const node of template.graph.nodes) if (node.title) assert.ok(template.i18n[lang][`node.${node.id}`]);
    for (const input of template.app.inputs) assert.ok(template.i18n[lang][`app.input.${input.node}.${input.param}`]);
    for (const output of template.app.outputs) assert.ok(template.i18n[lang][`app.output.${output.node}`]);
  }
}
async function main() {
  const binaries = require('../lib/ffmpeg').binaries();
  if (binaries.available) await require('./test-music-video-hud').testNode(binaries, 'speech');
  console.log('test-music-video-hud-speech.js: ok');
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
