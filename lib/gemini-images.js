'use strict';

// The Google image models straight at Google (generateContent; Nano Banana 3 advanced controls via Interactions) with the operator's own key
// (GEMINI_API_KEY in the settings) instead of through OpenRouter. Why: OpenRouter serves them from a pool that all its customers
// share; on 2026-10-09 it answered Nano Banana 2.1 with "temporarily rate-limited upstream" (limit_source
// upstream_provider_shared_pool) until 09:00 CEST. A call with the own key counts against the own quota at Google.
//
//   hasKey()              GEMINI_API_KEY is set (any form: the prefix of the key is not checked)
//   accepts(payload)      this call goes to Google: key set, model in MODELS and nothing in the payload that cannot be translated
//                         (such a payload stays with OpenRouter, untouched)
//   createImage(payload)  takes the payload of lib/openrouter.js createImage and answers in its shape,
//                         { data: [{ b64_json, media_type }], usage: { cost } }, so storeImageResult (lib/tools.js) stays as it is
//   GeminiImageError      what createImage throws. `fallback`: the router (lib/tools.js createImage) may try the call once through
//                         OpenRouter, after HTTP 401, 402, 403, 404, 429 or 5xx, an invalid key, no answer, a timeout, an answer
//                         that is no JSON or a request above the inline limit; never after a block of the safety filter, an answer
//                         without an image or any other 400. Advanced NB3 options never fall back.
//                         `summary`: for the log, numbers and fixed words only.
//
// Checked on 2026-10-09 with free calls (models.list, a field check with an empty `contents`):
//   version  v1beta: gemini-nano-banana-2.1 is listed there only (GET under v1 answers 404), although the examples of the docs
//            use v1
//   codes    gemini-nano-banana-2.1 and gemini-3-pro-image (stable, listed under v1 and v1beta); the preview code of Pro still
//            answers but is not used
//   format   generationConfig.imageConfig { aspectRatio, imageSize } is accepted; generationConfig.responseFormat.image, which the
//            examples of the docs show, answers 400 (aspectRatio is an enum there, not a string)
// Per the docs, not checked with a call (ai.google.dev/gemini-api/docs: generate-content/image-generation, image-understanding,
// api-errors, pricing):
//   request  the key in the header x-goog-api-key; contents[0].parts = [{ text }, { inline_data: { mime_type, data } }, ...];
//            responseModalities TEXT and IMAGE; aspect ratios 1:1 1:4 1:8 2:3 3:2 3:4 4:1 4:3 4:5 5:4 8:1 9:16 16:9 21:9 (the
//            list of Nano Banana 2.1; the app sends only the seven of tools.IMAGE_RATIOS); images inline as PNG, JPEG, WEBP, HEIC
//            or HEIF, 20 MB for the whole request
//   answer   candidates[0].content.parts[] with inlineData { mimeType, data } (interim images of the thinking carry
//            thought: true), finishReason (STOP, IMAGE_SAFETY, IMAGE_OTHER ...), promptFeedback.blockReason, usageMetadata
//   errors   401 key missing, invalid or expired, 402 prepaid credit used up, 403 no permission, 404 not found, 429 limit,
//            500/503/504 the service. Not checked and not on that page: the older answer of Google APIs to an invalid or expired
//            key, 400 with the reason API_KEY_INVALID; it counts like the 401.
//   prices   USD per 1M tokens (page updated 2026-10-07): Nano Banana 2.1 input 1.50, text and thinking 7.50, image 30 (1K =
//            1120 tokens = 0.0336); Nano Banana Pro input 2.00, text and thinking 12.00, image 120 (1K and 2K = 1120 tokens)

// Legacy generateContent pricing retained for compatibility. Nano Banana 3 (checked 2026-12-08): code gemini-nano-banana-3, GA on v1beta, Paid Tier only
// (https://dataphoenix.info/news/google-nano-banana-3-gemini-api-release). Input 1.50 and image 30 USD per 1M tokens
// (https://openrouter.ai/google/gemini-nano-banana-3); text/thinking is unpublished, assumed 7.50 as for 2.1.

