'use strict';

// Composer actions with fake workflow, registry, engine, provider tools and assets.
// Only the small synthetic source PNG touches disk, in a disposable directory.
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const png = require('../lib/png-rgba');
const gemini = require('../lib/gemini-images');
const loadTestModule = require('./support/load-test-module');

async function main() {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'composer-service-test-'));
  try {
    const file = path.join(dir, 'source.png');
    await fsp.writeFile(file, png.encode({ width: 200, height: 100, data: new Uint8Array(200 * 100 * 4) }));
    let hasKey = true, hasOpenrouter = true;
    let detection = { texts: [], costUsd: 0.01 };
    const detectCalls = [], removeCalls = [];
    const alphaIds = new Set(['foreground']);
    const textModule = require('../lib/composer-text');
    const { createComposerService, NATURAL_PROMPT } = loadTestModule(require.resolve('../lib/nodes/composer-service'), [], {
      '../gemini-images': { ...gemini, hasKey: () => hasKey },
      '../openrouter': { hasKey: () => hasOpenrouter },
      '../composer-text': { ...textModule, detectTexts: async (options) => { detectCalls.push(options); return detection; } }
    });
    const viewer = { active: false, email: 'test@example.invalid' };
    const original = { id: 'photo', type: 'image', input: 0, asset: 0, x: 10, y: 20, w: 60, h: 40, fit: 'fill' };
    const overlay = { id: 'caption', type: 'text', text: 'Keep me' };
    const storedAsset = { sessionId: 'session', assetId: 'source', file: 'source.png', type: 'image' };
    let workflow = { id: 'workflow', sessionId: 'session', rev: 7, graph: {
      nodes: [{ id: 'composer', type: 'image.composer', x: 100, y: 80, params: {
        format: 'custom', width: 1000, height: 500, layers: { layers: [original, overlay] }, assets: [storedAsset]
      } }], edges: []
    } };
    const saves = [], toolCalls = [], assetReads = [];
    let active = null;
    let layersDef = { type: 'image.layers', category: 'image', paid: true, params: [] };
    const editDef = { type: 'image.edit', version: 2, params: [
      { id: 'resolution', kind: 'select', default: '1K' }, { id: 'prompt', kind: 'textarea', default: '' }
    ] };
    let results = { nodes: {} };
    const store = {
      getWorkflow: async (id) => { assert.equal(id, workflow.id); return { workflow, results }; },
      readWorkflow: async (id) => { assert.equal(id, workflow.id); return workflow; },
      saveGraph: async (id, options) => {
        assert.equal(id, workflow.id);
        options.assertWritable();
        saves.push(options);
        return { rev: workflow.rev + 1 };
      }
    };
    const assets = {
      assetRefFromParam: (ref, sessionId) => { assert.equal(sessionId, 'session'); return ref; },
      valueFromAsset: async (sessionId, assetId) => {
        assetReads.push(assetId);
        return { sessionId, assetId, file: `${assetId}.png`, url: `/assets/${assetId}.png`, type: 'image', ...(alphaIds.has(assetId) ? { alpha: true } : {}) };
      },
      assetFilePath: (source) => { assert.equal(source.assetId, 'source'); return file; }
    };
    const service = createComposerService({
      store, assets,
      registry: { get: (type) => type === 'image.layers' ? layersDef : type === 'image.edit' ? editDef : null },
      engine: { activeRun: () => active, isBusy: () => Boolean(active) },
      getConfig: () => ({ imageModel: 'other-model', setting: 'preserved' }),
      imageTools: { runSplitLayers: async (ctx, args) => {
        toolCalls.push({ ctx, args });
        return { layers: [
          { asset: { id: 'background' }, name: 'Sky', box: { x: 0, y: 0, w: 100, h: 100 } },
          { asset: { id: 'foreground' }, name: 'Person', box: { x: 25, y: 10, w: 50, h: 80 } }
        ], cost: 0.17, composites: 1 };
      }, runRemoveText: async (ctx, args) => {
        removeCalls.push({ ctx, args });
        return { asset: { id: 'cleaned' }, cost: 0.04 };
      } }
    });
    hasKey = false;
    const info = service.splitInfo();
    assert.equal(info.estimateUsd, gemini.estimateUsd({ size: '1K', layers: true, references: 1 }));
    assert.equal(info.available, gemini.KEY_REQUIRED_MESSAGE);
    assert.deepEqual([info.layers, info.resolution, info.lang, info.maxUsd], ['auto', '1K', 'de', null]);
    const request = { nodeId: 'composer', layerId: 'photo', layers: '3', resolution: '2K', lang: 'en', prompt: '  Split the subject  ' };
    await assert.rejects(service.splitLayer(viewer, 'workflow', request), { code: 'COMPOSER_UNAVAILABLE' });
    hasKey = true;
    const estimate = service.splitInfo(request).estimateUsd;
    assert.equal(service.splitInfo(request).available, true);
    assert.equal(estimate, gemini.estimateUsd({ size: '2K', layers: 3, references: 1 }));
    for (const maxUsd of [undefined, estimate - 0.001]) {
      await assert.rejects(service.splitLayer(viewer, 'workflow', { ...request, maxUsd }), (err) => {
        assert.equal(err.code, 'COMPOSER_NEEDS_APPROVAL');
        assert.deepEqual(err.params, { estimateUsd: estimate });
        return true;
      });
    }
    await assert.rejects(service.splitLayer(viewer, 'workflow', { ...request, layerId: 'missing', maxUsd: 1 }), { code: 'COMPOSER_LAYER_NOT_FOUND' });
    await assert.rejects(service.splitLayer(viewer, 'workflow', { ...request, layerId: 'caption', maxUsd: 1 }), { code: 'INVALID_REQUEST' });
    // A credit-priced definition makes the real registry.blockedFor reject a guest.
    layersDef = { ...layersDef, cost: { unit: 'credits' } };
    await assert.rejects(service.splitLayer({ active: true, kind: 'guest', identified: true }, 'workflow', { ...request, maxUsd: 1 }),
      { code: 'FORBIDDEN_FOR_ROLE', feature: 'higgsfield' });
    layersDef = { ...layersDef, cost: undefined };
    assert.equal(toolCalls.length, 0, 'validation and approval failures must not call the paid tool');
    assert.equal(assetReads.length, 0, 'approval precedes reading source assets');
    assert.equal(saves.length, 0);

    const before = JSON.stringify(workflow);
    const answer = await service.splitLayer(viewer, 'workflow', { ...request, maxUsd: estimate });
    assert.equal(JSON.stringify(workflow), before, 'the editor receives an undoable patch without mutating the saved graph');
    assert.equal(saves.length, 0, 'apply defaults to false');
    assert.deepEqual([answer.nodeId, answer.layerId, answer.costUsd, answer.estimateUsd, answer.composites], ['composer', 'photo', 0.17, estimate, 1]);
    assert.deepEqual(answer.imageSize, { width: 200, height: 100 });
    assert.deepEqual(answer.names, ['Sky', 'Person']);
    assert.equal(answer.newAssets.length, 2);
    assert.equal(answer.newAssets[1].alpha, true);
    assert.deepEqual(answer.params.assets, [storedAsset, ...answer.newAssets]);
    assert.deepEqual(answer.parts, [
      { asset: 0, name: 'Sky', rect: { x: 0, y: 0, w: 1, h: 1 } },
      { asset: 1, name: 'Person', rect: { x: 0.25, y: 0.1, w: 0.5, h: 0.8 } }
    ], 'parts use indices relative to newAssets, not the stored asset list');
    const layers = answer.params.layers.layers;
    assert.deepEqual(layers.map((layer) => layer.name).slice(1, 3), ['Sky', 'Person']);
    assert.equal(layers[0].id, 'photo');
    assert.equal(layers[0].hidden, true);
    assert.equal(layers[3].id, 'caption', 'new layers stand directly above the hidden original');
    assert.deepEqual(layers.slice(1, 3).map((layer) => layer.asset), [1, 2]);
    assert.deepEqual(layers.slice(1, 3).map(({ x, y, w, h }) => ({ x, y, w, h })), [
      { x: 10, y: 20, w: 60, h: 40 }, { x: 25, y: 24, w: 30, h: 32 }
    ]);
    assert.deepEqual(answer.added, layers.slice(1, 3).map((layer) => layer.id));
    assert.equal(new Set(layers.map((layer) => layer.id)).size, 4);
    assert.deepEqual(toolCalls[0].args, {
      reference_asset_ids: ['source'], layers: 3, image_size: '2K', prompt: 'Split the subject', layer_names: 'en', clip: null
    });
    assert.strictEqual(toolCalls[0].ctx.viewer, viewer);
    assert.equal(toolCalls[0].ctx.config.imageModel, 'google/gemini-nano-banana-3');
    assert.equal(toolCalls[0].ctx.config.setting, 'preserved');
    assert.equal(toolCalls[0].ctx.sessionId, 'session');
    assert.equal(toolCalls[0].ctx.imageEstimateUsd, estimate);

    const applied = await service.splitLayer(viewer, 'workflow', { ...request, maxUsd: estimate, apply: true });
    assert.equal(applied.rev, 8);
    assert.equal(saves.length, 1);
    assert.equal(saves[0].baseRev, 7);
    assert.equal(saves[0].user, viewer.email);
    assert.deepEqual(saves[0].graph.nodes[0].params.layers, applied.params.layers);
    assert.deepEqual(saves[0].graph.nodes[0].params.assets, applied.params.assets);
    assert.equal(saves[0].graph.nodes[0].params.format, 'custom', 'unrelated params survive saving');
    active = { runId: 'running' };
    await assert.rejects(service.splitLayer(viewer, 'workflow', { ...request, maxUsd: estimate, apply: true }), { code: 'RUN_ACTIVE', runId: 'running' });
    assert.equal(toolCalls.length, 2, 'a busy workflow cannot start a paid applied split');
    active = null;

    const naturalBefore = JSON.stringify(workflow);
    const plan = service.naturalFinishPlan(workflow, 'composer', { lang: 'en', resolution: '2K' });
    assert.equal(plan.created, true);
    assert.equal(plan.editNodeId, 'blend');
    const blend = plan.graph.nodes.find((node) => node.id === 'blend');
    assert.equal(blend.type, 'image.edit');
    assert.equal(blend.params.prompt, NATURAL_PROMPT);
    assert.equal(blend.params.model, 'google/gemini-nano-banana-3');
    assert.equal(blend.params.resolution, '2K');
    assert.deepEqual([blend.x, blend.y], [480, 80]);
    assert.deepEqual(plan.graph.edges, [{ id: 'e-blend', from: { node: 'composer', port: 'image' }, to: { node: 'blend', port: 'images' } }]);
    assert.equal(JSON.stringify(workflow), naturalBefore);
    const repeated = service.naturalFinishPlan({ ...workflow, graph: plan.graph }, 'composer');
    assert.deepEqual([repeated.created, repeated.editNodeId, repeated.graph.nodes.length], [false, 'blend', 2]);
    assert.strictEqual(repeated.graph, plan.graph);

    // Reuse a connected edit with this prompt even when its id is not "blend".
    const existing = { ...workflow, graph: {
      nodes: [...workflow.graph.nodes, { id: 'existing-edit', type: 'image.edit', params: { prompt: NATURAL_PROMPT } }],
      edges: [{ id: 'existing-edge', from: { node: 'composer', port: 'image' }, to: { node: 'existing-edit', port: 'images' } }]
    } };
    assert.deepEqual(service.naturalFinishPlan(existing, 'composer'), { created: false, editNodeId: 'existing-edit', graph: existing.graph });
    existing.graph.nodes[1].params.prompt = 'An unrelated edit';
    assert.equal(service.naturalFinishPlan(existing, 'composer').created, true);
    existing.graph.nodes[1].params.prompt = NATURAL_PROMPT;
    existing.graph.edges[0].to.port = 'other';
    assert.equal(service.naturalFinishPlan(existing, 'composer').created, true, 'only a matching output/input connection is reusable');
    const collision = { ...workflow, graph: { nodes: [...workflow.graph.nodes, { id: 'blend', type: 'input.text' }], edges: [] } };
    assert.equal(service.naturalFinishPlan(collision, 'composer').editNodeId, 'blend2');
    assert.equal(saves.length, 1, 'naturalFinishPlan itself never persists');

    const textRequest = { nodeId: 'composer', layerId: 'photo', resolution: '2K', lang: 'en' };
    const textEstimate = service.textInfo(textRequest).estimateUsd;
    assert.equal(textEstimate, Math.round((0.02 + gemini.estimateUsd({ size: '2K', references: 1 })) * 1e6) / 1e6);
    assert.equal(service.textInfo().available, true);
    for (const key of ['gemini', 'openrouter']) {
      hasKey = key !== 'gemini'; hasOpenrouter = key !== 'openrouter';
      assert.match(service.textInfo().available, /GEMINI_API_KEY.*OPENROUTER_API_KEY/);
      await assert.rejects(service.textToLayers(viewer, 'workflow', { ...textRequest, maxUsd: 1 }), { code: 'COMPOSER_UNAVAILABLE' });
    }
    hasKey = true; hasOpenrouter = true;
    for (const maxUsd of [undefined, textEstimate - 0.001]) {
      await assert.rejects(service.textToLayers(viewer, 'workflow', { ...textRequest, maxUsd }), (error) => {
        assert.equal(error.code, 'COMPOSER_NEEDS_APPROVAL');
        assert.equal(error.params.estimateUsd, textEstimate);
        return true;
      });
    }
    await assert.rejects(service.textToLayers(viewer, 'workflow', { ...textRequest, layerId: 'missing', maxUsd: 1 }), { code: 'COMPOSER_LAYER_NOT_FOUND' });
    await assert.rejects(service.textToLayers(viewer, 'workflow', { ...textRequest, layerId: 'caption', maxUsd: 1 }), { code: 'INVALID_REQUEST' });
    editDef.cost = { unit: 'credits' };
    await assert.rejects(service.textToLayers({ active: true, kind: 'guest', identified: true }, 'workflow', { ...textRequest, maxUsd: 1 }), { code: 'FORBIDDEN_FOR_ROLE' });
    delete editDef.cost;
    const params = workflow.graph.nodes[0].params;
    params.assets = Array.from({ length: 64 }, () => storedAsset);
    await assert.rejects(service.textToLayers(viewer, 'workflow', { ...textRequest, maxUsd: 1 }), { code: 'INVALID_REQUEST' });
    params.assets = [storedAsset];
    assert.equal(detectCalls.length, 0, 'all validation precedes detection');
    await assert.rejects(service.textToLayers(viewer, 'workflow', { ...textRequest, maxUsd: textEstimate }), { code: 'COMPOSER_NO_TEXT' });
    assert.equal(detectCalls.length, 1);
    assert.equal(removeCalls.length, 0, 'no text must not invoke NB3');
    const detectedText = { text: 'Hello', box: { x: 0.25, y: 0.1, w: 0.5, h: 0.2 }, color: '#112233', line_height: 0.1,
      align: 'left', weight: 600, uppercase: false, style: 'sans', font_guess: '' };
    detection = { texts: [detectedText], costUsd: 0.01 };
    const profile = { fonts: [{ family: 'Brand Headline', role: 'heading', weights: '700', asset: { branding: 'brand', file: 'headline.ttf' } }] };
    workflow.graph.edges = [{ id: 'brand-edge', from: { node: 'brand', port: 'brand' }, to: { node: 'composer', port: 'brand' } }];
    results = { nodes: { brand: { selected: { entry: 'selected', variant: 1 }, history: [{ id: 'selected', variants: [{}, { brand: { type: 'text', value: JSON.stringify(profile) } }] }] } } };
    const textBefore = JSON.stringify(workflow);
    const textAnswer = await service.textToLayers(viewer, 'workflow', { ...textRequest, maxUsd: textEstimate });
    assert.equal(JSON.stringify(workflow), textBefore);
    assert.equal(saves.length, 1, 'the editor only receives a patch');
    assert.equal(textAnswer.costUsd, 0.05);
    assert.equal(textAnswer.estimateUsd, textEstimate);
    assert.deepEqual(textAnswer.cleaned, { asset: 0 });
    assert.equal(textAnswer.newAssets[0].assetId, 'cleaned');
    assert.deepEqual(textAnswer.params.assets, [storedAsset, textAnswer.newAssets[0]]);
    assert.deepEqual(textAnswer.imageSize, { width: 200, height: 100 });
    assert.equal(textAnswer.texts[0].font, 'Brand Headline');
    assert.equal(textAnswer.texts[0].weight, 700);
    assert.equal(textAnswer.params.layers.layers[0].hidden, true);
    assert.equal(textAnswer.params.layers.layers[1].asset, 1);
    assert.equal(textAnswer.params.layers.layers[2].type, 'text');
    assert.equal(textAnswer.params.layers.layers[3].id, 'caption');
    assert.deepEqual(textAnswer.added, textAnswer.params.layers.layers.slice(1, 3).map((layer) => layer.id));
    assert.deepEqual(removeCalls[0].args, { reference_asset_ids: ['source'], image_size: '2K' });
    assert.equal(removeCalls[0].ctx.config.imageModel, gemini.NB3_MODEL);
    assert.equal(detectCalls.at(-1).ctx.sessionId, 'session');
    assert.match(detectCalls.at(-1).dataUrl, /^data:image\/png;base64,/);
    // A transparent source (e.g. a layer made by a split) asks NB3 to keep its transparency (live bug 2026-12-09: black fill)
    alphaIds.add('source');
    await service.textToLayers(viewer, 'workflow', { ...textRequest, maxUsd: textEstimate });
    alphaIds.delete('source');
    assert.deepEqual(removeCalls.at(-1).args, { reference_asset_ids: ['source'], image_size: '2K', background: 'transparent' });
    const appliedText = await service.textToLayers(viewer, 'workflow', { ...textRequest, maxUsd: textEstimate, apply: true });
    assert.equal(appliedText.rev, 8);
    assert.equal(saves.length, 2);
    assert.deepEqual(saves.at(-1).graph.nodes[0].params.layers, appliedText.params.layers);
    active = { runId: 'running' };
    const detectionCount = detectCalls.length;
    await assert.rejects(service.textToLayers(viewer, 'workflow', { ...textRequest, maxUsd: 1, apply: true }), { code: 'RUN_ACTIVE' });
    assert.equal(detectCalls.length, detectionCount);
    active = null;
    // Detection can consume more than its estimate: no second paid call without enough remaining approval.
    detection.costUsd = 0.2;
    const editCount = removeCalls.length;
    await assert.rejects(service.textToLayers(viewer, 'workflow', { ...textRequest, maxUsd: textEstimate }), (error) => {
      assert.equal(error.code, 'COMPOSER_NEEDS_APPROVAL');
      assert.ok(error.params.estimateUsd > textEstimate);
      return true;
    });
    assert.equal(removeCalls.length, editCount);
    detection.costUsd = 0.01;
    // A wide cover image crops text outside its central half before any image edit.
    params.layers.layers[0] = { ...original, x: 0, y: 0, w: 50, h: 100, fit: 'cover' };
    detection.texts = [{ ...detectedText, box: { x: 0.02, y: 0.1, w: 0.1, h: 0.1 } }];
    await assert.rejects(service.textToLayers(viewer, 'workflow', { ...textRequest, maxUsd: 1 }), { code: 'COMPOSER_NO_TEXT' });
    assert.equal(removeCalls.length, editCount);
    params.layers.layers[0] = original;
    detection.texts = Array.from({ length: 20 }, () => detectedText);
    params.layers.layers = [original, ...Array.from({ length: 20 }, (_, i) => ({ id: `text${i}`, type: 'text', text: 'Existing' }))];
    await assert.rejects(service.textToLayers(viewer, 'workflow', { ...textRequest, maxUsd: 1 }), { code: 'INVALID_REQUEST' });
    assert.equal(removeCalls.length, editCount, 'layer capacity is checked before NB3');
    // Agent access must enforce revision, ownership and idle state before delegating apply:true.
    params.layers.layers = [original, overlay];
    const forwarded = [];
    const runService = require('../lib/nodes/run-service').createRunService({
      store, registry: { get: () => null }, sessions: { isValidId: (id) => /^[A-Za-z0-9_-]+$/.test(id) },
      engine: { activeRun: () => active, isBusy: () => Boolean(active) },
      composer: { textInfo: (options) => service.textInfo(options), textToLayers: async (...args) => {
        forwarded.push(args); return { nodeId: 'composer', rev: 8 };
      } }
    });
    assert.deepEqual(runService.composerTextInfo({ resolution: '2K' }), service.textInfo({ resolution: '2K' }));
    await assert.rejects(runService.composerText(viewer, 'workflow', { ...textRequest, rev: 6 }), { code: 'REV_CONFLICT' });
    await assert.rejects(runService.composerText(viewer, 'workflow', { ...textRequest, nodeId: 'missing' }), { code: 'NODE_NOT_FOUND' });
    active = { runId: 'running' };
    await assert.rejects(runService.composerText(viewer, 'workflow', textRequest), { code: 'RUN_ACTIVE' });
    active = null;
    assert.equal(forwarded.length, 0);
    const runAnswer = await runService.composerText(viewer, 'workflow', { ...textRequest, rev: 7, maxUsd: 1 });
    assert.deepEqual(runAnswer, { workflowId: 'workflow', nodeId: 'composer', rev: 8 });
    assert.equal(forwarded[0][2].apply, true);
    assert.equal(forwarded[0][2].rev, 7);
    assert.equal(forwarded[0][2].maxUsd, 1);
    console.log('test-composer-service.js: ok');
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
