'use strict';

// Locked nodes (Modul-Sperre): the owner of a workflow (or an admin) locks a node, and everybody else may still run it, look at its
// results, choose a variant, approve clips and move it on the canvas, but not change what the node does. Pure module (no I/O):
// workflows-store.js saveGraph calls it for every write, so the editor, the agent access, the assistant and the chat all meet the
// same rule at one place.
//
// The mark is node.locked = { by, at } in the graph (absent = open). It travels with templates, duplicates and exports.
//
// lockViolations(before, after, options) compares two graphs and lists what a person who may not manage the workflow must not do:
//   removed      a locked node was deleted
//   changed      a field of a locked node changed (params, type, title, itemEdits, ...); `fields` names them
//   edges        a connection at a locked node was added or removed
//   app          an entry of the Design App (inputs, outputs) that points at a locked node was added, removed or changed
//   unlock       the lock of a node was removed or replaced
//   lock         an open node was locked
//   layer        a locked layer of a composition (Composer) was changed, removed, or its lock was switched
// Not a violation: the position of a node (x, y; sizes are not stored), and the params the owner released as inputs of the Design
// App (app.inputs, with their marks, and the switches of app.outputs, as the app stood before), so a locked template stays fillable.
// Result selection and approval live in the results of a workflow, not in its graph, and are never compared here.

const { isPlainObject, canonicalJson: canonical } = require('./types');

const LAYOUT_FIELDS = Object.freeze(['x', 'y']);
const MAX_BY = 200;
const MAX_AT = 40;

const same = (a, b) => canonical(a) === canonical(b);

// The stored form of a lock: { by, at } (strings, possibly empty), or null for an open node. `true` (the editor's request to
// lock) becomes an empty lock that the store stamps (stampLocks).
function normalizeLock(value) {
  if (value === true) return { by: '', at: '' };
  if (!isPlainObject(value)) return null;
  const text = (raw, max) => (typeof raw === 'string' ? raw.trim().slice(0, max) : '');
  return { by: text(value.by, MAX_BY), at: text(value.at, MAX_AT) };
}

const isLocked = (node) => Boolean(node && normalizeLock(node.locked));
const nodesOf = (graph) => (isPlainObject(graph) && Array.isArray(graph.nodes) ? graph.nodes.filter(isPlainObject) : []);
const edgesOf = (graph) => (isPlainObject(graph) && Array.isArray(graph.edges) ? graph.edges.filter(isPlainObject) : []);
const edgeKey = (edge) => `${edge.from?.node}.${edge.from?.port}>${edge.to?.node}.${edge.to?.port}`;

// The params of each node that the Design App lets people fill (inputs with their marks, the switches of outputs).
function releasedParams(app) {
  const released = new Map();
  const add = (ref) => {
    if (!isPlainObject(ref) || typeof ref.node !== 'string' || typeof ref.param !== 'string') return;
    if (!released.has(ref.node)) released.set(ref.node, new Set());
    released.get(ref.node).add(ref.param);
  };
  if (!isPlainObject(app)) return released;
  for (const entry of Array.isArray(app.inputs) ? app.inputs : []) {
    add(entry);
    if (isPlainObject(entry)) add(entry.marks);
  }
  for (const entry of Array.isArray(app.outputs) ? app.outputs : []) if (isPlainObject(entry)) add(entry.switches);
  return released;
}

// The entries of the Design App that point at one node (an input or output of it, marks or switches kept there), as text.
function appEntriesFor(app, nodeId) {
  if (!isPlainObject(app)) return [];
  const touches = (entry) => isPlainObject(entry) && (entry.node === nodeId || entry.marks?.node === nodeId || entry.switches?.node === nodeId);
  return [
    ...(Array.isArray(app.inputs) ? app.inputs : []).filter(touches).map((entry) => `in:${canonical(entry)}`),
    ...(Array.isArray(app.outputs) ? app.outputs : []).filter(touches).map((entry) => `out:${canonical(entry)}`)
  ].sort();
}

// The content of a node that a lock protects: everything but its place on the canvas, its lock and the released params.
function guardedContent(node, released) {
  const content = {};
  for (const [key, value] of Object.entries(node)) {
    if (LAYOUT_FIELDS.includes(key) || key === 'locked') continue;
    content[key] = value;
  }
  if (isPlainObject(node.params) && released && released.size) {
    content.params = Object.fromEntries(Object.entries(node.params).filter(([key]) => !released.has(key)));
  }
  return content;
}

function changedFields(before, after, released) {
  const a = guardedContent(before, released);
  const b = guardedContent(after, released);
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  const fields = [];
  for (const key of keys) {
    if (key === 'params' && isPlainObject(a.params) && isPlainObject(b.params)) {
      const ids = new Set([...Object.keys(a.params), ...Object.keys(b.params)]);
      for (const id of ids) if (!same(a.params[id], b.params[id])) fields.push(`params.${id}`);
    } else if (!same(a[key], b[key])) {
      fields.push(key);
    }
  }
  return fields.sort();
}

// The layer lists of a node: every param whose value is a composition ({ layers: [...] }), as the Composer stores it.
function compositionsOf(node) {
  const found = new Map();
  if (!isPlainObject(node?.params)) return found;
  for (const [id, value] of Object.entries(node.params)) {
    if (isPlainObject(value) && Array.isArray(value.layers)) found.set(id, value.layers.filter(isPlainObject));
  }
  return found;
}

