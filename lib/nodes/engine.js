'use strict';

const { paramFallback, emptyFallback } = require('./input-fallback');
const { applyItemEdits } = require('../../public/nodes/item-edits');

// Workflow execution engine (SPEC §9): validation, plan (dirty propagation + cost preview),
// topological scheduling with a bounded pool, hash-based caching, lists (implicit map),
// error/skip propagation, cancel and per-workflow event emission.
//
// The engine knows nothing about HTTP or providers: node executors do the work through the
// context they receive (see buildContext), results are persisted through the workflows store.

const { renderStatus } = require('./render-status');
const typesLib = require('./types');
const jobsLib = require('./jobs');
const assetsLib = require('./assets');
const nodeRegistry = require('./registry');
const { costCount } = require('./cost-history');
const eventsLib = require('./events');
const workflowsStore = require('./workflows-store');
const access = require('../access');
const budget = require('../budget');
const languageLib = require('../language-detect');

const { isPlainObject, listValue, numberValue, textValue, parseType, adaptValue, isValue, fingerprint, canonicalJson, sha256Hex } = typesLib;
const { topoSort, ancestorsOf } = workflowsStore;

const MODES = ['all', 'node', 'selection', 'items'];
const CACHE_EXCLUDED_PARAMS = ['label', 'title'];
const MAX_LIST_ITEMS = 120;

