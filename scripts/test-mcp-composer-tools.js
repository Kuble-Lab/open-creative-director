'use strict';

// MCP Composer tools (lib/mcp/composer-tools.js): layer operations, estimate without max_usd, the paid split with max_usd, natural finish,
// and the error texts. The run service is a fake; its own rules are tested in test-composer-service.js.

const assert = require('node:assert/strict');
const { createComposerTools, applyComposerOps, composerToolError } = require('../lib/mcp/composer-tools');
const { ToolError } = require('../lib/mcp/tools');

async function main() {
  const base = { layers: { layers: [{ id: 'l1', type: 'image', input: 0, x: 0, y: 0, w: 100, h: 100 }, { id: 'l2', type: 'text', text: 'Hallo', x: 10, y: 10, w: 80, h: 10 }] }, format: '1:1' };

  // operations
  let out = applyComposerOps(base, [
    { op: 'add_layer', layer: { type: 'shape', shape: 'rect', fill: '#ff0000', x: 5, y: 5, w: 20, h: 20, name: 'Box' }, position: 'bottom' },
    { op: 'update_layer', layer_id: 'l2', set: { text: 'Neu', x: 20, hidden: true, id: 'zz', type: 'image' } },
    { op: 'move_layer', layer_id: 'l1', to: 'top' },
    { op: 'set_canvas', format: '9:16', background: '#000000' }
  ]);
  assert.deepEqual(out.layers.map((layer) => layer.id), [out.added[0], 'l2', 'l1']);
  assert.equal(out.layers[0].type, 'shape');
  const text = out.layers.find((layer) => layer.id === 'l2');
  assert.equal(text.type, 'text', 'type cannot change');
  assert.equal(text.text, 'Neu');
  assert.equal(text.x, 20);
  assert.equal(text.hidden, true);
  assert.deepEqual(out.canvas, { format: '9:16', background: '#000000' });
  out = applyComposerOps(base, [{ op: 'move_layer', layer_id: 'l2', to: 'down' }, { op: 'remove_layer', layer_id: 'l1' }]);
  assert.deepEqual(out.layers.map((layer) => layer.id), ['l2']);
  out = applyComposerOps(base, [{ op: 'add_layer', layer: { type: 'text', text: 'x' }, position: 1 }]);
  assert.equal(out.layers[1].id, out.added[0]);
  assert.throws(() => applyComposerOps(base, [{ op: 'remove_layer', layer_id: 'nope' }]), /COMPOSER_LAYER_NOT_FOUND/);
  assert.throws(() => applyComposerOps(base, [{ op: 'bogus' }]), /op must be one of/);
  assert.throws(() => applyComposerOps(base, [{ op: 'add_layer', layer: { type: 'video' } }]), /layer.type/);
  assert.throws(() => applyComposerOps(base, [{ op: 'move_layer', layer_id: 'l1', to: 'sideways' }]), /"to" must be/);
  assert.throws(() => applyComposerOps(base, [{ op: 'set_canvas' }]), /set_canvas needs/);
  assert.throws(() => applyComposerOps(base, []), /at least one operation/);

  // errors
  const approval = Object.assign(new Error('x'), { code: 'COMPOSER_NEEDS_APPROVAL', params: { estimateUsd: 0.2 } });
  assert.match(composerToolError(approval).message, /0.2 USD/);
  assert.ok(composerToolError(Object.assign(new Error('x'), { code: 'RUN_ACTIVE' })) instanceof ToolError);
  const other = new Error('boom');
  assert.equal(composerToolError(other), other);

  // tools with a fake service
  const calls = [];
  const node = { id: 'c1', type: 'image.composer', title: 'Post', params: { ...base, assets: [{ assetId: 'a', url: '/assets/s/a.png' }, { sessionId: 's', assetId: 'b', file: 'b.png', url: '/assets/s/b.png' }] } };
  const service = {
    composerView: async (viewer, id, nodeId) => { calls.push(['view', id, nodeId]); return { workflowId: id, rev: 7, node, images: [{ assetId: 'x', label: 'Foto' }, null], texts: ['t1'] }; },
    editWorkflow: async (viewer, id, request) => { calls.push(['edit', id, request]); return { workflowId: id, rev: 8, notes: [] }; },
    composerSplitInfo: (options) => ({ estimateUsd: 0.2352, available: true, layers: options.layers || 'auto', resolution: options.resolution || '1K' }),
    composerSplit: async (viewer, id, request) => { calls.push(['split', id, request]);
      return { workflowId: id, rev: 9, nodeId: 'c1', layerId: 'l1', added: ['l3'], costUsd: 0.13, estimateUsd: 0.2352,
        params: { layers: { layers: [{ id: 'l1', type: 'image', input: 0, hidden: true }, { id: 'l3', type: 'image', asset: 1, name: 'Person', x: 10, y: 20, w: 30, h: 40 }] } } }; },
    composerTextInfo: (options) => ({ estimateUsd: 0.055, available: true, resolution: options.resolution || '1K' }),
    composerText: async (viewer, id, request) => {
      calls.push(['text', id, request]);
      return { workflowId: id, rev: 10, nodeId: 'c1', layerId: 'l1', added: ['clean', 'txt'], costUsd: 0.05, estimateUsd: 0.055,
        params: { layers: { layers: [{ id: 'clean', type: 'image', asset: 1 }, { id: 'txt', type: 'text', text: 'Hi', name: 'Hi' }] } } };
    },
    composerNaturalFinish: async (viewer, id, request) => { calls.push(['blend', id, request]); return { workflowId: id, editNodeId: 'blend', created: true, rev: 10 }; }
  };
  const signedFiles = [];
  const fileLinks = { sign: (ref) => { signedFiles.push(ref); return { token: `tok-${ref.file}`, expiresAt: '2026-12-10T00:00:00.000Z' }; } };
  const tools = Object.fromEntries(createComposerTools({ service, fileLinks }).map((tool) => [tool.name, tool]));
  const context = { viewer: { email: 'a@b.c' }, publicBase: 'https://app.test' };
  const view = await tools.get_composer.handler({ workflow_id: 'w1', node_id: 'c1' }, context);
  assert.equal(view.rev, 7);
  assert.equal(view.layers.length, 2);
  assert.equal(view.layers[1].input, undefined, 'text layers carry no image fields');
  assert.deepEqual(view.input_images, [{ input: 0, ready: true, label: 'Foto' }, { input: 1, ready: false }]);
  assert.equal(view.stored_files, 2);
  assert.deepEqual(view.stored[0], { asset: 0, available: false }, 'an entry without file has no link');
  assert.deepEqual(view.stored[1], { asset: 1, url: 'https://app.test/mcp/files/tok-b.png', expires_at: '2026-12-10T00:00:00.000Z' });
  assert.deepEqual(signedFiles, [{ sessionId: 's', file: 'b.png' }]);
  assert.equal(view.canvas.width_px > 0, true);
  assert.match(view.url, /#w=w1/);

  const edited = await tools.edit_composer.handler({ workflow_id: 'w1', node_id: 'c1', rev: 7, operations: [{ op: 'remove_layer', layer_id: 'l2' }] }, context);
  assert.equal(edited.rev, 8);
  const edit = calls.find((call) => call[0] === 'edit')[2];
  assert.equal(edit.rev, 7);
  assert.equal(edit.agent, true);
  assert.equal(edit.operations[0].op, 'set_params');
  assert.deepEqual(edit.operations[0].params.layers.layers.map((layer) => layer.id), ['l1']);
  await assert.rejects(tools.edit_composer.handler({ workflow_id: 'w1', node_id: 'c1', rev: 3, operations: [{ op: 'remove_layer', layer_id: 'l2' }] }, context), /REV_CONFLICT/);

  const estimate = await tools.split_composer_layer.handler({ workflow_id: 'w1', node_id: 'c1', layer_id: 'l1' }, context);
  assert.equal(estimate.estimate_usd, 0.2352);
  assert.equal(calls.some((call) => call[0] === 'split'), false, 'no paid call without max_usd');
  await assert.rejects(tools.split_composer_layer.handler({ workflow_id: 'w1', node_id: 'c1', layer_id: 'l2' }, context), /only an image layer/);
  await assert.rejects(tools.split_composer_layer.handler({ workflow_id: 'w1', node_id: 'c1', layer_id: 'zz' }, context), /COMPOSER_LAYER_NOT_FOUND/);
  const split = await tools.split_composer_layer.handler({ workflow_id: 'w1', node_id: 'c1', layer_id: 'l1', max_usd: 0.3, lang: 'en', layers: '4' }, context);
  assert.deepEqual(split.added_layers, [{ id: 'l3', name: 'Person', x: 10, y: 20, w: 30, h: 40 }]);
  assert.equal(split.cost_usd, 0.13);
  const request = calls.find((call) => call[0] === 'split')[2];
  assert.equal(request.maxUsd, 0.3);
  assert.equal(request.lang, 'en');
  assert.equal(request.layers, '4');

  const textEstimate = await tools.composer_text_to_layers.handler({ workflow_id: 'w1', node_id: 'c1', layer_id: 'l1' }, context);
  assert.equal(textEstimate.estimate_usd, 0.055);
  assert.equal(calls.some((call) => call[0] === 'text'), false);
  assert.equal(tools.composer_text_to_layers.right, 'start');
  await assert.rejects(tools.composer_text_to_layers.handler({ workflow_id: 'w1', node_id: 'c1', layer_id: 'l2' }, context), /only an image layer/);
  await assert.rejects(tools.composer_text_to_layers.handler({ workflow_id: 'w1', node_id: 'c1', layer_id: 'missing' }, context), /COMPOSER_LAYER_NOT_FOUND/);
  const textAnswer = await tools.composer_text_to_layers.handler({ workflow_id: 'w1', node_id: 'c1', layer_id: 'l1', max_usd: 0.1, rev: 7, resolution: '2K', lang: 'en' }, context);
  assert.equal(textAnswer.cost_usd, 0.05);
  assert.deepEqual(textAnswer.added_layers.map((layer) => layer.id), ['clean', 'txt']);
  assert.deepEqual(calls.find((call) => call[0] === 'text')[2], { nodeId: 'c1', layerId: 'l1', resolution: '2K', lang: 'en', maxUsd: 0.1, rev: 7 });
  assert.match(composerToolError(Object.assign(new Error('x'), { code: 'COMPOSER_NO_TEXT' })).message, /Detection was charged; no image edit/);

  const blend = await tools.composer_natural_finish.handler({ workflow_id: 'w1', node_id: 'c1' }, context);
  assert.deepEqual(blend.run_request, { mode: 'node', node_ids: ['blend'] });
  assert.equal(blend.created, true);

  console.log('test-mcp-composer-tools.js: ok');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
