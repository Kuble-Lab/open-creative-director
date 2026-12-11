'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const api = require('../lib/openai-video');
const { createDefinition, estimate, precheck } = require('../lib/nodes/nodes-video-review');
const media = require('../lib/ffmpeg');
const costs = require('../lib/costs');
const registry = require('../lib/nodes/registry');
const { createSettingsStore } = require('../lib/settings');
const { listValue } = require('../lib/nodes/types');

const usage = { input_tokens: 1000, input_tokens_details: { cached_tokens: 200 }, output_tokens: 100 };
const finding = { start: 0, end: 1, category: 'text', severity: 'error', who: null, message: 'Typo', suggested_feedback: 'Correct title' };
const final = { type: 'message', content: [{ type: 'output_text', text: JSON.stringify({ summary: 'Review', findings: [finding] }) }] };
const video = { width: 320, height: 180, fps: 25 };
const ctx = { sessionId: 'session', uiLang: 'de' };
const value = { type: 'video', sessionId: 'session', file: 'film.mp4', assetId: 'a', duration: 10 };
const env = {};
const requests = [], stored = new Map();
const read = { type: 'video_read_call', call_id: 'read', video_id: 'film', start_seconds: 1, end_seconds: 3,
  modalities: ['frames', 'audio'], frames: { fps: 2, size: { width: 320, height: 180 } }, compression: 0.05 };
const outputs = [
  [{ type: 'video_metadata_call', video_id: 'film', call_id: 'meta' }],
  [read, { ...read, call_id: 'bad', start_seconds: -2 }, { ...read, call_id: 'short', start_seconds: 2.999, modalities: ['audio'] }],
  [final]
];
async function fetch(url, options) {
  assert.equal(url, 'https://api.openai.com/v1/responses');
  assert.equal(options.headers.Authorization, 'Bearer fake_test_key_1234');
  const body = JSON.parse(options.body);
  requests.push(body);
  if (body.previous_response_id) {
    const prior = stored.get(body.previous_response_id);
    assert.deepEqual(body.input.map(i => i.call_id), prior.map(i => i.call_id));
    if (prior[0].type === 'video_read_call') assert.equal(prior[0].compression, 0.05);
  }
  const id = 'r' + requests.length, output = outputs.shift() || [final];
  if (body.store) stored.set(id, output);
  return Response.json({ id, usage, output });
}

