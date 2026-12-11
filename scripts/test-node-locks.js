'use strict';

// Node locks: pure comparisons, persisted permissions, HTTP and the agent-facing services. No provider calls.
const assert = require('node:assert/strict');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { Readable, Duplex } = require('node:stream');
const express = require('express');

const locks = require('../lib/nodes/node-locks');
const access = require('../lib/access');
const sessions = require('../lib/store');
const { createRegistry } = require('../lib/nodes/registry');
const { createEventBus } = require('../lib/nodes/events');
const { createWorkflowsStore } = require('../lib/nodes/workflows-store');
const { createRunService } = require('../lib/nodes/run-service');
const { registerNodeRoutes } = require('../lib/nodes/routes');
const { createComposerTools } = require('../lib/mcp/composer-tools');
const { createTimelineTools } = require('../lib/mcp/timeline-tools');
const { describeError: workflowToolError } = require('../lib/mcp/workflow-tools');
const { fixture: timelineFixture } = require('./support/timeline');

const OWNER = 'owner@example.com';
const SHARED = 'shared@example.com';
const ADMIN = 'admin@example.com';
const AT = '2026-12-01T12:00:00.000Z';
const LOCK = { by: OWNER, at: AT };
const clone = (value) => JSON.parse(JSON.stringify(value));
const node = (id, type = 'input.text', params = { text: 'Original' }) => ({ id, type, typeVersion: 1, params, x: 0, y: 0 });
const edge = (from, to) => ({ id: `${from}_${to}`, from: { node: from, port: 'text' }, to: { node: to, port: 'text' } });
const toolsByName = (tools) => Object.fromEntries(tools.map((tool) => [tool.name, tool]));

