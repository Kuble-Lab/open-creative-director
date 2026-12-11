'use strict';

const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const media = require('./ffmpeg');

const MODEL = 'gpt-6.3-astra';
const MIB = 1024 * 1024;
const INPUT_LIMIT = 260000;
const OUTPUT_LIMIT = 16000;
const string = { type: 'string' };
function object(properties) {
  return { type: 'object', properties, additionalProperties: false, required: Object.keys(properties) };
}
const format = {
  type: 'json_schema', name: 'video_review', strict: true,
  schema: object({ summary: string, findings: { type: 'array', items: object({
    start: { type: 'number' }, end: { type: 'number' }, who: { type: ['string', 'null'] },
    severity: { type: 'string', enum: ['error', 'warning', 'info'] },
    category: { type: 'string', enum: ['lipsync', 'continuity', 'artifact', 'text', 'audio'] },
    message: string, suggested_feedback: string
  }) } })
};

function price({ input, cached = 0, output }) {
  return ((input - cached) * 8 + cached * 0.4 + output * 40) / 1e6;
}

function frameTokens(width, height) {
  return Math.ceil(width / 32) * Math.ceil(height / 32) + 68;
}

async function temporary(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ocd-review-'));
  try { return await fn(dir); } finally { await fs.rm(dir, { recursive: true, force: true }); }
}

async function extract({ file, audioFile, offset, audioOffset, signal }, { start, seconds, count, fps, width, height, crop, audio }) {
  return temporary(async (dir) => {
    const run = (source, args) => media.runProcess(media.binaries().ffmpeg, [
      '-v', 'error', '-nostdin', '-ss', String((source === audioFile ? audioOffset ?? offset : offset) + start), '-i', source, '-t', String(seconds), ...args
    ], { signal });
    const frames = [];
    if (count) {
      const filters = [`fps=fps=${fps}:start_time=0:round=up`];
      if (crop) filters.push(`crop=${crop.width}:${crop.height}:${crop.x}:${crop.y}:exact=1`);
      filters.push(`scale=${width}:${height}`);
      await run(file, ['-an', '-vf', filters.join(','), '-frames:v', String(count), '-q:v', '3', path.join(dir, '%d.jpg')]);
      for (let i = 1; i <= count; i++) frames.push(await fs.readFile(path.join(dir, i + '.jpg')));
    }
    if (!audio) return { frames };
    const wav = path.join(dir, 'audio.wav');
    await run(audioFile || file, ['-vn', '-ac', '1', '-ar', '24000', '-c:a', 'pcm_s16le', wav]);
    const data = await fs.readFile(wav);
    const pos = data.indexOf('data');
    if (pos < 0 || data.readUInt32LE(pos + 4) < 600) throw new Error('Audio too short');
    return { frames, audio: data };
  });
}

async function referenceImage(file, signal) {
  return temporary(async (dir) => {
    const out = path.join(dir, 'reference.jpg');
    await media.runProcess(media.binaries().ffmpeg, ['-v', 'error', '-nostdin', '-i', file, '-frames:v', '1',
      '-vf', 'scale=768:768:force_original_aspect_ratio=decrease', out], { signal });
    return fs.readFile(out);
  });
}

function inline(data, mime, limits) {
  if (!data?.length || data.length > 50 * MIB) throw new Error('Media size');
  const url = 'data:' + mime + ';base64,' + data.toString('base64');
  limits.bytes += url.length;
  if (mime === 'audio/wav') {
    limits.audio += data.length;
    if (url.length > 50 * MIB || limits.audio > 64 * MIB) throw new Error('audio_too_large');
  }
  if (limits.bytes >= 512 * MIB) throw new Error('Request too large');
  return url;
}

