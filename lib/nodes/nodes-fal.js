'use strict';

// fal.ai node types (category `fal`): the MiniMax H3 Max endpoints, background removal, image to 3D (four models), segmenting
// a video (SAM 3), editing a video with reference images (Kling O3, Wan Replace, Gemini Omni, and Runway Aleph 2.0 and FLUX Video Edit through
// OpenRouter) and a free-form fal model node.
// Everything is a thin adapter over the node-only tool `fal_generate` (lib/tools.js): the executors check ALL inputs
// first (params, number and kind of the connections, durations and aspect ratios that ffprobe can measure, sizes),
// build the model input exactly as docs/fal-h3-max.json describes it and only then call the tool, which uploads the
// media and queues the job. The poller (lib/poller.js) fetches the result. Nothing here talks to fal.ai directly, with one
// exception: fal.video_segment uploads the video it prepared itself (planVideoSegment says why and which checks that repeats).
//
// Status: NOT verified against the live API (the schemas and list prices come from docs/fal-h3-max.json, fetched
// 2026-09-29), hence every node is `experimental` - except image to 3D, which all four models ran live on 2026-10-03.
// fal.video_segment is experimental as well: its endpoint ran in a paid mini test on 2026-10-03 (notes at the node), the node itself has not.
// HappyWan schemas and list prices: docs/fal-happy-wan.json, fetched 2026-12-07; no paid live verification.
// minimax/h3-max/director is a realtime WebRTC endpoint (no queue API) and is deliberately not offered.

const fsp = require('fs/promises');
const path = require('path');

const fal = require('../fal');
const or = require('../openrouter');
const ffmpeg = require('../ffmpeg');
const store = require('../store');
const access = require('../access');
const budget = require('../budget');
const tools = require('../tools');
const videoModels = require('../video-models');
const videoNodeModels = require('../video-node-models');
const assets = require('./assets');
const ops = require('./ffmpeg-ops');
const videoPrep = require('./video-prep');
const alephEdit = require('./aleph-edit');
const fluxEdit = require('./flux-video-edit');
const fluxMax = require('../flux3-max');
const happyWan = require('../happy-wan');
const editParts = require('./video-edit-parts');
const upscaleLipsync = require('./fal-upscale-lipsync');
const { textValue, numberValue, isPlainObject } = require('./types');

const MB = 1024 * 1024;
const MAX_PROMPT = 50000;
const MAX_STYLE_PROMPT = 49800; // the style endpoints reserve part of the 50000 characters for their style text
const MAX_3D_PROMPT = 2000;
// The poller gives a fal job 90 minutes; the node waits a little longer so the poller's own message wins.
const FAL_WAIT_MS = 95 * 60 * 1000;
const NODE_TIMEOUT_MS = 100 * 60 * 1000;
const MAX_RESULT_JSON = 50 * 1024;

/* ---------- list prices (USD per generated second) ---------- */

// Source: docs/fal-h3-max.json (fetched 2026-09-29). These are the list prices AFTER the launch discounts end on
// 2026-09-30. Reference tokens above the free allowance and generated reference images are not estimated.
const PRICES = Object.freeze({
  // Upscale/LipSync: https://fal.ai/models/<endpoint>/llms.txt, fetched 2026-10-20;
  // schemas: docs/fal-upscale-lipsync.json. SeedVR image is priced by OUTPUT MP (the page only says 'megapixels').
  upscaleImage: Object.freeze({ topazBlock: 0.08, precisionMP: 24, wonderMP: 8, generativeMP: 4, seedvrMP: 0.001, recraft: 0.004 }),
  // Topaz's 10 s and 60 s examples disagree. Reserve a conservative started 10 s block per job, at least the 30 fps price;
  // higher FPS scale linearly. This is an estimate, not a claim about Topaz's final credit rounding.
  upscaleVideo: Object.freeze({
    topaz: Object.freeze({ '720p': 0.10, '1080p': 0.20, '2160p': 0.60 }),
    topazNatural: Object.freeze({ '720p': 0.10, '1080p': 0.20, '2160p': 0.50 }),
    topazGaia2: Object.freeze({ '720p': 0.10, '1080p': 0.10, '2160p': 0.30 }),
    bytedance: Object.freeze({ '1080p': 0.0072, '1440p': 0.0144, '2160p': 0.0288 }),
    bytedancePro: 10, seedvrMP: 0.001,
    fluxPrecise: Object.freeze({ '1080p': 0.084, '1440p': 0.15, '2160p': 0.33 }),
    fluxCreative: Object.freeze({ '1080p': 0.12, '1440p': 0.21, '2160p': 0.474 })
  }),
  klingLipsync: Object.freeze({ perSecond: 0.014, secondsPerBlock: 5 }),
  // Avatar v2 model pages and docs/fal-kling-ai-avatar-v2.json, read 2026-10-20; ceil(audio seconds).
  klingAvatar: Object.freeze({ standard: 0.0562, pro: 0.115 }),
  source: 'docs/fal-h3-max.json',
  fetched: '2026-09-29',
  listPricesFrom: '2026-09-30',
  // Source: docs/fal-happy-wan.json (2026-12-07), list price without the temporary 50% launch discount.
  happyWan: happyWan.RATES,
  max: Object.freeze({ '480P': 0.05, '768P': 0.08, '1080P': 0.16, '2K': 0.32 }),
  turbo: Object.freeze({ '480P': 0.025, '768P': 0.04, '1080P': 0.08 }),
  insert: Object.freeze({ '480p': 0.05, '768p': 0.06 }),
  style: 0.08,
  lipsyncOverSeconds: 15,
  lipsyncOverMultiplier: 1.2,
  // fal.remove_background: Bria RMBG 2.0, a flat price per image. Source: https://fal.ai/models/fal-ai/bria/background/remove/llms.txt
  // ("Price: $0.018 per generations", fetched 2026-10-02; schema from https://fal.ai/api/openapi/queue/openapi.json?endpoint_id=fal-ai/bria/background/remove).
  removeBackground: Object.freeze({ endpoint: 'fal-ai/bria/background/remove', usd: 0.018, fetched: '2026-10-02' }),
  // fal.depth_map: Depth Anything V2 (https://fal.ai/models/fal-ai/image-preprocessors/depth-anything/v2/llms.txt, fetched 2026-10-04):
  // input `image_url`, output `image` (the depth map, bright = near). The model page reads "$0 per compute seconds", but the price
  // API of fal (GET https://api.fal.ai/v1/models/pricing?endpoint_id=<endpoint>, asked 2026-10-04, after a live test) gives the list
  // price: unit_price 0.00125 USD per "compute seconds". The app does not receive the compute time of a call, so what is booked is
  // an ESTIMATE of 0.01 USD per image (it covers up to 8 compute seconds; the live test of 2026-10-04 booked 0.02 USD for two maps).
  // The real charge shows in the fal dashboard.
  depthMap: Object.freeze({ endpoint: 'fal-ai/image-preprocessors/depth-anything/v2', usd: 0.01, estimate: true, listUsdPerComputeSecond: 0.00125, fetched: '2026-10-04' }),
  // fal.image_to_3d: list prices in USD per generation, fetched 2026-10-02 from the "Pricing" section of
  //   https://fal.ai/models/<endpoint>/llms.txt (the schemas: https://fal.ai/api/openapi/queue/openapi.json?endpoint_id=<endpoint>).
  // Everything that changes the price is sent explicitly (texture, pbr, quality, quad, rigging, animation), so the estimate
  // below is what fal bills for exactly the request that is made. Options that cost extra but are not offered stay at their
  // price list entry for completeness (Tripo quad, Meshy rigging and animation) and are always sent switched off.
  image3d: Object.freeze({
    fetched: '2026-10-02',
    // tripo3d/h3.1/image-to-3d and tripo3d/h3.1/multiview-to-3d (same prices): "$0.20 (without textures), $0.30 (with standard
    // textures), or $0.40 (with HD textures), plus an additional $0.20 for detailed geometry and $0.05 for quad mesh".
    tripo: Object.freeze({
      endpoint: 'tripo3d/h3.1/image-to-3d',
      multiviewEndpoint: 'tripo3d/h3.1/multiview-to-3d',
      noTexture: 0.2,
      texture: 0.3,
      hdTexture: 0.4,
      detailedGeometry: 0.2,
      quad: 0.05
    }),
    // fal-ai/hunyuan-3d/v3.1/pro/image-to-3d: "$0.375 per generation. Enabling PBR materials adds $0.15. Using multi-view
    // images adds $0.15. Custom face count adds $0.15." (one surcharge for the extra views, however many there are)
    hunyuan: Object.freeze({ endpoint: 'fal-ai/hunyuan-3d/v3.1/pro/image-to-3d', base: 0.375, pbr: 0.15, extraViews: 0.15, ownFaceCount: 0.15 }),
    // meshy/v7.1/multi-image-to-3d: "A base model without textures costs $0.80. Adding textures brings the total to $1.20.
    // Optional auto-rigging adds $0.20, and animation adds $0.12". PBR maps have no surcharge on that page.
    meshy: Object.freeze({ endpoint: 'meshy/v7.1/multi-image-to-3d', noTexture: 0.8, texture: 1.2, rigging: 0.2, animation: 0.12 }),
    // fal-ai/sam-3/3d-objects: "$0.02 per unit". The page does not say what a unit is (probably one reconstructed object);
    // one object is assumed, so a scene with several objects may cost more than the estimate. A real run (2026-10-03, one object)
    // was billed 1.00 unit = 0.02 USD in the fal dashboard, as estimated.
    sam3d: Object.freeze({ endpoint: 'fal-ai/sam-3/3d-objects', perUnit: 0.02 })
  }),
  // fal.video_segment: SAM 3 on video (fal-ai/sam-3/video). List price 0.005 USD per 16 frames of the INPUT video, that is of
  // the prepared file the node uploads (confirmed by the fal pricing API on 2026-10-03). A started block of 16 frames is
  // counted as a whole (rounded up; assumed, not read from the page). Schema (fetched 2026-10-02):
  //   https://fal.ai/api/openapi/queue/openapi.json?endpoint_id=fal-ai/sam-3/video
  videoSegment: Object.freeze({ endpoint: 'fal-ai/sam-3/video', usdPerBlock: 0.005, framesPerBlock: 16, fetched: '2026-10-03' }),
  // fal.video_edit: edits an EXISTING video (the result is as long as the input video). Schemas checked and prices read from the
  // price API of fal on 2026-10-04 (GET https://api.fal.ai/v1/models/pricing?endpoint_id=<endpoint>), USD per second of the result:
  //   Kling O3 edit    fal-ai/kling-video/o3/{standard,pro,4k}/video-to-video/edit   0.14 (standard and pro), 0.42 (4k)
  //   Wan 2.2 replace  fal-ai/wan/v2.2-14b/animate/replace                           0.08
  //   Gemini Omni 1.1  google/gemini-omni-flash/v1.1/edit                            360p 0.03, 720p 0.10, 1080p 0.15, 4k 0.30
  //   Runway Aleph 2.0 runway/aleph-2 (OpenRouter, not fal)                          0.28 for at least 5 s: 1.40 per run (live tests: 3 s and 8 s)
  //   FLUX Video Edit  black-forest-labs/flux-video-edit (OpenRouter, not fal)       0.03 per second of the result, no minimum (list and maker; live test 2026-10-08: 3 s = 0.09)
  // The price API names only 0.03 USD for Gemini Omni (the 360p price); the other three come from the model page of fal.
  videoEdit: Object.freeze({
    fetched: '2026-10-04',
    kling: Object.freeze({
      endpoints: Object.freeze({
        standard: 'fal-ai/kling-video/o3/standard/video-to-video/edit',
        pro: 'fal-ai/kling-video/o3/pro/video-to-video/edit',
        '4k': 'fal-ai/kling-video/o3/4k/video-to-video/edit'
      }),
      perSecond: Object.freeze({ standard: 0.14, pro: 0.14, '4k': 0.42 })
    }),
    wan: Object.freeze({ endpoint: 'fal-ai/wan/v2.2-14b/animate/replace', perSecond: 0.08 }),
    // Runway Aleph 2.0 through OpenRouter (WP41, read from the model list on 2026-10-04): 0.28 USD per second, at least 0.56 USD per run;
    // the live tests of that day billed 3 s and 8 s as 5 s each, so a run costs at least 1.40 USD (alephEdit.billedSeconds); above 5 s the
    // plan counts the length, an upper bound (8 s = 2.24 USD, billed 1.40).
    // The plan takes the live list where it is loaded (priceEstimate); these are the fallback. lib/nodes/aleph-edit.js holds the rest.
    aleph: Object.freeze({ model: alephEdit.MODEL, perSecond: alephEdit.FACTS.perSecondUsd, minimum: alephEdit.FACTS.minimumUsd }),
    // FLUX Video Edit through OpenRouter (read from the model list and the price list of the maker on 2026-10-08): 0.03 USD per second of the
    // result, no minimum per run. The live test of the same day billed a clip of 3 s 0.09 USD = 3 x 0.03, so a run is billed by its length and
    // not for at least 5 s like Aleph: the plan counts the length (fluxEdit.billedSeconds), 3 s = 0.09 USD; the live list is read where it is
    // loaded. lib/nodes/flux-video-edit.js holds the rest.
    flux: Object.freeze({ model: fluxEdit.MODEL, perSecond: fluxEdit.FACTS.perSecondUsd, minimum: fluxEdit.FACTS.minimumUsd }),
    gemini: Object.freeze({
      endpoint: 'google/gemini-omni-flash/v1.1/edit',
      perSecond: Object.freeze({ '360p': 0.03, '720p': 0.1, '1080p': 0.15, '4k': 0.3 })
    })
  })
});

function roundUsd(value) {
  return Math.round(value * 1e6) / 1e6;
}

function secondsPrice(perSecond, seconds) {
  return Number.isFinite(perSecond) && Number.isFinite(seconds) && seconds > 0 ? roundUsd(perSecond * seconds) : null;
}

/* ---------- shared helpers ---------- */

function falAvailable() {
  return fal.hasKey() ? true : 'FAL_KEY is not set';
}

// fal.video_segment prepares the video with ffmpeg first, so it needs the tools as well as the key (the key is named first).
function videoSegmentAvailable() {
  const key = falAvailable();
  if (key !== true) return key;
  return ffmpeg.binaries().available ? true : 'ffmpeg/ffprobe not found';
}

// fal.video_edit: the key of the model that is chosen is checked when the node runs (the fal models need FAL_KEY, Runway Aleph 2.0 and FLUX
// Video Edit need OPENROUTER_API_KEY); the node is offered when either key is there. The cut and the join need the tools as well.
function videoEditAvailable() {
  const key = falAvailable();
  if (key !== true && !or.hasKey()) return key;
  return ffmpeg.binaries().available ? true : 'ffmpeg/ffprobe not found';
}

function shortMessage(err) {
  return String(err?.message || err).slice(0, 200);
}

function itemsOf(inputs, portId) {
  const value = inputs[portId];
  if (!value) return [];
  return value.type === 'list' ? value.items : [value];
}

function assetIdsOf(ctx, values) {
  return values.map((value) => {
    if (value.sessionId !== ctx.sessionId) throw new Error(`Asset ${value.assetId} belongs to another session`);
    return value.assetId;
  });
}

function limitCheck(items, max, label) {
  if (items.length > max) throw new Error(`${label}: at most ${max} are allowed (got ${items.length})`);
}

function promptOf(inputs, { required = false, max = MAX_PROMPT } = {}) {
  const text = inputs.prompt ? String(inputs.prompt.value).trim() : '';
  if (required && !text) throw new Error('prompt: enter a prompt or connect a text');
  if ([...text].length > max) throw new Error(`prompt: at most ${max} characters are allowed (got ${[...text].length})`);
  return text;
}

// Size, duration and dimensions of a media value. Sizes always come from the file; duration and dimensions from
// ffprobe when it is installed (otherwise from the value, or unknown = null: such checks are skipped).
async function inspectMedia(ctx, value, label, { audioCodec = false } = {}) {
  assetIdsOf(ctx, [value]); // only assets of this workflow's session
  const file = assets.assetFilePath(value);
  let size;
  try {
    size = (await fsp.stat(file)).size;
  } catch (_) {
    throw new Error(`${label}: the file is missing`);
  }
  const info = { size, duration: Number.isFinite(value.duration) && value.duration > 0 ? value.duration : null, width: null, height: null };
  const binaries = ffmpeg.binaries();
  if (binaries.available) {
    let probe;
    try {
      probe = await ctx.withLocalSlot(() => ops.probeMedia(file, { ffprobePath: binaries.ffprobe, signal: ctx.signal }));
    } catch (err) {
      if (ctx.signal?.aborted) throw err;
      throw new Error(`${label}: the file could not be analysed (${shortMessage(err)})`);
    }
    if (probe.duration) info.duration = probe.duration;
    if (audioCodec) info.audioCodec = probe.audio?.codec || null;
    if (probe.video) {
      info.width = probe.video.width || null;
      info.height = probe.video.height || null;
      info.fps = probe.video.fps || null;
    }
  }
  return info;
}

function checkDuration(info, label, { min, max }) {
  if (info.duration === null) return;
  if (min !== undefined && info.duration < min) throw new Error(`${label}: must be at least ${min} s long (got ${info.duration.toFixed(2)} s)`);
  if (max !== undefined && info.duration > max) throw new Error(`${label}: must be at most ${max} s long (got ${info.duration.toFixed(2)} s)`);
}

function checkRatio(info, label, { min, max }) {
  if (!info.width || !info.height) return;
  const ratio = info.width / info.height;
  if (ratio < min || ratio > max) {
    throw new Error(`${label}: the aspect ratio (width / height) must be between ${min} and ${max} (got ${ratio.toFixed(2)})`);
  }
}

function checkSize(info, label, maxBytes) {
  if (info.size > maxBytes) throw new Error(`${label}: at most ${Math.round(maxBytes / MB)} MB are allowed (got ${(info.size / MB).toFixed(1)} MB)`);
}

function totalDuration(infos) {
  return infos.reduce((sum, info) => sum + (info.duration || 0), 0);
}

// Reads the small metadata the poller stored on the job (seed, expanded prompt, duration, result JSON).
async function readJob(ctx, job) {
  try {
    const session = await store.readSession(ctx.sessionId);
    // by jobId and assetId together: an old session can hold a finished job of an earlier asset with the same number
    return store.findSessionJob(session.jobs, job);
  } catch (_) {
    return null;
  }
}

// Queues the job through the tool, waits for the poller and returns the result value, the job metadata and the cost.
async function runFal(ctx, plan) {
  return finishJob(ctx, await startFal(ctx, plan));
}

// The first half of runFal: the job is queued, nothing is waited for.
async function startFal(ctx, plan) {
  // A cancelled run must not start a paid job (the uploads before the submit can take minutes).
  if (ctx.signal?.aborted) throw fal.abortError();
  const outcome = await tools.executeTool(ctx.toolCtx, 'fal_generate', {
    endpoint: plan.endpoint,
    input: plan.input,
    media: plan.media,
    kind: plan.kind || 'video',
    estimateUsd: plan.estimateUsd === undefined ? null : plan.estimateUsd,
    pricing: plan.pricing || null,
    keepResult: plan.keepResult === true
  });
  ctx.watchJob?.(outcome.job);
  return outcome;
}

// The second half, for a job of fal or of OpenRouter: waits for the poller and returns { value, meta, ids, cost }.
// `started` is the outcome of the tool or { job } of an earlier run.
async function finishJob(ctx, started) {
  for (const note of started.corrections || []) ctx.log(note);
  let ids;
  try {
    await require('../fal-run').adopt(ctx.toolCtx, started.job);
    ids = await ctx.waitForJob(started.job, { timeoutMs: FAL_WAIT_MS });
  } catch (err) {
    if (ctx.signal?.aborted) await require('../fal-run').cancelJob({ ...ctx.toolCtx, nodeId: ctx.nodeId, emit: (event) => ctx.log(event.label) }, started.job);
    throw err;
  }
  const value = await assets.valueFromAsset(ctx.sessionId, ids[0]);
  const meta = await readJob(ctx, started.job);
  const known = await assets.ledgerCosts(ctx.sessionId, ids);
  return { value, meta, ids, cost: typeof known === 'number' ? { usd: known } : undefined };
}

// A job of a model of OpenRouter (Runway Aleph 2.0, FLUX Video Edit; the node-only tool edit_video_openrouter); the video is published under
// an address of this server by the tool, a file that was cut stays in its scratch folder until the tool has copied it.
async function runOpenRouterEdit(ctx, plan) {
  if (ctx.signal?.aborted) throw fal.abortError();
  const request = plan.openrouter;
  try {
    const started = await tools.executeTool({ ...ctx.toolCtx, videoOption: { id: request.model, name: request.name } }, 'edit_video_openrouter', {
      model: request.model,
      prompt: request.prompt,
      ...(request.videoFile ? { video_file: request.videoFile } : { video_asset_id: request.videoAssetId }),
      estimateUsd: plan.estimateUsd === undefined ? null : plan.estimateUsd
    });
    return await finishJob(ctx, started);
  } finally {
    if (plan.cleanup) await plan.cleanup();
  }
}

function videoResult(outcome, { withExpanded = false, prompt = '' } = {}) {
  const variant = { video: outcome.value };
  if (withExpanded) variant.expanded_prompt = textValue(outcome.meta?.expanded_prompt || prompt);
  return { variants: [variant], cost: outcome.cost };
}

function mediaEntry(field, ctx, values, multiple = false) {
  return { field, assetIds: assetIdsOf(ctx, values), multiple };
}

function pricingFor(perSecond, extra = {}) {
  return { perSecond, durationField: 'duration', ...extra };
}

/* ---------- shared params ---------- */

const RATIOS = ['21:9', '16:9', '4:3', '1:1', '3:4', '9:16'];
const EXPANSION_MODES = ['disabled', 'balanced', 'quality'];