function testPure() {
  assert.deepEqual(locks.normalizeLock(true), { by: '', at: '' });
  assert.deepEqual(locks.normalizeLock({ by: ' owner ', at: ' now ', ignored: true }), { by: 'owner', at: 'now' });
  assert.deepEqual(locks.normalizeLock({ by: 3, at: null }), { by: '', at: '' });
  assert.deepEqual(locks.normalizeLock({ by: 'b'.repeat(201), at: 'a'.repeat(41) }), { by: 'b'.repeat(200), at: 'a'.repeat(40) });
  for (const value of [false, null, undefined, 0, 'true', []]) assert.equal(locks.normalizeLock(value), null);
  assert.equal(locks.isLocked(null), false);
  assert.equal(locks.isLocked({ locked: true }), true);
  assert.equal(locks.isLocked({ locked: false }), false);
  assert.deepEqual(locks.lockOf({ locked: LOCK }), LOCK);
  assert.equal(locks.lockOf({}), null);

  const before = { nodes: [{ ...node('locked'), title: 'Protected', locked: LOCK }, node('open')], edges: [] };
  const cases = [
    ['removed', (g) => { g.nodes.shift(); }, { kind: 'removed' }],
    ['params.text', (g) => { g.nodes[0].params.text = 'Changed'; }, { kind: 'changed', fields: ['params.text'] }],
    ['type', (g) => { g.nodes[0].type = 'input.image'; }, { kind: 'changed', fields: ['type'] }],
    ['title', (g) => { g.nodes[0].title = 'Changed'; }, { kind: 'changed', fields: ['title'] }],
    ['itemEdits', (g) => { g.nodes[0].itemEdits = { prompt: { 0: { text: 'Changed', was: 'Original' } } }; }, { kind: 'changed', fields: ['itemEdits'] }],
    ['incoming edge', (g) => { g.edges.push(edge('open', 'locked')); }, { kind: 'edges' }],
    ['outgoing edge', (g) => { g.edges.push(edge('locked', 'open')); }, { kind: 'edges' }],
    ['unlock', (g) => { delete g.nodes[0].locked; }, { kind: 'unlock' }],
    ['false unlock', (g) => { g.nodes[0].locked = false; }, { kind: 'unlock' }],
    ['null unlock', (g) => { g.nodes[0].locked = null; }, { kind: 'unlock' }],
    ['replace by', (g) => { g.nodes[0].locked.by = SHARED; }, { kind: 'unlock' }],
    ['replace at', (g) => { g.nodes[0].locked.at = 'later'; }, { kind: 'unlock' }]
  ];
  for (const [label, mutate, expected] of cases) {
    const after = clone(before);
    mutate(after);
    assert.deepEqual(locks.lockViolations(before, after), [{ nodeId: 'locked', ...expected }], label);
  }
  for (const connection of [edge('open', 'locked'), edge('locked', 'open')]) {
    assert.deepEqual(locks.lockViolations({ ...before, edges: [connection] }, before), [{ nodeId: 'locked', kind: 'edges' }], 'removed connection');
  }
  for (const [id, mutate] of [
    ['open', (g) => { g.nodes[1].locked = true; }],
    ['new', (g) => { g.nodes.push({ ...node('new'), locked: LOCK }); }]
  ]) {
    const after = clone(before);
    mutate(after);
    assert.deepEqual(locks.lockViolations(before, after), [{ nodeId: id, kind: 'lock' }]);
  }

  for (const mutate of [
    () => {},
    (g) => { g.nodes[0].x = 250; g.nodes[0].y = -30; },
    (g) => { g.nodes[1].params.text = 'Open edit'; g.nodes[1].title = 'New title'; },
    (g) => { g.nodes.push(node('new')); g.edges.push(edge('open', 'new')); },
    (g) => { g.nodes[0] = Object.fromEntries(Object.entries(g.nodes[0]).reverse()); g.nodes[0].locked = { at: AT, by: OWNER }; }
  ]) {
    const after = clone(before);
    mutate(after);
    assert.deepEqual(locks.lockViolations(before, after), []);
  }

  // App entries also protect references through marks and output switches.
  const app = { inputs: [{ node: 'locked', param: 'text', label: 'Text', marks: { node: 'locked', param: 'marks' } }],
    outputs: [{ node: 'open', port: 'text', switches: { node: 'locked', param: 'switches' } }] };
  assert.deepEqual([...locks.releasedParams(app).get('locked')].sort(), ['marks', 'switches', 'text']);
  assert.equal(locks.releasedParams(null).size, 0);
  assert.equal(locks.releasedParams({ inputs: [null, {}, { node: 'locked', param: 3 }], outputs: [null] }).size, 0);
  const fillable = clone(before);
  fillable.nodes[0].params = { text: 'Before', marks: ['old'], switches: { enabled: false }, private: 'Keep' };
  for (const [param, value] of [['text', 'After'], ['marks', ['new']], ['switches', { enabled: true }]]) {
    const after = clone(fillable);
    after.nodes[0].params[param] = value;
    assert.deepEqual(locks.lockViolations(fillable, after, { beforeApp: app }), [], `released ${param}`);
  }
  const privateEdit = clone(fillable);
  privateEdit.nodes[0].params.private = 'Changed';
  assert.deepEqual(locks.lockViolations(fillable, privateEdit, { beforeApp: app }), [{ nodeId: 'locked', kind: 'changed', fields: ['params.private'] }]);
  for (const [beforeApp, afterApp] of [
    [{}, app],
    [app, { ...app, inputs: [{ ...app.inputs[0], label: 'Changed' }] }],
    [app, { ...app, inputs: [] }],
    [app, { ...app, outputs: [{ ...app.outputs[0], label: 'Changed' }] }],
    [app, { ...app, outputs: [] }]
  ]) assert.deepEqual(locks.lockViolations(before, clone(before), { beforeApp, afterApp }), [{ nodeId: 'locked', kind: 'app' }]);
  const reorderedApp = { outputs: clone(app.outputs), inputs: [{ marks: { param: 'marks', node: 'locked' }, label: 'Text', param: 'text', node: 'locked' }] };
  assert.deepEqual(locks.lockViolations(before, clone(before), { beforeApp: app, afterApp: reorderedApp }), []);
  for (const [section, entry] of [
    ['inputs', { node: 'locked', param: 'text', label: 'Text' }],
    ['inputs', { node: 'open', param: 'text', marks: { node: 'locked', param: 'marks' } }],
    ['outputs', { node: 'locked', port: 'text', label: 'Result' }],
    ['outputs', { node: 'open', port: 'text', switches: { node: 'locked', param: 'switches' } }]
  ]) {
    const design = { [section]: [entry] };
    for (const [beforeApp, afterApp] of [
      [{}, design], [design, {}], [design, { [section]: [{ ...entry, label: 'Changed' }] }]
    ]) assert.deepEqual(locks.lockViolations(before, clone(before), { beforeApp, afterApp }), [{ nodeId: 'locked', kind: 'app' }]);
  }
  // A newly exposed input must not release a param in the same write.
  const selfReleased = clone(before);
  selfReleased.nodes[0].params.text = 'Changed';
  assert.deepEqual(locks.lockViolations(before, selfReleased, { beforeApp: {}, afterApp: app }), [
    { nodeId: 'locked', kind: 'changed', fields: ['params.text'] }, { nodeId: 'locked', kind: 'app' }
  ]);

  const layered = { nodes: [node('composer', 'image.composer', { layers: { layers: [
    { id: 'protected', type: 'text', text: 'Keep', locked: true }, { id: 'open', type: 'text', text: 'Editable' }
  ] } })], edges: [] };
  for (const [action, id, mutate] of [
    ['changed', 'protected', (g) => { g.nodes[0].params.layers.layers[0].text = 'Changed'; }],
    ['removed', 'protected', (g) => { g.nodes[0].params.layers.layers.shift(); }],
    ['removed', 'protected', (g) => { delete g.nodes[0].params.layers; }],
    ['unlock', 'protected', (g) => { g.nodes[0].params.layers.layers[0].locked = false; }],
    ['unlock', 'protected', (g) => { delete g.nodes[0].params.layers.layers[0].locked; }],
    ['lock', 'open', (g) => { g.nodes[0].params.layers.layers[1].locked = true; }],
    ['lock', 'new', (g) => { g.nodes[0].params.layers.layers.push({ id: 'new', type: 'text', locked: true }); }]
  ]) {
    const after = clone(layered);
    mutate(after);
    assert.deepEqual(locks.lockViolations(layered, after), [{ nodeId: 'composer', kind: 'layer', param: 'layers', layerId: id, action }]);
  }
  const openLayerEdit = clone(layered);
  openLayerEdit.nodes[0].params.layers.layers[1].text = 'Allowed';
  assert.deepEqual(locks.lockViolations(layered, openLayerEdit), []);
  assert.deepEqual(locks.lockViolations(layered, clone(layered)), []);

  const request = clone(before);
  request.nodes[0].locked = { by: 'forged', at: 'forged' };
  request.nodes[1].locked = true;
  request.nodes.push({ ...node('false'), locked: false }, { ...node('null'), locked: null }, node('absent'));
  const untouched = clone(request);
  const stamped = locks.stampLocks(before, request, { by: SHARED, at: AT });
  assert.deepEqual(stamped.nodes[0].locked, LOCK, 'existing identity cannot be forged');
  assert.deepEqual(stamped.nodes[1].locked, { by: SHARED, at: AT });
  for (const entry of stamped.nodes.slice(2)) assert.equal(Object.hasOwn(entry, 'locked'), false);
  assert.deepEqual(request, untouched, 'stamping does not mutate the request');
  for (const locked of [false, null]) {
    const unlocked = clone(before);
    unlocked.nodes[0].locked = locked;
    assert.equal(Object.hasOwn(locks.stampLocks(before, unlocked).nodes[0], 'locked'), false);
  }
  const prelocked = { nodes: [{ ...node('new'), locked: { by: 'forged', at: 'forged' } }], edges: [] };
  assert.deepEqual(locks.stampLocks({ nodes: [] }, prelocked, { by: OWNER, at: AT }).nodes[0].locked, LOCK);
}

