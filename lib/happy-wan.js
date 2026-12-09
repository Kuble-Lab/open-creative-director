'use strict';

// Shared list prices and schema constants for nodes and chat. Source: docs/fal-happy-wan.json (2026-12-07).
const MODEL = 'fal/alibaba/happy-wan';
const NAME = 'HappyWan · Black Falcon (fal)';
const BASE = 'alibaba/happy-wan';
const RATES = Object.freeze({ '480p': 0.05, '720p': 0.10, '1080p': 0.20 });
const RESOLUTIONS = Object.freeze(Object.keys(RATES));
const RATIOS = Object.freeze(['21:9', '16:9', '4:3', '1:1', '3:4', '9:16']);
const REFERENCES = Object.freeze({ images: 50, videos: 10, audios: 10 });
const ALIASES = Object.freeze(['black falcon', 'happywan', 'happy wan', 'wan 4']);

function price(resolution = '720p', duration = 5, inputVideoSeconds = 0) {
  if (!RESOLUTIONS.includes(resolution)) throw new Error('resolution: choose 480p, 720p or 1080p');
  const seconds = Number(duration);
  if (!Number.isFinite(seconds) || seconds <= 0 || seconds > 45) throw new Error('duration: expected 0–45 seconds');
  if (!Number.isFinite(inputVideoSeconds) || inputVideoSeconds < 0 || inputVideoSeconds > 45) throw new Error('inputVideoSeconds: expected 0–45 seconds');
  const rate = RATES[resolution];
  const total = Math.round(rate * (seconds + inputVideoSeconds) * 1e6) / 1e6;
  return { currency: 'USD', durationSeconds: seconds, inputVideoSeconds, minPerSecond: rate, maxPerSecond: rate,
    minTotal: total, maxTotal: total, source: 'docs/fal-happy-wan.json', promotional: false };
}

function plan({ prompt, params = {}, first = null, last = null, images = [], videos = [], audios = [], inputVideoSeconds = 0 }) {
  prompt = String(prompt || '').trim();
  if (!prompt || prompt.length > 20000) throw new Error('prompt: enter 1–20000 characters');
  const duration = Number(params.duration ?? 5);
  if (!Number.isInteger(duration) || duration < 2 || duration > 45) throw new Error('duration: enter a whole number from 2 to 45 seconds');
  const resolution = params.resolution ?? '720p';
  const pricing = price(resolution, duration, inputVideoSeconds);
  const aspect = params.aspect_ratio || 'adaptive';
  if (!['adaptive', ...RATIOS].includes(aspect)) throw new Error('aspect_ratio: unsupported format');
  const audio = params.audio ?? true;
  const safety = params.safety ?? true;
  if (typeof audio !== 'boolean' || typeof safety !== 'boolean') throw new Error('audio/safety: expected a boolean');
  for (const [files, max, label] of [[images, 50, 'images'], [videos, 10, 'videos'], [audios, 10, 'audios']]) {
    if (!Array.isArray(files) || files.length > max) throw new Error(`${label}: at most ${max} references`);
  }
  const reference = images.length + videos.length + audios.length > 0;
  if (reference && (first || last)) throw new Error('references: cannot combine with start/end images');
  const input = { prompt, resolution, audio, enable_safety_checker: safety, duration, aspect_ratio: aspect };
  if (first) input.start_image_url = first;
  if (last) input.end_image_url = last;
  if (images.length) input.reference_image_urls = images;
  if (videos.length) input.reference_video_urls = videos;
  if (audios.length) input.reference_audio_urls = audios;
  return { endpoint: `${BASE}/${reference ? 'reference-to-video' : first || last ? 'image-to-video' : 'text-to-video'}`,
    input, prompt, estimateUsd: pricing.maxTotal, pricing: { perSecond: pricing.maxPerSecond, durationField: null } };
}

function catalogueEntry() {
  return { id: MODEL, name: NAME, supported_resolutions: [...RESOLUTIONS], supported_aspect_ratios: ['adaptive', ...RATIOS],
    supported_durations: Array.from({ length: 44 }, (_, i) => i + 2), supported_frame_images: ['first_frame', 'last_frame'], generate_audio: true };
}
function contentRefusal(error) {
  return /content[ _-]?checker/i.test(String(error?.message || error || ''));
}

// Read-only local inspection for the picker price; unknown video duration must never look like free input.
async function referenceSeconds(sessionId, ids = []) {
  if (!ids.length) return 0;
  if (!sessionId) return null;
  const assets = require('./nodes/assets');
  const { inspectHappyWanMedia } = require('./nodes/nodes-fal');
  const ctx = { sessionId, withLocalSlot: (fn) => fn() };
  let total = 0;
  for (const id of ids) {
    const value = await assets.valueFromAsset(sessionId, id);
    if (value.type !== 'video') throw new Error('HappyWan: expected a video reference');
    const info = await inspectHappyWanMedia(ctx, value, 'video reference');
    if (!Number.isFinite(info.duration)) return null;
    total += info.duration;
  }
  if (total > 45) throw new Error('videos: together at most 45 s are allowed');
  return total;
}

module.exports = { MODEL, NAME, BASE, RATES, RATIOS, RESOLUTIONS, REFERENCES, ALIASES, price, plan, catalogueEntry, contentRefusal, referenceSeconds };
