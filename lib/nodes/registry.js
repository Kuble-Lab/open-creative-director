'use strict';

// Declarative node registry (SPEC §8). Node modules export registerAll(registry);
// this file loads them into the default registry at the bottom.

const typesLib = require('./types');
const compositions = require('./compositions');

const REGISTRY_VERSION = 1;

const CATEGORIES = Object.freeze([
  'input',
  'llm',
  'text',
  'image',
  'video',
  'audio',
  'edit-image',
  'edit-video',
  'edit-audio',
  'higgsfield',
  'magnific',
  'fal',
  'utility',
  'output'
]);

const PARAM_KINDS = Object.freeze([
  'text',
  'textarea',
  'code',
  'number',
  'integer',
  'slider',
  'boolean',
  'select',
  'color',
  'asset',
  'assets',
  'tags',
  'marks',
  'notes',
  // the layers of a stage, { layers: [...] }: the Composer (image.composer) and the Video Composer (video.composer), see lib/nodes/compositions.js
  'composition',
  'video_composition'
]);

// A param of kind `marks` holds one value per item of a list (SPEC §14, WP55): { <item id>: <option> }, the id the asset id of the item.
// At most this many marks, ids like asset ids; an option the param does not list, or the default option, is dropped.
const MAX_MARKS = 200;
const MARK_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

// A param of kind `notes` holds a free text per item (WP56, the feedback per scene of the explainer video): { <item id>: <text> }, the id that of
// the item (the scene id s3), and with `whole: true` also the key NOTES_WHOLE for a note about all items. Texts are trimmed and cut to
// MAX_NOTE_CHARS; an empty text, a bad id or more than MAX_NOTES entries are dropped.
const MAX_NOTES = 200;
const MAX_NOTE_CHARS = 1000;
// A `notes` param with `edits` (the name of what is edited, e.g. 'narration') holds no wishes but the texts themselves: per item
// { text, was? }, `text` the text as the person typed it and `was` the text it replaces (both cut to MAX_EDIT_CHARS).
const MAX_EDIT_CHARS = 1500;
const NOTES_WHOLE = 'all';

const TYPE_ID_PATTERN = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/;
const PORT_ID_PATTERN = /^[a-z][a-z0-9_]{0,31}$/;

function invalid(type, message) {
  return new Error(`Invalid node definition ${type || '?'}: ${message}`);
}

function validatePorts(type, ports, direction) {
  if (ports === undefined) return [];
  if (!Array.isArray(ports)) throw invalid(type, `${direction} must be an array`);
  const seen = new Set();
  return ports.map((port) => {
    if (!port || typeof port !== 'object') throw invalid(type, `${direction} entry must be an object`);
    if (!PORT_ID_PATTERN.test(String(port.id || ''))) throw invalid(type, `bad ${direction} port id ${port.id}`);
    if (seen.has(port.id)) throw invalid(type, `duplicate ${direction} port ${port.id}`);
    seen.add(port.id);
    if (!typesLib.isValidType(port.type)) throw invalid(type, `${direction} port ${port.id} has unknown type ${port.type}`);
    // `suggest` (inputs only): the node type the editor puts in front of this input when it is missing ("insert with
    // inputs", the fix button of an incomplete card). Whether that type exists and fits is checked by the tests, since
    // the type may be registered later.
    if (port.suggest !== undefined && (direction !== 'inputs' || typeof port.suggest !== 'string' || !TYPE_ID_PATTERN.test(port.suggest))) {
      throw invalid(type, `${direction} port ${port.id} has a bad suggest hint`);
    }
    // `min` (multiple inputs only): how many connections the node needs at run time; "insert with inputs" supplies
    // that many sources instead of one.
    if (port.min !== undefined && (direction !== 'inputs' || port.multiple !== true || !Number.isInteger(port.min) || port.min < 1 || port.min > (port.max || Infinity))) {
      throw invalid(type, `${direction} port ${port.id} has a bad min`);
    }
    // `limitBy` (multiple inputs only): the number of connections the input takes depends on a param. { param, capability }
    // names the param (the model) and what to read from it ('references', 'audio'); the node's `limitsFor(params)` gives
    // the value on the server, the client reads the same from the capabilities of the chosen option.
    if (port.limitBy !== undefined) {
      const by = port.limitBy;
      if (direction !== 'inputs' || port.multiple !== true || !by || typeof by !== 'object' || !PORT_ID_PATTERN.test(String(by.param || '')) || !PORT_ID_PATTERN.test(String(by.capability || ''))) {
        throw invalid(type, `${direction} port ${port.id} has a bad limitBy`);
      }
    }
    return { ...port };
  });
}

