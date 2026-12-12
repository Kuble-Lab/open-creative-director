'use strict';

// The Composer through agent access (MCP) and the node assistant: what a person does in the Composer editor of the app
// (public/nodes/composer-ui.js), with the same rules. Layers are settings of the node; changing them goes through the run
// service's editWorkflow (revision, active run, writable workflow), as edit_workflow does. "Split into layers" and "Blend
// naturally" use lib/nodes/composer-service.js, the service behind the app routes.
//
//   read   get_composer
//   start  edit_composer  split_composer_layer  composer_natural_finish
//
// Drawing the Composer (the PNG) is a normal, free run of the node: run_workflow with mode node.

const { ToolError, defineTool } = require('./tools');
const { linkUrl } = require('./links');
const nodeLocks = require('../nodes/node-locks');
const model = require('../../public/nodes/composer-model');

const schemaId = { type: 'string', minLength: 1, maxLength: 64, pattern: '^[A-Za-z0-9_-]+$' };
const workflowUrl = (context, id) => linkUrl(context.publicBase, `/#w=${encodeURIComponent(id)}`);
const CANVAS_KEYS = Object.freeze(['format', 'short_edge', 'width', 'height', 'transparent', 'background']);
const LAYER_OPS = Object.freeze(['add_layer', 'update_layer', 'remove_layer', 'move_layer', 'set_canvas']);
const RUN_NEXT = 'Nothing has run yet. Call estimate_run with run_request, ask the person before paid work, then run_workflow with the same arguments and max_usd.';

const ERRORS = {
  COMPOSER_LAYER_NOT_FOUND: 'There is no layer with this id in the Composer. Read get_composer and use a layer id from it.',
  COMPOSER_SOURCE_MISSING: 'The image of this layer is not there yet: run the node that makes it first (or connect an image).',
  COMPOSER_UNAVAILABLE: 'Composer image actions need GEMINI_API_KEY; text extraction also needs OPENROUTER_API_KEY on the server.',
  COMPOSER_NO_TEXT: 'No readable text was found in the visible image. Detection was charged; no image edit was requested.',
  GEMINI_IMAGE_BLOCKED: 'Google refused the image (safety filter). Nothing was charged for a missing result.',
  NODE_NOT_FOUND: 'There is no node with this id. Read get_workflow include_graph.',
  RUN_ACTIVE: 'A run is active for this workflow. Wait until it has finished (get_run), then try again.',
  REV_CONFLICT: 'The workflow was changed at the same time. Read get_composer again and repeat the call with its rev.',
  LOGIN_UNCONFIRMED: 'The login of this person is not confirmed; the workflow cannot be changed.'
};

function composerToolError(err) {
  if (err instanceof ToolError) return err;
  if (err && err.code === 'COMPOSER_NEEDS_APPROVAL') {
    const estimate = err.params && Number.isFinite(err.params.estimateUsd) ? err.params.estimateUsd : null;
    return new ToolError(`COMPOSER_NEEDS_APPROVAL: max_usd is below the estimate${estimate !== null ? ` of ${estimate} USD` : ''}. Ask the person, then call again with max_usd at least the estimate.`);
  }
  if (err && err.code === 'NODE_LOCKED') return new ToolError(`NODE_LOCKED: ${err.message} ${nodeLocks.AGENT_HINT}`);
  const text = err && ERRORS[err.code];
  if (text) return new ToolError(`${err.code}: ${text}`);
  if (err && ['INVALID_REQUEST', 'INVALID_EDIT', 'INVALID_ID'].includes(err.code)) return new ToolError(`${err.code}: ${err.message}`);
  if (err && typeof err.code === 'string' && err.code.startsWith('GEMINI_IMAGE')) return new ToolError(`${err.code}: ${err.message}`);
  return err;
}

const pick = (source, keys) => Object.fromEntries(keys.filter((key) => source[key] !== undefined).map((key) => [key, source[key]]));

// The layer as the agent format describes it (AGENT_FORMAT of the model), with its id
function layerOut(layer) {
  const out = { ...layer };
  if (out.type !== 'image') {
    delete out.input;
    delete out.asset;
  }
  return out;
}

function canvasOut(params) {
  const size = model.canvasSize(params || {});
  return { ...pick(params || {}, CANVAS_KEYS), width_px: size.width, height_px: size.height };
}

// Applies the operations of edit_composer to the layers and canvas params of one node. Returns { layers, canvas, changed, added }.
function applyComposerOps(params, operations) {
  return applyLayerOps(params, operations);
}