// Officially confirmed API contract (December 2026, supplied documentation; no live probe):
// https://aistudio.google.com/docs/image-generation
// https://aistudio.google.com/docs/models/gemini-nano-banana-3
// NB3 advanced controls use Interactions, revision 2026-05-20. Layers are a prompt instruction,
// not an API field. Usage tokens are undocumented; charge the published per-image price.

const { getSetting } = require('./settings');
const imageModels = require('./image-models');

const NB3_MODEL = 'google/gemini-nano-banana-3';
const IMAGE_SIZES = Object.freeze(['1K', '2K', '4K', '8K']);
const THINKING_LEVELS = Object.freeze(['minimal', 'medium', 'high']);
const LAYER_COUNTS = Object.freeze([3, 4, 5, 6]);
const IMAGE_SIZE_USD = Object.freeze({ '1K': 0.0336, '2K': 0.0504, '4K': 0.113, '8K': 0.3402 });
// Live on cd.kuble.ai, 2026-12-09: NB3 Edit image, 1K, one reference, medium thinking:
// estimated 0.034 USD, billed 0.056 USD including input tokens and thinking at 7.50 USD/M.
const THINKING_USD = Object.freeze({ minimal: 0.004, medium: 0.024, high: 0.048 });
const INTERACTIONS_URL = 'https://generativelanguage.googleapis.com/v1beta/interactions';
const INTERACTIONS_TIMEOUT_MS = 600 * 1000;
const NEW_FIELDS = ['image_size', 'thinking_level', 'background', 'layers', 'layer_names', 'mime_type'];
// The language of the layer names (layer_names): a short tag like de, en or es.
const NAME_LANGUAGES = Object.freeze({ de: 'German', en: 'English', es: 'Spanish', fr: 'French', it: 'Italian' });
const KEY_REQUIRED_MESSAGE = 'Nano Banana 3 mit Auflösung, Denkstufe, transparentem Hintergrund oder Ebenen läuft nur direkt bei Google: GEMINI_API_KEY unter Einstellungen hinterlegen.';

function needsGoogle(payload) {
  return NEW_FIELDS.some((name) => payload?.[name] !== undefined &&
    !(name === 'image_size' && payload[name] === '1K') &&
    !(name === 'thinking_level' && payload[name] === 'medium'));
}

function imagePriceUsd(size, count, references) {
  return (IMAGE_SIZE_USD[size] || IMAGE_SIZE_USD['1K']) * count + references * 0.00084;
}

// Layers: Google also returns (and presumably bills) one opaque composite of all layers (live on cd.kuble.ai, 2026-12-09:
// 4 layers asked, 5 images back), so the estimate counts one image more than the layers.
function estimateUsd({ size = '1K', thinking = 'medium', layers, count = layers ? (layers === true ? 6 : layers) + 1 : 1, references = 0 } = {}) {
  // Layer decomposition keeps its existing estimate: measured 0.169 USD against 0.236 USD estimated.
  const thinkingUsd = layers ? 0 : (THINKING_USD[thinking] ?? THINKING_USD.medium) * count;
  return Math.round((imagePriceUsd(size, count, references) + thinkingUsd) * 1e6) / 1e6;
}

const BASE_URL = 'https://generativelanguage.googleapis.com/v1beta/models';
// An own timer per request, as in the other clients (lib/elevenlabs.js, lib/gts.js); it covers the wait for the body, too.
// 120 s leave room for the thinking of the models and stay below the 300 s after which fetch of Node gives up by itself.
const TIMEOUT_MS = 120 * 1000;
// 20 MB for the request with its inline images (per the docs); the margin is for the JSON around them. A larger one is not sent.
const MAX_REQUEST_BYTES = 19 * 1024 * 1024;
const MAX_DETAIL_LENGTH = 600;
// The app sends OpenRouter no size, and the estimates of lib/image-models.js are the price of 1K, so 1K is asked for.
const IMAGE_SIZE = '1K';
const ASPECT_RATIOS = Object.freeze(['1:1', '1:4', '1:8', '2:3', '3:2', '3:4', '4:1', '4:3', '4:5', '5:4', '8:1', '9:16', '16:9', '21:9']);
const REFERENCE_MIME = Object.freeze(['image/png', 'image/jpeg', 'image/webp', 'image/heic', 'image/heif']);
// The fields of an OpenRouter payload that are translated; a payload with any other field stays with OpenRouter.
const PAYLOAD_FIELDS = Object.freeze(['model', 'prompt', 'n', 'aspect_ratio', 'input_references']);
// HTTP statuses of Google after which the call may be tried once through OpenRouter (and every 5xx).
const FALLBACK_STATUSES = new Set([401, 402, 403, 404, 429]);

