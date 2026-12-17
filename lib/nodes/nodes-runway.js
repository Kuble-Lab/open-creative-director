'use strict';

const fs = require('node:fs/promises');
const assets = require('./assets');
const runway = require('../runway');
const budget = require('../budget');
const store = require('../store');
const { imageInfo } = require('../glb-preview');
const { viewerOfCtx, budgetFieldsOf, removeReservedAsset } = require('../tools/shared');

const TRIPO = 'tripo3d_h3_1';
const HUNYUAN = 'hunyuan_3d_3_1_pro';
const TRELLIS = 'trellis_2';
const VIEWS = ['image', 'left', 'back', 'right', 'top', 'bottom', 'left_front', 'right_front'];
const TIMEOUT = 60 * 60 * 1000;
const RATIOS = { '1:1': '1024:1024', '16:9': '1280:720', '9:16': '720:1280' };
const EXT = { model3d: '.glb', image: '.png', video: '.mp4' };
const NAMES = { [TRIPO]: 'Tripo H3.1', [HUNYUAN]: 'Hunyuan 3D 3.1 Pro', [TRELLIS]: 'Trellis 2',
  gen4_image_turbo: 'Gen-4 Image Turbo', 'gen4.5': 'Gen-4.5' };
const issue = (code, message) => ({ code, message });
const invalid = (problem) => Object.assign(new Error(problem.message), problem);
const items = (value) => value?.type === 'list' ? value.items : value ? [value] : [];
const activeViews = (model) => VIEWS.slice(0, model === HUNYUAN ? 8 : model === TRIPO ? 4 : 1);

// Runway Dev list prices: https://docs.dev.runwayml.com/guides/pricing/ (2026-12-16).
// One cent per credit. We send the options that influence the quote explicitly.
function meshPrice(params, { connected = new Set() } = {}) {
  switch (params.model) {
    case TRIPO: return ((params.source === 'text' ? 10 : 20) + (params.detail === 'detailed' ? 40 : 10)) / 100;
    case HUNYUAN: return (38 + (params.pbr ? 15 : 0) + (params.source !== 'text' && VIEWS.slice(1).some(id => connected.has(id)) ? 15 : 0)) / 100;
    case TRELLIS: return { 512: 0.25, 1024: 0.30, 1536: 0.35 }[params.resolution] ?? null;
    default: return null;
  }
}

function issues(kind, params, ports) {
  const mesh = kind === 'model3d';
  const text = mesh && params.source === 'text';
  const prompt = String(params.prompt || '').trim();
  if (mesh && (![TRIPO, TRELLIS, HUNYUAN].includes(params.model) || !['text', 'photo', 'multi'].includes(params.source))) {
    return [issue('RUNWAY_INPUT', 'Check the model and input type.')];
  }
  if (mesh && params.model === TRIPO && !['standard', 'detailed'].includes(params.detail)) return [issue('RUNWAY_INPUT', 'Check the texture quality.')];
  if (text && params.model === TRELLIS) return [issue('RUNWAY_TRELLIS', 'Trellis 2 needs one photo. For text, select Tripo or Hunyuan.')];
  if ((!mesh || text) && !ports.prompt?.connected && (!prompt || prompt.length > (mesh ? 1024 : 1000))) {
    return [issue('RUNWAY_PROMPT', 'Write a short prompt or connect text.')];
  }
  if (!mesh) {
    if (!Object.hasOwn(RATIOS, params.aspect_ratio)) return [issue('RUNWAY_INPUT', 'Invalid aspect ratio.')];
    if (kind === 'video' && (!Number.isInteger(params.duration) || params.duration < 2 || params.duration > 10)) {
      return [issue('RUNWAY_INPUT', 'Duration must be 2 to 10 seconds.')];
    }
    return [];
  }
  const connected = VIEWS.filter(id => ports[id]?.connected);
  if (text ? connected.length : !ports.image?.connected || ports.prompt?.connected) {
    return [issue('RUNWAY_SOURCE', 'Choose one source: a front photo or a text prompt.')];
  }
  if ((params.source === 'photo' && connected.length > 1) || connected.some(id => !activeViews(params.model).includes(id))) return [issue('RUNWAY_VIEWS', 'Remove unsupported additional views.')];
  if (params.model === TRIPO && connected.some((id, i) => id !== VIEWS[i])) {
    return [issue('RUNWAY_ORDER', 'Tripo needs the views in order: front, left, back, right.')];
  }
  return [];
}