function validateParams(type, params) {
  if (params === undefined) return [];
  if (!Array.isArray(params)) throw invalid(type, 'params must be an array');
  const seen = new Set();
  return params.map((param) => {
    if (!param || typeof param !== 'object') throw invalid(type, 'param entry must be an object');
    if (!PORT_ID_PATTERN.test(String(param.id || ''))) throw invalid(type, `bad param id ${param.id}`);
    if (seen.has(param.id)) throw invalid(type, `duplicate param ${param.id}`);
    seen.add(param.id);
    if (!PARAM_KINDS.includes(param.kind)) throw invalid(type, `param ${param.id} has unknown kind ${param.kind}`);
    // Internal params hold node-owned data, without a generic field or a workflow input toggle.
    if (param.internal !== undefined && typeof param.internal !== 'boolean') throw invalid(type, `param ${param.id} has a bad internal`);
    // `cacheOmitDefault` (a param added after nodes of the type were saved): left out of the cache key while it holds its default (lib/nodes/engine.js)
    if (param.cacheOmitDefault !== undefined && param.cacheOmitDefault !== true) throw invalid(type, `param ${param.id} has a bad cacheOmitDefault`);
    // `hiddenOptions` (select only): values that are read and valid but not offered in the list (an alias such as festival of event_video.style)
    if (param.hiddenOptions !== undefined && (param.kind !== 'select' || !Array.isArray(param.hiddenOptions) || param.hiddenOptions.some((value) => typeof value !== 'string'))) {
      throw invalid(type, `param ${param.id} has bad hiddenOptions`);
    }
    // `options` of an integer: the values the page offers as a list (the AI clips of event_video.plan); the value stays a number, so the cache key of a
    // saved node does not change, and another whole number within min and max is still valid
    if (param.kind === 'integer' && param.options !== undefined && (!Array.isArray(param.options) || !param.options.length ||
        param.options.some((value) => !Number.isInteger(value) || (Number.isFinite(param.min) && value < param.min) || (Number.isFinite(param.max) && value > param.max)))) {
      throw invalid(type, `param ${param.id} has bad options`);
    }
    // `marks`: `options` the values an item may have (strings, the first the one an item without a mark has), `items` the input port whose list
    // the marks are about, `source` (optional) the output of the node that lists the items for switches of the app (SPEC §14); the default is no
    // mark at all
    if (param.kind === 'marks' && (!Array.isArray(param.options) || param.options.length < 2 || param.options.some((value) => typeof value !== 'string' || !value) ||
        !PORT_ID_PATTERN.test(String(param.items || '')) || (param.source !== undefined && !PORT_ID_PATTERN.test(String(param.source))) ||
        (param.default !== undefined && (!param.default || typeof param.default !== 'object' || Array.isArray(param.default) || Object.keys(param.default).length)))) {
      throw invalid(type, `param ${param.id} has bad marks`);
    }
    // `notes`: `items` (optional) the input port whose list the notes are about, `source` (optional) the output of the node that lists the items,
    // `lists` (optional) the outputs whose lists follow these items one by one (the app view offers the notes of the nodes behind them on the same
    // items), `whole` (optional) a note about all items; the default is no note
    if (param.kind === 'notes' && ((param.items !== undefined && !PORT_ID_PATTERN.test(String(param.items))) || (param.source !== undefined && !PORT_ID_PATTERN.test(String(param.source))) ||
        (param.lists !== undefined && (!Array.isArray(param.lists) || param.lists.some((id) => !PORT_ID_PATTERN.test(String(id))))) || (param.whole !== undefined && typeof param.whole !== 'boolean') ||
        (param.edits !== undefined && (!PORT_ID_PATTERN.test(String(param.edits)) || param.whole === true)) ||
        (param.default !== undefined && (!param.default || typeof param.default !== 'object' || Array.isArray(param.default) || Object.keys(param.default).length)))) {
      throw invalid(type, `param ${param.id} has bad notes`);
    }
    return { ...param };
  });
}