async function save(store, id, actor, mutate) {
  const current = await store.readWorkflow(id);
  const graph = clone(current.graph);
  mutate(graph);
  return store.saveGraph(id, { baseRev: current.rev, graph, actor });
}

async function lockedRejection(store, id, attempt, nodeId, lockedBy = OWNER, violation = 'changed') {
  // Start the write only after taking the snapshot.
  const before = await store.readWorkflow(id);
  await assert.rejects(attempt(), (err) => {
    assert.equal(err.code, 'NODE_LOCKED');
    assert.equal(err.nodeId, nodeId);
    assert.equal(err.lockedBy, lockedBy || undefined);
    assert.equal(err.violation, violation);
    return true;
  });
  assert.deepEqual(await store.readWorkflow(id), before, 'rejected write is atomic');
}

async function testStore(store, viewers) {
  for (const shareMode of ['team', 'specific']) {
    const { workflow } = await store.createWorkflow({ owner: OWNER, graph: { nodes: [node('locked'), node('open')], edges: [] } });
    const id = workflow.id;
    await store.setSharing(id, { shareMode, sharedWith: shareMode === 'specific' ? [SHARED] : [] });
    const current = await store.readWorkflow(id);
    assert.equal(access.canUse(current, viewers.shared), true);
    assert.equal(access.canManage(current, viewers.shared), false);
    await assert.rejects(store.saveGraph(id, { baseRev: current.rev, graph: current.graph }), TypeError);
    await assert.rejects(store.saveGraph(id, { baseRev: current.rev, graph: current.graph, actor: {} }), TypeError);
    const started = Date.now();
    await save(store, id, { viewer: viewers.owner }, (g) => { g.nodes[0].locked = true; });
    const lock = (await store.readWorkflow(id)).graph.nodes[0].locked;
    assert.equal(lock.by, OWNER);
    assert.equal(new Date(lock.at).toISOString(), lock.at);
    assert.ok(Date.parse(lock.at) >= started && Date.parse(lock.at) <= Date.now());

    for (const [violation, mutate] of [
      ['changed', (g) => { g.nodes[0].params.text = 'Forbidden'; }],
      ['removed', (g) => { g.nodes.shift(); }],
      ['unlock', (g) => { delete g.nodes[0].locked; }],
      ['unlock', (g) => { g.nodes[0].locked.by = SHARED; }]
    ]) await lockedRejection(store, id, () => save(store, id, { viewer: viewers.shared }, mutate), 'locked', OWNER, violation);
    await lockedRejection(store, id, () => save(store, id, { viewer: viewers.shared }, (g) => { g.nodes[1].locked = true; }), 'open', null, 'lock');

    await save(store, id, { viewer: viewers.shared }, (g) => {
      g.nodes[0].x = 123; g.nodes[0].y = -45; g.nodes[1].params.text = 'Allowed';
    });
    const moved = await store.readWorkflow(id);
    assert.equal(moved.graph.nodes[0].x, 123);
    assert.equal(moved.graph.nodes[0].y, -45);
    assert.equal(moved.graph.nodes[1].params.text, 'Allowed');
    assert.deepEqual(moved.graph.nodes[0].locked, lock);
    await save(store, id, { viewer: viewers.owner }, (g) => {
      g.nodes[0].params.text = 'Owner edit'; g.nodes[0].locked = { by: 'forged', at: 'forged' };
    });
    assert.deepEqual((await store.readWorkflow(id)).graph.nodes[0].locked, lock);
    const copy = await store.duplicateWorkflow(id, { owner: SHARED, user: SHARED });
    assert.deepEqual((await store.readWorkflow(copy.workflow.id)).graph.nodes[0].locked, lock, 'duplicate keeps the lock');
    await save(store, copy.workflow.id, { viewer: viewers.shared }, (g) => { delete g.nodes[0].locked; });
    assert.deepEqual((await store.readWorkflow(id)).graph.nodes[0].locked, lock, 'unlocking the copy leaves the source locked');

    for (const actor of [{ system: true }, { viewer: { active: false, admin: false } }, { viewer: viewers.admin }, { viewer: viewers.owner }]) {
      await save(store, id, actor, (g) => { g.nodes[0].params.text = JSON.stringify(actor); });
      await save(store, id, actor, (g) => { delete g.nodes[0].locked; });
      assert.equal(Object.hasOwn((await store.readWorkflow(id)).graph.nodes[0], 'locked'), false);
      await save(store, id, actor, (g) => { g.nodes[0].locked = true; });
      assert.equal(locks.isLocked((await store.readWorkflow(id)).graph.nodes[0]), true);
    }
  }
}

