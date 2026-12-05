'use strict';

// Juice Platform API, following the bundled 2026-10-15 OpenAPI contract.
const { setTimeout: delay } = require('node:timers/promises');
const BASE = 'https://api.tryjuice.ai/v1';
const FALLBACK_USD = 0.70;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const MAX_JSON_BYTES = 8 * 1024 * 1024;
const MAX_HTML_BYTES = 2 * 1024 * 1024;
const ID = /^gen_[A-Za-z0-9_-]{24}$/;
const IMAGE_TYPES = new Map([['image/png', '.png'], ['image/jpeg', '.jpg'], ['image/webp', '.webp'], ['image/gif', '.gif'], ['image/avif', '.avif']]);

const MESSAGES = {
  key: ['Der Juice-API-Schlüssel fehlt. Ein Admin trägt ihn unter Einstellungen → Dienste ein (JUICE_API_KEY).', 'The Juice API key is missing. An admin sets it under Settings → Services (JUICE_API_KEY).', 'Falta la clave de la API de Juice. Un administrador la define en Ajustes → Servicios (JUICE_API_KEY).'],
  funds: ['Juice: Guthaben reicht nicht aus', 'Juice: insufficient balance', 'Juice: saldo insuficiente'],
  busy: ['Juice: Zu viele aktive Generierungen. Bitte warten und den Lauf erneut starten.', 'Juice: too many active generations. Wait and retry the run.', 'Juice: demasiadas generaciones activas. Espera y vuelve a ejecutar.'],
  failed: ['Juice-Generierung fehlgeschlagen', 'Juice generation failed', 'La generación de Juice ha fallado'],
  screenshot: ['Juice: Screenshot ausgelassen; HTML wurde gespeichert', 'Juice: screenshot skipped; HTML was saved', 'Juice: captura omitida; se ha guardado el HTML']
};
function message(key, lang) { return MESSAGES[key][lang === 'de' ? 0 : lang === 'es' ? 2 : 1]; }
function allowedUrl(value) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443') ||
      !(url.hostname === 'tryjuice.ai' || url.hostname.endsWith('.tryjuice.ai'))) {
    throw new Error('Juice: download host is not allowed');
  }
  return url.href;
}
async function boundedBody(res, max) {
  if (Number(res.headers.get('content-length')) > max) {
    await res.body?.cancel();
    throw new Error('Juice: response exceeds size limit');
  }
  const chunks = [];
  let bytes = 0;
  for await (const chunk of res.body || []) {
    bytes += chunk.length;
    if (bytes > max) throw new Error('Juice: response exceeds size limit');
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}
function usdOf(value) {
  for (const source of [value?.usage, value?.cost, value]) {
    for (const field of ['cost_usd', 'total_cost_usd', 'billed_usd', 'usd']) {
      const usd = source?.[field];
      if (typeof usd === 'number' && Number.isFinite(usd) && usd >= 0) return usd;
    }
  }
  return null;
}
function estimatedUsd(me) {
  const usd = me?.estimated_per_design_usd ?? me?.billing?.estimated_per_design_usd;
  return typeof usd === 'number' && Number.isFinite(usd) && usd >= 0 ? usd : FALLBACK_USD;
}
function createClient({ env = process.env, fetchImpl = (...args) => global.fetch(...args), sleep = (ms, signal) => delay(ms, undefined, { signal }), pollMs = 3000, timeoutMs = 9 * 60 * 1000 } = {}) {
  let account = null;
  let accountAt = 0;
  let accountKey = '';
  const hasKey = () => Boolean(String(env.JUICE_API_KEY || '').trim());
  async function request(route, { body, key, signal, lang, raw = false } = {}) {
    if (!hasKey()) throw Object.assign(new Error(message('key', lang)), { code: 'JUICE_KEY_MISSING' });
    const timeout = AbortSignal.timeout(30000);
    const res = await fetchImpl(`${BASE}${route}`, {
      method: body !== undefined ? 'POST' : 'GET', redirect: 'error',
      headers: { Authorization: `Bearer ${String(env.JUICE_API_KEY).trim()}`, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(key ? { 'Idempotency-Key': key } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}), signal: signal ? AbortSignal.any([signal, timeout]) : timeout
    });
    const buffer = await boundedBody(res, raw ? MAX_HTML_BYTES : MAX_JSON_BYTES);
    let data;
    if (!raw || !res.ok) {
      try { data = JSON.parse(buffer.toString('utf8')); } catch (_) { data = {}; }
    }
    if (!res.ok) {
      const error = data.error || {};
      let detail = `Juice: HTTP ${res.status} (${error.code || 'API_ERROR'})`;
      if (res.status === 402) {
        const d = error.details || {};
        detail = `${message('funds', lang)} (balance_usd: ${d.balance_usd ?? '?'}, estimated_per_design_usd: ${d.estimated_per_design_usd ?? '?'})`;
      } else if (res.status === 429) detail = message('busy', lang);
      throw Object.assign(new Error(detail), { code: error.code || 'JUICE_API_ERROR', status: res.status });
    }
    return raw ? buffer.toString('utf8') : data;
  }
  async function me(options = {}) {
    const key = String(env.JUICE_API_KEY || '');
    if (account && accountKey === key && Date.now() - accountAt < 60000) return account;
    account = await request('/me', options);
    accountKey = key;
    accountAt = Date.now();
    return account;
  }
  async function image(url, signal) {
    // Redirects are refused, so a trusted URL cannot redirect to an internal or unrelated host. Never send the API key here.
    const res = await fetchImpl(allowedUrl(url), { redirect: 'error', signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30000)]) : AbortSignal.timeout(30000) });
    if (!res.ok) throw new Error(`Juice: image download failed (HTTP ${res.status})`);
    const mime = String(res.headers.get('content-type') || '').split(';')[0].toLowerCase();
    if (!IMAGE_TYPES.has(mime)) { await res.body?.cancel(); throw new Error('Juice: unsupported image type'); }
    const buffer = await boundedBody(res, MAX_IMAGE_BYTES);
    if (!buffer.length) throw new Error('Juice: empty image');
    return { buffer, mime, ext: IMAGE_TYPES.get(mime) };
  }
  async function generate(body, { key, signal, lang, onJob = async () => {} } = {}) {
    signal?.throwIfAborted();
    const jobs = new Map();
    const started = Date.now();
    let failure;
    try {
      // Let the create response return even on cancellation, so every created id can be cancelled.
      const created = await request('/generations', { body: { ...body, wait: 'none' }, key, lang });
      const entries = created.object === 'list' ? created.data : [created];
      for (const job of entries || []) {
        if (!ID.test(job?.id)) throw new Error('Juice: invalid generation id');
        jobs.set(job.id, job);
      }
      if (jobs.size !== body.count) throw new Error('Juice: unexpected number of generations');
      while (true) {
        signal?.throwIfAborted();
        for (const job of jobs.values()) await onJob(job);
        const bad = [...jobs.values()].find((job) => !['pending', 'processing', 'completed'].includes(job.status));
        if (bad) throw Object.assign(new Error(`${message('failed', lang)}: ${bad.status} (${bad.error?.code || 'GENERATION_FAILED'})`), { code: bad.error?.code || 'GENERATION_FAILED' });
        if ([...jobs.values()].every((job) => job.status === 'completed')) break;
        if (Date.now() - started > timeoutMs) throw new Error('Juice: generation timeout');
        await sleep(pollMs, signal);
        for (const job of jobs.values()) {
          if (job.status === 'completed') continue;
          const updated = await request(`/generations/${job.id}?include=artifacts`, { signal, lang });
          if (updated.id !== job.id) throw new Error('Juice: generation id mismatch');
          jobs.set(job.id, updated);
        }
      }
      return [...jobs.values()];
    } catch (err) { failure = err; throw err; }
    finally {
      if (failure) {
        await Promise.all([...jobs.values()].filter((job) => ['pending', 'processing'].includes(job.status)).map(async (job) => {
          try {
            const canceled = await request(`/generations/${job.id}/cancel`, { body: {}, lang });
            if (canceled.id === job.id) jobs.set(job.id, canceled);
          } catch (_) { /* Cancellation is best effort; do not hide the original error. */ }
        }));
        for (const job of jobs.values()) await onJob(job);
      }
    }
  }
  return { hasKey, me, image, generate, html: (id, options) => request(`/generations/${id}/html`, { ...options, raw: true }), estimate: () => usdOf(account) ?? estimatedUsd(account) };
}
module.exports = { createClient, allowedUrl, boundedBody, usdOf, estimatedUsd, message, FALLBACK_USD, MAX_IMAGE_BYTES, MAX_HTML_BYTES, ID, IMAGE_TYPES };
