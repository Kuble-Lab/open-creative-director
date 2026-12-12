'use strict';

// Agent access to the Video Composer. The shared layer editor owns stacking operations;
// the time model owns normalization. Saving once through editWorkflow keeps revisions,
// active runs, workflow access and node/layer locks identical to the app.
const { ToolError, defineTool } = require('./tools');
const { applyLayerOps, composerToolError, schemaId, workflowUrl, pick } = require('./composer-tools');
const model = require('../../public/nodes/video-composer-model');

const STAGE_KEYS = Object.freeze(['format', 'duration', 'background', 'quality']);
const OPS = Object.freeze(['add_layer', 'update_layer', 'remove_layer', 'move_layer', 'set_stage', 'retime_layer']);
const NEXT = 'Render the film with run_workflow (mode node, node_ids [this node], max_usd 0), then read get_workflow_results. Local processing has no provider costs; a configured render node is required.';

function invalid(message) { throw new ToolError(`INVALID_REQUEST: ${message}`); }

// Reject out-of-range times before the forgiving model clamps them; it still owns
// rounding, animation fields and all present and future layer-specific fields.
function checkTimes(layer) {
  for (const key of ['start', 'duration', 'trim_in']) {
    if (layer[key] !== undefined && (typeof layer[key] !== 'number' || !Number.isFinite(layer[key]) || layer[key] < 0)) invalid(`${key} must be a finite number of seconds of 0 or more.`);
  }
  const start = model.frame(layer.start ?? 0);
  const duration = model.frame(layer.duration ?? model.DEFAULT_DURATION);
  if (duration < 1 / model.FPS || Math.round(start * model.FPS) + Math.round(duration * model.FPS) > model.LIMITS.duration * model.FPS) invalid(`A layer must last at least one frame and end within ${model.LIMITS.duration} seconds.`);
}

function checkCounts(layers) {
  for (const type of ['video', 'image', 'audio', 'text']) {
    const limit = model.LIMITS[`${type}s`];
    if (layers.filter((layer) => layer.type === type).length > limit) invalid(`A Video Composer holds at most ${limit} ${type} layers.`);
  }
}

function stageOut(params, layers) {
  return {
    format: params.format || model.DEFAULT_FORMAT,
    duration: params.duration === undefined || params.duration === 'auto' ? 'auto' : Number(params.duration),
    effective_duration: model.docDuration({ layers }, params.duration),
    background: params.background || '#000000', quality: params.quality || 'standard'
  };
}

