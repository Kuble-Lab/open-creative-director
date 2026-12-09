'use strict';

// The real shared MCP handlers, registry, editor and estimator; only starting the provider work is mocked.
const assert = require('assert/strict');
const fs = require('fs/promises');
const path = require('path');
const { createIsolatedApp } = require('./support/isolated-app');

async function main() {
  const iso = await createIsolatedApp({ loadServer: false, env: { FAL_KEY: 'fake-key', AUTH_WHOAMI_URL: '', PUBLIC_BASE_URL: 'https://creator.example.com', HIGGSFIELD_API_KEY: '' } });
  const fetch = global.fetch;
  global.fetch = async () => { throw new Error('Network forbidden in MCP HappyWan tests'); };
  try {
    await fs.cp(path.join(__dirname, '../docs/agent-guide'), path.join(iso.root, 'docs/agent-guide'), { recursive: true });
    const load = (name) => iso.load(`lib/${name}`);
    load('store').ensureDirs();
    const registry = load('nodes/registry').registry;
    const store = load('nodes/workflows-store').createWorkflowsStore({ registry });
    const engine = load('nodes/engine').createEngine({ registry, store, getConfig: () => ({}) });
    const service = load('nodes/run-service').createRunService({ registry, engine, store });
    const accounting = load('mcp/accounting').createAccounting();
    let uploadSession = null;
    const list = load('mcp').buildTools({ service, accounting, uploads: { peek: () => uploadSession } });
    const context = { key: { id: 'test-happy', name: 'HappyWan test', right: 'start' }, viewer: load('access').viewerOf({}) };
    const call = (name, args) => list.find((tool) => tool.name === name).handler(args, context);
    assert.equal(list.some((tool) => tool.name === 'generate_video'), false, 'MCP uses workflow nodes, no chat picker tool');
    const ids = ['video', 'reference', 'edit', 'extend'].map((mode) => `fal.happy_wan_${mode}`);
    for (const query of ['black falcon', 'happywan', 'happy wan', 'wan 4']) {
      const found = await call('list_node_types', { query });
      assert.deepEqual(found.node_types.map((node) => node.type).sort(), [...ids].sort(), query);
      for (const node of found.node_types) {
        assert.ok(node.inputs.length); assert.ok(node.outputs.some((port) => port.id === 'video'));
        assert.ok(node.outputs.some((port) => port.id === 'duration'));
      }
    }
    const detail = await call('list_node_types', { types: ids });
    for (const node of detail.node_types) {
      for (const param of ['resolution', 'audio', 'safety']) assert.ok(node.params.some((p) => p.id === param));
      if (['fal.happy_wan_video', 'fal.happy_wan_reference'].includes(node.type)) assert.ok(node.params.some((p) => p.id === 'aspect_ratio'));
      if (node.type !== 'fal.happy_wan_edit') assert.ok(node.params.some((p) => p.id === 'duration'));
    }
    const created = await call('create_workflow', { name: 'HappyWan MCP' });
    const edited = await call('edit_workflow', { workflow_id: created.workflow_id, operations: [
      { op: 'add_node', type: 'input.text', ref: 'prompt', params: { text: 'A falcon flies' } },
      { op: 'add_node', type: ids[0], ref: 'happy', params: { resolution: '480p', duration: 2, aspect_ratio: '9:16', audio: false, safety: false } },
      { op: 'set_params', node: 'happy', params: { resolution: '720p', duration: 5, aspect_ratio: '16:9', audio: true, safety: true } },
      { op: 'connect', from: { node: 'prompt', port: 'text' }, to: { node: 'happy', port: 'prompt' } }
    ] });
    assert.ok(edited.created_nodes.happy);
    const wf = await store.readWorkflow(created.workflow_id);
    const params = wf.graph.nodes.find((node) => node.id === edited.created_nodes.happy).params;
    assert.deepEqual([params.resolution, params.duration, params.aspect_ratio, params.audio, params.safety], ['720p', 5, '16:9', true, true]);
    const estimate = await call('estimate_run', { workflow_id: created.workflow_id });
    assert.equal(estimate.estimate_usd, 0.5);
    assert.equal(estimate.estimate_complete, true);
    assert.equal(estimate.agent.can_start, true, JSON.stringify(estimate));
    assert.deepEqual(estimate.unknown_price_steps, []);
    // Use the real run_workflow policy and reservation checks, but never call engine.start or a provider.
    const start = service.start;
    let started = 0;
    service.start = async (_viewer, workflowId, request) => {
      started++;
      assert.equal(request.maxUsd, 0.5);
      const view = await service.estimate(context.viewer, workflowId);
      return { ...view, runId: 'mock-happy-run', targets: [edited.created_nodes.happy] };
    };
    service.waitForRun = async () => ({ status: 'completed' });
    const run = await call('run_workflow', { workflow_id: created.workflow_id, max_usd: 0.5 });
    assert.equal(run.run_id, 'mock-happy-run'); assert.equal(started, 1);
    service.start = start;
    // Input.video reads duration from its ledger even before a source is executed: exercise both unknown and known plans.
    for (const mode of ['edit', 'extend']) {
      const draft = await call('create_workflow', { name: `HappyWan ${mode}` });
      const change = await call('edit_workflow', { workflow_id: draft.workflow_id, operations: [
        { op: 'add_node', type: 'input.video', ref: 'source' },
        { op: 'add_node', type: `fal.happy_wan_${mode}`, ref: 'happy', params: { prompt: 'Change the light', resolution: '720p', ...(mode === 'extend' ? { duration: 5 } : {}), audio: true, safety: true } },
        { op: 'connect', from: { node: 'source', port: 'video' }, to: { node: 'happy', port: 'video' } }
      ] });
      const unknown = await call('estimate_run', { workflow_id: draft.workflow_id });
      assert.ok(unknown.unknown_price_steps.some((step) => step.node_id === change.created_nodes.happy));
      const workflow = await store.readWorkflow(draft.workflow_id);
      const asset = await load('store').saveAsset(workflow.sessionId, { kind: 'video', buffer: Buffer.from('fake video'), ext: '.mp4' });
      const ledger = await load('store').readLedger(workflow.sessionId);
      ledger.find((row) => row.id === asset.id).duration = 3;
      await load('store').writeLedger(workflow.sessionId, ledger);
      uploadSession = workflow.sessionId;
      await call('edit_workflow', { workflow_id: draft.workflow_id, operations: [{ op: 'set_params', node: change.created_nodes.source, params: { asset: asset.id } }] });
      const known = await call('estimate_run', { workflow_id: draft.workflow_id });
      assert.deepEqual(known.unknown_price_steps, []);
      assert.equal(known.estimate_usd, mode === 'edit' ? 0.6 : 0.8);
    }
    const refDraft = await call('create_workflow', { name: 'HappyWan reference price' });
    const refEdit = await call('edit_workflow', { workflow_id: refDraft.workflow_id, operations: [
      { op: 'add_node', type: 'input.video', ref: 'source' },
      { op: 'add_node', type: 'fal.happy_wan_reference', ref: 'ref', params: { prompt: 'Fly', duration: 5, resolution: '720p', aspect_ratio: 'adaptive' } },
      { op: 'connect', from: { node: 'source', port: 'video' }, to: { node: 'ref', port: 'videos' } }
    ] });
    assert.ok((await call('estimate_run', { workflow_id: refDraft.workflow_id })).unknown_price_steps.some((step) => step.node_id === refEdit.created_nodes.ref));
    const sourceAsset = (await load('store').readLedger(uploadSession)).find((row) => row.duration === 3);
    await call('edit_workflow', { workflow_id: refDraft.workflow_id, operations: [{ op: 'set_params', node: refEdit.created_nodes.source, params: { asset: sourceAsset.id } }] });
    assert.equal((await call('estimate_run', { workflow_id: refDraft.workflow_id })).estimate_usd, 0.8);
    // All four types and their connections can be saved through the external-agent edit path.
    const all = await call('create_workflow', { name: 'All HappyWan modes' });
    const edit = await call('edit_workflow', { workflow_id: all.workflow_id, operations: ids.map((type, i) => ({ op: 'add_node', type, ref: `h${i}`, params: { prompt: 'Fly', resolution: '1080p', audio: false, safety: false } })) });
    assert.equal(Object.keys(edit.created_nodes).length, 4);
    const guide = await call('get_guide', { topic: 'workflow-basics' });
    assert.match(JSON.stringify(guide), /Black Falcon/);
    for (const id of ids) assert.ok(JSON.stringify(guide).includes(id));
  } finally { global.fetch = fetch; await iso.cleanup(); }
  console.log('test-mcp-happy-wan.js: ok');
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
