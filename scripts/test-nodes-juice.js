'use strict';

// All provider, render and download calls are mocked; no API key or network is needed.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { createIsolatedApp } = require('./support/isolated-app');

const ID1 = `gen_${'a'.repeat(24)}`;
const ID2 = `gen_${'b'.repeat(24)}`;
const REF = `gen_${'r'.repeat(24)}`;
const PHOTO = 'https://assets.tryjuice.ai/photo.png';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl1sAAAAASUVORK5CYII=', 'base64');
const FONT_CSS = 'https://fonts.googleapis.com/css2?family=Inter:wght@400;700&display=swap';
const IMPORT_CSS = 'https://fonts.googleapis.com/css2?family=Arimo&display=swap';
const FONT = 'https://fonts.gstatic.com/s/inter/latin.woff2';
const WOFF = Buffer.from('wOF2 mock font');
const FONT_PAGE = `<!doctype html><html><head><meta charset="utf-8">
  <link rel="preconnect" href="https://fonts.googleapis.com"><link href="https://fonts.gstatic.com" rel="dns-prefetch">
  <link href="${FONT_CSS.replace(/&/g, '&amp;')}" rel="stylesheet">
  <link rel="stylesheet" href="https://unrelated.example/style.css">
  <style>@import url('${IMPORT_CSS}'); body { font-family: Inter; }</style></head>
  <body><img src="${PHOTO}"><img src="https://unrelated.example/photo.png">
  <script>window.juiceTicker = '<meta http-equiv="refresh">';</script><script src="https://unrelated.example/app.js"></script>
  <noscript><p>Static fallback</p></noscript></body></html>`;
const fontCss = `/* latin-ext */ @font-face {font-family:Inter;src:url(https://fonts.gstatic.com/s/inter/extended.woff2) format('woff2');unicode-range:U+0100-02FF;}
  /* latin */ @font-face {font-family:Inter;src:url('${FONT}') format('woff2');unicode-range:U+0000-00FF,U+0131;}`;
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });
const params = { prompt: 'A page with only the supplied facts.', count: 2, model: 'juice-latest', preview_format: 'mobile' };

function mock({ status = 201, terminal = 'completed', actual = 0.62, estimate = 0.67, host = PHOTO, onCreate, onPoll, missingHtml = false, createCompleted = false, failedSecond = false } = {}) {
  const calls = [];
  function job(id, state) {
    return { id, object: 'generation', model: 'juice-1', status: state,
      ...(actual === null ? {} : { usage: { cost_usd: actual } }),
      ...(state === 'failed' ? { error: { code: 'CONTENT_FILTERED', message: 'mock failure' } } : {}),
      ...(state === 'completed' ? { artifacts: { html: missingHtml ? null : `<!doctype html><html><body><h1>Only supplied facts</h1><img src="${host}"></body></html>`, assets: [{ url: host, width: 1, height: 1, alt: 'Photo' }] } } : {}) };
  }
  return { calls, fetchImpl: async (url, options = {}) => {
    calls.push({ url, ...options });
    if (url.endsWith('/me')) return json({ limits: { max_active_jobs: 4 }, active_jobs: 0, ...(estimate === null ? {} : { estimated_per_design_usd: estimate }) });
    if (url.endsWith('/generations')) {
      onCreate?.();
      if (status === 402) return json({ error: { code: 'INSUFFICIENT_FUNDS', details: { balance_usd: 0.12, estimated_per_design_usd: 0.67 } } }, 402);
      if (status === 429) return json({ error: { code: 'TOO_MANY_REQUESTS' } }, 429);
      const body = JSON.parse(options.body);
      const entries = [ID1, ID2].slice(0, body.count).map((id) => job(id, createCompleted ? 'completed' : 'pending'));
      return json(body.count === 1 ? entries[0] : { object: 'list', data: entries }, status);
    }
    if (url.endsWith('/cancel')) return json(job(url.split('/').at(-2), 'canceled'));
    if (url.includes('?include=artifacts')) {
      onPoll?.();
      const id = url.split('/').at(-1).split('?')[0];
      return json(job(id, failedSecond && id === ID2 ? 'failed' : terminal));
    }
    if (url.endsWith('/html')) return new Response('<html><body>Fallback HTML</body></html>');
    if (url === PHOTO) return new Response(PNG, { headers: { 'Content-Type': 'image/png' } });
    throw new Error(`Unexpected fetch ${url}`);
  } };
}

