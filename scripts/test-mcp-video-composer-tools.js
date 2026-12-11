'use strict';

// No providers or render nodes: operations and tool responses use a fake run service.
// Its save gate uses the app's lock comparison; input discovery also exercises the
// real read service with a fake store, including selected results and media lists.
const assert = require('node:assert/strict');
const { createVideoComposerTools, applyVideoComposerOps } = require('../lib/mcp/video-composer-tools');
const { ToolError, validateArguments } = require('../lib/mcp/tools');
const locks = require('../lib/nodes/node-locks');
const model = require('../public/nodes/video-composer-model');

async function main() {
  const base = { layers: { layers: [
    { id: 'v1', type: 'video', input: 0, start: 0, duration: 4 },
    { id: 't1', type: 'text', text: 'Hello', start: 0, duration: 3 }
  ] }, format: '9:16', duration: 'auto' };
  let out = applyVideoComposerOps(base, [
    { op: 'add_layer', layer: { id: 'ignored', type: 'audio', input: 1, duration: 9, fade_out: 1.5 }, position: 'bottom' },
    { op: 'update_layer', layer_id: 't1', set: { id: 'wrong', type: 'image', text: 'New', enter: { type: 'slide-up', duration: 0.5 } } },
    { op: 'retime_layer', layer_id: 'v1', start: 3.51, duration: 4.01, trim_in: 1.02 },
    { op: 'move_layer', layer_id: 'v1', to: 'top' },
    { op: 'set_stage', format: '1:1', duration: 10.01, background: '#123abc', quality: 'high' }
  ]);
  assert.deepEqual(out.layers.map((layer) => layer.id), [out.added[0], 't1', 'v1']);
  assert.notEqual(out.added[0], 'ignored');
  assert.equal(out.layers[1].type, 'text');
  assert.equal(out.layers[1].text, 'New');
  assert.deepEqual(out.layers[1].enter, { type: 'slide-up', duration: 0.5 });
  assert.equal(out.layers[2].start, model.frame(3.51));
  assert.equal(out.layers[2].duration, model.frame(4.01));
  assert.equal(out.layers[2].trim_in, model.frame(1.02));
  assert.deepEqual(out.stage, { format: '1:1', duration: 10, background: '#123abc', quality: 'high' });
  assert.equal(out.layers[0].fade_out, 1.5);
  for (const to of ['top', 'bottom', 'up', 'down', 0, 100]) {
    out = applyVideoComposerOps(base, [{ op: 'move_layer', layer_id: 't1', to }]);
    assert.equal(out.layers.findIndex((layer) => layer.id === 't1'), ['bottom', 'down', 0].includes(to) ? 0 : 1);
  }
  out = applyVideoComposerOps(base, [{ op: 'add_layer', layer: { type: 'image', asset: 3 }, position: 1 }, { op: 'remove_layer', layer_id: 't1' }]);
  assert.equal(out.layers[1].asset, 3);
  assert.equal(base.layers.layers[1].text, 'Hello', 'operations never mutate saved params');

  for (const operations of [[], [{ op: 'bad' }], [{ op: 'add_layer', layer: { type: 'bad' } }],
    [{ op: 'update_layer', layer_id: 't1' }], [{ op: 'set_stage' }],
    [{ op: 'move_layer', layer_id: 'v1', to: 'sideways' }], [{ op: 'add_layer', layer: { type: 'shape' }, position: -1 }],
    [{ op: 'retime_layer', layer_id: 'v1' }], [{ op: 'retime_layer', layer_id: 't1', trim_in: 1 }]]) {
    assert.throws(() => applyVideoComposerOps(base, operations), ToolError);
  }
  for (const op of ['remove_layer', 'move_layer', 'update_layer', 'retime_layer']) assert.throws(() => applyVideoComposerOps(base, [{ op, layer_id: 'missing' }]), /VIDEO_COMPOSER_LAYER_NOT_FOUND.*get_video_composer/);
  for (const set of [{ start: -1 }, { start: 180 }, { duration: 181 }, { duration: 0 }, { trim_in: -1 }, { duration: Infinity }, { start: 'later' }]) assert.throws(() => applyVideoComposerOps(base, [{ op: 'retime_layer', layer_id: 'v1', ...set }]), /INVALID_REQUEST/);
  for (const stage of [{ format: '4:5' }, { duration: 181 }, { duration: 0 }, { duration: NaN }, { duration: '5' }, { background: 'red' }, { quality: 'ultra' }]) assert.throws(() => applyVideoComposerOps(base, [{ op: 'set_stage', ...stage }]), /INVALID_REQUEST/);
  assert.equal(applyVideoComposerOps(base, [{ op: 'set_stage', duration: 'auto' }]).stage.duration, 'auto');
  for (const [type, count] of [['video', 16], ['image', 16], ['audio', 8], ['text', 8], ['shape', 60]]) {
    const params = { layers: { layers: Array.from({ length: count }, (_, i) => ({ id: `l${i}`, type, duration: 1 })) } };
    assert.throws(() => applyVideoComposerOps(params, [{ op: 'add_layer', layer: { type, duration: 1 } }]), /at most/);
  }
  assert.equal(applyVideoComposerOps({}, [{ op: 'add_layer', layer: { type: 'video', start: 176, duration: 4 } }]).layers[0].duration, 4);
  assert.equal(applyVideoComposerOps({}, [{ op: 'add_layer', layer: { type: 'shape', start: 180 - 1 / 30, duration: 1 / 30 } }]).layers.length, 1);

  const calls = [];
  const node = { id: 'c1', type: 'video.composer', title: 'Film', params: base };
  let failure = null, owner = true;
  const service = {
    videoComposerView: async (viewer, workflowId, nodeId) => {
      calls.push(['view', viewer, workflowId, nodeId]);
      return { workflowId, rev: 7, node, inputs: { videos: [{ value: { type: 'video', duration: 12 }, label: 'First clip' }, { value: null, label: 'Waiting clip' }], images: [], audios: [], texts: [], brand: [] } };
    },
    editWorkflow: async (viewer, workflowId, request) => {
      calls.push(['edit', viewer, workflowId, request]);
      if (failure) throw Object.assign(new Error('Not writable'), { code: failure });
      const after = { ...node, params: { ...node.params, ...request.operations[0].params } };
      if (!owner && locks.lockViolations({ nodes: [node] }, { nodes: [after] }).length) throw Object.assign(new Error('This node or layer is locked.'), { code: 'NODE_LOCKED' });
      return { workflowId, rev: 8, notes: ['Saved once'] };
    }
  };
  const tools = Object.fromEntries(createVideoComposerTools({ service: () => service }).map((tool) => [tool.name, tool]));
  const context = { viewer: { email: 'person@example.invalid' }, publicBase: 'https://example.test/app' };
  const args = { workflow_id: 'w1', node_id: 'c1', rev: 7, operations: [{ op: 'remove_layer', layer_id: 't1' }] };
  assert.equal(tools.get_video_composer.right, 'read');
  assert.equal(tools.edit_video_composer.right, 'start');
  assert.ok(validateArguments(tools.edit_video_composer.inputSchema, { ...args, rev: undefined }).length);
  const view = await tools.get_video_composer.handler(args, context);
  assert.equal(view.rev, 7);
  assert.equal(view.url, 'https://example.test/app/#w=w1');
  assert.deepEqual(view.stage, { format: '9:16', duration: 'auto', effective_duration: 4, background: '#000000', quality: 'standard' });
  assert.equal(view.layers[0].input, 0);
  assert.equal(view.layers[1].input, undefined);
  assert.deepEqual(view.inputs.videos, [{ input: 0, label: 'First clip', ready: true, duration: 12 }, { input: 1, label: 'Waiting clip', ready: false }]);
  assert.deepEqual(view.limits, { layers: 60, duration: 180, videos: 16, images: 16, audios: 8, texts: 8, fps: 30 });
  assert.match(view.next, /run_workflow.*mode node.*render node/);
  const edited = await tools.edit_video_composer.handler(args, context);
  assert.equal(edited.rev, 8);
  assert.equal(edited.effective_duration, 4);
  assert.deepEqual(edited.layers.map((layer) => layer.id), ['v1']);
  assert.deepEqual(edited.added_layers, []);
  assert.deepEqual(edited.notes, ['Saved once']);
  const added = await tools.edit_video_composer.handler({ ...args, operations: [{ op: 'add_layer', layer: { type: 'image', duration: 8 } }] }, context);
  assert.equal(added.added_layers.length, 1);
  assert.equal(added.layers.at(-1).id, added.added_layers[0]);
  assert.equal(added.effective_duration, 8);
  const request = calls.find((call) => call[0] === 'edit')[3];
  assert.equal(request.rev, 7);
  assert.equal(request.agent, true);
  assert.equal(request.operations.length, 1);
  assert.equal(request.operations[0].op, 'set_params');
  await tools.edit_video_composer.handler(args, { ...context, app: true });
  assert.equal(calls.at(-1)[3].agent, false);
  const saves = calls.filter((call) => call[0] === 'edit').length;
  await assert.rejects(tools.edit_video_composer.handler({ ...args, rev: 6 }, context), /REV_CONFLICT.*get_video_composer/);
  await assert.rejects(tools.edit_video_composer.handler({ ...args, operations: [...args.operations, { op: 'remove_layer', layer_id: 'missing' }] }, context), /VIDEO_COMPOSER_LAYER_NOT_FOUND/);
  assert.equal(calls.filter((call) => call[0] === 'edit').length, saves, 'conflicts and invalid batches do not save');
  for (failure of ['RUN_ACTIVE', 'REV_CONFLICT', 'LOGIN_UNCONFIRMED', 'INVALID_EDIT']) await assert.rejects(tools.edit_video_composer.handler(args, context), new RegExp(failure));
  failure = null;
  owner = false;
  node.locked = { by: 'owner' };
  await assert.rejects(tools.edit_video_composer.handler(args, context), (err) => err.message.includes(locks.AGENT_HINT));
  delete node.locked;
  const original = node.params;
  node.params = { ...base, layers: model.normalizeComposition(base.layers) };
  node.params.layers.layers[1].locked = true;
  for (const operation of [{ op: 'remove_layer', layer_id: 't1' }, { op: 'update_layer', layer_id: 't1', set: { text: 'Changed' } }, { op: 'update_layer', layer_id: 't1', set: { locked: false } }, { op: 'retime_layer', layer_id: 't1', start: 1 }]) {
    await assert.rejects(tools.edit_video_composer.handler({ ...args, operations: [operation] }, context), /NODE_LOCKED/);
  }
  owner = true;
  await tools.edit_video_composer.handler(args, context);
  node.params = original;

  // Real read service, fake store: selected variants beat input params, list order is stable.
  const { createRunService } = require('../lib/nodes/run-service');
  const wf = { id: 'w1', rev: 3, graph: { nodes: [node,
    { id: 'list', type: 'input.media_list', title: 'Clips', params: { assets: [{ type: 'video', assetId: 'a', duration: 5 }, { type: 'video', assetId: 'b', duration: 6 }] } },
    { id: 'unrun', type: 'video.generate', title: 'Pending' },
    { id: 'song', type: 'input.audio', params: { asset: { assetId: 'old' } } },
    { id: 'text', type: 'input.text', params: { text: 'Title' } }
  ], edges: [
    { from: { node: 'list', port: 'items' }, to: { node: 'c1', port: 'videos' } },
    { from: { node: 'unrun', port: 'video' }, to: { node: 'c1', port: 'videos' } },
    { from: { node: 'song', port: 'audio' }, to: { node: 'c1', port: 'audios' } },
    { from: { node: 'text', port: 'text' }, to: { node: 'c1', port: 'texts' } }
  ] } };
  const results = { nodes: { song: { selected: { entry: 'r1', variant: 1 }, history: [{ id: 'r1', variants: [{ audio: { type: 'audio', assetId: 'wrong' } }, { audio: { type: 'audio', assetId: 'selected', duration: 14 } }] }] } } };
  const real = createRunService({ engine: {}, store: { readWorkflow: async () => wf, getWorkflow: async () => ({ results }) }, sessions: { isValidId: () => true } });
  const read = await real.videoComposerView({ active: false }, 'w1', 'c1');
  assert.deepEqual(read.inputs.videos.map((entry) => entry.value?.assetId || null), ['a', 'b', null]);
  assert.equal(read.inputs.audios[0].value.assetId, 'selected');
  assert.equal(read.inputs.audios[0].value.duration, 14);
  assert.equal(read.inputs.texts[0].value.value, 'Title');
  await assert.rejects(real.videoComposerView({ active: false }, 'w1', 'missing'), (err) => err.code === 'NODE_NOT_FOUND');
  await assert.rejects(real.videoComposerView({ active: false }, 'w1', 'text'), (err) => err.code === 'INVALID_REQUEST');
  console.log('test-mcp-video-composer-tools.js: ok');
}
main().catch((err) => { console.error(err); process.exitCode = 1; });
