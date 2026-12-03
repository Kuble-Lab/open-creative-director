'use strict';

// Paid nodes whose result reaches no output.result node: the plan of a run of the whole workflow marks them (entry.unused,
// totals.unusedNodes/unusedUsd) so the page asks before a forgotten connection costs money; they still run. A workflow
// without any output.result node marks nothing. The page never starts such a run through the automatic approval.
// Fake nodes, no provider calls.

const assert = require('assert/strict');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');

const { createRegistry } = require('../lib/nodes/registry');
const { createEventBus } = require('../lib/nodes/events');
const { createWorkflowsStore } = require('../lib/nodes/workflows-store');
const { createEngine, unusedPaidNodes } = require('../lib/nodes/engine');
const { textValue } = require('../lib/nodes/types');
const runUi = require('../public/nodes/run.js');

async function main() {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'ocd-unused-paid-'));
  const bus = createEventBus();
  const registry = createRegistry();
  registry.register({
    type: 't.paid', category: 'text', inputs: [{ id: 'in', type: 'text', required: false }], outputs: [{ id: 'out', type: 'text' }],
    params: [{ id: 'x', kind: 'text', default: 'a' }], paid: true, cost: { unit: 'usd', estimate: () => 2, history: false },
    execute: async () => ({ variants: [{ out: textValue('paid') }], cost: { usd: 2 } })
  });
  registry.register({
    type: 't.free', category: 'text', inputs: [{ id: 'in', type: 'text', required: false }], outputs: [{ id: 'out', type: 'text' }],
    execute: async () => ({ variants: [{ out: textValue('free') }] })
  });
  registry.register({
    type: 'output.result', category: 'output', inputs: [{ id: 'inputs', type: 'any', required: false, multiple: true }], outputs: [],
    execute: async () => ({ variants: [{}] })
  });
  const node = (id, type) => ({ id, type, typeVersion: 1, x: 0, y: 0, params: {} });
  const edge = (id, from, to, port = 'in') => ({ id, from: { node: from, port: 'out' }, to: { node: to, port } });

  // used: a -> b -> out ; unused: c (paid, nothing behind) and d (paid) -> e (free, leads nowhere)
  const graph = {
    nodes: [node('a', 't.free'), node('b', 't.paid'), node('out', 'output.result'), node('c', 't.paid'), node('d', 't.paid'), node('e', 't.free')],
    edges: [edge('e1', 'a', 'b'), edge('e2', 'b', 'out', 'inputs'), edge('e3', 'a', 'c'), edge('e4', 'd', 'e')]
  };
  assert.deepEqual(unusedPaidNodes({ graph }, registry), [{ nodeId: 'c', with: [] }, { nodeId: 'd', with: ['e'] }]);
  assert.deepEqual(unusedPaidNodes({ graph: { ...graph, nodes: graph.nodes.filter((item) => item.id !== 'out'), edges: graph.edges.filter((item) => item.id !== 'e2') } }, registry), [],
    'without an output node every end of the graph may be wanted');

  const wfStore = createWorkflowsStore({ dir, registry, events: bus });
  const engine = createEngine({ store: wfStore, registry, events: bus, getConfig: () => ({}) });
  const run = async (workflowId, request) => engine.whenFinished(workflowId, await engine.start(workflowId, request));
  let workflowId = null;
  try {
    const { workflow } = await wfStore.createWorkflow({ name: 'unused paid', graph });
    workflowId = workflow.id;
    const plan = await engine.plan(workflow.id, { mode: 'all' });
    assert.equal(plan.nodes.c.unused, true);
    assert.equal(plan.nodes.d.unused, true);
    assert.equal(plan.nodes.b.unused, undefined);
    assert.equal(plan.totals.unusedNodes, 2);
    assert.equal(plan.totals.unusedUsd, 4);
    assert.equal(plan.totals.usd, 6, 'they are priced: they run');
    // the page: the unused steps are named, and the automatic approval does not start the run
    const info = runUi.describePlan(plan, (id) => id.toUpperCase());
    assert.deepEqual(info.unused.map((row) => row.title), ['C', 'D']);
    assert.equal(runUi.autoApproves(info, 100), false);
    assert.equal(runUi.autoApproves({ ...info, unused: [] }, 100), true);
    const record = await run(workflow.id, { mode: 'all', maxUsd: 10 });
    assert.equal(record.status, 'completed');
    assert.equal(record.nodes.c.status, 'done', 'a marked step still runs');
    // cached afterwards: nothing to warn about
    const again = await engine.plan(workflow.id, { mode: 'all' });
    assert.equal(again.totals.unusedNodes, undefined);
    assert.equal(runUi.describePlan(again).unused.length, 0);
  } finally {
    if (workflowId) await wfStore.deleteWorkflow(workflowId).catch(() => {});
    await fsp.rm(dir, { recursive: true, force: true });
  }
  console.log('test-nodes-unused-paid.js: ok');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