// App model id (the id on OpenRouter) -> code at Google and prices in USD per 1M tokens. The one place of this table.
const MODELS = Object.freeze({
  'google/gemini-nano-banana-2.1': Object.freeze({
    code: 'gemini-nano-banana-2.1',
    usdPerMillionTokens: Object.freeze({ input: 1.5, text: 7.5, image: 30 })
  }),
  'google/gemini-nano-banana-3': Object.freeze({
    code: 'gemini-nano-banana-3',
    usdPerMillionTokens: Object.freeze({ input: 1.5, text: 7.5, image: 30 })
  }),
  'google/gemini-3-pro-image': Object.freeze({
    code: 'gemini-3-pro-image',
    usdPerMillionTokens: Object.freeze({ input: 2, text: 12, image: 120 })
  })
});

// `code`: GEMINI_IMAGE_HTTP (an HTTP error), GEMINI_IMAGE_NETWORK (no answer: connection, DNS, a body that broke off),
// GEMINI_IMAGE_TIMEOUT, GEMINI_IMAGE_BAD_ANSWER (no JSON), GEMINI_IMAGE_TOO_LARGE (above the inline limit, not sent),
// GEMINI_IMAGE_BLOCKED (no image, with a reason), GEMINI_IMAGE_NO_IMAGE (no image, no reason), GEMINI_IMAGE_UNSUPPORTED (no key or a
// payload that accepts() refuses; the router never calls it so). `status`: the HTTP status of Google, 0 without one.
class GeminiImageError extends Error {
  constructor(message, { code, status = 0, fallback = false, summary = '' } = {}) {
    super(message);
    this.name = 'GeminiImageError';
    this.code = code;
    this.status = status;
    this.fallback = fallback;
    this.summary = summary || code;
  }
}

function apiKey() {
  return String(getSetting('GEMINI_API_KEY') || '').trim();
}

function hasKey() {
  return Boolean(apiKey());
}

// The key never leaves this module in a message or a summary.
function scrub(text, key) {
  const value = String(text ?? '');
  return key && key.length >= 8 ? value.split(key).join('[GEMINI_API_KEY]') : value;
}

// The camelCase name of a field (what the REST answer uses) or its snake_case name.
function field(object, camel, snake) {
  if (!object || typeof object !== 'object') return undefined;
  return object[camel] !== undefined ? object[camel] : object[snake];
}

// { mime, data } of a base64 data URL of a supported image, else null.
function readDataUrl(url) {
  if (typeof url !== 'string' || !url.startsWith('data:')) return null;
  const comma = url.indexOf(',');
  if (comma < 0 || comma > 120) return null;
  const [mime, ...flags] = url.slice(5, comma).split(';');
  const type = mime.trim().toLowerCase();
  return flags.includes('base64') && REFERENCE_MIME.includes(type) ? { mime: type, data: url.slice(comma + 1) } : null;
}

