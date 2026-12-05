'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const juice = require('../juice');
const assets = require('./assets');
const costs = require('../costs');
const budget = require('../budget');
const { textValue, listValue, sha256Hex, canonicalJson } = require('./types');
const { createScreenshot } = require('../juice-screenshot');

function brandSentence(value) {
  if (!value) return '';
  let profile;
  try { profile = JSON.parse(value); } catch (_) { throw new Error('Juice: brand must be a branding profile (JSON)'); }
  const colors = (profile.colors || []).map((c) => c.hex).filter(Boolean).slice(0, 12);
  const fonts = (profile.fonts || []).map((f) => f.family).filter(Boolean).slice(0, 6);
  return colors.length || fonts.length ? `\nBranding: ${colors.length ? `colors ${colors.join(', ')}; ` : ''}${fonts.length ? `fonts ${fonts.join(', ')}.` : ''}` : '';
}
function references(text) {
  const ids = [...new Set(String(text || '').trim().split(/[\s,]+/).filter(Boolean))];
  if (ids.length > 5 || ids.some((id) => !juice.ID.test(id))) throw new Error('Juice: reference_ids requires at most 5 valid generation IDs');
  return ids;
}
async function inputImages(ctx, input) {
  const items = input?.type === 'list' ? input.items : input ? [input] : [];
  if (items.length > 4) throw new Error('Juice: at most 4 images are allowed');
  return Promise.all(items.map(async (item) => {
    // Public references from agent calls are also accepted, but downloads stay on the Juice allowlist.
    if (!item.assetId && typeof item.url === 'string') {
      if (/^data:image\/(png|jpeg|webp|gif|avif);base64,[A-Za-z0-9+/]+={0,2}$/.test(item.url)) {
        if (Buffer.byteLength(item.url.split(',')[1], 'base64') > juice.MAX_IMAGE_BYTES) throw new Error('Juice: image exceeds 20 MB');
        return item.url;
      }
      const url = new URL(item.url);
      if (url.protocol !== 'https:' || url.username || url.password) throw new Error('Juice: reference images require public HTTPS URLs');
      return url.href;
    }
    if (item.sessionId !== ctx.sessionId) throw new Error('Juice: image belongs to another workflow');
    const file = assets.assetFilePath(item);
    if ((await fs.stat(file)).size > juice.MAX_IMAGE_BYTES) throw new Error('Juice: image exceeds 20 MB');
    const mime = [...juice.IMAGE_TYPES].find(([, ext]) => ext === path.extname(file).toLowerCase() || (ext === '.jpg' && path.extname(file).toLowerCase() === '.jpeg'))?.[0];
    if (!mime) throw new Error('Juice: unsupported reference image type');
    const buffer = await fs.readFile(file);
    if (!buffer.length || buffer.length > juice.MAX_IMAGE_BYTES) throw new Error('Juice: invalid image size');
    return `data:${mime};base64,${buffer.toString('base64')}`;
  }));
}

// Shared by the node and the HUD briefing: terminal jobs are booked once, even on cancellation.
function createJobAccountant({ model, me, journal }) {
  const accounted = new Map();
  const onJob = async (job) => {
    if (accounted.has(job.id) || ['pending', 'processing'].includes(job.status)) return;
    const actual = juice.usdOf(job);
    if (actual === null && job.status !== 'completed') return;
    const usd = actual ?? juice.usdOf(me) ?? juice.estimatedUsd(me);
    await journal({ type: 'juice', model: job.model || model, cost: usd,
      bookingId: `juice:${job.id}`, billing: actual === null ? 'estimated' : 'provider' });
    accounted.set(job.id, usd);
  };
  return { accounted, onJob };
}