async function testRoutes(store, registry) {
  const { workflow } = await store.createWorkflow({ owner: OWNER, graph: { nodes: [node('locked')], edges: [] } });
  await store.setSharing(workflow.id, { shareMode: 'specific', sharedWith: [SHARED] });
  await save(store, workflow.id, { viewer: access.viewerOf({ kubleUser: OWNER }) }, (g) => { g.nodes[0].locked = true; });
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { req.kubleUser = req.headers['x-test-user']; next(); });
  registerNodeRoutes(app, { store, registry, engine: { isBusy: () => false, activeRun: () => null } });
  // Real Express middleware and HTTP objects, without a listening socket (test-server-juice-preview.js).
  const put = (body, email) => new Promise((resolve, reject) => {
    const chunks = [];
    const socket = new Duplex({ read() {}, write(chunk, _encoding, done) { chunks.push(Buffer.from(chunk)); done(); } });
    const payload = Buffer.from(JSON.stringify(body));
    const req = new Readable({ autoDestroy: false, read() { this.push(payload); this.push(null); } });
    Object.assign(req, { url: `/api/workflows/${workflow.id}`, method: 'PUT', socket, connection: socket,
      httpVersionMajor: 1, httpVersionMinor: 1,
      headers: { host: 'localhost', 'content-type': 'application/json', 'content-length': String(payload.length), 'x-test-user': email } });
    const res = new http.ServerResponse(req);
    res.assignSocket(socket);
    res.on('error', (err) => { socket.destroy(); reject(err); });
    res.on('finish', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      socket.destroy();
      try { resolve({ status: res.statusCode, body: JSON.parse(raw.slice(raw.indexOf('\r\n\r\n') + 4)) }); }
      catch (err) { reject(err); }
    });
    app.handle(req, res, (err) => { socket.destroy(); reject(err || new Error('PUT route not found')); });
  });
  for (const [email, status] of [[OWNER, 200], [SHARED, 403], [ADMIN, 200]]) {
    const before = await store.readWorkflow(workflow.id);
    const graph = clone(before.graph);
    graph.nodes[0].params.text = email;
    const response = await put({ baseRev: before.rev, graph }, email);
    const { body } = response;
    assert.equal(response.status, status, JSON.stringify(body));
    if (status === 403) {
      assert.equal(body.code, 'NODE_LOCKED');
      assert.equal(body.nodeId, 'locked');
      assert.equal(body.lockedBy, OWNER);
      assert.deepEqual(await store.readWorkflow(workflow.id), before);
    } else {
      assert.equal((await store.readWorkflow(workflow.id)).graph.nodes[0].params.text, email);
      assert.equal(body.rev, before.rev + 1);
    }
  }
}