// What an OpenRouter payload means for Google, { model, profile, prompt, ratio, references }, or null when a part of it cannot be
// handed over. The payload is only read.
function translate(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  if (payload.mime_type !== undefined && payload.mime_type !== 'image/png') return null;
  if (Object.keys(payload).some((name) => !PAYLOAD_FIELDS.includes(name) && !NEW_FIELDS.includes(name))) return null;
  const model = typeof payload.model === 'string' ? payload.model.trim() : '';
  const profile = Object.prototype.hasOwnProperty.call(MODELS, model) ? MODELS[model] : null;
  if (NEW_FIELDS.some((name) => payload[name] !== undefined) && model !== NB3_MODEL) return null;
  if (payload.image_size !== undefined && !IMAGE_SIZES.includes(payload.image_size)) return null;
  if (payload.thinking_level !== undefined && !THINKING_LEVELS.includes(payload.thinking_level)) return null;
  if (payload.background !== undefined && payload.background !== 'transparent') return null;
  if (payload.layers !== undefined && payload.layers !== true && !LAYER_COUNTS.includes(payload.layers)) return null;
  if (payload.layer_names !== undefined && (payload.layers === undefined || !Object.prototype.hasOwnProperty.call(NAME_LANGUAGES, payload.layer_names))) return null;
  if (!profile || typeof payload.prompt !== 'string' || !payload.prompt.trim()) return null;
  if (payload.n !== undefined && payload.n !== 1) return null;
  if (payload.aspect_ratio !== undefined && !ASPECT_RATIOS.includes(payload.aspect_ratio)) return null;
  const list = payload.input_references === undefined ? [] : payload.input_references;
  if (!Array.isArray(list)) return null;
  const references = [];
  for (const reference of list) {
    const parsed = reference?.type === 'image_url' ? readDataUrl(reference.image_url?.url) : null;
    if (!parsed) return null;
    references.push(parsed);
  }
  return { model, profile, prompt: payload.prompt, ratio: payload.aspect_ratio, references, size: payload.image_size || IMAGE_SIZE, thinking: payload.thinking_level === 'medium' ? undefined : payload.thinking_level, background: payload.background, layers: payload.layers, names: payload.layer_names, mime: payload.mime_type };
}

function accepts(payload) {
  return hasKey() && translate(payload) !== null;
}

// The text first, then the reference images in their order.
function buildBody(plan) {
  const parts = [{ text: plan.prompt }];
  for (const reference of plan.references) parts.push({ inline_data: { mime_type: reference.mime, data: reference.data } });
  const imageConfig = plan.ratio ? { aspectRatio: plan.ratio, imageSize: IMAGE_SIZE } : { imageSize: IMAGE_SIZE };
  return { contents: [{ parts }], generationConfig: { responseModalities: ['TEXT', 'IMAGE'], imageConfig } };
}

// True only for a PNG that certainly has no alpha channel: colour type 0, 2 or 3 (grey, RGB, palette) without a tRNS chunk.
// Anything else (RGBA, grey+alpha, not a PNG, unreadable) is false.
function isOpaquePng(b64) {
  let buffer;
  try { buffer = Buffer.from(String(b64 || ''), 'base64'); } catch (_) { return false; }
  if (buffer.length < 33 || buffer.readUInt32BE(0) !== 0x89504e47 || buffer.toString('latin1', 12, 16) !== 'IHDR') return false;
  if (![0, 2, 3].includes(buffer[25])) return false;
  for (let offset = 8; offset + 8 <= buffer.length;) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString('latin1', offset + 4, offset + 8);
    if (type === 'tRNS') return false;
    if (type === 'IDAT' || type === 'IEND') return true;
    offset += 12 + length;
  }
  return true;
}

// The layers of a decomposition: layer 0 (the opaque background) and the transparent layers. An opaque image after the first
// is the composite of all layers that Google adds at the end; it is no layer (it would cover all of them in the Composer).
// Without any transparent layer nothing can be told apart and the list stays as it came.
function splitComposite(images) {
  const rest = images.slice(1);
  if (!rest.some((image) => !isOpaquePng(image.b64_json))) return { layers: images, composites: 0, kept: images.map((_, index) => index) };
  const kept = [0, ...rest.map((image, index) => (isOpaquePng(image.b64_json) ? -1 : index + 1)).filter((index) => index > 0)];
  const layers = kept.map((index) => images[index]);
  return { layers, composites: images.length - layers.length, kept };
}

