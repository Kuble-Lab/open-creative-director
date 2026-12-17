'use strict';

// Runway Dev REST API. Only the fixed API origin receives the secret. Neither signed
// storage URLs nor image data belong in the job record, logs, or errors.
const { createWriteStream } = require('node:fs');
const { pipeline } = require('node:stream/promises');
const { getSetting } = require('./settings');

const BASE = 'https://api.dev.runwayml.com/v1/';
const VERSION = '2024-11-06';
const KEY = 'RUNWAYML_API_SECRET';
const TASK = /^[A-Za-z0-9_-]{1,128}$/;
const ENDPOINTS = new Set(['text_to_mesh', 'image_to_mesh', 'text_to_image', 'image_to_video']);
const MAX_DATA_URI = 4900000;
const MAX_RESULT_BYTES = 256 * 1024 * 1024;

class RunwayError extends Error {
  constructor(code, message, retryable = false) {
    super(message);
    this.code = code;
    this.retryable = retryable;
  }
}

function storageUrl(value) {
  let url;
  try { url = new URL(value); } catch (_) { /* invalid */ }
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.port ||
      !/\.(runwayml\.com|runway\.com|cloudfront\.net|amazonaws\.com|storage\.googleapis\.com)$/i.test(url.hostname)) {
    throw new RunwayError('RUNWAY_STORAGE', 'Runway returned an unsupported storage address.');
  }
  return url.href;
}

function signalFor(parent, ms) {
  const timeout = AbortSignal.timeout(ms);
  return parent ? AbortSignal.any([parent, timeout]) : timeout;
}

function createClient({ fetchImpl = (...args) => global.fetch(...args), getKey = () => getSetting(KEY) } = {}) {
  const hasKey = () => Boolean(getKey()?.trim());
  async function request(url, options, operation) {
    let response;
    try {
      response = await fetchImpl(url, { ...options, redirect: 'error' });
    } catch (_) {
      if (options.signal?.aborted && options.signal.reason?.name === 'AbortError') throw options.signal.reason;
      throw new RunwayError('RUNWAY_NETWORK', 'Runway connection interrupted. Check the task history before submitting again.', true);
    }
    if (response.ok) return response;
    await response.body?.cancel().catch(() => {});
    const status = response.status;
    if (operation === 'api') {
      if ([401, 403].includes(status)) throw new RunwayError('RUNWAY_KEY', 'Check the Runway API secret and project access.');
      if (status === 402) throw new RunwayError('RUNWAY_CREDITS', 'Insufficient Runway API credits.');
      if (status === 400 || status === 422) throw new RunwayError('RUNWAY_INPUT', 'Runway rejected the inputs. Check the images and prompt.');
    }
    throw new RunwayError('RUNWAY_RESPONSE', 'Runway ' + operation + ' (HTTP ' + status + ')', status === 408 || status === 429 || status >= 500);
  }

  async function api(route, body, signal) {
    const key = getKey()?.trim();
    if (!key) throw new RunwayError('RUNWAY_KEY', 'RUNWAYML_API_SECRET is not set');
    const response = await request(BASE + route, {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: 'Bearer ' + key, 'X-Runway-Version': VERSION, 'Content-Type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: signalFor(signal, 90000)
    }, 'api');
    try { return await response.json(); }
    catch (_) { throw new RunwayError('RUNWAY_RESPONSE', 'Invalid Runway response.', true); }
  }

  // Prefer an inline image for small files. Larger ones keep their original quality
  // with an ephemeral upload. The last multipart field must be the file.
  async function imageUri(bytes, type, signal, forceUpload = false) {
    signal?.throwIfAborted();
    const prefix = 'data:image/' + type + ';base64,';
    if (!forceUpload && prefix.length + 4 * Math.ceil(bytes.length / 3) <= MAX_DATA_URI) {
      return prefix + bytes.toString('base64');
    }
    const filename = 'reference.' + (type === 'jpeg' ? 'jpg' : type);
    const ticket = await api('uploads', { filename, type: 'ephemeral' }, signal);
    if (!ticket?.fields || !/^runway:\/\//.test(ticket.runwayUri)) throw new RunwayError('RUNWAY_STORAGE', 'Invalid Runway upload ticket.');
    const form = new FormData();
    for (const [key, value] of Object.entries(ticket.fields)) form.append(key, value);
    form.append('file', new Blob([bytes], { type: 'image/' + type }), filename);
    const response = await request(storageUrl(ticket.uploadUrl), { method: 'POST', body: form, signal: signalFor(signal, 120000) }, 'upload');
    await response.body?.cancel().catch(() => {});
    return ticket.runwayUri;
  }

  async function submit(endpoint, body) {
    if (!ENDPOINTS.has(endpoint)) throw new RunwayError('RUNWAY_INPUT', 'Unknown Runway endpoint.');
    // A lost reply can mean a paid task was accepted. Never retry a POST.
    const result = await api(endpoint, body);
    if (typeof result?.id !== 'string' || !TASK.test(result.id)) throw new RunwayError('RUNWAY_RESPONSE', 'Missing Runway task ID. Check task history.');
    return result.id;
  }

  async function getTask(id) {
    if (!TASK.test(id)) throw new RunwayError('RUNWAY_RESPONSE', 'Invalid Runway task ID.');
    return api('tasks/' + id);
  }

  async function downloadToFile(value, file, maxBytes = MAX_RESULT_BYTES) {
    const response = await request(storageUrl(value), { signal: signalFor(null, 180000) }, 'download');
    const tooLarge = () => new RunwayError('RUNWAY_SIZE', 'Runway result too large.');
    const expected = Number(response.headers.get('content-length'));
    if (expected > maxBytes) {
      await response.body?.cancel().catch(() => {});
      throw tooLarge();
    }
    let count = 0;
    try {
      await pipeline(response.body, async function* (chunks) {
        for await (const chunk of chunks) {
          count += chunk.length;
          if (count > maxBytes) throw tooLarge();
          yield chunk;
        }
      }, createWriteStream(file, { flags: 'wx' }));
    } catch (err) {
      if (err instanceof RunwayError) throw err;
      throw new RunwayError('RUNWAY_DOWNLOAD', 'Runway download interrupted.', true);
    }
    if (!count || (expected && !response.headers.has('content-encoding') && count !== expected)) {
      throw new RunwayError('RUNWAY_DOWNLOAD', 'Incomplete Runway download.', true);
    }
  }
  return { hasKey, imageUri, submit, getTask, downloadToFile };
}

module.exports = { ...createClient(), createClient, RunwayError, KEY };