const PROMPT_PARAM = { id: 'prompt', kind: 'textarea', default: '', inline: true };
const SEED_PARAM = { id: 'seed', kind: 'integer', min: 0, max: 2147483647, optional: true, default: null };
const SAFETY_PARAM = { id: 'safety', kind: 'boolean', default: true };
const EXPANSION_MODE_PARAM = { id: 'prompt_expansion', kind: 'select', options: EXPANSION_MODES, default: 'balanced' };
const EXPANSION_FLAG_PARAM = { id: 'prompt_expansion', kind: 'boolean', default: true };
const NO_FIRST_FRAME = { port: 'first_frame', connected: false };
// H3 Max video sends the ratio only in text-to-video mode: neither a first nor a last frame may be connected.
const NO_FRAMES = { ports: ['first_frame', 'last_frame'], connected: false };

const promptInput = (required) => ({ id: 'prompt', type: 'text', required, param: 'prompt' });

function withSeed(input, params) {
  if (params.seed !== null && params.seed !== undefined) input.seed = params.seed;
  return input;
}

/* ---------- camera presets ---------- */

const keyframe = (time, azimuth, elevation, distance) => ({ time, azimuth, elevation, distance });

// Camera path presets of fal.h3_camera. Keyframes are { time 0..1, azimuth in degrees, elevation in degrees, distance }.
// Assumptions (not verified live): a positive azimuth moves the camera to the right of the subject, a positive
// elevation up; distance 1 is the framing of the image, smaller is closer. A clip starts at { 0, 0, 0, 1 }.
const CAMERA_PRESETS = Object.freeze({
  orbit_left: Object.freeze([keyframe(0, 0, 0, 1), keyframe(1, -90, 0, 1)]),
  orbit_right: Object.freeze([keyframe(0, 0, 0, 1), keyframe(1, 90, 0, 1)]),
  orbit_360: Object.freeze([keyframe(0, 0, 0, 1), keyframe(1, 360, 0, 1)]),
  dolly_in: Object.freeze([keyframe(0, 0, 0, 1), keyframe(1, 0, 0, 0.5)]),
  dolly_out: Object.freeze([keyframe(0, 0, 0, 1), keyframe(1, 0, 0, 1.5)]),
  crane_up: Object.freeze([keyframe(0, 0, 0, 1), keyframe(1, 0, 30, 1)]),
  crane_down: Object.freeze([keyframe(0, 0, 30, 1), keyframe(1, 0, 0, 1)])
});
const CAMERA_PRESET_NAMES = Object.freeze([...Object.keys(CAMERA_PRESETS), 'custom']);
const KEYFRAME_FIELDS = Object.freeze(['time', 'azimuth', 'elevation', 'distance']);
const MAX_AZIMUTH_TRAVEL = 32 * 360;

// Strict check of a custom camera path (JSON text): 2 to 12 keyframes with exactly time (0..1, ascending),
// azimuth, elevation (-90..90) and distance (> 0), at most 32 full turns of total azimuth travel.
function parseTrajectory(text) {
  let data;
  try {
    data = JSON.parse(String(text || ''));
  } catch (_) {
    throw new Error('trajectory: not valid JSON (expected an array of keyframes)');
  }
  if (!Array.isArray(data)) throw new Error('trajectory: expected a JSON array of keyframes');
  if (data.length < 2 || data.length > 12) throw new Error(`trajectory: 2 to 12 keyframes are required (got ${data.length})`);
  let previousTime = -Infinity;
  let previousAzimuth = null;
  let travel = 0;
  const frames = data.map((frame, index) => {
    const at = `trajectory keyframe ${index + 1}`;
    if (!isPlainObject(frame)) throw new Error(`${at}: expected an object`);
    for (const key of Object.keys(frame)) {
      if (!KEYFRAME_FIELDS.includes(key)) throw new Error(`${at}: unknown field ${key}`);
    }
    for (const key of KEYFRAME_FIELDS) {
      if (typeof frame[key] !== 'number' || !Number.isFinite(frame[key])) throw new Error(`${at}: ${key} must be a number`);
    }
    const { time, azimuth, elevation, distance } = frame;
    if (time < 0 || time > 1) throw new Error(`${at}: time must be between 0 and 1`);
    if (time <= previousTime) throw new Error(`${at}: time must be greater than the previous keyframe`);
    if (elevation < -90 || elevation > 90) throw new Error(`${at}: elevation must be between -90 and 90`);
    if (!(distance > 0)) throw new Error(`${at}: distance must be greater than 0`);
    previousTime = time;
    if (previousAzimuth !== null) travel += Math.abs(azimuth - previousAzimuth);
    previousAzimuth = azimuth;
    return { time, azimuth, elevation, distance };
  });
  if (travel > MAX_AZIMUTH_TRAVEL) throw new Error('trajectory: at most 32 full turns (11520 degrees) of azimuth travel are allowed');
  return frames;
}

function trajectoryFor(params) {
  if (params.preset === 'custom') return parseTrajectory(params.trajectory);
  const preset = CAMERA_PRESETS[params.preset];
  if (!preset) throw new Error(`preset: "${params.preset}" is not a valid option`);
  return preset.map((frame) => ({ ...frame }));
}

/* ---------- fal.h3_video ---------- */

function h3VideoEndpoint(params, withImage) {
  const base = params.model === 'turbo' ? 'minimax/h3-max-turbo' : 'minimax/h3-max';
  return `${base}/${withImage ? 'image-to-video' : 'text-to-video'}`;
}

function h3VideoPrice(params) {
  return (params.model === 'turbo' ? PRICES.turbo : PRICES.max)[params.resolution];
}

async function planH3Video(ctx, inputs, params) {
  const prompt = promptOf(inputs, { required: true });
  const first = inputs.first_frame || null;
  const last = inputs.last_frame || null;
  const audio = inputs.audio || null;
  if (audio) {
    const info = await inspectMedia(ctx, audio, 'audio');
    checkSize(info, 'audio', 15 * MB);
    checkDuration(info, 'audio', { min: 2 });
  }
  const withImage = Boolean(first || last);
  const input = withSeed(
    {
      prompt,
      prompt_expansion_mode: params.prompt_expansion,
      resolution: params.resolution,
      duration: params.duration,
      enable_safety_checker: params.safety
    },
    params
  );
  if (!withImage) input.aspect_ratio = params.aspect_ratio; // the image decides the canvas otherwise
  const media = [];
  if (first) media.push(mediaEntry('image_url', ctx, [first]));
  if (last) media.push(mediaEntry('end_image_url', ctx, [last]));
  if (audio) media.push(mediaEntry('target_audio_url', ctx, [audio]));
  const perSecond = h3VideoPrice(params);
  return {
    endpoint: h3VideoEndpoint(params, withImage),
    input,
    media,
    estimateUsd: secondsPrice(perSecond, params.duration),
    pricing: pricingFor(perSecond),
    prompt
  };
}

/* ---------- FLUX.3 Max (fal) ---------- */

async function planFluxMax(ctx, inputs, params, keyframes = false) {
  const images = keyframes ? itemsOf(inputs, 'images') : [inputs.first_frame, inputs.last_frame].filter(Boolean);
  // Validate the complete request before any upload or paid submission.
  const placeholder = (i) => `@@flux_max_image_${i}@@`;
  const plan = fluxMax.plan({ prompt: promptOf(inputs, { required: true }), params,
    ...(keyframes ? { images: images.map((_, i) => placeholder(i)) }
      : { first: inputs.first_frame ? placeholder(0) : null, last: inputs.last_frame ? placeholder(1) : null }) });
  for (const image of images) {
    assetIdsOf(ctx, [image]);
    if (!fluxMax.EXTENSIONS.includes(path.extname(String(image.file || '')).toLowerCase())) {
      throw new Error('image: only PNG, JPEG or WebP images can be sent to FLUX.3 Max');
    }
    const size = (await fsp.stat(assets.assetFilePath(image))).size;
    checkSize({ size }, 'image', fal.MAX_UPLOAD_BYTES);
  }
  plan.media = keyframes ? images.map((image, i) => ({ placeholder: placeholder(i), assetIds: assetIdsOf(ctx, [image]) }))
    : [inputs.first_frame && { placeholder: placeholder(0), assetIds: assetIdsOf(ctx, [inputs.first_frame]) },
      inputs.last_frame && { placeholder: placeholder(1), assetIds: assetIdsOf(ctx, [inputs.last_frame]) }].filter(Boolean);
  return plan;
}

/* ---------- fal.h3_reference ---------- */

const MAX_REF_IMAGES = 9;
const MAX_REF_VIDEOS = 3;
const MAX_REF_AUDIOS = 3;
const MAX_REF_FILES = 12;

// The reference endpoint accepts WAV and MP3, but rejects AAC in containers such as M4A. Keep accepted files untouched;
// a known incompatible codec also catches an AAC file whose name happens to end in .mp3 or .wav. Unknown codec names
// do not change the existing extension-based behavior when a probe cannot identify the stream.
function h3ReferenceNeedsWav(audio, info) {
  return !['.wav', '.mp3'].includes(path.extname(audio.file || '').toLowerCase()) ||
    /^(aac|alac|flac|opus|vorbis|ac3|eac3|wmav[12]|amr_nb|amr_wb)$/.test(info.audioCodec || '');
}

function h3ReferenceFfmpeg(label) {
  const binaries = ffmpeg.binaries();
  if (!binaries.ffmpeg) {
    throw new Error(`${label}: m4a/aac is not accepted as an audio reference; install ffmpeg or connect a WAV or MP3`);
  }
  return binaries;
}

async function h3ReferenceWav(ctx, audio, info, label) {
  if (!h3ReferenceNeedsWav(audio, info)) return audio;
  const binaries = h3ReferenceFfmpeg(label);
  const scratch = await assets.createScratchDir(ctx.sessionId);
  try {
    const output = path.join(scratch, 'reference.wav');
    await ctx.withLocalSlot(() => ffmpeg.runProcess(binaries.ffmpeg, [
      '-y', '-i', assets.assetFilePath(audio), '-map', '0:a:0', '-vn', '-c:a', 'pcm_s16le', output
    ], { timeoutMs: ffmpeg.PROCESS_TIMEOUT_MS, signal: ctx.signal }));
    return await ctx.saveOutputFile({ kind: 'audio', ext: '.wav', sourceFile: output, duration: info.duration });
  } finally {
    await assets.removeScratchDir(scratch).catch(() => {});
  }
}

// Both the run and the plan round the same way. The tolerance avoids turning a measured 7.004 s into an eighth paid
// second. A connected reference without a readable length is unknown, rather than a guess from the duration field.
function h3ReferenceDuration(params, seconds) {
  if (!params.duration_from_audio) return params.duration;
  return Number.isFinite(seconds) && seconds > 0 ? Math.max(5, Math.min(15, Math.ceil(seconds - 0.02))) : null;
}

function h3ReferenceUsd(params, seconds) {
  return secondsPrice(PRICES.max[params.resolution], h3ReferenceDuration(params, seconds));
}

function h3ReferencePlanUsd(params, context) {
  if (!params.duration_from_audio) return h3ReferenceUsd(params);
  const inputs = context?.inputs || {};
  if (context?.connected?.has('audio') && inputs.audio === undefined) return null;
  const mapped = itemsOf(inputs, 'audio');
  // `audio` is mapped per item; `audios` is one shared reference list, so only its first item is Audio 1.
  const first = mapped.length ? mapped : itemsOf(inputs, 'audios').slice(0, 1);
  if (!first.length) {
    if (context?.connected?.has('audio') || context?.connected?.has('audios')) return null;
    return h3ReferenceUsd({ ...params, duration_from_audio: false });
  }
  const prices = first.map((item) => h3ReferenceUsd(params, item?.duration));
  return prices.every((price) => price !== null) ? prices.reduce((sum, price) => sum + price, 0) / prices.length : null;
}

async function planH3Reference(ctx, inputs, params) {
  const prompt = promptOf(inputs, { required: true });
  const images = itemsOf(inputs, 'images');
  const videos = itemsOf(inputs, 'videos');
  const audios = [...itemsOf(inputs, 'audio'), ...itemsOf(inputs, 'audios')];
  const audioLabel = (index) => inputs.audio ? (index === 0 ? 'audio' : `audios[${index}]`) : `audios[${index + 1}]`;
  limitCheck(images, MAX_REF_IMAGES, 'images');
  limitCheck(videos, MAX_REF_VIDEOS, 'videos');
  limitCheck(audios, MAX_REF_AUDIOS, 'audios');
  if (images.length + videos.length + audios.length > MAX_REF_FILES) {
    throw new Error(`images, videos and audios together: at most ${MAX_REF_FILES} files are allowed (got ${images.length + videos.length + audios.length})`);
  }
  const videoInfos = [];
  for (const [index, video] of videos.entries()) {
    const info = await inspectMedia(ctx, video, `videos[${index + 1}]`);
    checkDuration(info, `videos[${index + 1}]`, { min: 2, max: 15 });
    videoInfos.push(info);
  }
  if (totalDuration(videoInfos) > 15) throw new Error(`videos: together at most 15 s are allowed (got ${totalDuration(videoInfos).toFixed(1)} s)`);
  const audioInfos = [];
  for (const [index, audio] of audios.entries()) {
    const info = await inspectMedia(ctx, audio, audioLabel(index), { audioCodec: true });
    checkDuration(info, audioLabel(index), { min: 2, max: 15 });
    audioInfos.push(info);
  }
  if (totalDuration(audioInfos) > 15) throw new Error(`audios: together at most 15 s are allowed (got ${totalDuration(audioInfos).toFixed(1)} s)`);

  for (const [index, audio] of audios.entries()) {
    if (h3ReferenceNeedsWav(audio, audioInfos[index])) h3ReferenceFfmpeg(audioLabel(index));
  }
  const fromAudio = params.duration_from_audio && audios.length > 0;
  const duration = fromAudio ? h3ReferenceDuration(params, audioInfos[0].duration) : params.duration;
  if (duration === null) throw new Error(`${audioLabel(0)}: duration could not be read; connect audio with a known duration or install ffprobe`);
  // Finish all checks before preparing or uploading anything. Saving the conversion as an asset lets the shared fal
  // tool apply its usual ownership and upload checks, and leaves a reusable WAV in the workflow's asset ledger.
  const preparedAudios = [];
  for (const [index, audio] of audios.entries()) {
    preparedAudios.push(await h3ReferenceWav(ctx, audio, audioInfos[index], audioLabel(index)));
  }
  if (fromAudio) ctx.log(`H3 reference duration from Audio 1: ${duration} s`);

  const input = withSeed(
    {
      prompt,
      prompt_expansion_mode: params.prompt_expansion,
      resolution: params.resolution,
      aspect_ratio: params.aspect_ratio,
      duration,
      enable_safety_checker: params.safety
    },
    params
  );
  const media = [];
  if (images.length) media.push(mediaEntry('reference_image_urls', ctx, images, true));
  if (videos.length) media.push(mediaEntry('reference_video_urls', ctx, videos, true));
  if (audios.length) media.push(mediaEntry('reference_audio_urls', ctx, preparedAudios, true));
  const perSecond = PRICES.max[params.resolution];
  return {
    endpoint: 'minimax/h3-max/reference-to-video',
    input,
    media,
    estimateUsd: h3ReferenceUsd(fromAudio ? params : { ...params, duration_from_audio: false }, audioInfos[0]?.duration),
    pricing: pricingFor(perSecond),
    prompt
  };
}

/* ---------- Alibaba HappyWan (Wan 4.0 / Black Falcon) ---------- */

const HAPPY_WAN_MODES = ['video', 'reference', 'edit', 'extend'];
const HAPPY_WAN_KEYWORDS = [...happyWan.ALIASES, 'happy-wan', 'wan', 'wan 4.0', 'alibaba', 'falcon', 'fal', 'video'];

function happyWanUsd(params, outputSeconds, inputSeconds = 0) {
  if (!Number.isFinite(outputSeconds) || outputSeconds <= 0 || !Number.isFinite(inputSeconds)) return null;
  return secondsPrice(happyWan.RATES[params.resolution], outputSeconds + inputSeconds);
}

// Before a free input node has run, the engine has no port value yet. Imported/uploaded
// file params already carry measured duration; use only direct video inputs, never guess a generated output.
function happyWanEstimateItems(context, port) {
  if (context.inputs?.[port]) return itemsOf(context.inputs, port);
  const graph = context.workflow?.graph;
  const edges = graph?.edges?.filter((edge) => edge.to.node === context.nodeId && edge.to.port === port) || [];
  return edges.flatMap((edge) => {
    const node = graph.nodes.find((item) => item.id === edge.from.node);
    if (node?.type === 'input.video' && edge.from.port === 'video') return [node.params?.asset || {}];
    if (node?.type === 'input.media_list' && node.params?.kind === 'video' && edge.from.port === 'items') return node.params.assets || [];
    return [{}]; // connected but unknown
  });
}

// `video` maps a connected list to separate runs; `videos` is one shared reference list.
function happyWanPlanUsd(mode, params, context = {}) {
  const refs = mode === 'video' ? [] : happyWanEstimateItems(context, 'videos');
  if (mode !== 'video' && context.connected?.has('videos') && !refs.length) return null;
  if (refs.some((v) => !Number.isFinite(v.duration) || v.duration <= 0)) return null;
  const refSeconds = refs.reduce((sum, v) => sum + v.duration, 0);
  if (mode !== 'edit' && mode !== 'extend') return happyWanUsd(params, params.duration, refSeconds);
  const sources = happyWanEstimateItems(context, 'video');
  if (!sources.length || sources.some((v) => !Number.isFinite(v.duration) || v.duration <= 0)) return null;
  const prices = sources.map((v) => happyWanUsd(params, mode === 'edit' ? v.duration : params.duration, v.duration + refSeconds));
  return prices.every((v) => v !== null) ? roundUsd(prices.reduce((a, b) => a + b, 0) / prices.length) : null;
}

async function planHappyWan(ctx, inputs, params, mode) {
  const prompt = promptOf(inputs, { required: true, max: 20000 });
  const source = mode === 'edit' || mode === 'extend';
  if (source && !inputs.video) throw new Error('video: connect a source video');
  const images = mode === 'video' ? [inputs.first_frame, inputs.last_frame].filter(Boolean) : itemsOf(inputs, 'images');
  const refs = mode === 'video' ? [] : itemsOf(inputs, 'videos');
  const audios = mode === 'video' ? [] : itemsOf(inputs, 'audios');
  limitCheck(images, mode === 'video' ? 2 : 50, 'images');
  limitCheck(refs, source ? 9 : 10, 'videos');
  limitCheck(audios, 10, 'audios');
  const videos = [...(source ? [inputs.video] : []), ...refs];
  // Finish every input check before conversion, upload or paid submission.
  for (const [i, image] of images.entries()) {
    const info = await inspectMedia(ctx, image, `images[${i + 1}]`);
    checkSize(info, `images[${i + 1}]`, fal.MAX_UPLOAD_BYTES);
  }
  const videoInfos = [];
  for (const [i, video] of videos.entries()) {
    const label = source && i === 0 ? 'video' : `videos[${source ? i : i + 1}]`;
    const info = await inspectMedia(ctx, video, label);
    checkDuration(info, label, { min: 2, max: 45 });
    checkSize(info, label, fal.MAX_UPLOAD_BYTES); // the API takes 100 MB, this app uploads at most 90 MB in one piece
    if (info.fps && (info.fps < 24 || info.fps > 60)) throw new Error(`${label}: must be 24–60 fps (got ${info.fps})`);
    videoInfos.push(info);
  }
  if (totalDuration(videoInfos) > 45) throw new Error('videos: together at most 45 s are allowed (including source video)');
  const audioInfos = [];
  for (const [i, audio] of audios.entries()) {
    const label = `audios[${i + 1}]`;
    const info = await inspectMedia(ctx, audio, label, { audioCodec: true });
    checkDuration(info, label, { min: 2, max: 45 });
    checkSize(info, label, 15 * MB);
    if (h3ReferenceNeedsWav(audio, info)) h3ReferenceFfmpeg(label);
    audioInfos.push(info);
  }
  if (totalDuration(audioInfos) > 45) throw new Error('audios: together at most 45 s are allowed');
  const preparedAudios = [];
  for (const [i, audio] of audios.entries()) {
    const prepared = await h3ReferenceWav(ctx, audio, audioInfos[i], `audios[${i + 1}]`);
    if (prepared !== audio) {
      const info = await inspectMedia(ctx, prepared, `audios[${i + 1}] (WAV)`);
      checkSize(info, `audios[${i + 1}] (WAV)`, 15 * MB);
      checkDuration(info, `audios[${i + 1}] (WAV)`, { min: 2, max: 45 });
    }
    preparedAudios.push(prepared);
  }
  const input = { prompt, resolution: params.resolution, audio: params.audio, enable_safety_checker: params.safety };
  if (mode !== 'edit') input.duration = params.duration;
  if (!source) input.aspect_ratio = params.aspect_ratio;
  const media = [];
  if (mode === 'video') {
    if (inputs.first_frame) media.push(mediaEntry('start_image_url', ctx, [inputs.first_frame]));
    if (inputs.last_frame) media.push(mediaEntry('end_image_url', ctx, [inputs.last_frame]));
  } else {
    if (source) media.push(mediaEntry('video_url', ctx, [inputs.video]));
    if (images.length) media.push(mediaEntry('reference_image_urls', ctx, images, true));
    if (refs.length) media.push(mediaEntry('reference_video_urls', ctx, refs, true));
    if (audios.length) media.push(mediaEntry('reference_audio_urls', ctx, preparedAudios, true));
  }
  const outputSeconds = mode === 'edit' ? videoInfos[0].duration : params.duration;
  const inputSeconds = videoInfos.some((v) => !Number.isFinite(v.duration)) ? null : totalDuration(videoInfos);
  const endpoint = mode === 'video' ? (images.length ? 'image-to-video' : 'text-to-video') : `${mode === 'reference' ? 'reference-to' : mode}-video`;
  return {
    endpoint: `${happyWan.BASE}/${endpoint}`, input, media,
    estimateUsd: happyWanUsd(params, outputSeconds, inputSeconds),
    // The poller otherwise replaces the full estimate with output duration × rate, losing all billed input seconds.
    pricing: pricingFor(PRICES.happyWan[params.resolution], { durationField: null }),
    keepResult: true
  };
}