async function readImage(ctx, value, model) {
  if (value?.type !== 'image' || value.sessionId !== ctx.sessionId) throw new Error('Expected a workflow image.');
  const file = assets.assetFilePath(value);
  const max = model === HUNYUAN ? 8 : 32;
  if ((await fs.stat(file)).size > max * 1024 * 1024) throw invalid(issue('RUNWAY_IMAGE_SIZE', 'Image exceeds ' + max + ' MiB.'));
  const bytes = await fs.readFile(file, { signal: ctx.signal });
  const info = imageInfo(bytes);
  const min = model === HUNYUAN ? 128 : 1;
  const limit = model === TRELLIS ? 4096 : model === HUNYUAN ? 5000 : 8000;
  if (!info || Math.min(info.width, info.height) < min || Math.max(info.width, info.height) > limit) {
    throw invalid(issue('RUNWAY_IMAGE_FORMAT', 'Use a PNG, JPEG or WebP within the selected model’s dimensions.'));
  }
  return { ...info, bytes };
}

async function prepare(ctx, kind, inputs, params, api) {
  const mesh = kind === 'model3d';
  const video = kind === 'video';
  const prompt = mesh && params.source !== 'text' ? '' : String(inputs.prompt?.value ?? params.prompt ?? '').trim();
  const ports = Object.fromEntries(Object.entries(inputs).map(([id, v]) => [id, { connected: items(v).length > 0 }]));
  const errors = issues(kind, { ...params, prompt }, { ...ports, prompt: mesh && params.source !== 'text' ? ports.prompt : null });
  if (errors.length) throw invalid(errors[0]);
  const model = mesh ? params.model : video ? 'gen4.5' : 'gen4_image_turbo';
  const body = { model };
  if (prompt) body.promptText = prompt;
  let endpoint;
  let usd;
  let refs;
  if (mesh) {
    const views = VIEWS.filter(id => ports[id]?.connected);
    refs = views.map(id => ({ type: id === 'image' ? 'front' : id, value: inputs[id] }));
    endpoint = params.source === 'text' ? 'text_to_mesh' : 'image_to_mesh';
    usd = meshPrice(params, { connected: new Set(views) });
    if (model === TRIPO) Object.assign(body, { texture: true, pbr: Boolean(params.pbr), textureQuality: params.detail, geometryQuality: params.detail });
    if (model === HUNYUAN) Object.assign(body, { generateType: 'Normal', enablePbr: Boolean(params.pbr) });
    if (model === TRELLIS) Object.assign(body, { resolution: Number(params.resolution), textureSize: 2048 });
  } else {
    endpoint = video ? 'image_to_video' : 'text_to_image';
    usd = video ? 12 * params.duration / 100 : 0.02;
    const images = items(video ? inputs.first_frame : inputs.images);
    if (!images.length || images.length > (video ? 1 : 3)) throw invalid(issue('RUNWAY_VIEWS', 'Check the number of reference images.'));
    refs = images.map(value => ({ value }));
    body.ratio = video && params.aspect_ratio === '1:1' ? '960:960' : RATIOS[params.aspect_ratio];
    if (video) body.duration = params.duration;
  }
  if (!Number.isFinite(usd)) throw new Error('No Runway price for this configuration.');
  // Verify all local inputs before the first upload. A video frame is never silently cropped.
  const images = [];
  for (const ref of refs) images.push(await readImage(ctx, ref.value, model));
  if (video) {
    const [w, h] = body.ratio.split(':').map(Number);
    if (Math.abs(images[0].width * h / (images[0].height * w) - 1) > 0.01) {
      throw invalid(issue('RUNWAY_RATIO', 'Match the video aspect ratio to the first frame.'));
    }
  }
  // Delay transport until the participant budget has been checked. Preflight itself is local.
  async function attachImages() {
    const upload = images.reduce((bytes, image) => bytes + image.bytes.length, 0) > 3650000;
    for (const [i, image] of images.entries()) {
      const uri = await api.imageUri(image.bytes, image.type, ctx.signal, upload);
      if (model === TRELLIS) body.imageUri = uri;
      else if (video) body.promptImage = uri;
      else (body.referenceImages ||= []).push(mesh ? { uri, type: refs[i].type } : { uri });
    }
  }
  return { body, endpoint, usd, prompt, attachImages };
}

