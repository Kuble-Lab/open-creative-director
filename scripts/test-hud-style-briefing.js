'use strict';
// No provider traffic and no listening socket, including the real API handlers.
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const https = require('node:https');
const savedFetch = global.fetch, savedRequest = https.request;
global.fetch = async () => { throw new Error('Unexpected network request'); };
https.request = () => { throw new Error('Unexpected HTTPS request'); };
const express = require('express');
const access = require('../lib/access');
const custom = require('../lib/music-video-hud/custom-styles');
const themes = require('../lib/music-video-hud/themes');
const store = require('../lib/store');
const assets = require('../lib/nodes/assets');
const budgetLib = require('../lib/budget');
const { createBriefingService, FRAME_BRIEF, cleanJuiceHtml, referenceImage } = require('../lib/hud-style-briefing');
const { registerHudStyleRoutes } = require('../lib/hud-style-routes');
const MODEL = 'anthropic/claude-fable-5.2';
const viewer = { active: true, email: 'briefing@example.com', kind: 'internal', identified: true };
const participant = { ...viewer, kind: 'participant' };
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jGf8AAAAASUVORK5CYII=';
const input = (patch = {}) => ({ text: 'Rote Nachrichten mit violetten Akzenten', base: 'news', maxUsd: 5, ...patch });
const good = () => ({ base: 'news', accent: '#B83280', vars: { 'bg-page': '#112233' }, slots: { show: 'MUSIC NEWS' }, post: { grain: 0.2 } });
function fixture({ key = true, brainKey = true, answers = [good()], config = {}, budget, html, generate, postJson, usage } = {}) {
  const calls = { brain: [], juice: [], html: [], me: [], entries: [], begins: [], releases: 0 };
  const client = { hasKey: () => key, estimate: () => 0.7,
    me: async (options) => { calls.me.push(options); return { estimated_per_design_usd: 0.7 }; },
    generate: async (body, options) => {
      calls.juice.push({ body, options });
      if (generate) return generate(body, options);
      const job = { id: 'gen_123456789012345678901234', status: 'completed', model: 'juice-1', usage: { cost_usd: 0.63 } };
      await options.onJob(job); await options.onJob(job); // Polls must never double-book.
      return [job];
    },
    html: async (id, options) => { calls.html.push({ id, options }); return html || '<script src="x">stealSecrets()</script><div>RED FRAME</div>'; }
  };
  const router = { hasKey: () => brainKey, postJson: async (route, payload, options) => {
    calls.brain.push({ route, payload: structuredClone(payload), options });
    if (postJson) return postJson(route, payload, options);
    const answer = answers[Math.min(calls.brain.length - 1, answers.length - 1)];
    return { choices: [{ message: { content: typeof answer === 'string' ? answer : JSON.stringify(answer) } }], usage: usage || { cost: 0.02, prompt_tokens: 300, completion_tokens: 100 } };
  } };
  const service = createBriefingService({ client, router, loadConfig: () => ({ brainModels: [MODEL, 'anthropic/claude-sonnet-5.5'], defaultBrain: MODEL, ...config }),
    chooseModel: (ctx, params, fallback) => access.brainModelFor(viewer, params.model || fallback, { restrictedModels: ctx.config.restrictedBrainModels, defaultBrain: ctx.config.defaultBrain }).model,
    budget: budget || { begin: async (who, opts) => { calls.begins.push({ who, opts }); return { key: 'test-budget', release() { calls.releases++; } }; } },
    recordToolCost: async (entry, context) => { calls.entries.push({ ...entry, context }); }
  });
  return { service, calls, client };
}
async function api(service) {
  const app = express(); registerHudStyleRoutes(app, { briefing: service });
  return async (path, body, { method = 'post', who = viewer, onRequest } = {}) => {
    const route = app._router.stack.find((layer) => layer.route?.path === '/api/hud-styles' + path && layer.route.methods[method]).route;
    const req = Object.assign(new EventEmitter(), { body, ip: 'test', get() { return 'de'; } });
    const res = Object.assign(new EventEmitter(), { statusCode: 200, writableEnded: false, headers: {}, status(value) { this.statusCode = value; return this; },
      json(value) { this.body = value; this.writableEnded = true; return this; }, set(name, value) { this.headers[name] = value; return this; } });
    const old = access.viewerOf; access.viewerOf = () => who;
    try { if (onRequest) onRequest(req, res); await route.stack.at(-1).handle(req, res); }
    finally { access.viewerOf = old; }
    assert.equal(req.listenerCount('aborted'), 0); assert.equal(res.listenerCount('close'), 0);
    return res;
  };
}
async function main() {
  const a = fixture();
  const controller = new AbortController();
  const result = await a.service.fromBriefing(input({ image: PNG }), { viewer, signal: controller.signal });
  assert.equal(result.style.source, 'briefing'); assert.equal(result.style.base, 'news');
  assert.equal(custom.validateStyle(result.style).style.accent, '#B83280');
  assert.equal(result.juice.used, true); assert.match(result.juice.generationId, /^gen_/);
  assert.equal(a.calls.juice[0].body.count, 1); assert.equal(a.calls.juice[0].body.model, 'juice-1');
  assert.ok(a.calls.juice[0].body.prompt.startsWith(input().text)); assert.ok(a.calls.juice[0].body.prompt.includes(FRAME_BRIEF));
  assert.deepEqual(a.calls.juice[0].body.images, [PNG]);
  assert.equal(a.calls.html.length, 1); assert.equal(a.calls.html[0].options.signal, controller.signal);
  const payload = JSON.stringify(a.calls.brain[0].payload);
  assert.ok(payload.includes('RED FRAME')); assert.ok(!payload.includes('stealSecrets')); assert.ok(!payload.includes('<script'));
  assert.ok(payload.includes('bg-page')); assert.ok(payload.includes('news-crawl')); assert.ok(payload.includes('{{channel}}'));
  assert.equal(a.calls.brain[0].options.signal, controller.signal); assert.equal(a.calls.brain[0].payload.response_format.type, 'json_object');
  assert.deepEqual(a.calls.entries.map((e) => e.type), ['juice', 'brain']);
  assert.equal(a.calls.entries[0].bookingId, 'juice:gen_123456789012345678901234'); assert.equal(a.calls.entries[0].billing, 'provider');
  assert.equal(a.calls.entries[1].context.budgetKey, 'test-budget'); assert.equal(result.costUsd, 0.65);
  assert.equal(a.calls.begins[0].opts.label, 'hud style briefing'); assert.equal(a.calls.releases, 1);
  assert.equal(JSON.stringify(result.style).includes('RED FRAME'), false);

  const noKey = fixture({ key: false });
  const noJuice = await noKey.service.fromBriefing(input(), { viewer });
  assert.equal(noJuice.juice.used, false); assert.equal(noKey.calls.juice.length, 0); assert.equal(noKey.calls.me.length, 0);
  assert.deepEqual(noKey.calls.entries.map((e) => e.type), ['brain']);
  assert.equal(noKey.service.estimateBriefing({}, { viewer }).parts[0].usd, 0);
  const off = fixture(); await off.service.fromBriefing(input({ useJuice: false }), { viewer }); assert.equal(off.calls.juice.length, 0);
  const tokenCost = fixture({ key: false, usage: { prompt_tokens: 600, completion_tokens: 100 } });
  const tokenResult = await tokenCost.service.fromBriefing(input(), { viewer });
  assert.equal(tokenResult.costUsd, (600 * 8 + 100 * 40) / 1e6); assert.equal(tokenCost.calls.entries[0].billing, 'estimated');
  const missingUsage = fixture({ key: false, usage: {} });
  const missingUsageResult = await missingUsage.service.fromBriefing(input(), { viewer });
  assert.equal(missingUsageResult.costUsd, missingUsage.service.estimateBriefing({ text: input().text }, { viewer }).parts[1].usd / 2);

  const bad = { ...good(), vars: { 'bg-page': '#224466', stolen: 'url(https://bad.invalid)' }, extraCss: '@import "https://bad.invalid";', frameHtml: '<script>evil()</script>' };
  const repair = fixture({ key: false, answers: [bad, bad] });
  const repaired = await repair.service.fromBriefing(input(), { viewer });
  assert.equal(repair.calls.brain.length, 2); assert.equal(repair.calls.entries.length, 2);
  assert.ok(JSON.stringify(repair.calls.brain[1].payload.messages).includes('Validation errors'));
  assert.equal(repaired.style.vars['bg-page'], '#224466'); assert.equal(repaired.style.vars.stolen, undefined);
  assert.equal(repaired.style.extraCss, ''); assert.equal(repaired.style.frameHtml, null);
  assert.ok(repaired.warnings.some((w) => w.includes('verworfen'))); custom.validateStyle(repaired.style);
  const fixed = fixture({ key: false, answers: ['```json\n{}\n```', good()] });
  const fixedResult = await fixed.service.fromBriefing(input(), { viewer });
  assert.equal(fixed.calls.brain.length, 2); assert.equal(fixedResult.style.accent, '#B83280'); assert.ok(fixedResult.warnings.length);
  const malformed = fixture({ key: false, answers: ['not JSON', '[]'] });
  const minimal = await malformed.service.fromBriefing(input({ base: 'auto' }), { viewer });
  assert.equal(minimal.style.base, 'news'); custom.validateStyle(minimal.style);

  for (const extraCss of ['.x{background:url(https://bad.invalid/a)}', '@import "https://bad.invalid";', '.x{color:expression(alert(1))}']) {
    const evil = fixture({ key: false, answers: [{ ...good(), extraCss, frameHtml: '<div onclick="evil()">X</div>' }] });
    const safe = await evil.service.fromBriefing(input(), { viewer });
    assert.equal(safe.style.frameHtml, null); assert.equal(safe.style.extraCss, '');
    assert.ok(!JSON.stringify(safe.style).includes('bad.invalid')); custom.validateStyle(safe.style);
  }
  const frame = fixture({ key: false, answers: [{ ...good(), frameHtml: themes.get('news').frameHtml }] });
  assert.ok((await frame.service.fromBriefing(input(), { viewer })).style.frameHtml.includes('news-crawl'));
  const brokenFrame = fixture({ key: false, answers: [{ ...good(), frameHtml: '<div>Missing adapters</div>' }] });
  assert.equal((await brokenFrame.service.fromBriefing(input(), { viewer })).style.frameHtml, null);
  const auto = fixture({ key: false, answers: [{ base: 'camcorder', accent: '#ff0000' }] });
  assert.equal((await auto.service.fromBriefing(input({ base: 'auto' }), { viewer })).style.base, 'camcorder');

  const limited = fixture({ config: { restrictedBrainModels: ['anthropic/claude-sonnet-5.5'] } });
  const caps = limited.service.capabilities(participant);
  assert.deepEqual(caps.models, ['anthropic/claude-sonnet-5.5']); assert.equal(caps.defaultModel, caps.models[0]);
  await assert.rejects(limited.service.fromBriefing(input({ model: MODEL }), { viewer: participant }), { code: 'HUD_STYLE_FORBIDDEN' });
  assert.equal(limited.calls.begins.length, 0); assert.equal(limited.calls.juice.length, 0);
  const missingBrain = fixture({ brainKey: false });
  assert.equal(missingBrain.service.capabilities(viewer).available, false);
  await assert.rejects(missingBrain.service.fromBriefing(input(), { viewer }), { code: 'HUD_STYLE_BRIEFING_UNAVAILABLE' });
  assert.equal(a.service.capabilities({ active: true, email: null }).available, false);
  const unknown = fixture({ config: { brainModels: ['unknown/model'], defaultBrain: 'unknown/model' } });
  assert.throws(() => unknown.service.estimateBriefing({ model: 'unknown/model' }, { viewer }), { code: 'HUD_STYLE_BRIEFING_UNAVAILABLE' });

  for (const patch of [{ text: 'short' }, { text: 'x'.repeat(2001) }, { useJuice: 'yes' }, { base: 'unknown' }, { image: 'https://bad.invalid/a.png' }, { image: PNG.replace('image/png', 'image/gif') }, { image: 'data:image/png;base64,YmFk' }]) {
    const f = fixture(); await assert.rejects(f.service.fromBriefing(input(patch), { viewer }), { code: 'HUD_STYLE_INVALID' });
    assert.equal(f.calls.entries.length, 0); assert.equal(f.calls.juice.length, 0);
  }
  await assert.rejects(referenceImage('data:image/png;base64,' + Buffer.alloc(8 * 1024 * 1024 + 1).toString('base64'), viewer), { code: 'HUD_STYLE_INVALID' });
  assert.ok(Buffer.byteLength(cleanJuiceHtml('x'.repeat(70000))) <= 60 * 1024);
  assert.equal(cleanJuiceHtml('<SCRIPT type="text/javascript">bad()</SCRIPT><div>ok</div><script>unfinished'), '<div>ok</div>');
  const aborted = fixture(); const stop = new AbortController(); stop.abort();
  await assert.rejects(aborted.service.fromBriefing(input(), { viewer, signal: stop.signal }), { name: 'AbortError' });
  assert.equal(aborted.calls.begins.length, 0);
  const canceled = fixture({ generate: async (_body, opts) => { throw Object.assign(new Error('stop'), { name: 'AbortError', signal: opts.signal }); } });
  await assert.rejects(canceled.service.fromBriefing(input(), { viewer }), { name: 'AbortError' }); assert.equal(canceled.calls.releases, 1);
  const failedBrain = fixture({ postJson: async () => { throw new Error('provider failed'); } });
  await assert.rejects(failedBrain.service.fromBriefing(input(), { viewer }), (err) => err.costUsd === 0.63);
  assert.equal(failedBrain.calls.releases, 1); assert.equal(failedBrain.calls.entries.length, 1);

  const priceChange = fixture();
  let quote = 0.7;
  priceChange.client.estimate = () => quote;
  priceChange.client.me = async () => { quote = 1.4; return { estimated_per_design_usd: quote }; };
  const oldQuote = priceChange.service.estimateBriefing({ text: input().text }, { viewer });
  await assert.rejects(priceChange.service.fromBriefing(input({ maxUsd: oldQuote.usd }), { viewer }), (err) => err.code === 'COST_APPROVAL_REQUIRED' && err.data.estimate.usd > oldQuote.usd);
  assert.equal(priceChange.calls.juice.length, 0); assert.equal(priceChange.calls.releases, 1);
  quote = 0.7;
  await priceChange.service.fromBriefing(input(), { viewer });
  assert.equal(priceChange.calls.begins.at(-1).opts.estimateUsd, priceChange.service.estimateBriefing({ text: input().text }, { viewer }).usd);

  // Existing image assets are resolved by ID only after the workflow's visibility check.
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'hud-briefing-'));
  const file = path.join(tmp, 'ref.png'); await fs.writeFile(file, Buffer.from(PNG.split(',')[1], 'base64'));
  const readAccess = store.readSessionAccess, valueFromAsset = assets.valueFromAsset, assetFilePath = assets.assetFilePath;
  let assetReads = 0;
  store.readSessionAccess = async () => ({ owner: viewer.email, shareMode: 'private' });
  assets.valueFromAsset = async (session, id) => { assetReads++; assert.equal(session, 'session'); assert.equal(id, 'asset'); return { type: 'image', file: 'ref.png' }; };
  assets.assetFilePath = () => file;
  try {
    assert.equal(await referenceImage({ assetId: 'asset', sessionId: 'session' }, viewer), PNG);
    assert.equal(await referenceImage('asset', viewer, 'session'), PNG);
    const reads = assetReads;
    await assert.rejects(referenceImage({ assetId: 'asset', sessionId: 'session' }, { ...viewer, email: 'other@example.com' }), { code: 'HUD_STYLE_FORBIDDEN' });
    assert.equal(assetReads, reads);
    await assert.rejects(referenceImage({ assetId: 'asset', sessionId: '../bad' }, viewer), { code: 'HUD_STYLE_INVALID' });
  } finally { store.readSessionAccess = readAccess; assets.valueFromAsset = valueFromAsset; assets.assetFilePath = assetFilePath; await fs.rm(tmp, { recursive: true, force: true }); }

  // The real participant budget implementation rejects the request before either paid provider starts.
  const realBudget = budgetLib.createBudget({ index: { refresh: async () => {}, spent: () => 0, teamSpent: () => 0, creditUsedMusd: () => 0, spentByKey: () => 0 },
    teams: () => ({ membershipsOf: () => [{ budgetUsd: 0.001, budgetStart: '2026-01-01' }] }) });
  const low = fixture({ budget: realBudget }); const lowApi = await api(low.service);
  const denied = await lowApi('/from-briefing', input(), { who: participant });
  assert.equal(denied.statusCode, 402); assert.ok(denied.body.code.startsWith('BUDGET_')); assert.equal(low.calls.juice.length, 0); assert.equal(low.calls.brain.length, 0);

  const f = fixture(); const invoke = await api(f.service);
  const estimated = await invoke('/briefing/estimate', { useJuice: true, model: MODEL, textLength: Array.from(input().text).length });
  assert.equal(estimated.statusCode, 200); assert.deepEqual(estimated.body.parts.map((p) => p.kind), ['juice', 'brain']);
  assert.equal(estimated.body.parts[0].usd, 0.7); assert.ok(estimated.body.usd >= estimated.body.parts.reduce((s, p) => s + p.usd, 0) - 1e-8);
  assert.equal(f.calls.juice.length, 0); assert.equal(f.calls.brain.length, 0); assert.equal(f.calls.begins.length, 0);
  const approval = await invoke('/from-briefing', input({ maxUsd: undefined }));
  assert.equal(approval.statusCode, 409); assert.equal(approval.body.code, 'COST_APPROVAL_REQUIRED'); assert.equal(approval.body.estimate.usd, estimated.body.usd);
  assert.equal(f.calls.begins.length, 0); assert.equal(f.calls.me.length, 0);
  assert.equal((await invoke('/from-briefing', input({ maxUsd: estimated.body.usd - 0.0001 }))).statusCode, 409);
  assert.equal((await invoke('/from-briefing', input({ maxUsd: String(estimated.body.usd) }))).statusCode, 409);
  const allowed = await invoke('/from-briefing', input({ maxUsd: estimated.body.usd })); assert.equal(allowed.statusCode, 200); assert.equal(allowed.body.style.source, 'briefing');
  const listing = await invoke('', null, { method: 'get' }); assert.equal(listing.body.briefing.available, true); assert.equal(listing.body.briefing.defaultModel, MODEL);
  await invoke('/from-briefing', input());
  const rate = await invoke('/from-briefing', input()); assert.equal(rate.statusCode, 429); assert.ok(rate.headers['Retry-After']);

  let emitted = false, responseRef;
  const disconnect = fixture({ key: false, postJson: async (_route, _payload, options) => {
    responseRef.emit('close'); assert.equal(options.signal.aborted, true); emitted = true; options.signal.throwIfAborted();
  } });
  const disconnectApi = await api(disconnect.service);
  await disconnectApi('/from-briefing', input(), { onRequest(_req, res) { responseRef = res; } });
  assert.equal(emitted, true); assert.equal(disconnect.calls.releases, 1);
  console.log('test-hud-style-briefing.js: ok');
}
main().catch((err) => { console.error(err); process.exitCode = 1; }).finally(() => { global.fetch = savedFetch; https.request = savedRequest; });