// portVariants: { param, values: { <value>: { inputs?, outputs? } } } switches ports by a param value
// (e.g. input.media_list changes its output type with `kind`). Declarative so the client can mirror it.
function validatePortVariants(type, portVariants, paramIds) {
  if (portVariants === undefined) return undefined;
  if (!portVariants || typeof portVariants !== 'object' || !paramIds.has(portVariants.param)) {
    throw invalid(type, 'portVariants.param must name a param');
  }
  const values = {};
  for (const [value, ports] of Object.entries(portVariants.values || {})) {
    values[value] = {};
    if (ports.inputs !== undefined) values[value].inputs = validatePorts(type, ports.inputs, 'inputs');
    if (ports.outputs !== undefined) values[value].outputs = validatePorts(type, ports.outputs, 'outputs');
  }
  return { param: portVariants.param, values };
}

function normaliseDefinition(def) {
  if (!def || typeof def !== 'object') throw invalid(null, 'definition must be an object');
  const type = def.type;
  if (typeof type !== 'string' || !TYPE_ID_PATTERN.test(type)) throw invalid(type, 'bad type id');
  if (!CATEGORIES.includes(def.category)) throw invalid(type, `unknown category ${def.category}`);
  if (typeof def.execute !== 'function') throw invalid(type, 'execute must be a function');
  const params = validateParams(type, def.params);
  if (typeof def.timeline === 'function' && !params.some((param) => param.id === 'review')) {
    params.push({ id: 'review', kind: 'select', options: ['off', 'required'], default: 'off', cacheExclude: true, omitWhenAbsent: true });
  }
  const paramIds = new Set(params.map((param) => param.id));
  const inputs = validatePorts(type, def.inputs, 'inputs');
  for (const input of inputs) {
    if (input.param !== undefined && !paramIds.has(input.param)) {
      throw invalid(type, `input ${input.id} references unknown param ${input.param}`);
    }
    if (input.limitBy !== undefined && !paramIds.has(input.limitBy.param)) {
      throw invalid(type, `input ${input.id} has a limitBy that names an unknown param ${input.limitBy.param}`);
    }
  }
  const outputs = validatePorts(type, def.outputs, 'outputs');
  for (const param of params) {
    if (param.kind === 'marks' && !inputs.some((input) => input.id === param.items)) throw invalid(type, `param ${param.id} marks the items of unknown input ${param.items}`);
    if (param.kind === 'marks' && param.source !== undefined && !outputs.some((output) => output.id === param.source)) throw invalid(type, `param ${param.id} lists its items at unknown output ${param.source}`);
    if (param.kind === 'notes' && param.items !== undefined && !inputs.some((input) => input.id === param.items)) throw invalid(type, `param ${param.id} notes the items of unknown input ${param.items}`);
    if (param.kind === 'notes' && [param.source, ...(param.lists || [])].some((id) => id !== undefined && !outputs.some((output) => output.id === id))) throw invalid(type, `param ${param.id} names an unknown output`);
  }
  if (inputs.some((input) => input.limitBy !== undefined) && typeof def.limitsFor !== 'function') {
    throw invalid(type, 'inputs with limitBy need a limitsFor(params) function');
  }
  if (def.prepare !== undefined && typeof def.prepare !== 'function') throw invalid(type, 'prepare must be a function');
  // the state of the app the node reads besides its parameters and inputs, for its cache key (lib/nodes/engine.js, resolveStamp)
  if (def.preflight !== undefined && typeof def.preflight !== 'function') throw invalid(type, 'preflight must be a function');
  if (def.cacheStamp !== undefined && typeof def.cacheStamp !== 'function') throw invalid(type, 'cacheStamp must be a function');
  if (def.cacheStampAdopts !== undefined && def.cacheStampAdopts !== true && typeof def.cacheStampAdopts !== 'function') throw invalid(type, 'cacheStampAdopts must be true or a function');
  if (def.cacheStampOutputs !== undefined && typeof def.cacheStampOutputs !== 'function') throw invalid(type, 'cacheStampOutputs must be a function');
  if (def.cacheStampOutputs !== undefined && typeof def.cacheStamp !== 'function') throw invalid(type, 'cacheStampOutputs needs a cacheStamp function');
  if (def.cacheStampAdopts !== undefined && typeof def.cacheStamp !== 'function') throw invalid(type, 'cacheStampAdopts needs a cacheStamp function');
  return {
    ...def,
    type,
    version: Number.isInteger(def.version) && def.version > 0 ? def.version : 1,
    label: typeof def.label === 'string' && def.label ? def.label : type,
    keywords: Array.isArray(def.keywords) ? def.keywords.map(String) : [],
    inputs,
    outputs,
    params,
    portVariants: validatePortVariants(type, def.portVariants, paramIds),
    paid: def.paid === true,
    cost: {
      // 'local' runs on this machine, 'free' calls a provider without a charge (the plan of the music nodes).
      unit: def.cost?.unit === 'credits' ? 'credits' : def.cost?.unit === 'usd' ? 'usd' : def.cost?.unit === 'free' ? 'free' : 'local',
      estimate: typeof def.cost?.estimate === 'function' ? def.cost.estimate : null,
      // a price of a later step shown for information only (the AI clips of step 2 in the dialog of step 1); only where a node has one
      ...(typeof def.cost?.followup === 'function' ? { followup: def.cost.followup } : {}),
      // false: the plan never guesses the price from the last result of this node type (see computePlan)
      history: def.cost?.history !== false
    }
  };
}