// Shared layer editing for both Composers. The supplied model owns every layer field;
// time-specific operations and stage checks remain with the Video Composer tools.
function applyLayerOps(params, operations, {
  model: layerModel = model, stageKeys = CANVAS_KEYS, stageOp = 'set_canvas',
  extraOps = {}, validateLayer = () => {}, validateLayers = () => {},
  layerError = 'COMPOSER_LAYER_NOT_FOUND', readTool = 'get_composer'
} = {}) {
  if (!Array.isArray(operations) || !operations.length) throw new ToolError('"operations" must be a list with at least one operation');
  let layers = layerModel.normalizeComposition(params.layers).layers;
  const canvas = {};
  const added = [];
  const allowedOps = [...LAYER_OPS.filter((op) => op !== 'set_canvas'), stageOp, ...Object.keys(extraOps)];
  const find = (id, index) => {
    const at = layers.findIndex((layer) => layer.id === id);
    if (at < 0) throw new ToolError(`${layerError} (operation ${index + 1}): There is no layer with this id. Read ${readTool} and use a layer id from it.`);
    return at;
  };
  operations.forEach((op, index) => {
    if (!op || typeof op !== 'object' || !allowedOps.includes(op.op)) throw new ToolError(`Operation ${index + 1}: op must be one of ${allowedOps.join(', ')}`);
    if (op.op === 'add_layer') {
      const spec = op.layer && typeof op.layer === 'object' && !Array.isArray(op.layer) ? op.layer : null;
      if (!spec || !layerModel.TYPES.includes(spec.type)) throw new ToolError(`Operation ${index + 1}: layer.type must be one of ${layerModel.TYPES.join(', ')}`);
      if (layers.length >= layerModel.LIMITS.layers) throw new ToolError(`Operation ${index + 1}: a Composer holds at most ${layerModel.LIMITS.layers} layers`);
      const { id: _ignored, ...rest } = spec;
      validateLayer(rest);
      const layer = layerModel.newLayer(spec.type, layers, rest);
      const position = op.position === undefined ? 'top' : op.position;
      if (position === 'top') layers = [...layers, layer];
      else if (position === 'bottom') layers = [layer, ...layers];
      else if (Number.isInteger(position) && position >= 0) layers = [...layers.slice(0, position), layer, ...layers.slice(position)];
      else throw new ToolError(`Operation ${index + 1}: position must be top, bottom or a 0-based index`);
      added.push(layer.id);
    } else if (op.op === 'update_layer') {
      const at = find(op.layer_id, index);
      const set = op.set && typeof op.set === 'object' && !Array.isArray(op.set) ? op.set : null;
      if (!set) throw new ToolError(`Operation ${index + 1}: "set" must be an object with the fields to change`);
      const { id: _id, type: _type, ...rest } = set;
      validateLayer({ ...layers[at], ...rest });
      layers = layers.map((layer, position) => (position === at ? layerModel.normalizeLayer({ ...layer, ...rest, id: layer.id, type: layer.type }) : layer));
    } else if (op.op === 'remove_layer') {
      const at = find(op.layer_id, index);
      layers = layers.filter((_layer, position) => position !== at);
    } else if (op.op === 'move_layer') {
      const at = find(op.layer_id, index);
      const layer = layers[at];
      const rest = layers.filter((_entry, position) => position !== at);
      let target;
      if (op.to === 'top') target = rest.length;
      else if (op.to === 'bottom') target = 0;
      else if (op.to === 'up') target = Math.min(rest.length, at + 1);
      else if (op.to === 'down') target = Math.max(0, at - 1);
      else if (Number.isInteger(op.to) && op.to >= 0) target = Math.min(rest.length, op.to);
      else throw new ToolError(`Operation ${index + 1}: "to" must be top, bottom, up, down or a 0-based index (0 = bottom)`);
      layers = [...rest.slice(0, target), layer, ...rest.slice(target)];
    } else if (op.op === stageOp) {
      for (const key of stageKeys) if (op[key] !== undefined) canvas[key] = op[key];
      if (!Object.keys(canvas).length) throw new ToolError(`Operation ${index + 1}: ${stageOp} needs at least one of ${stageKeys.join(', ')}`);
    } else {
      const at = find(op.layer_id, index);
      layers = layers.map((layer, position) => position === at ? extraOps[op.op](layer, op, index) : layer);
    }
    validateLayers(layers);
  });
  return { layers: layerModel.normalizeComposition({ layers }).layers, canvas, added };
}