function envInt(name, fallback) {
  const value = Number.parseInt(process.env[name], 10);
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

function resolveLimits(overrides = {}) {
  return {
    parallel: envInt('NODES_MAX_PARALLEL', 3),
    maxActiveRuns: envInt('NODES_MAX_ACTIVE_RUNS', 4),
    maxListItems: MAX_LIST_ITEMS,
    syncTimeoutMs: 12 * 60 * 1000,
    asyncTimeoutMs: 30 * 60 * 1000,
    jobPollMs: jobsLib.DEFAULT_INTERVAL_MS,
    // how often a node that waits for a render looks up the place of its film in the queue (WP54)
    queuePollMs: 3000,
    localJobs: 2,
    maxRunsKept: 50,
    prepareTimeoutMs: 10 * 1000,
    ...overrides
  };
}

// The values an error with a stable code hands to the translated text (err.data, e.g. the suggestion of a refused music
// prompt): flat, strings and numbers only, so the run record stays small.
function errorData(err) {
  if (!isPlainObject(err?.data)) return undefined;
  const out = {};
  for (const [key, value] of Object.entries(err.data)) {
    if (typeof value === 'string') out[key] = value.slice(0, 8000);
    else if (typeof value === 'number' || typeof value === 'boolean') out[key] = value;
  }
  return Object.keys(out).length ? out : undefined;
}

function engineError(code, message, extra = {}) {
  const err = new Error(message);
  err.code = code;
  Object.assign(err, extra);
  return err;
}

// Higgsfield nodes need a separate access rule and, for participants, a USD credit conversion rate.
const isRestrictedDef = nodeRegistry.isRestricted;

/* ---------- semaphore ---------- */

// FIFO counting semaphore; acquire() rejects with an AbortError when the signal fires while waiting.
function createSemaphore(max) {
  let active = 0;
  const waiters = [];

  function acquire(signal) {
    if (signal?.aborted) return Promise.reject(jobsLib.abortError());
    if (active < max) {
      active += 1;
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const waiter = {
        resolve() {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        }
      };
      function onAbort() {
        const index = waiters.indexOf(waiter);
        if (index >= 0) waiters.splice(index, 1);
        reject(jobsLib.abortError());
      }
      waiters.push(waiter);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  function release() {
    active -= 1;
    while (waiters.length && active < max) {
      active += 1;
      waiters.shift().resolve();
    }
  }

  return { acquire, release, get active() { return active; }, get waiting() { return waiters.length; }, max };
}

// A held slot that can be handed back while an executor only waits for a provider job.
async function acquireSlot(semaphore, signal) {
  await semaphore.acquire(signal);
  let held = true;
  let pending = null;
  return {
    get held() {
      return held;
    },
    release() {
      if (held) {
        held = false;
        semaphore.release();
      }
    },
    // Several waits of one execution (a node that waits for the jobs of its parts at the same time) may hand the slot back together
    // and ask for it together: one permit is taken for all of them, never one per wait (the others would never be given back).
    async reacquire(reacquireSignal) {
      if (held) return;
      if (!pending) {
        pending = semaphore.acquire(reacquireSignal).then(
          () => {
            held = true;
            pending = null;
          },
          (err) => {
            pending = null;
            throw err;
          }
        );
      }
      await pending;
    }
  };
}

/* ---------- params, ports, validation ---------- */

function isBlank(value) {
  return value === null || value === undefined || (typeof value === 'string' && value.trim() === '');
}

// Saved params overlaid with run overrides, coerced to the declared kinds, defaults applied.
function effectiveParams(registry, def, node, overrides) {
  const merged = { ...(node.params || {}), ...(overrides?.[node.id] || {}) };
  const params = registry.normalizeParams(def, merged);
  for (const param of def.params || []) if (param.omitWhenAbsent && params[param.id] === undefined) params[param.id] = param.default;
  return params;
}

// The params that make the cache key (SPEC §9.3): all but the UI-only ones. A param that was added to a node type after nodes of it were saved can
// say `cacheOmitDefault: true`: while it holds its default it is left out, so the keys of the saved nodes (which get the default) stay byte for byte
// what they were and a deploy makes no paid work run again (WP48: `voices` of the timing, `brief_language` of the HUD planner). Any other value
// counts like every param.
function cacheParams(params, def = null) {
  const omitted = def ? omittedAtDefault(def) : null;
  const out = {};
  for (const [key, value] of Object.entries(params)) {
    if (CACHE_EXCLUDED_PARAMS.includes(key)) continue;
    if (def?.params.some((param) => param.id === key && param.cacheExclude === true)) continue;
    if (omitted && omitted.has(key) && canonicalJson(value) === omitted.get(key)) continue;
    out[key] = value;
  }
  return out;
}

// param id -> canonical JSON of its default, for the params of `def` that say cacheOmitDefault (memoised per definition)
const omittedByDef = new WeakMap();
function omittedAtDefault(def) {
  if (omittedByDef.has(def)) return omittedByDef.get(def);
  const map = new Map();
  for (const param of def.params || []) if (param.cacheOmitDefault === true) map.set(param.id, canonicalJson(param.default === undefined ? null : param.default));
  const out = map.size ? map : null;
  omittedByDef.set(def, out);
  return out;
}

function normaliseIssue(nodeId, raw, defaults = {}) {
  if (typeof raw === 'string') return { nodeId, level: 'error', code: 'invalid', message: raw, ...defaults };
  return {
    nodeId,
    level: raw?.level === 'warning' ? 'warning' : 'error',
    code: raw?.code || 'invalid',
    message: String(raw?.message || 'invalid'),
    ...(raw?.port ? { port: raw.port } : {}),
    // Values for the placeholders of the translated text (client key nodes.issue.<code>).
    ...(isPlainObject(raw?.data) ? { data: raw.data } : {}),
    ...defaults
  };
}

// The outputs a node never fills with these params (def.emptyOutputs(params) -> port ids); [] for any other node.
// `def.emptyOutputsSwitched: true` says that the person causes it on purpose with a setting (a switch, a choice left empty):
// an optional input behind such an output is no cause for a warning.
function emptyOutputsOf(def, params) {
  if (typeof def.emptyOutputs !== 'function') return [];
  try {
    const ids = def.emptyOutputs(params);
    return Array.isArray(ids) ? ids : [];
  } catch (_) {
    return [];
  }
}

// Structural and parameter validation of the nodes in `requiredIds` (SPEC §9.2 step 1).
// Returns issues { nodeId, level: 'error' | 'warning', code, message, port? }.
function validateGraph(workflow, registry, requiredIds, overrides = {}) {
  const issues = [];
  const graph = workflow.graph;
  const nodeById = new Map(graph.nodes.map((node) => [node.id, node]));
  const required = requiredIds || new Set(graph.nodes.map((node) => node.id));
  const info = new Map();

  for (const node of graph.nodes) {
    if (!required.has(node.id)) continue;
    const def = registry.get(node.type);
    if (!def) {
      issues.push({ nodeId: node.id, level: 'error', code: 'unknown_type', message: `unknown node type ${node.type}` });
      continue;
    }
    const params = effectiveParams(registry, def, node, overrides);
    info.set(node.id, { def, params, ports: registry.portsFor(def, params) });
  }

  if (topoSort(graph.nodes.filter((node) => required.has(node.id)), graph.edges).cyclic) {
    issues.push({ nodeId: null, level: 'error', code: 'cycle', message: 'graph contains a cycle' });
  }

  for (const node of graph.nodes) {
    const entry = info.get(node.id);
    if (!entry) continue;
    const { def, params, ports } = entry;
    const incomingByPort = new Map();
    for (const edge of graph.edges) {
      if (edge.to.node !== node.id) continue;
      if (!incomingByPort.has(edge.to.port)) incomingByPort.set(edge.to.port, []);
      incomingByPort.get(edge.to.port).push(edge);
    }

    for (const [portId, edges] of incomingByPort) {
      const toPort = ports.inputs.find((port) => port.id === portId);
      if (!toPort) {
        issues.push({ nodeId: node.id, port: portId, level: 'error', code: 'bad_port', message: `input port ${portId} does not exist` });
        continue;
      }
      if (!toPort.multiple && edges.length > 1) {
        issues.push({ nodeId: node.id, port: portId, level: 'error', code: 'too_many_edges', message: `input ${portId} accepts one connection only` });
      }
      for (const edge of edges) {
        const from = info.get(edge.from.node) || null;
        if (!from) {
          if (!nodeById.has(edge.from.node)) {
            issues.push({ nodeId: node.id, port: portId, level: 'error', code: 'dangling', message: `edge from missing node ${edge.from.node}` });
          }
          continue;
        }
        const fromPort = from.ports.outputs.find((port) => port.id === edge.from.port);
        if (!fromPort || fromPort.hidden) {
          issues.push({ nodeId: node.id, port: portId, level: 'error', code: 'bad_port', message: `node ${edge.from.node} has no output ${edge.from.port}` });
        } else if (!typesLib.canConnect(fromPort.type, toPort.type)) {
          issues.push({
            nodeId: node.id,
            port: portId,
            level: 'error',
            code: 'incompatible',
            message: `${fromPort.type} cannot connect to ${toPort.type} (input ${portId})`
          });
        } else if ((!toPort.required || emptyFallback(toPort, params) !== undefined) && emptyOutputsOf(from.def, from.params).includes(edge.from.port)) {
          // An optional input fed by an output that stays empty is simply without a value (see resolveNodeInputs). Where the
          // person switched the output off on purpose (def.emptyOutputsSwitched: the depth map of the template) that is all;
          // for any other empty output the connection may be a mistake (the preview of a model on a logo input), so a
          // warning says that the node runs without it.
          if (!from.def.emptyOutputsSwitched) {
            issues.push({
              nodeId: node.id,
              port: portId,
              level: 'warning',
              code: 'OUTPUT_EMPTY_OPTIONAL',
              message: `Input ${portId}: node ${edge.from.node} produces no ${edge.from.port} with these options, so this node runs without it`,
              data: { input: portId, output: edge.from.port }
            });
          }
        } else if (emptyOutputsOf(from.def, from.params).includes(edge.from.port)) {
          // an output the node never fills with these options (the preview of SAM 3D): said now, not after the node before is paid
          issues.push({
            nodeId: node.id,
            port: portId,
            level: 'error',
            code: 'OUTPUT_EMPTY',
            message: `Input ${portId}: node ${edge.from.node} produces no ${edge.from.port} with these options`,
            data: { input: portId, output: edge.from.port }
          });
        }
      }
    }

    const connected = {};
    for (const port of ports.inputs) {
      const incoming = incomingByPort.get(port.id) || [];
      const count = incoming.length;
      // `sources`: the nodes that feed the port (id, type and effective params), so a validate can see what a connection brings,
      // e.g. the style of the plan that feeds the cut of an explainer film, or the empty field of the idea of a HUD music video
      const sources = incoming
        .map((edge) => ({ id: edge.from.node, from: info.get(edge.from.node) }))
        .filter((item) => item.from)
        .map(({ id, from }) => ({ node: id, type: from.def.type, params: from.params }));
      connected[port.id] = { connected: count > 0, count, sources };
      if (count === 0 && port.required) {
        const base = parseType(port.type)?.base;
        // a port with a field of its own (text or number) is filled by a value typed into the node as well; the issue of an empty field names
        // the field (data.field), so the text can say "the field is empty" instead of "connect a node"
        const field = Boolean(port.param) && (base === 'text' || base === 'number');
        if (!field || isBlank(params[port.param])) {
          const issue = { nodeId: node.id, port: port.id, level: 'error', code: 'missing_input', message: `input ${port.id} is not connected` };
          if (field) issue.data = { field: port.param };
          issues.push(issue);
        }
      }
    }

    for (const message of registry.checkParams(def, params)) {
      issues.push({ nodeId: node.id, level: 'error', code: 'invalid_param', message });
    }
    if (typeof def.validate === 'function') {
      try {
        for (const raw of def.validate(params, connected) || []) issues.push(normaliseIssue(node.id, raw));
      } catch (err) {
        issues.push({ nodeId: node.id, level: 'error', code: 'validate_failed', message: `validation failed: ${err.message}` });
      }
    }
  }
  return issues;
}

/* ---------- inputs and cache keys ---------- */

// An upstream node that finished without a value for the output a connection reads (an optional output: the preview image of
// a 3D model that the provider does not render). Stable code OUTPUT_EMPTY, so the page can say what to do in its own language.
function emptyOutputError(portId, edge) {
  return engineError('OUTPUT_EMPTY', `Input ${portId}: node ${edge.from.node} produced no ${edge.from.port}`, { data: { input: portId, output: edge.from.port } });
}

// Resolves the input values of a node from upstream outputs (outputsOf(nodeId) -> variant object).
// Applies number->text coercion, list wrapping and multiple-edge collection, and detects the
// implicit map (scalar port fed by a list). Throws Error for type or length problems.
function resolveNodeInputs({ node, ports, params, edges, outputsOf, maxListItems, onStaleItemEdit }) {
  const inputs = {};
  const mapped = [];
  for (const port of ports.inputs) {
    const parsed = parseType(port.type);
    const incoming = edges.filter((edge) => edge.to.node === node.id && edge.to.port === port.id);

    if (port.multiple) {
      if (!incoming.length) continue;
      const items = [];
      let delivered = false;
      for (const edge of incoming) {
        const value = outputsOf(edge.from.node)?.[edge.from.port];
        if (value === undefined && !port.required) continue; // an optional input does without an empty output
        if (value === undefined) throw emptyOutputError(port.id, edge);
        const adapted = adaptValue(value, `${parsed.base}[]`);
        if (adapted.error) throw new Error(`Input ${port.id}: ${adapted.error}`);
        items.push(...adapted.value.items);
        delivered = true;
      }
      if (delivered) inputs[port.id] = listValue(parsed.base, items);
      continue;
    }

    if (!incoming.length) {
      const fallback = paramFallback(port, params);
      if (fallback !== undefined) inputs[port.id] = fallback;
      continue;
    }

    const edge = incoming[0];
    const value = outputsOf(edge.from.node)?.[edge.from.port];
    // An empty output: a port with emptyFallback takes its field like an unwired input; optional inputs stay absent.
    if (value === undefined && emptyFallback(port, params) !== undefined) {
      inputs[port.id] = emptyFallback(port, params);
      continue;
    }
    if (value === undefined && !port.required) continue;
    if (value === undefined) throw emptyOutputError(port.id, edge);
    const adapted = adaptValue(value, port.type);
    if (adapted.error) throw new Error(`Input ${port.id}: ${adapted.error}`);
    inputs[port.id] = adapted.value;
    if (adapted.map) {
      mapped.push(port.id);
      if (parsed.base === 'text') {
        const applied = applyItemEdits(adapted.value, node.itemEdits?.[port.id]);
        inputs[port.id] = applied.value;
        for (const index of applied.stale) onStaleItemEdit?.(port.id, index);
      }
    }
  }

  for (const port of ports.inputs) {
    if (port.required && inputs[port.id] === undefined) throw new Error(`Input ${port.id} is missing`);
  }

  let mapLength = null;
  if (mapped.length) {
    const lengths = mapped.map((id) => inputs[id].items.length);
    if (new Set(lengths).size > 1) {
      throw new Error(`List inputs have different lengths (${mapped.map((id, index) => `${id}: ${lengths[index]}`).join(', ')})`);
    }
    mapLength = lengths[0];
    if (mapLength > maxListItems) throw new Error(`List has ${mapLength} items; the limit is ${maxListItems}`);
  }
  return { inputs, mapped, mapLength };
}

// sha256(canonicalJSON({ t: type, v: registry version, p: params, i: input fingerprints })) (SPEC §9.3). A node with a cache stamp
// (see resolveStamp) adds s: the stamp of the state it reads besides its parameters and inputs; without a stamp the key is the same, byte
// for byte, as it was before stamps existed.
function computeCacheKey(def, params, inputs, stamp) {
  const fingerprints = {};
  for (const [portId, value] of Object.entries(inputs)) fingerprints[portId] = fingerprint(value);
  const body = { t: def.type, v: def.version, p: cacheParams(params, def), i: fingerprints };
  if (stamp !== undefined) body.s = stamp;
  return `sha256:${sha256Hex(canonicalJson(body))}`;
}

/* ---------- cache stamps (SPEC §9.3) ---------- */

// A node that reads state of the app that is neither a parameter nor an input (a branding, the default model of the settings) says so
// with def.cacheStamp(params, ctx) -> any JSON value, or undefined for "nothing to add". It is async, cheap and never makes a paid call.
// ctx is { user, uiLang, config, sessionId, workflowId, nodeId, inputs, history, log } (inputs: what the node receives now; history: the results the node
// keeps, newest first, read only: a node that makes its result from an earlier one names that one, WP55 review). What it returns goes into the
// key (and the keys of the items), so a change of that state makes the node run again, and what depends on its output follows through
// the keys of the inputs. A stamp that cannot be made counts as a stamp of its own (the node runs, and says why).
//
// A node that existed before it had a stamp has entries whose key has none. def.cacheStampAdopts says what happens to such an entry:
//   true      the entry that the key without stamp finds is taken as it is and gets the key with the stamp (once, and only while no entry of
//             the node carries a stamp): a deploy does not make paid work run again for a state nobody changed
//   function  (entry, { stamp, params, ctx }) -> boolean (async): the entry is taken when this says that it was made for the state of now
//   absent    the entry is not taken (the node runs once more; use it for nodes that are free)
// With `true`, the items of a list node that an entry from before holds are found as well (see legacyView): the keys of those items have no
// stamp either, and a first change of one item after the deploy must not make the others run again.
//
// A node that is free and whose outputs follow from the stamp alone can also say them before it runs: def.cacheStampOutputs(raw, { params,
// ctx, nodeResults }) -> { outputs: { portId: value }, unknown: [portId] } (async, cheap, never paid): what it would give, and the outputs
// that only exist after the run (a new file), or null when it knows nothing. The plan then knows what the nodes behind it receive, and
// shows as out of date only what really changes. A paid node may say the same with `free: true` when this run of it costs nothing (the
// planner of the event video that applies the switches of the approval to the answer it holds, WP55): the plan counts it as free then.
const STAMP_FAILED = Object.freeze({ failed: true });
const NO_STAMP = Object.freeze({ stamp: undefined, adopt: null });

function stampOf(raw) {
  if (raw === undefined || raw === null) return undefined;
  return `st:${sha256Hex(canonicalJson(raw))}`;
}

// { stamp, adopt } of a node now. `stamp` is undefined without a hook (or when the hook has nothing to add); `adopt` is the stored entry
// that the key without stamp finds and that may stand for the key with the stamp (see above), or null.
async function resolveStamp(def, params, inputs, nodeResults, context) {
  // `legacy` and `predicted` are only there when they say something
  const answer = (stamp, adopt, legacy, predicted) => ({ stamp, adopt, ...(legacy ? { legacy: true } : {}), ...(predicted ? { predicted } : {}) });
  if (typeof def.cacheStamp !== 'function') return answer(undefined, null);
  let raw;
  try {
    raw = await def.cacheStamp(params, { ...context, inputs, history: nodeResults?.history || [] });
  } catch (_) {
    raw = STAMP_FAILED;
  }
  const stamp = stampOf(raw);
  const history = nodeResults?.history || [];
  // entries and kept items from before the stamp may serve single items (legacyView) while no entry has a stamp
  const legacy = stamp !== undefined && raw !== STAMP_FAILED && def.cacheStampAdopts === true && !history.some((entry) => entry.stamp !== undefined);
  let predicted = null;
  if (stamp !== undefined && raw !== STAMP_FAILED && typeof def.cacheStampOutputs === 'function') {
    try {
      predicted = (await def.cacheStampOutputs(raw, { params, ctx: { ...context, inputs }, nodeResults })) || null;
    } catch (_) {
      predicted = null;
    }
  }
  if (stamp === undefined || !def.cacheStampAdopts) return answer(stamp, null, legacy, predicted);
  const old = history.length ? findCacheHit(nodeResults, computeCacheKey(def, params, inputs)) : null;
  if (!old || old.stamp !== undefined || raw === STAMP_FAILED) return answer(stamp, null, legacy, predicted);
  try {
    if (def.cacheStampAdopts === true) {
      if (history.some((entry) => entry.stamp !== undefined)) return answer(stamp, null, legacy, predicted);
    } else if (!(await def.cacheStampAdopts(old, { stamp: raw, params, ctx: { ...context, inputs, history } }))) {
      return answer(stamp, null, legacy, predicted);
    }
  } catch (_) {
    return answer(stamp, null, legacy, predicted);
  }
  return answer(stamp, old, legacy, predicted);
}

// The plan is pure and synchronous, the stamps are not: before a plan is computed the stamps it needs are asked for (the nodes whose
// inputs are known) and put in this book. computePlan reads the book; what is missing it counts as "no stamp" and reports in `wanted`,
// so the caller can ask for it and compute the plan again (see plan()).
function createStampBook() {
  const known = new Map();
  const wanted = new Map();
  const memoKey = (nodeId, def, params, inputs, nodeResults) => {
    const fingerprints = {};
    for (const [portId, value] of Object.entries(inputs)) fingerprints[portId] = fingerprint(value);
    const history = (nodeResults?.history || []).map((entry) => `${entry.id}:${entry.cacheKey}`);
    return sha256Hex(canonicalJson({ n: nodeId, p: cacheParams(params, def), i: fingerprints, h: history, s: nodeResults?.selected?.entry || null }));
  };
  return {
    lookup(nodeId, def, params, inputs, nodeResults) {
      if (typeof def.cacheStamp !== 'function') return NO_STAMP;
      const key = memoKey(nodeId, def, params, inputs, nodeResults);
      if (known.has(key)) return known.get(key);
      wanted.set(key, { nodeId, def, params, inputs, nodeResults });
      return NO_STAMP;
    },
    pending: () => wanted.size > 0,
    async fill(contextOf) {
      const jobs = [...wanted.entries()];
      wanted.clear();
      await Promise.all(jobs.map(async ([key, job]) => {
        known.set(key, await resolveStamp(job.def, job.params, job.inputs, job.nodeResults, contextOf(job.nodeId)));
      }));
    }
  };
}

// Cache lookup by key. Forced re-runs give several entries the same key, so the entry the user selected
// wins over a newer one with the same key; otherwise a run or plan would silently swap the chosen version.
//
// A choice the user made by hand in the history can be an entry with another key (an older prompt). It then carries `pinnedKey`,
// the key the node had when it was chosen (see cacheKeyNow and store.selectVariant): for as long as the node still has that key, the
// chosen entry stands for it, so a run of the nodes behind it reads the chosen picture and not the one made with the parameters of
// now. Once a parameter or an input of the node changes, the key is another one and the choice no longer holds.
function findCacheHit(nodeResults, cacheKey) {
  const history = nodeResults?.history || [];
  const selectedId = nodeResults?.selected?.entry;
  if (selectedId && typeof nodeResults.selected.pinnedKey === 'string' && nodeResults.selected.pinnedKey === cacheKey) {
    const pinned = history.find((entry) => entry.id === selectedId);
    if (pinned) return pinned;
  }
  const chosen = selectedId ? history.find((entry) => entry.id === selectedId && entry.cacheKey === cacheKey) : null;
  return chosen || history.find((entry) => entry.cacheKey === cacheKey) || null;
}

// Keeps the user's variant when the selected entry is the hit, otherwise starts at variant 0.
function variantIndexFor(nodeResults, hit) {
  const selected = nodeResults?.selected;
  const index = selected?.entry === hit.id ? selected.variant : 0;
  return Number.isInteger(index) && index >= 0 && index < (hit.variants || []).length ? index : 0;
}

// Selected stored values for read-only views. No cache lookup, execution or fallback to another entry.
function selectedVariant(nodeResults) {
  const entry = (nodeResults?.history || []).find((item) => item.id === nodeResults?.selected?.entry);
  return entry?.variants?.[nodeResults.selected.variant] || null;
}

// Resolve each port independently so an unfinished input does not hide a stored timeline plan.
// A failed port stays absent as a whole: never shift later edges into the place of a missing clip.
function resolveStoredInputs({ node, ports, params, edges, results, maxListItems = resolveLimits().maxListItems }) {
  const inputs = {}, mapped = [], errors = {};
  const outputsOf = (id) => selectedVariant(results.nodes?.[id]);
  for (const port of ports.inputs) {
    try {
      const resolved = resolveNodeInputs({ node, ports: { inputs: [port] }, params, edges, outputsOf, maxListItems });
      Object.assign(inputs, resolved.inputs);
      mapped.push(...resolved.mapped);
    } catch (err) { errors[port.id] = err.message; }
  }
  return { inputs, mapped, errors };
}

/* ---------- cache per item of an implicit map (SPEC §9.6) ---------- */

// The params one item of an implicit map runs with: `count` is forced to 1 (see executeNode).
function itemParamsOf(def, params) {
  return def.params.some((param) => param.id === 'count') ? { ...params, count: 1 } : params;
}

// A node whose result depends on ctx.itemIndex says so (def.itemIndexInKey(params) -> boolean); only then the position of
// the item is part of its key. Without it an entry that moved in the list would be reused with the motion of its old place.
function indexInKey(def, params) {
  if (typeof def.itemIndexInKey !== 'function') return false;
  try {
    return Boolean(def.itemIndexInKey(params));
  } catch (_) {
    return false;
  }
}

// The inputs of item `index` as the item runs with them: an input fed by the list counts with its element only, a single value and
// a whole list (a `multiple` input) are whole.
function itemInputsOf(resolved, index) {
  const inputs = { ...resolved.inputs };
  for (const portId of resolved.mapped) inputs[portId] = resolved.inputs[portId].items[index];
  return inputs;
}

// What counts of the inputs for the key of one item. A node that reads only a part of an input that every item gets whole (the shot
// list of a scene, say) says so with def.itemKeyInputs(index, inputs, params) -> the inputs as the key should see them (the same shape:
// { portId: value }, a port may be left out or hold a value made for the key). It must give exactly the values the execution of the item
// uses, and the node reads them through the same function (a wrong reuse is worse than a run that was not needed). Without the hook, or
// when it fails, the inputs of the item count completely.
function keyInputsOf(def, resolved, index, itemParams) {
  const inputs = itemInputsOf(resolved, index);
  if (typeof def.itemKeyInputs !== 'function') return inputs;
  try {
    const reduced = def.itemKeyInputs(index, inputs, itemParams);
    return isPlainObject(reduced) ? reduced : inputs;
  } catch (_) {
    return inputs;
  }
}

// The key of one item: like computeCacheKey, but over the parameters of one run (count = 1) and the inputs as this item
// sees them (keyInputsOf). Returns one key per item. A param of kind `notes` (WP56: a text per item, the feedback per scene) does not count
// here: it holds the notes of all items, and a note on one scene must not make the others run again. The node puts the note of the item
// into the inputs of its key instead (def.itemKeyInputs), and an item without a note keeps the key it had before.
function computeItemKeys(def, params, resolved, stamp, keyInputs = keyInputsOf) {
  const runParams = itemParamsOf(def, params);
  const itemParams = cacheParams(withoutNotes(runParams, def), def);
  const withIndex = indexInKey(def, params);
  const keys = [];
  for (let index = 0; index < resolved.mapLength; index += 1) {
    const inputs = keyInputs(def, resolved, index, runParams);
    if (inputs === null) {
      keys.push(null);
      continue;
    }
    const fingerprints = {};
    for (const [portId, value] of Object.entries(inputs)) {
      if (value !== undefined) fingerprints[portId] = fingerprint(value);
    }
    const body = { t: def.type, v: def.version, p: itemParams, i: fingerprints };
    if (stamp !== undefined) body.s = stamp;
    if (withIndex) body.x = index;
    keys.push(`sha256:${sha256Hex(canonicalJson(body))}`);
  }
  return keys;
}

// The keys the items had before the node changed what its key reads (def.itemKeyInputsBefore(index, inputs, params) -> the inputs as the
// former version saw them, or null for an item that must not be found that way, e.g. one with a feedback note). An item that is found
// only under its former key is taken (and stored under its key of now), so such a change makes nothing run again. Null without the hook.
function formerItemKeys(def, params, resolved, stamp) {
  if (typeof def.itemKeyInputsBefore !== 'function' || resolved.mapLength === null) return null;
  return computeItemKeys(def, params, resolved, stamp, (_def, view, index, itemParams) => {
    try {
      const reduced = def.itemKeyInputsBefore(index, itemInputsOf(view, index), itemParams);
      return isPlainObject(reduced) ? reduced : null;
    } catch (_) {
      return null;
    }
  });
}

// The params without those of kind `notes` (see computeItemKeys).
function withoutNotes(params, def) {
  const notes = (def.params || []).filter((param) => param.kind === 'notes').map((param) => param.id);
  if (!notes.length) return params;
  const out = { ...params };
  for (const id of notes) delete out[id];
  return out;
}

// The keys that entries from before the node had a stamp carry (cacheStampAdopts: true): no `s` in the key of the whole list and none in
// the keys of the items. A first change of one item after a deploy finds the other items of such an entry through these keys, so a deploy
// does not make the unchanged items of a list run (and be paid) again.
function legacyView(def, params, resolved) {
  return { cacheKey: computeCacheKey(def, params, resolved.inputs), itemKeys: computeItemKeys(def, params, resolved, undefined) };
}

// The outputs of a node that does not hand out its items one by one (a list port of its own, an optional output that is
// missing for some items) cannot be cut into items again; such a node keeps the cache of the whole list only.
function itemsCuttable(ports) {
  return ports.outputs.every((port) => !parseType(port.type)?.list);
}

// Item `index` of a stored entry as the variant one execution returned ({ portId: value }), or null when the entry has no
// key for the item or its lists do not line up with the keys.
function itemVariantOf(entry, index, ports) {
  const variant = entry?.variants?.[0];
  if (!isPlainObject(variant) || !Array.isArray(entry.itemKeys) || index >= entry.itemKeys.length) return null;
  const out = {};
  for (const port of ports.outputs) {
    const value = variant[port.id];
    if (value === undefined) continue;
    if (!typesLib.isListValue(value)) return null;
    if (value.items.length === 0) continue;
    if (value.items.length !== entry.itemKeys.length) return null;
    out[port.id] = value.items[index];
  }
  return out;
}

// The place of the n-th (from 0) occurrence of `key` in a list of keys, or -1.
function nthPosition(keys, key, n) {
  let seen = 0;
  for (let at = 0; at < keys.length; at += 1) {
    if (keys[at] !== key) continue;
    if (seen === n) return at;
    seen += 1;
  }
  return -1;
}

// Finds a finished item by its key: first in the entry the user selected, then in the rest of the history (newest
// first), then in the items a failed or cancelled run kept (`partial`). `itemKeys` is the key of every item of the list
// that is about to be made. Items with the same key (the same prompt twice) are told apart by their number among them:
// the n-th item with a key takes the n-th item with that key of a stored entry, so repeated items keep their own results
// (and a stored entry with fewer of them leaves the rest to run). Returns
// { find(index), findAsked(index) }, both -> { variant, source } | null.
// `findAsked` serves an item that is asked for again (mode 'items'): it only takes what the failed run of the same
// request has made and paid for already (`partial.forcedItems`), never an older result.
// `legacy` ({ cacheKey, itemKeys } of legacyView, or null): the keys to look for in an entry or in kept items that have no stamp.
function createItemFinder(nodeResults, ports, cacheKey, itemKeys, legacy = null, former = null) {
  const history = nodeResults?.history || [];
  const selectedId = nodeResults?.selected?.entry;
  const ordered = [];
  const chosen = selectedId ? history.find((entry) => entry.id === selectedId) : null;
  if (chosen) ordered.push(chosen);
  for (const entry of history) if (entry !== chosen) ordered.push(entry);
  const partial = isPlainObject(nodeResults?.partial) && isPlainObject(nodeResults.partial.items) ? nodeResults.partial : null;
  const numbered = (keys) => {
    const seen = new Map();
    return keys.map((key) => {
      const n = seen.get(key) || 0;
      seen.set(key, n + 1);
      return n;
    });
  };
  const current = { cacheKey, itemKeys, occurrence: numbered(itemKeys) };
  const before = legacy ? { cacheKey: legacy.cacheKey, itemKeys: legacy.itemKeys, occurrence: numbered(legacy.itemKeys) } : null;
  const earlier = Array.isArray(former) ? { itemKeys: former, occurrence: numbered(former) } : null;
  // The place of item `index` in a stored list of keys. An entry or a partial that was made with exactly the inputs and
  // parameters of this run (the same whole-list key) has the same items in the same places, also when it stored the keys
  // of an older version (a node that reduces its item inputs got other keys; SPEC §9.6): then the position decides.
  // A record from before the node had a stamp (no `stamp`) is looked up with the keys it was made with, when the caller gave them.
  function placeIn(record, storedKeys, index) {
    const view = before && record.stamp === undefined ? before : current;
    const at = nthPosition(storedKeys, view.itemKeys[index], view.occurrence[index]);
    if (at >= 0) return at;
    if (record.cacheKey === view.cacheKey && storedKeys.length === view.itemKeys.length) return index;
    // the key the item had before the node changed what its key reads (formerItemKeys)
    return view === current && earlier && earlier.itemKeys[index] ? nthPosition(storedKeys, earlier.itemKeys[index], earlier.occurrence[index]) : -1;
  }
  function find(index) {
    for (const entry of ordered) {
      if (!Array.isArray(entry.itemKeys)) continue;
      const at = placeIn(entry, entry.itemKeys, index);
      if (at < 0) continue;
      const variant = itemVariantOf(entry, at, ports);
      if (variant) return { variant, source: 'history' };
    }
    if (partial) {
      let at = -1;
      if (Array.isArray(partial.itemKeys)) {
        at = placeIn(partial, partial.itemKeys, index);
        if (at >= 0 && !isPlainObject(partial.items[at]?.variant)) at = -1;
      } else if (partial.cacheKey === (before && partial.stamp === undefined ? before.cacheKey : cacheKey) && isPlainObject(partial.items[index]?.variant)) {
        at = index;
      }
      if (at >= 0) return { variant: partial.items[at].variant, source: 'partial' };
    }
    return null;
  }
  function findAsked(index) {
    if (!partial || !Array.isArray(partial.itemKeys) || !Array.isArray(partial.forcedItems)) return null;
    const at = placeIn(partial, partial.itemKeys, index);
    if (at < 0 || !partial.forcedItems.includes(at) || !isPlainObject(partial.items[at]?.variant)) return null;
    return { variant: partial.items[at].variant, source: 'partial' };
  }
  return { find, findAsked };
}

/* ---------- request ---------- */

// Retrying a failed fresh run must use its kept items, even when an older complete result has the same key.
// The partial already contains every reused item of that run, so holes must not be filled from older history.
function retryItemResults(request, nodeId, nodeResults, cacheKey) {
  if (request.retry && request.targets.includes(nodeId) && nodeResults?.partial?.cacheKey === cacheKey) {
    return { ...nodeResults, history: [], selected: null };
  }
  return nodeResults;
}

function normaliseRequest(request, workflow, registry) {
  const raw = isPlainObject(request) ? request : {};
  if (raw.uiLang !== undefined && !languageLib.SUPPORTED.includes(raw.uiLang)) throw engineError('INVALID_REQUEST', 'uiLang must be de, en or es');
  const mode = raw.mode === undefined ? 'all' : raw.mode;
  if (!MODES.includes(mode)) throw engineError('INVALID_REQUEST', `unknown run mode ${mode}`);
  const nodeById = new Map(workflow.graph.nodes.map((node) => [node.id, node]));
  let targets;
  let itemGroups = null;
  if (mode !== 'items' && raw.itemGroups !== undefined) throw engineError('INVALID_REQUEST', 'itemGroups requires items mode');
  let unused = [];
  if (mode === 'all') {
    targets = workflow.graph.nodes.filter((node) => registry.get(node.type)).map((node) => node.id);
    unused = unusedPaidNodes(workflow, registry);
  } else if (mode === 'items') {
    const groups = raw.itemGroups === undefined ? [raw] : raw.itemGroups;
    if (!Array.isArray(groups) || !groups.length || groups.length > nodeById.size ||
        (raw.itemGroups !== undefined && (raw.nodeId !== undefined || raw.items !== undefined))) {
      throw engineError('INVALID_REQUEST', 'Use nodeId and items or one item group per producer');
    }
    itemGroups = groups.map(group => {
      if (!isPlainObject(group)) throw engineError('INVALID_REQUEST', 'Invalid item group');
      if (typeof group.nodeId !== 'string' || !group.nodeId) throw engineError('INVALID_REQUEST', 'nodeId is required');
      const target = nodeById.get(group.nodeId);
      if (!target) throw engineError('INVALID_REQUEST', `unknown node ${group.nodeId}`);
      if (!registry.get(target.type)) throw engineError('INVALID_REQUEST', `node ${group.nodeId} has an unknown type`);
      if (!Array.isArray(group.items) || !group.items.length) throw engineError('INVALID_REQUEST', 'items must list the numbers of the items to make again');
      if (!group.items.every((item) => Number.isInteger(item) && item >= 0)) throw engineError('INVALID_REQUEST', 'items must be whole numbers from 0');
      const items = [...new Set(group.items)].sort((a, b) => a - b);
      if (items.length > MAX_LIST_ITEMS) throw engineError('INVALID_REQUEST', `at most ${MAX_LIST_ITEMS} items can be made again at once`);
      return { nodeId: group.nodeId, items };
    });
    targets = itemGroups.map(group => group.nodeId);
    if (new Set(targets).size !== targets.length) throw engineError('INVALID_REQUEST', 'Duplicate item group');
  } else {
    if (!Array.isArray(raw.nodeIds) || !raw.nodeIds.length) throw engineError('INVALID_REQUEST', 'nodeIds is required');
    targets = [...new Set(raw.nodeIds.map(String))];
    for (const id of targets) {
      if (!nodeById.has(id)) throw engineError('INVALID_REQUEST', `unknown node ${id}`);
      if (!registry.get(nodeById.get(id).type)) throw engineError('INVALID_REQUEST', `node ${id} has an unknown type`);
    }
  }
  const overrides = {};
  if (raw.overrides !== undefined && raw.overrides !== null) {
    if (!isPlainObject(raw.overrides)) throw engineError('INVALID_REQUEST', 'overrides must be an object');
    for (const [nodeId, values] of Object.entries(raw.overrides)) {
      if (!nodeById.has(nodeId)) throw engineError('INVALID_REQUEST', `overrides reference unknown node ${nodeId}`);
      if (!isPlainObject(values)) throw engineError('INVALID_REQUEST', `overrides for ${nodeId} must be an object`);
      overrides[nodeId] = { ...values };
    }
  }
  if (raw.maxUsd !== undefined && (!Number.isFinite(raw.maxUsd) || raw.maxUsd < 0)) throw engineError('INVALID_REQUEST', 'maxUsd must be a finite non-negative number');
  if (raw.requireKnownPrices !== undefined && typeof raw.requireKnownPrices !== 'boolean') throw engineError('INVALID_REQUEST', 'requireKnownPrices must be a boolean');
  return {
    ...(raw.maxUsd !== undefined ? { maxUsd: raw.maxUsd, requireKnownPrices: raw.requireKnownPrices !== false } : {}),
    uiLang: raw.uiLang || languageLib.FALLBACK,
    mode,
    targets,
    force: mode !== 'items' && raw.force === true,
    ...(raw.retry === true && mode !== 'items' ? { retry: true } : {}),
    ...(itemGroups ? { itemGroups } : {}),
    ...(itemGroups && raw.strictItems === true ? { strictItems: true } : {}),
    ...(unused.length ? { unused } : {}),
    overrides,
    user: typeof raw.user === 'string' && raw.user.trim() ? raw.user.trim() : 'lokal'
  };
}

// Paid nodes whose result reaches no output.result node (nothing connected behind them, or only nodes that lead nowhere
// either). A run of the whole workflow still runs them (a node whose result is looked at on its card is a normal way to
// work), but the plan marks them (entry.unused, totals.unusedUsd) so the page asks before a forgotten connection costs
// money. Only where the workflow has an output.result node at all; otherwise every end of the graph may be what is wanted.
// [{ nodeId, with: [ids of the nodes behind it] }].
function unusedPaidNodes(workflow, registry) {
  const { nodes, edges } = workflow.graph;
  if (!nodes.some((node) => node.type === 'output.result')) return [];
  const next = new Map();
  for (const edge of edges) {
    if (!next.has(edge.from.node)) next.set(edge.from.node, []);
    next.get(edge.from.node).push(edge.to.node);
  }
  const typeOf = new Map(nodes.map((node) => [node.id, node.type]));
  const reaching = new Map();
  const reaches = (id, path = new Set()) => {
    if (reaching.has(id)) return reaching.get(id);
    if (path.has(id)) return false;
    path.add(id);
    const result = typeOf.get(id) === 'output.result' || (next.get(id) || []).some((to) => reaches(to, path));
    path.delete(id);
    reaching.set(id, result);
    return result;
  };
  const unused = nodes.filter((node) => registry.get(node.type)?.paid && !reaches(node.id));
  const ids = new Set(unused.map((node) => node.id));
  return unused.map((node) => {
    const behind = new Set();
    const stack = [...(next.get(node.id) || [])];
    while (stack.length) {
      const id = stack.pop();
      if (behind.has(id) || id === node.id) continue;
      behind.add(id);
      stack.push(...(next.get(id) || []));
    }
    return { nodeId: node.id, with: [...behind].filter((id) => !ids.has(id)) };
  });
}

// Required set = targets and all their ancestors, in stable topological order.
function analyse(workflow, request) {
  const { nodes, edges } = workflow.graph;
  const required = ancestorsOf(edges, request.targets);
  const requiredNodes = nodes.filter((node) => required.has(node.id));
  const { order, cyclic } = topoSort(requiredNodes, edges);
  return { required, order, cyclic, nodeById: new Map(nodes.map((node) => [node.id, node])) };
}

// A run of single items (mode 'items') needs a list result to take the other items from: the selected entry of the node
// must have lists, and every number must be inside the list. Said before anything runs or is paid.
function checkItemsRequest(request, results) {
  for (const group of request.itemGroups || []) checkItemGroup(group, results);
}

function checkItemGroup(run, results) {
  const nodeResults = results?.nodes?.[run.nodeId];
  const entry = (nodeResults?.history || []).find((item) => item.id === nodeResults?.selected?.entry);
  const variant = selectedVariant(nodeResults);
  let length = null;
  if (Array.isArray(entry?.itemKeys)) {
    length = entry.itemKeys.length;
  } else if (isPlainObject(variant)) {
    for (const value of Object.values(variant)) {
      if (typesLib.isListValue(value)) length = Math.max(length || 0, value.items.length);
    }
  }
  if (length === null) throw engineError('INVALID_REQUEST', `node ${run.nodeId} has no list result to make single items again`, { reason: 'ITEMS_NO_LIST' });
  const outside = run.items.find((index) => index >= length);
  if (outside !== undefined) {
    throw engineError('INVALID_REQUEST', `item ${outside + 1} does not exist: the list of node ${run.nodeId} has ${length} items`, { reason: 'ITEMS_OUT_OF_RANGE', params: { item: outside + 1, length } });
  }
}

// The same questions once the inputs of the node are known: does it run once per item, does the selected entry hold the
// key of every item (an entry made before the keys existed does not: the other items would come silently from another
// entry of the history, or be paid again, so the whole list has to be made once first), and are the numbers inside the list.
function assertItemsFit(run, resolved, nodeResults) {
  if (!resolved.mapped.length) {
    throw engineError('ITEMS_NO_LIST', `Node ${run.nodeId} does not run once per list item, so single items cannot be made again`);
  }
  const entry = (nodeResults?.history || []).find((item) => item.id === nodeResults?.selected?.entry);
  if (!Array.isArray(entry?.itemKeys)) {
    throw engineError('ITEMS_NO_LIST', `The result of node ${run.nodeId} was made before single items could be taken from it: make the whole list once, then single items`);
  }
  const outside = run.items.find((index) => index >= resolved.mapLength);
  if (outside !== undefined) {
    throw engineError('ITEMS_OUT_OF_RANGE', `Item ${outside + 1} does not exist: the list has ${resolved.mapLength} items`, { data: { item: outside + 1, length: resolved.mapLength } });
  }
}

// A review batch must not silently include unrelated edits that have not been rendered yet.
function checkUnrequestedItem(request, nodeId, asked, index, kept) {
  if (request.strictItems && asked && !asked.has(index) && !kept) {
    throw engineError('ITEMS_NOT_CACHED', `Item ${index + 1} of node ${nodeId} also needs to run. Review pending edits before remaking these clips.`);
  }
}

/* ---------- cost estimates ---------- */

function normaliseCost(raw, unit) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return null;
    return unit === 'credits' ? { credits: raw } : { usd: raw };
  }
  if (!isPlainObject(raw)) return null;
  const out = {};
  if (Number.isFinite(raw.usd)) out.usd = raw.usd;
  if (Number.isFinite(raw.credits)) out.credits = raw.credits;
  return Object.keys(out).length ? out : null;
}

function actualCost(entry) {
  const usd = Number.isFinite(entry?.cost?.usd) ? entry.cost.usd : null;
  const credits = Number.isFinite(entry?.cost?.credits) ? entry.cost.credits : null;
  return usd === null && credits === null ? null : { usd, credits };
}

function averageCost(costs) {
  if (!costs.length) return { usd: 0 };
  if (costs.some((cost) => !cost)) return null;
  const out = {};
  for (const unit of ['usd', 'credits']) {
    if (costs.every((cost) => Number.isFinite(cost[unit]))) out[unit] = Math.round((costs.reduce((sum, cost) => sum + cost[unit], 0) / costs.length) * 1e12) / 1e12; // no float noise in totals
  }
  return Object.keys(out).length ? out : null;
}

// Cost of the newest history entry of one node.
function lastNodeCost(nodeResults) {
  const entry = nodeResults?.history?.[0];
  return entry ? actualCost(entry) : null;
}

// Newest actual USD cost of any node of this type in the workflow, scaled per `count` variant.
function lastTypeCost(workflow, results, type, count) {
  let best = null;
  for (const node of workflow.graph.nodes) {
    if (node.type !== type) continue;
    for (const entry of results.nodes?.[node.id]?.history || []) {
      const cost = actualCost(entry);
      if (!cost || cost.usd === null || !(cost.usd > 0) || !costCount(entry)) continue;
      if (!best || String(entry.createdAt) > String(best.createdAt)) best = { createdAt: entry.createdAt, cost, count: costCount(entry) };
    }
  }
  if (!best) return null;
  let usd = best.cost.usd;
  if (Number.isFinite(best.count) && best.count > 0 && Number.isFinite(count) && count > 0) usd = (usd / best.count) * count;
  return { usd };
}

// Known inputs for pricing alone, including fresh upload lists. These never establish cache hits.
function estimateInputs({ node, ports, params, workflow, analysis, state, registry, request, limits }) {
  const inputs = {};
  let mapLength = null;
  let unknownMap = false;
  for (const port of ports.inputs) {
    const edges = workflow.graph.edges.filter((edge) => edge.to.node === node.id && edge.to.port === port.id);
    const values = [];
    let known = true;
    for (const edge of edges) {
      const upstream = state.get(edge.from.node);
      let value = upstream?.unknownPorts?.has(edge.from.port) ? null : upstream?.outputs?.[edge.from.port];
      const source = analysis.nodeById.get(edge.from.node);
      if (!value && source?.type === 'input.media_list' && edge.from.port === 'items') {
        const sourceParams = effectiveParams(registry, registry.get(source.type), source, request.overrides);
        value = listValue(sourceParams.kind, (sourceParams.assets || []).map((asset) => ({ ...asset, sessionId: asset.sessionId || workflow.sessionId, type: sourceParams.kind })));
      }
      if (!value) {
        const sourceDef = source && registry.get(source.type);
        const sourceParams = sourceDef && effectiveParams(registry, sourceDef, source, request.overrides);
        const empty = sourceDef && emptyOutputsOf(sourceDef, sourceParams).includes(edge.from.port);
        if (!empty && !(upstream?.outputs && !upstream.unknownPorts?.has(edge.from.port))) { known = false; break; }
      }
      values.push(value);
    }
    const parsed = parseType(port.type);
    if (!known) {
      if (!port.multiple && !parsed.list && edges.some((edge) => {
        const source = analysis.nodeById.get(edge.from.node);
        const def = registry.get(source.type);
        return registry.portsFor(def, effectiveParams(registry, def, source, request.overrides)).outputs.some((out) => out.id === edge.from.port && parseType(out.type)?.list);
      })) unknownMap = true;
      continue;
    }
    try {
      const resolved = resolveNodeInputs({ node, ports: { inputs: [port] }, params, edges, outputsOf: (id) => {
        return Object.fromEntries(edges.flatMap((edge, index) => edge.from.node === id ? [[edge.from.port, values[index]]] : []));
      }, maxListItems: limits.maxListItems });
      Object.assign(inputs, resolved.inputs);
      if (resolved.mapLength !== null) {
        if (mapLength !== null && mapLength !== resolved.mapLength) unknownMap = true;
        else mapLength = resolved.mapLength;
      }
    } catch (_) { /* unknown or invalid inputs remain unpriced */ }
  }
  return { inputs, mapLength: unknownMap ? null : mapLength };
}

/* ---------- plan ---------- */

// Pure plan computation (SPEC §9.4). Mirrors the resolution the run performs but never executes.
function computePlan({ workflow, results, request, registry, limits, config = {}, stamps = null, reviewIssues = new Map(), resolvedNodes = new Map(), keys = null }) {
  const analysis = analyse(workflow, request);
  const issues = validateGraph(workflow, registry, analysis.required, request.overrides);
  const invalidNodes = new Map();
  for (const issue of issues) {
    if (issue.level === 'error' && issue.nodeId && !invalidNodes.has(issue.nodeId)) invalidNodes.set(issue.nodeId, issue);
  }
  const forced = new Set(request.force || request.itemGroups ? request.targets : []);
  const groups = new Map(request.itemGroups?.map(group => [group.nodeId, group]));
  const state = new Map();
  const listy = new Map();
  const out = {};
  const totals = { paidNodes: 0, usd: 0, credits: 0, unknownNodes: 0 };
  const unusedIds = new Set((request.unused || []).map((row) => row.nodeId));

  const outputsOf = (nodeId) => state.get(nodeId)?.outputs;

  for (const nodeId of analysis.order) {
    const node = analysis.nodeById.get(nodeId);
    const def = registry.get(node.type);
    if (!def) {
      state.set(nodeId, { status: 'invalid', outputs: null });
      out[nodeId] = { status: 'invalid', paid: false, estimate: null, lastCost: null, executions: 0, reason: `unknown node type ${node.type}` };
      continue;
    }
    const params = effectiveParams(registry, def, node, request.overrides);
    const ports = registry.portsFor(def, params);
    const nodeResults = results.nodes?.[nodeId];
    const incoming = workflow.graph.edges.filter((edge) => edge.to.node === nodeId);
    const upstreamKnown = incoming.every((edge) => {
      const from = state.get(edge.from.node);
      const source = analysis.nodeById.get(edge.from.node);
      const sourceDef = source && registry.get(source.type);
      const empty = sourceDef && emptyOutputsOf(sourceDef, effectiveParams(registry, sourceDef, source, request.overrides)).includes(edge.from.port);
      return empty || (from?.outputs && !from.unknownPorts?.has(edge.from.port));
    });
    const declaredListOutput = ports.outputs.some((port) => parseType(port.type)?.list);
    const mayMap = incoming.some((edge) => {
      const toPort = ports.inputs.find((port) => port.id === edge.to.port);
      if (!toPort || toPort.multiple || parseType(toPort.type)?.list) return false;
      const fromNode = analysis.nodeById.get(edge.from.node);
      const fromDef = fromNode ? registry.get(fromNode.type) : null;
      if (!fromDef) return false;
      const fromParams = effectiveParams(registry, fromDef, fromNode, request.overrides);
      // An absent list output supplies the scalar fallback, not a mapped run.
      const upstream = state.get(edge.from.node);
      if (emptyOutputsOf(fromDef, fromParams).includes(edge.from.port) ||
          (upstream?.outputs && !upstream.unknownPorts?.has(edge.from.port) && upstream.outputs[edge.from.port] === undefined)) return false;
      if (listy.get(edge.from.node)) return true;
      const fromPorts = registry.portsFor(fromDef, fromParams);
      const declared = fromPorts.outputs.find((port) => port.id === edge.from.port);
      return Boolean(parseType(declared?.type)?.list);
    });
    listy.set(nodeId, declaredListOutput || mayMap);

    let status;
    let reason;
    let reasonIssue = null;
    let outputs = null;
    let executions = 1;
    let reusedItems = 0;
    // What the node would receive now; only known while everything before it is up to date (see `upstreamKnown`).
    let inputsNow = null;
    let mapLength = null;
    let resolvedNow = null;
    let pendingItems = null;
    // what a free node with a stamp would give when it runs (def.cacheStampOutputs): the nodes behind it are planned with it
    let predicted = null;

    if (invalidNodes.has(nodeId)) {
      status = 'invalid';
      reasonIssue = invalidNodes.get(nodeId);
      reason = reasonIssue.message;
      executions = 0;
    } else if (upstreamKnown) {
      try {
        const resolved = resolveNodeInputs({ node, ports, params, edges: workflow.graph.edges, outputsOf, maxListItems: limits.maxListItems });
        const group = groups.get(nodeId);
        if (group) assertItemsFit(group, resolved, nodeResults);
        inputsNow = resolved.inputs;
        mapLength = resolved.mapLength;
        resolvedNow = resolved;
        if (mapLength !== null) pendingItems = new Set(Array.from({ length: mapLength }, (_, index) => index));
        executions = resolved.mapLength === null ? 1 : resolved.mapLength;
        // the stamp of the state the node reads besides its parameters and inputs (a book filled by plan(); none: no stamps)
        const stampInfo = stamps ? stamps.lookup(nodeId, def, params, resolved.inputs, nodeResults) : NO_STAMP;
        predicted = stampInfo.predicted;
        const key = computeCacheKey(def, params, resolved.inputs, stampInfo.stamp);
        if (keys) keys.set(nodeId, key);
        const lookupResults = retryItemResults(request, nodeId, nodeResults, key);
        const hit = findCacheHit(lookupResults, key) || (lookupResults === nodeResults ? stampInfo.adopt : null);
        const retrySingle = request.retry && request.targets.includes(nodeId) && resolved.mapLength === null;
        if (hit && !forced.has(nodeId) && !retrySingle) {
          status = 'cached';
          outputs = hit.variants[variantIndexFor(nodeResults, hit)];
        } else {
          status = forced.has(nodeId) ? 'forced' : 'stale';
          // Cache per item (SPEC §9.6): the items that are found in the results of the node do not run and cost nothing.
          // A forced node looks for none, except in a run of single items, where the items not asked for are looked up.
          const onlyItems = group ? new Set(group.items) : null;
          if (resolved.mapLength !== null && (!forced.has(nodeId) || onlyItems) && itemsCuttable(ports)) {
            const itemKeys = computeItemKeys(def, params, resolved, stampInfo.stamp);
            const finder = createItemFinder(lookupResults, ports, key, itemKeys, stampInfo.legacy ? legacyView(def, params, resolved) : null, formerItemKeys(def, params, resolved, stampInfo.stamp));
            let reused = 0;
            for (let index = 0; index < resolved.mapLength; index += 1) {
              const kept = onlyItems?.has(index) ? finder.findAsked(index) : finder.find(index);
              checkUnrequestedItem(request, nodeId, onlyItems, index, kept);
              if (kept) {
                reused += 1;
                pendingItems.delete(index);
              }
            }
            if (reused) {
              executions = resolved.mapLength - reused;
              reusedItems = reused;
            }
          }
        }
      } catch (err) {
        status = 'invalid';
        reason = err.message;
        executions = 0;
        if (request.strictItems && err.code?.startsWith('ITEMS_')) issues.push({ nodeId, level: 'error', code: err.code, message: err.message });
        // a stable code (OUTPUT_EMPTY) lets the page show the cause in its own language
        if (typeof err.code === 'string' && /^[A-Z]+(_[A-Z]+)+$/.test(err.code)) reasonIssue = { code: err.code, message: err.message, ...(errorData(err) ? { data: errorData(err) } : {}) };
      }
    } else {
      status = forced.has(nodeId) ? 'forced' : 'stale';
      executions = mayMap ? null : 1;
    }

    if (status !== 'cached' && reviewIssues.has(nodeId)) {
      status = 'invalid';
      reasonIssue = reviewIssues.get(nodeId);
      reason = reasonIssue.message;
      executions = 0;
      outputs = null;
      issues.push({ nodeId, level: 'error', ...reasonIssue });
    } else if (incoming.some((edge) => state.get(edge.from.node)?.reviewBlocked)) {
      status = 'invalid';
      reason = 'Blocked by timeline review';
      executions = 0;
      outputs = null;
    }
    const reviewBlocked = reviewIssues.has(nodeId) || incoming.some((edge) => state.get(edge.from.node)?.reviewBlocked);

    if ((status === 'stale' || status === 'forced') && !invalidNodes.has(nodeId)) {
      const availability = registry.availability(def);
      if (availability !== true) {
        status = 'unavailable';
        reason = availability;
      }
    }
    let unknownPorts = null;
    // a paid node that says it runs for free this time (predicted.free) is planned like a free one
    const freeRun = Boolean(def.paid && predicted && predicted.free === true && (status === 'stale' || status === 'forced'));
    if ((status === 'stale' || status === 'forced') && predicted && (!def.paid || freeRun)) {
      outputs = predicted.outputs;
      if (predicted.unknown?.length) unknownPorts = new Set(predicted.unknown);
    }

    const pricingInputs = inputsNow ? { inputs: inputsNow, mapLength } : estimateInputs({ node, ports, params, workflow, analysis, state, registry, request, limits });
    const pricingParams = pricingInputs.mapLength !== null || mayMap ? itemParamsOf(def, params) : params;
    if (executions === null && pricingInputs.mapLength !== null) executions = pricingInputs.mapLength;
    state.set(nodeId, { status, outputs, unknownPorts, reviewBlocked });
    resolvedNodes.set(nodeId, { inputs: inputsNow, params });

    const entry = { status, paid: def.paid && !freeRun, estimate: null, lastCost: lastNodeCost(nodeResults), executions };
    const previous = (nodeResults?.history || []).find((item) => item.id === nodeResults?.selected?.entry) || nodeResults?.history?.at(-1);
    const currentParams = cacheParams(params, def);
    const previousParams = previous?.params ? cacheParams(registry.normalizeParams(def, previous.params), def) : null;
    const changedParams = previousParams ? [...new Set([...Object.keys(currentParams), ...Object.keys(previousParams)])].filter((key) => canonicalJson(currentParams[key]) !== canonicalJson(previousParams[key])) : [];
    entry.changeReason = status === 'cached' ? 'cached' : status === 'forced' ? 'forced' : changedParams.length ? 'parameters' : !upstreamKnown ? 'upstream' : !previous ? 'no_cache' : 'inputs';
    if (changedParams.length) entry.changedParams = changedParams;
    if (freeRun) entry.free = true;
    // the node reads state of the app besides its parameters and inputs: the page shows it as out of date when that state changed
    if (typeof def.cacheStamp === 'function') entry.stamped = true;
    if (reason) entry.reason = reason;
    // Machine readable cause of an invalid node so the client can show a translated text (nodes.issue.<code>).
    if (reasonIssue) {
      entry.reasonCode = reasonIssue.code;
      if (reasonIssue.data) entry.reasonData = reasonIssue.data;
      if (reasonIssue.port) entry.reasonPort = reasonIssue.port;
    }
    if (reusedItems) entry.reusedItems = reusedItems;
    if (entry.paid && (status === 'stale' || status === 'forced' || status === 'cached')) {
      const estimateFor = (inputs) => {
        let estimate = null;
        try {
          // `connected`: the input ports with a connection (their field in params does not count then).
          const connected = new Set(incoming.map((edge) => edge.to.port));
          // `inputs`: the values the node receives now (a length that is only known from the connected media, for example), or
          // known pricing-only inputs while other inputs still have to run; stale upstream results are never used.
          estimate = normaliseCost(def.cost.estimate?.(pricingParams, { workflow, results, lastCost: entry.lastCost, nodeId, connected, config, inputs }), def.cost.unit);
        } catch (_) { /* An unresolved price keeps the historical/unknown behavior. */ }
        // A node whose price depends on something that is not known yet (a length that arrives through a connection) opts out
        // of the guess from an earlier run (cost.history: false): the plan then says "unknown" instead of a wrong amount.
        if (!estimate && def.cost.unit === 'usd' && def.cost.history !== false) estimate = lastTypeCost(workflow, results, def.type, Number(pricingParams.count) || 1);
        return estimate;
      };
      let estimate;
      if (resolvedNow && resolvedNow.mapLength !== null) {
        // Price each chosen input as reserveStep will see it. Averaging the whole list could underprice an expensive row.
        entry.itemEstimates = Array.from({ length: mapLength }, (_, index) => estimateFor(itemInputsOf(resolvedNow, index)));
        estimate = averageCost(status === 'cached' ? entry.itemEstimates : [...pendingItems].map((index) => entry.itemEstimates[index]));
      } else estimate = estimateFor(pricingInputs.inputs);
      if (status === 'cached') {
        // Nothing runs, so nothing is counted. The price of one execution is still given (`itemEstimate`) for what the page
        // offers on a finished node: making single items of its list again (the scene table).
        if (estimate) entry.itemEstimate = estimate;
      } else {
        if (executions === 0) estimate = { usd: 0 };
        entry.estimate = estimate;
        totals.paidNodes += 1;
        if (!estimate || executions === null) {
          totals.unknownNodes += 1;
        } else {
          totals.usd += (estimate.usd || 0) * executions;
          totals.credits += (estimate.credits || 0) * executions;
        }
        if (unusedIds.has(nodeId)) {
          entry.unused = true;
          totals.unusedNodes = (totals.unusedNodes || 0) + 1;
          if (estimate && executions !== null) totals.unusedUsd = (totals.unusedUsd || 0) + (estimate.usd || 0) * executions;
        }
      }
    }
    if (entry.paid && (status === 'stale' || status === 'forced') && typeof def.cost.followup === 'function') {
      try {
        entry.followup = def.cost.followup(params, { workflow, results, nodeId, config, inputs: pricingInputs.inputs, registry, overrides: request.overrides });
      } catch (_) { /* a future step is optional information */ }
    }
    out[nodeId] = entry;
  }

  return {
    mode: request.mode,
    targets: request.targets,
    force: request.force,
    order: analysis.order,
    nodes: out,
    issues,
    valid: !issues.some((issue) => issue.level === 'error'),
    totals,
    ...(request.unused ? { unused: request.unused } : {})
  };
}

// Rough cost of ONE run of a graph that is not a workflow yet (a starter template, SPEC §15). It reuses the plan
// estimates of computePlan with every availability check switched off, so a missing key does not hide the price.
// A graph with a list counts one list item, unless `runs(nodeId, entry)` knows better (how often a node runs when the
// list length is fixed), or answers null: the length is not known before the run (a node makes the list), so the price of
// the node is not either. unknownNodes are paid nodes without an estimate (no price table, no earlier run) and those.
// Returns { paidNodes, unknownNodes, usd, credits }.
function estimateGraph(graph, { registry = nodeRegistry.registry, limits = resolveLimits(), runs = () => 1 } = {}) {
  const workflow = { graph };
  const ready = { ...registry, availability: () => true };
  const request = normaliseRequest({ mode: 'all' }, workflow, ready);
  const plan = computePlan({ workflow, results: { nodes: {} }, request, registry: ready, limits });
  const out = { paidNodes: 0, unknownNodes: 0, usd: 0, credits: 0 };
  for (const [nodeId, entry] of Object.entries(plan.nodes)) {
    if (!entry.paid) continue;
    out.paidNodes += 1;
    if (!entry.estimate) {
      out.unknownNodes += 1;
      continue;
    }
    const known = runs(nodeId, entry);
    if (known === null) {
      out.unknownNodes += 1;
      continue;
    }
    const times = known || 1;
    out.usd += (entry.estimate.usd || 0) * times;
    out.credits += (entry.estimate.credits || 0) * times;
  }
  return out;
}

/* ---------- engine ---------- */

// The place of a film in the render queue (WP54, lib/render-queue.js filmStatus), or null.
function defaultFilmStatus(group) {
  try {
    const queue = require('../rendernode').queue();
    return queue && typeof queue.filmStatus === 'function' ? queue.filmStatus({ group }) : null;
  } catch (_) {
    return null;
  }
}

// What a node shows while its film waits for the render queue: the phase and plain numbers, nothing about other films.
function cleanQueueInfo(info) {
  if (!isPlainObject(info) || !['queued', 'starting', 'rendering'].includes(info.phase)) return null;
  const out = { phase: info.phase };
  for (const key of ['position', 'total', 'chunk', 'chunks', 'etaSeconds']) {
    if (Number.isFinite(info[key]) && info[key] >= 0) out[key] = Math.round(info[key]);
  }
  return out;
}

function createEngine({
  store = workflowsStore.defaultStore,
  registry = nodeRegistry.registry,
  events = eventsLib,
  getConfig = () => ({}),
  limits: limitOverrides,
  filmStatus = defaultFilmStatus,
  checkTimelineReview = null
} = {}) {
  const limits = resolveLimits(limitOverrides);
  const active = new Map();
  // Bounded per-engine deduplication, including repeated plans/runs of the same stale edit.
  const staleItemEditWarnings = new Set();
  const localJobs = createSemaphore(limits.localJobs);

  async function reviewIssue(context) {
    if (context.params.review !== 'required' || typeof registry.get(context.node.type)?.timeline !== 'function') return null;
    const checked = checkTimelineReview ? await checkTimelineReview(context) : null;
    if (checked?.approved === true) return null;
    return { code: 'TIMELINE_REVIEW_OPEN', message: 'Timeline clips need approval',
      data: { open: checked?.open || 0, total: checked?.total || 0 } };
  }

  async function loadContext(workflowId, request) {
    const { workflow, results } = await store.getWorkflow(workflowId);
    const normalised = normaliseRequest(request, workflow, registry);
    checkItemsRequest(normalised, results);
    await prepareNodes(workflow, normalised);
    return { workflow, results, request: normalised };
  }

  // Some checks of a node need data that is only cached (the references a Higgsfield model takes): validation reads the
  // cache without I/O. Before a plan or a run the data of the nodes that will run is therefore loaded (`def.prepare(params)`),
  // so a cold or expired cache cannot let a run through that the page shows as invalid. A failure or a slow answer
  // leaves the data unknown (the node then checks again when it runs); it never fails the plan or the run.
  async function prepareNodes(workflow, request) {
    const jobs = [];
    // what a participant may not run is not asked for either (the plan blocks it)
    const prepareViewer = access.viewerOf({ kubleUser: request.user });
    for (const nodeId of analyse(workflow, request).required) {
      const node = workflow.graph.nodes.find((item) => item.id === nodeId);
      const def = node ? registry.get(node.type) : null;
      if (def && typeof def.prepare === 'function' && !nodeRegistry.blockedFor(def, prepareViewer)) jobs.push({ def, params: effectiveParams(registry, def, node, request.overrides) });
    }
    if (!jobs.length) return;
    let timer = null;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(resolve, limits.prepareTimeoutMs);
      if (timer.unref) timer.unref();
    });
    try {
      await Promise.race([Promise.all(jobs.map(async ({ def, params }) => {
        try {
          await def.prepare(params, { config: getConfig() || {} });
        } catch (_) {
          // unknown stays unknown
        }
      })), timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  // Dry run of a run request: per-node status (cached / stale / forced / unavailable / invalid),
  // paid flag, cost estimate, last cost and totals.
  //
  // For a participant (or guest) the plan also says what the run may not do and what the budget allows:
  //   blocked  [{ nodeId, feature: 'higgsfield' }]  nodes that would run but are not available for the account
  //   budget   { limitUsd, spentUsd, reservedUsd, remainingUsd, since, estimateUsd, enough, code? } (code: BUDGET_EXHAUSTED | BUDGET_INSUFFICIENT)
  async function plan(workflowId, request = {}) {
    const { workflow, results, request: normalised } = await loadContext(workflowId, request);
    const computed = await planWithStamps(workflow, results, normalised);
    const viewer = access.viewerOf({ kubleUser: normalised.user });
    if (!access.isRestricted(viewer)) return computed;
    computed.blocked = restrictedNodes(computed, workflow, viewer);
    for (const item of computed.blocked) {
      Object.assign(computed.nodes[item.nodeId], { status: 'unavailable', reason: 'Not available for your account', reasonCode: 'role_restricted' });
    }
    const snapshot = await budget.status(viewer);
    const estimateUsd = computed.totals.usd;
    const paid = computed.totals.paidNodes > 0;
    const exhausted = snapshot.remainingUsd <= budget.REMAINING_EPSILON;
    const insufficient = !exhausted && estimateUsd > snapshot.remainingUsd + budget.REMAINING_EPSILON;
    computed.budget = {
      ...snapshot,
      estimateUsd,
      enough: !paid || (!exhausted && !insufficient),
      ...(paid && exhausted ? { code: 'BUDGET_EXHAUSTED' } : paid && insufficient ? { code: 'BUDGET_INSUFFICIENT' } : {})
    };
    return computed;
  }

  // The cache key a node has right now (its parameters, what it receives, its stamp), or null while that is not known: a node before
  // it is not up to date, the node is invalid or unknown. Free and without side effects, like a plan. The page asks for it when the user
  // chooses an entry of the history by hand, so the choice can be tied to the state it was made in (findCacheHit).
  async function cacheKeyNow(workflowId, nodeId, request = {}) {
    try {
      const { workflow, results, request: normalised } = await loadContext(workflowId, { user: request.user, uiLang: request.uiLang, mode: 'node', nodeIds: [nodeId] });
      const keys = new Map();
      await planWithStamps(workflow, results, normalised, keys);
      return keys.get(nodeId) || null;
    } catch (_) {
      return null;
    }
  }

  // Cheap resource checks before any run reservation or executor (including paid predecessors).
  // Cached/empty branches do not need the resource again; hooks receive the initiating viewer.
  async function preflightIssues(workflow, computed, request, results, resolvedNodes = new Map()) {
    const issues = [];
    for (const nodeId of computed.order) {
      const entry = computed.nodes[nodeId];
      if (!entry || entry.status === 'cached' || entry.executions === 0) continue;
      const node = workflow.graph.nodes.find((item) => item.id === nodeId);
      const def = registry.get(node?.type);
      const viewer = access.viewerOf({ kubleUser: request.user });
      if (typeof def?.preflight !== 'function' || nodeRegistry.blockedFor(def, viewer)) continue;
      try {
        await def.preflight(effectiveParams(registry, def, node, request.overrides), {
          user: request.user, viewer, uiLang: request.uiLang, config: getConfig() || {},
          workflowId: workflow.id, sessionId: workflow.sessionId, nodeId,
          inputs: resolvedNodes.get(nodeId)?.inputs || {}, results, log: () => {}
        });
      } catch (err) {
        issues.push({ level: 'error', nodeId, code: err.code || 'PREFLIGHT_FAILED', message: err.message,
          data: err.data, preflight: true });
      }
    }
    return issues;
  }
  function rejectPreflight(computed) {
    const issue = computed.issues.find((entry) => entry.preflight);
    if (issue) throw engineError(issue.code, issue.message, { nodeId: issue.nodeId, ...(issue.data ? { data: issue.data } : {}) });
  }

  // computePlan with the cache stamps of the nodes that have a hook (def.cacheStamp). A node's stamp needs its inputs, and those are
  // only known when everything before it is up to date, so the plan is computed again for as long as it asks for stamps it has not
  // got (at most one round per stamped node). Without a stamped node this is one computePlan.
  async function planWithStamps(workflow, results, request, keys = null) {
    const stamps = createStampBook();
    const config = getConfig() || {};
    const contextOf = (nodeId) => ({ user: request.user, uiLang: request.uiLang, forced: request.force === true, config, sessionId: workflow.sessionId, workflowId: workflow.id, nodeId, log: () => {} });
    const rounds = workflow.graph.nodes.filter((node) => typeof registry.get(node.type)?.cacheStamp === 'function').length + 1;
    let computed;
    const resolvedNodes = new Map();
    for (let round = 0; round < rounds; round += 1) {
      computed = computePlan({ workflow, results, request, registry, limits, config, stamps, resolvedNodes, keys });
      if (!stamps.pending()) break;
      await stamps.fill(contextOf);
    }
    if (stamps.pending()) {
      await stamps.fill(contextOf);
      computed = computePlan({ workflow, results, request, registry, limits, config, stamps, resolvedNodes, keys });
    }
    const reviewIssues = new Map();
    for (const nodeId of computed.order) {
      if (computed.nodes[nodeId].status === 'cached') continue;
      const resolved = resolvedNodes.get(nodeId);
      if (!resolved?.inputs) continue;
      const node = workflow.graph.nodes.find((entry) => entry.id === nodeId);
      const issue = await reviewIssue({ workflow, results, node, ...resolved });
      if (issue) reviewIssues.set(nodeId, issue);
    }
    if (reviewIssues.size) computed = computePlan({ workflow, results, request, registry, limits, config, stamps, reviewIssues });
    computed.issues.push(...await preflightIssues(workflow, computed, request, results, resolvedNodes));
    // Convert only this participant's credit-priced estimates; internal runs keep credits.
    const viewer = access.viewerOf({ kubleUser: request.user });
    for (const provider of ['higgsfield', 'magnific']) {
      if (!access.isParticipant(viewer) || !access[`${provider}Allowed`](viewer)) continue;
      const rate = require('../settings').getPreference(`${provider}UsdPerCredit`);
      for (const [nodeId, entry] of Object.entries(computed.nodes)) {
        const node = workflow.graph.nodes.find((n) => n.id === nodeId);
        if (nodeRegistry.providerOf(registry.get(node?.type) || {}) !== provider) continue;
        if (Number.isFinite(entry.executions)) computed.totals.usd += (entry.estimate?.credits || 0) * entry.executions * rate;
        for (const estimate of [entry.estimate, entry.itemEstimate, ...(entry.itemEstimates || [])]) {
          if (Number.isFinite(estimate?.credits)) estimate.usd = estimate.credits * rate;
        }
      }
    }
    if (computed.totals.credits > 0) computed.totals.creditsUsd = creditsInUsd(computed, workflow, viewer);
    return computed;
  }

  // The credits of the plan that totals.usd does not hold yet, in USD at the rates of the settings (usdPerCredit of Higgsfield and
  // Magnific): what the automatic cost approval of the page compares with its limit, next to totals.usd (only set when the plan has credits); null
  // when a counted step has credits but no rate is set (then the page asks as before).
  function creditsInUsd(computed, workflow, viewer) {
    let usd = 0;
    for (const [nodeId, entry] of Object.entries(computed.nodes)) {
      const credits = entry.estimate?.credits;
      if (!Number.isFinite(credits) || credits <= 0 || !Number.isFinite(entry.executions)) continue;
      const node = workflow.graph.nodes.find((n) => n.id === nodeId);
      const provider = nodeRegistry.providerOf(registry.get(node?.type) || {});
      // a participant's credits of these providers are already in totals.usd (above)
      if (['higgsfield', 'magnific'].includes(provider) && access.isParticipant(viewer) && access[`${provider}Allowed`](viewer)) continue;
      const rate = ['higgsfield', 'magnific'].includes(provider) ? Number(require('../settings').getPreference(`${provider}UsdPerCredit`)) : NaN;
      if (!Number.isFinite(rate) || rate <= 0) return null;
      usd += credits * entry.executions * rate;
    }
    return Math.round(usd * 1e9) / 1e9;
  }

  // Nodes of the plan that would run but are restricted for participants.
  function restrictedNodes(computed, workflow, viewer) {
    const byId = new Map(workflow.graph.nodes.map((node) => [node.id, node]));
    const blocked = [];
    for (const [nodeId, entry] of Object.entries(computed.nodes)) {
      if (entry.status === 'cached' || entry.status === 'invalid') continue;
      const def = registry.get(byId.get(nodeId)?.type);
      if (nodeRegistry.blockedFor(def, viewer)) blocked.push({ nodeId, feature: nodeRegistry.providerOf(def) });
    }
    return blocked;
  }

  function statusSnapshot(state) {
    const nodes = {};
    for (const [nodeId, entry] of Object.entries(state.record.nodes)) nodes[nodeId] = entry.status;
    return nodes;
  }

  function activeRun(workflowId) {
    const state = active.get(workflowId);
    if (!state || !state.record) return null;
    return { runId: state.record.id, mode: state.record.mode, nodes: statusSnapshot(state), nodeRenders: Object.fromEntries(Object.entries(state.record.nodes).map(([id, entry]) => [id, entry.render || null])), status: state.record.status, approval: state.record.approval || null, accounting: state.record.accounting };
  }

  // True from the moment a run is asked for, also while it still loads the results and plans (activeRun is null until the record exists).
  // What must not change the results of a workflow (deleting results or the workflow) asks this, not activeRun.
  function isBusy(workflowId) {
    return active.has(workflowId);
  }

  function emit(state, event) {
    events.emit(state.workflowId, event);
  }

  function setStatus(state, nodeId, status, extra = {}) {
    const previous = state.record.nodes[nodeId] || {};
    state.record.nodes[nodeId] = { ...previous, status, ...(extra.entry ? { entry: extra.entry } : {}), ...(extra.message ? { message: extra.message } : {}), ...(extra.code ? { code: extra.code } : {}), ...(extra.data ? { data: extra.data } : {}) };
    if ('render' in extra) state.record.nodes[nodeId].render = extra.render;
    const event = { type: 'node_status', runId: state.record.id, nodeId, status };
    if (state.record.nodes[nodeId].render !== undefined) event.render = state.record.nodes[nodeId].render;
    if (extra.message) event.message = extra.message;
    if (extra.code) event.code = extra.code;
    if (extra.data) event.data = extra.data;
    if (extra.progress) event.progress = extra.progress;
    // the place of the film in the render queue (WP54): only in the event, the run record does not keep it
    if (extra.queue) event.queue = extra.queue;
    emit(state, event);
    if (!['queued', 'running', 'waiting_job'].includes(status)) persist(state);
  }

  // Serialised, best-effort writes of the run record while the run is in progress.
  function persist(state) {
    state.writeChain = state.writeChain
      .then(() => store.writeRun(state.workflowId, state.record))
      .catch((err) => console.warn(`[nodes] run record write failed: ${err.message}`));
    return state.writeChain;
  }

  function addCost(state, cost) {
    if (!cost) return;
    state.record.cost.usd += cost.usd || 0;
    state.record.cost.credits += cost.credits || 0;
    emit(state, { type: 'run_cost', runId: state.record.id, usd: state.record.cost.usd, credits: state.record.cost.credits });
  }

  function toolEventLabel(event) {
    if (!event || typeof event !== 'object') return null;
    if (event.type === 'tool_start' || event.type === 'tool_progress') return event.label || event.tool || null;
    if (event.type === 'video_job' || event.type === 'generation_job') return `Job submitted (${event.assetId || event.jobId})`;
    return null;
  }

  // Executor context (SPEC §9.5). `slot` is the pool slot of the running execution.
  function buildContext(state, node, def, signal, slot, itemIndex, attempt, lookup = null) {
    const workflow = state.workflow;
    const log = (label) => {
      if (label) emit(state, { type: 'node_log', runId: state.record.id, nodeId: node.id, label: String(label).slice(0, 500) });
    };
    const config = state.config;
    let openWaits = 0;
    // The renders of this execution are one film in the render queue (WP54): its chunks share the group, so the person sees one
    // place in the queue, not one per chunk.
    const renderGroup = `${state.record.id}:${node.id}${itemIndex === undefined ? '' : `:${itemIndex}`}`;
    const queueWatch = { timer: null, key: '', at: 0 };
    // While the node waits, the place of its film is looked up every queuePollMs and sent with the status when it changed (and
    // every 15 s, for a page that connected later). A wait for anything but a render of the queue finds nothing and stops.
    function watchQueue() {
      if (queueWatch.timer || typeof filmStatus !== 'function') return;
      const check = (first) => {
        if (openWaits === 0 || signal.aborted) return false;
        let info = null;
        try {
          info = cleanQueueInfo(filmStatus(renderGroup));
        } catch (_) {
          info = null;
        }
        const key = info ? JSON.stringify(info) : '';
        if (first && !info) return false;
        if (key === queueWatch.key && Date.now() - queueWatch.at < 15000) return true;
        queueWatch.key = key;
        queueWatch.at = Date.now();
        setStatus(state, node.id, 'waiting_job', info ? { queue: info } : {});
        return true;
      };
      if (!check(true)) return;
      queueWatch.timer = setInterval(() => check(false), limits.queuePollMs);
      queueWatch.timer.unref?.();
    }
    function unwatchQueue() {
      if (queueWatch.timer) clearInterval(queueWatch.timer);
      queueWatch.timer = null;
      queueWatch.key = '';
    }
    return {
      workflowId: state.workflowId,
      runId: state.record.id,
      nodeId: node.id,
      itemIndex,
      // The person asked for this node to run again ("run again" on it) AND it has a finished result that this run puts aside: a node
      // that keeps paid work of an earlier run (a long video edited in parts) makes it again. After a run that failed there is no
      // result to put aside, so "run again" then means "go on" and the finished work is kept (a part that failed must never make the
      // finished ones cost again). `forcedSince` (ISO time) is the time of that result: work that is newer was made after it, by a run
      // of this kind that did not get to the end, and is kept as well.
      forced: state.rerunOver.has(node.id),
      forcedSince: state.rerunOver.get(node.id) || null,
      // What the plan reserved for this node when the run started (USD; 0 where its price was not known then). A node that learns
      // its price only while it runs (a long upload cut into parts) reserves the rest itself.
      reservedUsd: state.reservedUsd.get(node.id) || 0,
      sessionId: workflow.sessionId,
      user: state.request.user,
      uiLang: state.request.uiLang,
      config,
      signal,
      toolCtx: {
        nodeView: true,
        nodeId: node.id,
        runSignal: state.controller.signal,
        sessionId: workflow.sessionId,
        config,
        user: state.request.user,
        signal,
        // The reservation of this run (participants): the paid calls of its nodes count against the plan.
        budgetKey: state.budgetGrant?.key || null,
        renderGroup,
        onRenderStatus(info) {
          if (signal.aborted || !['running', 'waiting_job', 'queued'].includes(state.record.nodes[node.id]?.status)) return;
          state.renderJobs = state.renderJobs || new Map();
          const jobs = state.renderJobs.get(node.id) || new Map();
          jobs.set(info.jobId, info);
          state.renderJobs.set(node.id, jobs);
          const render = renderStatus(jobs);
          if (JSON.stringify(render) === JSON.stringify(state.record.nodes[node.id].render || null)) return;
          setStatus(state, node.id, state.record.nodes[node.id].status, { render });
          persist(state);
        },
        emit: (event) => log(toolEventLabel(event))
      },
      log,
      // A provider job was started and may not be waited for (a node that starts several and fails before it waits): it is remembered
      // for the end of the run, where a job that is still open takes over its share of the budget reservation of the run.
      watchJob(job) {
        const jobId = typeof job === 'string' ? job : job?.jobId;
        const assetId = typeof job === 'string' ? undefined : job?.assetId;
        if (jobId) {
          state.watchedJobs.set(assetId || jobId, { jobId, assetId });
          if (attempt && !attempt.refs.some((ref) => ref.jobId === jobId && ref.assetId === assetId)) attempt.refs.push({ jobId, assetId });
          state.record.providerJobs = [...state.watchedJobs.values()];
          persist(state);
        }
      },
      // Waits for an async provider job written by the poller. The pool slot is handed back while waiting.
      // Several waits of one node at the same time (the parts of a long video): the status says "waiting" and the slot stays
      // free until the LAST wait has ended; the first one to end does not make the node "running" again while the others still wait.
      async waitForJob(job, options = {}) {
        const jobId = typeof job === 'string' ? job : job?.jobId;
        const assetId = typeof job === 'string' ? undefined : job?.assetId;
        // Remembered for the end of the run: a job that is still open then keeps its own budget reservation.
        if (jobId) {
          state.watchedJobs.set(assetId || jobId, { jobId, assetId });
          if (attempt && !attempt.refs.some((ref) => ref.jobId === jobId && ref.assetId === assetId)) attempt.refs.push({ jobId, assetId });
          state.record.providerJobs = [...state.watchedJobs.values()];
          persist(state);
        }
        openWaits += 1;
        setStatus(state, node.id, 'waiting_job', queueWatch.key ? { queue: JSON.parse(queueWatch.key) } : {});
        slot?.release();
        watchQueue();
        try {
          return await jobsLib.waitForSessionJob(workflow.sessionId, jobId, {
            assetId,
            signal,
            timeoutMs: options.timeoutMs || limits.asyncTimeoutMs,
            intervalMs: options.intervalMs || limits.jobPollMs
          });
        } finally {
          openWaits -= 1;
          if (openWaits === 0) {
            unwatchQueue();
            if (slot && !signal.aborted) {
              await slot.reacquire(signal).catch(() => {});
              // another wait began while the slot was asked for: it is waiting again, so the slot goes back
              if (openWaits > 0) slot.release();
            }
            if (!signal.aborted && openWaits === 0) setStatus(state, node.id, 'running');
          }
        }
      },
      // The variants of the earlier results of this node (newest first): a node that makes a file the same every time (the logo of a
      // branding) looks here for the file it made before, so an unchanged file keeps its asset.
      history: (state.results?.nodes?.[node.id]?.history || []).slice(0, 50),
      // The result this node (or this item of its list) already holds for other params, with the inputs of now (WP56): a node with feedback
      // notes asks for the one without them (cachedResult({ feedback: {} })) and makes the note's change on it. Returns the variant
      // ({ portId: value }) or null; never runs anything and costs nothing.
      cachedResult: (overrides) => (lookup ? lookup(overrides) : Promise.resolve(null)),
      earlierVariants: () => (state.results?.nodes?.[node.id]?.history || []).slice(0, 50).flatMap((entry) => entry.variants || []),
      saveOutputFile: (options) => assetsLib.saveOutputFile(workflow.sessionId, options),
      // Server-wide gate for local ffmpeg work (max limits.localJobs at a time).
      async withLocalSlot(fn) {
        await localJobs.acquire(signal);
        try {
          return await fn();
        } finally {
          localJobs.release();
        }
      }
    };
  }

  function normaliseExecResult(def, ports, result) {
    if (!isPlainObject(result) || !Array.isArray(result.variants) || !result.variants.length) {
      throw new Error('Node returned no variants');
    }
    const outputIds = new Set(ports.outputs.map((port) => port.id));
    for (const variant of result.variants) {
      if (!isPlainObject(variant)) throw new Error('Node returned an invalid variant');
      for (const [portId, value] of Object.entries(variant)) {
        if (!outputIds.has(portId)) throw new Error(`Node returned unknown output ${portId}`);
        if (!isValue(value)) throw new Error(`Node returned an invalid value for ${portId}`);
        const port = ports.outputs.find((item) => item.id === portId);
        const adapted = adaptValue(value, port.type);
        if (adapted.error) throw new Error(`Output ${portId}: ${adapted.error}`);
      }
    }
    const usd = Number.isFinite(result.cost?.usd) && result.cost.usd >= 0 ? result.cost.usd : null;
    const credits = Number.isFinite(result.cost?.credits) && result.cost.credits >= 0 ? result.cost.credits : null;
    const cost = { usd, credits };
    // the model a paid node really used (image nodes), kept so the plan can price the next run by the last cost of that model
    if (typeof result.cost?.model === 'string' && result.cost.model.trim()) cost.model = result.cost.model.trim().slice(0, 200);
    // Keep the reference count with image costs so later estimates do not add it twice.
    if (Number.isInteger(result.cost?.referenceCount) && result.cost.referenceCount > 0) cost.referenceCount = result.cost.referenceCount;
    return { variants: result.variants, cost };
  }

  function publishAccounting(state) {
    state.record.executionBookedUsd = state.bookedUsd;
    state.record.accounting = { ...state.record.accounting, bookedUsd: state.bookedUsd,
      reservedUsd: state.heldUsd, financiallyComplete: false };
    emit(state, { type: 'run_accounting', runId: state.runId, accounting: state.record.accounting });
    persist(state);
  }

  async function reconcileAccounting(state) {
    const pending = state.record.accountingAttempts.filter((attempt) => attempt.status !== 'running' && !attempt.reconciled && !Number.isFinite(attempt.usd) && attempt.refs.length);
    if (!pending.length) return;
    const sessionStore = require('../store');
    let session;
    try { session = await sessionStore.readSession(state.workflow.sessionId); } catch (_) { return; }
    let changed = false;
    for (const attempt of pending) {
      const jobs = attempt.refs.map((ref) => sessionStore.findSessionJob(session?.jobs || [], ref));
      const settled = jobs.filter((job) => job && !sessionStore.jobNeedsAccounting(job) && Number.isFinite(job.cost));
      const booked = settled.reduce((sum, job) => sum + job.cost, 0);
      const remaining = jobs.every((job) => job && !sessionStore.jobNeedsAccounting(job)) ? 0 : Math.max(0, attempt.reservedUsd - booked);
      if (booked !== (attempt.accountedUsd || 0) || remaining !== (attempt.remainingHeldUsd ?? attempt.reservedUsd)) changed = true;
      state.bookedUsd += booked - (attempt.accountedUsd || 0);
      state.heldUsd += remaining - (attempt.remainingHeldUsd ?? attempt.reservedUsd);
      attempt.reconciled = jobs.every((job) => job && !sessionStore.jobNeedsAccounting(job));
      attempt.accountedUsd = booked;
      attempt.remainingHeldUsd = remaining;
    }
    if (changed) publishAccounting(state);
  }

  async function reserveStep(state, node, def, inputs, params, slot) {
    if (!def.paid) return 0;
    const stamp = await resolveStamp(def, params, inputs, state.results.nodes[node.id], {
      user: state.request.user, uiLang: state.request.uiLang, forced: state.rerunOver.has(node.id), forcedSince: state.rerunOver.get(node.id) || null,
      config: state.config, sessionId: state.workflow.sessionId, workflowId: state.workflowId, nodeId: node.id, log: () => {}
    });
    const free = stamp.predicted?.free === true;
    if (state.record.maxUsd !== undefined) await reconcileAccounting(state);
    let estimate = null;
    try {
      const connected = new Set(state.workflow.graph.edges.filter((edge) => edge.to.node === node.id).map((edge) => edge.to.port));
      estimate = normaliseCost(def.cost.estimate?.(params, { workflow: state.workflow, results: state.results,
        nodeId: node.id, config: state.config, inputs, connected, lastCost: lastNodeCost(state.results.nodes[node.id]) }), def.cost.unit);
    } catch (_) { /* A price that cannot be resolved stays unknown. */ }
    if (!estimate && def.cost.unit === 'usd' && def.cost.history !== false) estimate = lastTypeCost(state.workflow, state.results, def.type, Number(params.count) || 1);
    const creditProvider = nodeRegistry.providerOf(def);
    const participantCredits = ['higgsfield', 'magnific'].includes(creditProvider) && def.cost.unit === 'credits' && access.isParticipant(access.viewerOf({ kubleUser: state.request.user }));
    const creditUsd = participantCredits && Number.isFinite(estimate?.credits) ? estimate.credits * require('../settings').getPreference(`${creditProvider}UsdPerCredit`) : null;
    const price = free ? 0 : creditUsd ?? estimate?.usd ?? (def.cost.unit === 'credits' && Number.isFinite(estimate?.credits) ? 0 : null);
    const usd = Number.isFinite(price) && price >= 0 ? price : null;
    while (state.record.maxUsd !== undefined && ((state.record.requireKnownPrices && !Number.isFinite(usd)) || state.bookedUsd + state.heldUsd + (usd || 0) > state.record.maxUsd + 1e-6)) {
      if (state.controller.signal.aborted) throw jobsLib.abortError();
      state.record.status = 'awaiting_approval';
      state.record.approval = { nodeId: node.id, estimatedUsd: usd ?? null,
        requiredUsd: Number.isFinite(usd) ? state.bookedUsd + state.heldUsd + usd : null, maxUsd: state.record.maxUsd };
      setStatus(state, node.id, 'awaiting_approval');
      slot.release();
      await new Promise((resolve, reject) => {
        if (state.controller.signal.aborted) return reject(jobsLib.abortError());
        const abort = () => { state.approvals.delete(wake); reject(jobsLib.abortError()); };
        const wake = () => { state.controller.signal.removeEventListener('abort', abort); resolve(); };
        state.approvals.add(wake);
        state.controller.signal.addEventListener('abort', abort, { once: true });
        emit(state, { type: 'run_approval', runId: state.runId, approval: state.record.approval });
      });
      await slot.reacquire(state.controller.signal);
      await reconcileAccounting(state);
    }
    if (state.controller.signal.aborted) throw jobsLib.abortError();
    const held = Number.isFinite(usd) ? usd : 0;
    state.heldUsd += held;
    if (state.record.maxUsd !== undefined) publishAccounting(state);
    setStatus(state, node.id, 'running');
    return held;
  }

  async function resume(workflowId, runId, request = {}) {
    // Approval continues the initiating run: keep its language even if the interface was switched while it waited.
    if (request.uiLang !== undefined && !languageLib.SUPPORTED.includes(request.uiLang)) throw engineError('INVALID_REQUEST', 'uiLang must be de, en or es');
    const state = active.get(workflowId);
    if (!state || state.runId !== runId || state.record.status !== 'awaiting_approval') throw engineError('INVALID_REQUEST', 'Run is not awaiting approval');
    rejectPreflight(await planWithStamps(state.workflow, state.results, state.request));
    await reconcileAccounting(state);
    if (!Number.isFinite(request.maxUsd) || request.maxUsd < Math.max(state.record.maxUsd || 0, state.bookedUsd + state.heldUsd)) throw engineError('INVALID_REQUEST', 'maxUsd must cover the committed amount and cannot decrease');
    if (request.requireKnownPrices !== undefined && typeof request.requireKnownPrices !== 'boolean') throw engineError('INVALID_REQUEST', 'requireKnownPrices must be a boolean');
    state.record.maxUsd = request.maxUsd;
    state.record.requireKnownPrices = request.requireKnownPrices !== false;
    state.record.status = 'running';
    state.record.approval = null;
    await persist(state);
    emit(state, { type: 'run_approval', runId, approval: null });
    const waiters = [...state.approvals];
    state.approvals.clear();
    waiters.forEach((wake) => wake());
    return true;
  }

  async function accountingFor(workflowId, record) {
    const live = active.get(workflowId);
    if (live?.runId === record.id) await reconcileAccounting(live);
    const current = live?.runId === record.id ? live.record : record;
    const result = JSON.parse(JSON.stringify(current));
    if (result.status === 'awaiting_approval' && live?.runId !== record.id) {
      result.status = 'interrupted';
      result.approval = null;
    }
    if (!result.accounting) return result;
    const refs = result.providerJobs || [];
    try {
      const workflow = live?.runId === record.id ? live.workflow : await store.readWorkflow(workflowId);
      const sessionStore = require('../store');
      const session = refs.length ? await sessionStore.readSession(workflow.sessionId) : null;
      const jobs = refs.map((ref) => sessionStore.findSessionJob(session?.jobs || [], ref));
      let settledExtra = 0;
      let unresolved = false;
      let unknownCost = false;
      let outstanding = 0;
      for (const attempt of result.accountingAttempts || []) {
        if (Number.isFinite(attempt.usd)) continue;
        const related = attempt.refs.map((ref) => sessionStore.findSessionJob(session?.jobs || [], ref));
        const settled = related.filter((job) => job && !sessionStore.jobNeedsAccounting(job) && Number.isFinite(job.cost));
        const booked = settled.reduce((sum, job) => sum + job.cost, 0);
        settledExtra += booked - (attempt.accountedUsd || 0);
        if (attempt.status !== 'running' && attempt.status !== 'failed' && (!related.length || related.some((job) => job && !sessionStore.jobNeedsAccounting(job) && !Number.isFinite(job.cost)))) unknownCost = true;
        if (related.some((job) => !job || sessionStore.jobNeedsAccounting(job))) {
          unresolved = true;
          outstanding += Math.max(0, attempt.reservedUsd - booked);
        }
      }
      result.accounting.bookedUsd = (current.executionBookedUsd ?? current.accounting.bookedUsd ?? 0) + settledExtra;
      result.accounting.unresolvedUsd = unresolved;
      result.accounting.unknownCost = unknownCost;
      result.accounting.openJobs = jobs.filter((job) => !job || sessionStore.jobNeedsAccounting(job)).length;
      const terminal = !['running', 'awaiting_approval'].includes(result.status);
      if (terminal) result.accounting.reservedUsd = outstanding;
      for (const attempt of result.accountingAttempts || []) {
        if (!Number.isFinite(attempt.usd)) continue;
        for (const ref of attempt.refs) {
          const job = sessionStore.findSessionJob(session?.jobs || [], ref);
          if (!job || sessionStore.jobNeedsAccounting(job)) {
            const pending = Number.isFinite(job?.cost) ? job.cost : attempt.usd / attempt.refs.length;
            result.accounting.bookedUsd = Math.max(0, result.accounting.bookedUsd - pending);
            result.accounting.reservedUsd += pending;
          }
        }
      }
      result.accounting.financiallyComplete = terminal && result.accounting.openJobs === 0 && !result.accounting.unresolvedUsd;
      if (terminal && result.accounting.openJobs === 0 && !result.accounting.unresolvedUsd) result.accounting.reservedUsd = 0;
    } catch (_) { result.accounting.financiallyComplete = false; }
    return result;
  }

  // Runs one execute() call with its own abort controller (linked to the run) and timeout.
  async function executeWithLimits(state, node, def, ports, inputs, params, slot, itemIndex, lookup = null) {
    const held = await reserveStep(state, node, def, inputs, params, slot);
    const attempt = { reservedUsd: held, refs: [], status: 'running' };
    if (def.paid) state.record.accountingAttempts.push(attempt);
    const controller = new AbortController();
    const onRunAbort = () => controller.abort();
    if (state.controller.signal.aborted) controller.abort();
    else state.controller.signal.addEventListener('abort', onRunAbort, { once: true });
    const timeoutMs = def.timeoutMs || (def.async ? limits.asyncTimeoutMs : limits.syncTimeoutMs);
    let timer;
    let timedOut = false;
    const timeout = new Promise((_resolve, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        reject(engineError('NODE_TIMEOUT', `Timed out after ${Math.round(timeoutMs / 1000)} s`));
        controller.abort();
      }, timeoutMs);
    });
    try {
      const ctx = buildContext(state, node, def, controller.signal, slot, itemIndex, attempt, lookup);
      const raw = await Promise.race([Promise.resolve().then(() => def.execute(ctx, inputs, params)), timeout]);
      // The poller journals async credit-provider charges once; the engine reports that same charge in its history.
      if (isRestrictedDef(def) && attempt.refs.length && access.isParticipant(access.viewerOf({ kubleUser: state.request.user }))) {
        const sessions = require('../store');
        const session = await sessions.readSession(state.workflow.sessionId);
        const charged = attempt.refs.map((ref) => sessions.findSessionJob(session.jobs, ref)).filter((job) => job && Number.isFinite(job.usd));
        if (charged.length === attempt.refs.length) raw.cost = {
          usd: charged.reduce((sum, job) => sum + job.usd, 0),
          ...(charged.every((job) => Number.isFinite(job.credits)) ? { credits: charged.reduce((sum, job) => sum + job.credits, 0) } : {})
        };
      }
      const result = normaliseExecResult(def, ports, raw);
      attempt.status = 'completed';
      attempt.usd = result.cost.usd ?? (def.cost?.unit === 'credits' && result.cost.credits !== null ? 0 : null);
      if (Number.isFinite(attempt.usd)) state.heldUsd -= held;
      state.bookedUsd += result.cost.usd || 0;
      if (def.paid && attempt.usd === null && !attempt.refs.length) state.record.accounting.unknownCost = true;
      publishAccounting(state);
      return result;
    } catch (err) {
      attempt.status = 'failed';
      if (def.paid) {
        if (!attempt.refs.length) {
          attempt.usd = Number.isFinite(err.usd) && err.usd >= 0 ? err.usd : 0;
          state.bookedUsd += attempt.usd;
          state.heldUsd -= held;
        }
        publishAccounting(state);
      }
      if (timedOut) throw engineError('NODE_TIMEOUT', `Timed out after ${Math.round(timeoutMs / 1000)} s`);
      throw err;
    } finally {
      clearTimeout(timer);
      state.controller.signal.removeEventListener('abort', onRunAbort);
    }
  }

  // ctx.cachedResult of a node (index undefined) or of one item of its list: the stored result for the params with `overrides`, looked up
  // like a run would (the key with its stamp, the entry the user selected first; for an item the cache per item), or null.
  function cachedLookup(state, node, def, ports, params, resolved, index) {
    return async (overrides) => {
      const other = registry.normalizeParams(def, { ...params, ...(isPlainObject(overrides) ? overrides : {}) });
      const nodeResults = state.results.nodes[node.id];
      if (!nodeResults?.history?.length && !nodeResults?.partial) return null;
      const stampInfo = await resolveStamp(def, other, resolved.inputs, nodeResults, {
        user: state.request.user, uiLang: state.request.uiLang, forced: false, config: state.config, sessionId: state.workflow.sessionId, workflowId: state.workflowId, nodeId: node.id, log: () => {}
      });
      const cacheKey = computeCacheKey(def, other, resolved.inputs, stampInfo.stamp);
      if (index === undefined) {
        const hit = findCacheHit(nodeResults, cacheKey) || stampInfo.adopt;
        return hit ? JSON.parse(JSON.stringify(hit.variants[variantIndexFor(nodeResults, hit)])) : null;
      }
      if (!itemsCuttable(ports)) return null;
      const finder = createItemFinder(nodeResults, ports, cacheKey, computeItemKeys(def, other, resolved, stampInfo.stamp), stampInfo.legacy ? legacyView(def, other, resolved) : null, formerItemKeys(def, other, resolved, stampInfo.stamp));
      const found = finder.find(index);
      return found ? JSON.parse(JSON.stringify(found.variant)) : null;
    };
  }

  // Executes a node (single or mapped over list items) and returns { variants, cost }.
  async function executeNode(state, node, def, ports, params, resolved, cacheKey, stamp, legacy = false) {
    const signal = state.controller.signal;
    if (!resolved.mapped.length) {
      setStatus(state, node.id, 'queued');
      const slot = await acquireSlot(state.pool, signal);
      try {
        setStatus(state, node.id, 'running');
        return await executeWithLimits(state, node, def, ports, resolved.inputs, params, slot, undefined, cachedLookup(state, node, def, ports, params, resolved, undefined));
      } finally {
        slot.release();
      }
    }

    // Implicit map: one execution per item, zipped by index, count forced to 1.
    const total = resolved.mapLength;
    const itemParams = itemParamsOf(def, params);
    const outputsPerItem = new Array(total);
    const freshIndexes = new Set();
    let done = 0;
    let failure = null;
    let started = false;
    // Cache per item (SPEC §9.6): an item that was made before with the same parameters and the same inputs is taken from
    // the results of the node (the selected entry, the rest of the history, the items a failed run kept) and neither runs
    // nor costs anything. A forced run looks for none; a run of single items (mode 'items') makes the asked ones again and
    // looks for the others.
    const asked = state.forcedItems.get(node.id) || null;
    const cuttable = itemsCuttable(ports);
    const itemKeys = cuttable ? computeItemKeys(def, params, resolved, stamp) : null;
    const lookupResults = retryItemResults(state.request, node.id, state.results.nodes[node.id], cacheKey);
    const finder = cuttable && (!state.forced.has(node.id) || asked) ? createItemFinder(lookupResults, ports, cacheKey, itemKeys, legacy ? legacyView(def, params, resolved) : null, formerItemKeys(def, params, resolved, stamp)) : null;
    let reused = 0;
    for (let index = 0; index < total; index += 1) {
      const kept = asked?.has(index) ? finder?.findAsked(index) : finder?.find(index);
      checkUnrequestedItem(state.request, node.id, asked, index, kept);
      if (kept) {
        outputsPerItem[index] = { variants: [kept.variant], cost: { usd: null, credits: null } };
        done += 1;
        reused += 1;
      }
    }
    if (reused) emit(state, { type: 'node_log', runId: state.record.id, nodeId: node.id, label: `Reused ${reused} of ${total} unchanged items` });
    setStatus(state, node.id, 'queued');
    await Promise.all(
      Array.from({ length: total }, async (_unused, index) => {
        if (outputsPerItem[index]) return;
        let slot = null;
        try {
          slot = await acquireSlot(state.pool, signal);
          // A safety refusal affects one image only; queued siblings still finish and enter the partial cache.
          if ((failure && failure.err.code !== 'IMAGE_SAFETY_EXHAUSTED') || signal.aborted) return;
          if (!started) {
            started = true;
            setStatus(state, node.id, 'running', { progress: { done, total } });
          }
          const itemInputs = itemInputsOf(resolved, index);
          outputsPerItem[index] = await executeWithLimits(state, node, def, ports, itemInputs, itemParams, slot, index, cachedLookup(state, node, def, ports, params, resolved, index));
          freshIndexes.add(index);
          done += 1;
          setStatus(state, node.id, 'running', { progress: { done, total } });
        } catch (err) {
          if (!failure || (failure.err.code === 'IMAGE_SAFETY_EXHAUSTED' && err.code !== 'IMAGE_SAFETY_EXHAUSTED')) failure = { index, err };
        } finally {
          slot?.release();
        }
      })
    );
    if (signal.aborted || failure) await keepPartialItems(state, node, cacheKey, itemKeys, outputsPerItem, freshIndexes, failure, asked, stamp);
    if (signal.aborted) throw jobsLib.abortError();
    if (failure) {
      const error = new Error(`Item ${failure.index + 1} of ${total}: ${failure.err.message}`);
      error.code = failure.err.code;
      error.data = failure.err.data;
      throw error;
    }
    const variant = {};
    let aligned = cuttable;
    for (const port of ports.outputs) {
      const base = parseType(port.type).base;
      const values = outputsPerItem.map((item) => item.variants[0][port.id]).filter((value) => value !== undefined);
      // a port that is missing for some items cannot be cut into items again (see itemVariantOf)
      if (values.length !== 0 && values.length !== total) aligned = false;
      // an output that no item delivered (a node switched off, an optional result) stays empty like the output of a single run,
      // so an optional input behind it works without it; the lists of a list that has no items at all stay (empty lists)
      if (values.length === 0 && total > 0) continue;
      variant[port.id] = listValue(base, values);
    }
    const cost = { usd: null, credits: null };
    for (const item of outputsPerItem) {
      if (item.cost.usd !== null) cost.usd = (cost.usd || 0) + item.cost.usd;
      if (item.cost.credits !== null) cost.credits = (cost.credits || 0) + item.cost.credits;
      if (item.cost.model && !cost.model) cost.model = item.cost.model;
    }
    if (outputsPerItem.length && outputsPerItem.every((item) => item.cost.referenceCount === outputsPerItem[0].cost.referenceCount) && outputsPerItem[0].cost.referenceCount) {
      cost.referenceCount = outputsPerItem[0].cost.referenceCount;
    }
    return { variants: [variant], cost, freshItemCount: freshIndexes.size, ...(aligned ? { itemKeys } : {}) };
  }

  // A map that fails or is cancelled keeps its finished items: their cost is booked and they are stored
  // in nodeResults.partial, so "run again" only pays for the missing items. The node itself still reports
  // an error, so nothing downstream runs on incomplete data.
  async function keepPartialItems(state, node, cacheKey, itemKeys, outputsPerItem, freshIndexes, failure, asked, stamp) {
    const items = {};
    const cost = { usd: null, credits: null };
    outputsPerItem.forEach((item, index) => {
      if (!item) return;
      items[index] = { variant: item.variants[0] };
      if (freshIndexes.has(index)) {
        if (item.cost.usd !== null) cost.usd = (cost.usd || 0) + item.cost.usd;
        if (item.cost.credits !== null) cost.credits = (cost.credits || 0) + item.cost.credits;
      }
    });
    if (!freshIndexes.size) return;
    addCost(state, cost);
    try {
      state.results.nodes[node.id] = await store.updateResults(state.workflowId, (results) => {
        if (!isPlainObject(results.nodes[node.id])) results.nodes[node.id] = { selected: null, history: [] };
        const current = results.nodes[node.id];
        current.partial = {
          cacheKey,
          // the stamp the keys were made with; kept items without it are from before the node had one (see legacyView)
          ...(stamp !== undefined ? { stamp } : {}),
          // the key of every item (by position), so a later run finds the finished items also when the list has changed
          ...(itemKeys ? { itemKeys } : {}),
          // the items a run of single items asked for: asked for again, they are taken from here and not paid twice
          ...(itemKeys && asked ? { forcedItems: [...asked].sort((a, b) => a - b) } : {}),
          runId: state.record.id,
          createdAt: new Date().toISOString(),
          items,
          errors: failure ? [{ index: failure.index, message: String(failure.err?.message || failure.err).slice(0, 300) }] : []
        };
        return JSON.parse(JSON.stringify(current));
      });
    } catch (err) {
      console.warn(`[nodes] partial results of ${node.id} could not be stored: ${err.message}`);
    }
  }

  // A node that reduces the inputs of its items (def.itemKeyInputs) gets other item keys than an entry that an older version stored.
  // The entry that is the whole-list hit of this very run was made with exactly these inputs, so its keys are known: they are written
  // into it, and a later change of one item finds the others (otherwise they would run once more). Nothing happens for a node without
  // the hook or an entry whose keys are the current ones.
  async function upgradeItemKeys(state, nodeId, def, ports, params, resolved, hit, stamp) {
    if (typeof def.itemKeyInputs !== 'function' || resolved.mapLength === null || !Array.isArray(hit.itemKeys) || !itemsCuttable(ports)) return;
    try {
      const keys = computeItemKeys(def, params, resolved, stamp);
      if (keys.length !== hit.itemKeys.length || keys.every((key, index) => key === hit.itemKeys[index])) return;
      state.results.nodes[nodeId] = await store.updateResults(state.workflowId, (results) => {
        const current = results.nodes[nodeId];
        const stored = (current?.history || []).find((entry) => entry.id === hit.id);
        if (stored && Array.isArray(stored.itemKeys) && stored.itemKeys.length === keys.length) stored.itemKeys = keys;
        return JSON.parse(JSON.stringify(current));
      });
    } catch (err) {
      console.warn(`[nodes] item keys of ${nodeId} could not be renewed: ${err.message}`);
    }
  }

  // An entry from before the node had a stamp that stands for the state of now (see resolveStamp): it gets the key and the stamp of now
  // (and the keys of its items), so it is found like any other. Returns the stored entry; when it cannot be written the entry as it was
  // is used for this run (nothing is lost, the next run asks again).
  async function adoptEntry(state, nodeId, def, ports, params, resolved, old, cacheKey, stamp) {
    try {
      const keys = resolved.mapLength !== null && Array.isArray(old.itemKeys) && itemsCuttable(ports) ? computeItemKeys(def, params, resolved, stamp) : null;
      state.results.nodes[nodeId] = await store.updateResults(state.workflowId, (results) => {
        const current = results.nodes[nodeId];
        const stored = (current?.history || []).find((entry) => entry.id === old.id);
        if (stored && stored.stamp === undefined) {
          stored.cacheKey = cacheKey;
          stored.stamp = stamp;
          if (keys && Array.isArray(stored.itemKeys) && stored.itemKeys.length === keys.length) stored.itemKeys = keys;
        }
        return JSON.parse(JSON.stringify(current));
      });
      return (state.results.nodes[nodeId]?.history || []).find((entry) => entry.id === old.id) || old;
    } catch (err) {
      console.warn(`[nodes] the entry of ${nodeId} could not be given its stamp: ${err.message}`);
      return old;
    }
  }

  async function runNode(state, nodeId, upstreamOutcomes) {
    const node = state.analysis.nodeById.get(nodeId);
    const def = registry.get(node.type);
    const signal = state.controller.signal;

    if (signal.aborted || upstreamOutcomes.includes('cancelled')) {
      setStatus(state, nodeId, 'cancelled');
      return 'cancelled';
    }
    const blocker = upstreamOutcomes.findIndex((outcome) => outcome === 'error' || outcome === 'skipped');
    if (blocker >= 0) {
      const upstream = state.upstreamOf.get(nodeId)[blocker];
      const root = state.record.nodes[upstream]?.status === 'skipped' ? state.blockedBy.get(upstream) || upstream : upstream;
      state.blockedBy.set(nodeId, root);
      setStatus(state, nodeId, 'skipped', { message: `blocked by ${root}` });
      return 'skipped';
    }

    const startedAt = Date.now();
    try {
      const params = effectiveParams(registry, def, node, state.request.overrides);
      const ports = registry.portsFor(def, params);
      const resolved = resolveNodeInputs({
        node,
        ports,
        params,
        edges: state.workflow.graph.edges,
        outputsOf: (id) => state.outputs.get(id),
        maxListItems: limits.maxListItems,
        onStaleItemEdit: (portId, index) => {
          const key = sha256Hex(canonicalJson([state.workflowId, nodeId, portId, index, node.itemEdits[portId][index]]));
          if (staleItemEditWarnings.has(key)) return;
          staleItemEditWarnings.add(key);
          if (staleItemEditWarnings.size > 1000) staleItemEditWarnings.delete(staleItemEditWarnings.values().next().value);
          emit(state, { type: 'node_log', runId: state.record.id, nodeId, label: `Ignored stale item edit on ${portId}, item ${index + 1}: upstream text changed` });
        }
      });
      if (state.forcedItems.has(nodeId)) assertItemsFit({ nodeId, items: [...state.forcedItems.get(nodeId)] }, resolved, state.results.nodes[nodeId]);
      let nodeResults = state.results.nodes[nodeId];
      // the state the node reads besides its parameters and inputs (def.cacheStamp), asked for right before the key is made
      const stampInfo = await resolveStamp(def, params, resolved.inputs, nodeResults, { user: state.request.user, uiLang: state.request.uiLang, forced: state.request.force === true, config: state.config, sessionId: state.workflow.sessionId, workflowId: state.workflowId, nodeId, log: () => {} });
      const stamp = stampInfo.stamp;
      const cacheKey = computeCacheKey(def, params, resolved.inputs, stamp);
      const forcedRun = state.forced.has(nodeId);
      const retrySingle = state.request.retry && state.request.targets.includes(nodeId) && resolved.mapLength === null;
      const lookupResults = retryItemResults(state.request, nodeId, nodeResults, cacheKey);
      let hit = forcedRun || retrySingle ? null : findCacheHit(lookupResults, cacheKey);
      // A forced run puts a finished result aside; with none (the run before failed) it only goes on, see buildContext
      if (forcedRun || retrySingle) {
        const aside = findCacheHit(nodeResults, cacheKey);
        if (aside) state.rerunOver.set(nodeId, aside.createdAt || null);
      }
      // an entry from before the node had a stamp that may stand for the state of now (def.cacheStampAdopts) gets the key with the stamp
      if (!hit && !forcedRun && !retrySingle && lookupResults === nodeResults && stampInfo.adopt) {
        hit = await adoptEntry(state, nodeId, def, ports, params, resolved, stampInfo.adopt, cacheKey, stamp);
        nodeResults = state.results.nodes[nodeId];
      }

      if (hit) {
        const variantIndex = variantIndexFor(nodeResults, hit);
        if (nodeResults?.selected?.entry !== hit.id || nodeResults?.selected?.variant !== variantIndex) {
          state.results.nodes[nodeId] = await store.updateResults(state.workflowId, (results) => {
            const current = results.nodes[nodeId];
            current.selected = { entry: hit.id, variant: variantIndex };
            return JSON.parse(JSON.stringify(current));
          });
        }
        await upgradeItemKeys(state, nodeId, def, ports, params, resolved, hit, stamp);
        state.outputs.set(nodeId, hit.variants[variantIndex]);
        setStatus(state, nodeId, 'cached', { entry: hit.id });
        return 'cached';
      }

      const issue = await reviewIssue({ workflow: state.workflow, results: state.results, node, params, inputs: resolved.inputs });
      if (issue) {
        // The clips of this run are made and kept: the cut stops here and waits for their review in the timeline instead of
        // failing the run. The run ends without an error; the next run takes the clips from the cache and only cuts.
        state.reviewStops.push({ nodeId, ...(issue.data || {}) });
        setStatus(state, nodeId, 'skipped', { message: issue.message, code: issue.code, data: issue.data });
        return 'skipped';
      }

      const availability = registry.availability(def);
      if (availability !== true) throw new Error(`unavailable: ${availability}`);

      const executed = await executeNode(state, node, def, ports, params, resolved, cacheKey, stamp, stampInfo.legacy);
      const entry = {
        runId: state.record.id,
        createdAt: new Date().toISOString(),
        user: state.request.user,
        cacheKey,
        // the stamp the key was made with (see resolveStamp); an entry without it is from before the node had one
        ...(stamp !== undefined ? { stamp } : {}),
        params: cacheParamsForEntry(params),
        // the key of every item of a list (cache per item); an entry without it is only found as a whole
        ...(executed.itemKeys ? { itemKeys: executed.itemKeys } : {}),
        ...(Number.isInteger(executed.freshItemCount) ? { freshItemCount: executed.freshItemCount } : {}),
        variants: executed.variants,
        cost: executed.cost,
        durationMs: Date.now() - startedAt
      };
      const stored = await store.appendHistory(state.workflowId, nodeId, entry);
      state.results.nodes[nodeId] = stored.node;
      if (stored.node.partial) {
        state.results.nodes[nodeId] = await store.updateResults(state.workflowId, (results) => {
          delete results.nodes[nodeId].partial;
          return JSON.parse(JSON.stringify(results.nodes[nodeId]));
        });
      }
      state.outputs.set(nodeId, stored.entry.variants[0]);
      addCost(state, executed.cost);
      emit(state, { type: 'node_result', runId: state.record.id, nodeId, entry: stored.entry });
      setStatus(state, nodeId, 'done', { entry: stored.entry.id });
      return 'done';
    } catch (err) {
      if (signal.aborted || jobsLib.isAbortError(err)) {
        setStatus(state, nodeId, 'cancelled');
        return 'cancelled';
      }
      const message = String(err?.message || err).slice(0, 500);
      // A stable error code (VIDEO_REAL_PERSON, ...) lets the interface show the cause in its own language; system error
      // codes such as ENOENT have no underscore and stay out.
      const code = typeof err?.code === 'string' && /^[A-Z]+(_[A-Z]+)+$/.test(err.code) ? err.code : undefined;
      state.errors.push({ nodeId, message });
      setStatus(state, nodeId, 'error', { message, code, data: code ? errorData(err) : undefined });
      return 'error';
    }
  }

  function cacheParamsForEntry(params) {
    return JSON.parse(JSON.stringify(params));
  }

  async function executeRun(state) {
    const { order } = state.analysis;
    const tasks = new Map();
    for (const nodeId of order) {
      const upstream = state.upstreamOf.get(nodeId);
      tasks.set(
        nodeId,
        (async () => {
          const outcomes = await Promise.all(upstream.map((id) => tasks.get(id)));
          return runNode(state, nodeId, outcomes);
        })()
      );
    }
    await Promise.all(tasks.values());
  }

  async function finishRun(state, failure, releaseBudget = () => {}) {
    const record = state.record;
    const aborted = state.controller.signal.aborted;
    if (aborted) await require('../fal-run').drain(state.controller.signal);
    // Progress writes still queued go out while the run is running; then its reservation ends, and only after that can
    // the run be seen as finished (record, event): whoever reads the budget right after a finished run sees it free.
    await state.writeChain;
    releaseBudget();
    record.finishedAt = new Date().toISOString();
    if (failure) {
      record.status = 'failed';
      record.error = String(failure.message || failure).slice(0, 500);
    } else if (aborted) {
      record.status = 'cancelled';
    } else if (state.errors.length) {
      record.status = 'failed';
      record.error = `${state.errors[0].nodeId}: ${state.errors[0].message}`.slice(0, 500);
    } else {
      record.status = 'completed';
    }
    if (state.reviewStops?.length) record.reviewStop = state.reviewStops[0];
    for (const entry of Object.values(record.nodes)) {
      if (entry.status === 'queued' || entry.status === 'running' || entry.status === 'waiting_job') entry.status = 'cancelled';
    }
    const finalAccounting = (await accountingFor(state.workflowId, record)).accounting;
    record.accounting = finalAccounting;
    try {
      await store.writeRun(state.workflowId, record);
      await store.pruneRuns(state.workflowId, limits.maxRunsKept);
    } catch (err) {
      console.warn(`[nodes] run record finalisation failed: ${err.message}`);
    }
    const event = { type: 'run_finished', runId: record.id, status: record.status, accounting: finalAccounting };
    if (record.error) event.error = record.error;
    if (record.reviewStop) event.reviewStop = record.reviewStop;
    emit(state, event);
  }

  // Starts a run and returns its id immediately; use whenFinished(runId) to await the record.
  async function start(workflowId, request = {}) {
    if (active.has(workflowId)) {
      throw engineError('RUN_ACTIVE', 'A run is already active for this workflow', { runId: active.get(workflowId).runId || null });
    }
    if (active.size >= limits.maxActiveRuns) {
      throw engineError('RUN_LIMIT', `At most ${limits.maxActiveRuns} runs can be active at the same time`);
    }
    const reservation = { runId: null, record: null };
    let runGrant = null;
    active.set(workflowId, reservation);
    try {
      const { workflow, results, request: normalised } = await loadContext(workflowId, request);
      if (request?.rev !== undefined && request.rev !== workflow.rev) {
        throw engineError('REV_CONFLICT', 'Workflow has unsaved or newer changes', { rev: workflow.rev });
      }
      const analysis = analyse(workflow, normalised);
      const issues = validateGraph(workflow, registry, analysis.required, normalised.overrides);
      const errors = issues.filter((issue) => issue.level === 'error');
      if (errors.length) {
        throw engineError('INVALID_GRAPH', `Workflow is not valid: ${errors[0].message}`, { issues });
      }
      const plan = await planWithStamps(workflow, results, normalised);
      rejectPreflight(plan);
      const reviewStop = plan.issues.find((issue) => issue.code === 'TIMELINE_REVIEW_OPEN');
      if (reviewStop) throw engineError(reviewStop.code, reviewStop.message, { data: reviewStop.data, nodeId: reviewStop.nodeId });
      // single items of a node that does not run once per item: said before an earlier node is run or paid
      for (const group of normalised.itemGroups || []) {
        const itemsNode = plan.nodes[group.nodeId];
        if (itemsNode?.status === 'invalid' && /^ITEMS_/.test(itemsNode.reasonCode || '')) {
          throw engineError('INVALID_REQUEST', itemsNode.reason, { reason: itemsNode.reasonCode, ...(itemsNode.reasonData ? { params: itemsNode.reasonData } : {}) });
        }
      }

      // Participants: Higgsfield needs a rate/connection, and the whole run must fit the budget before starting. The plan
      // estimate is reserved for the run so parallel runs cannot overspend together.
      const viewer = access.viewerOf({ kubleUser: normalised.user });
      const runId = store.newRunId();
      if (access.isRestricted(viewer)) {
        if (restrictedNodes(plan, workflow, viewer).length) {
          throw new access.RoleRestrictedError(
            restrictedNodes(plan, workflow, viewer)[0].feature,
            'This run contains provider nodes that are not available for your account',
            'Dieser Lauf enthält Anbieter-Nodes, die für dein Konto nicht verfügbar sind.'
          );
        }
        runGrant = await budget.beginRun(viewer, { runId, estimateUsd: plan.totals.usd, paid: plan.totals.paidNodes > 0, label: 'run' });
      }
      const now = new Date().toISOString();
      const record = {
        id: runId,
        workflowId,
        mode: normalised.mode,
        targets: normalised.targets,
        force: normalised.force,
        ...(normalised.retry ? { retry: true } : {}),
        ...(normalised.itemGroups?.length === 1 ? { items: normalised.itemGroups[0].items }
          : normalised.itemGroups ? { itemGroups: normalised.itemGroups } : {}),
        user: normalised.user,
        uiLang: normalised.uiLang,
        status: 'running',
        startedAt: now,
        finishedAt: null,
        nodes: {},
        cost: { usd: 0, credits: 0 },
        ...(normalised.maxUsd !== undefined ? { maxUsd: normalised.maxUsd, requireKnownPrices: normalised.requireKnownPrices } : {}),
        accounting: { bookedUsd: 0, reservedUsd: 0, openJobs: 0, financiallyComplete: false },
        providerJobs: [],
        accountingAttempts: [],
        overrides: normalised.overrides,
        error: null
      };
      for (const nodeId of analysis.order) record.nodes[nodeId] = { status: 'queued' };

      const upstreamOf = new Map();
      for (const nodeId of analysis.order) {
        const ids = workflow.graph.edges
          .filter((edge) => edge.to.node === nodeId && analysis.required.has(edge.from.node))
          .map((edge) => edge.from.node);
        upstreamOf.set(nodeId, [...new Set(ids)]);
      }

      const state = {
        workflowId,
        runId,
        workflow,
        results: JSON.parse(JSON.stringify(results)),
        request: normalised,
        analysis,
        upstreamOf,
        record,
        forced: new Set(normalised.force || normalised.itemGroups ? normalised.targets : []),
        // node id -> time of the finished result that a forced run puts aside (only nodes that have one; see buildContext `forced`)
        rerunOver: new Map(),
        // node id -> USD of the plan that the run reserved for it (see buildContext `reservedUsd`)
        reservedUsd: new Map(
          Object.entries(plan.nodes)
            .filter(([, item]) => item.estimate && (item.status === 'stale' || item.status === 'forced') && Number.isFinite(item.executions))
            .map(([id, item]) => [id, (item.estimate.usd || 0) * item.executions])
        ),
        // mode 'items': node id -> Set of the items that are made again (the others come from the results of the node)
        forcedItems: new Map(normalised.itemGroups?.map(group => [group.nodeId, new Set(group.items)])),
        outputs: new Map(),
        errors: [],
        reviewStops: [],
        blockedBy: new Map(),
        controller: new AbortController(),
        pool: createSemaphore(limits.parallel),
        config: getConfig() || {},
        budgetGrant: runGrant,
        watchedJobs: new Map(),
        approvals: new Set(),
        bookedUsd: 0,
        heldUsd: 0,
        writeChain: Promise.resolve()
      };
      await store.writeRun(workflowId, record);
      active.set(workflowId, state);

      const planMap = {};
      for (const nodeId of analysis.order) {
        const status = plan.nodes[nodeId]?.status;
        planMap[nodeId] = status === 'cached' || status === 'forced' ? status : 'stale';
      }
      emit(state, { type: 'run_started', runId, mode: normalised.mode, targets: normalised.targets, plan: planMap });

      state.finished = (async () => {
        let failure = null;
        try {
          await executeRun(state);
        } catch (err) {
          failure = err;
        }
        // Before the run is reported as finished: by then the reservation of open provider jobs lives on their own keys.
        await handOverOpenJobs(state, viewer);
        try {
          await finishRun(state, failure, () => runGrant?.release());
        } finally {
          runGrant?.release();
          active.delete(workflowId);
        }
        return record;
      })();
      return runId;
    } catch (err) {
      runGrant?.release();
      if (active.get(workflowId) === reservation) active.delete(workflowId);
      throw err;
    }
  }

  // A cancelled or timed-out run leaves provider jobs behind that nobody stops and that are billed when they finish.
  // Their share of the run's reservation moves to the jobs (each gets its own hold, kept until the poller books the
  // cost), so the budget does not come back before the money is spent.
  async function handOverOpenJobs(state, viewer) {
    const grant = state.budgetGrant;
    if (!grant || !grant.applies || !state.watchedJobs.size) return;
    const sessionId = state.workflow.sessionId;
    try {
      const open = await jobsLib.openJobs(sessionId, [...state.watchedJobs.values()]);
      if (!open.length) return;
      const holds = await budget.detachRun(viewer, grant.key, open.length);
      const assignments = open.map((ref, index) => ({ ref, budgetKey: holds[index].key, reservedUsd: holds[index].usd }));
      const skipped = await jobsLib.reassignBudget(sessionId, assignments);
      for (const item of skipped) budget.release(item.budgetKey);
    } catch (err) {
      console.warn(`[budget] Offene Jobs von Lauf ${state.runId} konnten nicht uebernommen werden: ${err.message}`);
    }
  }

  function cancel(workflowId, runId) {
    const state = active.get(workflowId);
    if (!state || !state.record || (runId && state.runId !== runId)) return false;
    state.controller.abort();
    return true;
  }

  // Resolves with the final run record once the run has finished (also for a run that already ended
  // if it is still tracked); resolves null for unknown runs.
  async function whenFinished(workflowId, runId) {
    const state = active.get(workflowId);
    if (state?.finished && (!runId || state.runId === runId)) return state.finished;
    return runId ? store.readRun(workflowId, runId).catch(() => null) : null;
  }

  return { plan, cacheKeyNow, start, resume, accountingFor, cancel, activeRun, isBusy, whenFinished, limits, localJobs, validate: (workflow, requiredIds, overrides) => validateGraph(workflow, registry, requiredIds, overrides) };
}

module.exports = {
  unusedPaidNodes,
  MODES,
  createEngine,
  createSemaphore,
  acquireSlot,
  resolveLimits,
  validateGraph,
  computePlan,
  estimateGraph,
  computeCacheKey,
  resolveStamp,
  computeItemKeys,
  resolveNodeInputs,
  resolveStoredInputs,
  selectedVariant,
  applyItemEdits,
  effectiveParams,
  normaliseRequest,
  analyse
};