async function happyWanResult(ctx, outcome) {
  let json = outcome.meta?.resultJson;
  if (typeof json === 'string') { try { json = JSON.parse(json); } catch (_) { json = null; } }
  let duration = [outcome.meta?.duration, json?.duration, json?.video?.duration, outcome.value?.duration]
    .find((v) => Number.isFinite(v) && v > 0);
  if (duration === undefined) duration = (await inspectMedia(ctx, outcome.value, 'result video')).duration;
  if (!Number.isFinite(duration) || duration <= 0) throw new Error('result video: duration could not be read; install ffprobe');
  return { variants: [{ video: outcome.value, duration: numberValue(duration) }], cost: outcome.cost };
}

/* ---------- fal.h3_lipsync ---------- */

// The price of one lip sync clip: per generated second (the video is as long as the audio), 1.2 times above 15 s. The run and
// the plan both use it, so the estimate of the plan is the one the run reports.
function lipsyncUsd(params, seconds) {
  const usd = secondsPrice(PRICES.max[params.resolution], seconds);
  return usd !== null && seconds > PRICES.lipsyncOverSeconds ? roundUsd(usd * PRICES.lipsyncOverMultiplier) : usd;
}

// The price the plan shows, from the audio the node would receive now (context.inputs, filled by the plan only while everything
// before the node is up to date; an upload carries no length). The node runs once per item of a list and the plan multiplies this
// price by the number of runs, so a list gives the mean price per item: the total is then the sum of all items (a rerun that
// reuses some items is priced at the mean for the rest). null = not known (one item without a length makes the sum unknown too).
function lipsyncPlanUsd(params, context) {
  const value = context?.inputs?.audio;
  const items = value && value.type === 'list' && Array.isArray(value.items) ? value.items : value ? [value] : [];
  if (!items.length) return null;
  const prices = items.map((item) => lipsyncUsd(params, Number(item?.duration)));
  return prices.every((price) => price !== null) ? prices.reduce((sum, price) => sum + price, 0) / prices.length : null;
}

async function planH3Lipsync(ctx, inputs, params) {
  const image = inputs.image;
  const audio = inputs.audio;
  if (!image) throw new Error('image: connect a portrait image');
  if (!audio) throw new Error('audio: connect the speech audio');
  const imageInfo = await inspectMedia(ctx, image, 'image');
  checkRatio(imageInfo, 'image', { min: 0.4, max: 2.5 });
  const audioInfo = await inspectMedia(ctx, audio, 'audio');
  checkDuration(audioInfo, 'audio', { min: 5, max: 15 * 60 });
  const input = withSeed(
    {
      resolution: params.resolution,
      enable_transcription: params.transcription,
      enable_safety_checker: params.safety
    },
    params
  );
  const perSecond = PRICES.max[params.resolution];
  return {
    endpoint: 'minimax/h3-max/lip-sync/image-to-video',
    input,
    media: [mediaEntry('image_url', ctx, [image]), mediaEntry('audio_url', ctx, [audio])],
    estimateUsd: lipsyncUsd(params, audioInfo.duration),
    // the result carries the billed duration: it replaces the estimate when it arrives
    pricing: { perSecond, durationField: 'duration', overSeconds: PRICES.lipsyncOverSeconds, overMultiplier: PRICES.lipsyncOverMultiplier },
    prompt: ''
  };
}

/* ---------- fal.h3_camera ---------- */

async function planH3Camera(ctx, inputs, params) {
  const image = inputs.image;
  if (!image) throw new Error('image: connect an image');
  const prompt = promptOf(inputs);
  const trajectory = trajectoryFor(params);
  const input = withSeed(
    {
      prompt_expansion_mode: params.prompt_expansion,
      resolution: params.resolution,
      duration: params.duration,
      camera_trajectory: trajectory,
      enable_safety_checker: params.safety
    },
    params
  );
  if (prompt) input.prompt = prompt; // blank: fal falls back to "only the camera moves"
  const perSecond = PRICES.max[params.resolution];
  return {
    endpoint: 'minimax/h3-max/camera-controls',
    input,
    media: [mediaEntry('image_url', ctx, [image])],
    estimateUsd: secondsPrice(perSecond, params.duration),
    pricing: pricingFor(perSecond),
    prompt
  };
}

/* ---------- fal.h3_extend ---------- */

async function planH3Extend(ctx, inputs, params) {
  const video = inputs.video;
  if (!video) throw new Error('video: connect the video to extend');
  const prompt = promptOf(inputs, { required: true });
  const info = await inspectMedia(ctx, video, 'video');
  checkSize(info, 'video', 50 * MB);
  checkDuration(info, 'video', { min: 1.625, max: 60 });
  checkRatio(info, 'video', { min: 0.4, max: 2.5 });
  const input = withSeed(
    {
      prompt,
      output: params.output,
      enable_prompt_expansion: params.prompt_expansion,
      enable_safety_checker: params.safety,
      resolution: params.resolution,
      aspect_ratio: params.aspect_ratio,
      duration: params.duration
    },
    params
  );
  const perSecond = PRICES.max[params.resolution];
  return {
    endpoint: 'minimax/h3-max/extend-video',
    input,
    media: [mediaEntry('video_url', ctx, [video])],
    estimateUsd: secondsPrice(perSecond, params.duration),
    // the reported duration may include the source clip: only the requested length is billed
    pricing: pricingFor(perSecond, { durationField: null }),
    prompt
  };
}

/* ---------- fal.h3_insert ---------- */

const MIN_TIME = 1.625;

function insertTimeIssues(params) {
  const issues = [];
  if (params.start_time < MIN_TIME || params.start_time > 60) issues.push('start_time: must be between 1.625 and 60 seconds');
  if (params.resume_time <= MIN_TIME || params.resume_time > 60) issues.push('resume_time: must be greater than 1.625 and at most 60 seconds');
  if (params.resume_time < params.start_time) issues.push('resume_time: must not be before start_time');
  return issues;
}

async function planH3Insert(ctx, inputs, params) {
  const video = inputs.video;
  if (!video) throw new Error('video: connect the video to insert a scene into');
  const prompt = promptOf(inputs);
  const images = itemsOf(inputs, 'images');
  const videos = itemsOf(inputs, 'videos');
  limitCheck(images, MAX_REF_IMAGES, 'images');
  limitCheck(videos, MAX_REF_VIDEOS, 'videos');
  const issues = insertTimeIssues(params);
  if (issues.length) throw new Error(issues[0]);
  const info = await inspectMedia(ctx, video, 'video');
  checkDuration(info, 'video', { min: MIN_TIME, max: 60 });
  if (info.duration !== null && params.start_time >= info.duration) {
    throw new Error(`start_time: must be inside the video (it is ${info.duration.toFixed(2)} s long)`);
  }
  if (info.duration !== null && params.resume_time > info.duration + 0.05) {
    throw new Error(`resume_time: must not be after the end of the video (${info.duration.toFixed(2)} s)`);
  }
  const input = withSeed(
    {
      start_time: params.start_time,
      resume_time: params.resume_time,
      duration: params.duration,
      resolution: params.resolution,
      color_match: params.color_match,
      enable_prompt_expansion: params.prompt_expansion
    },
    params
  );
  if (prompt) input.prompt = prompt;
  const media = [mediaEntry('video_url', ctx, [video])];
  if (images.length) media.push(mediaEntry('reference_image_urls', ctx, images, true));
  if (videos.length) media.push(mediaEntry('reference_video_urls', ctx, videos, true));
  const perSecond = PRICES.insert[params.resolution];
  return {
    endpoint: 'minimax/h3-max/insert-video',
    input,
    media,
    // only the newly generated scene is billed
    estimateUsd: secondsPrice(perSecond, params.duration),
    pricing: pricingFor(perSecond, { durationField: 'injected_duration' }),
    prompt
  };
}

/* ---------- fal.h3_3d ---------- */

const MAX_3D_IMAGES = 8;

async function planH33d(ctx, inputs, params) {
  const video = inputs.video;
  if (!video) throw new Error('video: connect the Blender video');
  const prompt = promptOf(inputs, { max: MAX_3D_PROMPT });
  const images = itemsOf(inputs, 'images');
  limitCheck(images, MAX_3D_IMAGES, 'images');
  const info = await inspectMedia(ctx, video, 'video');
  checkDuration(info, 'video', { max: 15 });
  const input = { resolution: params.resolution, max_generated_reference_images: params.max_generated_reference_images };
  if (prompt) input.prompt = prompt;
  const media = [mediaEntry('video_url', ctx, [video])];
  if (images.length) media.push(mediaEntry('reference_image_urls', ctx, images, true));
  // the duration comes from the video (minimum 5 s billed); the result reports none
  const billed = info.duration === null ? null : Math.max(5, info.duration);
  return {
    endpoint: 'minimax/h3-max/3d-to-video',
    input,
    media,
    estimateUsd: secondsPrice(PRICES.max[params.resolution], billed),
    pricing: null,
    prompt
  };
}

/* ---------- fal.h3_style ---------- */

const STYLES = Object.freeze(['vhs', 'retro-toon-70s', 'low-poly', 'hand-drawn', '16bit-pixel']);

async function planH3Style(ctx, inputs, params) {
  const prompt = promptOf(inputs, { required: true, max: MAX_STYLE_PROMPT });
  if (!STYLES.includes(params.style)) throw new Error(`style: "${params.style}" is not a valid option`);
  const first = inputs.first_frame || null;
  const input = withSeed({ prompt, duration: params.duration }, params);
  if (params.style === 'vhs') input.damage_level = params.damage_level;
  if (!first) input.aspect_ratio = params.aspect_ratio; // ignored by fal when an image is given
  const media = first ? [mediaEntry('image_url', ctx, [first])] : [];
  return {
    endpoint: `minimax/h3-max/styles/${params.style}`,
    input,
    media,
    estimateUsd: secondsPrice(PRICES.style, params.duration),
    pricing: pricingFor(PRICES.style),
    prompt
  };
}

/* ---------- fal.remove_background ---------- */

// One image in, one PNG with an alpha channel out (output.image of the endpoint, content type image/png). Only the raster
// formats fal takes as an image (the tool refuses everything else when it uploads).
const REMOVE_BACKGROUND_EXTENSIONS = Object.freeze(['.png', '.jpg', '.jpeg', '.webp']);

// One image in, one image out, a flat price: the plan of fal.remove_background and fal.depth_map (`spec`: { endpoint, usd }).
async function planSingleImage(ctx, inputs, spec) {
  const image = inputs.image;
  if (!image) throw new Error('image: connect an image');
  assetIdsOf(ctx, [image]); // only assets of this workflow's session
  const ext = path.extname(String(image.file || '')).toLowerCase();
  if (!REMOVE_BACKGROUND_EXTENSIONS.includes(ext)) {
    throw new Error(`image: only PNG, JPEG or WebP images can be sent to fal.ai (got ${ext || 'a file without extension'})`);
  }
  let size;
  try {
    size = (await fsp.stat(assets.assetFilePath(image))).size;
  } catch (_) {
    throw new Error('image: the file is missing');
  }
  checkSize({ size }, 'image', fal.MAX_UPLOAD_BYTES);
  return {
    endpoint: spec.endpoint,
    input: {},
    media: [mediaEntry('image_url', ctx, [image])],
    kind: 'image',
    estimateUsd: spec.usd,
    pricing: null
  };
}

const planRemoveBackground = (ctx, inputs) => planSingleImage(ctx, inputs, PRICES.removeBackground);
const planDepthMap = (ctx, inputs) => planSingleImage(ctx, inputs, PRICES.depthMap);

/* ---------- fal.image_to_3d ---------- */

// One front image (plus up to three more views) in, a GLB model and a preview image of it out: the render of the provider,
// else one the app draws from the GLB (lib/glb-preview.js).
// Four models through fal.ai; what differs between them is kept in this table: the endpoint, how many views and in which
// order, which options exist, the range of the face count and what the model takes as an input image.
//   views        how many views besides the front image the model takes (left, back, right)
//   ordered      the views have to be connected from the left without a gap (Tripo: its image list is front, left, back, right)
//   faces        range of the face count, null = the option does not exist
//   formats      file types of the input image; maxBytes / pixels: the limits the provider names (null = none named)
//   pbr, detail  the options exist (Tripo "detailed" sets geometry and texture quality)
//   seed         the endpoint takes a seed; object: the model needs the name of the object (SAM 3D)
//   preview      the provider renders a preview image (Tripo rendered_image, Hunyuan and Meshy thumbnail); SAM 3D delivers none,
//                and where a provider render cannot be fetched either, the poller renders the preview from the GLB
const MB_BYTES = 1024 * 1024;
const VIEW_PORTS = Object.freeze(['left', 'back', 'right']);
const DEFAULT_IMAGE3D_MODEL = 'tripo_h31';
const IMAGE3D_MODELS = Object.freeze({
  tripo_h31: Object.freeze({
    id: 'tripo_h31',
    name: 'Tripo H3.1',
    strength: 'allround',
    views: 3,
    ordered: true,
    faces: Object.freeze({ min: 1000, max: 2000000 }),
    formats: Object.freeze(['.png', '.jpg', '.jpeg', '.webp']),
    maxBytes: null,
    pixels: null,
    pbr: true,
    detail: true,
    seed: true,
    object: false,
    preview: true
  }),
  hunyuan_pro31: Object.freeze({
    id: 'hunyuan_pro31',
    name: 'Hunyuan 3D Pro 3.1',
    strength: 'detail',
    views: 3,
    ordered: false,
    faces: Object.freeze({ min: 40000, max: 1500000 }),
    formats: Object.freeze(['.png', '.jpg', '.jpeg', '.webp']),
    maxBytes: 8 * MB_BYTES, // "Resolution: 128-5000px, max 8MB, formats: JPG/PNG/WEBP" (input_image_url of the schema)
    pixels: Object.freeze({ min: 128, max: 5000 }),
    pbr: true,
    detail: false,
    seed: false,
    object: false,
    preview: true
  }),
  meshy_71: Object.freeze({
    id: 'meshy_71',
    name: 'Meshy 7.1',
    strength: 'clean',
    views: 3,
    ordered: false,
    faces: Object.freeze({ min: 100, max: 300000 }),
    formats: Object.freeze(['.png', '.jpg', '.jpeg']), // "Supports .jpg, .jpeg, .png" - WebP is not listed
    maxBytes: 20 * MB_BYTES,
    pixels: null,
    pbr: true,
    detail: false,
    seed: false,
    object: false,
    preview: true
  }),
  sam3d_objects: Object.freeze({
    id: 'sam3d_objects',
    name: 'SAM 3D Objects',
    strength: 'scene',
    experimental: true,
    views: 0,
    ordered: false,
    faces: null,
    formats: Object.freeze(['.png', '.jpg', '.jpeg', '.webp']),
    maxBytes: null,
    pixels: null,
    pbr: false,
    detail: false,
    seed: true,
    object: true,
    preview: false
  })
});
const IMAGE3D_MODEL_IDS = Object.freeze(Object.keys(IMAGE3D_MODELS));
const FORMAT_NAMES = Object.freeze({ '.png': 'PNG', '.jpg': 'JPEG', '.jpeg': 'JPEG', '.webp': 'WebP' });
const MAX_OBJECT_NAME = 200;

// An error with a stable code that the interface shows in its own language (nodes.issue.<code>, with `data` filling the
// placeholders). The codes have no digits: the engine only passes on codes of the form ABC_DEF.
function meshError(code, message, data) {
  const err = new Error(message);
  err.code = code;
  if (data) err.data = data;
  return err;
}

function formatsText(model) {
  return [...new Set(model.formats.map((ext) => FORMAT_NAMES[ext]))].join(', ');
}

function flag(value, fallback) {
  return value === undefined || value === null ? fallback : value === true || value === 'true';
}

function ownFaceCount(params) {
  return params.face_count === null || params.face_count === undefined || params.face_count === '' ? null : Number(params.face_count);
}

// What the options of the node mean for one model, after the rules between them: PBR needs a texture, a model without the
// option never gets it. The one place the request and the estimate both read.
function image3dSettings(model, params) {
  const textured = flag(params.texture, true);
  return {
    textured,
    pbr: Boolean(model.pbr && textured && flag(params.pbr, false)),
    detailed: Boolean(model.detail && params.detail === 'detailed'),
    faces: model.faces ? ownFaceCount(params) : null,
    seed: model.seed && params.seed !== null && params.seed !== undefined && params.seed !== '' ? Number(params.seed) : null,
    object: model.object ? String(params.object ?? '').trim() : ''
  };
}

// List price of one generation (USD) for these options, or null where it cannot be known: an unknown model, and Hunyuan
// while it is not known whether views are connected (they add a surcharge). `views` is the number of connected views.
function image3dEstimate(params, views) {
  const model = IMAGE3D_MODELS[params.model];
  if (!model) return null;
  const set = image3dSettings(model, params);
  const price = PRICES.image3d;
  if (model.id === 'tripo_h31') {
    const base = set.textured ? (set.detailed ? price.tripo.hdTexture : price.tripo.texture) : price.tripo.noTexture;
    return roundUsd(base + (set.detailed ? price.tripo.detailedGeometry : 0));
  }
  if (model.id === 'hunyuan_pro31') {
    if (!Number.isFinite(views)) return null;
    return roundUsd(price.hunyuan.base + (set.pbr ? price.hunyuan.pbr : 0) + (views > 0 ? price.hunyuan.extraViews : 0) + (set.faces !== null ? price.hunyuan.ownFaceCount : 0));
  }
  if (model.id === 'meshy_71') return set.textured ? price.meshy.texture : price.meshy.noTexture;
  if (model.id === 'sam3d_objects') return price.sam3d.perUnit;
  return null;
}

// What the chosen model takes at the three optional views (registry `limitBy` / limitsFor). {} while the model is not known.
function image3dLimits(params) {
  const model = IMAGE3D_MODELS[String(params.model || '')];
  if (!model) return {};
  const out = {};
  for (const id of VIEW_PORTS) out[id] = { max: model.views > 0 ? 1 : 0, roles: [], required: false, subject: model.name };
  return out;
}

// The entries of the model list in the node view (GET /api/nodes/options/image-to-3d-models): what each model takes (the
// views as capabilities `left`, `back`, `right` with { max }), what a generation costs (`fromUsd` with the default options and
// no extra view, `minUsd` without texture) and what it is good at (`strength`, a key the page translates).
function image3dOptions() {
  return IMAGE3D_MODEL_IDS.map((id) => {
    const model = IMAGE3D_MODELS[id];
    const base = { model: id, texture: true, pbr: false, detail: 'standard', face_count: null };
    const entry = { value: id, label: model.name, strength: model.strength, views: model.views };
    for (const view of VIEW_PORTS) entry[view] = { max: model.views > 0 ? 1 : 0 };
    const from = image3dEstimate(base, 0);
    const min = image3dEstimate({ ...base, texture: false }, 0);
    if (from !== null) entry.fromUsd = from;
    if (min !== null) entry.minUsd = min;
    if (model.experimental) entry.experimental = true;
    return entry;
  });
}

// The rules between the connections and the options of one model, as issues { code, port?, data?, message }. `counts`:
// how many images are connected at left, back and right. One list for the check before the run (validate) and the run.
function image3dIssues(params, counts) {
  const model = IMAGE3D_MODELS[params.model];
  if (!model) return [{ code: 'invalid_param', message: `model: "${params.model}" is not a valid option` }];
  const issues = [];
  const data = { model: model.name };
  const connected = VIEW_PORTS.filter((id) => counts[id] > 0);
  for (const id of VIEW_PORTS) {
    if (counts[id] > 1) issues.push({ code: 'invalid', port: id, message: `${id}: at most 1 image is allowed` });
  }
  if (model.views === 0) {
    for (const id of connected) issues.push({ code: 'MESH_VIEW_UNSUPPORTED', port: id, data, message: `Model ${model.name} takes no additional views (${id})` });
  } else if (model.ordered) {
    // Tripo reads its views as a list in the order left, back, right: a view after a gap would end up in the wrong place
    const gap = VIEW_PORTS.find((id, index) => !(counts[id] > 0) && VIEW_PORTS.slice(index + 1).some((later) => counts[later] > 0));
    if (gap) issues.push({ code: 'MESH_VIEW_GAP', port: gap, data, message: `Model ${model.name} needs the views in the order left, back, right without a gap: connect ${gap} first` });
  }
  const set = image3dSettings(model, params);
  if (model.object && !set.object) {
    issues.push({ code: 'MESH_OBJECT_REQUIRED', data, message: 'object: name the object that is to become a 3D model (for example "chair")' });
  } else if (set.object && [...set.object].length > MAX_OBJECT_NAME) {
    issues.push({ code: 'invalid_param', message: `object: at most ${MAX_OBJECT_NAME} characters are allowed` });
  }
  if (model.faces && set.faces !== null && (!Number.isInteger(set.faces) || set.faces < model.faces.min || set.faces > model.faces.max)) {
    issues.push({ code: 'MESH_FACES_RANGE', data: { ...data, min: model.faces.min, max: model.faces.max }, message: `face_count: ${model.name} takes ${model.faces.min} to ${model.faces.max} faces` });
  }
  return issues;
}

