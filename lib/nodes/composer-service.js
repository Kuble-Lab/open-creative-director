'use strict';

// Actions of the Composer editor that are more than moving layers (public/nodes/composer-ui.js), with the same rules for the app
// (lib/nodes/routes.js), the agent access (lib/mcp/composer-tools.js) and the node assistant:
//
//   splitLayer   "Split into layers" on one image layer: Nano Banana 3 decomposes the image the layer shows (directly at Google,
//                GEMINI_API_KEY) into named layers cut to what they show (lib/tools/images-assets.js splitLayers). The files are
//                stored with the node (param `assets`), the new layers stand where the parts were, the old layer is hidden. Paid:
//                the call needs maxUsd at least the estimate (the approval of the person, as for a run), the account budget
//                applies (budget.begin in runSplitLayers) and the cost goes into the cost journal under the workflow.
//   textToLayers  Vision detects lettering, Nano Banana 3 removes it, and editable texts stand above the cleaned image;
//                approval covers both calls, each uses the account budget and the workflow cost journal.
//   naturalFinish  "Blend naturally": an "Edit image" node with Nano Banana 3 after the Composer (made once, then reused) with the
//                prompt that matches light, shadows and colour; nothing runs here, the answer names the node for a normal run.
//
// The service changes the graph only when asked (apply: true, the agent access); the editor applies the answer itself, so that
// the split is one step of its undo.

const fsp = require('fs/promises');
const path = require('path');

const gemini = require('../gemini-images');
const openrouter = require('../openrouter');
const composerText = require('../composer-text');
const { imageSizeOfFile } = require('../image-size');
const model = require('../../public/nodes/composer-model');
const assetsLib = require('./assets');
const nodeRegistry = require('./registry');
const workflowsStore = require('./workflows-store');

const COMPOSER = 'image.composer';
const SPLIT_COUNTS = Object.freeze(['auto', '3', '4', '5', '6']);
const SPLIT_SIZES = Object.freeze(['1K', '2K', '4K']);
const LANGUAGES = Object.freeze(['de', 'en', 'es']);
const MAX_PROMPT = 2000;
// The prompt of "Blend naturally" (the Composer result through Nano Banana 3, as in the compositor of Weavy)
const NATURAL_PROMPT = model.NATURAL_PROMPT;
const NATURAL_TITLE = model.NATURAL_TITLE;

function composerError(code, message, params) {
  const err = new Error(message);
  err.code = code;
  if (params) err.params = params;
  return err;
}

const isPlainObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

// What a split costs at Google (before the call): `layers` 'auto' or 3..6, size 1K / 2K / 4K
function splitEstimate({ layers = 'auto', resolution = '1K' } = {}) {
  return gemini.estimateUsd({ size: resolution, layers: layers === 'auto' ? true : Number(layers), references: 1 });
}

function cleanSplitOptions(raw = {}) {
  const layers = raw.layers === undefined || raw.layers === null || raw.layers === '' ? 'auto' : String(raw.layers);
  if (!SPLIT_COUNTS.includes(layers)) throw composerError('INVALID_REQUEST', 'layers must be auto, 3, 4, 5 or 6');
  const resolution = raw.resolution === undefined || raw.resolution === null || raw.resolution === '' ? '1K' : String(raw.resolution);
  if (!SPLIT_SIZES.includes(resolution)) throw composerError('INVALID_REQUEST', 'resolution must be 1K, 2K or 4K');
  if (raw.prompt !== undefined && raw.prompt !== null && typeof raw.prompt !== 'string') throw composerError('INVALID_REQUEST', 'prompt must be a text');
  const prompt = String(raw.prompt || '').trim().slice(0, MAX_PROMPT);
  const lang = LANGUAGES.includes(raw.lang) ? raw.lang : 'de';
  let maxUsd = null;
  if (raw.maxUsd !== undefined && raw.maxUsd !== null) {
    maxUsd = Number(raw.maxUsd);
    if (!Number.isFinite(maxUsd) || maxUsd < 0) throw composerError('INVALID_REQUEST', 'maxUsd must be a number of 0 or more');
  }
  return { layers, resolution, prompt, lang, maxUsd };
}