// The names of the layers from the text Google writes next to the images: a JSON object {"names":[...]} (as asked in the prompt),
// also inside a code fence or after other words; a plain list of lines is not trusted. Returns the cleaned names (at most 40
// characters, no line breaks) or [].
function readLayerNames(texts) {
  const text = (Array.isArray(texts) ? texts : []).join('\n');
  const candidates = text.match(/\{[^{}]*"names"\s*:\s*\[[^\]]*\][^{}]*\}/g) || [];
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      if (Array.isArray(parsed.names)) {
        return parsed.names.map((name) => (typeof name === 'string' ? name.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 40) : ''));
      }
    } catch (_) {
      /* the next candidate */
    }
  }
  return [];
}

// The names that belong to the layers that are kept: Google names either the layers only or every image it returned (the
// composite too). Any other count gives no names (null for each layer) rather than wrong ones.
function namesForLayers(names, images, kept) {
  if (names.length === kept.length) return kept.map((_, index) => names[index] || null);
  if (names.length === images.length) return kept.map((index) => names[index] || null);
  return kept.map(() => null);
}

function buildInteractionsBody(plan) {
  const prompt = plan.layers
    ? `Decompose this image into ${plan.layers === true ? '3 to 6' : plan.layers} separate full-size layers: layer 0 the opaque background, then transparent RGBA foreground layers in back-to-front z-order. Return each layer as a separate full-size PNG image, all with identical dimensions and alignment, so stacking them reconstructs the original image. Do not return a combined or composite preview image. Additional instructions: ${plan.prompt}`
    : plan.prompt;
  const naming = plan.layers && plan.names
    ? ` Also write, as text and before the images, exactly one JSON object {"names":[...]} with a short name (one to three words, in ${NAME_LANGUAGES[plan.names]}) for each returned layer, in the same order as the layer images, for example the object or the text it shows; name layer 0 after the background it shows.`
    : '';
  const response_format = { type: 'image', image_size: plan.size };
  if (plan.ratio) response_format.aspect_ratio = plan.ratio;
  if (plan.layers || plan.background || plan.mime) response_format.mime_type = 'image/png';
  if (!plan.layers && plan.background) response_format.background = plan.background;
  const body = {
    model: plan.profile.code,
    input: [{ type: 'text', text: prompt + naming }, ...plan.references.map((ref) => ({ type: 'image', mime_type: ref.mime, data: ref.data }))],
    response_format
  };
  if (plan.layers || plan.thinking) body.generation_config = { thinking_level: plan.layers ? 'high' : plan.thinking };
  return body;
}

// Use the bundled undici dispatcher when present, without adding a dependency. Keep the own
// 600 s deadline; transport deadlines leave it time to fire even while waiting for the body.
let longDispatcher;
function interactionDispatcher() {
  if (longDispatcher) return longDispatcher;
  const current = globalThis[Symbol.for('undici.globalDispatcher.1')];
  if (typeof current?.constructor !== 'function' || current.constructor === Object) return undefined;
  try {
    longDispatcher = new current.constructor({ headersTimeout: 660000, bodyTimeout: 660000 });
    if (typeof longDispatcher.dispatch !== 'function') longDispatcher = undefined;
  } catch (_) { /* The runtime may not expose a compatible dispatcher. */ }
  return longDispatcher;
}

/* ---------- errors ---------- */

// The readable part of an error body: { error: { code, message, status, details: [{ reason }] } }, also as the first entry of a
// list; any other body is taken as text, an HTML page by its title.
function readErrorBody(text) {
  let message = String(text ?? '').trim();
  let status = '';
  let reason = '';
  try {
    const parsed = JSON.parse(message);
    const error = (Array.isArray(parsed) ? parsed[0] : parsed)?.error;
    if (error && typeof error === 'object') {
      message = typeof error.message === 'string' ? error.message : '';
      status = [error.status, error.code].find((value) => typeof value === 'string') || '';
      reason = (Array.isArray(error.details) ? error.details : []).map((item) => item?.reason).find((value) => typeof value === 'string') || '';
    }
  } catch (_) {
    /* not JSON: the text itself */
  }
  if (/^\s*<(!doctype|html)/i.test(message)) message = /<title>([^<]*)<\/title>/i.exec(message)?.[1] || '';
  return { message: message.replace(/\s+/g, ' ').trim(), status: /^[A-Za-z0-9_.-]{1,40}$/.test(status) ? status : '', reason };
}