async function run(ctx, kind, inputs, params, api = runway) {
  ctx.signal?.throwIfAborted();
  if (!api.hasKey()) throw invalid(issue('RUNWAY_KEY', 'RUNWAYML_API_SECRET is not set'));
  const { body, endpoint, usd, prompt, attachImages } = await prepare(ctx, kind, inputs, params, api);
  const toolCtx = ctx.toolCtx || ctx;
  const grant = await budget.begin(viewerOfCtx(toolCtx), { estimateUsd: usd, runKey: toolCtx.budgetKey, label: 'Runway', asyncJob: true });
  const modelName = 'Runway · ' + NAMES[body.model];
  let asset;
  let job;
  try {
    await attachImages();
    ctx.signal?.throwIfAborted();
    asset = await store.reserveAsset(ctx.sessionId, { kind, ext: EXT[kind], prompt, model: body.model, modelName });
    ctx.signal?.throwIfAborted();
    // Once submitted, the session poller owns the job even if the workflow is stopped.
    const jobId = await api.submit(endpoint, body);
    const createdAt = new Date().toISOString();
    job = { jobId, assetId: asset.id, file: asset.file, source: 'runway', provider: 'runway', status: 'pending', kind,
      model: body.model, modelName, user: ctx.user || 'lokal', createdAt, prompt, costEstimateUsd: usd, costUnit: 'usd_estimate',
      ...(body.duration ? { duration: body.duration } : {}), ...budgetFieldsOf({ ...toolCtx, budgetGrant: grant }) };
    await store.mutateSession(ctx.sessionId, session => {
      if (session.jobs.some(entry => entry.jobId === jobId)) throw new Error('Duplicate Runway task ID.');
      session.jobs.push(job);
    });
    grant.submitted?.();
  } catch (err) {
    grant.release();
    if (asset) await removeReservedAsset(ctx.sessionId, asset.id);
    throw err;
  }
  ctx.watchJob?.(job);
  const ids = await ctx.waitForJob(job, { timeoutMs: TIMEOUT + 60000 });
  const variant = { [kind === 'model3d' ? 'model' : kind]: await assets.valueFromAsset(ctx.sessionId, ids[0]) };
  if (kind === 'model3d' && ids[1]) variant.preview = await assets.valueFromAsset(ctx.sessionId, ids[1]);
  return { variants: [variant], cost: { usd } };
}

const promptInput = { id: 'prompt', type: 'text', required: true, param: 'prompt' };
const promptParam = { id: 'prompt', kind: 'textarea', default: '', inline: true };
const aspect = { id: 'aspect_ratio', kind: 'select', options: Object.keys(RATIOS), default: '1:1', inline: true };
function paid(kind, estimate) {
  return {
    category: kind === 'video' ? 'video' : 'image', provider: 'runway', paid: true, async: true, timeoutMs: TIMEOUT + 120000,
    available: () => runway.hasKey() ? true : 'RUNWAYML_API_SECRET is not set',
    cost: { unit: 'usd', history: false, estimate },
    validate: (params, ports) => issues(kind, params, ports),
    execute: (ctx, inputs, params) => run(ctx, kind, inputs, params)
  };
}
const photoInputs = VIEWS.map(id => ({ id, type: 'image', required: id === 'image' }));
const definitions = [
  {
    ...paid('model3d', meshPrice), type: 'runway.mesh', label: 'Runway 3D',
    description: 'Build a textured GLB from a photo, sketch or text. Start with just the front image. Tripo uses front, left, back, right in order.',
    keywords: ['runway', '3d', 'glb', 'mesh', 'tripo', 'hunyuan', 'trellis', 'product', 'photo', 'sketch'],
    inputs: photoInputs.slice(0, 1), outputs: [{ id: 'model', type: 'model3d' }, { id: 'preview', type: 'image' }],
    portVariants: { param: 'source', values: { photo: { inputs: photoInputs.slice(0, 1) }, multi: { inputs: photoInputs }, text: { inputs: [promptInput] } } },
    params: [
      { id: 'source', kind: 'select', options: ['photo', 'multi', 'text'], default: 'photo', inline: true },
      { id: 'model', kind: 'select', options: [TRIPO, HUNYUAN, TRELLIS], default: TRIPO, inline: true },
      { ...promptParam, showIf: { param: 'source', equals: 'text' } },
      { id: 'detail', kind: 'select', options: ['standard', 'detailed'], default: 'standard', showIf: { param: 'model', equals: TRIPO } },
      { id: 'pbr', kind: 'boolean', default: false, showIf: { param: 'model', in: [TRIPO, HUNYUAN] } },
      { id: 'resolution', kind: 'select', options: ['512', '1024', '1536'], default: '1024', showIf: { param: 'model', equals: TRELLIS } }
    ]
  },
  {
    ...paid('image', () => 0.02), type: 'image.runway', label: 'Runway Gen-4 Image Turbo',
    description: 'Create a still from one to three reference images and a prompt.',
    keywords: ['runway', 'image', 'reference', 'gen4', 'product'],
    inputs: [promptInput, { id: 'images', type: 'image', multiple: true, required: true, max: 3 }],
    outputs: [{ id: 'image', type: 'image' }], params: [promptParam, aspect]
  },
  {
    ...paid('video', p => 12 * p.duration / 100), type: 'video.runway', label: 'Runway Gen-4.5',
    description: 'Animate a first frame with a motion prompt. Match the frame and output aspect ratios.',
    keywords: ['runway', 'gen4.5', 'image to video', 'motion'],
    inputs: [promptInput, { id: 'first_frame', type: 'image', required: true }],
    outputs: [{ id: 'video', type: 'video' }],
    params: [promptParam, aspect, { id: 'duration', kind: 'integer', min: 2, max: 10, default: 5, inline: true }]
  }
];

function registerAll(registry) { for (const def of definitions) registry.register(def); }
module.exports = { registerAll, prepare, run, meshPrice, issues };