// The image values at the input "images" of a Composer node as a run gives them (the selected result of each connected node,
// lists flattened, in the order of the connections); where a node has not run, the file of an input node. Same order as
// composerSources of the editor (public/nodes/run.js), so `input` means the same image.
function composerInputImages(workflow, results, nodeId) {
  return composerInputs(workflow, results, nodeId, 'images', 'image').map((entry) => entry.value);
}

// Both Composers use connection order, with list items occupying consecutive input indices.
// Keep a placeholder for an unrun source so later inputs never shift into its place.
function composerInputs(workflow, results, nodeId, port, type) {
  const graph = workflow.graph;
  const out = [];
  for (const edge of graph.edges.filter((entry) => entry.to.node === nodeId && entry.to.port === port)) {
    const from = graph.nodes.find((node) => node.id === edge.from.node);
    const nodeResults = results?.nodes?.[edge.from.node];
    const selected = nodeResults?.selected;
    const entry = selected ? (nodeResults.history || []).find((item) => item.id === selected.entry) : null;
    let value = entry ? entry.variants?.[selected.variant || 0]?.[edge.from.port] : undefined;
    if (value === undefined && from) {
      if (from.type === `input.${type}` && isPlainObject(from.params?.asset)) value = { ...from.params.asset, type };
      else if (from.type === 'input.media_list' && Array.isArray(from.params?.assets)) value = { type: 'list', items: from.params.assets.filter((item) => item && item.type === type) };
      else if (from.type === 'input.text' && type === 'text') value = { type, value: from.params?.text || '' };
    }
    const items = value && value.type === 'list' && Array.isArray(value.items) ? value.items : [value];
    for (const item of items) {
      const ready = item && item.type === type && (type === 'text' ? typeof item.value === 'string' : typeof item.assetId === 'string');
      out.push({ value: ready ? item : null, label: item?.label || from?.title || from?.id || edge.from.node });
    }
  }
  return out;
}

// The file a layer shows: a stored file of the node (asset) or the image at its input. `assetId` (from the editor, which shows the
// same image) is taken only when it is a file of the workflow; the agent access resolves the input itself.
async function layerSource({ workflow, results, node, layer, assetId, assets = assetsLib }) {
  const sessionId = workflow.sessionId;
  if (layer.asset !== null && layer.asset !== undefined) {
    const stored = Array.isArray(node.params?.assets) ? node.params.assets[layer.asset] : null;
    const ref = assets.assetRefFromParam(stored, sessionId);
    if (!ref || ref.sessionId !== sessionId) throw composerError('COMPOSER_SOURCE_MISSING', `The stored file ${layer.asset + 1} of this layer is missing`);
    return assets.valueFromAsset(sessionId, ref.assetId);
  }
  if (typeof assetId === 'string' && assetId) {
    const value = await assets.valueFromAsset(sessionId, assetId).catch(() => null);
    if (!value || value.type !== 'image') throw composerError('COMPOSER_SOURCE_MISSING', 'The image of this layer is not a file of this workflow');
    return value;
  }
  const value = composerInputImages(workflow, results, node.id)[layer.input];
  if (!value) throw composerError('COMPOSER_SOURCE_MISSING', `Image ${layer.input + 1} at the input of the Composer has no file yet: run the node before it first`);
  if (value.sessionId !== sessionId) throw composerError('COMPOSER_SOURCE_MISSING', 'The image of this layer belongs to another workflow');
  return assets.valueFromAsset(sessionId, value.assetId);
}

// Width and height of the file as it is shown (a JPEG turned by its EXIF mark stands upright in the Composer), or null
async function shownSize(file) {
  const size = await imageSizeOfFile(file).catch(() => null);
  if (!size || !(size.width > 0) || !(size.height > 0)) return null;
  if (/\.jpe?g$/i.test(file)) {
    try {
      const { readExif } = require('../event-video/exif');
      const exif = await readExif(file);
      if ([5, 6, 7, 8].includes(exif?.orientation)) return { width: size.height, height: size.width };
    } catch (_) {
      /* upright as it is */
    }
  }
  return size;
}