function httpError(status, text, key) {
  const body = readErrorBody(text);
  const badKey = status === 400 && (body.reason === 'API_KEY_INVALID' || /API key (not valid|expired)/i.test(body.message));
  const hint = badKey || status === 401 || status === 403 ? ' - GEMINI_API_KEY pruefen (Einstellungen)' : '';
  const detail = scrub(body.message, key).slice(0, MAX_DETAIL_LENGTH) || `Google antwortete mit HTTP ${status}`;
  return new GeminiImageError(`Google ${status}: ${detail}${hint}`, {
    code: 'GEMINI_IMAGE_HTTP',
    status,
    fallback: badKey || FALLBACK_STATUSES.has(status) || status >= 500,
    summary: scrub(`HTTP ${status}${body.status ? ` ${body.status}` : ''}`, key)
  });
}

// One request: the status and the text of the answer. Everything fetch throws is no answer; the own timer makes it a timeout.
async function send(url, body, key, timeoutMs, interactions = false) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'x-goog-api-key': key, 'Content-Type': 'application/json', ...(interactions ? { 'Api-Revision': '2026-05-20' } : {}) },
      ...(interactions && interactionDispatcher() ? { dispatcher: interactionDispatcher() } : {}),
      body,
      signal: controller.signal
    });
    return { status: response.status, text: await response.text() };
  } catch (err) {
    if (controller.signal.aborted) {
      const seconds = Math.round(timeoutMs / 1000);
      throw new GeminiImageError(`Google antwortet nicht (Timeout nach ${seconds} Sekunden).`, { code: 'GEMINI_IMAGE_TIMEOUT', fallback: true, summary: `timeout after ${seconds} s` });
    }
    const cause = String(err?.cause?.code || err?.code || '');
    const code = /^[A-Z0-9_]{1,40}$/.test(cause) ? ` (${cause})` : '';
    const what = scrub(err?.message || err, key).replace(/\s+/g, ' ').trim().slice(0, 200);
    throw new GeminiImageError(`Google nicht erreichbar: ${what}${code}`, { code: 'GEMINI_IMAGE_NETWORK', fallback: true, summary: `no answer${code}` });
  } finally {
    clearTimeout(timer);
  }
}

/* ---------- answer ---------- */

// The final image: the last one that is no interim image of the thinking (thought: true), else the last image there is.
function pickImage(parts) {
  const images = [];
  for (const part of Array.isArray(parts) ? parts : []) {
    const inline = field(part, 'inlineData', 'inline_data');
    const mime = String(field(inline, 'mimeType', 'mime_type') || 'image/png').toLowerCase();
    if (typeof inline?.data === 'string' && inline.data && mime.startsWith('image/')) images.push({ data: inline.data, mime, thought: part.thought === true });
  }
  const final = images.filter((image) => !image.thought);
  return final[final.length - 1] || images[images.length - 1] || null;
}

function tokens(value) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : 0;
}

// The cost in USD from usageMetadata: the prompt (text and images) at the input price, the thinking and the text of the answer at
// the text price, the image tokens at the image price. Without the list by kind (candidatesTokensDetails) all tokens of the answer
// count as image tokens, the dearer kind. Without image tokens: the list price of one image (lib/image-models.js), never 0.
function costOf(usage, plan, generated = true) {
  const prices = plan.profile.usdPerMillionTokens;
  const input = tokens(field(usage, 'promptTokenCount', 'prompt_token_count'));
  const details = field(usage, 'candidatesTokensDetails', 'candidates_tokens_details');
  let image = tokens(field(usage, 'candidatesTokenCount', 'candidates_token_count'));
  let text = tokens(field(usage, 'thoughtsTokenCount', 'thoughts_token_count'));
  if (Array.isArray(details) && details.length) {
    image = 0;
    for (const entry of details) {
      const count = tokens(field(entry, 'tokenCount', 'token_count'));
      if (String(entry?.modality || '').toUpperCase() === 'IMAGE') image += count;
      else text += count;
    }
  }
  if (!generated && !(Array.isArray(details) && details.length)) {
    text += image;
    image = 0;
  }
  if (!image && generated) return imageModels.estimateUsd(plan.model);
  return Math.round(input * prices.input + text * prices.text + image * prices.image) / 1e6;
}