async function main(dir) {
  const settings = createSettingsStore({ file: path.join(dir, 'settings.json'), env });
  settings.loadSettings();
  const client = api.createClient({ env, fetch, decode: async (_, args) => {
    assert.equal(args.audio, false);
    return { frames: Array(args.count).fill(Buffer.from('jpeg')) };
  } });
  const journal = path.join(dir, 'costs.jsonl');
  const def = createDefinition({ api: client, probe: async () => ({ duration: 241, video }), precheck: async () => [],
    journal: entry => costs.recordCost(entry, journal) });
  assert.ok(registry.publicRegistry().nodeTypes.some(n => n.type === 'video.review'));
  for (const [uiLang, pattern] of [['de', /Dienste/], ['en', /Services/], ['es', /Servicios/]]) {
    await assert.rejects(def.execute({ ...ctx, uiLang }, {}, {}), pattern);
  }
  settings.setSetting('OPENAI_API_KEY', 'fake_test_key_1234');
  assert.equal(def.available(), true);
  assert.equal(settings.listSettingsStatus().find(s => s.name === 'OPENAI_API_KEY').masked, 'fake…1234');
  assert.equal(estimate({}, { inputs: { video: value } }).usd, (4240 * 8 + 3000 * 40) / 1e6);
  const inputs = { video: listValue('video', [value, value]) };
  assert.equal(estimate({ mode: 'clips' }, { inputs }).usd, 2 * (16360 * 8 + 3000 * 40) / 1e6);
  const result = await def.execute(ctx, { video: value }, { mode: 'film' });
  const report = JSON.parse(result.variants[0].report.value);
  assert.deepEqual(report.findings.map(f => f.start), [0, 240]);
  assert.equal(report.passed, false);
  assert.deepEqual(report.tokens, { input: 4000, cached: 800, output: 400 });
  assert.equal(report.usd, 0.04192);
  const rows = await costs.readCosts(journal);
  assert.equal(rows.length, 4);
  assert.ok(rows.every(row => row.type === 'openai' && row.cost === 0.01048 && row.usage.input_tokens_details.cached_tokens === 200));
  const [first, metadata, mediaRequest, second] = requests;
  assert.deepEqual(first.tools, [{ type: 'video_read', execution: 'client' }]);
  assert.equal(first.model, 'gpt-6.3-astra');
  assert.equal(first.store, true);
  assert.equal(first.text.format.strict, true);
  assert.equal(first.reasoning.effort, 'low');
  assert.deepEqual(first.input[0].content[0], { type: 'input_video_reference', execution: 'client', video_id: 'film' });
  assert.equal(metadata.previous_response_id, 'r1');
  assert.deepEqual(metadata.input, [{ type: 'video_metadata_call_output', call_id: 'meta', execution: 'client',
    output: { duration_seconds: 240, width: 320, height: 180, source_fps: 25, has_audio: false } }]);
  assert.equal(mediaRequest.previous_response_id, 'r2');
  assert.equal(stored.get(mediaRequest.previous_response_id)[0].compression, 0.05);
  assert.ok(!('compression' in mediaRequest.input[0]));
  const [item, ...bad] = mediaRequest.input;
  assert.equal(item.type, 'video_read_call_output');
  assert.equal(item.call_id, 'read');
  assert.equal(item.output.audio, undefined);
  assert.deepEqual(item.output.frames.map(f => f.timestamp_seconds), [1, 1.5, 2, 2.5]);
  assert.ok(item.output.frames.every(f => f.image_url.startsWith('data:image/jpeg;base64,')));
  assert.deepEqual(bad.map(b => b.call_id), ['bad', 'short']);
  assert.ok(bad.every(b => typeof b.output === 'string' && b.status === 'completed' && !b.output.includes('/')));
  assert.equal(second.previous_response_id, undefined);
  const clips = await def.execute(ctx, inputs, { mode: 'clips' });
  assert.deepEqual(JSON.parse(clips.variants[0].failed_items.value), [0, 1]);
  settings.setSetting('OPENAI_API_KEY', '');
  assert.equal(client.hasKey(), false);

  let rounds = 0;
  const looping = api.createClient({ env: { OPENAI_API_KEY: 'fake' }, fetch: async () => {
    rounds++;
    return Response.json({ id: 'loop' + rounds, usage, output: [{ type: 'video_metadata_call', call_id: 'loop', video_id: 'film' }] });
  } });
  const sources = { film: { video, duration: 3, hasAudio: false } };
  await assert.rejects(looping.review({ sources, text: 'x'.repeat(272000) }), /input limit/);
  assert.equal(rounds, 0);
  await assert.rejects(looping.review({ sources, text: 'Test' }), /round or token limit/);
  assert.equal(rounds, 12);
  assert.notDeepEqual(def.cacheStamp({}, ctx), def.cacheStamp({}, { uiLang: 'es' }));

  if (media.binaries().available) {
    const file = path.join(dir, 'test.mkv');
    await media.runProcess(media.binaries().ffmpeg, ['-v', 'error', '-f', 'lavfi', '-i', 'color=black:s=320x180:r=25',
      '-f', 'lavfi', '-i', 'anullsrc=r=24000:cl=mono', '-t', '3', '-c:v', 'ffv1', '-c:a', 'pcm_s16le', file]);
    const probe = await media.probeVideo(file);
    const local = await precheck(file, probe, true, 'de');
    for (const word of ['Stille', 'LUFS', 'Standbild']) assert.ok(local.some(f => f.message.includes(word)), JSON.stringify(local));
    const recorded = [];
    const liveDecoder = api.createClient({ env: { OPENAI_API_KEY: 'fake' }, fetch: async (_, options) => {
      recorded.push(JSON.parse(options.body));
      return Response.json({ id: 't' + recorded.length, usage, output: recorded.length === 1 ? [read] : [final] });
    } });
    await liveDecoder.review({ sources: { film: { video, file, duration: 3, offset: 0, hasAudio: true } }, text: 'Test' });
    const output = recorded[1].input[0].output;
    assert.equal(output.frames.length, 4);
    assert.equal(output.audio.start_seconds, 1);
    assert.match(output.audio.audio_url, /^data:audio\/wav;base64,UklG/);
  }
}

(async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'review-test-'));
  try { await main(dir); } finally { await fs.rm(dir, { recursive: true, force: true }); }
  console.log('test-video-review.js: ok');
})().catch(error => { console.error(error); process.exitCode = 1; });