// Identifies credit-priced providers (definition or public descriptor). The provider-specific viewer rule below
// keeps Magnific separate from the Higgsfield team conversion rate.
function isRestricted(def) {
  return Boolean(def) && (def.category === 'higgsfield' || def.cost?.unit === 'credits');
}

// Provider-specific role access, shared by plans, runs, catalogues, templates and the assistant.
function blockedFor(def, viewer) {
  const access = require('../access');
  if (!isRestricted(def)) return false;
  if (def.category === 'magnific' || def.provider === 'magnific') return !access.magnificAllowed(viewer);
  return !access.higgsfieldAllowed(viewer);
}

// Agent access requires a USD rate for Higgsfield. Other providers follow the app's role rules
// (blockedFor), including credit-priced steps without a USD rate for internal accounts.
function agentBlocked(def) {
  if (!isRestricted(def)) return false;
  if (providerOf(def) === 'higgsfield' && def.category !== 'magnific') return !require('../access').agentHiggsfieldAllowed();
  return false;
}

// The service that bills a node; used by template requirements and help texts.
function providerOf(def) {
  if (typeof def.provider === 'string' && def.provider) return def.provider;
  if (def.cost?.unit === 'credits' || def.category === 'higgsfield') return 'higgsfield';
  if (def.category === 'fal') return 'fal';
  if (def.category === 'llm') return def.paid ? 'llm' : null;
  return def.paid ? 'openrouter' : null;
}

function paramDefaults(def) {
  const defaults = {};
  for (const param of def.params) {
    if (param.default !== undefined) defaults[param.id] = clone(param.default);
    else if (param.kind === 'boolean') defaults[param.id] = false;
    else if (['number', 'integer', 'slider'].includes(param.kind)) defaults[param.id] = param.optional ? null : 0;
    else if (['text', 'textarea', 'code', 'select', 'color'].includes(param.kind)) defaults[param.id] = '';
    else if (param.kind === 'tags' || param.kind === 'assets') defaults[param.id] = [];
    else if (param.kind === 'marks' || param.kind === 'notes') defaults[param.id] = {};
    else if (compositions.isCompositionKind(param.kind)) defaults[param.id] = { layers: [] };
    else defaults[param.id] = null;
  }
  return defaults;
}

