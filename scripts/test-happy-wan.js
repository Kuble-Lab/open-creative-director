'use strict';

// Real picker/tool/poller handlers with local assets and a fake fal queue; never opens a listener.
const assert = require('assert/strict');
const fs = require('fs/promises');
const path = require('path');
const { createIsolatedApp } = require('./support/isolated-app');
const spec = require('../lib/happy-wan');
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

async function main() {
  for (const [resolution, rate] of Object.entries(spec.RATES)) {
    for (const duration of [2, 5, 30, 45]) assert.equal(spec.price(resolution, duration, 3).maxTotal, Math.round(rate * (duration + 3) * 1e6) / 1e6);
  }
  assert.equal(spec.price('720p', 5).maxTotal, 0.5);
  assert.equal(spec.price('720p', 5, 3).maxTotal, 0.8);
  const plain = spec.plan({ prompt: ' Walk ' });
  assert.equal(plain.endpoint, `${spec.BASE}/text-to-video`);
  assert.deepEqual(plain.input, { prompt: 'Walk', duration: 5, resolution: '720p', aspect_ratio: 'adaptive', audio: true, enable_safety_checker: true });
  const image = spec.plan({ prompt: 'Walk', first: 'start', last: 'end' });
  assert.equal(image.endpoint, `${spec.BASE}/image-to-video`);
  assert.equal(image.input.start_image_url, 'start'); assert.equal(image.input.end_image_url, 'end');
  const reference = spec.plan({ prompt: 'Walk', images: ['i'], videos: ['v'], audios: ['a'], inputVideoSeconds: 3 });
  assert.equal(reference.endpoint, `${spec.BASE}/reference-to-video`);
  assert.equal(reference.estimateUsd, 0.8);
  assert.deepEqual(reference.input.reference_video_urls, ['v']);
  assert.equal(reference.pricing.durationField, null);
  for (const duration of [1, 46, 2.5, 'x']) assert.throws(() => spec.plan({ prompt: 'x', params: { duration } }), /duration/);
  for (const params of [{ resolution: '4k' }, { aspect_ratio: 'auto' }, { audio: 'yes' }, { safety: 'yes' }]) assert.throws(() => spec.plan({ prompt: 'x', params }));
  assert.throws(() => spec.plan({ prompt: 'x', first: 'x', images: ['x'] }), /combine/);
  assert.throws(() => spec.plan({ prompt: 'x', images: Array(51).fill('x') }), /50/);
  assert.ok(spec.contentRefusal(new Error('fal content_checker refused')));

  const iso = await createIsolatedApp({ loadServer: false, env: { FAL_KEY: '', ADMIN_EMAILS: 'admin@example.com', AUTH_WHOAMI_URL: 'http://unused.invalid', PUBLIC_BASE_URL: '' } });
  const fetch = global.fetch;
  global.fetch = async () => { throw new Error('Network forbidden in HappyWan tests'); };
  try {
    const load = (name) => iso.load(`lib/${name}`);
    const store = load('store'); store.ensureDirs();
    const fal = load('fal');
    const tools = load('tools');
    const video = load('video-models');
    const poller = load('poller');
    load('ffmpeg').binaries = () => ({ available: false });
    const submissions = [];
    let refusal = false;
    fal.uploadFile = async (file) => ({ url: `https://fal.media/${path.basename(file)}` });
    fal.submit = async (endpoint, input) => {
      if (refusal) throw new fal.FalError('fal 422 content checker', 422);
      submissions.push({ endpoint, input });
      return { requestId: `happy-${submissions.length}`, statusUrl: 'https://queue.fal.run/status', responseUrl: 'https://queue.fal.run/result' };
    };
    load('openrouter').createVideo = async () => { throw new Error('HappyWan must not reach OpenRouter'); };
    load('discovery').listVideoModels = async () => ({ data: video.CURATED_MODEL_IDS.map((id) => ({ id,
      supported_resolutions: ['720p'], supported_aspect_ratios: ['16:9'], supported_durations: [5],
      supported_frame_images: ['first_frame'], pricing_skus: { duration_seconds: 0.1 } })) });
    const session = await store.createSession();
    const args = { prompt: 'Walk', mode: 'text_to_video', duration_seconds: 5, resolution: '720p', aspect_ratio: '16:9' };
    const ctx = { sessionId: session.id, user: 'admin@example.com', viewer: { email: 'admin@example.com', admin: true, active: true, kind: 'internal' }, emit() {}, config: { videoModel: spec.MODEL } };
    assert.equal((await video.listOptions(args, spec.MODEL)).options.some((o) => o.id === spec.MODEL), false);
    await assert.rejects(tools.executeTool(ctx, 'generate_video', args), /FAL_KEY/);
    process.env.FAL_KEY = 'fake-key';
    const listed = await video.listOptions(args, video.CURATED_MODEL_IDS[0]);
    assert.equal(listed.options.length, 9, 'seven catalogue models plus FLUX Max and HappyWan');
    const option = listed.options.find((o) => o.id === spec.MODEL);
    assert.match(option.name, /Black Falcon/);
    const cardEvents = [];
    const opened = await tools.executeTool({ ...ctx, pickVideoModel: true, emit: (event) => cardEvents.push(event) }, 'generate_video', args);
    assert.equal(opened.halt, true);
    assert.ok(cardEvents.find((event) => event.type === 'video_model_choice').choice.options.some((entry) => entry.id === spec.MODEL));
    assert.equal(option.profileKey, 'happyWan'); assert.equal(option.estimateUsd, 0.5);
    assert.deepEqual(video.referenceLimits(spec.MODEL), { images: 50, videos: 10, audios: 10 });
    const request = await video.createRequest({ sessionId: session.id, args, plan: listed, user: ctx.user });
    process.env.FAL_KEY = '';
    await assert.rejects(video.beginRequest({ sessionId: session.id, requestId: request.id, selectedModel: spec.MODEL }), /FAL_KEY/);
    process.env.FAL_KEY = 'fake-key';
    const selected = await video.beginRequest({ sessionId: session.id, requestId: request.id, selectedModel: spec.MODEL });
    const started = await tools.executeTool({ ...ctx, selectedVideoModel: true, videoOption: selected.option, videoModelRequestId: request.id }, 'generate_video', selected.args);
    await video.finishRequest({ sessionId: session.id, requestId: request.id, outcome: started, remember: true, viewer: ctx.viewer });
    assert.deepEqual(submissions[0], { endpoint: plain.endpoint, input: { ...plain.input, aspect_ratio: '16:9' } });
    assert.equal(started.job.modelName, spec.NAME); assert.equal(started.job.costEstimateUsd, 0.5);
    assert.equal(poller.falJobCost(started.job, { duration: 9, video: { duration: 9 } }), 0.5);
    const first = await store.saveAsset(session.id, { kind: 'image', buffer: PNG, ext: '.png' });
    const clip = await store.saveAsset(session.id, { kind: 'video', buffer: Buffer.from('mock'), ext: '.mp4', duration: 3 });
    const audio = await store.saveAsset(session.id, { kind: 'audio', buffer: Buffer.from('mock'), ext: '.wav', duration: 3 });
    const imageJob = await tools.executeTool(ctx, 'generate_video', { ...args, first_frame_asset_id: first.id });
    assert.equal(imageJob.job.endpoint, `${spec.BASE}/image-to-video`);
    assert.equal(submissions.at(-1).input.aspect_ratio, 'adaptive');
    assert.equal(submissions.at(-1).input.start_image_url, `https://fal.media/${first.file}`);
    const metadata = await store.readLedger(session.id);
    for (const id of [clip.id, audio.id]) metadata.find((row) => row.id === id).duration = 3;
    await store.writeLedger(session.id, metadata);
    const refs = { ...args, reference_asset_ids: Array(50).fill(first.id), reference_video_asset_ids: [clip.id], reference_audio_asset_ids: [audio.id] };
    const refsListed = await video.listOptions(refs, spec.MODEL, { sessionId: session.id });
    assert.equal(refsListed.options.find((o) => o.id === spec.MODEL).estimateUsd, 0.8);
    const pricedRequest = await video.createRequest({ sessionId: session.id, args: refs, plan: refsListed, user: ctx.user });
    await assert.rejects(video.beginRequest({ sessionId: session.id, requestId: pricedRequest.id, selectedModel: spec.MODEL, budgetStatus: { remainingUsd: 0.6 } }), { code: 'BUDGET_INSUFFICIENT' });
    assert.ok(!(await video.listOptions({ ...refs, first_frame_asset_id: first.id }, spec.MODEL, { sessionId: session.id })).options.some((o) => o.id === spec.MODEL));
    const refsJob = await tools.executeTool(ctx, 'generate_video', refs);
    assert.equal(refsJob.job.endpoint, `${spec.BASE}/reference-to-video`);
    assert.equal(refsJob.job.costEstimateUsd, 0.8);
    assert.equal(submissions.at(-1).input.reference_image_urls.length, 50);
    assert.equal(poller.falJobCost(refsJob.job, { duration: 5 }), 0.8, 'keep billed input seconds');
    await assert.rejects(tools.executeTool(ctx, 'generate_video', { ...args, duration_seconds: 31 }), /30/);
    await assert.rejects(tools.executeTool(ctx, 'generate_video', { ...args, first_frame_asset_id: first.id, reference_asset_ids: [first.id] }), /cannot be combined/);
    const unknown = await store.saveAsset(session.id, { kind: 'video', buffer: Buffer.from('mock'), ext: '.mp4' });
    await assert.rejects(tools.executeTool(ctx, 'generate_video', { ...args, reference_video_asset_ids: [unknown.id] }), /duration could not be read/);
    refusal = true;
    await assert.rejects(tools.executeTool(ctx, 'generate_video', args), { code: 'FAL_CONTENT_CHECKER' });
    const directEvents = [];
    const refused = await tools.executeTool({ ...ctx, pickVideoModel: true, emit: (event) => directEvents.push(event) }, 'generate_video', args);
    assert.equal(refused.halt, true);
    assert.equal(directEvents.find((event) => event.type === 'video_model_choice').choice.lastErrorCode, 'FAL_CONTENT_CHECKER');
    refusal = false;
    const remembered = await tools.executeTool({ ...ctx, pickVideoModel: true }, 'generate_video', args);
    assert.ok(remembered.job.videoModelArgs);
    await poller.handleFailed(session.id, remembered.job, { error: 'fal content checker' });
    assert.ok((await store.readSession(session.id)).messages.some((message) => message.videoModelChoiceId));
    await poller.handleFailed(session.id, started.job, { error: 'fal content checker' });
    assert.equal((await store.readSession(session.id)).videoModelRequests.find((row) => row.id === request.id).lastErrorCode, 'FAL_CONTENT_CHECKER');
    // Poller completion persists provider duration, readable model and the full start-price estimate.
    fal.downloadToFile = async (_url, file) => { await fs.writeFile(file, 'fake MP4'); return { contentType: 'video/mp4' }; };
    const result = { video: { url: 'https://fal.media/result.mp4', duration: 5 } };
    await poller.handleFalCompleted(session.id, refsJob.job, result, fal.extractMedia(result, 'video'));
    const saved = (await store.readLedger(session.id)).find((a) => a.id === refsJob.job.assetId);
    assert.equal(saved.duration, 5); assert.equal(saved.cost, 0.8);
    const journal = await load('costs').readCosts();
    assert.ok(journal.some((row) => row.model === spec.NAME && row.cost === 0.8 && row.billing === 'Schaetzung (Startpreis)'));
    const vm = require('vm');
    const window = { document: { documentElement: {}, querySelectorAll() { return []; } }, navigator: { language: 'de' }, localStorage: { getItem() { return null; }, setItem() {} } };
    vm.runInNewContext(await fs.readFile(path.join(__dirname, '../public/i18n.js'), 'utf8'), { window });
    for (const lang of ['de', 'en', 'es']) for (const field of ['summary', 'pro', 'con']) assert.ok(window.I18N[lang][`videoModel.profile.happyWan.${field}`]);
  } finally { global.fetch = fetch; await iso.cleanup(); }
  console.log('test-happy-wan.js: ok');
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
