'use strict';

// Synthetic RGBA PNGs, a fake Gemini response, and in-memory asset/cost storage.
const assert = require('node:assert/strict');
const png = require('../lib/png-rgba');
const realGemini = require('../lib/gemini-images');
const loadTestModule = require('./support/load-test-module');

function image(width, height, rects = []) {
  const data = new Uint8Array(width * height * 4);
  for (const { x, y, w, h, alpha = 255 } of rects) {
    for (let row = y; row < y + h; row++) for (let col = x; col < x + w; col++) {
      data.set([200, 40, 20, alpha], (row * width + col) * 4);
    }
  }
  return { b64_json: png.encode({ width, height, data }).toString('base64'), media_type: 'image/png' };
}
const decode = (item) => png.decode(Buffer.from(item.b64_json, 'base64'));

async function main() {
  const saved = [], costs = [], calls = [], grants = [], emitted = [];
  let response;
  const refs = [{ type: 'image_url', image_url: { url: 'data:image/png;base64,test-only' } }];
  const tools = loadTestModule(require.resolve('../lib/tools/images-assets'), ['cropLayer', 'LAYER_MARGIN_PX'], {
    '../gemini-images': {
      ...realGemini, hasKey: () => true, needsGoogle: () => true,
      createImage: async (payload) => { calls.push(payload); return response; }
    },
    '../budget': { begin: async (viewer, options) => {
      const grant = { applies: true, released: 0, release() { this.released++; } };
      grants.push({ viewer, options, grant });
      return grant;
    } },
    '../store': { saveAsset: async (sessionId, options) => {
      assert.equal(sessionId, 'session');
      saved.push(options);
      return { id: `asset-${saved.length}`, file: `${saved.length}.png`, url: `/asset/${saved.length}`, cost: options.cost, createdAt: 'test-time' };
    } },
    './shared': {
      referencesFromAssetIds: async (sessionId, ids) => {
        assert.equal(sessionId, 'session');
        return ids.length === 1 && ids[0] === 'source' ? refs : [];
      },
      recordToolCost: async (row, ctx) => costs.push({ row, ctx }),
      extFromMediaType: (mime) => { assert.equal(mime, 'image/png'); return '.png'; },
      viewerOfCtx: (ctx) => ctx.viewer
    }
  });
  const { cropLayer, LAYER_MARGIN_PX } = tools.__test;
  assert.equal(LAYER_MARGIN_PX, 4);
  const source = image(100, 50, [{ x: 30, y: 20, w: 10, h: 5 }]);
  const snapshot = JSON.stringify(source);
  const cut = cropLayer(source);
  assert.deepEqual(cut.box, { x: 26, y: 32, w: 18, h: 26 }, 'box uses percentages of the original layer, including four pixels of margin');
  assert.deepEqual([cut.width, cut.height, cut.empty], [100, 50, false]);
  const decoded = decode(cut.item);
  assert.deepEqual([decoded.width, decoded.height], [18, 13]);
  assert.deepEqual(png.alphaBounds(decoded), { x: 4, y: 4, w: 10, h: 5 });
  assert.deepEqual([...decoded.data.slice((4 * 18 + 4) * 4, (4 * 18 + 4) * 4 + 4)], [200, 40, 20, 255]);
  assert.equal(JSON.stringify(source), snapshot);
  const edge = cropLayer(image(100, 50, [{ x: 0, y: 0, w: 2, h: 3 }]));
  assert.deepEqual(edge.box, { x: 0, y: 0, w: 6, h: 14 }, 'margin is bounded by the image edges');
  const clipped = cropLayer(image(100, 50, [{ x: 5, y: 5, w: 3, h: 3 }, { x: 30, y: 20, w: 10, h: 5 }]),
    { clip: { x: 0.3, y: 0.4, w: 0.08, h: 0.1 } });
  assert.deepEqual(clipped.box, { x: 30, y: 40, w: 8, h: 10 }, 'content outside the visible clip is ignored and padding cannot cross the clip');
  assert.deepEqual([decode(clipped.item).width, decode(clipped.item).height], [8, 5]);
  assert.equal(cropLayer(source, { clip: { x: 0, y: 0, w: 0.1, h: 0.1 } }).empty, true);
  assert.equal(cropLayer(image(100, 50, [{ x: 1, y: 1, w: 1, h: 1, alpha: 8 }])).empty, true, 'near-transparent noise is empty');
  assert.equal(cropLayer(image(100, 50, [{ x: 1, y: 1, w: 1, h: 1, alpha: 9 }])).empty, false);
  const whole = image(10, 5, [{ x: 0, y: 0, w: 10, h: 5 }]);
  assert.strictEqual(cropLayer(whole).item, whole);
  for (const item of [source, { b64_json: 'not-a-png' }]) {
    const full = cropLayer(item, { crop: false, clip: { x: 0, y: 0, w: 0.1, h: 0.1 } });
    assert.strictEqual(full.item, item);
    assert.deepEqual(full.box, { x: 0, y: 0, w: 100, h: 100 });
    assert.equal(full.empty, false);
  }
  const unreadable = cropLayer({ b64_json: 'not-a-png' });
  assert.deepEqual([unreadable.box, unreadable.width, unreadable.height, unreadable.empty], [{ x: 0, y: 0, w: 100, h: 100 }, null, null, false]);

  const empty = image(100, 50);
  response = { data: [empty, empty, source], names: ['Background', 'Empty', 'Subject'], usage: { cost: 0.42 }, composites: 1 };
  const viewer = { email: 'test@example.invalid' };
  const ctx = { sessionId: 'session', viewer, user: viewer.email, config: {}, emit: (event) => emitted.push(event) };
  const args = { reference_asset_ids: ['source'], layers: 3, image_size: '2K', layer_names: 'de', prompt: 'Separate lettering' };
  const result = await tools.runSplitLayers(ctx, args);
  assert.deepEqual(calls[0], { model: realGemini.NB3_MODEL, prompt: 'Separate lettering', n: 1, input_references: refs, layers: 3, layer_names: 'de', image_size: '2K' });
  assert.deepEqual(result.layers.map((layer) => layer.name), ['Background', 'Subject'], 'empty foreground is dropped without shifting names');
  assert.deepEqual(result.layers.map((layer) => layer.asset.id), ['asset-1', 'asset-2']);
  assert.deepEqual(result.assets, result.layers.map((layer) => layer.asset));
  assert.deepEqual(result.layers.map((layer) => layer.box), [{ x: 0, y: 0, w: 100, h: 100 }, cut.box]);
  assert.deepEqual(saved.map((entry) => entry.cost), [0.42, 0], 'the full charge is assigned only to layer zero');
  assert.deepEqual(costs.map(({ row }) => row.cost), [0.42], 'one booking for the entire provider call');
  assert.ok(costs.every(({ ctx: charged }) => charged.budgetGrant === grants[0].grant));
  assert.deepEqual(saved.map((entry) => entry.prompt), ['Background (Separate lettering)', 'Subject (Separate lettering)']);
  assert.deepEqual([result.cost, result.composites], [0.42, 1]);
  assert.deepEqual([png.decode(saved[0].buffer).width, png.decode(saved[1].buffer).width], [100, 18]);
  assert.equal(emitted.length, 2);
  assert.strictEqual(grants[0].viewer, viewer);
  assert.equal(grants[0].options.estimateUsd, realGemini.estimateUsd({ size: '2K', layers: 3, references: 1 }));
  assert.equal(grants[0].grant.released, 1);

  // Unknown languages are ignored by this tool; translate() rejects them when supplied directly.
  response = { data: [source], usage: { cost: 0 }, names: [] };
  const noCrop = await tools.runSplitLayers(ctx, { ...args, crop: false, layer_names: 'unknown' });
  assert.equal(Object.hasOwn(calls[1], 'layer_names'), false);
  assert.deepEqual(noCrop.layers[0].box, { x: 0, y: 0, w: 100, h: 100 });
  assert.equal(noCrop.layers[0].name, null);
  await assert.rejects(tools.runSplitLayers(ctx, { ...args, reference_asset_ids: [] }), /Genau ein Bild/);
  assert.equal(grants.at(-1).grant.released, 1, 'the budget grant is released on failure too');

  response = { data: [], usage: { cost: 0.13 } };
  await assert.rejects(tools.runSplitLayers(ctx, args), /Bilddaten/);
  assert.equal(costs.at(-1).row.cost, 0.13, 'book before reading the first layer');

  // Regression: 0.4 + 0.08 rounds slightly above 0.48 in binary. This clip ends
  // at pixel 24, not 25; the returned box must not include an extra row of content.
  const preciseClip = cropLayer(source, { clip: { x: 0.3, y: 0.4, w: 0.08, h: 0.08 } });
  assert.deepEqual(preciseClip.box, { x: 30, y: 40, w: 8, h: 8 }, 'clip rounding must not add a pixel at an exact decimal boundary');
  response = { data: [source], usage: { cost: 0.044 } };
  const removal = await tools.runRemoveText(ctx, { reference_asset_ids: ['source'], image_size: '1K', prompt: 'Ignored override' });
  assert.equal(removal.cost, 0.044);
  assert.equal(removal.asset.id, `asset-${saved.length}`);
  const payload = calls.at(-1);
  assert.equal(payload.prompt, tools.TEXT_REMOVE_PROMPT);
  assert.equal(payload.model, realGemini.NB3_MODEL);
  assert.equal(payload.mime_type, 'image/png');
  assert.equal(payload.image_size, '1K');
  assert.deepEqual(payload.input_references, refs);
  assert.equal(saved.at(-1).ext, '.png');
  assert.equal(costs.at(-1).row.cost, 0.044);
  assert.strictEqual(costs.at(-1).ctx.budgetGrant, grants.at(-1).grant);
  assert.equal(grants.at(-1).options.label, 'image.edit');
  assert.equal(grants.at(-1).options.estimateUsd, realGemini.estimateUsd({ size: '1K', references: 1 }));
  assert.equal(grants.at(-1).grant.released, 1);
  await tools.runRemoveText(ctx, { reference_asset_ids: ['source'], image_size: '1K', background: 'transparent' });
  assert.equal(calls.at(-1).background, 'transparent', 'a transparent layer keeps its transparency');
  assert.match(calls.at(-1).prompt, /^Remove all text[\s\S]*Keep the transparent background transparent/);
  assert.equal(saved.at(-1).prompt, calls.at(-1).prompt);
  await assert.rejects(tools.runRemoveText(ctx, { reference_asset_ids: [] }), /Exactly one image/);
  assert.equal(grants.at(-1).grant.released, 1);
  console.log('test-images-split-layers.js: ok');
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
