'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const vivix = require('../vivix');
const media = require('../ffmpeg');
const assets = require('./assets');
const costs = require('../costs');
const budget = require('../budget');

// Vivix promotional prices, as of 2026-12-07
const RATES = Object.freeze({
  'vivix-w1.2': [0.005, 0.010, 0.015],
  'vivix-w1.2-auto': [0.009, 0.019, 0.0285],
  'vivix-w1.2-fast': [0.016, 0.030, 0.045],
  'vivix-w1.2-ultrafast': [0.028, 0.040, 0.060]
});
const REFERENCE_RATES = Object.freeze({ image: 0.015, audioBlock: 0.003, video: [0.06, 0.09, 0.12] });
const MODELS = [...Object.keys(RATES), 'vivix-a1'];
const RESOLUTIONS = ['720p', '1080p', '1440p'];
const RATIOS = ['16:9', '9:16', '1:1', '4:3', '3:4'];
const itemsOf = (value) => value?.type === 'list' ? value.items || [] : value ? [value] : [];
const round = (value) => Math.round(value * 1e8) / 1e8;
function price(params, { images = 0, audioSeconds = 0, videoSeconds = 0 } = {}) {
  const model = params.model || 'vivix-w1.2';
  if (model === 'vivix-a1') return null;
  const tier = RESOLUTIONS.indexOf(params.resolution || '720p');
  if (!RATES[model] || tier < 0) return null;
  // Auto always uses its own rate, including when the provider routes it to Fast or Ultra Fast.
  // The price table only names ref_images: first/last keyframes do not add the reference-image fee.
  return round(RATES[model][tier] * (params.duration ?? 5) + (images ? REFERENCE_RATES.image * (1 + Math.max(0, images - 5)) : 0) +
    Math.ceil(audioSeconds / 5) * REFERENCE_RATES.audioBlock + videoSeconds * REFERENCE_RATES.video[tier]);
}
function estimate(params, context = {}) {
  if (params.model === 'vivix-a1') return null;
  const count = (port, max) => {
    if (context.inputs?.[port]) return itemsOf(context.inputs[port]).length;
    const graph = context.workflow?.graph || context.workflow;
    const edges = graph?.edges?.filter((edge) => edge.to?.node === context.nodeId && edge.to?.port === port) || [];
    // A connected upstream list may still be unresolved: reserve the full port capacity.
    if (edges.length) {
      const registry = require('./registry');
      let count = 0;
      for (const edge of edges) {
        const source = graph.nodes?.find((node) => node.id === edge.from.node);
        const output = source && registry.get(source.type)?.outputs.find((output) => output.id === edge.from.port);
        count += !output || output.type.endsWith('[]') ? max : 1;
      }
      return Math.min(max, count);
    }
    return context.connected?.has(port) ? max : 0;
  };
  return { usd: price(params, { images: count('images', 8), audioSeconds: Math.min(20, count('audio', 4) * 15), videoSeconds: Math.min(20, count('videos', 4) * 15) }) };
}
function problems(params, ports, lang) {
  const errors = [];
  const add = (key, port) => errors.push({ code: `vivix_${key}`, ...(port ? { port } : {}), message: vivix.message(key, lang) });
  const connected = (id) => Boolean(ports[id]?.connected);
  if (!connected('prompt') && !String(params.prompt || '').trim()) add('prompt', 'prompt');
  const model = params.model || 'vivix-w1.2';
  if (!MODELS.includes(model)) add('limits', 'model');
  if (model === 'vivix-a1') {
    if (!connected('first_frame') && !connected('images')) add('image', 'first_frame');
    if (!connected('audio')) add('audio', 'audio');
    if (!['720p', '480p'].includes(params.resolution || '720p')) add('resolution', 'resolution');
    if (!['16:9', '9:16'].includes(params.aspect_ratio || '16:9')) add('ratio', 'aspect_ratio');
  } else {
    if ((connected('first_frame') || connected('last_frame')) && ['images', 'audio', 'videos'].some(connected)) add('combination');
    const duration = params.duration ?? 5;
    if (!Number.isInteger(duration) || duration < 5 || duration > 15 || !RESOLUTIONS.includes(params.resolution || '720p') ||
        !RATIOS.includes(params.aspect_ratio || '16:9') || !['standard', 'enhanced'].includes(params.pe_mode || 'standard') ||
        (params.seed !== null && params.seed !== undefined && params.seed !== '' && (!Number.isInteger(Number(params.seed)) || Number(params.seed) < 0 || Number(params.seed) > 2147483647))) add('limits');
  }
  for (const [port, max] of [['images', 8], ['audio', 4], ['videos', 4], ['first_frame', 1], ['last_frame', 1]]) if (ports[port]?.count > max) add('limits', port);
  return errors;
}
function createDefinition(options = {}) {
  const api = options.api || vivix.createClient(options);
  const journal = options.journal || ((entry) => costs.recordCost(entry));
  const runProcess = options.runProcess || media.runProcess;
  const binaries = options.binaries || media.binaries;
  const probe = options.probe || (async (file, signal, lang) => {
    const command = binaries().ffprobe;
    if (!command) throw new Error(vivix.message('ffprobe', lang));
    const { stdout } = await runProcess(command, ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', file], { signal, timeoutMs: 30000 });
    const data = JSON.parse(stdout);
    return { duration: Number(data.format?.duration), video: data.streams?.find((stream) => stream.codec_type === 'video') };
  });
  const wOnly = { param: 'model', in: Object.keys(RATES) };
  return {
    type: 'video.vivix', category: 'video', provider: 'vivix', label: 'Vivix Video',
    description: 'Generate W1.2 video from text, references or keyframes, or an A1 talking avatar from an image and audio. A1: ideal first frame 1280×672 or 672×1280; price unknown.',
    keywords: ['vivix', 'video', 'text to video', 'image to video', 'avatar', 'talking head', 'lip sync'],
    inputs: [{ id: 'prompt', type: 'text', required: true, param: 'prompt' }, { id: 'images', type: 'image', multiple: true, max: 8 },
      { id: 'audio', type: 'audio', multiple: true, max: 4 }, { id: 'videos', type: 'video', multiple: true, max: 4 },
      { id: 'first_frame', type: 'image' }, { id: 'last_frame', type: 'image' }],
    outputs: [{ id: 'video', type: 'video' }],
    params: [
      { id: 'prompt', kind: 'textarea', default: '', inline: true },
      { id: 'model', kind: 'select', options: ['vivix-w1.2', 'vivix-w1.2-fast', 'vivix-w1.2-ultrafast', 'vivix-w1.2-auto', 'vivix-a1'], default: 'vivix-w1.2' },
      { id: 'duration', kind: 'integer', min: 5, max: 15, default: 5, showIf: wOnly },
      { id: 'aspect_ratio', kind: 'select', options: RATIOS, default: '16:9' },
      { id: 'resolution', kind: 'select', options: [...RESOLUTIONS, '480p'], default: '720p' },
      { id: 'pe_mode', kind: 'select', options: ['standard', 'enhanced'], default: 'standard', showIf: wOnly },
      { id: 'seed', kind: 'integer', min: 0, max: 2147483647, optional: true, default: null, showIf: wOnly }
    ],
    paid: true, async: true, timeoutMs: 40 * 60 * 1000,
    available: () => api.hasKey() ? true : 'VIVIX_API_KEY is not set',
    cost: { unit: 'usd', history: false, estimate },
    validate: (params, ports) => problems(params, ports, 'en'),
    execute: async (ctx, inputs, params) => {
      if (!api.hasKey()) throw Object.assign(new Error(vivix.message('key', ctx.uiLang)), { code: 'VIVIX_KEY_MISSING' });
      ctx.signal?.throwIfAborted();
      const prompt = String(inputs.prompt?.value ?? params.prompt ?? '').trim();
      const ports = Object.fromEntries(Object.entries(inputs).map(([id, value]) => [id, { connected: itemsOf(value).length > 0, count: itemsOf(value).length }]));
      const errors = problems({ ...params, prompt }, ports, ctx.uiLang);
      if (errors.length) throw Object.assign(new Error(errors.map((err) => err.message).join('\n')), { code: 'VIVIX_INVALID_INPUT' });
      const avatar = params.model === 'vivix-a1';
      const model = params.model || 'vivix-w1.2';
      const references = { images: itemsOf(inputs.images), audio: itemsOf(inputs.audio), videos: itemsOf(inputs.videos), first_frame: itemsOf(inputs.first_frame), last_frame: itemsOf(inputs.last_frame) };
      // Check ownership of every supplied asset, including inputs that A1 will not use.
      for (const [port, values] of Object.entries(references)) for (const item of values) {
        const kind = port === 'audio' ? 'audio' : port === 'videos' ? 'video' : 'image';
        if (item.type !== kind) throw new Error(vivix.message('assetType', ctx.uiLang));
        if (item.sessionId !== ctx.sessionId) throw new Error(vivix.message('ownership', ctx.uiLang));
        assets.assetFilePath(item);
      }
      if (avatar) {
        ctx.log?.(vivix.message('frameHint', ctx.uiLang));
        references.first_frame = [references.first_frame[0] || references.images[0]];
        references.audio = [references.audio[0]];
        references.images = []; references.videos = []; references.last_frame = [];
      }
      const durations = { audio: 0, videos: 0 };
      // Validate all files and durations before the first upload or paid submission.
      for (const [port, values] of Object.entries(references)) {
        const kind = port === 'audio' ? 'audio' : port === 'videos' ? 'video' : 'image';
        for (const item of values) {
          const file = assets.assetFilePath(item);
          if (!vivix.MIME[kind][path.extname(file).toLowerCase()]) throw vivix.apiError(20008, '', ctx.uiLang);
          const size = (await fs.stat(file)).size;
          if (!size || size > vivix.LIMITS[kind]) throw new Error(vivix.message('fileSize', ctx.uiLang));
          if (!avatar && (kind === 'audio' || kind === 'video')) {
            const info = await probe(file, ctx.signal, ctx.uiLang);
            const seconds = info.duration;
            durations[port] += seconds;
            if (!Number.isFinite(seconds) || seconds <= 0 || seconds > 15 || durations[port] > 20) throw new Error(vivix.message('duration', ctx.uiLang));
          }
        }
      }
      const uploaded = {};
      for (const [port, values] of Object.entries(references)) {
        uploaded[port] = [];
        for (const item of values) uploaded[port].push(await api.upload(port === 'audio' ? 'audio' : port === 'videos' ? 'video' : 'image', assets.assetFilePath(item), { signal: ctx.signal, lang: ctx.uiLang }));
      }
      const resolution = params.resolution || '720p';
      const aspect = params.aspect_ratio || '16:9';
      let body;
      if (avatar) body = { model, prompt, first_frame_image: uploaded.first_frame[0], audio: uploaded.audio[0], resolution, video_ratio: aspect };
      else {
        const job = { prompt, duration: params.duration ?? 5, aspect_ratio: aspect, resolution };
        for (const [port, field] of [['images', 'ref_images'], ['audio', 'ref_audios'], ['videos', 'ref_videos']]) if (uploaded[port].length) job[field] = uploaded[port].map((url) => ({ url }));
        if (uploaded.first_frame.length) job.first_frame_image = uploaded.first_frame[0];
        if (uploaded.last_frame.length) job.last_frame_image = uploaded.last_frame[0];
        body = { model, pe_mode: params.pe_mode || 'standard', ...(params.seed !== null && params.seed !== undefined && params.seed !== '' ? { seed: Number(params.seed) } : {}), jobs: [job] };
      }
      let scratch;
      let booked = false;
      const usd = price(params, { images: references.images.length, audioSeconds: durations.audio, videoSeconds: durations.videos });
      try {
        const job = await api.generate(body, { signal: ctx.signal, lang: ctx.uiLang, onJob: async (value) => {
          // The docs do not promise charges on failed jobs. Book only an accepted, successful job, before downloading.
          // A1 has no published price: nothing is journalled (the cost journal only takes known amounts).
          if (value.status !== 'succeeded' || booked || usd === null) return;
          await journal({ ts: new Date().toISOString(), sessionId: ctx.sessionId, user: ctx.user || 'lokal', type: 'vivix', model,
            cost: usd, billing: 'estimated', bookingId: `vivix:${value.id}` });
          booked = true;
          if (ctx.toolCtx?.budgetKey) budget.settle(ctx.toolCtx.budgetKey, usd);
        } });
        ctx.signal?.throwIfAborted();
        scratch = await assets.createScratchDir(ctx.sessionId);
        const file = path.join(scratch, 'vivix.mp4');
        if (avatar) await api.remux(job.playback_url, file, { signal: ctx.signal, lang: ctx.uiLang });
        else await api.download(job.video_url, file, { signal: ctx.signal });
        const video = await assets.saveOutputFile(ctx.sessionId, { kind: 'video', ext: '.mp4', sourceFile: file, prompt, cost: usd });
        return { variants: [{ video }], cost: { usd } };
      } catch (err) { err.usd = booked ? usd : 0; throw err; }
      finally { if (scratch) await assets.removeScratchDir(scratch); }
    }
  };
}
function registerAll(registry) { registry.register(createDefinition()); }
module.exports = { registerAll, createDefinition, estimate, price, problems, RATES };
