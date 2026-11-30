'use strict';

// Real engine and chat storage, without an HTTP server or a provider.
const assert = require('node:assert/strict');
const path = require('node:path');
const { createIsolatedApp } = require('./support/isolated-app');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

async function main() {
  const iso = await createIsolatedApp({ loadServer: false, active: false });
  let runs;
  try {
    const store = iso.load('lib/store');
    store.ensureDirs();
    const tools = iso.load('lib/tools');
    runs = iso.load('lib/workflow-runs');
    const assetLib = iso.load('lib/nodes/assets');
    const serviceLib = iso.load('lib/nodes/run-service');
    const { createRegistry } = iso.load('lib/nodes/registry');
    const { createEventBus } = iso.load('lib/nodes/events');
    const { createWorkflowsStore } = iso.load('lib/nodes/workflows-store');
    const { createEngine } = iso.load('lib/nodes/engine');
    const registry = createRegistry();
    iso.load('lib/nodes/nodes-basic').registerAll(registry);
    let release;
    let held = null;
    let fails = false;
    registry.register({
      type: 'test.local_image', category: 'image',
      inputs: [{ id: 'image', type: 'image', required: true }], outputs: [{ id: 'image', type: 'image' }],
      execute: async (ctx) => {
        if (held) await held;
        if (fails) throw new Error('Lokaler Testfehler');
        const asset = await store.saveAsset(ctx.sessionId, { kind: 'image', ext: '.png', buffer: Buffer.concat([PNG, Buffer.from('new layout')]), prompt: 'Neuer Post' });
        return { variants: [{ image: await assetLib.valueFromAsset(ctx.sessionId, asset.id) }] };
      }
    });
    const events = createEventBus();
    const wfStore = createWorkflowsStore({ dir: path.join(iso.root, 'data', 'test-workflows'), registry, events });
    const engine = createEngine({ store: wfStore, registry, events, getConfig: () => ({}) });
    serviceLib.installRunService(serviceLib.createRunService({ engine, store: wfStore, registry }));
    const node = (id, type, params = {}) => ({ id, type, typeVersion: 1, x: 0, y: 0, params });
    const edge = (id, from, port, to) => ({ id, from: { node: from, port }, to: { node: to, port: to === 'g' ? 'image' : 'inputs' } });
    const makeWorkflow = async () => (await wfStore.createWorkflow({ name: 'Layout', graph: {
      nodes: [node('i', 'input.image'), node('g', 'test.local_image'), node('old', 'output.result', { label: 'Original' }), node('new', 'output.result', { label: 'Post' })],
      edges: [edge('ig', 'i', 'image', 'g'), edge('io', 'i', 'image', 'old'), edge('gn', 'g', 'image', 'new')]
    } })).workflow;
    const chat = await store.createSession();
    const original = await store.saveAsset(chat.id, { kind: 'upload', ext: '.png', buffer: PNG, prompt: 'Foto' });
    const workflow = await makeWorkflow();
    const call = async (wf, extra = {}) => {
      const emitted = [];
      const result = await tools.executeTool({ sessionId: chat.id, config: {}, emit: (e) => emitted.push(e), ...extra }, 'run_workflow', { workflow_id: wf.id, inputs: { 'i.asset': original.id } });
      return { ...result, emitted };
    };
    const first = await call(workflow);
    assert.match(first.toolResult, /ist fertig/);
    assert.equal(first.emitted.find((e) => e.type === 'workflow_run').run.status, 'completed');
    const req = await runs.readRequest(chat.id, first.workflowRunId);
    assert.equal(req.result.assets.length, 2);
    const [post, reused] = req.result.assets;
    assert.equal(post.label, 'Post');
    assert.ok(!post.unchanged);
    assert.equal(reused.id, original.id);
    assert.equal(reused.unchanged, true);
    assert.ok(first.toolResult.indexOf(post.id) < first.toolResult.indexOf(original.id), 'new outputs first');
    assert.ok(first.toolResult.includes(`unverändert (bereits ${original.id})`));
    assert.match(first.toolResult, /bereits im Chat über deiner Antwort/);
    assert.equal((await store.readLedger(chat.id)).length, 2);

    // Persistence happens after completion. Stamp while appending, like brain.persist.
    const toolMessage = { role: 'tool', workflowRunId: first.workflowRunId, content: 'alter Status' };
    await store.mutateSession(chat.id, (s) => {
      s.messages.push(toolMessage);
      const request = runs.findRequest(s, first.workflowRunId);
      request.stamped = runs.stampMessages(s, request);
    });
    assert.equal(toolMessage.workflowRunStatus, 'completed');
    assert.deepEqual(toolMessage.assets, [{ id: post.id, kind: 'image' }]);
    assert.match(toolMessage.content, /ist fertig/);
    assert.equal((await store.readSession(chat.id)).messages.at(-1).workflowRunStatus, 'completed');

    const cached = await call(workflow);
    const cachedReq = await runs.readRequest(chat.id, cached.workflowRunId);
    assert.ok(cachedReq.result.assets.every((a) => a.unchanged));
    assert.equal((await store.readLedger(chat.id)).length, 2, 'cached outputs create no assets');
    assert.ok(cached.toolResult.includes(`unverändert (bereits ${post.id})`));

    const slowWorkflow = await makeWorkflow();
    held = new Promise((resolve) => { release = resolve; });
    const before = Date.now();
    const slow = await call(slowWorkflow, { freeWorkflowWaitMs: 25 });
    assert.ok(Date.now() - before < 2000);
    assert.match(slow.toolResult, /läuft/);
    assert.equal(slow.emitted.find((e) => e.type === 'workflow_run').run.status, 'running');
    release();
    held = null;
    assert.equal((await runs.waitForRequest(chat.id, slow.workflowRunId, { timeoutMs: 3000, pollMs: 20 })).status, 'completed');

    // Exercise the actual Director persistence path after a fast image run.
    const brain = iso.load('lib/brain');
    const or = iso.load('lib/openrouter');
    const discovery = iso.load('lib/discovery');
    discovery.brainSupportsImages = async () => false;
    discovery.videoCapabilities = async () => ({ resolutions: [], aspectRatios: [], durations: {}, frameImages: [] });
    let round = 0;
    or.chatStream = async (payload) => {
      round += 1;
      if (round === 2) {
        const message = payload.messages.find((m) => m.role === 'tool' && m.name === 'run_workflow');
        assert.match(message.content, /ist fertig/);
        assert.ok(message.content.includes(post.id));
      }
      const delta = round === 1
        ? { tool_calls: [{ index: 0, id: 'local-call', function: { name: 'run_workflow', arguments: JSON.stringify({ workflow_id: workflow.id, inputs: { 'i.asset': original.id } }) } }] }
        : { content: 'Der neue Post ist fertig.' };
      return new Response(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\ndata: [DONE]\n\n`, { status: 200 });
    };
    await brain.runTurn({ sessionId: chat.id, text: 'Zeige den Post', brainModel: 'test-brain', config: {}, emit() {} });
    assert.equal(round, 2);
    const savedTool = (await store.readSession(chat.id)).messages.filter((m) => m.name === 'run_workflow').at(-1);
    assert.equal(savedTool.workflowRunStatus, 'completed');
    assert.ok(savedTool.workflowRunId);
    assert.deepEqual(savedTool.assets, [], 'the cached post is not shown again');
    assert.match(savedTool.content, /ist fertig/);

    fails = true;
    const failed = await call(await makeWorkflow());
    assert.match(failed.toolResult, /fehlgeschlagen.*Lokaler Testfehler/);
    assert.equal(failed.emitted.find((e) => e.type === 'workflow_run').run.status, 'failed');
  } finally {
    // Watchers retry the late stamp using unref timers; keep the test alive until they finish.
    if (runs) {
      for (let i = 0; i < 80 && runs.watching(); i += 1) await sleep(200);
      assert.equal(runs.watching(), 0);
    }
    await iso.cleanup();
  }
  console.log('test-workflow-run-results.js: ok');
}
main().catch((err) => { console.error(err); process.exitCode = 1; });