// https://developers.openai.com/api/docs/guides/tools-video-understanding
// compression gehört zum gespeicherten Call. previous_response_id übernimmt ihn unverändert.
// ResponseVideoReadCallOutputInput hat selbst kein Feld compression.
async function answer(call, source, limits, decode) {
  const metadata = call.type === 'video_metadata_call';
  const item = { type: call.type + '_output', execution: 'client', call_id: call.call_id };
  if (!metadata) item.status = 'completed';
  const next = { ...limits };
  try {
    if (!source) throw new Error('Unknown video');
    const { video, duration, hasAudio } = source;
    if (metadata) return { ...item, output: {
      duration_seconds: duration, width: video.width, height: video.height, source_fps: video.fps, has_audio: hasAudio
    } };
    const start = call.start_seconds, end = Math.min(duration, call.end_seconds);
    const seconds = end - start;
    if (!Array.isArray(call.modalities) || call.modalities.some(m => !['frames', 'audio'].includes(m))) throw new Error('Invalid modality');
    const frames = call.modalities.includes('frames'), audio = hasAudio && call.modalities.includes('audio');
    if (!Number.isFinite(start) || start < 0 || !Number.isFinite(call.end_seconds) || !(seconds > 0) ||
        (!frames && !audio) || (audio && seconds < 0.0125)) throw new Error('Invalid range');
    const { fps, crop, size } = call.frames || {};
    const { width, height } = size || crop || video;
    let count = 0;
    if (frames) {
      if (!Number.isFinite(fps) || fps <= 0 || fps > 120 || ![width, height].every(n => Number.isInteger(n) && n > 0 && n <= 8192) ||
          (crop && (![crop.x, crop.y, crop.width, crop.height].every(Number.isSafeInteger) ||
            crop.x < 0 || crop.y < 0 || crop.width <= 0 || crop.height <= 0 ||
            crop.x + crop.width > video.width || crop.y + crop.height > video.height))) throw new Error('Invalid frames');
      count = Math.ceil(seconds * fps);
      if (start + (count - 1) / fps >= end) count--;
      next.tokens += count * frameTokens(width, height);
    }
    if (audio) next.tokens += Math.ceil(seconds * 20);
    if (next.tokens >= INPUT_LIMIT) throw new Error('Context limit');
    source.signal?.throwIfAborted();
    const data = await decode(source, { start, seconds, count, fps, width, height, crop, audio });
    const output = {};
    if (frames) {
      if (!count || data.frames.length !== count) throw new Error('Incomplete frames');
      output.frames = data.frames.map((frame, i) => ({
        timestamp_seconds: start + i / fps, image_url: inline(frame, 'image/jpeg', next)
      }));
    }
    if (audio) output.audio = { start_seconds: start, audio_url: inline(data.audio, 'audio/wav', next) };
    Object.assign(limits, next);
    return { ...item, output };
  } catch {
    source?.signal?.throwIfAborted();
    return { ...item, output: 'Media unavailable. Check the video ID, modalities and range or request a shorter, smaller segment.' };
  }
}

function createClient({ env = process.env, fetchImpl, fetch = fetchImpl || globalThis.fetch, decode = extract } = {}) {
  const hasKey = () => Boolean(env.OPENAI_API_KEY?.trim());
  async function review({ sources, text, images = [], effort = 'low', signal, onUsage }) {
    if (!hasKey()) throw new Error('OPENAI_API_KEY is not set');
    const limits = { audio: 0, bytes: 0, tokens: Buffer.byteLength(text) + images.length * 1000 + 4096 };
    let input = [{ role: 'user', content: [
      ...Object.keys(sources).map(video_id => ({ type: 'input_video_reference', execution: 'client', video_id })),
      { type: 'input_text', text },
      ...images.map(image => ({ type: 'input_image', image_url: inline(image, 'image/jpeg', limits) }))
    ] }];
    let previous, generated = 0;
    for (let round = 0; round < 12 && generated <= OUTPUT_LIMIT - 16; round++) {
      signal?.throwIfAborted();
      if (limits.tokens >= INPUT_LIMIT) throw new Error('Video review input limit reached');
      const body = { model: MODEL, tools: [{ type: 'video_read', execution: 'client' }], store: true,
        text: { format }, reasoning: { effort }, max_output_tokens: Math.min(6000, OUTPUT_LIMIT - generated),
        previous_response_id: previous, input };
      const response = await fetch('https://api.openai.com/v1/responses', {
        method: 'POST', signal, headers: { Authorization: 'Bearer ' + env.OPENAI_API_KEY.trim(), 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });
      if (!response.ok) {
        const error = await response.json().catch(() => null);
        if (error?.error?.code === 'audio_too_large') throw new Error('audio_too_large: review shorter clips separately.');
        throw new Error('OpenAI video review HTTP ' + response.status);
      }
      const result = await response.json();
      const usage = result.usage;
      if (![usage?.input_tokens, usage?.output_tokens].every(n => Number.isSafeInteger(n) && n >= 0)) throw new Error('Missing OpenAI usage');
      const tokens = { input: usage.input_tokens, cached: usage.input_tokens_details?.cached_tokens || 0, output: usage.output_tokens };
      await onUsage?.(result.id, tokens, price(tokens));
      generated += tokens.output;
      limits.tokens = Math.max(limits.tokens, tokens.input) + tokens.output + 256;
      if (result.status && result.status !== 'completed') throw new Error('Incomplete video review');
      const calls = result.output.filter(item => ['video_metadata_call', 'video_read_call'].includes(item.type));
      if (!calls.length) {
        const content = result.output.flatMap(item => item.content || []).find(item => item.type === 'output_text');
        const report = JSON.parse(content?.text || result.output_text || 'null');
        if (!Array.isArray(report?.findings) || typeof report.summary !== 'string') throw new Error('Invalid video review');
        return report;
      }
      previous = result.id;
      if (!previous || calls.length > 64) throw new Error('Invalid video calls');
      input = [];
      for (const call of calls) {
        limits.tokens += 128;
        input.push(await answer(call, Object.hasOwn(sources, call.video_id) ? sources[call.video_id] : null, limits, decode));
      }
    }
    throw new Error('Video review round or token limit reached');
  }
  return { review, hasKey };
}

module.exports = { MODEL, createClient, price, frameTokens, extract, referenceImage };