// Format, size and pixels of one input image against what the model names (before anything is uploaded).
async function checkImage3dInput(ctx, model, value, label) {
  const info = await inspectMedia(ctx, value, label);
  const ext = path.extname(String(value.file || '')).toLowerCase();
  const data = { model: model.name };
  if (!model.formats.includes(ext)) {
    throw meshError('MESH_IMAGE_FORMAT', `${label}: ${model.name} takes ${formatsText(model)} images (got ${ext || 'a file without extension'})`, { ...data, formats: formatsText(model) });
  }
  checkSize(info, label, fal.MAX_UPLOAD_BYTES);
  if (model.maxBytes && info.size > model.maxBytes) {
    throw meshError('MESH_IMAGE_SIZE', `${label}: ${model.name} takes images up to ${Math.round(model.maxBytes / MB)} MB (got ${(info.size / MB).toFixed(1)} MB)`, { ...data, max: Math.round(model.maxBytes / MB) });
  }
  if (model.pixels && info.width && info.height) {
    const longest = Math.max(info.width, info.height);
    const shortest = Math.min(info.width, info.height);
    if (shortest < model.pixels.min || longest > model.pixels.max) {
      throw meshError(
        'MESH_IMAGE_PIXELS',
        `${label}: ${model.name} takes images of ${model.pixels.min} to ${model.pixels.max} pixels per side (got ${info.width} x ${info.height})`,
        { ...data, min: model.pixels.min, max: model.pixels.max, width: info.width, height: info.height }
      );
    }
  }
  return info;
}

async function planImageTo3d(ctx, inputs, params) {
  const model = IMAGE3D_MODELS[params.model];
  if (!model) throw new Error(`model: "${params.model}" is not a valid option`);
  const front = inputs.image;
  if (!front) throw new Error('image: connect the front view');
  const views = {};
  for (const id of VIEW_PORTS) {
    const items = itemsOf(inputs, id);
    limitCheck(items, 1, id);
    if (items.length) views[id] = items[0];
  }
  const counts = Object.fromEntries(VIEW_PORTS.map((id) => [id, views[id] ? 1 : 0]));
  const problem = image3dIssues(params, counts)[0];
  if (problem) throw meshError(problem.code, problem.message, problem.data);
  const set = image3dSettings(model, params);

  await checkImage3dInput(ctx, model, front, 'image');
  for (const id of VIEW_PORTS) {
    if (views[id]) await checkImage3dInput(ctx, model, views[id], id);
  }

  const connectedViews = VIEW_PORTS.filter((id) => views[id]);
  let endpoint;
  let input;
  let media;
  if (model.id === 'tripo_h31') {
    // The price depends on texture, PBR and both qualities and the endpoint's own defaults are texture and PBR ON: all of it
    // is sent, also when it is switched off (pbr true would also switch the texture on). quad is never wanted (it can return an FBX).
    input = {
      texture: set.textured,
      pbr: set.pbr,
      texture_quality: set.textured && set.detailed ? 'detailed' : 'standard',
      geometry_quality: set.detailed ? 'detailed' : 'standard',
      quad: false
    };
    if (set.faces !== null) input.face_limit = set.faces;
    if (set.seed !== null) {
      input.model_seed = set.seed;
      input.texture_seed = set.seed;
    }
    if (connectedViews.length) {
      // image_urls = [front, left, back, right], no gap (checked above)
      endpoint = PRICES.image3d.tripo.multiviewEndpoint;
      media = [mediaEntry('image_urls', ctx, [front, ...connectedViews.map((id) => views[id])], true)];
    } else {
      endpoint = PRICES.image3d.tripo.endpoint;
      media = [mediaEntry('image_url', ctx, [front])];
    }
  } else if (model.id === 'hunyuan_pro31') {
    endpoint = PRICES.image3d.hunyuan.endpoint;
    // generate_type Geometry is the untextured model; enable_pbr is ignored there, yet sent as false. face_count only when
    // the person set one (the endpoint's own 500 000 is the default and a chosen number costs extra).
    input = { generate_type: set.textured ? 'Normal' : 'Geometry', enable_pbr: set.pbr };
    if (set.faces !== null) input.face_count = set.faces;
    media = [mediaEntry('input_image_url', ctx, [front])];
    for (const id of connectedViews) media.push(mediaEntry(`${id}_image_url`, ctx, [views[id]]));
  } else if (model.id === 'meshy_71') {
    endpoint = PRICES.image3d.meshy.endpoint;
    // rigging and animation cost extra and make no GLB of the model itself: sent switched off
    input = { should_texture: set.textured, enable_pbr: set.pbr, enable_rigging: false, enable_animation: false };
    if (set.faces !== null) input.target_polycount = set.faces;
    media = [mediaEntry('image_urls', ctx, [front, ...connectedViews.map((id) => views[id])], true)];
  } else {
    endpoint = PRICES.image3d.sam3d.endpoint;
    // the endpoint's own default prompt is "car": the object is always sent. export_textured_glb: a baked texture instead of
    // vertex colours. Points, boxes and masks are not used.
    input = { prompt: set.object, export_textured_glb: set.textured };
    if (set.seed !== null) input.seed = set.seed;
    media = [mediaEntry('image_url', ctx, [front])];
  }
  return {
    endpoint,
    input,
    media,
    kind: 'model3d',
    estimateUsd: image3dEstimate(params, connectedViews.length),
    pricing: null,
    prompt: set.object
  };
}

/* ---------- fal.video_segment ---------- */

// SAM 3 on video (fal-ai/sam-3/video): the objects named in `prompt` (commas for several) are found and followed through the
// video. What the endpoint delivers (paid mini test on 2026-10-03: a 2 s clip of 1280 x 720 at 24 fps, `prompt: "person"`):
//   apply_mask false                   a black and white mask, the object white (MP4 or WebM)
//   apply_mask true, X264 (.mp4)       the object on black, no alpha
//   apply_mask true, VP9 (.webm)       a real cutout: VP9 with an alpha channel
// The three outputs of the node are exactly these. The result `video` comes as application/octet-stream under the name
// output.mp4 / output.webm; the poller names the stored file by its first bytes (lib/poller.js videoExtensionOf). point_prompts
// and box_prompts are not used, nor the deprecated text_prompt.
const SEGMENT_OUTPUTS = Object.freeze({
  cutout: Object.freeze({ apply_mask: true, video_output_type: 'VP9 (.webm)' }),
  mask: Object.freeze({ apply_mask: false, video_output_type: 'X264 (.mp4)' }),
  cutout_black: Object.freeze({ apply_mask: true, video_output_type: 'X264 (.mp4)' })
});
const SEGMENT_OUTPUT_IDS = Object.freeze(Object.keys(SEGMENT_OUTPUTS));
const SEGMENT_SECONDS = Object.freeze({ min: 1, max: 60, default: 10 });
const SEGMENT_THRESHOLD = Object.freeze({ min: 0.1, max: 0.9, default: 0.5 });
const MAX_SEGMENT_OBJECT = 200;

// An error with a stable code that the interface shows in its own language (nodes.issue.<code>).
function segmentError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

// What is sent as the prompt: the names between the commas, trimmed, no empty one ("person ,, cloth," -> "person, cloth").
function segmentObject(value) {
  return String(value ?? '')
    .split(/[,，]/)
    .map((item) => item.trim().replace(/\s+/g, ' '))
    .filter(Boolean)
    .join(', ');
}

// The rules of the options, as issues { code, message }. One list for the check before the run (validate, which sees the params
// after the registry clamped the numbers) and for the run itself, which may be handed raw values.
function segmentIssues(params) {
  const issues = [];
  const object = segmentObject(params.object);
  if (!object) {
    issues.push({ code: 'SEGMENT_OBJECT_REQUIRED', message: 'object: name the object that is cut out of the video (for example "person", several with commas)' });
  } else if ([...object].length > MAX_SEGMENT_OBJECT) {
    issues.push({ code: 'invalid_param', message: `object: at most ${MAX_SEGMENT_OBJECT} characters are allowed` });
  }
  if (!Object.prototype.hasOwnProperty.call(SEGMENT_OUTPUTS, params.output)) {
    issues.push({ code: 'invalid_param', message: `output: "${params.output}" is not a valid option` });
  }
  const seconds = params.max_seconds;
  if (typeof seconds !== 'number' || !Number.isInteger(seconds) || seconds < SEGMENT_SECONDS.min || seconds > SEGMENT_SECONDS.max) {
    issues.push({ code: 'invalid_param', message: `max_seconds: a whole number from ${SEGMENT_SECONDS.min} to ${SEGMENT_SECONDS.max} is required` });
  }
  const threshold = params.threshold;
  if (typeof threshold !== 'number' || !Number.isFinite(threshold) || threshold < SEGMENT_THRESHOLD.min || threshold > SEGMENT_THRESHOLD.max) {
    issues.push({ code: 'invalid_param', message: `threshold: a number from ${SEGMENT_THRESHOLD.min} to ${SEGMENT_THRESHOLD.max} is required` });
  }
  return issues;
}

// The price of the job: a started block of 16 frames of the video that is sent counts as a whole.
function segmentUsd(frames) {
  const price = PRICES.videoSegment;
  return roundUsd(Math.ceil(frames / price.framesPerBlock) * price.usdPerBlock);
}

// Seconds of the connected video when the plan knows them: the value the node would receive now (context.inputs, which the plan
// fills only while everything before the node is up to date), the longest one of a list. null = not known. An earlier result of
// a node that is about to run again is not taken for it: the new video may be longer.
function knownSegmentSeconds(context) {
  const value = context?.inputs?.video;
  const items = value && value.type === 'list' && Array.isArray(value.items) ? value.items : value ? [value] : [];
  if (!items.length) return null;
  const seconds = items.map((item) => Number(item?.duration));
  return seconds.every((item) => Number.isFinite(item) && item > 0) ? Math.max(...seconds) : null;
}

// The price the plan shows: an upper bound. At most the first max_seconds of the video are used, at most 30 frames per second;
// the length of the connected video replaces max_seconds where the plan knows it and it is shorter.
function segmentBound(params, context) {
  const limit = params.max_seconds;
  if (typeof limit !== 'number' || !Number.isFinite(limit) || limit <= 0) return null;
  const known = knownSegmentSeconds(context);
  const seconds = known === null ? limit : Math.min(known, limit);
  // the epsilon keeps a product such as 4.8 x 30 = 144.00000000000003 from counting a frame more
  return segmentUsd(Math.max(1, Math.ceil(seconds * videoPrep.MAX_FPS - 1e-9)));
}

// Whether `file` lies in a scratch folder (assets.createScratchDir) of this session: <asset dir>/<.nodes-...>/<name>.
function inScratchFolder(sessionId, file) {
  const parts = path.relative(path.resolve(store.sessionAssetDir(sessionId)), path.resolve(file)).split(path.sep);
  return parts.length === 2 && parts[0].startsWith(assets.SCRATCH_PREFIX) && parts[1] !== '' && !parts.includes('..');
}

// Uploads the prepared video. It is no ledger asset (it would show up in the asset list of the workflow), so fal_generate cannot
// take it by its id; the node uploads it itself, before the tool runs, and hands over the address in input.video_url. What the
// tool checks for an upload is checked here as well: the run is not cancelled, the key is set, the file is a regular file (no
// link) in a scratch folder of THIS session that the node made itself (never a path from a parameter), its type is one the tool
// uploads (tools.FAL_UPLOAD_MIME) and it fits the size limit (lib/fal.js repeats that and keeps every address out of its messages).
async function uploadPrepared(ctx, file, fileName = videoPrep.PREPARED_FILE) {
  if (ctx.signal?.aborted) throw fal.abortError();
  if (!fal.hasKey()) throw new Error(fal.MISSING_KEY_MESSAGE);
  if (!inScratchFolder(ctx.sessionId, file)) throw new Error('video: the prepared file is not in the scratch folder of this workflow');
  const ext = path.extname(file).toLowerCase();
  if (!Object.prototype.hasOwnProperty.call(tools.FAL_UPLOAD_MIME, ext)) throw new Error(`video: ${ext || 'a file without extension'} cannot be uploaded to fal.ai`);
  const stat = await fsp.lstat(file).catch(() => null);
  if (!stat || !stat.isFile()) throw new Error('video: the prepared file is missing');
  checkSize({ size: stat.size }, 'video', fal.MAX_UPLOAD_BYTES);
  const uploaded = await fal.uploadFile(file, { contentType: tools.FAL_UPLOAD_MIME[ext], fileName, signal: ctx.signal });
  return uploaded.url;
}

// Everything is checked and prepared before anything is paid; the upload is free, the job is queued by the tool afterwards.
//   1. the options, the connection (a video of THIS workflow), ffmpeg and the key
//   2. the video is made fit (lib/nodes/video-prep.js): the first max_seconds, at most 30 frames per second, at most 1920 pixels,
//      H.264 without sound - or left as it is when it fits already - and its frames are counted exactly
//   3. the price is that count: a block of 16 frames, rounded up (this is what is booked)
//   4. the upload: a video that was left as it is goes through the tool like every asset; a prepared one is uploaded here
async function planVideoSegment(ctx, inputs, params) {
  const problem = segmentIssues(params)[0];
  if (problem) throw segmentError(problem.code, problem.message);
  const video = inputs.video;
  if (!video) throw new Error('video: connect the video to segment');
  assetIdsOf(ctx, [video]); // only assets of this workflow's session
  const file = assets.assetFilePath(video);
  let size;
  try {
    size = (await fsp.stat(file)).size;
  } catch (_) {
    throw new Error('video: the file is missing');
  }
  const binaries = ffmpeg.binaries();
  if (!binaries.available) {
    throw segmentError('SEGMENT_FFMPEG_MISSING', 'ffmpeg and ffprobe are needed to prepare the video, but were not found. Nothing was uploaded or charged.');
  }
  if (!fal.hasKey()) throw new Error(fal.MISSING_KEY_MESSAGE);
  if (ctx.signal?.aborted) throw fal.abortError();

  const object = segmentObject(params.object);
  const output = SEGMENT_OUTPUTS[params.output];
  let url = null;
  let prepared;
  const scratch = await assets.createScratchDir(ctx.sessionId);
  try {
    prepared = await ctx.withLocalSlot(() =>
      videoPrep.prepareVideo({
        file,
        extension: path.extname(String(video.file || '')).toLowerCase(),
        size,
        scratch,
        maxSeconds: params.max_seconds,
        maxBytes: fal.MAX_UPLOAD_BYTES,
        signal: ctx.signal,
        binaries
      })
    );
    // never more frames than the options allow, whatever the preparation did (the price is that count)
    if (prepared.frames > videoPrep.frameLimit(params.max_seconds)) {
      throw new Error(`video: the prepared video has ${prepared.frames} frames, more than ${params.max_seconds} s at ${videoPrep.MAX_FPS} frames per second allow. Nothing was uploaded or charged.`);
    }
    checkSize({ size: prepared.bytes }, 'video', fal.MAX_UPLOAD_BYTES);
    ctx.log(prepared.unchanged ? `Video is sent as it is: ${prepared.frames} frames` : `Video prepared (${prepared.reasons.join(', ')}): ${prepared.frames} frames`);
    if (!prepared.unchanged) url = await uploadPrepared(ctx, prepared.file);
  } finally {
    await assets.removeScratchDir(scratch).catch(() => {});
  }

  const input = { prompt: object, apply_mask: output.apply_mask, video_output_type: output.video_output_type, detection_threshold: params.threshold };
  const media = [];
  if (url) input.video_url = url;
  else media.push(mediaEntry('video_url', ctx, [video]));
  return {
    endpoint: PRICES.videoSegment.endpoint,
    input,
    media,
    kind: 'video',
    estimateUsd: segmentUsd(prepared.frames),
    pricing: null,
    prepared: { unchanged: prepared.unchanged, reasons: prepared.reasons, frames: prepared.frames }
  };
}

/* ---------- fal.video_edit ---------- */

// Edits an existing video with five models. The result is as long as the video that is sent; the price is per second of it.
//   kling_o3      the video, a prompt and up to 4 references: "elements" (people or objects, @Element1 ...) or "style" images
//                 (@Image1 ...); the video is @Video1. 3 to 15 s, MP4 or MOV, 720 to 3840 px on both sides, 200 MB.
//   wan_replace   replaces the main person of the video by the person of ONE image; no prompt.
//   gemini_omni   changes the video by a text instruction alone, no images; at most 10 s.
//   runway_aleph  Runway Aleph 2.0 through OpenRouter (not fal): the video and a text instruction, no images yet. Everything the app
//                 assumes about it is in lib/nodes/aleph-edit.js ("per live test").
//   flux_video_edit  FLUX Video Edit through OpenRouter (not fal): the video and a text instruction, never images (the model takes none).
//                 Everything the app knows or assumes about it is in lib/nodes/flux-video-edit.js (FACTS, with the live test of 2026-10-08;
//                 ASSUMPTIONS, "per live test" where nothing was tried).
// Everything that can be known without a charge is checked first (the number of images, the prompt, the length, size, format
// and resolution of the video, the size of the images): a refusal names the node that fixes it. `cut_to_limit` cuts a video that
// is too long to the limit of the model before it is sent (the first seconds, with its sound). `in_parts` (WP41) edits a video that is
// too long in parts of nearly equal length instead (lib/nodes/video-edit-parts.js) and wins over `cut_to_limit`.
const EDIT_MODEL_IDS = Object.freeze(['kling_o3', 'wan_replace', 'gemini_omni', 'runway_aleph', 'flux_video_edit']);
const EDIT_QUALITIES = Object.freeze(['standard', 'pro', '4k']);
const EDIT_IMAGE_ROLES = Object.freeze(['elements', 'style']);
const GEMINI_RESOLUTIONS = Object.freeze(['360p', '720p', '1080p', '4k']);
const WAN_RESOLUTIONS = Object.freeze(['480p', '580p', '720p']);
const EDIT_MODELS = Object.freeze({
  kling_o3: Object.freeze({
    name: 'Kling O3',
    prompt: true,
    maxImages: 4,
    minSeconds: 3,
    maxSeconds: 15,
    formats: Object.freeze(['.mp4', '.mov']),
    minEdge: 720,
    maxEdge: 3840,
    maxBytes: 200 * MB
  }),
  wan_replace: Object.freeze({ name: 'Wan Replace', prompt: false, minImages: 1, maxImages: 1 }),
  gemini_omni: Object.freeze({ name: 'Gemini Omni', prompt: true, maxImages: 0, minSeconds: 1, maxSeconds: 10 }),
  // the limits are ASSUMPTIONS (the length is confirmed up to 8 s, the rest is per live test), see lib/nodes/aleph-edit.js
  runway_aleph: Object.freeze({ name: alephEdit.NAME, prompt: true, openrouter: true, ...alephEdit.LIMITS }),
  // the limits are ASSUMPTIONS (the figures of the maker; the live test of 2026-10-08 sent a clip of 3 s, no edge was tried), see lib/nodes/flux-video-edit.js
  flux_video_edit: Object.freeze({ name: fluxEdit.NAME, prompt: true, openrouter: true, ...fluxEdit.LIMITS })
});
// The models that run through OpenRouter and not through fal: the option of the node -> the file that knows the model (name, request, limits,
// price) and its entry in PRICES.videoEdit. What is the same for all of them is asked of this table, not of the name of a model.
const OPENROUTER_EDIT = Object.freeze({
  runway_aleph: Object.freeze({ spec: alephEdit, prices: PRICES.videoEdit.aleph }),
  flux_video_edit: Object.freeze({ spec: fluxEdit, prices: PRICES.videoEdit.flux })
});
const openrouterEdit = (modelId) => (Object.prototype.hasOwnProperty.call(OPENROUTER_EDIT, modelId) ? OPENROUTER_EDIT[modelId] : null);
// The models that show an option of the node (showIf): those that take a prompt, and those with a longest video to cut to or to edit in
// parts (partsWanted). Wan Replace is neither.
const EDIT_PROMPT_MODELS = Object.freeze(EDIT_MODEL_IDS.filter((id) => EDIT_MODELS[id].prompt));
const EDIT_LIMITED_MODELS = Object.freeze(EDIT_MODEL_IDS.filter((id) => EDIT_MODELS[id].maxSeconds));
// Which models can edit a video in parts: those with a longest video.
const partsWanted = (params) => params.in_parts === true && Boolean(EDIT_MODELS[params.model]?.maxSeconds);
// fal measures the length in its own way: a clip of "15 s" may be a few hundredths longer in the container.
const EDIT_DURATION_SLACK = 0.05;
const EDIT_MIN_ELEMENT_EDGE = 300;
const EDIT_TRIMMED_FILE = 'trimmed-video.mp4';

// An error with a stable code that the interface shows in its own language (nodes.issue.<code>, with `data` as placeholders).
function editError(code, message, data) {
  const err = new Error(message);
  err.code = code;
  if (data) err.data = data;
  return err;
}