// No image. A reason of the model or of the filter gets the sentence that OpenRouter hands on for the same answer of Gemini
// ("OpenRouter 400: Gemini could not generate an image (IMAGE_OTHER)", live on 2026-10-07), with "Google:" in front instead.
function noImageError(candidate, feedback) {
  const blockReason = String(field(feedback, 'blockReason', 'block_reason') || '');
  const finishReason = String(field(candidate, 'finishReason', 'finish_reason') || '');
  const reason = (blockReason || (finishReason !== 'STOP' ? finishReason : '')).slice(0, 60);
  if (reason) {
    const err = new GeminiImageError(`Google: Gemini could not generate an image (${reason})`, { code: 'GEMINI_IMAGE_BLOCKED' });
    err.safetyBlocked = isSafetyReason(reason);
    return err;
  }
  const text = (Array.isArray(candidate?.content?.parts) ? candidate.content.parts : [])
    .filter((part) => part?.thought !== true && typeof part?.text === 'string')
    .map((part) => part.text)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
  return new GeminiImageError(text ? `Google: Gemini answered with text instead of an image: ${text.slice(0, 300)}` : 'Google: Gemini returned no image.', {
    code: 'GEMINI_IMAGE_NO_IMAGE'
  });
}

function readAnswer(text, plan) {
  let data;
  try {
    data = JSON.parse(text);
  } catch (_) {
    throw new GeminiImageError('Google lieferte keine gueltige JSON-Antwort.', { code: 'GEMINI_IMAGE_BAD_ANSWER', fallback: true, summary: 'answer is no JSON' });
  }
  const candidate = Array.isArray(data?.candidates) ? data.candidates[0] : null;
  const image = pickImage(candidate?.content?.parts);
  if (!image) {
    const err = noImageError(candidate, field(data, 'promptFeedback', 'prompt_feedback'));
    // A refused answer can still report billed tokens. Never invent an image charge for it.
    const usage = field(data, 'usageMetadata', 'usage_metadata');
    if (usage && err.safetyBlocked) err.usage = { cost: costOf(usage, plan, false) };
    throw err;
  }
  return {
    data: [{ b64_json: image.data, media_type: image.mime }],
    usage: { cost: costOf(field(data, 'usageMetadata', 'usage_metadata'), plan) }
  };
}

/* ---------- call ---------- */

