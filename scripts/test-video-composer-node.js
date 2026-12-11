'use strict';

// Tests for the Video Composer node (video.composer): the chunk plan (lib/video-composer/chunks.js), the param kind
// `video_composition` in the registry, the edit service and the assistant (lib/nodes/compositions.js), the own files of any media
// type (assets.acceptsType 'media'), and a whole run of the node with the render node replaced: ffmpeg draws each chunk as a plain
// film of the right length, the node joins them, mixes the sound and checks the film. No network, nothing paid. The run is skipped
// when ffmpeg is missing.

const assert = require('assert/strict');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');

const model = require('../public/nodes/video-composer-model');
const chunksLib = require('../lib/video-composer/chunks');
const { audioMixArgs } = require('../lib/video-composer/audio');
const ffmpeg = require('../lib/ffmpeg');
const store = require('../lib/store');
const tools = require('../lib/tools');
const assets = require('../lib/nodes/assets');
const compositions = require('../lib/nodes/compositions');
const node = require('../lib/nodes/nodes-video-composer');
const { registry, PARAM_KINDS, createRegistry } = require('../lib/nodes/registry');
const { createEditService } = require('../lib/nodes/edit-service');
const archive = require('../lib/nodes/workflow-archive');

/* ---------- the chunk plan ---------- */

function testChunks() {
  // a film of 50 s without media: chunks of 24 s, whole frames, no gaps
  const plain = chunksLib.planChunks({ layers: [{ type: 'text', start: 0, duration: 50 }] }, 50);
  assert.deepEqual(plain.map((chunk) => [chunk.t0, chunk.length, chunk.frames]), [[0, 24, 720], [24, 24, 720], [48, 2, 60]]);
  assert.throws(() => chunksLib.planChunks({ layers: [] }, 0), RangeError);

  // twelve images one after the other, 2 s each: at most 10 files a chunk, the chunk ends on a layer boundary
  const images = Array.from({ length: 12 }, (_, index) => ({ type: 'image', input: index, start: index * 2, duration: 2 }));
  const split = chunksLib.planChunks({ layers: images }, 24);
  assert.deepEqual(split.map((chunk) => [chunk.t0, chunk.length]), [[0, 20], [20, 4]]);
  assert.deepEqual(chunksLib.chunkSources({ layers: images }, split[1]).sort(), ['input:images:10', 'input:images:11']);
  // the same image twice is one file
  const twice = chunksLib.planChunks({ layers: images.map((layer) => ({ ...layer, input: layer.input % 2 })) }, 24);
  assert.equal(twice.length, 1);
  // hidden layers do not count
  assert.equal(chunksLib.planChunks({ layers: images.map((layer, index) => ({ ...layer, hidden: index > 9 })) }, 24).length, 1);
  // eleven at the same time cannot be drawn
  const crowd = Array.from({ length: 11 }, (_, index) => ({ type: 'image', input: index, start: 0, duration: 3 }));
  assert.throws(() => chunksLib.planChunks({ layers: crowd }, 3), (err) => err.code === 'VIDEO_COMPOSER_TOO_MANY_MEDIA' && err.data.count === 11 && err.data.at === 0);
  assert.deepEqual(chunksLib.chunkSources({ layers: [{ type: 'subtitles', duration: 3 }] }, { t0: 0, frames: 90 }), []);
  console.log('ok testChunks');
}

/* ---------- the param kind, the node definition ---------- */