// The params of a NEW node from the palette: the defaults, where a param may say `initial` for what a new node starts with. `default`
// is what a saved node that lacks the param is run with, and changing it would change old workflows (their result, their cache key);
// `initial` changes only what is written into nodes that are added from now on (public/nodes/graph.js mirrors this). The server creates
// no nodes itself today, so this function is the reference the tests compare graph.js with, not a call path of the server.
function initialParams(def) {
  const params = paramDefaults(def);
  for (const param of def.params) if (param.initial !== undefined) params[param.id] = clone(param.initial);
  return params;
}

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function isBlank(value) {
  return value === null || value === undefined || (typeof value === 'string' && value.trim() === '');
}

// Coerces saved/override values to the declared kinds and applies defaults.
// Blank numbers of an `optional` param become null; everything not coercible falls back to the default.
// Numbers are clamped to min/max; membership of select options is reported by checkParams(),
// not silently rewritten.
function normalizeParams(def, raw) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const defaults = paramDefaults(def);
  const out = { ...source };
  for (const param of def.params) {
    const fallback = defaults[param.id];
    // Optional control params keep saved/template shapes unchanged; execution applies their defaults.
    if (param.omitWhenAbsent && !Object.prototype.hasOwnProperty.call(source, param.id)) continue;
    let value = Object.prototype.hasOwnProperty.call(source, param.id) ? source[param.id] : fallback;
    if (value === undefined) value = fallback;
    if (param.kind === 'number' || param.kind === 'integer' || param.kind === 'slider') {
      if (isBlank(value)) {
        value = param.optional ? null : fallback;
      } else {
        let number = Number(value);
        if (!Number.isFinite(number)) {
          number = fallback === null || fallback === undefined ? null : Number(fallback);
        }
        if (number !== null) {
          if (param.kind === 'integer') number = Math.round(number);
          if (Number.isFinite(param.min) && number < param.min) number = param.min;
          if (Number.isFinite(param.max) && number > param.max) number = param.max;
        }
        value = number;
      }
    } else if (param.kind === 'boolean') {
      if (typeof value === 'string') value = value === 'true' || value === '1';
      else value = Boolean(value);
    } else if (['text', 'textarea', 'code', 'select', 'color'].includes(param.kind)) {
      value = value === null || value === undefined ? '' : typeof value === 'string' ? value : String(value);
    } else if (param.kind === 'tags') {
      value = Array.isArray(value) ? value.map(String) : [];
    } else if (param.kind === 'assets') {
      value = Array.isArray(value) ? value : [];
    } else if (param.kind === 'marks') {
      value = normalizeMarks(param, value);
    } else if (param.kind === 'notes') {
      value = normalizeNotes(param, value);
    } else if (compositions.isCompositionKind(param.kind)) {
      value = compositions.modelOf(param.kind).normalizeComposition(value);
    }
    out[param.id] = value;
  }
  return out;
}

// The marks of a `marks` param as they count: ids in the order of their keys (sorted), only options the param lists and not the first one (an
// item without a mark has it), at most MAX_MARKS. Anything else (not an object, a bad id, an unknown option) is dropped.
function normalizeMarks(param, value) {
  const out = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out;
  const allowed = param.options.slice(1);
  for (const id of Object.keys(value).sort()) {
    if (Object.keys(out).length >= MAX_MARKS) break;
    if (MARK_ID_PATTERN.test(id) && allowed.includes(value[id])) out[id] = value[id];
  }
  return out;
}

// The notes of a `notes` param as they count: ids in the order of their keys (sorted), texts trimmed (inner white space kept) and cut to
// MAX_NOTE_CHARS characters, at most MAX_NOTES. A bad id, an empty text, a text that is no string and the key NOTES_WHOLE of a param without
// `whole` are dropped, so an empty field is no note and the cache key is the one without it.
function normalizeNotes(param, value) {
  const out = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out;
  for (const id of Object.keys(value).sort()) {
    if (Object.keys(out).length >= MAX_NOTES) break;
    if (!MARK_ID_PATTERN.test(id) || (id === NOTES_WHOLE && param.whole !== true)) continue;
    if (param.edits) {
      // a text itself: { text, was } (a plain string is a text without `was`)
      const entry = typeof value[id] === 'string' ? { text: value[id] } : value[id];
      if (!entry || typeof entry !== 'object' || Array.isArray(entry) || typeof entry.text !== 'string') continue;
      const cut = (text) => [...String(text).replace(/\r\n?/g, '\n').trim()].slice(0, MAX_EDIT_CHARS).join('').trim();
      const text = cut(entry.text);
      const was = typeof entry.was === 'string' ? cut(entry.was) : '';
      if (text) out[id] = was ? { text, was } : { text };
      continue;
    }
    if (typeof value[id] !== 'string') continue;
    const text = [...value[id].replace(/\r\n?/g, '\n').trim()].slice(0, MAX_NOTE_CHARS).join('').trim();
    if (text) out[id] = text;
  }
  return out;
}