function createDefinition(options = {}) {
  const api = options.api || juice.createClient(options);
  const screenshot = options.screenshot || createScreenshot();
  const journal = options.journal || ((entry) => costs.recordCost(entry));
  return {
    type: 'design.juice', category: 'utility', provider: 'juice', label: 'Design with Juice',
    description: 'Generate private HTML pages and photographs from a brief with Juice. About USD 0.70 per variant; optional PNG preview on a render node. Connect input.branding for colors and fonts.',
    keywords: ['juice', 'design', 'website', 'html', 'landing page'],
    inputs: [{ id: 'prompt', type: 'text', required: true, param: 'prompt' }, { id: 'images', type: 'image', multiple: true, max: 4 }, { id: 'reference', type: 'text' }, { id: 'brand', type: 'text' }],
    outputs: [{ id: 'html', type: 'document' }, { id: 'screenshot', type: 'image[]' }, { id: 'images', type: 'image[]' }, { id: 'generation_id', type: 'text' }],
    params: [
      { id: 'prompt', kind: 'textarea', default: '', inline: true },
      { id: 'count', kind: 'integer', min: 1, max: 4, default: 1 },
      { id: 'model', kind: 'select', options: ['juice-latest', 'juice-1'], default: 'juice-latest' },
      { id: 'preview_format', kind: 'select', options: ['desktop', 'mobile', 'video'], default: 'desktop' }
    ],
    paid: true, async: true, timeoutMs: 12 * 60 * 1000,
    available: () => api.hasKey() ? true : 'JUICE_API_KEY is not set',
    cost: { unit: 'usd', history: false, estimate: (params) => ({ usd: api.hasKey() ? api.estimate() * (Number(params.count) || 1) : 0 }) },
    // Estimates are synchronous; prepare the account price before the planner asks for it.
    cacheStamp: async (_params, ctx) => {
      if (api.hasKey()) await api.me({ lang: ctx.uiLang }).catch(() => {});
      return undefined;
    },
    validate: (params, ports) => !ports.prompt?.connected && !String(params.prompt || '').trim()
      ? [{ code: 'required_input', port: 'prompt', message: 'Juice: connect or write a brief' }] : [],
    execute: async (ctx, inputs, params) => {
      if (!api.hasKey()) throw Object.assign(new Error(juice.message('key', ctx.uiLang)), { code: 'JUICE_KEY_MISSING' });
      ctx.signal?.throwIfAborted();
      const brief = String(inputs.prompt?.value ?? params.prompt ?? '').trim();
      const prompt = brief + brandSentence(inputs.brand?.value);
      if (!brief || [...prompt].length > 32000) throw new Error('Juice: brief must contain 1–32000 characters including branding');
      const count = params.count ?? 1;
      const model = params.model || 'juice-latest';
      if (!Number.isInteger(count) || count < 1 || count > 4 || !['juice-1', 'juice-latest'].includes(model)) throw new Error('Juice: invalid count or model');
      const images = await inputImages(ctx, inputs.images);
      const reference_ids = references(inputs.reference?.value);
      const body = { prompt, model, count, ...(images.length ? { images } : {}), ...(reference_ids.length ? { reference_ids } : {}) };
      if (Buffer.byteLength(JSON.stringify(body)) > 32 * 1024 * 1024) throw new Error('Juice: request exceeds 32 MiB');
      if (!ctx.runId || !ctx.nodeId) throw new Error('Juice: runId and nodeId are required for idempotency');
      const key = `kcd-juice-${sha256Hex(canonicalJson([ctx.runId, ctx.nodeId, ctx.itemIndex ?? null, body]))}`;
      const me = await api.me({ signal: ctx.signal, lang: ctx.uiLang });
      const { accounted, onJob } = createJobAccountant({ model, me, journal: async (entry) => {
        await journal({ ts: new Date().toISOString(), sessionId: ctx.sessionId, user: ctx.user || 'lokal', ...entry });
        if (ctx.toolCtx?.budgetKey) budget.settle(ctx.toolCtx.budgetKey, entry.cost);
      } });
      let scratch;
      try {
        const jobs = await api.generate(body, { key, signal: ctx.signal, lang: ctx.uiLang, onJob });
        scratch = await assets.createScratchDir(ctx.sessionId);
        const variants = [];
        for (const job of jobs) {
          ctx.signal?.throwIfAborted();
          const html = job.artifacts?.html || await api.html(job.id, { signal: ctx.signal, lang: ctx.uiLang });
          if (!html.trim() || Buffer.byteLength(html) > juice.MAX_HTML_BYTES) throw new Error('Juice: HTML is empty or exceeds 2 MB');
          const sourceFile = path.join(scratch, `${job.id}.html`);
          await fs.writeFile(sourceFile, html);
          const page = await assets.saveOutputFile(ctx.sessionId, { kind: 'document', ext: '.html', sourceFile, prompt: `Juice: ${job.title || job.id}`, cost: accounted.get(job.id) });
          const photos = [];
          const values = [];
          let totalBytes = 0;
          const links = [...new Map((job.artifacts?.assets || []).map((photo) => [photo.url, photo])).values()];
          if (links.length > 32) throw new Error('Juice: too many photographs (max 32)');
          for (const photo of links) {
            const downloaded = await api.image(photo.url, ctx.signal);
            totalBytes += downloaded.buffer.length;
            if (totalBytes > 80 * 1024 * 1024) throw new Error('Juice: photographs exceed 80 MB per design');
            const file = path.join(scratch, `photo-${values.length}${downloaded.ext}`);
            await fs.writeFile(file, downloaded.buffer);
            values.push(await assets.saveOutputFile(ctx.sessionId, { kind: 'image', ext: downloaded.ext, sourceFile: file, prompt: `Juice: ${photo.alt || ''}` }));
            photos.push({ url: photo.url, ...downloaded });
          }
          const previews = [];
          try {
            const png = await screenshot(ctx, html, photos, params.preview_format || 'desktop', scratch);
            previews.push(await assets.saveOutputFile(ctx.sessionId, { kind: 'image', ext: '.png', sourceFile: png, prompt: `Juice preview: ${job.id}` }));
          } catch (err) {
            ctx.signal?.throwIfAborted();
            ctx.log?.(`${juice.message('screenshot', ctx.uiLang)} (${String(err.message).slice(0, 180)}).`);
          }
          variants.push({ html: page, screenshot: listValue('image', previews), images: listValue('image', values), generation_id: textValue(job.id) });
        }
        return { variants, cost: { usd: [...accounted.values()].reduce((sum, value) => sum + value, 0) } };
      } catch (err) {
        err.usd = [...accounted.values()].reduce((sum, value) => sum + value, 0);
        throw err;
      } finally { if (scratch) await assets.removeScratchDir(scratch); }
    }
  };
}
function registerAll(registry) { registry.register(createDefinition()); }
module.exports = { registerAll, createDefinition, brandSentence, references, inputImages, createJobAccountant };