function testKind() {
  assert.ok(PARAM_KINDS.includes('video_composition'));
  assert.equal(compositions.modelOf('video_composition'), model);
  assert.equal(compositions.modelOf('composition'), require('../public/nodes/composer-model'));
  assert.equal(compositions.modelOf('text'), null);

  const def = registry.get('video.composer');
  assert.ok(def, 'registered');
  assert.equal(def.category, 'video');
  assert.deepEqual(def.inputs.map((port) => [port.id, port.type, port.max ?? null]), [['videos', 'video', 16], ['images', 'image', 16], ['audios', 'audio', 8], ['texts', 'text', 8], ['brand', 'text', null]]);
  assert.deepEqual(def.outputs, [{ id: 'video', type: 'video' }]);
  assert.deepEqual(registry.paramDefaults(def), { layers: { layers: [] }, assets: [], format: '16:9', duration: 'auto', background: '#000000', quality: 'standard' });
  // the registry cleans the layers with the video model: a video layer stays a video layer, its times are frames
  const params = registry.normalizeParams(def, { layers: { layers: [{ type: 'video', start: 1.01, duration: 2, trim_in: 0.5 }, { type: 'nope' }] } });
  assert.equal(params.layers.layers.length, 1);
  assert.equal(params.layers.layers[0].type, 'video');
  assert.equal(params.layers.layers[0].start, 1);
  // validate: an empty stage, a bad duration, a bad colour
  const codes = (issues) => issues.map((issue) => issue.code || issue);
  assert.deepEqual(codes(def.validate(registry.normalizeParams(def, {}))), ['video_composer_empty']);
  const one = { layers: { layers: [{ type: 'text', text: 'Hi' }] } };
  assert.deepEqual(def.validate(registry.normalizeParams(def, { ...one, duration: '200' })).map((issue) => issue.code), ['invalid_param']);
  assert.deepEqual(def.validate(registry.normalizeParams(def, { ...one, duration: ' 12 ' })), []);
  assert.equal(def.validate(registry.normalizeParams(def, { ...one, background: 'red' })).length, 1);
  assert.equal(node.movieDuration({ duration: 'auto' }, { layers: [{ type: 'text', start: 2, duration: 3 }] }), 5);
  assert.equal(node.movieDuration({ duration: '7.5' }, { layers: [] }), 7.5);

  // the own files of the node take any media; other params keep their one kind
  assert.ok(['image', 'video', 'audio'].every((type) => assets.acceptsType('media', type)));
  assert.equal(assets.acceptsType('media', 'document'), false);
  assert.equal(assets.acceptsType('image', 'video'), false);
  assert.equal(archive.acceptedKind({ type: 'video.composer', params: {} }, 'assets', registry), 'media');
  console.log('ok testKind');
}

async function testAgentEdit() {
  // add_node through the edit service (as the MCP tool does): the video model cleans the value, a layer that cannot be one is
  // refused with the format, and the layers cannot become an input of the workflow
  const saved = [];
  // the node as if a render node were configured
  const local = createRegistry();
  local.register({ ...registry.get('video.composer'), available: () => true });
  const service = createEditService({ store: { saveGraph: async (_id, { graph }) => { saved.push(graph); return { rev: 2 }; } }, registry: local });
  const workflow = { id: 'wf', rev: 1, graph: { nodes: [], edges: [] } };
  const viewer = { role: 'admin', user: 'tester' };
  const result = await service.edit(viewer, workflow, {
    operations: [{ op: 'add_node', type: 'video.composer', ref: 'v', params: { layers: { layers: [{ type: 'audio', start: 0, duration: 4, fade_out: 1 }] } } }],
    agent: true
  });
  assert.equal(result.changed, true);
  const added = saved[0].nodes[0];
  assert.equal(added.params.layers.layers[0].type, 'audio');
  assert.equal(added.params.layers.layers[0].fade_out, 1);
  await assert.rejects(
    service.edit(viewer, workflow, { operations: [{ op: 'add_node', type: 'video.composer', params: { layers: { layers: [{ type: 'hologram' }] } } }], agent: true }),
    (err) => /unknown type/.test(err.message) && /30 fps/.test(err.message)
  );
  await assert.rejects(service.edit(viewer, { ...workflow, graph: saved[0] }, {
    operations: [{ op: 'expose_input', node: added.id, param: 'layers' }], agent: true
  }), /cannot be an input of the workflow/);
  console.log('ok testAgentEdit');
}

/* ---------- a whole run ---------- */

async function run(args, timeoutMs = 120000) {
  return ffmpeg.runProcess(ffmpeg.binaries().ffmpeg, ['-nostdin', '-v', 'error', '-y', ...args], { timeoutMs });
}

async function testMixWithoutTimestamps(clipFile, songFile, scratch) {
  const outFile = path.join(scratch, 'mix.mp4');
  const args = audioMixArgs({
    videoFile: clipFile, outFile, duration: 3,
    tracks: [{ file: clipFile, duration: 2 }, { file: songFile, duration: 2.5 }]
  });
  // Reproduce amix losing timestamps when its first input ends, independently of decoder scheduling.
  // With unbounded padding, -xerror stops the broken mux at the first backwards timestamp.
  const graph = args.indexOf('-filter_complex') + 1;
  assert.match(args[graph], /amix=/);
  args[graph] = args[graph].replace(/amix=[^,;]+/, "$&,asetpts='if(gte(T,2),NAN,PTS)'");
  await run(['-xerror', ...args], 10000);
  const { stdout } = await ffmpeg.runProcess(ffmpeg.binaries().ffprobe, [
    '-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=duration', '-of', 'csv=p=0', outFile
  ]);
  assert.ok(Math.abs(Number(stdout) - 3) < 0.05, `mixed audio including padding should last 3 s, got ${stdout}`);
}

