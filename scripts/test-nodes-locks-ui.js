'use strict';

// Pure policy checks plus the real editor in Chrome: no provider calls or production data.
const assert = require('node:assert/strict');
const graph = require('../public/nodes/graph');
const { createHistory } = require('../public/nodes/history');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const { loadPage, FakeNode } = require('./support/fake-dom');

const viewer = { canManage: false };
const node = (id, extra = {}) => ({ id, type: 'input.text', x: 0, y: 0, params: { text: 'original' }, ...extra });
const lock = { by: 'owner@example.test', at: '2026-12-11T12:00:00Z' };
const before = { ...graph.emptyGraph(), nodes: [node('locked', { locked: lock }), node('open')] };
const change = (patch) => ({ ...before, nodes: [{ ...before.nodes[0], ...patch }, before.nodes[1]] });

assert.equal(graph.locks.canManage({}), true, 'local mode may manage');
assert.equal(graph.locks.isLockedFor(before.nodes[0], viewer), true);
assert.equal(graph.locks.lockViolation(before, change({ x: 80, y: -10 }), viewer), null, 'moving is allowed');
for (const patch of [{ params: { text: 'changed' } }, { title: 'renamed' }, { type: 'input.prompt' }, { locked: undefined }, { itemEdits: { text: [] } }]) {
  assert.equal(graph.locks.lockViolation(before, change(patch), viewer)?.id, 'locked');
  assert.equal(graph.locks.lockViolation(before, change(patch), {}), null, 'owner may change locked nodes');
}
assert.equal(graph.locks.lockViolation(before, { ...before, nodes: [before.nodes[1]] }, viewer)?.id, 'locked');
const edge = { id: 'edge', from: { node: 'locked', port: 'text' }, to: { node: 'open', port: 'text' } };
assert.equal(graph.locks.lockViolation(before, { ...before, edges: [edge] }, viewer)?.id, 'locked');
assert.equal(graph.locks.lockViolation({ ...before, edges: [edge] }, before, viewer)?.id, 'locked');
assert.equal(graph.locks.edgeTouchesLock(before, edge, viewer), true);
assert.equal(graph.locks.lockViolation(before, { ...before, nodes: [...before.nodes, node('new', { locked: true })] }, viewer)?.id, 'new');
const layers = [{ id: 'fixed', locked: true, x: 0 }, { id: 'free', locked: false, x: 0 }];
assert.equal(graph.locks.layersChanged(layers, [layers[0], { ...layers[1], x: 10 }]), false);
for (const next of [[layers[1], layers[0]], [layers[1]], [{ ...layers[0], x: 1 }, layers[1]], [{ ...layers[0], locked: false }, layers[1]]]) {
  assert.equal(graph.locks.layersChanged(layers, next), true, 'properties, order, deletion and lock are protected');
}
const composed = node('composer', { params: { layers: { layers } } });
const compGraph = { ...before, nodes: [composed] };
assert.equal(graph.locks.lockViolation(compGraph, { ...compGraph, nodes: [{ ...composed, params: { layers: { layers: [layers[1]] } } }] }, viewer)?.id, 'composer');
const clip = graph.copySelection(before, { nodes: ['locked'] });
assert.equal(clip.nodes[0].locked, undefined);
clip.nodes[0].locked = lock; // A clipboard saved by an older tab is stripped at paste too.
const pasted = graph.paste(before, clip, { x: 100, y: 100 });
assert.equal(pasted.graph.nodes[2].locked, undefined);
assert.equal(before.nodes[0].locked, lock, 'copy does not mutate the source');
const h = createHistory();
h.reset(graph.content(before));
h.commit(graph.content(change({ title: 'owner edit' })));
const index = h.position;
assert.equal(h.undo((candidate) => !graph.locks.lockViolation(change({ title: 'owner edit' }), candidate, viewer)), null);
assert.equal(h.position, index, 'blocked undo keeps the cursor');
assert(h.undo());
assert.equal(h.redo(() => false), null);
assert.equal(h.position, 0, 'blocked redo keeps the cursor');

