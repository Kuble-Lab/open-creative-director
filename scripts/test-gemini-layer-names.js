'use strict';

// Layer-name parsing and request translation, entirely offline and without a key.
const assert = require('node:assert/strict');
const loadTestModule = require('./support/load-test-module');
const gemini = loadTestModule(require.resolve('../lib/gemini-images'), ['translate', 'buildInteractionsBody']);
const { translate, buildInteractionsBody } = gemini.__test;

function testReadLayerNames() {
  assert.deepEqual(gemini.readLayerNames(['Before {"names":["Background","Subject"]} after']), ['Background', 'Subject']);
  assert.deepEqual(gemini.readLayerNames(['Here are the layers:', '```json\n{"names":["Sky","Title"]}\n```']), ['Sky', 'Title']);
  assert.deepEqual(gemini.readLayerNames(['{"names":["  Sky\\nblue\\t ",null,7,"",' + JSON.stringify('x'.repeat(55)) + ']}']),
    ['Sky blue', '', '', '', 'x'.repeat(40)]);
  assert.deepEqual(gemini.readLayerNames(['{"names":[bad]} and {"names":["Valid"]}']), ['Valid'], 'a broken candidate does not hide a later valid object');
  for (const texts of [undefined, null, 'not an array', [], [''], ['Sky\nTitle'], ['["Sky"]'],
    ['{"names":"Sky"}'], ['{"names":["Sky",]}'], ['{"names":["Sky"]'], ['{"names":[]}']]) {
    assert.deepEqual(gemini.readLayerNames(texts), [], `untrusted names: ${JSON.stringify(texts)}`);
  }
}

function testNamesForLayers() {
  const images = [{}, {}, {}, {}];
  const kept = [0, 2, 3];
  assert.deepEqual(gemini.namesForLayers(['Sky', 'Text', 'Person'], images, kept), ['Sky', 'Text', 'Person']);
  assert.deepEqual(gemini.namesForLayers(['Sky', 'Composite', 'Text', 'Person'], images, kept), ['Sky', 'Text', 'Person']);
  assert.deepEqual(gemini.namesForLayers(['Sky', '', null], images, kept), ['Sky', null, null]);
  for (const names of [[], ['Sky'], ['a', 'b', 'c', 'd', 'e']]) {
    assert.deepEqual(gemini.namesForLayers(names, images, kept), [null, null, null], 'ambiguous counts must never shift names onto the wrong layer');
  }
  assert.deepEqual(gemini.namesForLayers([], [], []), []);
}

function testTranslateAndBody() {
  const base = { model: gemini.NB3_MODEL, prompt: 'Keep the lettering.', layers: 3 };
  const before = JSON.stringify(base);
  for (const [lang, language] of Object.entries(gemini.NAME_LANGUAGES)) {
    for (const layers of [true, 3, 4, 5, 6]) {
      const plan = translate({ ...base, layers, layer_names: lang });
      assert.ok(plan, `${lang} is accepted with layers=${layers}`);
      assert.equal(plan.names, lang);
      const body = buildInteractionsBody(plan);
      const text = body.input[0].text;
      assert.ok(text.startsWith('Decompose this image into '));
      assert.ok(text.includes(base.prompt), 'the user instruction survives');
      assert.ok(text.includes('{"names":[...]}'));
      assert.ok(text.includes(`in ${language}`));
      assert.match(text, /same order as the layer images/);
      assert.match(text, /name layer 0 after the background/);
      assert.equal(body.response_format.mime_type, 'image/png');
    }
  }
  assert.equal(JSON.stringify(base), before, 'translation leaves the payload alone');
  for (const lang of ['DE', 'xx', '', null, {}, 'toString', '__proto__']) {
    assert.equal(translate({ ...base, layer_names: lang }), null, `reject unknown language ${JSON.stringify(lang)}`);
  }
  const { layers, ...withoutLayers } = base;
  assert.equal(translate({ ...withoutLayers, layer_names: 'de' }), null, 'names require layers');
  assert.equal(translate({ ...base, layers: false, layer_names: 'de' }), null);
  assert.equal(translate({ ...base, model: 'google/gemini-nano-banana-2.1', layer_names: 'de' }), null, 'advanced options require NB3');
  assert.equal(translate({ ...base, layer_names: undefined }).names, undefined);
  const unnamed = translate(base);
  assert.ok(!buildInteractionsBody(unnamed).input[0].text.includes('{"names"'));
  const plain = translate(withoutLayers);
  assert.equal(buildInteractionsBody({ ...plain, names: 'de' }).input[0].text, base.prompt, 'both layers and names are required to append naming instructions');
  assert.equal(buildInteractionsBody(plain).input[0].text, base.prompt);
}

testReadLayerNames();
testNamesForLayers();
testTranslateAndBody();
console.log('test-gemini-layer-names.js: ok');