function createComposerTools({ service, fileLinks = null } = {}) {
  // A download link (24 hours) for a file the Composer stores itself, e.g. a layer made by split_composer_layer.
  function storedLink(entry, context) {
    if (!entry || typeof entry.sessionId !== 'string' || typeof entry.file !== 'string') return { available: false };
    if (!fileLinks || context.app === true) return {};
    try {
      const signed = fileLinks.sign({ sessionId: entry.sessionId, file: entry.file });
      return { url: linkUrl(context.publicBase, `/mcp/files/${signed.token}`), expires_at: signed.expiresAt };
    } catch (_) {
      return { available: false };
    }
  }
  const svc = typeof service === 'function' ? service : () => service;
  const guarded = (handler) => async (args, context) => {
    try {
      return await handler(args, context);
    } catch (err) {
      throw composerToolError(err);
    }
  };

  const getComposer = defineTool({
    name: 'get_composer',
    title: 'Read a Composer',
    description:
      'Shows a Composer node as the editor of the app does: the stage (format, size in pixels, background), every layer bottom first with its id and fields ' +
      '(the layer format is in list_node_types for image.composer and in get_guide composer), the connected input images (with whether each has a file yet), ' +
      'the connected texts and how many files the node keeps itself (from split_composer_layer). Read it before edit_composer or split_composer_layer.',
    inputSchema: {
      type: 'object',
      properties: { workflow_id: schemaId, node_id: schemaId },
      required: ['workflow_id', 'node_id'],
      additionalProperties: false
    },
    right: 'read',
    annotations: { readOnlyHint: true },
    handler: guarded(async (args, context) => {
      const view = await svc().composerView(context.viewer, args.workflow_id, args.node_id);
      const params = view.node.params || {};
      const layers = model.normalizeComposition(params.layers).layers;
      const stored = Array.isArray(params.assets) ? params.assets : [];
      return {
        workflow_id: view.workflowId,
        url: workflowUrl(context, view.workflowId),
        rev: view.rev,
        node_id: view.node.id,
        title: view.node.title || null,
        canvas: canvasOut(params),
        layers: layers.map(layerOut),
        input_images: view.images.map((image, index) => ({ input: index, ready: Boolean(image), ...(image && image.label ? { label: image.label } : {}) })),
        input_texts: view.texts.length,
        stored_files: stored.length,
        stored: stored.map((entry, index) => ({ asset: index, ...storedLink(entry, context) })),
        next: 'Change layers with edit_composer; split an image layer with split_composer_layer; draw the PNG with run_workflow (mode node, node_ids [this node]; free).'
      };
    })
  });

  const editComposer = defineTool({
    name: 'edit_composer',
    title: 'Change the layers of a Composer',
    description:
      'Changes a Composer as the editor does, in one step (one revision): add_layer {layer, position: top|bottom|index}, update_layer {layer_id, set: {fields}}, ' +
      'remove_layer {layer_id}, move_layer {layer_id, to: top|bottom|up|down|index (0 = bottom)} and set_canvas {format, short_edge, width, height, transparent, background}. ' +
      'Positions and sizes are percent of the stage (x, y top left, w, h), rotation in degrees, opacity 0..1; hidden: true hides a layer, locked: true locks it. ' +
      'An image layer shows input (0-based at the input images) or asset (0-based in the files the node keeps). A text layer has text, font, weight, size (percent of the stage width), color and more. ' +
      'Nothing runs and nothing is charged. Pass rev from get_composer to be sure nobody changed the workflow meanwhile.',
    inputSchema: {
      type: 'object',
      properties: {
        workflow_id: schemaId,
        node_id: schemaId,
        rev: { type: 'integer', minimum: 0 },
        operations: { type: 'array', minItems: 1, maxItems: 60, items: { type: 'object', properties: { op: { type: 'string', enum: LAYER_OPS.slice() } }, required: ['op'] } }
      },
      required: ['workflow_id', 'node_id', 'operations'],
      additionalProperties: false
    },
    right: 'start',
    annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: false },
    handler: guarded(async (args, context) => {
      const view = await svc().composerView(context.viewer, args.workflow_id, args.node_id);
      if (args.rev !== undefined && args.rev !== view.rev) throw new ToolError(`REV_CONFLICT: ${ERRORS.REV_CONFLICT}`);
      const next = applyComposerOps(view.node.params || {}, args.operations);
      const result = await svc().editWorkflow(context.viewer, view.workflowId, {
        rev: view.rev,
        operations: [{ op: 'set_params', node: view.node.id, params: { layers: { layers: next.layers }, ...next.canvas } }],
        agent: context.app !== true
      });
      return {
        workflow_id: result.workflowId,
        url: workflowUrl(context, result.workflowId),
        rev: result.rev,
        node_id: view.node.id,
        ...(next.added.length ? { added_layers: next.added } : {}),
        layers: next.layers.map((layer) => ({ id: layer.id, type: layer.type, name: model.layerSummary(layer) || null, hidden: layer.hidden })),
        ...(result.notes && result.notes.length ? { notes: result.notes } : {}),
        next: 'Draw it with run_workflow (mode node, node_ids [this node]; free) and look at get_workflow_results.'
      };
    })
  });

  const splitLayer = defineTool({
    name: 'split_composer_layer',
    title: 'Split a Composer image layer into layers',
    description:
      'Does what "Split into layers" in the Composer editor does: Nano Banana 3 (at Google) separates the image of one image layer into 3 to 6 layers with transparency, ' +
      'named in the language given by lang and cut to what they show. The new layers replace the image layer at the same place, the old layer stays hidden, and the files are kept by the node. ' +
      'Paid: without max_usd the call only returns the estimate (free). Ask the person, then call again with max_usd at least the estimate; the account budget applies and the cost goes into get_workflow_costs.',
    inputSchema: {
      type: 'object',
      properties: {
        workflow_id: schemaId,
        node_id: schemaId,
        layer_id: { type: 'string', minLength: 1, maxLength: 32 },
        layers: { type: 'string', enum: ['auto', '3', '4', '5', '6'] },
        resolution: { type: 'string', enum: ['1K', '2K', '4K'] },
        prompt: { type: 'string', maxLength: 2000, description: 'Optional hint, e.g. "person, product and background apart" or "text as its own layer".' },
        lang: { type: 'string', enum: ['de', 'en', 'es'] },
        rev: { type: 'integer', minimum: 0 },
        max_usd: { type: 'number', minimum: 0 }
      },
      required: ['workflow_id', 'node_id', 'layer_id'],
      additionalProperties: false
    },
    right: 'start',
    annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: true },
    handler: guarded(async (args, context) => {
      const options = { layers: args.layers, resolution: args.resolution };
      if (args.max_usd === undefined) {
        const view = await svc().composerView(context.viewer, args.workflow_id, args.node_id);
        const layer = model.normalizeComposition(view.node.params?.layers).layers.find((entry) => entry.id === args.layer_id);
        if (!layer) throw new ToolError(`COMPOSER_LAYER_NOT_FOUND: ${ERRORS.COMPOSER_LAYER_NOT_FOUND}`);
        if (layer.type !== 'image') throw new ToolError('INVALID_REQUEST: only an image layer can be split into layers');
        const info = svc().composerSplitInfo(options);
        return {
          workflow_id: view.workflowId,
          url: workflowUrl(context, view.workflowId),
          estimate_usd: info.estimateUsd,
          available: info.available === true,
          ...(info.available !== true ? { reason: String(info.available) } : {}),
          layers: info.layers,
          resolution: info.resolution,
          next: 'Nothing was charged. Ask the person, then call again with max_usd at least estimate_usd.'
        };
      }
      const answer = await svc().composerSplit(context.viewer, args.workflow_id, {
        nodeId: args.node_id,
        layerId: args.layer_id,
        ...options,
        prompt: args.prompt,
        lang: args.lang,
        maxUsd: args.max_usd,
        ...(args.rev !== undefined ? { rev: args.rev } : {})
      });
      const layers = model.normalizeComposition(answer.params.layers).layers;
      return {
        workflow_id: answer.workflowId,
        url: workflowUrl(context, answer.workflowId),
        ...(Number.isSafeInteger(answer.rev) ? { rev: answer.rev } : {}),
        node_id: answer.nodeId,
        replaced_layer: answer.layerId,
        added_layers: answer.added.map((id) => {
          const layer = layers.find((entry) => entry.id === id);
          return { id, name: layer ? layer.name : null, x: layer?.x, y: layer?.y, w: layer?.w, h: layer?.h };
        }),
        cost_usd: answer.costUsd,
        estimate_usd: answer.estimateUsd,
        next: 'The old layer is hidden. Move or change the new layers with edit_composer, then draw with run_workflow (mode node; free).'
      };
    })
  });

  const textToLayers = defineTool({
    name: 'composer_text_to_layers',
    title: 'Make image text editable in a Composer',
    description:
      'Detects readable text in a Composer image layer, removes the lettering with Nano Banana 3 at Google and places editable text layers above the cleaned image. ' +
      'Uses connected brand fonts where possible and preserves the placement; the original image stays hidden. ' +
      'Paid: without max_usd returns only a free estimate. The paid call can take minutes; if it times out, it may still have finished and been charged, so read get_composer before calling again. Ask the person, then call again with max_usd at least the estimate. ' +
      'Detection is charged even when no text is found; in that case no image edit runs. Account budget and cost journal apply.',
    inputSchema: {
      type: 'object',
      properties: {
        workflow_id: schemaId,
        node_id: schemaId,
        layer_id: { type: 'string', minLength: 1, maxLength: 32 },
        resolution: { type: 'string', enum: ['1K', '2K', '4K'] },
        lang: { type: 'string', enum: ['de', 'en', 'es'] },
        rev: { type: 'integer', minimum: 0 },
        max_usd: { type: 'number', minimum: 0 }
      },
      required: ['workflow_id', 'node_id', 'layer_id'],
      additionalProperties: false
    },
    right: 'start',
    annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: true },
    handler: guarded(async (args, context) => {
      const options = { resolution: args.resolution };
      if (args.max_usd === undefined) {
        const view = await svc().composerView(context.viewer, args.workflow_id, args.node_id);
        const layer = model.normalizeComposition(view.node.params?.layers).layers.find((entry) => entry.id === args.layer_id);
        if (!layer) throw new ToolError(`COMPOSER_LAYER_NOT_FOUND: ${ERRORS.COMPOSER_LAYER_NOT_FOUND}`);
        if (layer.type !== 'image') throw new ToolError('INVALID_REQUEST: only an image layer can become editable text');
        const info = svc().composerTextInfo(options);
        return {
          workflow_id: view.workflowId,
          url: workflowUrl(context, view.workflowId),
          estimate_usd: info.estimateUsd,
          available: info.available === true,
          ...(info.available !== true ? { reason: String(info.available) } : {}),
          resolution: info.resolution,
          next: 'Nothing was charged. Ask the person, then call again with max_usd at least estimate_usd.'
        };
      }
      const answer = await svc().composerText(context.viewer, args.workflow_id, {
        nodeId: args.node_id,
        layerId: args.layer_id,
        ...options,
        lang: args.lang,
        maxUsd: args.max_usd,
        ...(args.rev !== undefined ? { rev: args.rev } : {})
      });
      const layers = model.normalizeComposition(answer.params.layers).layers;
      return {
        workflow_id: answer.workflowId,
        url: workflowUrl(context, answer.workflowId),
        ...(Number.isSafeInteger(answer.rev) ? { rev: answer.rev } : {}),
        node_id: answer.nodeId,
        replaced_layer: answer.layerId,
        added_layers: answer.added.map((id) => {
          const layer = layers.find((entry) => entry.id === id);
          return { id, name: layer ? layer.name : null, x: layer?.x, y: layer?.y, w: layer?.w, h: layer?.h };
        }),
        cost_usd: answer.costUsd,
        estimate_usd: answer.estimateUsd,
        next: 'The old layer is hidden. Move or change the new layers with edit_composer, then draw with run_workflow (mode node; free).'
      };
    })
  });

  const naturalFinish = defineTool({
    name: 'composer_natural_finish',
    title: 'Blend a Composer result naturally',
    description:
      'Does what "Blend naturally" in the Composer editor does: puts an "Edit image" node with Nano Banana 3 and a prompt for a seamless, natural look (light, shadows, colours, edges) after the Composer, ' +
      'or reuses the one that is there. Nothing runs: run_request names that node (and the Composer before it is drawn as needed). The app shows its result with a before/after slider; ' +
      'get_workflow_results gives both images. Refused while a run is active.',
    inputSchema: {
      type: 'object',
      properties: {
        workflow_id: schemaId,
        node_id: schemaId,
        lang: { type: 'string', enum: ['de', 'en', 'es'], description: 'Language of the title of a new node.' },
        resolution: { type: 'string', enum: ['1K', '2K', '4K'] }
      },
      required: ['workflow_id', 'node_id'],
      additionalProperties: false
    },
    right: 'start',
    annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false },
    handler: guarded(async (args, context) => {
      const answer = await svc().composerNaturalFinish(context.viewer, args.workflow_id, { nodeId: args.node_id, lang: args.lang, resolution: args.resolution });
      return {
        workflow_id: answer.workflowId,
        url: workflowUrl(context, answer.workflowId),
        ...(Number.isSafeInteger(answer.rev) ? { rev: answer.rev } : {}),
        edit_node_id: answer.editNodeId,
        created: answer.created,
        run_request: { mode: 'node', node_ids: [answer.editNodeId] },
        next: RUN_NEXT
      };
    })
  });

  return [getComposer, editComposer, splitLayer, textToLayers, naturalFinish];
}

module.exports = { createComposerTools, applyComposerOps, applyLayerOps, composerToolError, schemaId, workflowUrl, pick };