// Exercise real card and inspector builders without a network or browser runtime.
const page = loadPage('en', { scripts: ['node-ui', 'inspector'] });
const { OCD, document, window } = page;
const reg = graph.indexRegistry({ nodeTypes: [{ type: 'input.text', category: 'input', available: true,
  inputs: [], outputs: [{ id: 'text', type: 'text' }], params: [{ id: 'text', kind: 'text', inline: true, default: '' }] }] });
const cardCtx = { reg, workflow: viewer };
const card = OCD.ui.createCard(before.nodes[0], cardCtx);
OCD.ui.updateCard(card, before.nodes[0], new Map(), cardCtx);
assert.equal(card.refs.lockMark.classList.contains('hidden'), false);
assert.match(card.refs.lockMark.title, /owner@example.test/);
assert.equal(card.refs.params.querySelector('input').disabled, true);
cardCtx.workflow = {};
OCD.ui.updateCard(card, before.nodes[0], new Map(), cardCtx);
assert.notEqual(card.refs.params.querySelector('input').disabled, true, 'owner gets editable controls after rights change');
cardCtx.workflow = viewer;
OCD.ui.updateCard(card, before.nodes[0], new Map(), cardCtx);
const host = new FakeNode('div');
const inspector = OCD.inspector.createInspector({ host, getReg: () => reg, callbacks: {} });
const selection = { nodes: new Set(['locked']), notes: new Set(), groups: new Set(), edge: null };
inspector.render({ graph: before, workflow: viewer, selection });
assert.equal(host.querySelector('.nv-insp-title').disabled, true);
assert.equal(host.querySelector('.nv-insp-fields').querySelector('input').disabled, true);
assert.equal(host.querySelector('.nv-insp-lock').hasAttribute('disabled'), true);
assert(host.querySelector('.nv-lock-notice'));
inspector.render({ graph: before, workflow: {}, selection });
assert.equal(host.querySelector('.nv-insp-title').disabled, false, 'owner may edit a locked node');

// Exercise deletion and the central guard through the real main modules with inert timers/UI.
OCD.history = { createHistory };
OCD.archiveUi = {};
const context = vm.createContext({ window, document, console, setTimeout: () => 1, clearTimeout() {} });
const read = (file) => fs.readFileSync(path.join(__dirname, '../public/nodes', file), 'utf8');
vm.runInContext(read('main-state.js'), context);
const runtime = OCD.main;
const noop = () => {};
const notices = [];
OCD.ui.toast = (text) => notices.push(text);
Object.assign(runtime, { pruneApp: noop, scheduleAppMarks: noop, updateStart: noop, currentApp: () => null,
  handleAccessLost: noop, loadWorkflow: noop });
runtime.canvas = { render: noop, setSelection: (next) => {
  runtime.state.selection = { nodes: new Set(next.nodes), notes: new Set(next.notes), groups: new Set(next.groups), edge: next.edge };
} };
vm.runInContext(read('main-editing.js'), context);
for (const connect of runtime.connect) connect();
runtime.state.workflow = viewer;
runtime.state.graph = before;
runtime.state.history.reset(graph.content(before));
runtime.state.selection = selection;
runtime.deleteSelection();
assert.deepEqual(runtime.state.graph, before, 'delete of a locked node keeps the graph');
runtime.state.selection = { ...selection, nodes: new Set(['locked', 'open']) };
runtime.deleteSelection();
assert.deepEqual(Array.from(runtime.state.graph.nodes, n => n.id), ['locked'], 'mixed deletion keeps protected nodes');
assert(notices.length >= 2, 'blocked operations explain what remains');
assert.equal(runtime.applyGraph(change({ title: 'forbidden' })), false);
// Composer properties, keyboard delete, ordering and lock buttons use the same rights.
OCD.composerModel = require('../public/nodes/composer-model');
document.documentElement.classList = new FakeNode('html').classList;
const composerKeys = [];
window.addEventListener = (name, fn) => { if (name === 'keydown') composerKeys.push(fn); };
window.removeEventListener = () => {};
vm.runInNewContext(read('stage-kit.js'), { window, document, console });
vm.runInNewContext(read('composer-ui.js'), { window, document, console, setTimeout: () => 1,
  clearTimeout() {}, requestAnimationFrame: () => 1 });
