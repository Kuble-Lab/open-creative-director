'use strict';

// Feedback on a clip that is animated from a generated still: the still prompt is rewritten (and the still made again)
// when the feedback is about what is visible, and an edit whose upstream text changed is shown as stale.
const assert = require('assert/strict');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const sessions = require('../lib/store');
const { createRegistry } = require('../lib/nodes/registry');
const { createWorkflowsStore } = require('../lib/nodes/workflows-store');
const { createEngine } = require('../lib/nodes/engine');
const { createTimelineService, REWRITE_SCENE_SYSTEM } = require('../lib/timeline/service');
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

  try {
    await run({ mode: 'selection', nodeIds: ['anim', 'lip'] });
    let view = await service.getTimeline(id, 'cut');
    const story = view.clips[1], sung = view.clips[4];
    assert.equal(story.feedbackCapability, 'prompt');
    assert.deepEqual(story.imageSource, { nodeId: 'still', item: 1 });
    assert.equal(story.imagePrompt, 'v1 still 1 with Patric');
    assert.equal(story.prompt, 'v1 motion 1');
    assert.equal(story.feedbackStale, false);
    assert.equal(sung.feedbackCapability, 'image', 'a lipsync clip without its own prompt takes feedback on its still');
    assert.deepEqual(sung.imageSource, { nodeId: 'still', item: 1 });

    // "remove the person": the model changes the still prompt; the clip prompt stays.
    answer = '```json\n{"image_prompt": "v1 still 1, empty platform", "clip_prompt": null}\n```';
    let result = await service.feedback(viewer, id, 'cut', 'clip:1', { text: 'Patric aus dem Clip entfernen', rev: await rev() });
    assert.equal(seen.system, REWRITE_SCENE_SYSTEM);
    const input = JSON.parse(seen.prompt);
    assert.equal(input.image_prompt, 'v1 still 1 with Patric');
    assert.equal(input.clip_prompt, 'v1 motion 1');
    assert.deepEqual(input.neighbours[0], { image_prompt: 'v1 still 0 with Patric', clip_prompt: 'v1 motion 0' });
    assert.deepEqual(result.runRequest, { mode: 'items', nodeId: 'anim', items: [1] });
    assert.equal(result.imagePrompt, 'v1 still 1, empty platform');
    assert.deepEqual((await graphNode('still')).itemEdits, { prompt: { 1: { text: 'v1 still 1, empty platform', was: 'v1 still 1 with Patric' } } });
    assert.equal((await graphNode('anim')).itemEdits, undefined);
    const history = (await store.timelineReviews.read(id)).nodes.cut['clip:1'].feedback.at(-1);
    assert.deepEqual(history.image, { was: 'v1 still 1 with Patric', prompt: 'v1 still 1, empty platform' });

    calls.still.length = 0; calls.anim.length = 0;
    await run(result.runRequest);
    assert.deepEqual(calls.still, ['v1 still 1, empty platform'], 'only the changed still is made again');
    assert.deepEqual(calls.anim, ['v1 motion 1'], 'only the clip of that still is animated again');
    view = await service.getTimeline(id, 'cut');
    assert.equal(view.clips[1].asset.id, 'vid_img_v1_still_1_empty_platform_v1_motion_1');
    assert.equal(view.clips[0].asset.id, 'vid_img_v1_still_0_with_Patric_v1_motion_0');

    // Both prompts change; a lipsync clip changes only its still.
    answer = '{"image_prompt": "v1 still 2, closer", "clip_prompt": "v1 motion 2, slow push in"}';
    await service.feedback(viewer, id, 'cut', 'clip:2', { text: 'Naeher und langsamer', rev: await rev() });
    assert.equal((await graphNode('anim')).itemEdits.prompt[2].text, 'v1 motion 2, slow push in');
    assert.equal((await graphNode('still')).itemEdits.prompt[2].text, 'v1 still 2, closer');
    answer = '{"image_prompt": "v1 still 0, looking left"}';
    result = await service.feedback(viewer, id, 'cut', 'clip:3', { text: 'Blick nach links', rev: await rev() });
    assert.deepEqual(result.runRequest, { mode: 'items', nodeId: 'lip', items: [0] });
    assert.equal(JSON.parse(seen.prompt).clip_prompt, undefined, 'a clip without a prompt sends only the still prompt');
    assert.equal((await graphNode('still')).itemEdits.prompt[0].text, 'v1 still 0, looking left');

    // Unusable answers change nothing.
    for (const bad of ['not json', '{"image_prompt": null, "clip_prompt": null}', '{"image_prompt": ""}']) {
      answer = bad;
      const before = await rev();
      await assert.rejects(service.feedback(viewer, id, 'cut', 'clip:0', { text: 'x', rev: before }), { code: 'TIMELINE_BAD_ANSWER' });
      assert.equal(await rev(), before);
    }

    // The planner runs again with other texts: the edits no longer apply and the clips say so.
    const current = await store.readWorkflow(id);
    current.graph.nodes.find((entry) => entry.id === 'plan').params.token = 'v2';
    await store.saveGraph(id, { actor: { system: true }, baseRev: current.rev, graph: current.graph });
    await run({ mode: 'selection', nodeIds: ['anim', 'lip'] });
    view = await service.getTimeline(id, 'cut');
    assert.equal(view.clips[1].feedbackStale, true);
    assert.equal(view.clips[2].feedbackStale, true);
    assert.equal(view.clips[0].feedbackStale, true, 'the still of clip 0 carries the stale edit from the lipsync feedback');
    assert.equal(view.clips[1].imagePrompt, 'v2 still 1 with Patric', 'a stale edit is not applied');
    // Feedback again on the new text replaces the stale edit.
    answer = '{"image_prompt": "v2 still 1, empty platform", "clip_prompt": null}';
    await service.feedback(viewer, id, 'cut', 'clip:1', { text: 'Patric aus dem Clip entfernen', rev: await rev() });
    view = await service.getTimeline(id, 'cut');
    assert.equal(view.clips[1].imagePrompt, 'v2 still 1, empty platform');
    assert.equal((await graphNode('still')).itemEdits.prompt[1].was, 'v2 still 1 with Patric');
    assert.equal(view.clips[1].feedbackStale, false);
    // Clip 2: the model now keeps the still and changes only the motion; the stale still edit is dropped.
    answer = '{"image_prompt": null, "clip_prompt": "v2 motion 2, slow push in"}';
    await service.feedback(viewer, id, 'cut', 'clip:2', { text: 'Naeher und langsamer', rev: await rev() });
    view = await service.getTimeline(id, 'cut');
    assert.equal(view.clips[2].feedbackStale, false);
    assert.equal((await graphNode('still')).itemEdits.prompt[2], undefined);
    assert.equal((await graphNode('anim')).itemEdits.prompt[2].was, 'v2 motion 2');
  } finally { await fsp.rm(dir, { recursive: true, force: true }); }
  console.log('test-timeline-scene-feedback.js: ok');
}
main().catch((err) => { console.error(err); process.exitCode = 1; });