// Static option values of a select param (strings or { value, label } objects).
function staticOptionValues(param) {
  if (!Array.isArray(param.options)) return null;
  return param.options.map((option) => (option && typeof option === 'object' ? option.value : option));
}

// Reports invalid select values of the params as issue strings.
function checkParams(def, params) {
  const issues = [];
  for (const param of def.params) {
    const value = params[param.id];
    if (param.kind === 'select' && !param.optionsSource && value !== '' && value !== null && value !== undefined) {
      const options = staticOptionValues(param);
      const hidden = Array.isArray(param.hiddenOptions) ? param.hiddenOptions : [];
      if (options && !options.some((option) => String(option) === String(value)) && !hidden.includes(String(value))) {
        issues.push(`param ${param.id}: "${value}" is not a valid option`);
      }
    }
  }
  return issues;
}

/* ---------- registry instance ---------- */

function createRegistry() {
  const defs = new Map();

  function register(definition) {
    const def = normaliseDefinition(definition);
    if (defs.has(def.type)) throw invalid(def.type, 'already registered');
    defs.set(def.type, Object.freeze(def));
    return def;
  }

  function unregister(type) {
    return defs.delete(type);
  }

  function get(type) {
    return defs.get(type) || null;
  }

  function list() {
    return [...defs.values()];
  }

  // Ports of a node given its (normalised or raw) params, honouring portVariants and limitsFor. An input with `limitBy`
  // gets a `limit`: { known: true, max, roles, required, subject } while the node's limitsFor(params) can say what the
  // chosen model takes (`max` is then the smaller of that and the fixed maximum of the port), { known: false } while it
  // cannot (the fixed maximum stays the ceiling).
  function portsFor(def, params) {
    let { inputs, outputs } = def;
    if (def.portVariants) {
      const raw = params && Object.prototype.hasOwnProperty.call(params, def.portVariants.param)
        ? params[def.portVariants.param]
        : paramDefaults(def)[def.portVariants.param];
      const variant = def.portVariants.values[String(raw)];
      if (variant?.inputs) inputs = variant.inputs;
      if (variant?.outputs) outputs = variant.outputs;
    }
    if (typeof def.limitsFor === 'function' && inputs.some((port) => port.limitBy)) {
      let limits = {};
      try {
        limits = def.limitsFor(params && typeof params === 'object' ? params : {}) || {};
      } catch (_) {
        limits = {};
      }
      inputs = inputs.map((port) => {
        if (!port.limitBy) return port;
        const limit = limits[port.id];
        if (!limit || !Number.isFinite(limit.max)) return { ...port, limit: { known: false } };
        const max = Number.isFinite(port.max) ? Math.min(port.max, limit.max) : limit.max;
        return { ...port, max, limit: { known: true, max, roles: Array.isArray(limit.roles) ? limit.roles : [], required: limit.required === true, subject: String(limit.subject || '') } };
      });
    }
    return { inputs, outputs };
  }

  // true when usable, otherwise the human-readable reason.
  function availability(def) {
    if (typeof def.available !== 'function') return true;
    try {
      const result = def.available();
      if (result === true || result === undefined) return true;
      return typeof result === 'string' && result ? result : 'unavailable';
    } catch (err) {
      return `availability check failed: ${err.message}`;
    }
  }

  function publicDescriptor(def) {
    const descriptor = {
      type: def.type,
      version: def.version,
      category: def.category,
      label: def.label,
      keywords: def.keywords.slice(),
      inputs: clone(def.inputs),
      outputs: clone(def.outputs),
      params: def.params.map((param) => {
        const out = {};
        for (const [key, value] of Object.entries(param)) {
          if (typeof value !== 'function') out[key] = clone(value);
        }
        return out;
      }),
      paid: def.paid,
      cost: { unit: def.cost.unit, hasEstimate: Boolean(def.cost.estimate) },
      available: availability(def)
    };
    if (def.portVariants) descriptor.portVariants = clone(def.portVariants);
    const provider = providerOf(def);
    if (provider) descriptor.provider = provider;
    if (def.experimental) descriptor.experimental = true;
    // the node view offers the timeline review for these nodes (docs/timeline-review.md)
    if (typeof def.timeline === 'function') descriptor.timeline = true;
    if (def.description) descriptor.description = String(def.description);
    return descriptor;
  }

  // Payload of GET /api/nodes/registry (SPEC §11.1).
  function publicRegistry() {
    return {
      version: REGISTRY_VERSION,
      ...typesLib.describe(),
      categories: CATEGORIES.slice(),
      nodeTypes: list().map(publicDescriptor)
    };
  }

  return {
    register,
    unregister,
    get,
    list,
    portsFor,
    availability,
    publicDescriptor,
    publicRegistry,
    paramDefaults,
    initialParams,
    normalizeParams,
    checkParams
  };
}

