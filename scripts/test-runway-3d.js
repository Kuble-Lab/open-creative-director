'use strict';

// Full template through the real registry, workflow engine, session poller, renderer,
// job ledger and budget estimates. HTTP is synthetic, including the signed storage hop.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { createIsolatedApp } = require('./support/isolated-app');
const { cubeGlb } = require('./support/glb');

async function test(iso) {
  const store = iso.load('lib/store');
  const { registry } = iso.load('lib/nodes/registry');
  const { defaultStore: workflows } = iso.load('lib/nodes/workflows-store');
  const { createEngine } = iso.load('lib/nodes/engine');
  const templates = iso.load('lib/nodes/templates');
  const provider = iso.load('lib/runway');
  const nodes = iso.load('lib/nodes/nodes-runway');
  const poller = iso.load('lib/poller');
  const jobs = iso.load('lib/nodes/jobs');
  const money = iso.load('lib/costs');
  const assets = iso.load('lib/nodes/assets');
  const glb = iso.load('lib/glb-preview');
  const camera = iso.load('lib/glb-camera');
  const media = iso.load('lib/ffmpeg');
  const key = 'local-runway-test-secret';
  store.ensureDirs();
  const mesh = registry.get('runway.mesh');
  const params = (type, args) => registry.normalizeParams(registry.get(type), args);
  const meshParams = args => params(mesh.type, args);
  const lookup = () => templates.listTemplates({ lang: 'de' }).find(t => t.id === 'runway-3d-studio');
  assert.equal(provider.hasKey(), false);
  assert.equal(lookup().available, false);
  assert.equal(lookup().missing.some(item => item.key === 'runway'), true);
  iso.setEnv(provider.KEY, key);
  assert.equal(registry.availability(mesh), true);
  assert.equal(lookup().cost.usd, 0.30);
  assert.equal(registry.portsFor(mesh, meshParams({})).inputs.length, 1);
  assert.equal(registry.portsFor(mesh, meshParams({ source: 'text' })).inputs[0].id, 'prompt');
  assert.equal(registry.portsFor(mesh, meshParams({ source: 'multi' })).inputs.length, 8);
  assert.equal(nodes.meshPrice(meshParams({ source: 'text' })), 0.20);
  assert.equal(nodes.meshPrice(meshParams({ detail: 'detailed' })), 0.60);
  assert.equal(nodes.meshPrice(meshParams({ model: 'trellis_2', resolution: '1536' })), 0.35);
  assert.equal(nodes.meshPrice(meshParams({ model: 'hunyuan_3d_3_1_pro', pbr: true }), { connected: new Set(['image', 'back']) }), 0.68);

  const document = templates.resolveTemplate('runway-3d-studio', { lang: 'de' });
  const { workflow: wf } = await workflows.createWorkflow({ document });
  const { sessionId } = wf;
  const signal = new AbortController().signal;
  const ctx = { sessionId, signal, user: 'lokal', toolCtx: { sessionId, user: 'lokal' } };
  const sample = cubeGlb({ edit(json) { json.nodes[0].scale = [1, 1.4, 0.5]; } });
  const photo = glb.renderGlbBuffer(sample, { size: 160 });
  const stored = await store.saveAsset(sessionId, { kind: 'upload', buffer: photo, ext: '.png' });
  const image = await assets.valueFromAsset(sessionId, stored.id);
  const calls = [];
  const origin = 'https://api.dev.runwayml.com/v1/';
  const url = 'https://mock.cloudfront.net/output?sig=temporary-test-signature';
  const uploads = 'https://uploads.s3.amazonaws.com/';
  let result = sample;
  let n = 0;
  let status = 'SUCCEEDED';
  let taskError = false;
  const client = provider.createClient({ getKey: () => key, fetchImpl: async (target, options) => {
    assert.equal(options.redirect, 'error');
    if (target === uploads || target === url) {
      assert.equal(options.headers?.Authorization, undefined);
      if (target === uploads) {
        assert.equal(options.body.get('policy'), 'temporary');
        assert.equal(options.body.get('file').type, 'image/png');
        return new Response(null, { status: 204 });
      }
      return new Response(result);
    }
    assert.ok(target.startsWith(origin));
    assert.equal(options.headers.Authorization, 'Bearer ' + key);
    assert.equal(options.headers['X-Runway-Version'], '2024-11-06');
    const route = target.slice(origin.length);
    if (route === 'uploads') return Response.json({ uploadUrl: uploads, fields: { policy: 'temporary' }, runwayUri: 'runway://test' });
    if (route.startsWith('tasks/')) {
      if (taskError) return new Response('private diagnostic', { status: 503 });
      return Response.json({ status, output: [url] });
    }
    calls.push({ route, body: JSON.parse(options.body) });
    return Response.json({ id: 'task-' + (++n) });
  } });
  Object.assign(provider, client);
  assert.equal(await client.imageUri(photo, 'png', signal, true), 'runway://test');
  for (const bad of ['http://mock.cloudfront.net/a', 'https://mock.runwayml.com.example.org/', 'https://127.0.0.1/', 'https://user@cdn.runwayml.com/']) {
    await assert.rejects(client.downloadToFile(bad, path.join(iso.root, 'no-output')), { code: 'RUNWAY_STORAGE' });
  }
  const failure = provider.createClient({ getKey: () => key, fetchImpl: async () => new Response(key, { status: 401 }) });
  await assert.rejects(failure.submit('text_to_mesh', {}), err => err.code === 'RUNWAY_KEY' && !err.message.includes(key));
  await assert.rejects(client.submit('../tasks', {}), { code: 'RUNWAY_INPUT' });
  const prepare = (inputs, args) => nodes.prepare(ctx, 'model3d', inputs, meshParams(args), client);
  await assert.rejects(prepare({ image, back: image }, { source: 'multi' }), { code: 'RUNWAY_ORDER' });
  await assert.rejects(prepare({ image: { ...image, sessionId: 'foreign' } }, {}), /workflow image/);
  await assert.rejects(prepare({}, { source: 'text', prompt: 'product', model: 'trellis_2' }), { code: 'RUNWAY_TRELLIS' });
  await assert.rejects(prepare({}, { source: 'text', prompt: 'x'.repeat(1025) }), { code: 'RUNWAY_PROMPT' });
  const text = await prepare({}, { source: 'text', prompt: 'Yellow camera' });
  assert.equal(text.endpoint, 'text_to_mesh');
  assert.equal(text.body.promptText, 'Yellow camera');
  assert.ok(!('referenceImages' in text.body));
  const t = await prepare({ image }, { model: 'trellis_2' });
  await t.attachImages();
  assert.equal(t.body.resolution, 1024);
  assert.match(t.body.imageUri, /^data:image\/png;base64,/);
  assert.equal(t.body.referenceImages, undefined);
  const h = await prepare({ image, back: image, top: image }, { model: 'hunyuan_3d_3_1_pro', source: 'multi' });
  await h.attachImages();
  assert.deepEqual(h.body.referenceImages.map(r => r.type), ['front', 'back', 'top']);
  assert.equal(h.usd, 0.53);
  const frame = { first_frame: image };
  await assert.rejects(nodes.prepare(ctx, 'video', frame, params('video.runway', { prompt: 'Pan', aspect_ratio: '9:16' }), client), { code: 'RUNWAY_RATIO' });
  const video = await nodes.prepare(ctx, 'video', frame, params('video.runway', { prompt: 'Pan' }), client);
  await video.attachImages();
  assert.match(video.body.promptImage, /^data:image\/png;base64,/);
  assert.equal(video.body.ratio, '960:960');
  assert.equal(video.usd, 0.6);
  const still = await nodes.prepare(ctx, 'image', { images: image }, params('image.runway', { prompt: 'Studio' }), client);
  await still.attachImages();
  assert.equal(still.body.referenceImages.length, 1);
  assert.equal(still.usd, 0.02);
  assert.equal(calls.length, 0, 'preflight never submits');

  const scene = glb.buildScene(glb.parseGlb(sample));
  const bounds = glb.orbitBounds(scene, 10);
  for (let angle = 0; angle < 360; angle += 15) {
    const { data } = glb.renderToRgba(scene, { width: 160, height: 90, azimuthDeg: angle, elevationDeg: 10, bounds });
    assert.ok(data.some((v, i) => i % 4 === 3 && v === 255));
    for (let y = 0; y < 90; y++) for (const x of [0, 159]) assert.equal(data[(y * 160 + x) * 4 + 3], 0);
  }
  const orbit = camera.shot(params('video.orbit_3d', { duration: 2, reverse: true }), true);
  assert.equal(orbit.angles.length, 48);
  assert.equal(orbit.angles.at(-1)[0], -352.5, 'no duplicated last frame');
  await assert.rejects(camera.render('', '', orbit, AbortSignal.abort()), { name: 'AbortError' });
  const engine = createEngine({ store: workflows, registry, getConfig: () => ({}), limits: { jobPollMs: 30 } });
  const request = { mode: 'all', overrides: { n1: { asset: { sessionId, assetId: image.assetId } }, n4: { duration: 2 } } };
  const ff = media.binaries();
  if (!ff.available || !media.hasEncoder('libx264')) {
    request.mode = 'selection';
    request.nodeIds = ['n5', 'n7'];
  }
  const plan = await engine.plan(wf.id, request);
  assert.equal(plan.totals.usd, 0.3);
  const wait = jobs.waitForSessionJob;
  // The production poller is normally started by server.js. Drive one round per
  // provider transition rather than running a timer while testing the real engine.
  jobs.waitForSessionJob = async (...args) => {
    taskError = true;
    await poller.pollOnce();
    taskError = false;
    status = 'RUNNING';
    await poller.pollOnce();
    assert.equal((await store.readSession(sessionId)).jobs.at(-1).status, 'running');
    status = 'SUCCEEDED';
    await poller.pollOnce();
    return wait(...args.slice(0, 2), { ...args[2], timeoutMs: 3000 });
  };
  const run = async req => {
    const id = await engine.start(wf.id, req);
    const record = await engine.whenFinished(wf.id, id);
    assert.equal(record.status, 'completed', JSON.stringify(record.nodes));
  };
  await run(request);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].route, 'image_to_mesh');
  assert.equal(calls[0].body.referenceImages[0].type, 'front');
  assert.ok(!calls[0].body.promptText);
  const session = await store.readSession(sessionId);
  assert.ok(!JSON.stringify(session).includes('data:image/'));
  assert.ok(!JSON.stringify(session).includes('temporary-test-signature'));
  assert.ok(!JSON.stringify(session).includes(key));
  assert.equal(session.jobs[0].accountingStatus, 'booked');
  const get = async (node, port) => {
    const entry = (await workflows.readResults(wf.id)).nodes[node];
    return entry.history.find(item => item.id === entry.selected.entry).variants[entry.selected.variant][port];
  };
  const views = await get('n3', 'views');
  assert.equal(views.items.length, 6);
  assert.equal((await get('n3', 'image')).assetId, views.items[0].assetId);
  assert.equal((await get('n5', 'result')).items.length, 6);
  assert.equal((await get('n7', 'result')).items[0].type, 'model3d');
  assert.equal((await get('n2', 'preview')).type, 'image');
  const read = value => fs.readFile(assets.assetFilePath(value));
  assert.notDeepEqual(await read(views.items[0]), await read(views.items[1]));
  if (request.mode === 'all') {
    const spin = (await get('n6', 'result')).items[0];
    const probe = await media.probeVideo(assets.assetFilePath(spin));
    assert.equal(probe.video.width, 960);
    assert.equal(probe.video.height, 960);
    assert.equal(probe.video.fps, 24);
    assert.equal(probe.duration, 2);
  }
  const changed = { ...request, overrides: { ...request.overrides, n3: { backdrop: 'transparent' } } };
  const reuse = await engine.plan(wf.id, changed);
  assert.equal(reuse.nodes.n2.status, 'cached');
  assert.equal(reuse.totals.usd, 0);
  await run(changed);
  const png = glb.decodePng(await read(await get('n3', 'image')));
  assert.equal(png.data[3], 0);
  assert.equal(calls.length, 1, 'changing camera settings never re-submits the model');
  assert.deepEqual((await money.readCosts()).map(row => [row.type, row.cost]), [['runway', 0.3]]);

  // Invalid GLBs cannot reach the viewer. A billed but unusable job is kept off the user budget.
  result = cubeGlb({ edit(json) { json.images = [{ uri: 'https://example.org/external.png' }]; } });
  ctx.waitForJob = async job => {
    await poller.pollOnce();
    return wait(sessionId, job.jobId, { assetId: job.assetId, timeoutMs: 2000, intervalMs: 25 });
  };
  await assert.rejects(mesh.execute(ctx, { image }, meshParams({})), { code: 'MESH_FILE_EXTERNAL' });
  assert.equal((await money.readCosts()).at(-1).user, 'betreiber');
  status = 'FAILED';
  await assert.rejects(mesh.execute(ctx, { image }, meshParams({})), { code: 'RUNWAY_FAILED' });
  assert.equal((await money.readCosts()).length, 2);
  status = 'SUCCEEDED';
  result = photo;
  const output = await registry.get('image.runway').execute(ctx, { images: image }, params('image.runway', { prompt: 'Studio' }));
  assert.equal(output.variants[0].image.type, 'image');
  assert.equal((await money.readCosts()).at(-1).cost, 0.02);
}

async function main() {
  const iso = await createIsolatedApp({ loadServer: false, env: { RUNWAYML_API_SECRET: undefined, OPENROUTER_API_KEY: undefined } });
  const fetch = global.fetch;
  global.fetch = async () => { throw new Error('Unexpected network request'); };
  try { await test(iso); }
  finally { global.fetch = fetch; await iso.cleanup(); }
}
main().then(() => console.log('test-runway-3d.js: ok')).catch(err => { console.error(err); process.exitCode = 1; });