function createComposerService({ store, registry = nodeRegistry.registry, engine = null, getConfig = () => ({}), imageTools = null, assets = assetsLib } = {}) {
  const tools = () => imageTools || require('../tools/images-assets');

  function composerNode(workflow, nodeId) {
    const node = workflow.graph.nodes.find((entry) => entry.id === nodeId);
    if (!node) throw composerError('NODE_NOT_FOUND', 'There is no node with this id');
    if (node.type !== COMPOSER) throw composerError('INVALID_REQUEST', 'This node is no Composer');
    return node;
  }

  function assertIdle(workflowId) {
    const active = engine && (engine.activeRun?.(workflowId) || engine.isBusy?.(workflowId));
    if (active) {
      const err = composerError('RUN_ACTIVE', 'A run is active for this workflow; wait for it or cancel it first');
      err.runId = active.runId || null;
      throw err;
    }
  }

  // The price and whether it can run now, without a paid call: { estimateUsd, available (true or the reason) }
  function splitInfo(options) {
    const clean = cleanSplitOptions(options);
    return { estimateUsd: splitEstimate(clean), available: gemini.hasKey() ? true : gemini.KEY_REQUIRED_MESSAGE, ...clean };
  }

  function textInfo(options = {}) {
    const { resolution } = cleanSplitOptions({ resolution: options.resolution });
    return {
      estimateUsd: model.round(composerText.TEXT_DETECT_ESTIMATE_USD + gemini.estimateUsd({ size: resolution, thinking: 'medium', references: 1 }), 6),
      available: gemini.hasKey() && openrouter.hasKey() ? true : 'Text extraction needs GEMINI_API_KEY and OPENROUTER_API_KEY in settings.',
      resolution
    };
  }

  async function textToLayers(viewer, workflowId, request = {}) {
    const options = cleanSplitOptions(request);
    const { workflow, results } = await store.getWorkflow(workflowId);
    const node = composerNode(workflow, request.nodeId);
    // a locked node or layer is refused before anything is paid (the save would refuse it after)
    workflowsStore.assertEditable(workflow, { viewer }, [node.id], { layerIds: [request.layerId] });
    const editDef = registry.get('image.edit');
    if (editDef && nodeRegistry.blockedFor(editDef, viewer)) {
      const err = composerError('FORBIDDEN_FOR_ROLE', 'Text extraction is not available for this account');
      err.feature = nodeRegistry.providerOf(editDef);
      throw err;
    }
    const info = textInfo(options);
    if (info.available !== true) throw composerError('COMPOSER_UNAVAILABLE', info.available);
    const composition = model.normalizeComposition(node.params?.layers);
    const layer = composition.layers.find((entry) => entry.id === request.layerId);
    if (!layer) throw composerError('COMPOSER_LAYER_NOT_FOUND', 'There is no layer with this id in the Composer');
    if (layer.type !== 'image') throw composerError('INVALID_REQUEST', 'Only an image layer can become editable text');
    const stored = Array.isArray(node.params?.assets) ? node.params.assets : [];
    if (stored.length >= model.LIMITS.assets) throw composerError('INVALID_REQUEST', `The Composer holds at most ${model.LIMITS.assets} stored files`);
    if (composition.layers.length + 2 > model.LIMITS.layers) throw composerError('INVALID_REQUEST', 'The Composer has no room for a cleaned image and text');
    const estimateUsd = info.estimateUsd;
    const approve = (required) => {
      if (options.maxUsd === null || options.maxUsd + 1e-9 < required) {
        throw composerError('COMPOSER_NEEDS_APPROVAL', `Text extraction costs about ${required.toFixed(2)} USD: give maxUsd of at least that amount once the person agrees`, { estimateUsd: required });
      }
    };
    approve(estimateUsd);
    if (request.apply) assertIdle(workflow.id);
    const source = await layerSource({ workflow, results, node, layer, assetId: request.assetId, assets });
    const file = assets.assetFilePath(source);
    const buffer = await fsp.readFile(file).catch(() => {
      throw composerError('COMPOSER_SOURCE_MISSING', 'The file of this layer is not on disk (archived?)');
    });
    const imageSize = await shownSize(file);
    const canvas = model.canvasSize(node.params || {});
    const visible = model.visibleImageRect(layer, canvas, imageSize);
    const config = getConfig() || {};
    const toolCtx = { nodeView: true, sessionId: workflow.sessionId, config: { ...config, imageModel: gemini.NB3_MODEL },
      user: viewer?.email || 'lokal', viewer, emit: () => {}, imageEstimateUsd: estimateUsd };
    const ext = path.extname(file).toLowerCase();
    const mime = ({ '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif', '.heic': 'image/heic', '.heif': 'image/heif' })[ext] || 'image/png';
    // Approve the whole operation before detection; recheck the remaining edit after the actual detection cost is known.
    approve(estimateUsd);
    const detection = await composerText.detectTexts({ dataUrl: `data:${mime};base64,${buffer.toString('base64')}`, imageSize, ctx: toolCtx });
    const found = detection.texts.filter((text) => {
      const box = text.box;
      return box.x >= visible.x - 1e-6 && box.y >= visible.y - 1e-6 &&
        box.x + box.w <= visible.x + visible.w + 1e-6 && box.y + box.h <= visible.y + visible.h + 1e-6;
    });
    if (!found.length) throw composerError('COMPOSER_NO_TEXT', 'No readable text was found in the visible image');
    if (composition.layers.length + 1 + found.length > model.LIMITS.layers) throw composerError('INVALID_REQUEST', 'The detected texts exceed the Composer layer limit');
    const fonts = [];
    for (const edge of workflow.graph.edges.filter((entry) => entry.to.node === node.id && entry.to.port === 'brand')) {
      const from = results?.nodes?.[edge.from.node];
      const selected = from?.selected;
      const entry = selected ? (from.history || []).find((item) => item.id === selected.entry) : null;
      const value = entry?.variants?.[selected.variant || 0]?.[edge.from.port];
      fonts.push(...model.brandFonts(model.parseProfile(value?.type === 'text' ? value.value : value)));
    }
    const texts = found.map((text) => {
      const font = composerText.pickFont({ guess: text.font_guess, style: text.style, weight: text.weight, lineFraction: text.line_height }, fonts);
      return { text: text.text, rect: text.box, color: text.color, lineFraction: text.line_height,
        align: text.align, weight: font.weight, uppercase: text.uppercase, font: font.family };
    });
    approve(model.round(detection.costUsd + gemini.estimateUsd({ size: options.resolution, thinking: 'medium', references: 1 }), 6));
    if (request.apply) assertIdle(workflow.id);
    const outcome = await tools().runRemoveText(toolCtx, { reference_asset_ids: [source.assetId], image_size: options.resolution, ...(source.alpha ? { background: 'transparent' } : {}) });
    const value = await assets.valueFromAsset(workflow.sessionId, outcome.asset.id);
    const cleaned = { sessionId: value.sessionId, assetId: value.assetId, file: value.file, url: value.url, type: 'image', ...(value.alpha ? { alpha: true } : {}) };
    const cleanLayer = model.cleanedImageLayer(layer, composition.layers, stored.length, layer.name);
    const fresh = model.textIntoLayers(layer, canvas, imageSize, texts, [...composition.layers, cleanLayer]);
    const params = { layers: { layers: model.replaceWithText(composition.layers, layer.id, cleanLayer, fresh) }, assets: [...stored, cleaned] };
    const answer = { nodeId: node.id, layerId: layer.id, params, newAssets: [cleaned], cleaned: { asset: 0 }, texts,
      imageSize, added: [cleanLayer.id, ...fresh.map((entry) => entry.id)], costUsd: model.round(detection.costUsd + outcome.cost, 6), estimateUsd };
    if (!request.apply) return answer;
    const latest = await store.readWorkflow(workflow.id);
    const graph = { ...latest.graph, nodes: latest.graph.nodes.map((entry) => entry.id === node.id ? { ...entry, params: { ...entry.params, ...params } } : entry) };
    const saved = await store.saveGraph(workflow.id, { baseRev: latest.rev, graph, user: viewer?.email || 'lokal', actor: { viewer }, assertWritable: () => assertIdle(workflow.id) });
    return { ...answer, rev: saved.rev };
  }

  // Splits one image layer. request: { nodeId, layerId, assetId?, layers, resolution, prompt, lang, maxUsd, apply }.
  // Returns { nodeId, layerId, params: { layers, assets } (the node after the split), newAssets, parts, imageSize, added: [ids], names,
  // costUsd, estimateUsd, rev? (apply) }.
  async function splitLayer(viewer, workflowId, request = {}) {
    const options = cleanSplitOptions(request);
    const { workflow, results } = await store.getWorkflow(workflowId);
    const node = composerNode(workflow, request.nodeId);
    // a locked node or layer is refused before anything is paid (the save would refuse it after)
    workflowsStore.assertEditable(workflow, { viewer }, [node.id], { layerIds: [request.layerId] });
    const layersDef = registry.get('image.layers');
    if (layersDef && nodeRegistry.blockedFor(layersDef, viewer)) {
      const err = composerError('FORBIDDEN_FOR_ROLE', 'Splitting into layers is not available for this account');
      err.feature = nodeRegistry.providerOf(layersDef);
      throw err;
    }
    if (!gemini.hasKey()) throw composerError('COMPOSER_UNAVAILABLE', gemini.KEY_REQUIRED_MESSAGE);
    const composition = model.normalizeComposition(node.params?.layers);
    const layer = composition.layers.find((entry) => entry.id === request.layerId);
    if (!layer) throw composerError('COMPOSER_LAYER_NOT_FOUND', 'There is no layer with this id in the Composer');
    if (layer.type !== 'image') throw composerError('INVALID_REQUEST', 'Only an image layer can be split into layers');
    const stored = Array.isArray(node.params?.assets) ? node.params.assets : [];
    if (stored.length >= model.LIMITS.assets) throw composerError('INVALID_REQUEST', `The Composer holds at most ${model.LIMITS.assets} stored files`);
    const estimateUsd = splitEstimate(options);
    if (options.maxUsd === null || options.maxUsd + 1e-9 < estimateUsd) {
      throw composerError('COMPOSER_NEEDS_APPROVAL', `Splitting costs about ${estimateUsd.toFixed(2)} USD: give maxUsd of at least that amount once the person agrees`, { estimateUsd });
    }
    if (request.apply) assertIdle(workflow.id);

    const source = await layerSource({ workflow, results, node, layer, assetId: request.assetId, assets });
    const file = assets.assetFilePath(source);
    await fsp.access(file).catch(() => {
      throw composerError('COMPOSER_SOURCE_MISSING', 'The file of this layer is not on disk (archived?)');
    });
    const imageSize = await shownSize(file);
    const canvas = model.canvasSize(node.params || {});
    const visible = imageSize ? model.visibleImageRect(layer, canvas, imageSize) : { x: 0, y: 0, w: 1, h: 1 };
    const clip = visible.x > 0.0005 || visible.y > 0.0005 || visible.w < 0.999 || visible.h < 0.999 ? visible : null;

    const config = getConfig() || {};
    const toolCtx = {
      nodeView: true,
      sessionId: workflow.sessionId,
      config: { ...config, imageModel: gemini.NB3_MODEL },
      user: viewer?.email || 'lokal',
      viewer,
      emit: () => {},
      imageEstimateUsd: estimateUsd
    };
    const outcome = await tools().runSplitLayers(toolCtx, {
      reference_asset_ids: [source.assetId],
      layers: options.layers === 'auto' ? true : Number(options.layers),
      image_size: options.resolution,
      prompt: options.prompt,
      layer_names: options.lang,
      clip
    });

    const added = [];
    const parts = [];
    for (const part of outcome.layers) {
      if (stored.length + added.length >= model.LIMITS.assets) break;
      const value = await assets.valueFromAsset(workflow.sessionId, part.asset.id);
      added.push({ sessionId: value.sessionId, assetId: value.assetId, file: value.file, url: value.url, type: 'image', ...(value.alpha ? { alpha: true } : {}) });
      parts.push({ asset: stored.length + added.length - 1, name: part.name || '', rect: { x: part.box.x / 100, y: part.box.y / 100, w: part.box.w / 100, h: part.box.h / 100 } });
    }
    const fresh = model.splitIntoLayers(layer, canvas, imageSize || { width: 0, height: 0 }, parts, composition.layers);
    const nextLayers = model.replaceWithSplit(composition.layers, layer.id, fresh);
    const params = { layers: { layers: nextLayers }, assets: [...stored, ...added] };
    // parts: asset = number in newAssets, so the editor can put them on its own current stack (one step of its undo)
    const answer = {
      nodeId: node.id,
      layerId: layer.id,
      params,
      newAssets: added,
      parts: parts.map((part) => ({ ...part, asset: part.asset - stored.length })),
      imageSize: imageSize || null,
      added: fresh.map((entry) => entry.id),
      names: fresh.map((entry) => entry.name),
      costUsd: outcome.cost,
      estimateUsd,
      composites: outcome.composites || 0
    };
    if (!request.apply) return answer;
    // The agent access writes the graph here (the editor of the app applies the answer itself, as one step of its undo)
    const latest = await store.readWorkflow(workflow.id);
    const graph = {
      ...latest.graph,
      nodes: latest.graph.nodes.map((entry) => (entry.id === node.id ? { ...entry, params: { ...entry.params, ...params } } : entry))
    };
    const saved = await store.saveGraph(workflow.id, { baseRev: latest.rev, graph, user: viewer?.email || 'lokal', actor: { viewer }, assertWritable: () => assertIdle(workflow.id) });
    return { ...answer, rev: saved.rev };
  }

  // "Blend naturally": the Edit image node after the Composer that matches light and colour (Nano Banana 3). Made once; a later
  // call finds it again (an image.edit fed by this Composer whose prompt starts like ours). Returns { editNodeId, created, graph? }.
  function naturalFinishPlan(workflow, nodeId, { lang = 'de', resolution = '1K' } = {}) {
    const node = composerNode(workflow, nodeId);
    const graph = workflow.graph;
    const found = graph.edges
      .filter((edge) => edge.from.node === node.id && edge.from.port === 'image' && edge.to.port === 'images')
      .map((edge) => graph.nodes.find((entry) => entry.id === edge.to.node))
      .find((entry) => entry && entry.type === 'image.edit' && model.isNaturalFinishPrompt(entry.params?.prompt));
    if (found) return { editNodeId: found.id, created: false, graph };
    const used = new Set(graph.nodes.map((entry) => entry.id));
    let id = 'blend';
    for (let number = 2; used.has(id); number += 1) id = `blend${number}`;
    const usedEdges = new Set(graph.edges.map((edge) => edge.id));
    let edgeId = `e-${id}`;
    for (let number = 2; usedEdges.has(edgeId); number += 1) edgeId = `e-${id}-${number}`;
    const def = registry.get('image.edit');
    const params = { ...(def ? nodeRegistry.normalizeParams(def, {}) : {}), model: gemini.NB3_MODEL, prompt: NATURAL_PROMPT };
    if (def && def.params.some((param) => param.id === 'resolution')) params.resolution = resolution;
    const x = Number.isFinite(node.x) ? node.x + 380 : 0;
    const y = Number.isFinite(node.y) ? node.y : 0;
    const editNode = { id, type: 'image.edit', typeVersion: def?.version || 1, x, y, title: NATURAL_TITLE[lang] || NATURAL_TITLE.de, params };
    return {
      editNodeId: id,
      created: true,
      graph: { ...graph, nodes: [...graph.nodes, editNode], edges: [...graph.edges, { id: edgeId, from: { node: node.id, port: 'image' }, to: { node: id, port: 'images' } }] }
    };
  }

  async function naturalFinish(viewer, workflowId, { nodeId, lang, resolution } = {}) {
    const workflow = await store.readWorkflow(workflowId);
    const plan = naturalFinishPlan(workflow, nodeId, { lang, resolution });
    let rev = workflow.rev;
    if (plan.created) {
      assertIdle(workflow.id);
      const saved = await store.saveGraph(workflow.id, { baseRev: workflow.rev, graph: plan.graph, user: viewer?.email || 'lokal', actor: { viewer }, assertWritable: () => assertIdle(workflow.id) });
      rev = saved.rev;
    }
    return { editNodeId: plan.editNodeId, created: plan.created, rev, runRequest: { mode: 'node', nodeIds: [plan.editNodeId] } };
  }

  return { splitInfo, splitLayer, textInfo, textToLayers, naturalFinishPlan, naturalFinish, composerInputImages };
}

module.exports = { createComposerService, composerInputImages, composerInputs, splitEstimate, cleanSplitOptions, NATURAL_PROMPT, NATURAL_TITLE, SPLIT_COUNTS, SPLIT_SIZES };