(async () => {
  const iso = await createIsolatedApp({ loadServer: false });
  const originalFetch = global.fetch;
  global.fetch = async () => { throw new Error('Unexpected network call'); };
  try {
    const store = iso.load('lib/store');
    await store.ensureDirs();
    const assets = iso.load('lib/nodes/assets');
    const node = iso.load('lib/nodes/nodes-juice');
    const juice = iso.load('lib/juice');
    assert.equal(juice.usdOf({ usage: { usd: 0 } }), 0);
    assert.equal(juice.usdOf({ cost: { usd: 0.61 } }), 0.61);
    assert.equal(juice.usdOf({ balance_usd: 100 }), null, 'balance is never a job price');
    const screenshots = iso.load('lib/juice-screenshot');
    const costs = iso.load('lib/costs');
    const { summariseWorkflowCosts } = iso.load('lib/nodes/workflow-costs');
    const session = await store.createSession({ title: 'Mock Juice' });
    const controller = new AbortController();
    const logs = [];
    const ctx = { sessionId: session.id, runId: 'run-test', nodeId: 'juice-node', user: 'lokal', uiLang: 'de', signal: controller.signal, log: (text) => logs.push(text) };
    const env = { JUICE_API_KEY: 'ms_live_mock_only' };
    const noScreenshot = async () => { throw new Error('no render node configured'); };
    function definition(m, extra = {}) {
      return node.createDefinition({ ...m, env, sleep: async () => {}, screenshot: noScreenshot, ...extra });
    }
    const m = mock();
    const def = definition(m);
    assert.equal(def.type, 'design.juice');
    assert.equal(def.available(), true);
    assert.deepEqual(def.cost.estimate(params), { usd: 1.4 });
    await def.cacheStamp(params, ctx);
    assert.deepEqual(def.cost.estimate(params), { usd: 1.34 }, '/me price prepared for the cost dialog');
    const source = path.join(store.sessionAssetDir(session.id), 'reference.png');
    await fs.writeFile(source, PNG);
    const image = await assets.saveOutputFile(session.id, { kind: 'image', ext: '.png', sourceFile: source });
    const inputs = { prompt: { type: 'text', value: params.prompt }, images: { type: 'list', of: 'image', items: [image] },
      reference: { type: 'text', value: REF }, brand: { type: 'text', value: JSON.stringify({ colors: [{ hex: '#123456' }], fonts: [{ family: 'Montserrat' }] }) } };
    const result = await def.execute(ctx, inputs, params);
    assert.equal(result.variants.length, 2);
    assert.equal(result.cost.usd, 1.24);
    for (const [i, variant] of result.variants.entries()) {
      assert.equal(variant.html.type, 'document');
      assert.match(variant.html.file, /\.html$/);
      assert.equal((await assets.valueFromAsset(session.id, variant.html.assetId)).type, 'document');
      assert.match(await fs.readFile(assets.assetFilePath(variant.html), 'utf8'), /https:\/\/assets.tryjuice.ai\/photo.png/);
      assert.equal(variant.screenshot.items.length, 0);
      assert.equal(variant.images.items.length, 1);
      assert.deepEqual(await fs.readFile(assets.assetFilePath(variant.images.items[0])), PNG);
      assert.equal(variant.generation_id.value, [ID1, ID2][i]);
    }
    assert.equal(logs.length, 2);
    assert.match(logs[0], /Screenshot ausgelassen/);
    const create = m.calls.find((c) => c.url.endsWith('/generations'));
    const payload = JSON.parse(create.body);
    assert.equal(payload.count, 2);
    assert.equal(payload.wait, 'none');
    assert.equal(payload.model, 'juice-latest');
    assert.match(payload.prompt, /colors #123456; fonts Montserrat/);
    assert.deepEqual(payload.reference_ids, [REF]);
    assert.equal(payload.images.length, 1);
    assert.match(payload.images[0], /^data:image\/png;base64,/);
    assert.match(payload.prompt, /Attached image 1 is the client's own image/);
    assert.match(payload.prompt, /Design system – follow strictly/);

    // Defaults preserve the exact request and idempotency key for existing image-free workflows.
    const requestFor = async (input = {}, extraParams = {}) => {
      const provider = mock({ createCompleted: true });
      await definition(provider, { journal: async () => {} }).execute(ctx, input, { ...params, count: 1, ...extraParams });
      const request = provider.calls.find((call) => call.url.endsWith('/generations'));
      return { body: JSON.parse(request.body), key: request.headers['Idempotency-Key'] };
    };
    const plain = await requestFor();
    assert.deepEqual(plain.body, { prompt: params.prompt, model: params.model, count: 1, wait: 'none' });
    assert.deepEqual(await requestFor({}, { design_system: '', image_1_role: 'use', image_2_role: 'use', image_3_role: 'use', image_4_role: 'use' }), plain);
    assert.ok(plain.key, 'compare an actual idempotency key');
    assert.ok(!plain.body.prompt.includes('Attached image'));
    const { computeCacheKey } = iso.load('lib/nodes/engine');
    const withDefaults = { ...params, design_system: '', ...Object.fromEntries([1, 2, 3, 4].map((n) => [`image_${n}_role`, 'use'])) };
    assert.equal(computeCacheKey(def, params, {}), computeCacheKey(def, withDefaults, {}), 'new default params preserve engine cache keys');
    assert.notEqual(computeCacheKey(def, params, {}), computeCacheKey(def, { ...withDefaults, image_1_role: 'style' }, {}));
    const roleInputs = { images: { type: 'list', of: 'image', items: [image, image, image] } };
    const roles = (await requestFor(roleInputs, { image_1_role: 'logo', image_2_role: 'style', image_3_role: 'use' })).body.prompt;
    assert.match(roles, /image 1 is the client's logo[\s\S]*image 2 is only a style[\s\S]*image 3 is the client's own image/);
    assert.match(roles, /Do not redraw, recolor or regenerate/);
    assert.match(roles, /Do not place it in the design/);
    assert.match(roles, /Do not generate a replacement/);
    await assert.rejects(requestFor(roleInputs, { image_1_role: 'invalid' }), /invalid image role/);
    await assert.rejects(requestFor(roleInputs, { prompt: 'x'.repeat(31900) }), /32000/);
    const designText = { type: 'text', value: 'Spacing: 8px; components: rounded buttons.' };
    const design = (await requestFor({ design_system: designText }, { design_system: 'ignored inline fallback' })).body.prompt;
    assert.match(design, /Design system – follow strictly.*\nSpacing: 8px/s);
    assert.ok(!design.includes('ignored inline'));
    assert.match((await requestFor({}, { design_system: 'Inline design rules' })).body.prompt, /Inline design rules/);
    const longDesign = (await requestFor({ design_system: { type: 'text', value: '🟢'.repeat(9000) } })).body.prompt.split('components):\n')[1];
    assert.equal([...longDesign].length, 8000);
    assert.ok(longDesign.endsWith('…truncated'));
    const profile = JSON.stringify({ colors: [{ hex: '#abcdef' }], typography: [{ family: 'Inter' }], guidelines: 'Keep the logo clear of other elements.' });
    assert.match(node.brandSentence(profile), /Design system[\s\S]*colors #abcdef; fonts Inter\.[\s\S]*Guidelines:\nKeep the logo/);
    assert.ok(node.brandSentence(JSON.stringify({ guidelines: 'g'.repeat(9000) })).endsWith('…truncated'));
    assert.equal(node.brandSentence(''), '');
    assert.throws(() => node.brandSentence('bad JSON'), /branding profile/);
    const docFile = path.join(store.sessionAssetDir(session.id), 'design.md');
    await fs.writeFile(docFile, '## Design rules\nUse generous spacing.');
    const doc = await assets.saveOutputFile(session.id, { kind: 'document', ext: '.md', sourceFile: docFile });
    assert.match((await requestFor({ design_document: doc, brand: { type: 'text', value: profile } })).body.prompt, /Guidelines:[\s\S]*## Design rules/);
    await assert.rejects(requestFor({ design_document: { ...doc, sessionId: 'foreign' } }), /another workflow/);
    await requestFor({ design_document: { ...doc, file: doc.file.replace(/\.md$/, '.pdf') } });
    assert.ok(logs.some((line) => /PDF is not read/.test(line)));
    await fs.writeFile(assets.assetFilePath(doc), 'r'.repeat(40000));
    assert.ok((await requestFor({ design_document: doc })).body.prompt.endsWith('…truncated'));
    // input.branding provides an already authorized logo image separately from its relative profile paths.
    const withLogo = (await requestFor({ images: roleInputs.images, logo: image })).body;
    assert.equal(withLogo.images.length, 4);
    assert.match(withLogo.prompt, /Attached image 4 is the client's logo/);
    assert.equal((await requestFor({ logo: image })).body.images.length, 1);
    await assert.rejects(requestFor({ logo: { ...image, sessionId: 'foreign' } }), /another workflow/);
    const full = (await requestFor({ images: { type: 'list', of: 'image', items: Array(4).fill(image) }, logo: image })).body;
    assert.equal(full.images.length, 4);
    assert.ok(!full.prompt.includes("client's logo"));
    assert.ok(logs.some((line) => /four images/.test(line)));
    const brandings = iso.load('lib/brandings');
    const branding = await brandings.createBranding({ name: 'Juice test brand' });
    const logoAsset = await brandings.saveBrandingAsset(branding.id, { buffer: PNG, filename: 'logo.png' });
    await brandings.updateBranding(branding.id, { logos: [{ file: logoAsset.file, variant: 'primary' }], guidelines: 'Use only the supplied logo.' });
    const brandingNode = iso.load('lib/nodes/nodes-explainer').definitions.find((entry) => entry.type === 'input.branding');
    const brandingOutput = (await brandingNode.execute({ ...ctx, saveOutputFile: (options) => assets.saveOutputFile(session.id, options) }, {}, { branding: branding.id })).variants[0];
    assert.equal(brandingOutput.logo.sessionId, ctx.sessionId);
    const branded = (await requestFor({ brand: brandingOutput.brand, logo: brandingOutput.logo })).body;
    assert.equal(branded.images[0], `data:image/png;base64,${PNG.toString('base64')}`);
    assert.match(branded.prompt, /Use only the supplied logo\.[\s\S]*Attached image 1 is the client's logo/);
    assert.equal(create.headers.Authorization, 'Bearer ms_live_mock_only');
    assert.equal(m.calls.find((c) => c.url === PHOTO).headers, undefined, 'no API credentials on asset downloads');
    assert.ok(!m.calls.some((c) => c.url.includes('/share')));
    await def.execute(ctx, inputs, params);
    const creates = m.calls.filter((c) => c.url.endsWith('/generations'));
    assert.equal(creates[0].headers['Idempotency-Key'], creates[1].headers['Idempotency-Key'], 'retry of a run uses the same key');
    await def.execute({ ...ctx, runId: 'another-run' }, inputs, params);
    assert.notEqual(creates[0].headers['Idempotency-Key'], m.calls.filter((c) => c.url.endsWith('/generations'))[2].headers['Idempotency-Key'], 'new run can create new work');
    const rows = await costs.readCosts();
    assert.equal(rows.length, 2, 'generation id deduplicates cost journal on replay');
    assert.equal(rows[0].type, 'juice');
    assert.equal(rows[0].cost, 0.62);
    assert.equal(summariseWorkflowCosts(rows, session.id).totalUsd, 1.24);
    assert.equal(iso.load('lib/mcp/links').contentTypeOf(result.variants[0].html.file), 'text/html');
    const fileLinks = iso.load('lib/mcp/links').createFileLinks({ secretFile: path.join(iso.root, 'data', 'mock-link-secret') });
    const link = fileLinks.sign({ sessionId: session.id, file: result.variants[0].html.file });
    assert.ok(link, 'HTML is downloadable through agent result links');
    const headers = {};
    const response = { set: (values) => Object.assign(headers, values), sendFile: (file, settings) => {
      assert.equal(file, result.variants[0].html.file);
      assert.equal(settings.root, store.sessionAssetDir(session.id));
      return 'download';
    } };
    assert.equal(iso.load('lib/mcp/files').createFileHandler({ fileLinks })({ method: 'GET', params: { token: link.token } }, response), 'download');
    assert.match(headers['Content-Disposition'], /^attachment;/);
    assert.match(headers['Content-Security-Policy'], /sandbox/);

    // Missing key: no network, no cost, localized at execution and marked unavailable in the catalogue.
    for (const [lang, wording] of [['de', /fehlt/], ['en', /missing/], ['es', /Falta/]]) {
      const missing = definition({ fetchImpl: async () => { throw new Error('must never fetch'); } }, { env: {} });
      assert.equal(missing.available(), 'JUICE_API_KEY is not set');
      assert.equal(missing.cost.estimate(params).usd, 0);
      await assert.rejects(missing.execute({ ...ctx, uiLang: lang }, {}, params), wording);
    }
    for (const status of [402, 429]) {
      let booked = 0;
      const bad = definition(mock({ status }), { journal: async () => { booked++; } });
      await assert.rejects(bad.execute(ctx, {}, params), status === 402 ? /Guthaben.*0\.12.*0\.67/ : /Zu viele aktive/);
      assert.equal(booked, 0);
    }
    let booked = [];
    const failed = definition(mock({ terminal: 'failed', actual: null }), { journal: async (r) => booked.push(r) });
    await assert.rejects(failed.execute(ctx, {}, params), /CONTENT_FILTERED/);
    assert.equal(booked.length, 0);
    const cancel = new AbortController();
    const canceled = mock({ actual: null, onCreate: () => cancel.abort() });
    await assert.rejects(definition(canceled).execute({ ...ctx, signal: cancel.signal }, {}, params), { name: 'AbortError' });
    assert.equal(canceled.calls.filter((c) => c.url.endsWith('/cancel')).length, 2, 'cancel every created job, including abort while POST is in flight');
    const abortPoll = new AbortController();
    const partial = mock({ terminal: 'processing', actual: null, onPoll: () => abortPoll.abort() });
    await assert.rejects(definition(partial).execute({ ...ctx, signal: abortPoll.signal }, {}, params), { name: 'AbortError' });
    assert.equal(partial.calls.filter((c) => c.url.endsWith('/cancel')).length, 2, 'abort during polling cancels the batch');

    // A paid completed variant remains journaled even when its sibling or a later download fails.
    booked = [];
    await assert.rejects(definition(mock({ failedSecond: true }), { journal: async (r) => booked.push(r) }).execute(ctx, {}, params), /CONTENT_FILTERED/);
    assert.equal(booked.length, 2);
    booked = [];
    const otherHost = mock({ host: 'https://unrelated.example/image.png' });
    await assert.rejects(definition(otherHost, { journal: async (r) => booked.push(r) }).execute(ctx, {}, params), /host is not allowed/);
    assert.ok(!otherHost.calls.some((c) => c.url.includes('unrelated.example')));
    assert.equal(booked.length, 2);
    for (const url of ['http://assets.tryjuice.ai/a', 'https://tryjuice.ai.evil.example/a', 'https://eviltryjuice.ai/a', 'https://user:password@api.tryjuice.ai/a', 'https://api.tryjuice.ai:444/a']) assert.throws(() => juice.allowedUrl(url));
    assert.equal(juice.allowedUrl(PHOTO), PHOTO);
    const tooBig = juice.createClient({ env, fetchImpl: async () => new Response('x', { headers: { 'Content-Type': 'image/png', 'Content-Length': String(juice.MAX_IMAGE_BYTES + 1) } }) });
    await assert.rejects(tooBig.image(PHOTO), /size limit/);
    const streamed = juice.createClient({ env, fetchImpl: async (_url, opts) => {
      assert.equal(opts.redirect, 'error');
      return new Response(new ReadableStream({ start(c) { c.enqueue(Buffer.alloc(juice.MAX_IMAGE_BYTES)); c.enqueue(Buffer.from('x')); c.close(); } }), { headers: { 'Content-Type': 'image/png' } });
    } });
    await assert.rejects(streamed.image(PHOTO), /size limit/);
    for (const estimated of [0.67, null]) {
      booked = [];
      const fallback = definition(mock({ actual: null, estimate: estimated, createCompleted: true, missingHtml: true }), { journal: async (r) => booked.push(r) });
      const out = await fallback.execute(ctx, {}, { ...params, count: 1 });
      assert.equal(out.cost.usd, estimated ?? 0.7);
      assert.equal(booked[0].billing, 'estimated');
      assert.match(await fs.readFile(assets.assetFilePath(out.variants[0].html), 'utf8'), /Fallback HTML/);
    }
    assert.throws(() => node.references('gen_invalid'), /reference_ids/);
    assert.throws(() => node.references(Array.from({ length: 6 }, (_, i) => `gen_${String(i).repeat(24)}`).join(' ')), /reference_ids/);
    await assert.rejects(def.execute(ctx, {}, { ...params, prompt: 'x'.repeat(32001) }), /32000/);
    await assert.rejects(node.inputImages(ctx, { type: 'list', items: Array(5).fill(image) }), /at most 4/);
    await assert.rejects(node.inputImages(ctx, { ...image, sessionId: 'other' }), /another workflow/);

    // Static Juice pages: only allowlisted Google CSS/font downloads, with bounded optional embedding.
    const fontCalls = [];
    const fetchFonts = async (url, options) => {
      fontCalls.push(url);
      assert.equal(options.redirect, 'error');
      assert.ok(options.signal);
      assert.equal(options.headers.Authorization, undefined);
      if ([FONT_CSS, IMPORT_CSS].includes(url)) return new Response(fontCss);
      assert.equal(url, FONT, 'only the latin subset is downloaded');
      return new Response(WOFF);
    };
    const photo = [{ url: PHOTO, buffer: PNG, mime: 'image/png' }];
    const fontLogs = [];
    const fontPage = await screenshots.buildComposition(FONT_PAGE, photo, 'mobile', { fetchImpl: fetchFonts, log: (text) => fontLogs.push(text) });
    assert.match(fontPage, new RegExp(`data:font/woff2;base64,${WOFF.toString('base64')}`));
    assert.match(fontPage, /data:image\/png;base64,/);
    assert.match(fontPage, /Static fallback/);
    assert.match(fontPage, /https:\/\/unrelated.example\/photo.png/, 'unknown images remain subject to the data-only CSP');
    assert.match(fontPage, /img-src data:;.*font-src data:/);
    for (const removed of ['juiceTicker', 'app.js', 'style.css', '<noscript', '&lt;noscript', '@import', 'fonts.googleapis.com', 'fonts.gstatic.com', PHOTO]) {
      assert.ok(!fontPage.includes(removed), `${removed} was removed or embedded`);
    }
    assert.deepEqual(fontCalls, [FONT_CSS, FONT, IMPORT_CSS], 'font bytes are reused across link and import');
    assert.equal(fontLogs.length, 1, 'foreign stylesheet is omitted with a log note');
    assert.ok(Buffer.byteLength(fontPage) < juice.MAX_HTML_BYTES);
    assert.doesNotThrow(() => screenshots.composition(FONT_PAGE, photo), 'the synchronous static path also accepts links and scripts');
    for (const imported of [`@import "${IMPORT_CSS}";`, `@import url(${IMPORT_CSS});`]) {
      assert.match(await screenshots.buildComposition(`<style>${imported}</style>`, [], 'desktop', { fetchImpl: fetchFonts }), /data:font\/woff2;base64,/);
    }
    for (const bad of ['http://fonts.gstatic.com/a', 'https://fonts.gstatic.com.evil.example/a', 'https://evil.example/a', 'https://user:pass@fonts.gstatic.com/a', 'https://fonts.gstatic.com:444/a']) {
      let fetched = 0;
      const out = await screenshots.buildComposition(`<link rel=stylesheet href="${FONT_CSS}">`, [], 'desktop', {
        fetchImpl: async (url) => { fetched++; assert.equal(url, FONT_CSS); return new Response(`@font-face {src:url(${bad});}`); }
      });
      assert.equal(fetched, 1, 'foreign font host rejected before fetch');
      assert.ok(!out.includes('data:font/'));
    }
    for (const bad of ['https://fonts.googleapis.com.evil.example/css', 'http://fonts.googleapis.com/css', 'https://user:pass@fonts.googleapis.com/css', 'https://fonts.googleapis.com:444/css']) {
      await screenshots.buildComposition(`<style>@import url("${bad}");</style>`, [], 'desktop', {
        fetchImpl: async () => { assert.fail('foreign CSS host must never be fetched'); }
      });
    }
    const fontFallback = async (fetchImpl, page = FONT_PAGE) => {
      const notes = [];
      const out = await screenshots.buildComposition(`${page}<img src="${PHOTO}">`, photo, 'desktop', { fetchImpl, log: (text) => notes.push(text) });
      assert.ok(!out.includes('data:font/'), 'optional font failure still produces a composition');
      assert.match(out, /data:image\/png;base64,/);
      assert.ok(notes.some((note) => /Webfonts ausgelassen/.test(note)));
      assert.ok(Buffer.byteLength(out) <= juice.MAX_HTML_BYTES);
      return notes;
    };
    await fontFallback(async () => { throw new Error('offline'); });
    await fontFallback(async () => new Response(null, { status: 302, headers: { location: 'https://evil.example/' } }));
    await fontFallback(async () => {
      const res = new Response(fontCss);
      Object.defineProperty(res, 'redirected', { value: true });
      return res;
    });
    await fontFallback(async () => new Response('x', { headers: { 'content-length': String(256 * 1024 + 1) } }));
    await fontFallback(async () => new Response('x'.repeat(256 * 1024 + 1)), `<style>@import url('${FONT_CSS}');</style>`);
    await fontFallback(async (url) => url === FONT ? new Response('x', { headers: { 'content-length': String(2 * 1024 * 1024 + 1) } }) : new Response(fontCss));
    await fontFallback(async (url) => url === FONT ? new Response(Buffer.alloc(2 * 1024 * 1024 + 1)) : new Response(fontCss));
    const sizeNotes = await fontFallback(async (url) => url === FONT ? new Response(Buffer.alloc(1600 * 1024)) : new Response(fontCss));
    assert.ok(sizeNotes.some((note) => /HTML-Limit/.test(note)), 'base64 expansion is included in the final HTML budget');
    let fontDownloads = 0;
    await fontFallback(async (url) => {
      if (url === FONT_CSS) return new Response(Array.from({ length: 5 }, (_, i) => `@font-face {src:url(https://fonts.gstatic.com/${i}.woff2);}`).join(''));
      fontDownloads++;
      return new Response(Buffer.alloc(2 * 1024 * 1024));
    }, `<link rel=stylesheet href="${FONT_CSS}">`);
    assert.equal(fontDownloads, 4, 'CSS and fonts share the 8 MiB total download budget');

    // The exact viewport, one-frame render, local photo embedding and PNG extraction without a real browser or render node.
    const scratch = await assets.createScratchDir(session.id);
    try {
      let submitted;
      let extracted = false;
      const render = { enabled: () => true, submit: async (...args) => { submitted = args; return { jobId: 'render1', nodeId: 'mock' }; },
        jobStatus: async () => ({ status: 'completed' }), download: async () => Buffer.from('mock MP4') };
      const media = { binaries: () => ({ ffmpeg: 'mock-ffmpeg' }), runProcess: async (cmd, args) => {
        assert.equal(cmd, 'mock-ffmpeg');
        assert.deepEqual(args.slice(args.indexOf('-frames:v'), args.indexOf('-frames:v') + 2), ['-frames:v', '1']);
        await fs.writeFile(args.at(-1), PNG); extracted = true;
      } };
      const preview = screenshots.createScreenshot({ render, media, fetchImpl: fetchFonts });
      const png = await preview(ctx, FONT_PAGE, photo, 'mobile', scratch);
      assert.deepEqual(await fs.readFile(png), PNG);
      assert.equal(extracted, true);
      assert.equal(submitted[3], undefined, 'no preset overrides the page viewport');
      assert.equal(submitted[4], 1, 'one second at 1 fps gives one frame');
      assert.match(submitted[0], /data-width="390" data-height="844"/);
      assert.match(submitted[0], /data:image\/png;base64,/);
      assert.match(submitted[0], /data:font\/woff2;base64,/);
      assert.match(submitted[0], /sandbox=""/);
      assert.ok(!submitted[0].includes(PHOTO));
      for (const [format, size] of Object.entries(screenshots.FORMATS)) {
        const composition = screenshots.composition('<html><body>Page</body></html>', [], format);
        assert.ok(composition.includes(`data-width="${size[0]}" data-height="${size[1]}"`));
      }
      assert.doesNotThrow(() => screenshots.composition('<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head><body>Page</body></html>', []));
      const withPreview = definition(mock({ createCompleted: true }), { screenshot: async () => png, journal: async () => {} });
      assert.equal((await withPreview.execute(ctx, {}, { ...params, count: 1 })).variants[0].screenshot.items.length, 1);
      // input images of the page (images.tryjuice.ai/assets/<gen>/in-N.jpg) are no artifacts: they are fetched and handed to the screenshot too
      assert.deepEqual(node.pageImages('<img src="https://images.tryjuice.ai/assets/gen_a/in-0.jpg"><i style="background:url(\'https://designs.tryjuice.ai/x/1.webp\')"></i><img src="https://example.org/x.jpg"><img src="https://images.tryjuice.ai/assets/gen_a/in-0.jpg">').map((item) => item.url),
        ['https://images.tryjuice.ai/assets/gen_a/in-0.jpg', 'https://designs.tryjuice.ai/x/1.webp']);
      const INPUT = 'https://images.tryjuice.ai/assets/gen_a/in-0.jpg';
      const inputMock = mock({ createCompleted: true });
      const baseFetch = inputMock.fetchImpl;
      inputMock.fetchImpl = async (url, options = {}) => {
        if (url === INPUT) return new Response(PNG, { headers: { 'Content-Type': 'image/png' } });
        const res = await baseFetch(url, options);
        if (!String(url).includes('?include=artifacts') && !String(url).endsWith('/generations')) return res;
        const body = await res.json();
        for (const item of body.data || [body]) if (item.artifacts?.html) item.artifacts.html = item.artifacts.html.replace('</body>', `<img src="${INPUT}" alt="Hero"></body>`);
        return json(body, res.status);
      };
      let shotPhotos = [];
      const withInput = definition(inputMock, { screenshot: async (_ctx, _html, photos) => { shotPhotos = photos; return png; }, journal: async () => {} });
      const inputResult = await withInput.execute(ctx, {}, { ...params, count: 1 });
      assert.ok(shotPhotos.some((photo) => photo.url === INPUT), 'the input image is embedded in the screenshot');
      assert.equal(inputResult.variants[0].images.items.length, 2, 'the list holds the photograph and the input image');
      assert.throws(() => screenshots.composition('<meta http-equiv="refresh" content="0;url=http://localhost">', []), /navigation/);
      assert.ok(!screenshots.composition('<script src="https://example.org/app.js"></script>', []).includes('example.org'));
      assert.throws(() => screenshots.composition('x'.repeat(juice.MAX_HTML_BYTES + 1), []), /limit/);
      await assert.rejects(screenshots.createScreenshot({ render: { enabled: () => false } })(ctx, '', [], 'desktop', scratch), /no render node/);
      let renderSignal;
      const pendingRender = { ...render, submit: async (...args) => { renderSignal = args[5].signal; return { jobId: 'pending', nodeId: 'mock' }; }, jobStatus: async () => ({ status: 'pending' }) };
      await assert.rejects(screenshots.createScreenshot({ render: pendingRender, media, timeoutMs: 5 })(ctx, '<html><body>Page</body></html>', [], 'desktop', scratch));
      assert.equal(renderSignal.aborted, true, 'optional preview timeout cancels its queued/rendering job');
    } finally { await assets.removeScratchDir(scratch); }
    const registry = iso.load('lib/nodes/registry');
    assert.ok(registry.get('design.juice'), 'shared registry exposes Juice to UI, assistant and MCP');
    // Real engine planning, output validation, run history and cache, with only the provider mocked.
    const runRegistry = registry.createRegistry();
    const runMock = mock();
    runRegistry.register(definition(runMock));
    const wfStore = iso.load('lib/nodes/workflows-store').createWorkflowsStore({ registry: runRegistry });
    const { workflow } = await wfStore.createWorkflow({ name: 'Juice workflow', graph: { nodes: [
      { id: 'juice', type: 'design.juice', typeVersion: 1, x: 0, y: 0, params }
    ], edges: [] } });
    const engine = iso.load('lib/nodes/engine').createEngine({ registry: runRegistry, store: wfStore, getConfig: () => ({}) });
    const plan = await engine.plan(workflow.id, {});
    assert.equal(plan.valid, true);
    assert.equal(plan.totals.usd, 1.34, 'cost dialog includes both variants at the account estimate');
    const runId = await engine.start(workflow.id, {});
    const record = await engine.whenFinished(workflow.id, runId);
    assert.equal(record.status, 'completed', JSON.stringify(record));
    assert.equal(record.cost.usd, 1.24, 'engine history receives the provider total');
    const cachedRun = await engine.start(workflow.id, {});
    assert.equal((await engine.whenFinished(workflow.id, cachedRun)).nodes.juice.status, 'cached');
    assert.equal(runMock.calls.filter((c) => c.url.endsWith('/generations')).length, 1, 'cache avoids another paid request');
  } finally { global.fetch = originalFetch; await iso.cleanup(); }
  console.log('test-nodes-juice.js: ok');
})().catch((err) => { console.error(err); process.exitCode = 1; });
