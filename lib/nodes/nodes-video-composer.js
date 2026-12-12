'use strict';

// The Video Composer node (video.composer): the Composer of the node view, over time. Videos, images and sounds from earlier nodes,
// texts and shapes are layers with a place on the stage and a time on the time line (public/nodes/video-composer-ui.js); the layers
// are a param (kind `video_composition`, public/nodes/video-composer-model.js), so a run, a template or the agent access makes the same
// film again. The film is drawn on the render nodes, free of charge:
//   1. the media the visible layers use are found (connected inputs or the node's own files) and measured with ffprobe
//   2. the film is cut into chunks of at most 24 s, each with at most 10 files (lib/video-composer/chunks.js)
//   3. every chunk becomes a HyperFrames page (lib/video-composer/compile.js: the same frameState the editor shows) and goes to the
//      render nodes (lib/render-chunks.js: one after the other, a failed chunk is drawn once more)
//   4. the chunks are joined (ffmpeg concat, no new encoding) and the sound is mixed under them (lib/video-composer/audio.js: the
//      sound layers and the sound of the video layers, trimmed, faded and placed on the time line), then checked with ffprobe
// The fonts the text layers use go into the page as data (the fonts of the app and, where the person may see them, those of the brand).

const fsp = require('fs/promises');
const path = require('path');

const ffmpeg = require('../ffmpeg');
const rendernode = require('../rendernode');
const store = require('../store');
const chunkRenderer = require('../render-chunks');
const { FONT_DIR } = require('../composer-render');
const { MAX_HTML_BYTES } = require('../explainer-scene');
const compileLib = require('../video-composer/compile');
const chunksLib = require('../video-composer/chunks');
const audioLib = require('../video-composer/audio');
const model = require('../../public/nodes/video-composer-model');
const assets = require('./assets');
const ops = require('./ffmpeg-ops');
const composerNode = require('./nodes-composer');

// The formats of the stage and of the render node.
const RENDER_FORMATS = Object.freeze({ '16:9': 'landscape', '9:16': 'portrait', '1:1': 'square' });
// A film of 3 minutes is 8 chunks or more; the render nodes take them one at a time each (the wait of a chunk: lib/render-chunks.js).
const TIMEOUT_MS = 75 * 60 * 1000;
const FONT_MIME = { '.ttf': 'font/ttf', '.otf': 'font/otf', '.woff': 'font/woff', '.woff2': 'font/woff2' };
// What the port of each media layer type is called.
const PORT_OF = Object.freeze({ video: 'videos', image: 'images', audio: 'audios' });

function composerError(code, message, data) {
  const err = new Error(message);
  err.code = code;
  if (data) err.data = data;
  return err;
}

const secondsText = (value) => `${Math.round(value * 10) / 10}`;

function itemsOf(inputs, portId) {
  const value = inputs[portId];
  if (!value) return [];
  return value.type === 'list' ? value.items : [value];
}

function textOf(inputs, portId) {
  const value = inputs[portId];
  return value && value.type === 'text' && typeof value.value === 'string' ? value.value : '';
}

function ffmpegAvailable() {
  return ffmpeg.binaries().available ? true : 'ffmpeg/ffprobe not found';
}

// The movie length the params ask for: 'auto' (the end of the last layer) or seconds.
function movieDuration(params, doc) {
  const wanted = String(params.duration ?? 'auto').trim().toLowerCase();
  return model.docDuration(doc, wanted === '' || wanted === 'auto' ? 'auto' : Number(wanted));
}

// The media of the layers that are drawn or heard: one entry per source key, { key, type, value } (value: the stored asset). A layer
// whose input is not connected, or whose own file is gone, is said in the log and left out (the compiler and the mix skip it).
async function collectMedia(ctx, inputs, params, layers, log) {
  const ports = { videos: itemsOf(inputs, 'videos'), images: itemsOf(inputs, 'images'), audios: itemsOf(inputs, 'audios') };
  const own = Array.isArray(params.assets) ? params.assets : [];
  const media = new Map();
  for (const layer of layers) {
    if (layer.hidden || !PORT_OF[layer.type]) continue;
    const key = model.sourceKey(layer);
    if (media.has(key)) continue;
    try {
      let value;
      if (layer.asset !== null && layer.asset !== undefined) {
        if (!own[layer.asset]) throw new Error(`file ${layer.asset + 1} of the node is not there`);
        value = await assets.resolveAssetParam(own[layer.asset], ctx.sessionId, layer.type);
      } else {
        const list = ports[PORT_OF[layer.type]];
        value = list[layer.input];
        if (!value) throw new Error(`${PORT_OF[layer.type]} ${layer.input + 1} is not connected (${list.length} connected)`);
        if (value.type !== layer.type) throw new Error(`${PORT_OF[layer.type]} ${layer.input + 1} is not a ${layer.type}`);
      }
      if (value.sessionId !== ctx.sessionId) throw new Error('the file belongs to another workflow');
      media.set(key, { key, type: layer.type, value, file: assets.assetFilePath(value) });
    } catch (err) {
      if (ctx.signal?.aborted) throw err;
      log(`The layer ${layer.name || layer.id} is left out: ${String(err.message || err).slice(0, 150)}`);
    }
  }
  return media;
}