const defaultRegistry = createRegistry();

// Node modules of later packages add themselves here.
require('./nodes-basic').registerAll(defaultRegistry);
require('./nodes-magnific').registerAll(defaultRegistry);
require('./nodes-suno').registerAll(defaultRegistry);
require('./nodes-juice').registerAll(defaultRegistry);
require('./nodes-vivix').registerAll(defaultRegistry);
require('./nodes-runway').registerAll(defaultRegistry);
require('./nodes-camera').registerAll(defaultRegistry);
require('./nodes-video-review').registerAll(defaultRegistry);
require('./nodes-generate').registerAll(defaultRegistry);
require('./nodes-fal').registerAll(defaultRegistry);
require('./nodes-edit').registerAll(defaultRegistry);
require('./nodes-dialogue').registerAll(defaultRegistry);
require('./nodes-rough-cut').registerAll(defaultRegistry);
require('./nodes-social-clips').registerAll(defaultRegistry);
require('./nodes-music-video').registerAll(defaultRegistry);
require('./nodes-music-video-hud').registerAll(defaultRegistry);
require('./nodes-documents').registerAll(defaultRegistry);
require('./nodes-explainer').registerAll(defaultRegistry);
require('./nodes-influencer').registerAll(defaultRegistry);
require('./nodes-explainer-video').registerAll(defaultRegistry);
require('./nodes-ad-spot').registerAll(defaultRegistry);
require('./nodes-composer').registerAll(defaultRegistry);
require('./nodes-video-composer').registerAll(defaultRegistry);
// the event video (WP53): the analysis of the clips and photos; the style, the music and the plan; the cut and the render
require('./nodes-event-video-media').registerAll(defaultRegistry);
require('./nodes-event-video').registerAll(defaultRegistry);
require('./nodes-event-video-render').registerAll(defaultRegistry);

// A param the node keeps for itself (not an input of an app or of run_workflow), e.g. the files of the Composer
const isInternalParam = (param) => Boolean(param && param.internal === true);

module.exports = {
  isInternalParam,
  REGISTRY_VERSION,
  CATEGORIES,
  PARAM_KINDS,
  MAX_MARKS,
  MAX_NOTES,
  MAX_NOTE_CHARS,
  NOTES_WHOLE,
  normalizeNotes,
  createRegistry,
  registry: defaultRegistry,
  register: defaultRegistry.register,
  unregister: defaultRegistry.unregister,
  get: defaultRegistry.get,
  list: defaultRegistry.list,
  portsFor: defaultRegistry.portsFor,
  availability: defaultRegistry.availability,
  publicDescriptor: defaultRegistry.publicDescriptor,
  publicRegistry: defaultRegistry.publicRegistry,
  isRestricted,
  agentBlocked,
  blockedFor,
  providerOf,
  paramDefaults,
  initialParams,
  normalizeParams,
  checkParams
};
