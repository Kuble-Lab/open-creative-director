'use strict';

// The starter is a ready timeline, not a paid generation flow. Pin the source order,
// overlaps and localized text bindings against the model used by the renderer.
const assert = require('node:assert/strict');
const templates = require('../lib/nodes/templates');
const model = require('../public/nodes/video-composer-model');
const { validateDocument } = require('../lib/nodes/workflows-store');
const source = templates.loadTemplates().find((template) => template.id === 'social-video-composer');
templates.validateTemplate(source);

for (const [lang, cta] of [['en', 'Watch now'], ['de', 'Jetzt ansehen'], ['es', 'Ver ahora']]) {
  const doc = templates.resolveTemplate('social-video-composer', { lang });
  validateDocument(doc);
  const composer = doc.graph.nodes.find((node) => node.type === 'video.composer');
  const params = composer.params;
  const problems = [];
  const layers = model.normalizeComposition(params.layers, problems).layers;
  assert.deepEqual(problems, [], `${lang}: every field is understood by the current model`);
  // No silent normalization may discard a field that defines the template's behaviour.
  for (const raw of params.layers.layers) for (const [key, value] of Object.entries(raw)) {
    assert.deepEqual(layers.find((layer) => layer.id === raw.id)[key], value, `${lang}: ${raw.id}.${key} survives normalization`);
  }
  assert.equal(params.format, '9:16');
  assert.equal(model.docDuration({ layers }, params.duration), 13.5);
  const clips = layers.filter((layer) => layer.type === 'video');
  assert.deepEqual(clips.map((layer) => [layer.input, layer.start, layer.duration, layer.volume]), [[0, 0, 4, 0.3], [1, 3.5, 4, 0.3], [2, 7, 4, 0.3]]);
  for (const clip of clips.slice(1)) assert.deepEqual(clip.enter, { type: 'fade', duration: 0.5 });
  const videoEdges = doc.graph.edges.filter((edge) => edge.to.node === composer.id && edge.to.port === 'videos');
  assert.equal(videoEdges.length, 3);
  assert.ok(videoEdges.every((edge) => doc.graph.nodes.find((node) => node.id === edge.from.node).type === 'input.video'));
  const texts = doc.graph.edges.filter((edge) => edge.to.node === composer.id && edge.to.port === 'texts')
    .map((edge) => doc.graph.nodes.find((node) => node.id === edge.from.node).params.text);
  assert.equal(texts[layers.find((layer) => layer.id === 'endtext').text_input], cta);
  const title = layers.find((layer) => layer.id === 'title');
  assert.ok(texts[title.text_input].length > 0);
  assert.equal(title.duration, 3);
  assert.deepEqual(title.enter, { type: 'slide-up', duration: 0.5 });
  for (const id of ['endtext', 'endbg']) {
    const layer = layers.find((entry) => entry.id === id);
    assert.equal(layer.start, 11);
    assert.equal(layer.duration, 2.5);
  }
  const background = layers.find((layer) => layer.id === 'endbg');
  assert.deepEqual([background.x, background.y, background.w, background.h], [0, 0, 100, 100]);
  const music = layers.find((layer) => layer.type === 'audio');
  assert.deepEqual([music.start, music.duration, music.fade_out], [0, 13.5, 1.5]);
  assert.equal(templates.costSummary(source).kind, 'free');
  assert.deepEqual(source.requires, ['ffmpeg', 'rendernode']);
  assert.deepEqual(doc.graph.edges.at(-1), { id: 'e9', from: { node: composer.id, port: 'video' }, to: { node: 'n10', port: 'inputs' } });
}
console.log('test-social-video-composer-template.js: ok');