async function testServices(store, registry, viewers) {
  const { workflow } = await store.createWorkflow({ owner: OWNER, graph: { nodes: [node('locked'), node('composer', 'image.composer', {
    layers: { layers: [{ id: 'text', type: 'text', text: 'Keep', x: 0, y: 0, w: 100, h: 20 }] }
  })], edges: [] } });
  const id = workflow.id;
  await store.setSharing(id, { shareMode: 'specific', sharedWith: [SHARED] });
  const service = createRunService({ store, registry, engine: { isBusy: () => false, activeRun: () => null } });
  const edit = async (viewer, operations) => service.editWorkflow(viewer, id, { rev: (await store.readWorkflow(id)).rev, operations, agent: true });
  await edit(viewers.owner, [{ op: 'lock_node', node: 'locked' }, { op: 'lock_node', node: 'composer' }]);
  const savedLock = (await store.readWorkflow(id)).graph.nodes[0].locked;
  for (const [viewer, can_unlock] of [[viewers.owner, true], [viewers.shared, false]]) {
    const described = await service.describeGraph(viewer, id);
    assert.deepEqual(described.nodes.find((n) => n.id === 'locked').locked, { ...savedLock, can_unlock });
  }
  await lockedRejection(store, id, () => edit(viewers.shared, [{ op: 'set_params', node: 'locked', params: { text: 'Forbidden' } }]), 'locked');
  await lockedRejection(store, id, () => edit(viewers.shared, [{ op: 'unlock_node', node: 'locked' }]), 'locked', OWNER, 'unlock');
  await lockedRejection(store, id, () => edit(viewers.shared, [
    { op: 'set_params', node: 'composer', params: { background: '#ff0000' } },
    { op: 'set_params', node: 'locked', params: { text: 'Forbidden' } }
  ]), 'locked');
  assert.ok(workflowToolError(Object.assign(new Error('Protected'), { code: 'NODE_LOCKED' })).endsWith(locks.AGENT_HINT));

  const tools = toolsByName(createComposerTools({ service }));
  const before = await store.readWorkflow(id);
  await assert.rejects(tools.edit_composer.handler({ workflow_id: id, node_id: 'composer', rev: before.rev,
    operations: [{ op: 'update_layer', layer_id: 'text', set: { text: 'Forbidden' } }]
  }, { viewer: viewers.shared, publicBase: 'http://localhost', app: true }), (err) => {
    assert.match(err.message, /^NODE_LOCKED:/);
    assert.ok(err.message.endsWith(locks.AGENT_HINT));
    return true;
  });
  assert.deepEqual(await store.readWorkflow(id), before);
  await edit(viewers.owner, [{ op: 'unlock_node', node: 'locked' }]);
  assert.equal((await service.describeGraph(viewers.shared, id)).nodes.find((n) => n.id === 'locked').locked, undefined);
}

