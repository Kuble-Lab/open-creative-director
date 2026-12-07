'use strict';

// All API, media probe, remux and download calls are mocked. Never use a real provider key.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { createIsolatedApp } = require('./support/isolated-app');
const CDN = 'https://static.vivi-x.ai';
const env = { VIVIX_API_KEY: 'vivix_mock_only' };
const params = { prompt: 'A traveler walks across a salt flat.', model: 'vivix-w1.2', duration: 5, aspect_ratio: '16:9', resolution: '720p', pe_mode: 'enhanced', seed: 0 };
const list = (...items) => ({ type: 'list', of: items[0]?.type, items });
const json = (data, code = 0, status = 200) => new Response(JSON.stringify({ code, message: code ? 'mock provider error' : 'success', data }), { status });
function mock({ avatar = false, terminal = 'succeeded', host = `${CDN}/output.mp4`, errorCode = 0, businessError = 0, legacy = false, downloadFail = false } = {}) {
  const calls = [];
  let polls = 0;
  let uploads = 0;
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url, ...options });
    if (url.startsWith('https://api.vivix.ai/')) {
      assert.equal(options.headers.Authorization, `Bearer ${env.VIVIX_API_KEY}`);
      assert.equal(options.redirect, 'error');
      if (errorCode) return json(null, errorCode);
      if (url.includes('/files/')) {
        assert.ok(options.body instanceof FormData);
        assert.equal(options.body.has('file'), true);
        assert.equal(options.headers['Content-Type'], undefined, 'fetch sets the multipart boundary');
        return json({ url: `${CDN}/upload-${uploads++}` });
      }
      if (options.method === 'POST') return avatar ? json({ video_id: 'vid_mock', error_code: businessError, status: 'queued' })
        : json({ [legacy ? 'jobs' : 'results']: [{ job_id: 'job_mock', status: 'queued' }] });
      polls++;
      if (avatar && polls === 1) return json({ items: [] });
      const status = polls < 3 ? (polls === 1 ? 'queued' : 'processing') : terminal;
      const job = { [avatar ? 'video_id' : 'job_id']: avatar ? 'vid_mock' : 'job_mock', status,
        ...(status === 'failed' ? { error: { code: 'generation_failed' }, watch_error: 'mock reason' } : {}),
        ...(status === 'succeeded' ? avatar ? { playback_url: `${CDN}/master.m3u8` } : { video_url: host } : {}) };
      return json(avatar ? { items: [job] } : job);
    }
    assert.equal(options.headers, undefined, 'CDN never receives an API key');
    assert.equal(options.redirect, 'error');
    if (downloadFail) return new Response('failed', { status: 500 });
    if (url === `${CDN}/master.m3u8`) return new Response('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000\nvideo.m3u8\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio",URI="audio.m3u8"\n');
    if (url === `${CDN}/video.m3u8`) return new Response('#EXTM3U\n#EXT-X-TARGETDURATION:5\n#EXT-X-KEY:METHOD=AES-128,URI="key.bin"\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:5,\nsegment.ts\n#EXT-X-ENDLIST\n');
    if (url === `${CDN}/audio.m3u8`) return new Response('#EXTM3U\n#EXT-X-TARGETDURATION:5\n#EXTINF:5,\nsound.aac\n#EXT-X-ENDLIST\n');
    return new Response('mock media bytes');
  };
  return { calls, fetchImpl };
}
(async () => {
  const iso = await createIsolatedApp({ loadServer: false });
  const originalFetch = global.fetch;
  global.fetch = async () => { throw new Error('Unexpected network call'); };
  try {
    const store = iso.load('lib/store');
    await store.ensureDirs();
    const assets = iso.load('lib/nodes/assets');
    const vivix = iso.load('lib/vivix');
    const nodes = iso.load('lib/nodes/nodes-vivix');
    const costs = iso.load('lib/costs');
    const registry = iso.load('lib/nodes/registry');
    const engine = iso.load('lib/nodes/engine');
    const session = await store.createSession({ title: 'Mock Vivix' });
    const logs = [];
    const ctx = { sessionId: session.id, nodeId: 'vivix', runId: 'test-run', user: 'lokal', uiLang: 'de', log: (line) => logs.push(line) };
    const mediaCalls = [];
    const runProcess = async (command, args, options) => {
      mediaCalls.push({ command, args, options });
      if (command === 'mock-probe' && args.at(-1).endsWith('.m3u8')) {
        const playlist = await fs.readFile(args.at(-1), 'utf8');
        assert.doesNotMatch(playlist, /https?:|\.\.\//);
        assert.match(playlist, /hls-\d+\.m3u8/);
        for (const file of await fs.readdir(path.dirname(args.at(-1)))) if (file.endsWith('.m3u8')) {
          const content = await fs.readFile(path.join(path.dirname(args.at(-1)), file), 'utf8');
          assert.doesNotMatch(content, /https?:|hls-\d+\.bin/, 'all HLS references stay local and keep supported segment extensions');
        }
      }
      if (command === 'mock-probe') return { stdout: JSON.stringify({ format: { duration: '6' }, streams: [{ codec_type: 'audio', codec_name: 'aac' }] }) };
      assert.equal(command, 'mock-ffmpeg');
      assert.equal(args[args.indexOf('-c') + 1], 'copy');
      assert.equal(args[args.indexOf('-bsf:a') + 1], 'aac_adtstoasc');
      assert.equal(args[args.indexOf('-protocol_whitelist') + 1], 'file,crypto');
      const playlist = args[args.indexOf('-i') + 1];
      assert.ok(playlist.endsWith('.m3u8'));
      assert.doesNotMatch(await fs.readFile(playlist, 'utf8'), /https?:|\.\./, 'ffmpeg receives rewritten local HLS only');
      await fs.writeFile(args.at(-1), 'mock remux MP4');
      return { stdout: '' };
    };
    const binaries = () => ({ ffmpeg: 'mock-ffmpeg', ffprobe: 'mock-probe', available: true });
    const definition = (m = mock(), extra = {}) => nodes.createDefinition({ ...m, env, sleep: async () => {}, runProcess, binaries, ...extra });
    async function asset(kind, ext) {
      const file = path.join(store.sessionAssetDir(session.id), `source-${kind}${ext}`);
      await fs.writeFile(file, 'mock source');
      return assets.saveOutputFile(session.id, { kind, ext, sourceFile: file });
    }
    const image = await asset('image', '.png');
    const audio = await asset('audio', '.mp3');
    const video = await asset('video', '.mp4');
    const inputs = { images: list(image), audio: list(audio), videos: list(video) };
    for (const [lang, expected] of [['de', /Der Vivix-API-Schlüssel fehlt.*Einstellungen → Dienste/], ['en', /Vivix API key is missing.*Settings → Services/], ['es', /Falta la clave.*Ajustes → Servicios/]]) {
      const def = definition(undefined, { env: {} });
      assert.equal(def.available(), 'VIVIX_API_KEY is not set');
      await assert.rejects(def.execute({ ...ctx, uiLang: lang }, {}, params), (err) => err.code === 'VIVIX_KEY_MISSING' && expected.test(err.message));
    }
    // Multipart MIME for every supported extension; the upload URL is data.url.
    {
      const m = mock();
      const client = vivix.createClient({ env, fetchImpl: m.fetchImpl });
      for (const [kind, types] of Object.entries(vivix.MIME)) for (const [ext, mime] of Object.entries(types)) {
        const source = path.join(iso.root, `mime-${kind}${ext}`);
        await fs.writeFile(source, 'bytes');
        assert.match(await client.upload(kind, source), /\/upload-\d+$/);
        assert.equal(m.calls.at(-1).body.get('file').type, mime);
        assert.equal(m.calls.at(-1).body.get('file').name, path.basename(source));
      }
    }
    const m = mock();
    const def = definition(m);
    assert.equal(def.available(), true);
    const settlements = [];
    const budget = iso.load('lib/budget');
    const settle = budget.settle;
    budget.settle = (key, usd) => settlements.push({ key, usd });
    const result = await def.execute({ ...ctx, toolCtx: { budgetKey: 'mock-reservation' } }, inputs, params);
    budget.settle = settle;
    assert.deepEqual(settlements, [{ key: 'mock-reservation', usd: 0.406 }]);
    assert.equal(result.variants[0].video.type, 'video');
    assert.match(await fs.readFile(assets.assetFilePath(result.variants[0].video), 'utf8'), /mock media/);
    const body = JSON.parse(m.calls.find((call) => call.url.endsWith('/jobs') && call.method === 'POST').body);
    assert.deepEqual(body, { model: params.model, pe_mode: 'enhanced', seed: 0, jobs: [{ prompt: params.prompt, duration: 5, aspect_ratio: '16:9', resolution: '720p', ref_images: [{ url: `${CDN}/upload-0` }], ref_audios: [{ url: `${CDN}/upload-1` }], ref_videos: [{ url: `${CDN}/upload-2` }] }] });
    assert.equal(m.calls.filter((call) => call.url.endsWith('/jobs/job_mock')).length, 3);
    assert.equal(result.cost.usd, 0.406);
    let rows = await costs.readCosts();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].type, 'vivix');
    assert.equal(rows[0].bookingId, 'vivix:job_mock');
    assert.equal(rows[0].cost, result.cost.usd);
    await def.execute(ctx, inputs, params);
    assert.equal((await costs.readCosts()).length, 1, 'replayed booking deduplicates');
    for (const references of [{ images: list(image) }, { audio: list(audio) }, { videos: list(video) }]) {
      const mixed = { ...references, first_frame: image };
      const ports = Object.fromEntries(Object.keys(mixed).map((port) => [port, { connected: true, count: 1 }]));
      assert.equal(def.validate(params, ports).some((error) => error.code === 'vivix_combination'), true);
      await assert.rejects(def.execute(ctx, mixed, params), /Start-\/Endbild/);
    }
    await assert.rejects(def.execute(ctx, { images: { ...image, sessionId: 'another-workflow' } }, params), /anderen Workflow/);
    for (const duration of [0, NaN, 15.1]) await assert.rejects(definition(mock(), { probe: async () => ({ duration }) }).execute(ctx, { audio }, params), /messbare Dauer/);
    await assert.rejects(definition(mock(), { probe: async () => ({ duration: 11 }) }).execute(ctx, { videos: list(video, video) }, params), /20 s/);
    assert.equal(def.validate(params, { images: { connected: true, count: 9 } }).some((err) => err.code === 'vivix_limits'), true);
    {
      const first = mock({ legacy: true });
      await definition(first).execute(ctx, { first_frame: image, last_frame: image }, { ...params, seed: null });
      const payload = JSON.parse(first.calls.find((call) => call.method === 'POST' && call.url.endsWith('/jobs')).body);
      assert.equal(payload.seed, undefined);
      assert.equal(payload.jobs[0].first_frame_image, `${CDN}/upload-0`);
      assert.equal(payload.jobs[0].last_frame_image, `${CDN}/upload-1`);
    }
    for (const [code, pattern] of [[10003, /Ungültiger API-Schlüssel/], [10004, /Guthaben/], [10005, /Kontingent/], [30001, /Moderation/], [30009, /Moderation/], [30006, /später erneut/], [30008, /später erneut/], [10008, /später erneut/], [20008, /Dateityp/], [99999, /Vivix: 99999 mock provider error/]]) {
      for (const lang of ['de', 'en', 'es']) {
        await assert.rejects(definition(mock({ errorCode: code })).execute({ ...ctx, uiLang: lang }, {}, params), (err) => err.code === code && (lang !== 'de' || pattern.test(err.message)));
      }
    }
    const journal = [];
    await assert.rejects(definition(mock({ terminal: 'failed' }), { journal: async (row) => journal.push(row) }).execute(ctx, {}, params), /generation_failed/);
    assert.equal(journal.length, 0, 'failed accepted jobs are not booked');
    await assert.rejects(definition(mock({ downloadFail: true }), { journal: async (row) => journal.push(row) }).execute(ctx, {}, params), (err) => err.usd === 0.025);
    assert.equal(journal.length, 1, 'a successful job is booked even if its download fails');
    const audioOnly = await definition(mock(), { journal: async () => {} }).execute(ctx, { audio: list(audio, audio) }, params);
    assert.equal(audioOnly.cost.usd, 0.034, 'combined audio is rounded once, not per reference file');
    const avatarParams = { ...params, model: 'vivix-a1' };
    const a = mock({ avatar: true });
    const a1 = definition(a);
    const avatar = await a1.execute(ctx, { images: list(image), audio: list(audio) }, avatarParams);
    const aBody = JSON.parse(a.calls.find((call) => call.method === 'POST' && call.url.endsWith('/generations')).body);
    assert.deepEqual(aBody, { model: 'vivix-a1', prompt: params.prompt, first_frame_image: `${CDN}/upload-1`, audio: `${CDN}/upload-0`, resolution: '720p', video_ratio: '16:9' });
    assert.equal(avatar.cost.usd, null);
    assert.equal(a1.cost.estimate(avatarParams), null);
    assert.match(await fs.readFile(assets.assetFilePath(avatar.variants[0].video), 'utf8'), /remux MP4/);
    assert.ok(mediaCalls.some((call) => call.command === 'mock-ffmpeg'));
    rows = await costs.readCosts();
    assert.equal(rows.some((row) => row.model === 'vivix-a1'), false, 'A1 has no price and is not journalled');
    assert.ok(logs.some((line) => /1280×672/.test(line)));
    for (const [missing, supplied, pattern] of [['image', { audio }, /braucht ein Bild/], ['audio', { first_frame: image }, /braucht Ton/]]) {
      assert.ok(a1.validate(avatarParams, Object.fromEntries(Object.keys(supplied).map((port) => [port, { connected: true }]))).some((error) => error.code === `vivix_${missing}`));
      await assert.rejects(a1.execute(ctx, supplied, avatarParams), pattern);
      for (const lang of ['en', 'es']) await assert.rejects(a1.execute({ ...ctx, uiLang: lang }, supplied, avatarParams), (err) => err.code === 'VIVIX_INVALID_INPUT' && err.message === vivix.message(missing, lang));
    }
    const portrait = mock({ avatar: true });
    await definition(portrait, { journal: async () => {} }).execute(ctx, { first_frame: image, audio }, { ...avatarParams, resolution: '480p', aspect_ratio: '9:16' });
    const portraitBody = JSON.parse(portrait.calls.find((call) => call.method === 'POST' && call.url.endsWith('/generations')).body);
    assert.equal(portraitBody.video_ratio, '9:16');
    assert.equal(portraitBody.resolution, '480p');
    for (const resolution of ['1080p', '1440p']) await assert.rejects(a1.execute(ctx, { first_frame: image, audio }, { ...avatarParams, resolution }), /nur 720p oder 480p/);
    await assert.rejects(a1.execute(ctx, { first_frame: image, audio }, { ...avatarParams, aspect_ratio: '1:1' }), /nur 16:9 oder 9:16/);
    await assert.rejects(definition(mock({ avatar: true, businessError: 30004 })).execute(ctx, { first_frame: image, audio }, avatarParams), /Ungültige Parameter/);
    for (const url of ['http://static.vivi-x.ai/a', 'https://vivix.ai.evil.test/a', 'https://evilvivix.ai/a', 'https://user:pass@vivix.ai/a', 'https://vivix.ai:444/a', 'file:///tmp/a']) assert.throws(() => vivix.allowedUrl(url));
    for (const url of ['https://vivix.ai/a', 'https://cdn.vivix.ai/a', `${CDN}/a`, 'https://vivi-x.ai/a']) assert.equal(vivix.allowedUrl(url), url);
    await assert.rejects(definition(mock({ host: 'https://evil.test/a.mp4' })).execute(ctx, {}, params), /host is not allowed/);
    const scratch = await assets.createScratchDir(ctx.sessionId);
    try {
      const file = path.join(scratch, 'output.mp4');
      const oversized = path.join(scratch, 'oversized.png');
      const handle = await fs.open(oversized, 'w');
      await handle.truncate(vivix.LIMITS.image + 1);
      await handle.close();
      await assert.rejects(vivix.createClient({ env }).upload('image', oversized), /too large/);
      const tooBig = vivix.createClient({ env, fetchImpl: async () => new Response('x', { headers: { 'Content-Length': String(vivix.MAX_DOWNLOAD_BYTES + 1) } }) });
      await assert.rejects(tooBig.download(`${CDN}/a`, file), /size limit/);
      const streamed = vivix.createClient({ env, fetchImpl: async () => new Response(new ReadableStream({ start(c) { c.enqueue(Buffer.from('1234')); c.enqueue(Buffer.from('5678')); c.close(); } })) });
      await assert.rejects(streamed.download(`${CDN}/a`, file, { max: 7 }), /size limit/);
      await assert.rejects(fs.stat(file), { code: 'ENOENT' });
      const redirect = vivix.createClient({ env, fetchImpl: async () => ({ ok: true, status: 200, redirected: true }) });
      await assert.rejects(redirect.download(`${CDN}/a`, file), /redirected/);
      for (const content of ['#EXTM3U\nhttps://evil.test/segment.ts', '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="https://evil.test/key"', '#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI=file:///tmp/key']) {
        const unsafe = vivix.createClient({ env, binaries, runProcess: async () => { throw new Error('ffmpeg must not start'); }, fetchImpl: async () => new Response(content) });
        await assert.rejects(unsafe.remux(`${CDN}/unsafe.m3u8`, file), /not allowed|unsupported HLS/);
      }
    } finally { await assets.removeScratchDir(scratch); }
    for (const [model, rates] of Object.entries(nodes.RATES)) for (const [tier, resolution] of ['720p', '1080p', '1440p'].entries()) for (const duration of [5, 9, 15]) {
      const input = { ...params, model, resolution, duration };
      assert.deepEqual(def.cost.estimate(input), { usd: Math.round(rates[tier] * duration * 1e8) / 1e8 });
      assert.equal(nodes.price(input, { images: 8, audioSeconds: 6, videoSeconds: 7 }), Math.round((rates[tier] * duration + 0.06 + 0.006 + 7 * [0.06, 0.09, 0.12][tier]) * 1e8) / 1e8);
    }
    assert.deepEqual(def.cost.estimate(params, { inputs }), { usd: 0.949 });
    const singleImages = { nodes: [{ id: 'source', type: 'input.image' }], edges: [{ from: { node: 'source', port: 'image' }, to: { node: 'v', port: 'images' } }] };
    assert.deepEqual(def.cost.estimate(params, { workflow: { graph: singleImages }, nodeId: 'v', connected: new Set(['images']) }), { usd: 0.04 });
    assert.deepEqual(def.cost.estimate(params, { connected: new Set(['images', 'audio', 'videos']) }), { usd: 1.297 });
    assert.equal(nodes.price(params, { images: 1, audioSeconds: 5.01 }), 0.046);
    assert.equal(nodes.price(params, { images: 5 }), 0.04);
    assert.equal(nodes.price(params, { images: 6 }), 0.055);
    assert.equal(nodes.price({ ...params, model: 'vivix-w1.2-auto' }), 0.045);
    const timeout = vivix.createClient({ env, fetchImpl: mock({ terminal: 'processing' }).fetchImpl, timeoutMs: 5, sleep: async (_ms, signal) => new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })) });
    // Keep Node alive while AbortSignal.timeout fires (its timer is unref'ed).
    const keepAlive = setTimeout(() => {}, 1000);
    try { await assert.rejects(timeout.generate({ model: params.model, jobs: [{}] }), { code: 'VIVIX_TIMEOUT' }); } finally { clearTimeout(keepAlive); }
    const controller = new AbortController(); controller.abort();
    await assert.rejects(def.execute({ ...ctx, signal: controller.signal }, {}, params), { name: 'AbortError' });
    assert.ok(registry.get('video.vivix'));
    assert.ok(registry.publicRegistry().nodeTypes.some((type) => type.type === 'video.vivix'), 'MCP list_node_types uses this registry');
    assert.equal(registry.normalizeParams(registry.get('video.vivix'), { seed: '' }).seed, null);
    const runRegistry = registry.createRegistry();
    runRegistry.register(definition(mock()));
    for (const kind of ['image', 'audio']) runRegistry.register({ type: `test.${kind}`, category: 'input', inputs: [], outputs: [{ id: kind, type: kind }], params: [], execute: async () => ({ variants: [] }) });
    const wfStore = iso.load('lib/nodes/workflows-store').createWorkflowsStore({ registry: runRegistry });
    const w = await wfStore.createWorkflow({ name: 'Vivix W1.2', graph: { nodes: [{ id: 'vivix', type: 'video.vivix', typeVersion: 1, x: 0, y: 0, params }], edges: [] } });
    const runEngine = engine.createEngine({ registry: runRegistry, store: wfStore, getConfig: () => ({}) });
    const plan = await runEngine.plan(w.workflow.id);
    assert.equal(plan.valid, true);
    assert.equal(plan.totals.usd, 0.025);
    const runId = await runEngine.start(w.workflow.id);
    assert.equal((await runEngine.whenFinished(w.workflow.id, runId)).status, 'completed');
    const cached = await runEngine.start(w.workflow.id);
    assert.equal((await runEngine.whenFinished(w.workflow.id, cached)).nodes.vivix.status, 'cached');
    const aWorkflow = await wfStore.createWorkflow({ name: 'Vivix A1', graph: { nodes: [
      { id: 'a1', type: 'video.vivix', typeVersion: 1, x: 100, y: 0, params: avatarParams },
      ...['image', 'audio'].map((kind) => ({ id: kind, type: `test.${kind}`, typeVersion: 1, x: 0, y: 0, params: {} }))
    ], edges: ['image', 'audio'].map((kind) => ({ id: kind, from: { node: kind, port: kind }, to: { node: 'a1', port: kind === 'image' ? 'first_frame' : kind } })) } });
    const aPlan = await runEngine.plan(aWorkflow.workflow.id);
    assert.equal(aPlan.valid, true, JSON.stringify(aPlan.issues));
    assert.equal(aPlan.totals.unknownNodes, 1);
    assert.equal(aPlan.nodes.a1.estimate, null, 'A1 stays unknown in the actual planner');
    const svc = iso.load('lib/nodes/run-service').createRunService({ registry: runRegistry, engine: runEngine, store: wfStore });
    const tools = iso.load('lib/mcp/workflow-tools').createWorkflowTools({ service: svc });
    const viewer = iso.load('lib/access').viewerOf({});
    const catalog = await tools.find((tool) => tool.name === 'list_node_types').handler({ types: ['video.vivix'] }, { viewer });
    assert.equal(catalog.node_types[0].type, 'video.vivix');
    const mcpPlan = await tools.find((tool) => tool.name === 'estimate_run').handler({ workflow_id: aWorkflow.workflow.id }, { viewer, app: true });
    assert.deepEqual(mcpPlan.unknown_price_steps.map((step) => step.node_id), ['a1']);
    assert.equal(mcpPlan.paid_steps.find((step) => step.node_id === 'a1').estimate_usd, null);
  } finally {
    global.fetch = originalFetch;
    await iso.cleanup();
  }
  console.log('test-nodes-vivix.js: ok');
})().catch((err) => { console.error(err); process.exitCode = 1; });