// One image at Google. `timeoutMs` is for tests.
async function createImage(payload, { timeoutMs } = {}) {
  const advanced = needsGoogle(payload);
  const key = apiKey();
  if (!key && advanced) throw new GeminiImageError(KEY_REQUIRED_MESSAGE, { code: 'GEMINI_IMAGE_KEY_REQUIRED' });
  try {
    const plan = key ? translate(payload) : null;
    if (!plan) {
      const message = key ? 'Dieser Bildaufruf laesst sich nicht an Google uebergeben.' : 'Kein GEMINI_API_KEY gesetzt. Unter Einstellungen hinterlegen.';
      throw new GeminiImageError(message, { code: 'GEMINI_IMAGE_UNSUPPORTED', fallback: true });
    }
    const body = JSON.stringify(advanced ? buildInteractionsBody(plan) : buildBody(plan));
    const bytes = Buffer.byteLength(body);
    if (bytes > MAX_REQUEST_BYTES) {
      const megabytes = (bytes / (1024 * 1024)).toFixed(1);
      throw new GeminiImageError(`Die Anfrage ist mit ${megabytes} MB zu gross fuer Google (inline hoechstens 20 MB).`, {
        code: 'GEMINI_IMAGE_TOO_LARGE', fallback: true, summary: 'request too large'
      });
    }
    const long = advanced && (['4K', '8K'].includes(plan.size) || plan.layers);
    const answer = await send(advanced ? INTERACTIONS_URL : `${BASE_URL}/${plan.profile.code}:generateContent`, body, key,
      timeoutMs ?? (long ? INTERACTIONS_TIMEOUT_MS : TIMEOUT_MS), advanced);
    if (answer.status < 200 || answer.status >= 300) throw httpError(answer.status, answer.text, key);
    if (!advanced) return readAnswer(answer.text, plan);
    let data;
    try { data = JSON.parse(answer.text); }
    catch (_) { throw new GeminiImageError('Google lieferte keine gueltige JSON-Antwort.', { code: 'GEMINI_IMAGE_BAD_ANSWER' }); }
    const images = [];
    const texts = [];
    for (const step of Array.isArray(data?.steps) ? data.steps : []) {
      if (step?.type !== 'model_output') continue;
      for (const item of Array.isArray(step.content) ? step.content : []) {
        if (item?.type === 'image' && typeof item.data === 'string' && item.data) {
          images.push({ b64_json: item.data, media_type: item.mime_type || 'image/png' });
        } else if (item?.type === 'text' && typeof item.text === 'string') {
          texts.push(item.text);
        }
      }
    }
    if (!images.length && typeof data?.output_image?.data === 'string' && data.output_image.data) {
      images.push({ b64_json: data.output_image.data, media_type: data.output_image.mime_type || 'image/png' });
    }
    if (!images.length) {
      const inline = readDataUrl(data?.output_image?.uri);
      if (inline) images.push({ b64_json: inline.data, media_type: inline.mime });
    }
    if (!images.length) throw noImageError(data, field(data, 'promptFeedback', 'prompt_feedback') || data);
    // Every image Google returned is booked, the composite too (it is generated output); only the list of layers leaves it out.
    // Keep Interactions billing at the image/reference price, independent of the thinking estimate.
    const usage = { cost: Math.round(imagePriceUsd(plan.size, images.length, plan.references.length) * 1e6) / 1e6 };
    if (!plan.layers) return { data: images, usage };
    const { layers, composites, kept } = splitComposite(images);
    const names = plan.names ? namesForLayers(readLayerNames(texts), images, kept) : null;
    return { data: layers, composites, usage, ...(names ? { names } : {}) };
  } catch (err) {
    if (err instanceof GeminiImageError) {
      err.message = scrub(err.message, key);
      if (advanced) err.fallback = false;
    }
    throw err;
  }
}

// Only explicit safety reasons qualify; IMAGE_OTHER and ordinary HTTP errors stay final.
function isSafetyReason(reason) {
  return /^(IMAGE_SAFETY|IMAGE_PROHIBITED_CONTENT|SAFETY|PROHIBITED_CONTENT|BLOCKLIST|SPII)$/.test(reason);
}

function isSafetyBlock(err) {
  if (typeof err?.safetyBlocked === 'boolean') return err.safetyBlocked;
  if (err?.status && err.status !== 400) return false;
  if (/\b(IMAGE_SAFETY|IMAGE_PROHIBITED_CONTENT|PROHIBITED_CONTENT)\b/.test(String(err?.message || ''))) return true;
  try {
    const body = typeof err?.body === 'string' ? JSON.parse(err.body) : err?.body;
    const candidate = body?.candidates?.[0];
    const feedback = field(body, 'promptFeedback', 'prompt_feedback');
    return isSafetyReason(String(field(candidate, 'finishReason', 'finish_reason') || field(feedback, 'blockReason', 'block_reason') || body?.error?.code || ''));
  } catch (_) {
    return false;
  }
}

module.exports = {
  NB3_MODEL, IMAGE_SIZES, THINKING_LEVELS, LAYER_COUNTS, IMAGE_SIZE_USD, THINKING_USD, NAME_LANGUAGES, readLayerNames, namesForLayers,
  INTERACTIONS_TIMEOUT_MS, KEY_REQUIRED_MESSAGE, ASPECT_RATIOS, needsGoogle, estimateUsd, isOpaquePng,
  isSafetyBlock,
  MODELS,
  TIMEOUT_MS,
  GeminiImageError,
  hasKey,
  accepts,
  createImage
};