function applyVideoComposerOps(params, operations) {
  const next = applyLayerOps(params, operations, {
    model, stageKeys: STAGE_KEYS, stageOp: 'set_stage', validateLayer: checkTimes, validateLayers: checkCounts,
    layerError: 'VIDEO_COMPOSER_LAYER_NOT_FOUND', readTool: 'get_video_composer',
    extraOps: {
      retime_layer(layer, op) {
        const set = pick(op, ['start', 'duration', 'trim_in']);
        if (!Object.keys(set).length) invalid('retime_layer needs start, duration or trim_in.');
        if (set.trim_in !== undefined && !['video', 'audio'].includes(layer.type)) invalid('trim_in applies only to video and audio layers.');
        checkTimes({ ...layer, ...set });
        return model.normalizeLayer({ ...layer, ...set });
      }
    }
  });
  const stage = next.canvas;
  if (stage.format !== undefined && !Object.hasOwn(model.FORMATS, stage.format)) invalid('format must be 16:9, 9:16 or 1:1.');
  if (stage.duration !== undefined && stage.duration !== 'auto') {
    if (typeof stage.duration !== 'number' || !Number.isFinite(stage.duration) || stage.duration < 1 || stage.duration > model.LIMITS.duration) invalid(`Stage duration must be auto or 1..${model.LIMITS.duration} seconds.`);
    stage.duration = model.frame(stage.duration);
  }
  if (stage.background !== undefined && (typeof stage.background !== 'string' || !/^#[a-f\d]{6}$/i.test(stage.background))) invalid('background must be a colour in #rrggbb format.');
  if (stage.quality !== undefined && !['draft', 'standard', 'high'].includes(stage.quality)) invalid('quality must be draft, standard or high.');
  return { layers: next.layers, stage, added: next.added };
}

function createVideoComposerTools({ service } = {}) {
  const svc = typeof service === 'function' ? service : () => service;
  const guarded = (handler) => async (args, context) => {
    try { return await handler(args, context); }
    catch (err) {
      if (err.code === 'REV_CONFLICT') throw new ToolError('REV_CONFLICT: The workflow changed. Read get_video_composer again and repeat the call with its rev.');
      if (err instanceof ToolError && !/^[A-Z_]+[: (]/.test(err.message)) throw new ToolError(`INVALID_REQUEST: ${err.message}`);
      throw composerToolError(err);
    }
  };
  const properties = { workflow_id: schemaId, node_id: schemaId };
  return [
    defineTool({
      name: 'get_video_composer', title: 'Read a Video Composer', right: 'read', annotations: { readOnlyHint: true },
      description: 'Shows a video.composer stage (format, duration, effective film length, background, quality), its layers bottom first with ids, timing, enter/exit and input/asset sources, connected inputs by port with indices, labels and known media lengths, limits and rev. Read before edit_video_composer. The layer format is in list_node_types and get_guide images-and-composer.',
      inputSchema: { type: 'object', properties, required: ['workflow_id', 'node_id'], additionalProperties: false },
      handler: guarded(async (args, context) => {
        const view = await svc().videoComposerView(context.viewer, args.workflow_id, args.node_id);
        const params = view.node.params || {};
        const layers = model.normalizeComposition(params.layers).layers.map((layer) => {
          const out = { ...layer };
          if (!['video', 'image', 'audio'].includes(layer.type)) { delete out.input; delete out.asset; }
          return out;
        });
        const inputs = Object.fromEntries(Object.entries(view.inputs).map(([port, entries]) => [port, entries.map(({ value, label }, input) => ({
          input, label, ready: Boolean(value), ...(Number.isFinite(value?.duration) && value.duration > 0 ? { duration: value.duration } : {})
        }))]));
        return { workflow_id: view.workflowId, node_id: view.node.id, title: view.node.title || null,
          url: workflowUrl(context, view.workflowId), rev: view.rev, stage: stageOut(params, layers), layers, inputs,
          limits: { ...pick(model.LIMITS, ['layers', 'duration', 'videos', 'images', 'audios', 'texts']), fps: model.FPS }, next: NEXT };
      })
    }),
    defineTool({
      name: 'edit_video_composer', title: 'Change a Video Composer', right: 'start',
      annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: false },
      description: 'Changes video.composer in one revision without running or charging: add_layer {layer, position: bottom|top|index}, update_layer {layer_id, set} (id/type cannot change), remove_layer {layer_id}, move_layer {layer_id, to: up|down|top|bottom|index}, set_stage {format, duration, background, quality}, retime_layer {layer_id, start?, duration?, trim_in?}. Indices are 0-based, bottom first. Seconds round to 30 fps frames; limits and workflow/node/layer locks apply. Pass rev from get_video_composer. Render afterwards with run_workflow mode node.',
      inputSchema: { type: 'object', properties: { ...properties, rev: { type: 'integer', minimum: 0 },
        operations: { type: 'array', minItems: 1, maxItems: 60, items: { type: 'object', properties: { op: { type: 'string', enum: OPS.slice() } }, required: ['op'] } } },
      required: ['workflow_id', 'node_id', 'rev', 'operations'], additionalProperties: false },
      handler: guarded(async (args, context) => {
        const view = await svc().videoComposerView(context.viewer, args.workflow_id, args.node_id);
        if (args.rev !== view.rev) throw Object.assign(new Error(), { code: 'REV_CONFLICT' });
        const next = applyVideoComposerOps(view.node.params || {}, args.operations);
        const result = await svc().editWorkflow(context.viewer, view.workflowId, { rev: view.rev, agent: context.app !== true,
          operations: [{ op: 'set_params', node: view.node.id, params: { layers: { layers: next.layers }, ...next.stage } }] });
        return { workflow_id: result.workflowId, node_id: view.node.id, url: workflowUrl(context, result.workflowId), rev: result.rev,
          added_layers: next.added, layers: next.layers.map((layer) => pick(layer, ['id', 'type', 'name', 'start', 'duration', 'hidden'])),
          effective_duration: model.docDuration({ layers: next.layers }, next.stage.duration ?? view.node.params?.duration),
          ...(result.notes?.length ? { notes: result.notes } : {}), next: NEXT };
      })
    })
  ];
}

module.exports = { createVideoComposerTools, applyVideoComposerOps };