// The words a prompt uses for the connected images and the video, in German, English and Spanish: "Bild 1", "Image 1", "Imagen 1"
// (any case) and "Video" / "Vídeo". The video is recognised with a capital letter anywhere (German nouns, "the Video"), and in any case
// after an article or a preposition with an article ("the video", "del vídeo", "im video"), unless a noun follows that makes it a
// compound ("video game", "videojuego" is one word anyway) or a hyphen joins it to a word ("Video-Ende"). A name the model already knows
// (@Image1, @Video1) is left as it is, and so is a file name ("image1.png").
const EDIT_IMAGE_WORD = /(?<![\p{L}\p{N}_@])(?:Bild|Image|Imagen)\s*(\d{1,3})(?![\p{L}\p{N}]|\.\p{L})/giu;
// "Video 1" counts as the video only where the 1 ends the phrase ("... in Video 1."); "im Video 2 Personen" does not.
const EDIT_VIDEO_WORD = /(?<![\p{L}\p{N}_@])(?:Video|Vídeo)(?:\s+1(?=\s*(?:[.,;:!?)»›"'”]|$)))?(?![\p{L}\p{N}]|-\p{L})/gu;
const EDIT_VIDEO_COMPOUND = 'games?|clips?|calls?|files?|players?|cameras?|tapes?|recorders?|editors?|editing|streams?|streaming|cards?|formats?|juegos?|cámaras?|llamadas?|archivos?|reproductor(?:es)?';
const EDIT_VIDEO_LOWER = new RegExp(
  `(?<=(?:^|[^\\p{L}\\p{N}_@])(?:the|this|that|el|este|ese|del|al|im|am|vom|zum|ins|das|dem|diesem|dieses)\\s+)(?:video|vídeo)(?![\\p{L}\\p{N}]|-\\p{L})(?!\\s+(?:${EDIT_VIDEO_COMPOUND})(?![\\p{L}\\p{N}]))`,
  'giu'
);

// "Bild 1" -> @Element1 (role "elements") or @Image1 (role "style"), "Video" -> @Video1. A number beyond the connected images is
// an error: nothing is paid for a prompt that points at nothing.
function translateEditPrompt(prompt, role, imageCount) {
  const name = role === 'style' ? '@Image' : '@Element';
  return String(prompt)
    .replace(EDIT_IMAGE_WORD, (_match, digits) => {
      const n = Number(digits);
      if (n < 1 || n > imageCount) {
        throw editError(
          'VIDEO_EDIT_PROMPT_IMAGE',
          `prompt: it mentions image ${n}, but ${imageCount === 0 ? 'no image is' : `only ${imageCount} image${imageCount === 1 ? ' is' : 's are'}`} connected`,
          { n, count: imageCount }
        );
      }
      return `${name}${n}`;
    })
    .replace(EDIT_VIDEO_WORD, '@Video1')
    .replace(EDIT_VIDEO_LOWER, '@Video1');
}

// Endpoint and price per second of the chosen model and options. Throws for an option that does not exist.
function videoEditTarget(params) {
  const prices = PRICES.videoEdit;
  if (params.model === 'kling_o3') {
    const endpoint = prices.kling.endpoints[params.quality];
    if (!endpoint) throw new Error(`quality: "${params.quality}" is not a valid option`);
    return { endpoint, perSecond: prices.kling.perSecond[params.quality] };
  }
  if (params.model === 'wan_replace') {
    if (!WAN_RESOLUTIONS.includes(params.wan_resolution)) throw new Error(`wan_resolution: "${params.wan_resolution}" is not a valid option`);
    return { endpoint: prices.wan.endpoint, perSecond: prices.wan.perSecond };
  }
  if (params.model === 'gemini_omni') {
    const perSecond = prices.gemini.perSecond[params.resolution];
    if (perSecond === undefined) throw new Error(`resolution: "${params.resolution}" is not a valid option`);
    return { endpoint: prices.gemini.endpoint, perSecond };
  }
  // OpenRouter, not fal: no endpoint, the model id instead; a run costs at least `minimum`
  const viaOpenRouter = openrouterEdit(params.model);
  if (viaOpenRouter) {
    const own = viaOpenRouter.prices;
    return { endpoint: null, openrouterModel: own.model, perSecond: own.perSecond, minimum: own.minimum };
  }
  throw new Error(`model: "${params.model}" is not a valid option`);
}

// A model of OpenRouter (Runway Aleph 2.0, FLUX Video Edit): the live price list of OpenRouter where it is loaded (priceEstimate: per second,
// and the minimum per generation), else the price of the file of the model (lib/nodes/aleph-edit.js of 2026-10-04, lib/nodes/flux-video-edit.js
// of 2026-10-08). The upper end, which is what is reserved. Both ways count the BILLED seconds (entry.spec.billedSeconds). Aleph: OpenRouter
// billed 3 s as 5 s in the first live test (1.40 USD), so a run is never priced under 5 s, and the price of a run of 3 s is 1.40 USD whether
// the list is loaded or not. Above 5 s the length counts (8 s = 2.24 USD) although the control run billed 8 s as 5 s (1.40 USD): this is an
// upper bound on purpose, so that the reservation is not too low if OpenRouter starts to bill by length. FLUX Video Edit: the length itself
// (billedSeconds has no minimum): the live test of 2026-10-08 billed a clip of 3 s 0.09 USD = 3 x 0.03, so a short clip is planned and reserved
// by its length (3 s = 0.09 USD, 15 s = 0.45 USD), with the list and without it.
function openrouterEditUsd(entry, seconds) {
  const { spec, prices } = entry;
  const billed = spec.billedSeconds(seconds);
  const item = videoNodeModels.peek(spec.MODEL);
  if (item) {
    const priced = videoModels.priceEstimate(item, { duration: billed, resolution: '720p', mode: 'text_to_video', aspectRatio: '16:9', hasVideoInput: true });
    if (priced && priced.maxTotal > 0) return priced.maxTotal;
  }
  return spec.priceFor(billed, { perSecondUsd: prices.perSecond, minimumUsd: prices.minimum });
}

// The price of one run (or one part) of `seconds` seconds: per second times the length; for the models of OpenRouter the billed seconds (Aleph:
// at least 5, openrouterEditUsd).
function editPrice(params, target, seconds) {
  const viaOpenRouter = openrouterEdit(params.model);
  if (viaOpenRouter) return Number.isFinite(seconds) && seconds > 0 ? openrouterEditUsd(viaOpenRouter, seconds) : null;
  return secondsPrice(target.perSecond, seconds);
}

// The seconds that are sent: the whole video, or the limit of the model where the video is longer and `cut_to_limit` is on. The same
// threshold as in checkEditVideo (a video of 15.03 s is sent as it is, and priced as it is).
function editSeconds(params, seconds) {
  const limit = EDIT_MODELS[params.model]?.maxSeconds;
  return params.cut_to_limit === true && limit && seconds > limit + EDIT_DURATION_SLACK ? limit : seconds;
}

// The price the plan shows: per second times the length of the video that is sent. The length is known where the plan holds the
// connected video (context.inputs); an upload of the node view carries its length since WP41 (read by the upload route, assets.probeUploadSeconds), an
// older one or a video of the chat does not. Then the price is an upper bound where the model has a
// longest video (a longer one is refused or cut, so it cannot cost more than that): Kling 15 s, Gemini 10 s, Aleph 30 s, FLUX 15 s. Wan has none: null = not known.
//   in parts (WP41): a video longer than the limit is cut into equal parts and every part is paid on its own (for Aleph every part is priced
//   for at least 5 s and by its length above that, an upper bound: 53.5 s are 2 parts of 803 and 802 frames at 30 fps, about 7.49 USD each,
//   14.98 USD in all; FLUX Video Edit likewise at 0.03 USD per second): the sum for the known length. Without a known length there is no upper bound, so the price is not known (the run then adds the sum of the parts to its reservation, reserveParts).
function videoEditPlanUsd(params, context) {
  const target = videoEditTarget(params);
  const known = knownSegmentSeconds(context);
  const limit = EDIT_MODELS[params.model]?.maxSeconds;
  if (partsWanted(params) && (known === null || known > limit + EDIT_DURATION_SLACK)) {
    if (known === null) return null;
    const planned = editParts.planParts(known, limit - EDIT_DURATION_SLACK, (seconds) => editPrice(params, target, seconds));
    return planned ? planned.usd : null;
  }
  if (known !== null) return editPrice(params, target, editSeconds(params, known));
  return limit ? editPrice(params, target, limit + EDIT_DURATION_SLACK) : null;
}

// The checks that need no file: images and prompt against the model. `count` is the number of images (the check before the run
// counts connections, the run counts the images themselves).
function videoEditCountIssues(params, count, { hasPrompt, promptConnected }) {
  const issues = [];
  const model = EDIT_MODELS[params.model];
  if (!model) return issues;
  if (params.model === 'gemini_omni' && count > 0) {
    issues.push({ code: 'VIDEO_EDIT_GEMINI_IMAGES', port: 'images', message: 'Gemini Omni takes no images. Disconnect the images or choose Kling O3.' });
  } else if (params.model === 'runway_aleph' && count > 0) {
    // per live test (lib/nodes/aleph-edit.js ASSUMPTIONS.imagesSupported): the way to hand over images to Aleph is not confirmed
    issues.push({ code: 'VIDEO_EDIT_ALEPH_IMAGES', port: 'images', data: { model: model.name }, message: `${model.name} takes no images here. Disconnect the images or choose Kling O3.` });
  } else if (params.model === 'flux_video_edit' && count > 0) {
    // not a matter of the app: the model takes a video and a text and nothing else (lib/nodes/flux-video-edit.js FACTS)
    issues.push({ code: 'VIDEO_EDIT_FLUX_IMAGES', port: 'images', data: { model: model.name }, message: `${model.name} takes no images, only a video and a text. Disconnect the images or choose Kling O3.` });
  } else if (params.model === 'wan_replace' && count !== 1) {
    issues.push({ code: 'VIDEO_EDIT_WAN_IMAGES', port: 'images', data: { count }, message: `Wan Replace needs exactly 1 image (${count} connected). Connect one image with the person, or choose Kling O3.` });
  } else if (params.model === 'kling_o3' && count > model.maxImages) {
    issues.push({ code: 'VIDEO_EDIT_TOO_MANY_IMAGES', port: 'images', data: { max: model.maxImages, count }, message: `images: at most ${model.maxImages} are allowed (${count} connected). Remove images or use a second node.` });
  }
  if (model.prompt && !hasPrompt) {
    issues.push({ code: 'VIDEO_EDIT_PROMPT_REQUIRED', port: 'prompt', message: `prompt: describe the change (${model.name} needs a prompt)` });
  }
  if (!model.prompt && promptConnected) {
    issues.push({ level: 'warning', code: 'VIDEO_EDIT_WAN_PROMPT', port: 'prompt', message: `${model.name} ignores the prompt: it replaces the person from the image and takes no text` });
  }
  return issues;
}

// The rules the video has to meet; a video that breaks one is refused with an error (thrown). `info` comes from inspectMedia
// (size, duration, width, height). Returns { trim }: whether the video is cut to the limit first.
function checkEditVideo(params, video, info) {
  const model = EDIT_MODELS[params.model];
  let trim = false;
  if (info.duration !== null) {
    if (model.maxSeconds && info.duration > model.maxSeconds + EDIT_DURATION_SLACK) {
      if (params.cut_to_limit === true) trim = true;
      else {
        throw editError(
          'VIDEO_EDIT_VIDEO_TOO_LONG',
          `video: ${model.name} takes at most ${model.maxSeconds} s (the video is ${info.duration.toFixed(1)} s). Shorten the video with "Trim video" to at most ${model.maxSeconds} s, or switch on "Cut to the allowed length".`,
          { model: model.name, max: model.maxSeconds, found: Math.round(info.duration * 10) / 10 }
        );
      }
    }
    if (model.minSeconds && info.duration < model.minSeconds - EDIT_DURATION_SLACK) {
      throw editError(
        'VIDEO_EDIT_VIDEO_TOO_SHORT',
        `video: ${model.name} needs at least ${model.minSeconds} s (the video is ${info.duration.toFixed(1)} s). Use a longer video, or lengthen it first.`,
        { model: model.name, min: model.minSeconds, found: Math.round(info.duration * 10) / 10 }
      );
    }
  }
  if (model.minEdge && info.width && info.height && Math.min(info.width, info.height) < model.minEdge) {
    throw editError(
      'VIDEO_EDIT_VIDEO_TOO_SMALL',
      `video: ${model.name} needs at least ${model.minEdge} px on both sides (the video is ${info.width} x ${info.height}). Scale the video with "Resize video" to at least ${model.minEdge} px.`,
      { model: model.name, min: model.minEdge, width: info.width, height: info.height }
    );
  }
  if (model.maxEdge && info.width && info.height && Math.max(info.width, info.height) > model.maxEdge) {
    throw editError(
      'VIDEO_EDIT_VIDEO_TOO_LARGE',
      `video: ${model.name} takes at most ${model.maxEdge} px on each side (the video is ${info.width} x ${info.height}). Scale the video with "Resize video" to at most ${model.maxEdge} px.`,
      { model: model.name, max: model.maxEdge, width: info.width, height: info.height }
    );
  }
  // a video that is cut is written again as an MP4 and within the limits of the upload (checked when it is uploaded)
  if (!trim) {
    const ext = path.extname(String(video.file || '')).toLowerCase();
    if (model.formats && !model.formats.includes(ext)) {
      throw editError(
        'VIDEO_EDIT_VIDEO_FORMAT',
        `video: ${model.name} takes ${model.formats.map((item) => item.slice(1).toUpperCase()).join(' or ')} (the video is ${ext ? ext.slice(1).toUpperCase() : 'a file without extension'}). Convert it to an MP4: send it through "Trim video" with start 0 and end 0.${ext === '.webm' ? ' A WebM with transparency (a cut-out) stays a WebM there: lay it over a background video with "Overlay video on video" first.' : ''}`,
        { model: model.name, format: ext ? ext.slice(1).toUpperCase() : '-', formats: model.formats.map((item) => item.slice(1).toUpperCase()).join(' / ') }
      );
    }
    const maxBytes = Math.min(model.maxBytes || Infinity, fal.MAX_UPLOAD_BYTES);
    if (info.size > maxBytes) {
      throw editError(
        'VIDEO_EDIT_VIDEO_TOO_HEAVY',
        `video: at most ${Math.round(maxBytes / MB)} MB are allowed (the video is ${(info.size / MB).toFixed(1)} MB). Make the video smaller, for example with "Resize video".`,
        { max: Math.round(maxBytes / MB), found: Math.round((info.size / MB) * 10) / 10 }
      );
    }
  }
  return { trim };
}

// Cuts the first seconds of the video (with its sound) up to the longest video of the model into `scratch`, a scratch folder of the
// session that the caller made and removes, and returns the file. The cut is made a little under the limit: the video stops at the end
// of a frame, so at 29.97 fps a cut at exactly 15 s would be 15.015 s long. Nothing is left behind but that file.
async function trimInto(ctx, scratch, file, model, binaries) {
  const target = path.join(scratch, EDIT_TRIMMED_FILE);
  const spec = { outputs: [{ kind: 'video', maps: ['0:v:0', '0:a?'], args: ['-t', ops.num(model.maxSeconds - EDIT_DURATION_SLACK)] }] };
  try {
    await ctx.withLocalSlot(() => ffmpeg.runProcess(binaries.ffmpeg, ops.assembleArgs(spec, [file], [target]), { timeoutMs: ffmpeg.PROCESS_TIMEOUT_MS, signal: ctx.signal }));
  } catch (err) {
    if (ctx.signal?.aborted) throw err;
    throw new Error(`video: the video could not be cut to ${model.maxSeconds} s (${shortMessage(err)})`);
  }
  // the cut is written again (H.264), so it can be larger than the original: the size is checked like that of an uploaded video
  const maxBytes = Math.min(model.maxBytes || Infinity, fal.MAX_UPLOAD_BYTES);
  const { size } = await fsp.stat(target);
  if (size > maxBytes) {
    throw editError(
      'VIDEO_EDIT_VIDEO_TOO_HEAVY',
      `video: at most ${Math.round(maxBytes / MB)} MB are allowed (the video is ${(size / MB).toFixed(1)} MB after it was cut to ${model.maxSeconds} s). Make the video smaller, for example with "Resize video".`,
      { max: Math.round(maxBytes / MB), found: Math.round((size / MB) * 10) / 10 }
    );
  }
  return target;
}

// The binaries of ffmpeg and ffprobe, or the refusal that nothing was uploaded or charged (one look, the caller passes them on).
function requireFfmpeg() {
  const binaries = ffmpeg.binaries();
  if (!binaries.available) {
    throw editError('VIDEO_EDIT_FFMPEG_MISSING', 'ffmpeg and ffprobe are needed to cut the video to the allowed length, but were not found. Nothing was uploaded or charged.');
  }
  return binaries;
}

// Cuts the first seconds of the video up to the longest video of the model and uploads the result, like planVideoSegment does for
// its prepared file. Returns the address of the upload. Nothing is left behind.
async function trimAndUpload(ctx, file, model) {
  const binaries = requireFfmpeg();
  const scratch = await assets.createScratchDir(ctx.sessionId);
  try {
    return await uploadPrepared(ctx, await trimInto(ctx, scratch, file, model, binaries));
  } finally {
    await assets.removeScratchDir(scratch).catch(() => {});
  }
}

// Everything is checked before anything is uploaded; the upload is free and the job is queued by the tool afterwards.
//   1. the model and its options, the images and the prompt (no file is read)
//   2. the video (length, resolution, size, format) and the images (size)
//   3. a video that is too long is cut to the limit first, when the person asked for it - or, with `in_parts` and `allowParts`, planned
//      in parts (planEditParts) instead, which wins over the cut
//   4. the input of the endpoint; the price is the length of the video that is sent
// Returns the plan of one job ({ endpoint, input, media, ... }, for a model of OpenRouter { openrouter, ... }) or, for a video in parts, { parts, ... }.
async function planVideoEdit(ctx, inputs, params, { allowParts = false } = {}) {
  const target = videoEditTarget(params);
  const model = EDIT_MODELS[params.model];
  const video = inputs.video;
  if (!video) throw new Error('video: connect the video to edit');
  const images = itemsOf(inputs, 'images');
  const prompt = model.prompt ? promptOf(inputs) : '';
  const issue = videoEditCountIssues(params, images.length, { hasPrompt: Boolean(prompt), promptConnected: false }).find((item) => item.level !== 'warning');
  if (issue) throw editError(issue.code, issue.message, issue.data);
  const role = params.model === 'kling_o3' && images.length ? params.image_role : null;
  if (role !== null && !EDIT_IMAGE_ROLES.includes(role)) throw new Error(`image_role: "${role}" is not a valid option`);
  // the prompt as the model reads it; Gemini Omni, Aleph and FLUX Video Edit have no placeholders and get the text as it is
  const sentPrompt = params.model === 'kling_o3' ? translateEditPrompt(prompt, role, images.length) : prompt;
  if ([...sentPrompt].length > MAX_PROMPT) throw new Error(`prompt: at most ${MAX_PROMPT} characters are allowed (got ${[...sentPrompt].length})`);
  // a model with a longest prompt of its own (FLUX Video Edit, per live test) is held to it before anything is uploaded or paid
  if (model.maxPrompt && [...sentPrompt].length > model.maxPrompt) {
    throw editError(
      'VIDEO_EDIT_PROMPT_TOO_LONG',
      `prompt: ${model.name} takes at most ${model.maxPrompt} characters (got ${[...sentPrompt].length}). Shorten the prompt.`,
      { model: model.name, max: model.maxPrompt, found: [...sentPrompt].length }
    );
  }

  const info = await inspectMedia(ctx, video, 'video');
  // the price is per second of the video: a video of unknown length would be sent without a price, reserved with nothing and never booked
  if (info.duration === null) {
    throw editError('VIDEO_EDIT_LENGTH_UNKNOWN', 'video: the length of the video cannot be read (ffprobe is missing, or the file has no length), so its price cannot be set. Nothing was uploaded or charged.');
  }
  // "in parts" only matters for a video that is longer than the model takes; a shorter one stays one run
  const asParts = allowParts && partsWanted(params) && info.duration > model.maxSeconds + EDIT_DURATION_SLACK;
  // in parts the video is cut anyway: its length is no reason to refuse it, and the format and size of the whole file do not count
  // (the parts are written again); the minimum length, the resolution and the images are checked as always
  const { trim } = checkEditVideo(asParts ? { ...params, cut_to_limit: true } : params, video, info);
  await checkEditImages(ctx, images, role);
  if (asParts) return planEditParts(ctx, { params, target, model, video, images, role, sentPrompt, info });

  const seconds = info.duration === null ? null : editSeconds(params, info.duration);
  if (model.openrouter) {
    // OpenRouter (Aleph, FLUX Video Edit): the tool publishes the video under an address of this server. A video that is cut is a file in a scratch folder
    // that has to stay until the tool has copied it: the caller removes it (plan.cleanup).
    let videoFile = null;
    let cleanup = null;
    if (trim) {
      ctx.log(`Video is cut to the first ${model.maxSeconds} s (${info.duration.toFixed(1)} s long)`);
      const binaries = requireFfmpeg();
      const scratch = await assets.createScratchDir(ctx.sessionId);
      cleanup = () => assets.removeScratchDir(scratch).catch(() => {});
      try {
        videoFile = await trimInto(ctx, scratch, assets.assetFilePath(video), model, binaries);
      } catch (err) {
        await cleanup();
        throw err;
      }
    }
    return {
      openrouter: { model: target.openrouterModel, name: model.name, prompt: sentPrompt, ...(videoFile ? { videoFile } : { videoAssetId: video.assetId }) },
      kind: 'video',
      estimateUsd: editPrice(params, target, seconds),
      pricing: null,
      prompt: sentPrompt,
      trimmed: trim,
      cleanup
    };
  }

  const media = [];
  const input = {};
  if (trim) {
    ctx.log(`Video is cut to the first ${model.maxSeconds} s (${info.duration.toFixed(1)} s long)`);
    input.video_url = await trimAndUpload(ctx, assets.assetFilePath(video), model);
  } else {
    media.push(mediaEntry('video_url', ctx, [video]));
  }
  const body = editBody(ctx, params, sentPrompt, images, role);
  Object.assign(input, body.input);
  media.push(...body.media);
  return {
    endpoint: target.endpoint,
    input,
    media,
    kind: 'video',
    estimateUsd: editPrice(params, target, seconds),
    // the result may not name its length: the estimate (the length that was sent) is what is booked
    pricing: null,
    prompt: sentPrompt,
    trimmed: trim
  };
}

// The size of the images (and, for people and objects, their smallest side): free, before anything is uploaded.
async function checkEditImages(ctx, images, role) {
  for (const [index, image] of images.entries()) {
    const imageInfo = await inspectMedia(ctx, image, `images[${index + 1}]`);
    checkSize(imageInfo, `images[${index + 1}]`, fal.MAX_UPLOAD_BYTES);
    if (role === 'elements' && imageInfo.width && imageInfo.height && Math.min(imageInfo.width, imageInfo.height) < EDIT_MIN_ELEMENT_EDGE) {
      throw editError(
        'VIDEO_EDIT_IMAGE_TOO_SMALL',
        `images[${index + 1}]: a person or object image needs at least ${EDIT_MIN_ELEMENT_EDGE} x ${EDIT_MIN_ELEMENT_EDGE} px (the image is ${imageInfo.width} x ${imageInfo.height}). Use a larger image, or scale it with "Resize image".`,
        { n: index + 1, min: EDIT_MIN_ELEMENT_EDGE, width: imageInfo.width, height: imageInfo.height }
      );
    }
  }
}

// The input of a fal endpoint without the video, and the media entries of the images (the tool uploads them).
function editBody(ctx, params, sentPrompt, images, role) {
  const input = {};
  const media = [];
  if (params.model === 'kling_o3') {
    input.prompt = sentPrompt;
    input.keep_audio = params.keep_audio !== false;
    if (role === 'elements') {
      // one element per image: it is both the front view and the one reference of its element
      input.elements = images.map((_image, index) => ({ frontal_image_url: SENTINEL(`image_${index + 1}`), reference_image_urls: [SENTINEL(`image_${index + 1}`)] }));
      images.forEach((image, index) => media.push({ placeholder: SENTINEL(`image_${index + 1}`), assetIds: assetIdsOf(ctx, [image]), multiple: false }));
    } else if (role === 'style') {
      media.push(mediaEntry('image_urls', ctx, images, true));
    }
  } else if (params.model === 'wan_replace') {
    input.resolution = params.wan_resolution;
    media.push(mediaEntry('image_url', ctx, images, false));
  } else {
    input.prompt = sentPrompt;
    input.resolution = params.resolution;
  }
  return { input, media };
}

/* ---------- fal.video_edit: a long video in parts (WP41) ---------- */

// A video that is longer than the model takes is cut into parts of nearly equal length on frame boundaries (lib/nodes/video-edit-parts.js).
// Every part is edited with the same images and the same prompt, the edited parts are brought to the length of their input part and
// joined, and the sound of the ORIGINAL video lies over the whole film. Each part is its own job and is paid on its own.
//
// Decision (cache): the finished work lives on the jobs. Every job carries the key of its part (job.partKey: video, frame range, model,
// prompt, images, options). A run looks for the keys before it cuts, uploads or pays anything: a finished part is taken from its job
// (no charge), a part that is still running is waited for, a failed one is made again. So a part that fails never makes the finished
// parts cost again, whatever happened to the run (a failed part, a stopped run, the time-out of the node). The alternative, a draft as a
// list that the engine maps with its cache per item, would have needed the cut in a node of its own with the list in front of the edit
// and behind it, and the switch would have been a graph and not a switch; the engine cache stays what it is (the whole node, by its
// parameters), the part cache is its own and tied to the paid jobs, which is what a part that fails needs.
//
// One part again without the others: the field `redo_parts` ("2" or "2, 4") makes those parts again and takes the rest from the
// jobs. That happens ONCE for these numbers: the job of the new part carries the numbers (job.partRedo), and a later run of the node
// with the same numbers (a changed option further up, "Run all") takes that job and pays nothing; other numbers, or "Run again" on
// the node, make the part once more. "Run again" with the field empty makes every part again, but only over a finished result
// (ctx.forced, see the engine): after a run that failed it goes on with what is there, and parts made after the last finished result
// are kept (ctx.forcedSince). So no button and no later run pays a finished part a second time by accident.

function formatSeconds(value) {
  return (Math.round(value * 10) / 10).toFixed(1);
}

async function planEditParts(ctx, { params, target, model, video, images, role, sentPrompt, info }) {
  const binaries = requireFfmpeg();
  const redo = editParts.parseRedoParts(params.redo_parts);
  if (redo === null) throw editError('VIDEO_EDIT_PARTS_REDO_INVALID', 'redo_parts: write the numbers of the parts, for example 2 or 2, 4');
  const file = assets.assetFilePath(video);
  let source;
  let totalFrames;
  try {
    source = await ctx.withLocalSlot(() => videoPrep.probeSource(file, { ffprobePath: binaries.ffprobe, signal: ctx.signal }));
    totalFrames = await ctx.withLocalSlot(() => videoPrep.countFrames(file, { ffprobePath: binaries.ffprobe, signal: ctx.signal }));
  } catch (err) {
    if (ctx.signal?.aborted) throw err;
    throw new Error(`video: the video could not be analysed for cutting (${shortMessage(err)})`);
  }
  const fps = source.fps || totalFrames / info.duration;
  // the longest part stays a little under the limit, like the cut of "Cut to the allowed length"
  const cut = editParts.splitFrames({ totalFrames, fps, maxSeconds: model.maxSeconds - EDIT_DURATION_SLACK, minSeconds: model.minSeconds });
  const tooHigh = redo.find((n) => n > cut.length);
  if (tooHigh) throw editError('VIDEO_EDIT_PARTS_REDO_RANGE', `redo_parts: the video is cut into ${cut.length} parts, there is no part ${tooHigh}`, { n: tooHigh, total: cut.length });
  // the parts carry no sound, so there is nothing for the model to keep
  const body = model.openrouter ? { input: { prompt: sentPrompt }, media: [] } : editBody(ctx, { ...params, keep_audio: false }, sentPrompt, images, role);
  const same = {
    via: model.openrouter ? 'openrouter' : 'fal',
    target: target.endpoint || target.openrouterModel,
    input: body.input,
    media: body.media.map((entry) => [entry.field || entry.placeholder, entry.assetIds, entry.multiple]),
    source: video.assetId,
    rate: editParts.rateText(fps),
    longest: model.maxSeconds
  };
  const list = cut.map((part) => ({
    ...part,
    number: part.index + 1,
    key: editParts.partKey({ ...same, from: part.startFrame, frames: part.frames }),
    usd: editPrice(params, target, part.seconds)
  }));
  const usd = list.every((part) => part.usd !== null) ? Math.round(list.reduce((sum, part) => sum + part.usd, 0) * 1e6) / 1e6 : null;
  return {
    parts: { source: { file, fps, width: source.width, height: source.height, hasAudio: source.hasAudio, totalFrames }, list, redo, body, binaries },
    target,
    model,
    video,
    sentPrompt,
    prompt: sentPrompt,
    kind: 'video',
    estimateUsd: usd,
    trimmed: false
  };
}

// A participant pays from a budget: what the parts that have to be made cost must fit what is left (the run reserved the plan for the
// whole video, where the plan knew its length; an upload it did not know). Checked before the first part is started, so a budget that
// is too small stops the run before anything is paid and not after the first parts.
async function checkPartsBudget(ctx, usd) {
  if (!(usd > 0)) return;
  const viewer = access.viewerOf({ kubleUser: ctx.user });
  if (!access.isRestricted(viewer)) return;
  const exclude = ctx.toolCtx?.budgetKey ? [ctx.toolCtx.budgetKey] : [];
  const status = await budget.status(viewer, { exclude });
  if (!status) return;
  const exhausted = status.remainingUsd <= budget.REMAINING_EPSILON;
  if (exhausted || usd > status.remainingUsd + budget.REMAINING_EPSILON) {
    throw new budget.BudgetError(
      exhausted ? 'BUDGET_EXHAUSTED' : 'BUDGET_INSUFFICIENT',
      exhausted ? 'The budget is used up.' : `The parts are estimated at $${usd.toFixed(2)} but only $${status.remainingUsd.toFixed(2)} of the budget is left.`,
      exhausted ? 'Das Budget ist aufgebraucht. Bezahlte Aktionen sind gesperrt.' : `Die Teile kosten geschätzt $${usd.toFixed(2)}, aber vom Budget sind nur noch $${status.remainingUsd.toFixed(2)} übrig.`,
      { budget: status, estimateUsd: usd }
    );
  }
}

// The plan reserved a price for the node only where it knew the length of the video; for an upload it did not (and for a video that an
// earlier node makes in this very run, either). The part of the parts that the plan did not cover is added to the reservation of the
// run before the first part starts, so the money is held while the parts run (up to 95 minutes) and not only checked; if the run ends
// with jobs still open, the run hands the whole reservation on to them (engine handOverOpenJobs).
function reserveParts(ctx, usd) {
  const key = ctx.toolCtx?.budgetKey;
  if (!key || !(usd > 0)) return;
  const viewer = access.viewerOf({ kubleUser: ctx.user });
  if (!access.isRestricted(viewer)) return;
  const rest = usd - (Number(ctx.reservedUsd) || 0);
  if (rest > 1e-6) budget.extendRun(viewer, key, rest);
}

// One part of the source as its own file (no sound), checked against the size the model takes.
async function cutPart(ctx, plan, part, file) {
  const { source } = plan.parts;
  const maxBytes = Math.min(plan.model.maxBytes || Infinity, fal.MAX_UPLOAD_BYTES);
  const args = editParts.cutArgs({ source: source.file, output: file, startFrame: part.startFrame, frames: part.frames, fps: source.fps, width: source.width, height: source.height, maxBitrate: editParts.bitrateFor(maxBytes, part.seconds) });
  try {
    await ctx.withLocalSlot(() => ffmpeg.runProcess(plan.parts.binaries.ffmpeg, args, { timeoutMs: ffmpeg.PROCESS_TIMEOUT_MS, signal: ctx.signal }));
  } catch (err) {
    if (ctx.signal?.aborted) throw err;
    throw new Error(`video: part ${part.number} could not be cut (${shortMessage(err)})`);
  }
  const { size } = await fsp.stat(file);
  if (size > maxBytes) {
    throw editError(
      'VIDEO_EDIT_PART_TOO_HEAVY',
      `video: part ${part.number} is ${(size / MB).toFixed(1)} MB, at most ${Math.round(maxBytes / MB)} MB are allowed. Make the video smaller first, for example with "Resize video".`,
      { n: part.number, max: Math.round(maxBytes / MB), found: Math.round((size / MB) * 10) / 10 }
    );
  }
}

// Starts the job of one part (nothing is waited for): the file is uploaded to fal, or published for OpenRouter, by the tool.
async function startPart(ctx, plan, part, file, redoMark = null) {
  if (ctx.signal?.aborted) throw fal.abortError();
  const toolCtx = { ...ctx.toolCtx, partKey: part.key, ...(redoMark ? { partRedo: redoMark } : {}) };
  if (plan.model.openrouter) {
    return tools.executeTool({ ...toolCtx, videoOption: { id: plan.target.openrouterModel, name: plan.model.name } }, 'edit_video_openrouter', {
      model: plan.target.openrouterModel,
      prompt: plan.sentPrompt,
      video_file: file,
      estimateUsd: part.usd
    });
  }
  const url = await uploadPrepared(ctx, file, `part-${part.number}.mp4`);
  return tools.executeTool(toolCtx, 'fal_generate', {
    endpoint: plan.target.endpoint,
    input: { ...plan.parts.body.input, video_url: url },
    media: plan.parts.body.media,
    kind: 'video',
    estimateUsd: part.usd,
    pricing: null
  });
}

async function describeResult(ctx, value, binaries, number) {
  const file = assets.assetFilePath(value);
  try {
    const probe = await ctx.withLocalSlot(() => videoPrep.probeSource(file, { ffprobePath: binaries.ffprobe, signal: ctx.signal }));
    const frames = await ctx.withLocalSlot(() => videoPrep.countFrames(file, { ffprobePath: binaries.ffprobe, signal: ctx.signal }));
    const fps = probe.fps || (probe.duration ? frames / probe.duration : null);
    if (!fps) throw new Error('no frame rate');
    return { file, frames, fps, width: probe.width, height: probe.height };
  } catch (err) {
    if (ctx.signal?.aborted) throw err;
    throw new Error(`video: the result of part ${number} could not be read (${shortMessage(err)})`);
  }
}

// The edited parts brought to the length of their input parts and joined; the sound of the original over all of it. Returns the file.
async function joinParts(ctx, plan, results, scratch, params) {
  const { parts } = plan;
  const { binaries, source } = parts;
  const described = [];
  for (const [index, value] of results.entries()) described.push(await describeResult(ctx, value, binaries, index + 1));
  // A part that came back far from the length it was sent for (more than editParts.MAX_LENGTH_DEVIATION) is not stretched or squeezed to
  // fit: it would play too fast or too slow against the original sound. Checked for all parts before any is encoded, so the run stops at
  // once; the parts are paid and stay on their jobs, a new run takes them from there, and the field "Make part again" names the bad ones.
  const problems = editParts.lengthProblems(parts.list.map((part) => part.frames / source.fps), described.map((item) => item.frames / item.fps));
  if (problems.length) {
    const [bad] = problems;
    const percent = Math.round(editParts.MAX_LENGTH_DEVIATION * 100);
    const redo = problems.map((item) => item.number).join(', ');
    throw editError(
      'VIDEO_EDIT_PART_LENGTH',
      `Part ${bad.number} came back with ${formatSeconds(bad.found)} s for the ${formatSeconds(bad.wanted)} s that were sent. A part that is more than ${percent} % off is not stretched: it would play too fast or too slow against the original sound. The paid parts are kept and cost nothing again. To make the parts that are off again, write ${redo} in "Make part again (number)".`,
      { n: bad.number, found: formatSeconds(bad.found), wanted: formatSeconds(bad.wanted), percent, redo }
    );
  }
  const first = described[0];
  const rate = editParts.rateText(first.fps);
  const size = { width: first.width - (first.width % 2), height: first.height - (first.height % 2) };
  const retime = editParts.retimePlan(parts.list.map((part) => part.frames), source.fps, first.fps);
  const retimed = [];
  for (const [index, part] of parts.list.entries()) {
    const own = described[index];
    const ownSeconds = own.frames / own.fps;
    const factor = retime[index].seconds / ownSeconds;
    if (Math.abs(factor - 1) > 0.002) {
      ctx.log(`Part ${part.number}: the model returned ${ownSeconds.toFixed(2)} s for ${(part.frames / source.fps).toFixed(2)} s; the time is adjusted by ${((factor - 1) * 100).toFixed(2)} %`);
    }
    const differs = own.width - (own.width % 2) !== size.width || own.height - (own.height % 2) !== size.height;
    const output = path.join(scratch, `retimed-${part.number}.mp4`);
    try {
      await ctx.withLocalSlot(() => ffmpeg.runProcess(binaries.ffmpeg, editParts.retimeArgs({ source: own.file, output, frames: retime[index].frames, rate, factor, scale: differs ? size : null }), { timeoutMs: ffmpeg.PROCESS_TIMEOUT_MS, signal: ctx.signal }));
    } catch (err) {
      if (ctx.signal?.aborted) throw err;
      throw new Error(`video: part ${part.number} could not be brought to its length (${shortMessage(err)})`);
    }
    retimed.push(output);
  }
  const seconds = retime.reduce((sum, item) => sum + item.seconds, 0);
  const list = path.join(scratch, 'parts.txt');
  await fsp.writeFile(list, editParts.listFileText(retimed));
  const film = path.join(scratch, 'film.mp4');
  // the model's own sound is never used: the original over the whole film (not for Kling when "Keep original sound" is off)
  const withSound = source.hasAudio && (params.model !== 'kling_o3' || params.keep_audio !== false);
  try {
    await ctx.withLocalSlot(() => ffmpeg.runProcess(binaries.ffmpeg, editParts.joinArgs({ list, audioSource: withSound ? source.file : null, output: film, seconds }), { timeoutMs: ffmpeg.PROCESS_TIMEOUT_MS, signal: ctx.signal }));
  } catch (err) {
    if (ctx.signal?.aborted) throw err;
    throw new Error(`video: the parts could not be joined (${shortMessage(err)})`);
  }
  return { film, seconds };
}

async function runEditParts(ctx, plan, params) {
  const { parts } = plan;
  const total = parts.list.length;
  const asked = new Set(parts.redo);
  // the numbers of the field, as one text: a part that was made again for exactly these numbers is not made a second time
  const redoMark = parts.redo.length ? parts.redo.join(',') : null;
  // "Run again" over a finished result (ctx.forced) makes every part again whose job is older than that result; parts newer than it
  // were made by such a run that did not get to the end, and are kept
  const since = ctx.forced === true && ctx.forcedSince ? Date.parse(ctx.forcedSince) : NaN;
  ctx.log(`Video is edited in ${total} parts of about ${formatSeconds(parts.source.totalFrames / parts.source.fps / total)} s (${formatSeconds(parts.source.totalFrames / parts.source.fps)} s in all)${plan.estimateUsd !== null ? `, about $${plan.estimateUsd.toFixed(2)}` : ''}`);

  // 1. what an earlier run made: nothing is cut, uploaded or paid for it
  const work = parts.list.map((part) => ({ part, state: 'make', value: null, cost: undefined, redo: false }));
  for (const item of work) {
    const { part } = item;
    const again = ctx.forced === true ? asked.size === 0 || asked.has(part.number) : asked.has(part.number);
    let found = await editParts.findPartJob(ctx.sessionId, part.key);
    if (again && found) {
      const madeAfter = Number.isFinite(since) && editParts.jobTime(found.job) > since;
      const madeForThis = ctx.forced !== true && found.job.partRedo === redoMark;
      if (madeAfter || madeForThis) {
        if (madeForThis) ctx.log(`Part ${part.number} of ${total}: already made again for these numbers; to make it once more, run the node again or change the numbers of the field`);
      } else {
        found = null;
      }
    }
    if (again && !found) {
      item.redo = asked.has(part.number);
      ctx.log(`Part ${part.number} of ${total}: made again as asked${item.redo ? ` (a later run with the numbers ${redoMark} takes it as it is and does not pay for it again)` : ''}`);
      continue;
    }
    if (found && found.state === 'done') {
      item.state = 'reused';
      item.ids = found.ids;
      ctx.log(`Part ${part.number} of ${total}: made before, no charge`);
    } else if (found) {
      item.state = 'adopt';
      item.job = found.job;
      ctx.log(`Part ${part.number} of ${total}: an earlier run is still making it, waiting for it (no second charge)`);
    }
  }

  // 2. the parts that are still to be made: ALL are cut and checked first (a part that is too big or cannot be cut stops the run before
  // anything is paid, not after the first parts), then paid for and started through the per-node fal gate
  const toMake = work.filter((item) => item.state === 'make');
  const needed = toMake.reduce((sum, item) => sum + (item.part.usd || 0), 0);
  await checkPartsBudget(ctx, needed);
  const scratch = await assets.createScratchDir(ctx.sessionId);
  try {
    for (const item of toMake) {
      item.file = path.join(scratch, `part-${item.part.number}.mp4`);
      await cutPart(ctx, plan, item.part, item.file);
    }
    for (const item of work.filter((part) => part.state === 'adopt')) {
      await require('../fal-run').adopt(ctx.toolCtx, item.job);
      ctx.watchJob?.(item.job);
    }
    reserveParts(ctx, needed);
    for (const item of toMake) {
      item.outcome = await startPart(ctx, plan, item.part, item.file, item.redo ? redoMark : null);
      // from here on the job belongs to the run even if the run ends before the job is waited for
      if (typeof ctx.watchJob === 'function') ctx.watchJob(item.outcome.job);
      for (const note of item.outcome.corrections || []) ctx.log(note);
      ctx.log(`Part ${item.part.number} of ${total}: started`);
    }

    // 3. wait for all of them; a part that fails does not stop the others (their jobs go on and are kept)
    const waiting = work.filter((item) => item.state !== 'reused');
    const settled = await Promise.allSettled(waiting.map((item) => finishJob(ctx, { job: item.outcome ? item.outcome.job : item.job })));
    if (ctx.signal?.aborted) throw fal.abortError();
    const failed = [];
    settled.forEach((result, index) => {
      const item = waiting[index];
      if (result.status === 'fulfilled') {
        item.value = result.value.value;
        item.cost = result.value.cost;
      } else {
        failed.push({ number: item.part.number, reason: shortMessage(result.reason) });
      }
    });
    if (failed.length) {
      const done = total - failed.length;
      throw editError(
        'VIDEO_EDIT_PARTS_FAILED',
        `${failed.length === 1 ? `Part ${failed[0].number}` : `Parts ${failed.map((item) => item.number).join(', ')}`} of ${total} failed (${failed[0].reason}). The ${done} finished part${done === 1 ? ' is' : 's are'} kept: running again makes only the missing ${failed.length === 1 ? 'one' : 'ones'} and costs nothing for the others.`,
        { failed: failed.map((item) => item.number).join(', '), total, done, reason: failed[0].reason }
      );
    }

    // 4. the finished parts, in order
    const results = [];
    for (const item of work) results.push(item.state === 'reused' ? await assets.valueFromAsset(ctx.sessionId, item.ids[0]) : item.value);
    const { film, seconds } = await joinParts(ctx, plan, results, scratch, params);
    const saved = await ctx.saveOutputFile({ kind: 'video', ext: '.mp4', sourceFile: film, prompt: plan.sentPrompt, duration: seconds });
    const costs = work.filter((item) => item.cost && Number.isFinite(item.cost.usd)).map((item) => item.cost.usd);
    return { value: saved, meta: null, cost: costs.length ? { usd: costs.reduce((sum, value) => sum + value, 0) } : undefined };
  } finally {
    await assets.removeScratchDir(scratch).catch(() => {});
  }
}

/* ---------- fal.model (free-form) ---------- */

const MAX_MODEL_IMAGES = 10;
const MAX_MODEL_VIDEOS = 5;
const MAX_MODEL_AUDIOS = 5;
const OUTPUT_KINDS = Object.freeze(['auto', 'video', 'image', 'audio']);
const SINGLE_PLACEHOLDER = /^\{\{\s*(image|video|audio)_(\d+)\s*\}\}$/;
const LIST_PLACEHOLDER = /^\{\{\s*(images|videos|audios)\s*\}\}$/;
const ANY_MEDIA_PLACEHOLDER = /\{\{\s*(?:image|video|audio)s?(?:_\d+)?\s*\}\}/;
const HAS_PROMPT_PLACEHOLDER = /\{\{\s*prompt\s*\}\}/;
const ALL_PROMPT_PLACEHOLDERS = /\{\{\s*prompt\s*\}\}/g;
const MEDIA_LIMITS = { image: MAX_MODEL_IMAGES, video: MAX_MODEL_VIDEOS, audio: MAX_MODEL_AUDIOS };
const PLURAL = { image: 'images', video: 'videos', audio: 'audios' };
const SENTINEL = (name) => `@@fal:${name}@@`;

function parseModelInput(text) {
  let data;
  try {
    data = JSON.parse(String(text || ''));
  } catch (err) {
    throw new Error(`input_json: not valid JSON (${shortMessage(err)})`);
  }
  if (!isPlainObject(data)) throw new Error('input_json: expected a JSON object');
  return data;
}

// Walks the PARSED JSON (never the raw text) and replaces the placeholders: a string that is exactly {{image_1}} /
// {{video_2}} / {{audio_1}} becomes a media sentinel (the tool swaps it for the uploaded URL), {{images}} /
// {{videos}} / {{audios}} the URL list; {{prompt}} inside a string is replaced by the prompt text.
function resolvePlaceholders(node, context) {
  if (typeof node === 'string') {
    let match = SINGLE_PLACEHOLDER.exec(node);
    if (match) {
      const kind = match[1];
      const index = Number(match[2]);
      const list = context.media[kind];
      if (index < 1 || index > list.length) {
        throw new Error(`input_json: ${node.trim()} refers to ${kind} ${index}, but ${list.length} ${PLURAL[kind]} ${list.length === 1 ? 'is' : 'are'} connected`);
      }
      context.used.single.set(`${kind}_${index}`, list[index - 1]);
      return SENTINEL(`${kind}_${index}`);
    }
    match = LIST_PLACEHOLDER.exec(node);
    if (match) {
      const kind = match[1].slice(0, -1);
      if (!context.media[kind].length) throw new Error(`input_json: ${node.trim()} is used, but no ${PLURAL[kind]} are connected`);
      context.used.list.set(PLURAL[kind], context.media[kind]);
      return SENTINEL(PLURAL[kind]);
    }
    if (ANY_MEDIA_PLACEHOLDER.test(node)) {
      throw new Error('input_json: media placeholders such as {{image_1}} must be the whole string value');
    }
    if (HAS_PROMPT_PLACEHOLDER.test(node)) {
      if (!context.prompt) throw new Error('input_json: {{prompt}} is used, but no prompt is connected or entered');
      return node.replace(ALL_PROMPT_PLACEHOLDERS, () => context.prompt);
    }
    return node;
  }
  if (Array.isArray(node)) return node.map((item) => resolvePlaceholders(item, context));
  if (isPlainObject(node)) {
    return Object.fromEntries(Object.entries(node).map(([key, value]) => [key, resolvePlaceholders(value, context)]));
  }
  return node;
}

function modelIssues(params) {
  const issues = [];
  const endpoint = String(params.endpoint || '').trim();
  if (!endpoint) issues.push('endpoint: enter a fal.ai endpoint id such as fal-ai/flux/dev');
  else if (!fal.isValidEndpointId(endpoint)) issues.push('endpoint: not a valid fal.ai endpoint id (lowercase path such as fal-ai/flux/dev)');
  try {
    parseModelInput(params.input_json);
  } catch (err) {
    issues.push(err.message);
  }
  if (!OUTPUT_KINDS.includes(params.output_kind)) issues.push(`output_kind: "${params.output_kind}" is not a valid option`);
  return issues;
}

async function planModel(ctx, inputs, params) {
  const issues = modelIssues(params);
  if (issues.length) throw new Error(issues[0]);
  const endpoint = params.endpoint.trim();
  const media = {
    image: itemsOf(inputs, 'images'),
    video: itemsOf(inputs, 'videos'),
    audio: itemsOf(inputs, 'audios')
  };
  for (const kind of Object.keys(media)) limitCheck(media[kind], MEDIA_LIMITS[kind], PLURAL[kind]);
  const prompt = inputs.prompt ? String(inputs.prompt.value) : '';
  const context = { media, prompt, used: { single: new Map(), list: new Map() } };
  const input = resolvePlaceholders(parseModelInput(params.input_json), context);
  const entries = [];
  for (const [name, value] of context.used.single) entries.push({ placeholder: SENTINEL(name), assetIds: assetIdsOf(ctx, [value]), multiple: false });
  for (const [name, values] of context.used.list) entries.push({ placeholder: SENTINEL(name), assetIds: assetIdsOf(ctx, values), multiple: true });
  // The reserved result file gets its real kind and extension from the result (auto = first hit: video, image, audio).
  return { endpoint, input, media: entries, kind: params.output_kind, estimateUsd: null, pricing: null, keepResult: true, prompt };
}

/* ---------- definitions ---------- */

const h3Common = {
  category: 'fal',
  paid: true,
  async: true,
  experimental: true,
  timeoutMs: NODE_TIMEOUT_MS,
  available: falAvailable
};

const usdEstimate = (compute) => ({
  unit: 'usd',
  estimate: (params) => {
    try {
      const value = compute(params);
      return Number.isFinite(value) ? value : null;
    } catch (_) {
      return null;
    }
  }
});

function multiCount(ports, portId, max, label = portId) {
  return ports[portId]?.count > max ? [`${label}: at most ${max} are allowed`] : [];
}

const fluxMaxParams = [
  PROMPT_PARAM,
  { id: 'duration', kind: 'integer', min: 5, max: 20, default: 5 },
  { id: 'resolution', kind: 'select', options: ['720p', '1080p'], default: '720p' },
  { id: 'aspect_ratio', kind: 'select', options: ['auto', ...fluxMax.RATIOS], default: 'auto' },
  { id: 'reasoning_level', kind: 'select', options: ['low', 'high'], default: 'high' },
  { id: 'generate_audio', kind: 'boolean', default: true },
  SEED_PARAM
];

const upscaleNodes = upscaleLipsync.createNodes({ PRICES, common: h3Common, inspectMedia, mediaEntry, runFal, videoResult });

const definitions = [
  ...upscaleNodes.definitions,
  ...HAPPY_WAN_MODES.map((mode) => {
    const source = mode === 'edit' || mode === 'extend';
    return {
      ...h3Common,
      type: `fal.happy_wan_${mode}`,
      label: `HappyWan ${mode === 'video' ? 'video' : `${mode === 'reference' ? 'reference' : mode} video`}`,
      keywords: [...HAPPY_WAN_KEYWORDS, ...({ video: ['text to video', 'image to video', 'first frame', 'last frame'],
        reference: ['reference', 'subject', 'style'], edit: ['edit', 'restyle', 'video to video'], extend: ['extend', 'continue', 'longer'] })[mode]],
      description: `Alibaba HappyWan (Wan 4.0), also known as Black Falcon: ${
        mode === 'video' ? 'text to video or image to video with a first and/or last frame; 2–45 s.' :
        mode === 'reference' ? 'video from ordered image, video and audio references; 2–45 s.' :
        mode === 'edit' ? 'edit an existing video with optional references; output length equals the source.' :
        'continue an existing video with optional references; output is ONLY the new piece, excluding the original; 2–45 s.'
      } 480p/720p/1080p; default 720p. Input videos are billed in addition to output.`,
      inputs: [promptInput(true), ...(mode === 'video' ? [{ id: 'first_frame', type: 'image' }, { id: 'last_frame', type: 'image' }] : [
        ...(source ? [{ id: 'video', type: 'video', required: true }] : []),
        { id: 'images', type: 'image', multiple: true, max: 50 },
        { id: 'videos', type: 'video', multiple: true, max: source ? 9 : 10 },
        { id: 'audios', type: 'audio', multiple: true, max: 10 }
      ])],
      outputs: [{ id: 'video', type: 'video' }, { id: 'duration', type: 'number' }],
      params: [PROMPT_PARAM,
        { id: 'resolution', kind: 'select', options: [...happyWan.RESOLUTIONS], default: '720p' },
        ...(!source ? [{ id: 'aspect_ratio', kind: 'select', options: ['adaptive', ...happyWan.RATIOS], default: 'adaptive' }] : []),
        ...(mode !== 'edit' ? [{ id: 'duration', kind: 'integer', min: 2, max: 45, default: 5 }] : []),
        { id: 'audio', kind: 'boolean', default: true }, SAFETY_PARAM],
      cost: { unit: 'usd', history: false, estimate: (params, context) => happyWanPlanUsd(mode, params, context) },
      validate: (_params, ports = {}) => mode === 'video' ? [] : [
        ...multiCount(ports, 'images', 50), ...multiCount(ports, 'videos', source ? 9 : 10), ...multiCount(ports, 'audios', 10)
      ],
      execute: async (ctx, inputs, params) => happyWanResult(ctx, await runFal(ctx, await planHappyWan(ctx, inputs, params, mode)))
    };
  }),

  ...[false, true].map((keyframes) => ({
    ...h3Common,
    type: keyframes ? 'fal.flux3max_keyframes' : 'fal.flux3max_video',
    label: keyframes ? 'FLUX Max Keyframes' : 'FLUX Max Video',
    keywords: ['flux', 'flux.3', 'max', 'black forest labs', 'fal', 'video', 'audio', keyframes ? 'keyframes' : 'image to video'],
    description: keyframes ? 'Video with audio from a prompt and 1–10 ordered images; optional times in seconds at 24 fps. For one start image use FLUX Max Video.'
      : 'Video with audio from a prompt, optionally with a start image and an end image. 5–20 s, 720p or 1080p.',
    inputs: keyframes ? [promptInput(true), { id: 'images', type: 'image', multiple: true, required: true, max: 10 }]
      : [promptInput(true), { id: 'first_frame', type: 'image' }, { id: 'last_frame', type: 'image' }],
    outputs: [{ id: 'video', type: 'video' }],
    params: [...fluxMaxParams, ...(keyframes ? [{ id: 'keyframe_times', kind: 'text', default: '' }] : [])],
    cost: usdEstimate((params) => fluxMax.price(params.resolution, params.duration).maxTotal),
    validate: (params, { ports = {} } = {}) => keyframes ? multiCount(ports, 'images', 10) : [],
    execute: async (ctx, inputs, params) => videoResult(await runFal(ctx, await planFluxMax(ctx, inputs, params, keyframes)))
  })),
  {
    ...h3Common,
    type: 'fal.h3_video',
    label: 'H3 Max video',
    keywords: ['h3', 'max', 'minimax', 'fal', 'video', 'text to video', 'image to video', 'first frame', 'last frame', 'audio', 'turbo'],
    description:
      'MiniMax H3 Max (fal.ai): text to video, or image to video with a first and/or last frame. An audio input sets the soundtrack ' +
      '(at least 2 s, at most 15 MB). The aspect ratio only applies without a first and last frame. Model "turbo" is faster and cheaper.',
    inputs: [
      promptInput(true),
      { id: 'first_frame', type: 'image' },
      { id: 'last_frame', type: 'image' },
      { id: 'audio', type: 'audio' }
    ],
    outputs: [
      { id: 'video', type: 'video' },
      { id: 'expanded_prompt', type: 'text' }
    ],
    params: [
      PROMPT_PARAM,
      { id: 'model', kind: 'select', options: ['max', 'turbo'], default: 'max' },
      { id: 'resolution', kind: 'select', options: ['480P', '768P', '1080P'], default: '768P' },
      { id: 'aspect_ratio', kind: 'select', options: RATIOS, default: '16:9', showIf: NO_FRAMES },
      { id: 'duration', kind: 'integer', min: 5, max: 15, default: 5 },
      EXPANSION_MODE_PARAM,
      SEED_PARAM,
      SAFETY_PARAM
    ],
    cost: usdEstimate((params) => secondsPrice(h3VideoPrice(params), params.duration)),
    execute: async (ctx, inputs, params) => {
      const plan = await planH3Video(ctx, inputs, params);
      return videoResult(await runFal(ctx, plan), { withExpanded: true, prompt: plan.prompt });
    }
  },
  {
    ...h3Common,
    type: 'fal.h3_reference',
    label: 'H3 Max reference video',
    keywords: ['h3', 'max', 'minimax', 'fal', 'reference', 'video', 'subject', 'style', 'motion', 'audio'],
    description:
      'MiniMax H3 Max reference to video (fal.ai). Refer to the references in the prompt by kind and connection order: ' +
      '"Image 1", "Video 1", "Audio 1". Up to 9 images, 3 videos and 3 audios, 12 files together; videos and audios 2 to 15 s each, ' +
      '15 s together. The optional single audio input is Audio 1 and maps once per list item; audios follow it. ' +
      'duration_from_audio uses the length of Audio 1 (rounded up, 5 to 15 s). Other audio formats are converted to WAV with ffmpeg. ' +
      'Reference tokens above the free allowance are not part of the cost estimate.',
    inputs: [
      promptInput(true),
      { id: 'audio', type: 'audio' },
      { id: 'images', type: 'image', multiple: true, max: MAX_REF_IMAGES },
      { id: 'videos', type: 'video', multiple: true, max: MAX_REF_VIDEOS },
      { id: 'audios', type: 'audio', multiple: true, max: MAX_REF_AUDIOS }
    ],
    outputs: [
      { id: 'video', type: 'video' },
      { id: 'expanded_prompt', type: 'text' }
    ],
    params: [
      PROMPT_PARAM,
      { id: 'resolution', kind: 'select', options: ['480P', '768P', '1080P'], default: '768P' },
      { id: 'aspect_ratio', kind: 'select', options: ['adaptive', ...RATIOS], default: 'adaptive' },
      { id: 'duration', kind: 'integer', min: 5, max: 15, default: 5 },
      { id: 'duration_from_audio', kind: 'boolean', default: false, cacheOmitDefault: true },
      EXPANSION_MODE_PARAM,
      SEED_PARAM,
      SAFETY_PARAM
    ],
    cost: {
      unit: 'usd',
      estimate: (params, context) => {
        try {
          return h3ReferencePlanUsd(params, context);
        } catch (_) {
          return null;
        }
      }
    },
    validate: (_params, ports) => {
      const issues = [
        ...multiCount(ports, 'images', MAX_REF_IMAGES),
        ...multiCount(ports, 'videos', MAX_REF_VIDEOS),
        ...multiCount({ audios: { count: (ports.audio?.count || 0) + (ports.audios?.count || 0) } }, 'audios', MAX_REF_AUDIOS)
      ];
      const total = (ports.images?.count || 0) + (ports.videos?.count || 0) + (ports.audio?.count || 0) + (ports.audios?.count || 0);
      if (total > MAX_REF_FILES) issues.push(`images, videos and audios together: at most ${MAX_REF_FILES} files are allowed`);
      return issues;
    },
    execute: async (ctx, inputs, params) => {
      const plan = await planH3Reference(ctx, inputs, params);
      return videoResult(await runFal(ctx, plan), { withExpanded: true, prompt: plan.prompt });
    }
  },
  {
    ...h3Common,
    type: 'fal.h3_lipsync',
    label: 'H3 Max lip sync',
    keywords: ['h3', 'max', 'minimax', 'fal', 'lip sync', 'lipsync', 'talking', 'portrait', 'speech', 'avatar'],
    description:
      'MiniMax H3 Max lip sync (fal.ai): a portrait image speaks the connected audio (at least 5 s, up to 15 min). ' +
      'The video is as long as the audio. Price per generated second, 1.2 times above 15 s; the estimate appears once the audio is known.',
    inputs: [
      { id: 'image', type: 'image', required: true },
      { id: 'audio', type: 'audio', required: true }
    ],
    outputs: [{ id: 'video', type: 'video' }],
    params: [
      { id: 'resolution', kind: 'select', options: ['480P', '768P', '1080P', '2K'], default: '768P' },
      { id: 'transcription', kind: 'boolean', default: false },
      SEED_PARAM,
      SAFETY_PARAM
    ],
    cost: {
      unit: 'usd',
      // the length of the audio decides: known from context.inputs where the plan has it, else unknown
      estimate: (params, context) => {
        try {
          return lipsyncPlanUsd(params, context);
        } catch (_) {
          return null;
        }
      },
      // never a guess from the last run of the node type: that run's price belongs to other audio (and for a list it is the sum of all items)
      history: false
    },
    execute: async (ctx, inputs, params) => videoResult(await runFal(ctx, await planH3Lipsync(ctx, inputs, params)))
  },
  {
    ...h3Common,
    type: 'fal.h3_camera',
    label: 'H3 Max camera move',
    keywords: ['h3', 'max', 'minimax', 'fal', 'camera', 'orbit', 'dolly', 'crane', 'trajectory', 'multi-angle', 'image to video'],
    description:
      'MiniMax H3 Max camera controls (fal.ai): the scene of the image stays frozen while the camera moves along a preset or a custom path. ' +
      'Presets are keyframe lists {time 0..1, azimuth, elevation, distance}: orbit_left/right = azimuth -90/+90, orbit_360 = +360, ' +
      'dolly_in/out = distance 1 to 0.5/1.5, crane_up/down = elevation 0 to 30 / 30 to 0. Custom: 2 to 12 keyframes as JSON. ' +
      'A blank prompt lets fal use "only the camera moves".',
    inputs: [{ id: 'image', type: 'image', required: true }, promptInput(false)],
    outputs: [
      { id: 'video', type: 'video' },
      { id: 'expanded_prompt', type: 'text' }
    ],
    params: [
      PROMPT_PARAM,
      { id: 'preset', kind: 'select', options: CAMERA_PRESET_NAMES, default: 'orbit_right' },
      {
        id: 'trajectory',
        kind: 'code',
        default: JSON.stringify(CAMERA_PRESETS.orbit_right, null, 2),
        showIf: { param: 'preset', equals: 'custom' }
      },
      { id: 'duration', kind: 'integer', min: 3, max: 15, default: 5 },
      { id: 'resolution', kind: 'select', options: ['480P', '768P', '1080P'], default: '480P' },
      EXPANSION_MODE_PARAM,
      SEED_PARAM,
      SAFETY_PARAM
    ],
    cost: usdEstimate((params) => secondsPrice(PRICES.max[params.resolution], params.duration)),
    validate: (params) => {
      if (params.preset !== 'custom') return [];
      try {
        parseTrajectory(params.trajectory);
        return [];
      } catch (err) {
        return [err.message];
      }
    },
    execute: async (ctx, inputs, params) => {
      const plan = await planH3Camera(ctx, inputs, params);
      return videoResult(await runFal(ctx, plan), { withExpanded: true, prompt: plan.prompt });
    }
  },
  {
    ...h3Common,
    type: 'fal.h3_extend',
    label: 'H3 Max extend video',
    keywords: ['h3', 'max', 'minimax', 'fal', 'extend', 'continue', 'continuation', 'video', 'longer'],
    description:
      'MiniMax H3 Max extend video (fal.ai): adds new footage after the source video (1.625 to 60 s, at most 50 MB). Describe what happens next, ' +
      'not the source. Output "extended" returns source plus new footage, "continuation" only the new part.',
    inputs: [{ id: 'video', type: 'video', required: true }, promptInput(true)],
    outputs: [
      { id: 'video', type: 'video' },
      { id: 'expanded_prompt', type: 'text' }
    ],
    params: [
      PROMPT_PARAM,
      { id: 'output', kind: 'select', options: ['extended', 'continuation'], default: 'extended' },
      { id: 'duration', kind: 'integer', min: 5, max: 15, default: 5 },
      { id: 'resolution', kind: 'select', options: ['480P', '768P', '1080P', '2K'], default: '768P' },
      { id: 'aspect_ratio', kind: 'select', options: ['auto', ...RATIOS], default: 'auto' },
      EXPANSION_FLAG_PARAM,
      SEED_PARAM,
      SAFETY_PARAM
    ],
    cost: usdEstimate((params) => secondsPrice(PRICES.max[params.resolution], params.duration)),
    execute: async (ctx, inputs, params) => {
      const plan = await planH3Extend(ctx, inputs, params);
      return videoResult(await runFal(ctx, plan), { withExpanded: true, prompt: plan.prompt });
    }
  },
  {
    ...h3Common,
    type: 'fal.h3_insert',
    label: 'H3 Max insert scene',
    keywords: ['h3', 'max', 'minimax', 'fal', 'insert', 'scene', 'inpaint', 'video', 'edit'],
    description:
      'MiniMax H3 Max insert scene (fal.ai): generates a new scene at start_time and resumes the source at resume_time. ' +
      'Only the new scene (5 to 13 s) is billed. Optional references: up to 9 images and 3 videos.',
    inputs: [
      { id: 'video', type: 'video', required: true },
      promptInput(false),
      { id: 'images', type: 'image', multiple: true, max: MAX_REF_IMAGES },
      { id: 'videos', type: 'video', multiple: true, max: MAX_REF_VIDEOS }
    ],
    outputs: [
      { id: 'video', type: 'video' },
      { id: 'expanded_prompt', type: 'text' }
    ],
    params: [
      PROMPT_PARAM,
      { id: 'start_time', kind: 'number', min: MIN_TIME, max: 60, step: 0.125, default: 2 },
      { id: 'resume_time', kind: 'number', min: MIN_TIME, max: 60, step: 0.125, default: 2 },
      { id: 'duration', kind: 'number', min: 5, max: 13, step: 0.5, default: 5 },
      { id: 'resolution', kind: 'select', options: ['480p', '768p'], default: '768p' },
      { id: 'color_match', kind: 'boolean', default: true },
      EXPANSION_FLAG_PARAM,
      SEED_PARAM
    ],
    cost: usdEstimate((params) => secondsPrice(PRICES.insert[params.resolution], params.duration)),
    validate: (params, ports) => [
      ...insertTimeIssues(params),
      ...multiCount(ports, 'images', MAX_REF_IMAGES),
      ...multiCount(ports, 'videos', MAX_REF_VIDEOS)
    ],
    execute: async (ctx, inputs, params) => {
      const plan = await planH3Insert(ctx, inputs, params);
      return videoResult(await runFal(ctx, plan), { withExpanded: true, prompt: plan.prompt });
    }
  },
  {
    ...h3Common,
    type: 'fal.h3_3d',
    label: 'H3 Max 3D to video',
    keywords: ['h3', 'max', 'minimax', 'fal', '3d', 'blender', 'proxy', 'previz', 'video'],
    description:
      'MiniMax H3 Max 3D to video (fal.ai): turns a Blender proxy video (at most 15 s) into a finished shot; camera and movement come from the video. ' +
      'Optional references (up to 8 images); without them fal generates up to max_generated_reference_images itself. ' +
      'The estimate covers the video seconds (minimum 5 s) only, not generated reference images or reference tokens.',
    inputs: [
      { id: 'video', type: 'video', required: true },
      promptInput(false),
      { id: 'images', type: 'image', multiple: true, max: MAX_3D_IMAGES }
    ],
    outputs: [{ id: 'video', type: 'video' }],
    params: [
      PROMPT_PARAM,
      { id: 'resolution', kind: 'select', options: ['480P', '768P', '1080P'], default: '768P' },
      { id: 'max_generated_reference_images', kind: 'integer', min: 1, max: 8, default: 2 }
    ],
    cost: usdEstimate(() => null),
    validate: (params, ports) => [
      ...multiCount(ports, 'images', MAX_3D_IMAGES),
      ...(!ports.prompt?.connected && [...String(params.prompt || '')].length > MAX_3D_PROMPT ? [`prompt: at most ${MAX_3D_PROMPT} characters are allowed`] : [])
    ],
    execute: async (ctx, inputs, params) => videoResult(await runFal(ctx, await planH33d(ctx, inputs, params)))
  },
  {
    ...h3Common,
    type: 'fal.h3_style',
    label: 'H3 Max style video',
    keywords: ['h3', 'max', 'minimax', 'fal', 'style', 'vhs', 'retro', 'toon', 'low poly', 'hand drawn', 'pixel', '16 bit', 'video'],
    description:
      'MiniMax H3 Max style videos (fal.ai): VHS (with tape damage level), retro 70s toon, low poly, hand drawn and 16-bit pixel. ' +
      'The style is applied automatically: describe scene, action, camera and sound. An optional first frame sets the canvas; the aspect ratio only applies without it.',
    inputs: [promptInput(true), { id: 'first_frame', type: 'image' }],
    outputs: [{ id: 'video', type: 'video' }],
    params: [
      PROMPT_PARAM,
      { id: 'style', kind: 'select', options: STYLES, default: 'vhs' },
      { id: 'damage_level', kind: 'select', options: ['light', 'medium', 'heavy'], default: 'medium', showIf: { param: 'style', equals: 'vhs' } },
      { id: 'aspect_ratio', kind: 'select', options: RATIOS, default: '16:9', showIf: NO_FIRST_FRAME },
      { id: 'duration', kind: 'integer', min: 5, max: 15, default: 5 },
      SEED_PARAM
    ],
    cost: usdEstimate((params) => secondsPrice(PRICES.style, params.duration)),
    execute: async (ctx, inputs, params) => videoResult(await runFal(ctx, await planH3Style(ctx, inputs, params)))
  },
  {
    ...h3Common,
    type: 'fal.depth_map',
    label: 'Depth map (fal)',
    keywords: ['depth', 'depth map', 'depth anything', 'parallax', '3d effect', 'distance', 'near far', 'grayscale', 'fal'],
    description:
      'Makes a depth map of an image with Depth Anything V2 (fal.ai): one image in, one grayscale image out, bright = near, dark = far. ' +
      'Connect it to the "depth" input of "Still image zoom (local)" for the parallax motions. Open to participants (the cost counts against ' +
      'their budget). The price is an estimate in the cent range (about 0.01 USD): the price page of fal.ai does not give a usable figure.',
    inputs: [{ id: 'image', type: 'image', required: true }],
    outputs: [{ id: 'depth', type: 'image' }],
    // `enabled` off: nothing is sent or paid and the output stays empty; an optional input behind it (the depth input of the
    // still image zoom) then works without a map. This is the switch of the parallax in the starter template.
    params: [{ id: 'enabled', kind: 'boolean', default: true }],
    emptyOutputs: (params) => (params.enabled === false ? ['depth'] : []),
    emptyOutputsSwitched: true,
    cost: usdEstimate((params) => (params.enabled === false ? 0 : PRICES.depthMap.usd)),
    execute: async (ctx, inputs, params) => {
      if (params.enabled === false) {
        ctx.log('Depth map is switched off: nothing is sent');
        return { variants: [{}], cost: { usd: 0 } };
      }
      const outcome = await runFal(ctx, await planDepthMap(ctx, inputs));
      return { variants: [{ depth: outcome.value }], cost: outcome.cost };
    }
  },
  {
    ...h3Common,
    experimental: false, // all four models ran live (2026-10-03); the list marks SAM 3D on its own
    type: 'fal.image_to_3d',
    label: 'Image to 3D',
    keywords: ['3d', 'glb', 'mesh', 'model', 'object', 'figure', 'product', 'tripo', 'hunyuan', 'meshy', 'sam', 'image to 3d', 'photo to 3d', 'fal'],
    description:
      'Turns an image into a 3D model (GLB) with fal.ai: Tripo H3.1, Hunyuan 3D Pro 3.1, Meshy 7.1 or SAM 3D Objects (experimental). ' +
      'The front image is required; left, back and right views are optional and improve the back of the model (Tripo needs them in that order without a gap, ' +
      'SAM 3D takes none). Result: the GLB and a preview image of it (the render of the provider; for SAM 3D, or when that render is missing, a view from the front that the app draws itself). ' +
      'Texture and PBR cost extra; the estimate follows the choices.',
    inputs: [
      { id: 'image', type: 'image', required: true },
      { id: 'left', type: 'image', multiple: true, max: 1, limitBy: { param: 'model', capability: 'left' } },
      { id: 'back', type: 'image', multiple: true, max: 1, limitBy: { param: 'model', capability: 'back' } },
      { id: 'right', type: 'image', multiple: true, max: 1, limitBy: { param: 'model', capability: 'right' } }
    ],
    outputs: [
      { id: 'model', type: 'model3d' },
      { id: 'preview', type: 'image' }
    ],
    params: [
      // noDefaultEntry: the node names its model itself (Tripo), the list has no "default" entry of the configuration
      { id: 'model', kind: 'select', optionsSource: 'image-to-3d-models', default: DEFAULT_IMAGE3D_MODEL, inline: true, noDefaultEntry: true },
      { id: 'object', kind: 'text', default: '', inline: true, showIf: { param: 'model', equals: 'sam3d_objects' } },
      { id: 'texture', kind: 'boolean', default: true },
      { id: 'pbr', kind: 'boolean', default: false, showIf: { all: [{ param: 'model', in: ['tripo_h31', 'hunyuan_pro31', 'meshy_71'] }, { param: 'texture', equals: true }] } },
      { id: 'detail', kind: 'select', options: ['standard', 'detailed'], default: 'standard', showIf: { param: 'model', equals: 'tripo_h31' } },
      { id: 'face_count', kind: 'integer', min: 100, max: 2000000, optional: true, default: null, showIf: { param: 'model', in: ['tripo_h31', 'hunyuan_pro31', 'meshy_71'] } },
      { ...SEED_PARAM, showIf: { param: 'model', in: ['tripo_h31', 'sam3d_objects'] } }
    ],
    cost: {
      unit: 'usd',
      // Hunyuan adds a surcharge for extra views: the plan knows which views are connected (context.connected)
      estimate: (params, context) => {
        try {
          const views = context?.connected instanceof Set ? VIEW_PORTS.filter((id) => context.connected.has(id)).length : NaN;
          return image3dEstimate(params, views);
        } catch (_) {
          return null;
        }
      },
      // the price follows the model and the options: never guessed from the last result of the node type
      history: false
    },
    limitsFor: image3dLimits,
    validate: (params, ports) => image3dIssues(params, Object.fromEntries(VIEW_PORTS.map((id) => [id, ports[id]?.count || 0]))),
    execute: async (ctx, inputs, params) => {
      const outcome = await runFal(ctx, await planImageTo3d(ctx, inputs, params));
      const variant = { model: outcome.value };
      // the preview image is the second result of the job (the render of the provider, else the one the poller drew from the
      // GLB); it is missing only when both failed, and a node behind it then stops with OUTPUT_EMPTY (see the engine)
      if (outcome.ids.length > 1) variant.preview = await assets.valueFromAsset(ctx.sessionId, outcome.ids[1]);
      return { variants: [variant], cost: outcome.cost };
    }
  },
  {
    ...h3Common,
    type: 'fal.remove_background',
    label: 'Remove background (fal)',
    keywords: ['remove background', 'background', 'cutout', 'transparent', 'png', 'alpha', 'isolate', 'fal', 'bria', 'rmbg'],
    description:
      'Removes the background of an image with Bria RMBG 2.0 (fal.ai): one image in, one PNG with a transparent background out. ' +
      'It needs no Higgsfield account and is open to participants (the cost counts against their budget). Flat price per image.',
    inputs: [{ id: 'image', type: 'image', required: true }],
    outputs: [{ id: 'image', type: 'image' }],
    params: [],
    cost: usdEstimate(() => PRICES.removeBackground.usd),
    execute: async (ctx, inputs) => {
      const outcome = await runFal(ctx, await planRemoveBackground(ctx, inputs));
      return { variants: [{ image: outcome.value }], cost: outcome.cost };
    }
  },
  {
    ...h3Common,
    type: 'fal.video_segment',
    available: videoSegmentAvailable,
    label: 'Segment video',
    keywords: ['segment', 'mask', 'matte', 'cutout', 'rotoscope', 'roto', 'alpha', 'transparent', 'sam', 'sam 3', 'isolate', 'video', 'fal'],
    description:
      'Cuts a named object out of a video with SAM 3 (fal.ai) and follows it through the clip: "cutout" is a WebM with a transparent background, ' +
      '"mask" a black and white video (the object white) for editing software, "cutout_black" the object on black as MP4. ' +
      'Only the first max_seconds (at most 60) are used, at most 30 frames per second, without sound; the video is prepared with ffmpeg first. ' +
      'Price: 0.005 USD per 16 frames (about 0.075 USD for 10 s at 24 fps). The estimate is an upper bound until the video is prepared.',
    inputs: [{ id: 'video', type: 'video', required: true }],
    outputs: [{ id: 'video', type: 'video' }],
    params: [
      { id: 'object', kind: 'text', default: '', inline: true },
      { id: 'output', kind: 'select', options: SEGMENT_OUTPUT_IDS, default: 'cutout', inline: true },
      { id: 'max_seconds', kind: 'integer', min: SEGMENT_SECONDS.min, max: SEGMENT_SECONDS.max, default: SEGMENT_SECONDS.default },
      { id: 'threshold', kind: 'number', min: SEGMENT_THRESHOLD.min, max: SEGMENT_THRESHOLD.max, step: 0.05, default: SEGMENT_THRESHOLD.default }
    ],
    cost: {
      unit: 'usd',
      // an upper bound from max_seconds and, where the plan knows it, the length of the connected video (context.inputs)
      estimate: (params, context) => {
        try {
          return segmentBound(params, context);
        } catch (_) {
          return null;
        }
      },
      // the price follows the length of this video: never guessed from the last result of the node type
      history: false
    },
    validate: (params) => segmentIssues(params),
    execute: async (ctx, inputs, params) => {
      const outcome = await runFal(ctx, await planVideoSegment(ctx, inputs, params));
      return videoResult(outcome);
    }
  },
  {
    ...h3Common,
    // the length of the video sets the price: without ffprobe an upload has none (the ledger names no length for it), so the node needs the tools like fal.video_segment
    available: videoEditAvailable,
    // the price of the models of OpenRouter (Runway Aleph 2.0, FLUX Video Edit) comes from their model list, read when the plan is made
    prepare: (params) => (params && openrouterEdit(params.model) ? videoNodeModels.load() : undefined),
    type: 'fal.video_edit',
    label: 'Edit video with references',
    keywords: ['edit', 'video', 'replace', 'person', 'people', 'swap', 'reference', 'references', 'kling', 'o3', 'wan', 'gemini', 'omni', 'runway', 'aleph', 'flux', 'element', 'character', 'weather', 'clothes', 'object', 'parts', 'long', 'fal', 'openrouter'],
    description:
      'Edits an existing video (fal.ai, Runway Aleph and FLUX Video Edit through OpenRouter): the motion and the camera stay, people, objects, weather or light change. ' +
      'Kling O3: a prompt and up to 4 reference images (people or objects, or a style); write "Image 1", "Image 2" and "Video" in the prompt. ' +
      'Wan Replace: replaces the main person by the person of one image, no prompt. Gemini Omni: changes the video by text alone (at most 10 s), no images. ' +
      `Runway Aleph 2.0: changes the video by text, no images yet; one run takes ${alephEdit.LIMITS.maxSeconds} s at the most and costs at least ` +
      `${alephEdit.priceFor(alephEdit.FACTS.billedMinimumSeconds).toFixed(2)} USD (OpenRouter bills at least ${alephEdit.FACTS.billedMinimumSeconds} s). ` +
      `FLUX Video Edit: changes the video by text, never images; one run takes ${fluxEdit.LIMITS.maxSeconds} s at the most and costs ${fluxEdit.FACTS.perSecondUsd.toFixed(2)} USD per second ` +
      `of the video, billed by its length with no minimum (3 s = ${fluxEdit.priceFor(3).toFixed(2)} USD); the sound of the video stays. ` +
      'A video that is longer than the model takes can be edited in parts. ' +
      'The result is as long as the video; price per second. This is not "H3 Max reference video": that one makes a new clip.',
    inputs: [
      { id: 'video', type: 'video', required: true },
      { id: 'images', type: 'image', multiple: true, max: EDIT_MODELS.kling_o3.maxImages },
      promptInput(false)
    ],
    outputs: [{ id: 'video', type: 'video' }],
    params: [
      { id: 'model', kind: 'select', options: EDIT_MODEL_IDS, default: 'kling_o3', inline: true },
      { ...PROMPT_PARAM, showIf: { param: 'model', in: [...EDIT_PROMPT_MODELS] } },
      { id: 'quality', kind: 'select', options: EDIT_QUALITIES, default: 'standard', showIf: { param: 'model', equals: 'kling_o3' } },
      { id: 'image_role', kind: 'select', options: EDIT_IMAGE_ROLES, default: 'elements', showIf: { param: 'model', equals: 'kling_o3' } },
      { id: 'keep_audio', kind: 'boolean', default: true, showIf: { param: 'model', equals: 'kling_o3' } },
      { id: 'resolution', kind: 'select', options: GEMINI_RESOLUTIONS, default: '720p', showIf: { param: 'model', equals: 'gemini_omni' } },
      { id: 'wan_resolution', kind: 'select', options: WAN_RESOLUTIONS, default: '480p', showIf: { param: 'model', equals: 'wan_replace' } },
      { id: 'cut_to_limit', kind: 'boolean', default: false, showIf: { param: 'model', in: [...EDIT_LIMITED_MODELS] } },
      // WP41: a video longer than the model takes is edited in parts; wins over `cut_to_limit` when both are on
      { id: 'in_parts', kind: 'boolean', default: false, showIf: { param: 'model', in: [...EDIT_LIMITED_MODELS] } },
      { id: 'redo_parts', kind: 'text', default: '', showIf: { all: [{ param: 'model', in: [...EDIT_LIMITED_MODELS] }, { param: 'in_parts', equals: true }] } }
    ],
    cost: {
      unit: 'usd',
      // per second times the length of the video that is sent: known where the plan holds the connected video (context.inputs)
      estimate: (params, context) => {
        try {
          return videoEditPlanUsd(params, context);
        } catch (_) {
          return null;
        }
      },
      // the price follows the length of this video: never guessed from the last result of the node type
      history: false
    },
    validate: (params, ports) => {
      const issues = videoEditCountIssues(params, ports.images?.count || 0, {
        hasPrompt: Boolean(ports.prompt?.connected) || Boolean(String(params.prompt || '').trim()),
        promptConnected: Boolean(ports.prompt?.connected)
      });
      // the numbers of the parts that are made again (only where the switch is on and the model can work in parts)
      if (partsWanted(params) && editParts.parseRedoParts(params.redo_parts) === null) {
        issues.push({ code: 'VIDEO_EDIT_PARTS_REDO_INVALID', message: 'redo_parts: write the numbers of the parts, for example 2 or 2, 4' });
      }
      // the models of OpenRouter reach the video through an address of this server
      if (openrouterEdit(params.model) && !String(process.env.PUBLIC_BASE_URL || '').trim()) {
        issues.push({ level: 'warning', code: 'public_base_url', message: `${EDIT_MODELS[params.model].name} reads the video from an address of this server and needs PUBLIC_BASE_URL` });
      }
      // a typed prompt over the longest prompt of the model (a connected text is measured when the node runs)
      const chosen = EDIT_MODELS[params.model];
      const typed = [...String(params.prompt || '').trim()].length;
      if (chosen?.maxPrompt && !ports.prompt?.connected && typed > chosen.maxPrompt) {
        issues.push({
          code: 'VIDEO_EDIT_PROMPT_TOO_LONG',
          port: 'prompt',
          data: { model: chosen.name, max: chosen.maxPrompt, found: typed },
          message: `prompt: ${chosen.name} takes at most ${chosen.maxPrompt} characters (got ${typed})`
        });
      }
      return issues;
    },
    execute: async (ctx, inputs, params) => {
      // the key of the chosen model: Aleph and FLUX Video Edit run through OpenRouter, the others through fal.ai (the tool checks the key as well)
      if (openrouterEdit(params.model)) {
        if (!or.hasKey()) throw new Error('OPENROUTER_API_KEY is not set');
        if (!String(process.env.PUBLIC_BASE_URL || '').trim()) {
          const { name } = EDIT_MODELS[params.model];
          throw editError('VIDEO_EDIT_PUBLIC_URL', `${name} reads the video from an address of this server: set PUBLIC_BASE_URL. Nothing was uploaded or charged.`, { model: name });
        }
        await videoNodeModels.load();
      } else if (!fal.hasKey()) {
        throw new Error(fal.MISSING_KEY_MESSAGE);
      }
      const plan = await planVideoEdit(ctx, inputs, params, { allowParts: true });
      if (plan.parts) return videoResult(await runEditParts(ctx, plan, params));
      return videoResult(plan.openrouter ? await runOpenRouterEdit(ctx, plan) : await runFal(ctx, plan));
    }
  },
  {
    ...h3Common,
    type: 'fal.model',
    label: 'fal.ai model (free)',
    keywords: ['fal', 'fal.ai', 'model', 'endpoint', 'api', 'custom', 'flux', 'kling', 'any model', 'free'],
    description:
      'Runs any fal.ai queue endpoint. input_json is the model input as a JSON object. Placeholders are replaced after the JSON is parsed: ' +
      'a string that is exactly {{image_1}}, {{video_2}} or {{audio_1}} becomes the uploaded URL of that connection (in order), ' +
      '{{images}}, {{videos}} or {{audios}} the list of URLs, and {{prompt}} inside a string is replaced by the prompt. Only referenced media are uploaded. ' +
      'The cost is unknown and not estimated.',
    inputs: [
      promptInput(false),
      { id: 'images', type: 'image', multiple: true, max: MAX_MODEL_IMAGES },
      { id: 'videos', type: 'video', multiple: true, max: MAX_MODEL_VIDEOS },
      { id: 'audios', type: 'audio', multiple: true, max: MAX_MODEL_AUDIOS }
    ],
    outputs: [
      { id: 'media', type: 'any' },
      { id: 'json', type: 'text' }
    ],
    params: [
      { id: 'endpoint', kind: 'text', default: '', inline: true },
      PROMPT_PARAM,
      { id: 'input_json', kind: 'code', default: '{\n  "prompt": "{{prompt}}"\n}' },
      { id: 'output_kind', kind: 'select', options: OUTPUT_KINDS, default: 'auto' }
    ],
    cost: usdEstimate(() => null),
    validate: (params, ports) => [
      ...modelIssues(params),
      ...multiCount(ports, 'images', MAX_MODEL_IMAGES),
      ...multiCount(ports, 'videos', MAX_MODEL_VIDEOS),
      ...multiCount(ports, 'audios', MAX_MODEL_AUDIOS)
    ],
    execute: async (ctx, inputs, params) => {
      const outcome = await runFal(ctx, await planModel(ctx, inputs, params));
      const json = typeof outcome.meta?.resultJson === 'string' ? outcome.meta.resultJson : '';
      return {
        variants: [{ media: outcome.value, json: textValue(json.slice(0, MAX_RESULT_JSON)) }],
        cost: outcome.cost
      };
    }
  }
];

function registerAll(registry) {
  for (const definition of definitions) registry.register(definition);
}

module.exports = {
  definitions,
  registerAll,
  planUpscaleImage: upscaleNodes.planImage,
  planUpscaleVideo: upscaleNodes.planVideo,
  planKlingLipsync: upscaleNodes.planKling,
  planKlingAvatar: upscaleNodes.planAvatar,
  PRICES,
  CAMERA_PRESETS,
  CAMERA_PRESET_NAMES,
  STYLES,
  MAX_RESULT_JSON,
  parseTrajectory,
  trajectoryFor,
  parseModelInput,
  resolvePlaceholders,
  planFluxMax,
  planHappyWan,
  inspectHappyWanMedia: inspectMedia,
  planH3Video,
  planH3Reference,
  planH3Lipsync,
  lipsyncUsd,
  lipsyncPlanUsd,
  planH3Camera,
  planH3Extend,
  planH3Insert,
  planH33d,
  planH3Style,
  planRemoveBackground,
  planDepthMap,
  planVideoSegment,
  planVideoEdit,
  translateEditPrompt,
  videoEditTarget,
  videoEditPlanUsd,
  videoEditCountIssues,
  EDIT_MODELS,
  planImageTo3d,
  SEGMENT_OUTPUTS,
  segmentIssues,
  segmentObject,
  segmentUsd,
  segmentBound,
  IMAGE3D_MODELS,
  IMAGE3D_MODEL_IDS,
  DEFAULT_IMAGE3D_MODEL,
  image3dEstimate,
  image3dOptions,
  image3dIssues,
  planModel
};
