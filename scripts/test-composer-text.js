'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const loadTestModule = require('./support/load-test-module');
const model = require('../public/nodes/composer-model');

async function main() {
  let response;
  const calls = [];
  const { detectTexts, pickFont, TEXT_DETECT_ESTIMATE_USD } = loadTestModule(require.resolve('../lib/composer-text'), [], {
    './nodes/llm': { completeText: async (options) => { calls.push(options); return response; } }
  });
  const ctx = { sessionId: 'session', user: 'test@example.invalid', budgetKey: 'budget', config: { restrictedBrainModels: ['google/gemini-3.1-pro-preview'] } };
  const options = { dataUrl: 'data:image/png;base64,test', imageSize: { width: 1000, height: 500 }, ctx };
  const text = { text: 'Hello\nWorld', box: { x: 0.1, y: 0.2, w: 0.5, h: 0.2 }, line_height: 0.1, lines: 2,
    color: '#FF00AA', align: 'center', weight: 750, style: 'display', italic: true, uppercase: true, font_guess: 'Anton' };
  response = { text: '```json\n' + JSON.stringify({ texts: [text] }) + '\n```', usd: 0.012 };
  let detected = await detectTexts(options);
  assert.deepEqual(detected, { texts: [{ ...text, color: '#ff00aa' }], costUsd: 0.012 });
  assert.deepEqual(calls[0].images, [options.dataUrl]);
  assert.equal(calls[0].model, 'google/gemini-3.1-pro-preview');
  assert.equal(calls[0].json, true);
  assert.equal(calls[0].estimateUsd, TEXT_DETECT_ESTIMATE_USD);
  assert.deepEqual([calls[0].sessionId, calls[0].user, calls[0].budgetKey], [ctx.sessionId, ctx.user, ctx.budgetKey]);
  assert.deepEqual(calls[0].restrictedModels, ctx.config.restrictedBrainModels);
  for (const garbage of ['garbage', '```json\n{nope}\n```', '{}', '{"texts":{}}', 'null']) {
    response = { text: garbage, usd: 0.01 };
    assert.deepEqual((await detectTexts(options)).texts, []);
  }
  response = { text: 'Here is the result: ' + JSON.stringify({ texts: [null, {}, { text: 'no box' }, { ...text, box: { x: 'bad' } },
    { ...text, box: { x: 1, y: 1, w: 0.1, h: 0.1 } },
    { ...text, box: { x: -1, y: 0.9, w: 3, h: 5 }, weight: 950, lines: 0, line_height: 7, color: 'red', style: 'unknown', align: 'justify' }] }), bookedUsd: 0.02 };
  detected = await detectTexts({ ...options, model: 'custom-vision' });
  assert.equal(calls.at(-1).model, 'custom-vision');
  assert.equal(detected.texts.length, 1);
  assert.deepEqual(detected.texts[0].box, { x: 0, y: 0.9, w: 1, h: 1 - 0.9 });
  assert.deepEqual([detected.texts[0].weight, detected.texts[0].style, detected.texts[0].align, detected.texts[0].color], [900, 'sans', 'left', '#111111']);
  assert.equal(detected.texts[0].line_height, 1 - 0.9);
  assert.equal(detected.costUsd, 0.02);
  response = { text: JSON.stringify({ texts: Array.from({ length: 30 }, () => text) }), usd: 0 };
  assert.equal((await detectTexts(options)).texts.length, 20);
  assert.equal((await detectTexts(options)).costUsd, 0);

  const brands = [{ family: 'Brand Body', weight: 400, role: 'body' }, { family: 'Brand Display', weight: 700, role: 'heading' }];
  assert.deepEqual(pickFont({ guess: 'brand display bold', style: 'sans', weight: 400 }, brands), { family: 'Brand Display', weight: 700 });
  assert.deepEqual(pickFont({ guess: 'INTER TIGHT Regular', weight: 600 }, brands), { family: 'Inter Tight', weight: 600 });
  assert.deepEqual(pickFont({ style: 'condensed', weight: 900 }, brands), { family: 'Brand Display', weight: 700 });
  assert.equal(pickFont({ style: 'sans', lineFraction: 0.1 }, brands).family, 'Brand Display');
  assert.equal(pickFont({ style: 'sans', lineFraction: 0.02 }, brands).family, 'Brand Body');
  assert.equal(pickFont({}, [{ family: 'Only', role: 'other', weight: 500 }]).family, 'Only');
  for (const [style, family, weight] of [['sans', 'Inter Tight', 600], ['serif', 'Playfair Display', 600], ['mono', 'JetBrains Mono', 500],
    ['display', 'Anton', 400], ['condensed', 'Anton', 400], ['script', 'Instrument Serif', 400]]) {
    assert.deepEqual(pickFont({ style, weight: 600 }), { family, weight });
  }

  const canvas = { width: 1000, height: 1000 }, imageSize = { width: 200, height: 100 };
  const layer = model.newLayer('image', [], { x: 0, y: 0, w: 100, h: 100, fit: 'contain', opacity: 0.7, rotation: 0 });
  const spec = { text: 'Editable', rect: { x: 0.1, y: 0.1, w: 0.2, h: 0.1 }, lineFraction: 0.1,
    color: '#ff0000', font: 'Anton', weight: 400, align: 'left', uppercase: true, letterSpacing: 0.1 };
  let fresh = model.textIntoLayers(layer, canvas, imageSize, [spec], [layer]);
  assert.equal(fresh.length, 1);
  assert.deepEqual([fresh[0].x, fresh[0].y, fresh[0].w, fresh[0].h], [10, 30, 20, 5], 'contain letterboxing uses the image, not the layer box');
  assert.ok(Math.abs(model.fontPx(fresh[0], canvas) * fresh[0].line_height - 50) < 0.01);
  assert.deepEqual([fresh[0].font, fresh[0].letter_spacing, fresh[0].opacity, fresh[0].uppercase], ['Anton', 0.1, 0.7, true]);
  const covered = { ...layer, fit: 'cover' };
  assert.deepEqual(model.textIntoLayers(covered, canvas, imageSize, [spec]), [], 'cover ignores lettering outside the visible crop');
  const coverText = { ...spec, rect: { x: 0.3, y: 0.1, w: 0.2, h: 0.1 } };
  const onCover = model.textIntoLayers(covered, canvas, imageSize, [coverText])[0];
  assert.deepEqual([onCover.x, onCover.y, onCover.w, onCover.h], [10, 10, 40, 10]);
  assert.ok(Math.abs(model.fontPx(onCover, canvas) * onCover.line_height - 100) < 0.01);
  const rotated = { ...layer, rotation: 90 };
  fresh = model.textIntoLayers(rotated, canvas, imageSize, [spec], [layer]);
  assert.deepEqual([fresh[0].x, fresh[0].y, fresh[0].rotation], [57.5, 17.5, 90]);
  const flipped = { ...layer, flip_x: true, flip_y: true };
  fresh = model.textIntoLayers(flipped, canvas, imageSize, [spec], [layer]);
  assert.deepEqual([fresh[0].x, fresh[0].y], [70, 65]);
  assert.deepEqual(model.textIntoLayers(layer, canvas, imageSize, [{ ...spec, rect: { x: -1, y: 0, w: 1, h: 1 } }, null]), []);
  const cleaned = model.cleanedImageLayer(rotated, [rotated], 3, 'Cleaned');
  fresh = model.textIntoLayers(rotated, canvas, imageSize, [spec, { ...spec, text: 'Second' }], [rotated, cleaned]);
  const above = model.newLayer('text', [rotated, cleaned, ...fresh], { text: 'Keep' });
  const stack = [rotated, above], before = JSON.stringify(stack);
  const replacement = model.replaceWithText(stack, rotated.id, cleaned, fresh);
  assert.equal(JSON.stringify(stack), before);
  assert.deepEqual(replacement.map((entry) => entry.id), [rotated.id, cleaned.id, ...fresh.map((entry) => entry.id), above.id]);
  assert.equal(replacement[0].hidden, true);
  assert.equal(cleaned.hidden, false);
  assert.equal(cleaned.asset, 3);
  assert.equal(cleaned.rotation, 90);
  assert.equal(new Set(replacement.map((entry) => entry.id)).size, replacement.length);
  assert.deepEqual(model.replaceWithText(stack, 'missing', cleaned, fresh), stack);
  assert.equal(model.textIntoLayers(layer, canvas, imageSize, [{ ...spec, text: 'A'.repeat(100) }])[0].name.length, model.LIMITS.nameChars);
  const sandbox = { self: {} };
  vm.runInNewContext(fs.readFileSync(require.resolve('../public/nodes/composer-model'), 'utf8'), sandbox);
  assert.equal(typeof sandbox.self.OCDNodes.composerModel.textIntoLayers, 'function', 'browser UMD exports the same helper');
  console.log('test-composer-text.js: ok');
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