// The length of every video and sound (for loops and for the end of a source); one that cannot be measured stays unknown.
async function measureMedia(ctx, media, log) {
  const { ffprobe } = ffmpeg.binaries();
  const durations = {};
  for (const entry of media.values()) {
    if (entry.type === 'image') continue;
    try {
      const probe = await ops.probeMedia(entry.file, { ffprobePath: ffprobe, signal: ctx.signal });
      if (entry.type === 'video' && !probe.video) throw new Error('the file has no picture');
      entry.hasAudio = Boolean(probe.audio);
      if (probe.duration > 0) durations[entry.key] = probe.duration;
    } catch (err) {
      if (ctx.signal?.aborted) throw err;
      log(`${entry.key} could not be measured (${String(err.message || err).slice(0, 120)}): its length is unknown`);
    }
  }
  return durations;
}

// The fonts of the text layers as data for the page: the fonts of the app (lib/fonts) and the brand fonts (nodes-composer.js decides
// what the person may read). Brand fonts first: a family of the brand with the name of an app font is the brand's.
async function pageFonts(ctx, profile, layers, log) {
  const wanted = new Set(layers.filter((layer) => ['text', 'subtitles'].includes(layer.type) && !layer.hidden).map((layer) => layer.font.toLowerCase()));
  const out = [];
  const taken = new Set();
  const dataUrl = (ext, buffer) => `data:${FONT_MIME[ext] || 'font/ttf'};base64,${buffer.toString('base64')}`;
  if (profile) {
    for (const font of await composerNode.brandFontFiles(ctx, profile, layers.map(layer => layer.type === 'subtitles' ? { ...layer, type: 'text' } : layer), log)) {
      out.push({ family: font.family, weight: font.weight, file: dataUrl(path.extname(font.file).toLowerCase(), font.buffer), brand: true });
      taken.add(font.family.toLowerCase());
    }
  }
  for (const font of model.FONTS) {
    if (!wanted.has(font.family.toLowerCase()) || taken.has(font.family.toLowerCase())) continue;
    for (const entry of font.files) {
      const buffer = await fsp.readFile(path.join(FONT_DIR, entry.file));
      out.push({ family: font.family, weight: entry.weights.length > 1 ? entry.weights : entry.weights[0], file: dataUrl(path.extname(entry.file).toLowerCase(), buffer) });
    }
  }
  return out;
}

// One chunk page within the size the render node takes: without the brand fonts, then without any embedded font, when it is too large.
function chunkPage(doc, options, log) {
  const attempts = [options.fonts, options.fonts.filter((font) => !font.brand), []];
  for (const [index, fonts] of attempts.entries()) {
    if (index > 0 && fonts.length === attempts[index - 1].length) continue;
    const page = compileLib.compile(doc, { ...options, fonts });
    if (Buffer.byteLength(page.html) <= MAX_HTML_BYTES) {
      if (index > 0) log(`chunk ${options.index + 1}: the page was too large with all fonts; ${index === 1 ? 'the brand fonts are' : 'no font is'} embedded and a font of the system stands in`);
      return page;
    }
  }
  throw composerError('VIDEO_COMPOSER_PAGE_TOO_LARGE', 'a chunk page is larger than the render node takes, even without fonts: use fewer or shorter texts', { limit: Math.round(MAX_HTML_BYTES / 1024) });
}

