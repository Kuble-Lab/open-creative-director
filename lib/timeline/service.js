'use strict';

const fsp = require('fs/promises');
const assets = require('../nodes/assets');
const sessions = require('../store');
const { reviewForAsset } = require('./review-store');
const access = require('../access');
const { isPlainObject } = require('../nodes/types');
const { assertEditable } = require('../nodes/workflows-store');

const REWRITE_SYSTEM = 'Rewrite exactly one clip prompt. Keep the format, subject tags and timing lines exactly. Change only what the feedback asks. Use neighbouring prompts only for continuity. Return only the new prompt.';
// A clip that is animated from a generated still (image to video, lipsync) gets who and what is visible from that still.
// Feedback about people, faces, clothing or the setting has to change the still; a motion prompt alone cannot do it.
const REWRITE_SCENE_SYSTEM = [
  'You revise one clip of a film. The clip is made in two steps: first a still image is generated from image_prompt, then the still is animated (with clip_prompt as motion prompt when it is given).',
  'Apply the feedback. Who or what is visible, people, faces, age, clothing, the setting, the composition and the light come from the still: change image_prompt for these.',
  'Camera moves and what happens over time come from clip_prompt.',
  'If a person or object has to disappear, remove it from both prompts completely and describe the frame without it (do not write that it is missing).',
  'Change only what the feedback asks. Keep the language, format, names, subject tags and timing lines of everything else exactly. Use neighbouring prompts only for continuity.',
  'Answer with JSON only: {"image_prompt": string or null, "clip_prompt": string or null}. null means this prompt stays as it is.'
].join(' ');
const keyValid = (key) => typeof key === 'string' && /^[A-Za-z0-9_][A-Za-z0-9_.:-]{0,159}$/.test(key) && !['__proto__', 'prototype', 'constructor'].includes(key);
const fail = (code, message, extra = {}) => Object.assign(new Error(message), { code, ...extra });

const atItem = (value, item) => value?.type === 'list' ? value.items[item] : item === null || item === 0 ? value : undefined;
const media = (value) => value && ['video', 'audio', 'image'].includes(value.type) && typeof value.assetId === 'string' && value.missing !== true;
const sameAsset = (a, b) => media(a) && media(b) && a.assetId === b.assetId && a.sessionId === b.sessionId;
const assetView = (value) => media(value) ? { id: value.assetId, url: value.url, duration: Number.isFinite(value.duration) ? value.duration : null } : null;

async function storedAsset(value) {
  if (!media(value)) return null;
  const ledger = await sessions.readLedger(value.sessionId);
  const entry = ledger.find((item) => item.id === value.assetId);
  if (!entry) return null;
  const resolved = assets.valueFromLedgerEntry(value.sessionId, entry);
  await fsp.access(assets.assetFilePath(resolved));
  if (resolved.type !== 'image' && !resolved.duration) resolved.duration = await assets.probeUploadSeconds(assets.assetFilePath(resolved));
  return resolved;
}

// The scene rewrite answers with JSON; tolerate a code fence or text around the object.
function parseAnswer(text) {
  if (typeof text !== 'string') return null;
  const start = text.indexOf('{'), end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const value = JSON.parse(text.slice(start, end + 1));
    return isPlainObject(value) ? value : null;
  } catch (_) { return null; }
}