async function testExecute() {
  if (!ffmpeg.binaries().available) {
    console.log('skip testExecute (ffmpeg missing)');
    return;
  }
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'ocd-video-composer-'));
  const { PATHS } = require('../lib/config');
  const previous = { assetsDir: PATHS.assetsDir, projectsDir: PATHS.projectsDir };
  PATHS.assetsDir = path.join(tmp, 'assets');
  PATHS.projectsDir = path.join(tmp, 'projects');
  const originalExecute = tools.executeTool;
  try {
    await fsp.mkdir(PATHS.projectsDir, { recursive: true });
    const sessionId = (await store.createSession({ title: 'video composer test' })).id;
    const scratch = await assets.createScratchDir(sessionId);
    // the sources: a clip of 2 s with a tone, a song of 3 s, a small image
    console.log('testExecute: building local fixtures');
    const clipFile = path.join(scratch, 'clip.mp4');
    await run(['-f', 'lavfi', '-i', 'testsrc=size=320x180:rate=30:duration=2', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', '-c:v', 'libx264', '-preset', 'ultrafast', '-threads', '2', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', clipFile]);
    const songFile = path.join(scratch, 'song.m4a');
    await run(['-f', 'lavfi', '-i', 'sine=frequency=220:duration=3', '-c:a', 'aac', songFile]);
    await testMixWithoutTimestamps(clipFile, songFile, scratch);
    const imageFile = path.join(scratch, 'image.png');
    await run(['-f', 'lavfi', '-i', 'color=c=red:size=64x64', '-frames:v', '1', imageFile]);
    const clip = await assets.saveOutputFile(sessionId, { kind: 'video', ext: '.mp4', sourceFile: clipFile, prompt: 'clip', cost: 0, duration: 2 });
    const song = await assets.saveOutputFile(sessionId, { kind: 'audio', ext: '.m4a', sourceFile: songFile, prompt: 'song', cost: 0, duration: 3 });
    const picture = await assets.saveOutputFile(sessionId, { kind: 'image', ext: '.png', sourceFile: imageFile, prompt: 'image', cost: 0 });

    console.log('testExecute: local fixtures ready');
    // the render node: every chunk becomes a plain film of its frames at the size of its format
    const sizes = { landscape: '1920x1080', portrait: '1080x1920', square: '1080x1080' };
    const jobs = [];
    tools.executeTool = async (_ctx, name, args) => {
      assert.equal(name, 'render_motion_graphics');
      const duration = Number(/data-duration="([0-9.]+)"/.exec(args.html)[1]);
      const out = path.join(scratch, `chunk-${jobs.length}.mp4`);
      await run(['-f', 'lavfi', '-i', `color=c=blue:size=${sizes[args.format]}:rate=${args.fps}`, '-frames:v', String(Math.round(duration * args.fps)), '-c:v', 'libx264', '-preset', 'ultrafast', '-threads', '2', '-pix_fmt', 'yuv420p', out]);
      const saved = await assets.saveOutputFile(sessionId, { kind: 'video', ext: '.mp4', sourceFile: out, prompt: 'chunk', cost: 0, duration });
      jobs.push({ args, assetId: saved.assetId });
      return { job: { jobId: `job-${jobs.length}`, assetId: saved.assetId } };
    };

    const def = registry.get('video.composer');
    const logs = [];
    const ctx = {
      sessionId,
      user: 'tester',
      toolCtx: {},
      signal: new AbortController().signal,
      log: (line) => logs.push(line),
      saveOutputFile: (options) => assets.saveOutputFile(sessionId, options),
      withLocalSlot: (fn) => fn(),
      waitForJob: async (job) => [job.assetId]
    };
    const params = registry.normalizeParams(def, {
      format: '9:16',
      assets: [{ sessionId, assetId: picture.assetId }],
      layers: { layers: [
        { id: 'bg', type: 'shape', fill: '#112233', start: 0, duration: 3 },
        { id: 'v', type: 'video', input: 0, start: 0, duration: 2, loop: true, enter: { type: 'wipe-left', duration: 0.5 }, keys: [{ at: 0, x: 5, w: 50, ease: 'linear' }, { at: 2, x: 25, w: 70 }] },
        { id: 'logo', type: 'image', asset: 0, start: 1, duration: 2 },
        { id: 't', type: 'text', text: 'Hallo', font: 'Montserrat', start: 0.5, duration: 2 },
        { id: 's', type: 'subtitles', start: 0, duration: 3, text_input: 0 },
        { id: 'a', type: 'audio', input: 0, start: 0, duration: 3, fade_out: 1, volume: 0.8 },
        { id: 'gone', type: 'video', input: 3, start: 0, duration: 1 }
      ] }
    });
    const inputs = { videos: { type: 'list', items: [clip] }, audios: song, texts: { type: 'text', value: '1\n00:00:00,000 --> 00:00:02,000\n<i>Safe</i> & welcome' } };
    console.log('testExecute: rendering short film with fake render node');
    const result = await def.execute(ctx, inputs, params);
    const film = result.variants[0].video;
    const probe = await ops().probeMedia(assets.assetFilePath(film), { ffprobePath: ffmpeg.binaries().ffprobe });
    assert.equal(probe.video.width, 1080);
    assert.equal(probe.video.height, 1920);
    assert.ok(probe.audio, 'the film has sound');
    assert.ok(Math.abs(probe.duration - 3) < 0.1, `3 s long (${probe.duration})`);
    // one chunk, the page of the portrait format, the clip and the image beside it, the font embedded
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].args.format, 'portrait');
    assert.equal(jobs[0].args.fps, 30);
    assert.deepEqual(jobs[0].args.asset_ids.sort(), [clip.assetId, picture.assetId].sort());
    assert.ok(jobs[0].args.html.includes(`src="${clip.assetId}.mp4"`));
    assert.match(jobs[0].args.html, /font-family:"Montserrat";font-weight:100 900;src:url\("data:font\/ttf;base64,/);
    assert.ok(jobs[0].args.html.includes('Safe &amp; welcome'));
    assert.ok(!jobs[0].args.html.includes('<i>Safe</i>'));
    assert.ok(jobs[0].args.html.includes('clip-path:inset(0 100% 0 0)'));
    assert.ok(jobs[0].args.html.includes('left:54px;top:192px;width:540px;'));
    assert.ok(jobs[0].args.html.includes('inset(0 '));
    const pageDoc = JSON.parse(/window\.__VIDEO_COMPOSER_DATA=([^\n]+);<\/script>/.exec(jobs[0].args.html)[1]).doc;
    const effective = model.frameState(pageDoc, 1).find(state => state.id === 'v');
    assert.equal(effective.x, 15); assert.equal(effective.w, 60);
    assert.equal(model.frameState(pageDoc, 1).find(state => state.id === 's').text, 'Safe & welcome');
    assert.ok(logs.some((line) => /The layer .* is left out: videos 4 is not connected/.test(line)), logs.join('\n'));
    // the drawn chunks are removed at the end
    const ledger = await store.readLedger(sessionId);
    assert.ok(!ledger.some((entry) => entry.id === jobs[0].assetId), 'the chunk is removed');

    // a film longer than one chunk: two chunks joined
    console.log('testExecute: short film checked; rendering two chunks');
    jobs.length = 0;
    const long = await def.execute(ctx, {}, registry.normalizeParams(def, { duration: '30', layers: { layers: [{ type: 'text', text: 'x', start: 0, duration: 5 }] } }));
    assert.equal(jobs.length, 2);
    const longProbe = await ops().probeMedia(assets.assetFilePath(long.variants[0].video), { ffprobePath: ffmpeg.binaries().ffprobe });
    assert.ok(Math.abs(longProbe.duration - 30) < 0.1, `30 s long (${longProbe.duration})`);
    assert.equal(longProbe.video.width, 1920);
    assert.ok(longProbe.audio, 'a film without sound layers has a silent track');
    console.log('ok testExecute');
  } finally {
    tools.executeTool = originalExecute;
    PATHS.assetsDir = previous.assetsDir;
    PATHS.projectsDir = previous.projectsDir;
    await fsp.rm(tmp, { recursive: true, force: true });
  }
}

const ops = () => require('../lib/nodes/ffmpeg-ops');

(async () => {
  testChunks();
  testKind();
  await testAgentEdit();
  await testExecute();
  console.log('test-video-composer-node.js: ok');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
