'use strict';

// The timeline tools of agent access (lib/mcp/timeline-tools.js) over the run service: read the clips, approve, feedback on
// a clip and its still, stale feedback applied again; nothing runs, the run_request goes through the normal run path.
const assert = require('assert/strict');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const sessions = require('../lib/store');
const { createRegistry } = require('../lib/nodes/registry');
const { createWorkflowsStore } = require('../lib/nodes/workflows-store');
const { createEngine } = require('../lib/nodes/engine');
const { createTimelineService } = require('../lib/timeline/service');
const { createRunService } = require('../lib/nodes/run-service');
const { createTimelineTools } = require('../lib/mcp/timeline-tools');
const { ToolError } = require('../lib/mcp/tools');
const { textValue, listValue } = require('../lib/nodes/types');

async function main() {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'timeline-scene-'));
  const registry = createRegistry(), calls = { still: [], anim: [], lip: [] };
  const media = (type, id) => ({ type, sessionId: 'session', assetId: id, url: `/assets/session/${id}`, ...(type === 'video' ? { duration: 2 } : {}) });
  const slug = (text) => text.replace(/[^A-Za-z0-9]+/g, '_').slice(0, 60);
  registry.register({ type: 't.plan', category: 'text', outputs: [{ id: 'stills', type: 'text[]' }, { id: 'motion', type: 'text[]' }],
    params: [{ id: 'token', kind: 'text', default: 'v1' }],
    execute: async (_ctx, _inputs, params) => ({ variants: [{
      stills: listValue('text', [0, 1, 2].map((i) => textValue(`${params.token} still ${i} with Patric`))),
      motion: listValue('text', [0, 1, 2].map((i) => textValue(`${params.token} motion ${i}`))) }] }) });
  registry.register({ type: 't.still', category: 'image', inputs: [{ id: 'prompt', type: 'text', required: true }], outputs: [{ id: 'image', type: 'image' }],
    execute: async (_ctx, inputs) => { calls.still.push(inputs.prompt.value); return { variants: [{ image: media('image', `img_${slug(inputs.prompt.value)}`) }] }; } });
  registry.register({ type: 't.anim', category: 'video', inputs: [{ id: 'first_frame', type: 'image', required: true }, { id: 'prompt', type: 'text', required: true }],
    outputs: [{ id: 'video', type: 'video' }],
    execute: async (_ctx, inputs) => { calls.anim.push(inputs.prompt.value); return { variants: [{ video: media('video', `vid_${inputs.first_frame.assetId}_${slug(inputs.prompt.value)}`) }] }; } });
  registry.register({ type: 't.lip', category: 'video', inputs: [{ id: 'image', type: 'image', required: true }], outputs: [{ id: 'video', type: 'video' }],
    execute: async (_ctx, inputs) => { calls.lip.push(inputs.image.assetId); return { variants: [{ video: media('video', `lip_${inputs.image.assetId}`) }] }; } });
  registry.register({ type: 't.cut', category: 'video', inputs: [{ id: 'clips', type: 'video', multiple: true, required: true }], outputs: [{ id: 'video', type: 'video' }],
    timeline: ({ inputs }) => inputs.clips ? { duration: inputs.clips.items.length * 2, audio: null, clips: inputs.clips.items.map((_item, index) => ({
      key: `clip:${index}`, start: index * 2, duration: 2, kind: index < 3 ? 'story' : 'performance', label: '', text: `Line ${index}`, port: 'clips', item: index, lipsync: false })) } : null,
    execute: async () => ({ variants: [{ video: media('video', 'film') }] }) });

  let seq = 0;
  const store = createWorkflowsStore({ dir, registry, sessions: {
    isValidId: sessions.isValidId, withLock: sessions.withLock, createSession: async () => ({ id: `session_${++seq}` }), deleteSession: async () => {}
  } });
  let answer = null, seen = null, engine;
  const service = createTimelineService({ store, registry, resolveAsset: async (value) => value,
    complete: async (options) => { seen = options; return { text: answer }; },
    runEngine: { isBusy: (id) => engine.isBusy(id), activeRun: (id) => engine.activeRun(id) } });
  engine = createEngine({ store, registry, checkTimelineReview: service.checkReview });
  const node = (id, type) => ({ id, type, params: {}, x: 0, y: 0 });
  const edge = (from, out, to, input) => ({ id: `e${++seq}`, from: { node: from, port: out }, to: { node: to, port: input } });
  const { workflow } = await store.createWorkflow({ name: 'Scene feedback', owner: 'owner@example.com', graph: {
    nodes: [node('plan', 't.plan'), node('still', 't.still'), node('anim', 't.anim'), node('lip', 't.lip'), node('cut', 't.cut')],
    edges: [edge('plan', 'stills', 'still', 'prompt'), edge('still', 'image', 'anim', 'first_frame'), edge('plan', 'motion', 'anim', 'prompt'),
      edge('still', 'image', 'lip', 'image'), edge('anim', 'video', 'cut', 'clips'), edge('lip', 'video', 'cut', 'clips')] } });
  const id = workflow.id, viewer = { active: false };
  const rev = async () => (await store.readWorkflow(id)).rev;
  const graphNode = async (nodeId) => (await store.readWorkflow(id)).graph.nodes.find((entry) => entry.id === nodeId);
  async function run(request) {
    const runId = await engine.start(id, request);
    const record = await engine.whenFinished(id, runId);
    assert.equal(record.status, 'completed', JSON.stringify(record.errors || record));
    return record;
  }

  const runService = createRunService({ engine, store, registry, timeline: service, sessions: { ...sessions, isValidId: () => true } });
  const tools = Object.fromEntries(createTimelineTools({ service: runService, fileLinks: { sign: ({ sessionId, file }) => ({ token: `${sessionId}.${file}`, expiresAt: 'later' }) } }).map((tool) => [tool.name, tool]));
  const context = { viewer, publicBase: 'https://cd.example.com', key: { id: 'k1' } };
  const call = (name, args) => tools[name].handler(args, context);
  try {
    await run({ mode: 'selection', nodeIds: ['anim', 'lip'] });
    let answer1 = await call('get_timeline', { workflow_id: id });
    assert.deepEqual(answer1.nodes.map((entry) => [entry.node_id, entry.clips]), [['cut', 6]]);
    assert.equal(answer1.url, `https://cd.example.com/#w=${id}`);
    let view = await call('get_timeline', { workflow_id: id, node_id: 'cut', include_links: true });
    assert.equal(view.counts.total, 6);
    assert.equal(view.clips[1].feedback_capability, 'prompt');
    assert.deepEqual(view.clips[1].still, { node_id: 'still', item: 1 });
    assert.equal(view.clips[4].feedback_capability, 'image');
    assert.equal(view.clips[1].prompt, undefined, 'prompts only on request');
    assert.match(view.clips[0].asset.url, /^https:\/\/cd\.example\.com\/mcp\/files\//);
    const one = await call('get_timeline', { workflow_id: id, node_id: 'cut', clip_key: 'clip:1' });
    assert.equal(one.clips.length, 1);
    assert.equal(one.clips[0].still_prompt, 'v1 still 1 with Patric');
    await assert.rejects(call('get_timeline', { workflow_id: id, node_id: 'cut', clip_key: 'nope' }), /TIMELINE_CLIP_NOT_FOUND/);
    await assert.rejects(call('get_timeline', { workflow_id: id, node_id: 'still' }), /TIMELINE_UNAVAILABLE/);

    // approve by kind and by key, reopen
    let reviewed = await call('review_timeline_clips', { workflow_id: id, node_id: 'cut', status: 'approved', kind: 'story' });
    assert.equal(reviewed.counts.approved, 3);
    reviewed = await call('review_timeline_clips', { workflow_id: id, node_id: 'cut', status: 'open', clip_keys: ['clip:0'] });
    assert.equal(reviewed.counts.approved, 2);
    await assert.rejects(call('review_timeline_clips', { workflow_id: id, node_id: 'cut', status: 'open' }), ToolError);

    // feedback on the still; the run request works with the normal run path
    answer = '{"image_prompt": "v1 still 1, empty platform", "clip_prompt": null}';
    const fed = await call('timeline_clip_feedback', { workflow_id: id, node_id: 'cut', clip_key: 'clip:1', text: 'Patric entfernen' });
    assert.equal(fed.still_prompt, 'v1 still 1, empty platform');
    assert.deepEqual(fed.run_request, { mode: 'items', node_id: 'anim', items: [1] });
    assert.match(fed.next, /estimate_run/);
    calls.still.length = 0;
    await run({ mode: fed.run_request.mode, nodeId: fed.run_request.node_id, items: fed.run_request.items });
    assert.deepEqual(calls.still, ['v1 still 1, empty platform']);
    view = await call('get_timeline', { workflow_id: id, node_id: 'cut', clip_key: 'clip:1' });
    assert.equal(view.clips[0].status, 'open', 'a clip made again is open again');
    assert.equal(view.clips[0].last_feedback.text, 'Patric entfernen');
    const reroll = await call('timeline_clip_feedback', { workflow_id: id, node_id: 'cut', clip_key: 'clip:2', text: '' });
    assert.deepEqual(reroll.run_request, { mode: 'items', node_id: 'anim', items: [2] });

    // a run in progress refuses changes
    const busy = engine.isBusy;
    engine.isBusy = () => true;
    await assert.rejects(call('timeline_clip_feedback', { workflow_id: id, node_id: 'cut', clip_key: 'clip:2', text: 'x' }), /RUN_ACTIVE/);
    engine.isBusy = busy;

    // the plan changes: stale feedback is reported and applied again in one call
    let reapplied = await call('reapply_timeline_feedback', { workflow_id: id, node_id: 'cut' });
    assert.deepEqual(reapplied.rewritten, []);
    assert.equal(reapplied.run_request, null);
    const current = await store.readWorkflow(id);
    current.graph.nodes.find((entry) => entry.id === 'plan').params.token = 'v2';
    await store.saveGraph(id, { actor: { system: true }, baseRev: current.rev, graph: current.graph });
    await run({ mode: 'selection', nodeIds: ['anim', 'lip'] });
    view = await call('get_timeline', { workflow_id: id, node_id: 'cut' });
    assert.equal(view.counts.stale_feedback, 2, 'the lipsync clip on the same still is stale too');
    assert.ok(view.note);
    answer = '{"image_prompt": "v2 still 1, empty platform", "clip_prompt": null}';
    reapplied = await call('reapply_timeline_feedback', { workflow_id: id, node_id: 'cut' });
    assert.deepEqual(reapplied.rewritten.map((entry) => [entry.clip_key, entry.feedback, entry.still_prompt]), [['clip:1', 'Patric entfernen', 'v2 still 1, empty platform']]);
    assert.deepEqual(reapplied.run_request, { mode: 'selection', node_ids: ['anim'] });
    calls.still.length = 0;
    await run({ mode: 'selection', nodeIds: reapplied.run_request.node_ids });
    assert.deepEqual(calls.still, ['v2 still 1, empty platform'], 'only the changed still is made again');
    view = await call('get_timeline', { workflow_id: id, node_id: 'cut' });
    assert.equal(view.counts.stale_feedback, 0);
  } finally { await fsp.rm(dir, { recursive: true, force: true }); }
  console.log('test-mcp-timeline-tools.js: ok');
}
main().catch((err) => { console.error(err); process.exitCode = 1; });