let composerNode = node('composer', { params: { layers: { layers: [
  { ...OCD.composerModel.newLayer('shape', [], { locked: true }), id: 'fixed' },
  { ...OCD.composerModel.newLayer('shape', [], { locked: false }), id: 'free' }
] } } });
let composerCommits = 0;
let composerWorkflow = viewer;
const options = { nodeId: 'composer', getNode: () => composerNode, getWorkflow: () => composerWorkflow,
  sources: () => ({}), commit: patch => { composerCommits++; composerNode.params = { ...composerNode.params, ...patch }; } };
let composer = OCD.composer.open(options);
const rowOf = id => page.root.find(el => el.dataset?.id === id && el.classList?.contains('nv-cmp-row'))[0];
rowOf('fixed').fire('click');
let props = page.root.querySelector('.nv-cmp-right');
assert(props.querySelectorAll('input, textarea, select, button').every(control => control.disabled), 'locked layer properties are disabled');
assert.equal(rowOf('fixed').getAttribute('draggable'), 'false');
assert.equal(rowOf('fixed').fire('dragstart').prevented, true);
assert(rowOf('fixed').querySelectorAll('button').every(control => control.disabled), 'eye and lock buttons are disabled');
const key = value => composerKeys.at(-1)({ key: value, target: page.root, preventDefault() {}, stopPropagation() {} });
key('Delete');
key(']');
assert.equal(composer.layers.length, 2, 'keyboard cannot delete a locked layer');
assert.equal(composer.layers[0].id, 'fixed', 'keyboard cannot reorder a locked layer');
assert.equal(composerCommits, 0);
composer.close();
composerNode = { ...composerNode, locked: lock };
composer = OCD.composer.open(options);
rowOf('free').fire('click');
props = page.root.querySelector('.nv-cmp-right');
assert(props.querySelectorAll('input, textarea, select, button').every(control => control.disabled), 'locked node makes even open layers view-only');
key('Delete');
assert.equal(composer.layers.length, 2);
assert.equal(composerCommits, 0);
composer.close();
composerWorkflow = {};
composer = OCD.composer.open(options);
assert.equal(rowOf('fixed').querySelectorAll('button')[1].disabled, false, 'owner can toggle the layer lock');
composer.close();

// A stale tab's rejected save is discarded through the normal workflow reload path.
(async () => {
  let saves = 0;
  let reloads = 0;
  runtime.dom = { banner: new FakeNode('div'), saveState: new FakeNode('span') };
  runtime.state.workflow = { id: 'workflow', canManage: false };
  runtime.state.rev = 1;
  runtime.state.dirtyContent = true;
  runtime.state.saveState = 'dirty';
  runtime.state.retryTimer = 7;
  runtime.api.saveWorkflow = async () => {
    saves++;
    throw Object.assign(new Error('locked'), { status: 403, code: 'NODE_LOCKED' });
  };
  runtime.loadWorkflow = async (id, options) => {
    reloads++;
    assert.equal(id, 'workflow');
    assert.equal(options.force, true);
    assert.equal(runtime.state.conflict.source, 'lock', 'saving stays blocked until the reload succeeds');
    runtime.state.graph = before;
    runtime.state.history.reset(graph.content(before));
    runtime.state.conflict = null;
    runtime.setSaveState('saved');
  };
  for (const connect of runtime.connect) connect();
  await assert.rejects(runtime.flushSave(), { code: 'NODE_LOCKED' });
  assert.equal(saves, 1);
  assert.equal(reloads, 1);
  assert.equal(runtime.state.saving, false);
  assert.equal(runtime.state.dirtyContent, false);
  assert.equal(runtime.state.dirtyViewport, false);
  assert.equal(runtime.state.saveState, 'saved');
  assert.equal(runtime.state.graph, before);
  assert.equal(runtime.state.history.canUndo(), false, 'rejected local edits do not survive in history');
  console.log('test-nodes-locks-ui.js: ok');
})().catch(error => { console.error(error); process.exitCode = 1; });