// Locked layers of an open node: they must stay as they are (and keep their lock); an open layer must not be locked.
function layerViolations(beforeNode, afterNode) {
  const out = [];
  const beforeComps = compositionsOf(beforeNode);
  const afterComps = compositionsOf(afterNode);
  for (const [param, layers] of afterComps) {
    const previous = new Map((beforeComps.get(param) || []).map((layer) => [layer.id, layer]));
    for (const layer of layers) {
      const old = previous.get(layer.id);
      if (layer.locked === true && !(old && old.locked === true)) out.push({ param, layerId: layer.id, action: 'lock' });
    }
  }
  for (const [param, layers] of beforeComps) {
    const next = new Map((afterComps.get(param) || []).map((layer) => [layer.id, layer]));
    for (const layer of layers) {
      if (layer.locked !== true) continue;
      const now = next.get(layer.id);
      if (!now) out.push({ param, layerId: layer.id, action: 'removed' });
      else if (now.locked !== true) out.push({ param, layerId: layer.id, action: 'unlock' });
      else if (!same(layer, now)) out.push({ param, layerId: layer.id, action: 'changed' });
    }
  }
  return out;
}

// What `after` changes that a person who may not manage the workflow must not change. `beforeApp` is the Design App as it was
// stored (its released params stay fillable), `afterApp` the one that is saved (undefined: unchanged).
function lockViolations(before, after, { beforeApp, afterApp } = {}) {
  const violations = [];
  const beforeNodes = new Map(nodesOf(before).map((node) => [node.id, node]));
  const afterNodes = new Map(nodesOf(after).map((node) => [node.id, node]));
  const released = releasedParams(beforeApp);
  const nextApp = afterApp === undefined ? beforeApp : afterApp;

  for (const [id, node] of beforeNodes) {
    const now = afterNodes.get(id);
    if (!isLocked(node)) {
      if (now && isLocked(now)) violations.push({ nodeId: id, kind: 'lock' });
      if (now) for (const layer of layerViolations(node, now)) violations.push({ nodeId: id, kind: 'layer', ...layer });
      continue;
    }
    if (!now) {
      violations.push({ nodeId: id, kind: 'removed' });
      continue;
    }
    if (!isLocked(now) || !same(normalizeLock(now.locked), normalizeLock(node.locked))) violations.push({ nodeId: id, kind: 'unlock' });
    const fields = changedFields(node, now, released.get(id));
    if (fields.length) violations.push({ nodeId: id, kind: 'changed', fields });
    if (!same(appEntriesFor(beforeApp, id), appEntriesFor(nextApp, id))) violations.push({ nodeId: id, kind: 'app' });
  }
  // a node added already locked (by somebody who may not lock)
  for (const [id, node] of afterNodes) if (!beforeNodes.has(id) && isLocked(node)) violations.push({ nodeId: id, kind: 'lock' });

  // connections at a locked node (as it was before)
  const lockedIds = new Set([...beforeNodes.values()].filter(isLocked).map((node) => node.id));
  if (lockedIds.size) {
    const touching = (graph) => new Map(edgesOf(graph)
      .filter((edge) => lockedIds.has(edge.from?.node) || lockedIds.has(edge.to?.node))
      .map((edge) => [edgeKey(edge), edge]));
    const a = touching(before);
    const b = touching(after);
    const reported = new Set();
    for (const [key, edge] of [...a, ...b]) {
      if (a.has(key) && b.has(key)) continue;
      const nodeId = lockedIds.has(edge.to?.node) ? edge.to.node : edge.from.node;
      if (reported.has(nodeId)) continue;
      reported.add(nodeId);
      violations.push({ nodeId, kind: 'edges' });
    }
  }
  return violations;
}

// The locks as they are stored after a permitted save: an existing lock keeps who set it and when (a client cannot rewrite it),
// a new one gets the person and the time of this save. Returns a new graph; nodes without a change are kept as they are.
function stampLocks(before, after, { by = '', at = new Date().toISOString() } = {}) {
  const previous = new Map(nodesOf(before).map((node) => [node.id, normalizeLock(node.locked)]));
  const nodes = (Array.isArray(after?.nodes) ? after.nodes : []).map((node) => {
    if (!isPlainObject(node)) return node;
    const lock = normalizeLock(node.locked);
    if (!lock) {
      if (node.locked === undefined) return node;
      const { locked, ...rest } = node;
      return rest;
    }
    const old = previous.get(node.id);
    return { ...node, locked: old || { by: String(by || '').slice(0, MAX_BY), at } };
  });
  return { ...after, nodes };
}

// The lock of a node for a reader: null, or { by, at }.
const lockOf = (node) => normalizeLock(node?.locked);

// What an agent is told with NODE_LOCKED (after the message of the error), the same in every tool.
const AGENT_HINT = 'Nothing was changed. The node can still be run, and its results chosen and approved. Ask the owner of the workflow to unlock it, ' +
  'or duplicate the workflow (duplicate_workflow): the copy belongs to you and you can unlock its nodes.';

module.exports = { AGENT_HINT, lockViolations, stampLocks, normalizeLock, lockOf, isLocked, releasedParams, LAYOUT_FIELDS };