async function testTimeline(viewers) {
  const f = await timelineFixture({ complete: async () => ({ text: 'Rewritten prompt' }) });
  try {
    await f.run({ mode: 'node', nodeIds: ['make'] });
    await f.store.setSharing(f.id, { shareMode: 'specific', sharedWith: [SHARED] });
    await save(f.store, f.id, { viewer: viewers.owner }, (g) => { g.nodes.find((n) => n.id === 'make').locked = true; });
    const service = createRunService({ store: f.store, registry: f.registry, engine: f.engine, timeline: f.service });
    const tools = toolsByName(createTimelineTools({ service }));
    const before = await f.store.readWorkflow(f.id);
    const reviews = await f.store.timelineReviews.read(f.id);
    await assert.rejects(tools.timeline_clip_feedback.handler({ workflow_id: f.id, node_id: 'cut', clip_key: 'clip:0', text: 'Move closer' },
      { viewer: viewers.shared, publicBase: 'http://localhost', app: true }), (err) => {
      assert.match(err.message, /^NODE_LOCKED:/);
      assert.ok(err.message.includes('make'));
      assert.ok(err.message.endsWith(locks.AGENT_HINT));
      return true;
    });
    assert.deepEqual(await f.store.readWorkflow(f.id), before, 'feedback must not write itemEdits on the locked producer');
    assert.deepEqual(await f.store.timelineReviews.read(f.id), reviews, 'failed feedback adds no review history');
    assert.equal(f.calls.cut, 0);
    assert.equal(f.calls.down, 0);
  } finally { await f.cleanup(); }
}

async function main() {
  testPure();
  const env = { AUTH_WHOAMI_URL: 'https://whoami.invalid/me', ADMIN_EMAILS: ADMIN, SUPERADMIN_EMAILS: '', INTERNAL_EMAIL_DOMAINS: 'example.com' };
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]));
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'ocd-node-locks-'));
  Object.assign(process.env, env);
  try {
    const viewers = Object.fromEntries([['owner', OWNER], ['shared', SHARED], ['admin', ADMIN]].map(([key, email]) => [key, access.viewerOf({ kubleUser: email })]));
    assert.equal(viewers.owner.active, true);
    assert.equal(viewers.owner.admin, false);
    assert.equal(viewers.shared.admin, false);
    assert.equal(viewers.admin.admin, true);
    const registry = createRegistry();
    require('../lib/nodes/nodes-basic').registerAll(registry);
    require('../lib/nodes/nodes-composer').registerAll(registry);
    // Keep workflow data temporary; session IDs/locking are real, session persistence is unnecessary here.
    let sequence = 0;
    const store = createWorkflowsStore({ dir, registry, events: createEventBus(), sessions: {
      isValidId: sessions.isValidId, withLock: sessions.withLock,
      createSession: async () => ({ id: `session_${++sequence}` }), deleteSession: async () => {}
    } });
    await testStore(store, viewers);
    await testRoutes(store, registry);
    await testServices(store, registry, viewers);
    await testTimeline(viewers);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await fsp.rm(dir, { recursive: true, force: true });
  }
  console.log('test-node-locks.js: ok');
}

main().catch((err) => { console.error(err); process.exitCode = 1; });