function createTimelineService({ store, registry, engine = require('../nodes/engine'), reviewStore = store?.timelineReviews, resolveAsset = storedAsset,
  runEngine, complete = (options) => require('../nodes/llm').completeText(options), getConfig = () => ({}) } = {}) {
  if (!store || !registry) throw new Error('Timeline service needs a store and registry');

  function context(workflow, results, node) {
    const def = registry.get(node.type);
    if (!def) return null;
    const params = engine.effectiveParams(registry, def, node);
    const ports = registry.portsFor(def, params);
    return { def, params, ports, ...engine.resolveStoredInputs({ node, ports, params, edges: workflow.graph.edges, results }) };
  }

  // Resolve the edge position before following any pass-through. Repeated assets are still distinct items.
  function producerOf(workflow, results, target, port, item, value) {
    const nodes = new Map(workflow.graph.nodes.map((node) => [node.id, node]));
    const seen = new Set();
    const output = (id, portId) => engine.selectedVariant(results.nodes?.[id])?.[portId];
    function throughInput(node, portId, index) {
      const ctx = context(workflow, results, node);
      const input = ctx?.ports.inputs.find((entry) => entry.id === portId);
      if (!input || ctx.errors[portId]) return null;
      const edges = workflow.graph.edges.filter((edge) => edge.to.node === node.id && edge.to.port === portId);
      let offset = 0;
      for (const edge of input.multiple ? edges : edges.slice(0, 1)) {
        const source = output(edge.from.node, edge.from.port);
        if (!source) return null;
        const length = source.type === 'list' ? source.items.length : 1;
        const position = index === null ? 0 : index;
        if (position >= offset && position < offset + length) return trace(edge.from.node, edge.from.port, source.type === 'list' ? position - offset : null);
        offset += length;
      }
      return null;
    }
    function trace(nodeId, portId, index) {
      const key = JSON.stringify([nodeId, portId, index]);
      if (seen.has(key)) return null;
      seen.add(key);
      const node = nodes.get(nodeId), ctx = node && context(workflow, results, node);
      if (!ctx || !sameAsset(atItem(output(nodeId, portId), index), value)) return null;
      if (node.type === 'util.pick') {
        const list = ctx.inputs.items?.items;
        if (!list) return null;
        const picked = ctx.params.index < 0 ? list.length + ctx.params.index : ctx.params.index;
        return sameAsset(list[picked], value) ? throughInput(node, 'items', picked) : null;
      }
      if (node.type === 'util.router') return throughInput(node, 'inputs', ctx.params.index);
      if (node.type === 'input.media_list') {
        // Upload lists can reference generated assets. Only a unique stored producer can be followed.
        const candidates = [];
        for (const other of workflow.graph.nodes) {
          const def = registry.get(other.type);
          if (!def || def.category === 'input' || def.category === 'utility') continue;
          for (const [outPort, outValue] of Object.entries(engine.selectedVariant(results.nodes?.[other.id]) || {})) {
            const values = outValue?.type === 'list' ? outValue.items : [outValue];
            values.forEach((candidate, at) => {
              if (sameAsset(candidate, value)) candidates.push({ node: other, port: outPort, item: outValue?.type === 'list' ? at : null });
            });
          }
        }
        return candidates.length === 1 ? trace(candidates[0].node.id, candidates[0].port, candidates[0].item) : null;
      }
      if (['input', 'utility', 'output'].includes(ctx.def.category)) return null;
      return { nodeId, item: index };
    }
    return throughInput(target, port, item);
  }

  function promptOf(ctx, item) {
    if (!Number.isSafeInteger(item) || item < 0) return null;
    for (const port of ctx.ports.inputs) {
      if (port.type !== 'text' || port.multiple || !ctx.mapped.includes(port.id)) continue;
      const value = ctx.inputs[port.id]?.items?.[item];
      if (value?.type === 'text' && typeof value.value === 'string') return { port: port.id, text: value.value };
    }
    return null;
  }

  // The generated still a clip is animated from: the first mapped image input whose item traces back to a node with a
  // per-item text prompt (image.edit, image.generate ...). Only then the still can be made again with a changed prompt.
  function imageSourceOf(workflow, results, node, ctx, item) {
    if (!ctx || !Number.isSafeInteger(item) || item < 0) return null;
    for (const port of ctx.ports.inputs) {
      if (!ctx.mapped.includes(port.id) || ctx.inputs[port.id]?.type !== 'list') continue;
      const value = ctx.inputs[port.id].items[item];
      if (!media(value) || value.type !== 'image') continue;
      const found = producerOf(workflow, results, node, port.id, item, value);
      if (!found || !Number.isSafeInteger(found.item)) continue;
      const source = workflow.graph.nodes.find((entry) => entry.id === found.nodeId);
      const sourceContext = source && context(workflow, results, source);
      const prompt = sourceContext && promptOf(sourceContext, found.item);
      if (prompt) return { nodeId: found.nodeId, item: found.item, port: prompt.port, prompt: prompt.text };
    }
    return null;
  }

  // An item edit is stale when the text it replaced has changed upstream (for example a planner ran again): the engine
  // then ignores it, and the feedback behind it is no longer in the clip.
  function editState(workflow, results, node, port, item) {
    const edit = node?.itemEdits?.[port]?.[item];
    if (!edit || typeof edit.was !== 'string') return null;
    const raw = context(workflow, results, { ...node, itemEdits: undefined })?.inputs[port]?.items?.[item];
    return raw?.type === 'text' && raw.value !== edit.was ? 'stale' : 'applied';
  }

  function videoReview(workflow, results, cut, clips, duration) {
    const film = Object.values(engine.selectedVariant(results.nodes?.[cut.id]) || {}).filter(v => v.type === 'video');
    for (const node of workflow.graph.nodes.filter(n => n.type === 'video.review')) {
      const stored = results.nodes?.[node.id];
      const value = engine.selectedVariant(stored)?.report?.value;
      if (!value) continue;
      let report;
      try { report = JSON.parse(value); } catch { continue; }
      if (!Array.isArray(report?.findings)) continue;
      const ctx = context(workflow, results, node);
      if (!ctx || Object.keys(ctx.errors).length) continue;
      const entry = stored.history.find(e => e.id === stored.selected.entry);
      if (entry.cacheKey?.startsWith('sha256:') && entry.cacheKey !== engine.computeCacheKey(ctx.def, ctx.params, ctx.inputs, entry.stamp)) continue;
      const videos = ctx.inputs.video?.items || [];
      const direct = workflow.graph.edges.some(e => e.from.node === cut.id && e.to.node === node.id && e.to.port === 'video');
      const ordered = videos.length === clips.length && clips.every((clip, i) => clip.asset && clip.asset.id === videos[i].assetId);
      if (!direct && !(videos.length === 1 && film.some(v => sameAsset(v, videos[0]))) && !(report.mode === 'clips' && ordered)) continue;
      const unassigned = [];
      const ids = new Set(report.findings.map(f => f?.id));
      for (const [index, finding] of report.findings.entries()) {
        if (!isPlainObject(finding)) continue;
        let id = finding.id;
        if (typeof id !== 'string' || !id.trim()) {
          id = 'legacy-' + (index + 1);
          while (ids.has(id)) id += '-';
          ids.add(id);
        }
        const f = { severity: null, category: null, message: null, suggested_feedback: null, ...finding, id };
        let targets = [];
        if (report.mode === 'clips') {
          if (ordered && Number.isInteger(f.clip) && clips[f.clip]) targets = [clips[f.clip]];
        } else if (!(f.start <= 0 && f.end >= (report.duration || duration))) {
          targets = clips.filter(c => f.start < c.start + c.duration && (f.end > c.start || (f.start === f.end && f.start === c.start)));
        }
        if (!targets.length) unassigned.push(f);
        for (const target of targets) target.findings.push(f);
      }
      return { nodeId: node.id, usd: report.usd, passed: report.passed, unassigned };
    }
    return null;
  }

  async function buildView(workflow, results, node, reviews, hydrate, resolved) {
    const ctx = resolved ? { def: registry.get(node.type), ...resolved } : context(workflow, results, node);
    if (typeof ctx?.def.timeline !== 'function') return null;
    const inputs = {};
    for (const [port, value] of Object.entries(ctx.inputs)) inputs[port] = await hydrate(value);
    const model = ctx.def.timeline({ inputs, params: ctx.params });
    if (!model) return null;
    const clips = model.clips.map((clip) => {
      const value = atItem(inputs[clip.port], clip.item);
      const asset = assetView(value);
      const producer = asset ? producerOf(workflow, results, node, clip.port, clip.item, value) : null;
      const source = producer && workflow.graph.nodes.find((entry) => entry.id === producer.nodeId);
      const sourceContext = source && context(workflow, results, source);
      const prompt = sourceContext && promptOf(sourceContext, producer.item);
      const notes = sourceContext && Number.isSafeInteger(producer.item) && sourceContext.def.params.some((param) =>
        param.kind === 'notes' && param.items && sourceContext.inputs[param.items]?.type === 'list' && producer.item < sourceContext.inputs[param.items].items.length);
      const still = notes ? null : imageSourceOf(workflow, results, source, sourceContext, producer?.item);
      const stillNode = still && workflow.graph.nodes.find((entry) => entry.id === still.nodeId);
      const edits = [prompt && editState(workflow, results, source, prompt.port, producer.item), still && editState(workflow, results, stillNode, still.port, still.item)];
      const over = clip.lipsync && asset?.duration - clip.duration > 0.3 + 1e-9 ? asset.duration - clip.duration : 0;
      return { ...clip, findings: [], asset, over, missing: !asset, producer, prompt: prompt?.text ?? null, promptPort: prompt?.port ?? null,
        feedbackCapability: notes ? 'notes' : prompt ? 'prompt' : still ? 'image' : null,
        imageSource: still ? { nodeId: still.nodeId, item: still.item } : null, imagePrompt: still?.prompt ?? null, imagePromptPort: still?.port ?? null,
        feedbackStale: edits.includes('stale'),
        ...(clip.sound ? { soundAsset: assetView(atItem(inputs[clip.sound.port], clip.sound.item)) } : {}),
        review: reviewForAsset(reviews.nodes?.[node.id]?.[clip.key], asset?.id) };
    });
    const review = videoReview(workflow, results, node, clips, model.duration);
    return { ...model, ...(review ? { review } : {}), reviewRequired: ctx.params.review === 'required', workflowId: workflow.id, nodeId: node.id, label: node.label || ctx.def.label,
      audioAsset: model.audio ? assetView(atItem(inputs[model.audio.port], model.audio.item)) : null, clips };
  }

  function hydrator(workflow) {
    const cache = new Map();
    return async function hydrate(value) {
      if (value?.type === 'list') return { ...value, items: await Promise.all(value.items.map(hydrate)) };
      if (!media(value)) return value;
      const key = JSON.stringify([value.sessionId, value.assetId]);
      if (!cache.has(key)) cache.set(key, Promise.resolve().then(() => resolveAsset(value, { workflow })).catch(() => null));
      const resolved = await cache.get(key);
      // Keep known slot lengths and list positions even if the file has disappeared.
      return media(resolved) ? { ...value, ...resolved } : { ...value, missing: true };
    };
  }

  async function getTimeline(workflowId, nodeId) {
    const { workflow, results } = await store.getWorkflow(workflowId);
    const node = workflow.graph.nodes.find((entry) => entry.id === nodeId);
    if (!node) throw Object.assign(new Error('Timeline node not found'), { code: 'NODE_NOT_FOUND' });
    const reviews = reviewStore ? await reviewStore.read(workflowId) : { nodes: {} };
    return buildView(workflow, results, node, reviews, hydrator(workflow));
  }

  async function listTimelineNodes(workflowId) {
    const { workflow, results } = await store.getWorkflow(workflowId);
    const hydrate = hydrator(workflow), list = [];
    for (const node of workflow.graph.nodes) {
      if (typeof registry.get(node.type)?.timeline !== 'function') continue;
      const view = await buildView(workflow, results, node, { nodes: {} }, hydrate);
      if (view) list.push({ nodeId: node.id, type: node.type, label: view.label, duration: view.duration, clips: view.clips.length });
    }
    return list;
  }

  // The caller supplies the run's resolved inputs, including fresh upstream results. No workflow lock is held here.
  async function checkReview({ workflow, results, node, params, inputs }) {
    const reviews = reviewStore ? await reviewStore.read(workflow.id) : { nodes: {} };
    const view = await buildView(workflow, results, node, reviews, hydrator(workflow), { params, inputs });
    const total = view?.clips.length || 0;
    const open = view?.clips.filter((clip) => clip.review.status !== 'approved').length || 0;
    return { approved: Boolean(view && total && !open), open, total };
  }

  async function writable(viewer, workflowId) {
    if (access.isUnconfirmed(viewer)) throw new access.LoginUnconfirmedError();
    const loaded = await store.getWorkflow(workflowId);
    if (!access.canUse(loaded.workflow, viewer)) throw fail('WORKFLOW_NOT_FOUND', 'Workflow not found');
    assertIdle(workflowId);
    return loaded;
  }

  function assertIdle(workflowId) {
    if (runEngine?.isBusy(workflowId)) throw fail('RUN_ACTIVE', 'A run is active for this workflow', { runId: runEngine.activeRun(workflowId)?.runId || null });
  }

  async function setReviews(viewer, workflowId, nodeId, request) {
    if (!isPlainObject(request) || !['approved', 'open'].includes(request.status) ||
        (request.keys !== undefined) === (request.kind !== undefined) ||
        (request.keys !== undefined && (!Array.isArray(request.keys) || !request.keys.length || request.keys.length > 500 || !request.keys.every(keyValid))) ||
        (request.kind !== undefined && (typeof request.kind !== 'string' || !/^[a-z_]{1,32}$/.test(request.kind)))) {
      throw fail('INVALID_REQUEST', 'Invalid timeline review selection');
    }
    await writable(viewer, workflowId);
    const view = await getTimeline(workflowId, nodeId);
    if (!view) throw fail('TIMELINE_UNAVAILABLE', 'Timeline is not available');
    const selected = request.keys ? [...new Set(request.keys)].map((key) => view.clips.find((clip) => clip.key === key))
      : view.clips.filter((clip) => clip.kind === request.kind);
    if (!selected.length || selected.some((clip) => !clip)) throw fail('INVALID_REQUEST', 'Unknown timeline clip');
    if (request.status === 'approved' && selected.some((clip) => !clip.asset)) throw fail('TIMELINE_ASSET_MISSING', 'Missing clips cannot be approved');
    for (const clip of selected) await reviewStore.setReview(workflowId, nodeId, clip.key, { status: request.status, assetId: clip.asset?.id, by: viewer.email || 'lokal' });
    return getTimeline(workflowId, nodeId);
  }

  async function feedback(viewer, workflowId, nodeId, clipKey, request) {
    if (!keyValid(clipKey) || !isPlainObject(request) || typeof request.text !== 'string' || request.text.length > 8000 || !Number.isSafeInteger(request.rev) || request.rev < 0) {
      throw fail('INVALID_REQUEST', 'Feedback needs text and a browser revision');
    }
    const { workflow, results } = await writable(viewer, workflowId);
    if (request.rev !== workflow.rev) throw fail('REV_CONFLICT', 'Workflow was changed elsewhere', { rev: workflow.rev });
    const view = await getTimeline(workflowId, nodeId);
    const clip = view?.clips.find((entry) => entry.key === clipKey);
    if (!clip) throw fail('TIMELINE_CLIP_NOT_FOUND', 'Timeline clip not found');
    if (!clip.producer || !Number.isSafeInteger(clip.producer.item)) throw fail('TIMELINE_REROLL_UNAVAILABLE', 'Clip has no mapped producer');
    const index = clip.producer.item;
    // feedback rewrites the prompt of the producer (and of the still of a scene): a locked node is refused before the language model is paid
    assertEditable(workflow, { viewer }, [clip.producer.nodeId, ...(clip.imageSource?.nodeId ? [clip.imageSource.nodeId] : [])]);
    const runRequest = { mode: 'items', nodeId: clip.producer.nodeId, items: [index] };
    const text = request.text.trim();
    if (!text) return { prompt: clip.prompt, rev: workflow.rev, runRequest };
    const graph = JSON.parse(JSON.stringify(workflow.graph));
    const producer = graph.nodes.find((entry) => entry.id === clip.producer.nodeId);
    const ctx = context(workflow, results, producer);
    let prompt = clip.prompt || '', was = prompt, image = null;
    if (clip.feedbackCapability === 'notes') {
      const param = ctx.def.params.find((entry) => entry.kind === 'notes' && entry.items && ctx.inputs[entry.items]?.type === 'list' && index < ctx.inputs[entry.items].items.length);
      const item = ctx.inputs[param.items].items[index];
      // The scene/voice notes use the scene id, falling back to their one-based sN convention.
      const key = require('../explainer-scene').parseBrief(item?.value || '').id || `s${index + 1}`;
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(key) || text.length > require('../nodes/registry').MAX_NOTE_CHARS) throw fail('INVALID_REQUEST', 'Invalid or overlong scene note');
      producer.params = { ...producer.params, [param.id]: { ...producer.params?.[param.id], [key]: text } };
    } else if (clip.feedbackCapability === 'prompt' || clip.feedbackCapability === 'image') {
      const model = require('../nodes/nodes-music-video-hud').HUD_DEFAULT_MODEL;
      const position = view.clips.indexOf(clip);
      const scene = Boolean(clip.imageSource && clip.imagePromptPort);
      const system = scene ? REWRITE_SCENE_SYSTEM : REWRITE_SYSTEM;
      const neighbour = (other) => other ? (scene ? { image_prompt: other.imagePrompt || null, clip_prompt: other.prompt || null } : other.prompt || null) : null;
      const modelPrompt = JSON.stringify({ ...(scene ? { image_prompt: clip.imagePrompt, ...(clip.prompt !== null ? { clip_prompt: clip.prompt } : {}) } : { prompt }),
        feedback: text, kind: clip.kind, line: clip.text, duration: clip.duration,
        neighbours: [neighbour(view.clips[position - 1]), neighbour(view.clips[position + 1])] });
      const config = getConfig() || {};
      const sized = { model, system, prompt: modelPrompt, maxTokens: scene ? 6000 : 3500 };
      const estimate = require('../nodes/assistant').questionEstimateUsd;
      const result = await complete({ ...sized, temperature: 0.2, sessionId: workflow.sessionId || 'nodes', user: viewer.email || 'lokal',
        restrictedModels: config.restrictedBrainModels || [], estimateUsd: estimate({ ...sized, choosable: config.restrictedBrainModels || [] }), unknownCostUsd: estimate(sized) });
      const usable = (value) => typeof value === 'string' && value.trim() && value.length <= 8000;
      let clipPrompt = null, imagePrompt = null;
      if (scene) {
        const answer = parseAnswer(result?.text);
        if (!answer) throw fail('TIMELINE_BAD_ANSWER', 'The model did not return usable prompts');
        if (answer.image_prompt !== null && answer.image_prompt !== undefined) {
          if (!usable(answer.image_prompt)) throw fail('TIMELINE_BAD_ANSWER', 'The model did not return a usable image prompt');
          if (answer.image_prompt.trim() !== String(clip.imagePrompt).trim()) imagePrompt = answer.image_prompt;
        }
        if (clip.prompt !== null && answer.clip_prompt !== null && answer.clip_prompt !== undefined) {
          if (!usable(answer.clip_prompt)) throw fail('TIMELINE_BAD_ANSWER', 'The model did not return a usable prompt');
          if (answer.clip_prompt.trim() !== String(clip.prompt).trim()) clipPrompt = answer.clip_prompt;
        }
        if (clipPrompt === null && imagePrompt === null) throw fail('TIMELINE_BAD_ANSWER', 'The model changed neither prompt');
      } else {
        if (!usable(result?.text)) throw fail('TIMELINE_BAD_ANSWER', 'The model did not return a usable prompt');
        clipPrompt = result.text;
      }
      if (clipPrompt !== null) {
        // Keep the original upstream anchor even when a previous item edit is being revised.
        const original = context(workflow, results, { ...producer, itemEdits: undefined }).inputs[clip.promptPort]?.items[index]?.value;
        producer.itemEdits = { ...producer.itemEdits, [clip.promptPort]: { ...producer.itemEdits?.[clip.promptPort], [index]: { text: clipPrompt, was: original } } };
        prompt = clipPrompt;
      }
      if (imagePrompt !== null) {
        const stillNode = graph.nodes.find((entry) => entry.id === clip.imageSource.nodeId);
        const at = clip.imageSource.item, port = clip.imagePromptPort;
        const original = context(workflow, results, { ...stillNode, itemEdits: undefined }).inputs[port]?.items[at]?.value;
        if (typeof original !== 'string') throw fail('TIMELINE_FEEDBACK_UNAVAILABLE', 'The still of this clip has no prompt that can be changed');
        stillNode.itemEdits = { ...stillNode.itemEdits, [port]: { ...stillNode.itemEdits?.[port], [at]: { text: imagePrompt, was: original } } };
        image = { was: clip.imagePrompt, prompt: imagePrompt };
        if (clipPrompt === null && clip.prompt === null) { was = clip.imagePrompt; prompt = imagePrompt; }
      }
      // A stale edit left on a prompt the model kept would keep the clip marked as stale: the new feedback replaces it.
      const dropStale = (target, port, at) => {
        if (!target || !port || editState(workflow, results, target, port, at) !== 'stale') return;
        Object.assign(target, require('../../public/nodes/item-edits').withoutItemEdit(target, port, at));
        if (!target.itemEdits) delete target.itemEdits;
      };
      if (clipPrompt === null) dropStale(producer, clip.promptPort, index);
      if (imagePrompt === null && scene) dropStale(graph.nodes.find((entry) => entry.id === clip.imageSource.nodeId), clip.imagePromptPort, clip.imageSource.item);
    } else {
      throw fail('TIMELINE_FEEDBACK_UNAVAILABLE', 'Clip cannot take feedback');
    }
    const saved = await store.saveGraph(workflowId, { baseRev: request.rev, graph, user: viewer.email || 'lokal', actor: { viewer }, assertWritable: () => assertIdle(workflowId) });
    await reviewStore.appendFeedback(workflowId, nodeId, clipKey, { text, by: viewer.email || 'lokal', was, prompt, ...(image ? { image } : {}) });
    return { ...saved, prompt, ...(image ? { imagePrompt: image.prompt } : {}), runRequest };
  }

  async function applyVideoReviewFeedback(viewer, workflowId, nodeId, request) {
    if (!isPlainObject(request) || Object.keys(request).some(key => !['rev', 'finding_ids', 'severity', 'text_override'].includes(key))) {
      throw fail('INVALID_REQUEST', 'Unknown video review feedback field');
    }
    const { finding_ids: ids, severity, text_override: overrides = {}, rev } = request;
    const validId = id => typeof id === 'string' && id.trim() && id.length <= 160;
    if (!Number.isSafeInteger(rev) || rev < 0 ||
        (ids !== undefined && (severity !== undefined || !Array.isArray(ids) || !ids.length || ids.length > 500 || !ids.every(validId))) ||
        (severity !== undefined && !['error', 'warning'].includes(severity)) ||
        !isPlainObject(overrides) || Object.entries(overrides).some(([id, text]) => !validId(id) || typeof text !== 'string' || text.length > 8000)) {
      throw fail('INVALID_REQUEST', 'Invalid video review selection, overrides or revision');
    }
    const { workflow } = await writable(viewer, workflowId);
    if (workflow.rev !== rev) throw fail('REV_CONFLICT', 'Workflow was changed elsewhere', { rev: workflow.rev });
    const view = await getTimeline(workflowId, nodeId);
    if (!view) throw fail('TIMELINE_UNAVAILABLE', 'Timeline is not available');
    const wanted = ids && new Set(ids), known = new Set(), applied = [], skipped = [], jobs = [];
    const selected = f => {
      known.add(f.id);
      return wanted ? wanted.has(f.id) : f.severity === 'error' || (severity === 'warning' && f.severity === 'warning');
    };
    for (const f of view.review?.unassigned || []) {
      if (selected(f)) skipped.push({ finding_id: f.id, reason: 'unassigned' });
    }
    for (const clip of view.clips) {
      const texts = [], finding_ids = [];
      for (const f of clip.findings.filter(selected)) {
        const text = Object.hasOwn(overrides, f.id) ? overrides[f.id] : f.suggested_feedback;
        const reason = clip.missing ? 'clip_missing' : !clip.feedbackCapability || !Number.isSafeInteger(clip.producer?.item)
          ? 'feedback_unavailable' : typeof text !== 'string' || !text.trim() ? 'empty_feedback' : null;
        if (reason) skipped.push({ finding_id: f.id, clip_key: clip.key, reason });
        else { texts.push(text.trim()); finding_ids.push(f.id); }
      }
      if (!texts.length) continue;
      const text = texts.join('\n');
      const limit = clip.feedbackCapability === 'notes' ? require('../nodes/registry').MAX_NOTE_CHARS : 8000;
      if (text.length > limit) throw fail('INVALID_REQUEST', 'Combined feedback too long for ' + clip.key);
      jobs.push({ key: clip.key, text, finding_ids });
    }
    for (const id of wanted || []) if (!known.has(id)) skipped.push({ finding_id: id, reason: 'unknown_id' });

    const groups = new Map();
    let currentRev = rev;
    for (const [index, job] of jobs.entries()) {
      try {
        const answer = await feedback(viewer, workflowId, nodeId, job.key, { text: job.text, rev: currentRev });
        currentRev = answer.rev;
        applied.push({ clip_key: job.key, finding_ids: job.finding_ids });
        const { nodeId: producer, items } = answer.runRequest;
        if (!groups.has(producer)) groups.set(producer, new Set());
        for (const item of items) groups.get(producer).add(item);
      } catch (err) {
        if (!applied.length) throw err;
        // Earlier edits are saved. Stop before spending more and report the remaining work.
        for (const rest of jobs.slice(index)) {
          for (const finding_id of rest.finding_ids) skipped.push({ finding_id, clip_key: rest.key,
            reason: rest === job ? err.code || 'feedback_failed' : 'not_attempted' });
        }
        break;
      }
    }
    const itemGroups = Array.from(groups, ([nodeId, items]) => ({ nodeId, items: [...items].sort((a, b) => a - b) }));
    const runRequest = itemGroups.length ? { mode: 'items', strictItems: true, ...(itemGroups.length === 1 ? itemGroups[0] : { itemGroups }) } : null;
    return { rev: currentRev, applied, skipped, runRequest };
  }

  // Feedback that no longer applies (feedbackStale) is rewritten again with its last text, one clip after the other, each
  // with the then current revision. Nothing runs: the answer names the producing nodes for one run in mode selection
  // (unchanged items come from the cache). A failure stops the loop; what was rewritten before it stays saved.
  async function reapplyStale(viewer, workflowId, nodeId, { keys } = {}) {
    if (keys !== undefined && (!Array.isArray(keys) || !keys.length || keys.length > 500 || !keys.every(keyValid))) throw fail('INVALID_REQUEST', 'Invalid timeline clip keys');
    const view = await getTimeline(workflowId, nodeId);
    if (!view) throw fail('TIMELINE_UNAVAILABLE', 'Timeline is not available');
    const lastText = (clip) => {
      const entries = clip.review?.feedback || [];
      const text = entries[entries.length - 1]?.text;
      return typeof text === 'string' && text.trim() ? text : '';
    };
    if (keys && keys.some((key) => !view.clips.some((clip) => clip.key === key))) throw fail('INVALID_REQUEST', 'Unknown timeline clip');
    const chosen = view.clips.filter((clip) => (!keys || keys.includes(clip.key)) && clip.feedbackStale && clip.feedbackCapability && clip.feedbackCapability !== 'notes' && lastText(clip));
    const rewritten = [], nodes = new Set();
    let failed = null;
    for (const clip of chosen) {
      try {
        const { workflow } = await store.getWorkflow(workflowId);
        const answer = await feedback(viewer, workflowId, nodeId, clip.key, { text: lastText(clip), rev: workflow.rev });
        rewritten.push({ key: clip.key, text: lastText(clip), prompt: answer.prompt, ...(answer.imagePrompt ? { imagePrompt: answer.imagePrompt } : {}) });
        nodes.add(answer.runRequest.nodeId);
      } catch (err) {
        if (!rewritten.length) throw err;
        failed = { key: clip.key, code: err.code || 'ERROR', message: err.message };
        break;
      }
    }
    return { rewritten, ...(failed ? { failed } : {}), runRequest: nodes.size ? { mode: 'selection', nodeIds: [...nodes] } : null };
  }

  return { listTimelineNodes, getTimeline, checkReview, setReviews, feedback, applyVideoReviewFeedback, reapplyStale };
}

module.exports = { createTimelineService, REWRITE_SYSTEM, REWRITE_SCENE_SYSTEM, keyValid };