async function probeFilm(ctx, file) {
  const { ffprobe } = ffmpeg.binaries();
  const { stdout } = await ffmpeg.runProcess(ffprobe, ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', file], { timeoutMs: 60000, signal: ctx.signal });
  return JSON.parse(stdout);
}

// What is wrong with the finished film: a picture of the right size and frame rate, a sound, the right length (within two frames).
function verifyFilm(probe, { width, height, seconds }) {
  const streams = Array.isArray(probe?.streams) ? probe.streams : [];
  const video = streams.find((stream) => stream.codec_type === 'video');
  const problems = [];
  if (!video) return ['no picture'];
  if (Number(video.width) !== width || Number(video.height) !== height) problems.push(`size ${video.width}x${video.height}, not ${width}x${height}`);
  if (video.r_frame_rate !== `${model.FPS}/1`) problems.push(`frame rate ${video.r_frame_rate}, not ${model.FPS}/1`);
  if (!streams.some((stream) => stream.codec_type === 'audio')) problems.push('no sound');
  const duration = Number(probe?.format?.duration);
  if (!(Math.abs(duration - seconds) <= 2 / model.FPS + 0.05)) problems.push(`${secondsText(duration || 0)} s long, not ${secondsText(seconds)} s`);
  return problems;
}

const definition = {
  type: 'video.composer',
  category: 'video',
  label: 'Video Composer',
  keywords: ['video composer', 'video editor', 'compose', 'timeline', 'layers', 'social video', 'reel', 'story', 'titles', 'overlay', 'edit', 'arrange', 'canva'],
  description:
    'A free stage over time: videos, images and sounds from earlier nodes, texts and shapes are layers that are placed on the stage and on a time line ' +
    'in the editor of the node; the result is one MP4 film (16:9, 9:16 or 1:1, 30 fps, up to 3 minutes), drawn on the render nodes and free of charge. ' +
    'The layers are the param "layers"; videos and sounds can be trimmed, looped and faded, every visual layer can fade, slide, zoom or pop in and out. ' +
    model.AGENT_FORMAT,
  inputs: [
    { id: 'videos', type: 'video', multiple: true, max: model.LIMITS.videos },
    { id: 'images', type: 'image', multiple: true, max: model.LIMITS.images },
    { id: 'audios', type: 'audio', multiple: true, max: model.LIMITS.audios },
    { id: 'texts', type: 'text', multiple: true, max: model.LIMITS.texts },
    { id: 'brand', type: 'text' }
  ],
  outputs: [{ id: 'video', type: 'video' }],
  params: [
    { id: 'layers', kind: 'video_composition', default: { layers: [] }, inline: true },
    { id: 'assets', kind: 'assets', accept: 'media', max: model.LIMITS.assets, default: [], internal: true },
    { id: 'format', kind: 'select', options: Object.keys(model.FORMATS), default: model.DEFAULT_FORMAT, inline: true },
    { id: 'duration', kind: 'text', default: 'auto' },
    { id: 'background', kind: 'color', default: '#000000' },
    { id: 'quality', kind: 'select', options: ['draft', 'standard', 'high'], default: 'standard' }
  ],
  cost: { unit: 'local' },
  async: true,
  timeoutMs: TIMEOUT_MS,
  available: () => {
    if (!rendernode.enabled()) return 'No render node configured';
    return ffmpegAvailable();
  },
  validate: (params) => {
    const issues = [];
    if (!model.normalizeComposition(params.layers).layers.some((layer) => !layer.hidden)) {
      issues.push({ code: 'video_composer_empty', message: 'layers: the stage has no visible layers yet. Open the Video Composer and add videos, images, texts, shapes, subtitles or sounds' });
    }
    const duration = String(params.duration ?? 'auto').trim().toLowerCase();
    if (duration !== '' && duration !== 'auto' && !(Number(duration) >= 1 && Number(duration) <= model.LIMITS.duration)) {
      issues.push({ code: 'invalid_param', message: `duration: "auto" or seconds from 1 to ${model.LIMITS.duration}` });
    }
    if (!model.hexColor(params.background)) issues.push('background: use a hex colour like #000000');
    return issues;
  },
  // the brand fonts the film would be drawn with (a file replaced under its name draws the film again), as for the Composer
  cacheStamp: (params, ctx) => composerNode.cacheStamp({ ...params, layers: { layers: model.normalizeComposition(params.layers).layers
    .filter(layer => ['text', 'subtitles'].includes(layer.type)).map(layer => ({ ...layer, type: 'text' })) } }, ctx),
  execute: async (ctx, inputs, params) => {
    const log = (line) => ctx.log?.(line);
    const started = Date.now();
    const doc = model.normalizeComposition(params.layers);
    const format = Object.hasOwn(RENDER_FORMATS, params.format) ? params.format : model.DEFAULT_FORMAT;
    const canvas = model.canvasSize({ format });
    const duration = movieDuration(params, doc);
    const texts = itemsOf(inputs, 'texts').map((value) => (value && typeof value.value === 'string' ? value.value : ''));
    for (const layer of doc.layers) {
      if (['text', 'subtitles'].includes(layer.type) && Number.isInteger(layer.text_input) && layer.text_input >= texts.length) {
        log(`The text layer ${layer.name || JSON.stringify(layer.text.slice(0, 30))} takes text ${layer.text_input + 1}, but only ${texts.length} connected: its own text is shown`);
      }
    }

    // 1. the media, their lengths and the fonts
    const media = await collectMedia(ctx, inputs, params, doc.layers, log);
    const mediaDurations = await measureMedia(ctx, media, log);
    const files = Object.fromEntries([...media.values()].map((entry) => [entry.key, `${entry.value.assetId}${path.extname(entry.file)}`]));
    const fonts = await pageFonts(ctx, model.parseProfile(textOf(inputs, 'brand')), doc.layers, log);

    // 2. the chunks
    let chunks;
    try {
      chunks = chunksLib.planChunks({ layers: doc.layers.filter((layer) => layer.type === 'audio' || media.has(model.sourceKey(layer)) || !PORT_OF[layer.type]) }, duration);
    } catch (err) {
      if (err instanceof chunksLib.TooManyFilesError) throw composerError(err.code, err.message, err.data);
      throw err;
    }
    log(`${secondsText(duration)} s of film, ${format}, ${doc.layers.length} layers, ${chunks.length} ${chunks.length === 1 ? 'chunk' : 'chunks'}, quality ${params.quality}`);

    const scratch = await assets.createScratchDir(ctx.sessionId);
    const temp = [];
    try {
      // 3. the chunks on the render nodes
      const drawn = Date.now();
      const rendered = await chunkRenderer.renderChunks(ctx, {
        chunks: chunks.map((chunk) => ({ ...chunk, pageFrames: chunk.frames })),
        quality: params.quality,
        temp,
        log,
        format: RENDER_FORMATS[format],
        fps: model.FPS,
        prepare: async (chunk) => {
          const page = chunkPage(doc, { index: chunk.index, canvas, files, fonts, t0: chunk.t0, length: chunk.length, background: params.background, texts, mediaDurations }, log);
          const assetIds = chunksLib.chunkSources(doc, chunk).filter((key) => media.has(key)).map((key) => media.get(key).value.assetId);
          return { html: page.html, label: `Video Composer ${chunk.index + 1}/${chunks.length}`, assetIds };
        }
      });
      const renderSeconds = (Date.now() - drawn) / 1000;

      // 4. joined, the sound mixed under it, checked
      const runFfmpeg = (args, timeoutMs = ffmpeg.PROCESS_TIMEOUT_MS) => ctx.withLocalSlot(() => ffmpeg.runProcess(ffmpeg.binaries().ffmpeg, args, { timeoutMs, signal: ctx.signal }));
      const listFile = path.join(scratch, 'chunks.txt');
      await fsp.writeFile(listFile, rendered.map((item) => `file '${assets.assetFilePath(item.value).replace(/'/g, "'\\''")}'`).join('\n') + '\n', 'utf8');
      const joined = path.join(scratch, 'joined.mp4');
      await runFfmpeg(ffmpeg.copyConcatArgs(listFile, joined));
      const sources = Object.fromEntries([...media.values()].filter((entry) => entry.type === 'audio' || entry.hasAudio).map((entry) => [entry.key, entry.file]));
      const tracks = audioLib.collectTracks(doc, { sources, mediaDurations });
      const outFile = path.join(scratch, 'film.mp4');
      await runFfmpeg(['-nostdin', '-v', 'error', ...audioLib.audioMixArgs({ tracks, duration, outFile, videoFile: joined })], Math.max(ffmpeg.PROCESS_TIMEOUT_MS, Math.ceil(duration * 2) * 1000 + 120000));
      const problems = verifyFilm(await probeFilm(ctx, outFile), { ...canvas, seconds: duration });
      if (problems.length) throw composerError('VIDEO_COMPOSER_OUTPUT_CHECK', `the finished film is not right: ${problems.join('; ')}`, { problems: problems.join('; ') });

      const video = await ctx.saveOutputFile({ kind: 'video', ext: '.mp4', sourceFile: outFile, prompt: 'Video Composer', cost: 0, duration });
      log(`${tracks.length} ${tracks.length === 1 ? 'sound' : 'sounds'} mixed; render ${secondsText(renderSeconds)} s, all ${secondsText((Date.now() - started) / 1000)} s`);
      return { variants: [{ video }] };
    } finally {
      await assets.removeScratchDir(scratch).catch(() => {});
      // the drawn chunks are of no use any more (a chunk that is still being drawn is not touched)
      if (temp.length) await store.removeAssets(ctx.sessionId, temp).catch(() => {});
    }
  }
};

const definitions = [definition];

function registerAll(registry) {
  for (const def of definitions) registry.register(def);
}

module.exports = { definitions, registerAll, collectMedia, movieDuration, verifyFilm, chunkPage, RENDER_FORMATS };
