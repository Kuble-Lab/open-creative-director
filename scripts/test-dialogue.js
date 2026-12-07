'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const dialogue = require('../lib/dialogue');
const timingLib = require('../lib/lyrics-timing');
const registry = require('../lib/nodes/registry');
const engine = require('../lib/nodes/engine');
const tools = require('../lib/tools');
const store = require('../lib/store');
const ffmpeg = require('../lib/ffmpeg');
const ops = require('../lib/nodes/ffmpeg-ops');
const assets = require('../lib/nodes/assets');
const { textValue, numberValue } = require('../lib/nodes/types');

const text = 'Anchor: Good evening.\nThe facts follow.\n\nClaudia: The (verified) facts.\nAnchor: Thank you.';
const lines = dialogue.parseDialogue(text);
assert.deepEqual(lines.map((line) => [line.speaker, line.name, line.paragraph]), [['A', 'Anchor', false], ['A', 'Anchor', false], ['B', 'Claudia', true], ['A', 'Anchor', false]]);
assert.equal(dialogue.dialogueLyrics(lines), 'Good evening.\nThe facts follow.\n\n(The verified facts.)\nThank you.');
assert.deepEqual(timingLib.markedLines(dialogue.dialogueLyrics(lines)).map((line) => line.voice || 'lead'), ['lead', 'lead', 'choir', 'lead']);
assert.equal(dialogue.parseDialogue('Anchor: Hello.\nImmer wieder antwortete er: Daran arbeiten wir.')[1].text, 'Immer wieder antwortete er: Daran arbeiten wir.');
assert.equal(dialogue.parseDialogue('Anchor: Hi.\nReally, no: this stays.')[1].speaker, 'A');
assert.equal(dialogue.parseDialogue('Anchor: Hi.\nAnother Sentence: still words.', { name_a: 'Anchor', name_b: 'Claudia' })[1].text, 'Another Sentence: still words.');
// with only one name set, the other speaker is still found automatically
assert.deepEqual(dialogue.parseDialogue('Anchor: Hi.\nClaudia: Facts.', { name_a: 'Anchor' }).map((line) => [line.speaker, line.name]), [['A', 'Anchor'], ['B', 'Claudia']]);
assert.deepEqual(dialogue.parseDialogue('CLAUDIA: Hi.\nanchor: Hello.', { name_a: 'Anchor', name_b: 'Claudia' }).map((line) => line.speaker), ['B', 'A']);
assert.equal(dialogue.parseDialogue('Élodie: Bonjour.\nJosé: Salut.')[1].name, 'José');
assert.equal(dialogue.parseDialogue('Anchor: Hi.\n' + 'A'.repeat(33) + ': more')[1].speaker, 'A');
assert.equal(dialogue.parseDialogue('Unlabelled line.')[0].speaker, 'A');
assert.throws(() => dialogue.parseDialogue('A: Hello\nB: Hi\nC: Hey'), /two speakers: A, B, C/);
assert.throws(() => dialogue.parseDialogue(' \n\t'), /at least one/);
assert.throws(() => dialogue.parseDialogue('Anchor: ' + 'x'.repeat(2501)), /2500/);
assert.equal(dialogue.parseDialogue('Anchor: ' + '😀'.repeat(2500))[0].text.length, 5000);
assert.throws(() => dialogue.parseDialogue('Anchor:'), /no text/);
assert.throws(() => dialogue.parseDialogue('Hi', { name_a: 'A', name_b: 'a' }), /different names/);
assert.equal(dialogue.parseDialogue('\nAnchor: Hi\n\n\nClaudia: Here.\n\n')[1].paragraph, true);
assert.equal(dialogue.dialogueLyrics(dialogue.parseDialogue('Anchor: Text (kept).\nClaudia: (Nested) (remarks).')), 'Text (kept).\n(Nested remarks.)');

const plan = dialogue.dialoguePlan(lines, [1, 2, 3, 1]);
assert.deepEqual(plan.timing.map((line) => [line.start, line.end]), [[0.5, 1.5], [1.85, 3.85], [4.75, 7.75], [8.1, 9.1]]);
assert.equal(plan.duration, 10.1);
assert.match(plan.graph, /aresample=48000/);
assert.match(plan.graph, /concat=n=9:v=0:a=1/);
assert.equal(dialogue.dialoguePlan(lines.slice(0, 1), [1], { lead_in: 0, tail: 0 }).duration, 1);
assert.throws(() => dialogue.dialoguePlan(lines, [1]), /durations/);
assert.throws(() => dialogue.dialoguePlan(lines, [1, 0, 1, 1]), /duration/);
assert.throws(() => dialogue.dialoguePlan(lines, [1, 1, 1, 1], { pause_line: 4 }), /pause_line/);
const key = dialogue.lineCacheKey('a', 'model', 'Text');
assert.match(key, /^[a-f0-9]{64}$/);
assert.equal(key, dialogue.lineCacheKey('a', 'model', 'Text'));
for (const args of [['b', 'model', 'Text'], ['a', 'other', 'Text'], ['a', 'model', 'text']]) assert.notEqual(key, dialogue.lineCacheKey(...args));
assert.notEqual(dialogue.lineCacheKey('a,b', 'c', 'd'), dialogue.lineCacheKey('a', 'b,c', 'd'));
const def = registry.get('audio.dialogue');
const params = registry.normalizeParams(def, { text });
assert.equal(def.cost.history, false);
assert.equal(def.paid, true);
assert.equal(params.voice_b, 'Xb7hH8MSUJpSbSDYk0k2');
assert.equal(def.cost.estimate(params, { connected: new Set(['text']) }), null);
assert.equal(def.cost.estimate(params, {}), lines.reduce((sum, line) => sum + tools.speechEstimateUsd(line.text, params.model_id), 0));
assert.equal(dialogue.dialogueEstimate({ text }, {}, () => null), null);
assert.equal(def.cost.estimate({ ...params, text: '' }, {}), null);

const infos = [{ audio: {}, duration: 10 }, { audio: {}, duration: 2 }];
const bed = dialogue.mixBedGraph({}, infos);
assert.deepEqual(bed.inputOpts, [[], ['-stream_loop', '-1']]);
assert.match(bed.graph, /sidechaincompress/);
assert.match(bed.graph, /afade=t=out:st=7:d=3/);
assert.match(bed.graph, /atrim=end_sample=480000/);
assert.doesNotMatch(bed.graph, /adelay|atempo/);
assert.doesNotMatch(dialogue.mixBedGraph({ ducking: false, fade_in: 0, fade_out: 0 }, infos).graph, /sidechain|afade/);
assert.throws(() => dialogue.mixBedGraph({}, [{ audio: {}, duration: 0 }, infos[1]]), /voice/);
assert.throws(() => dialogue.mixBedGraph({}, [infos[0], { duration: 2 }]), /bed/);

// The new param-backed port does not materialise a fallback or change old music cache keys.
const music = registry.get('audio.music');
const oldMusic = { ...music, inputs: music.inputs.filter((port) => port.id !== 'length') };
const musicParams = registry.normalizeParams(music, { prompt: 'calm' });
const resolve = (definition, edges = [], outputsOf = () => ({})) => engine.resolveNodeInputs({ node: { id: 'n1' }, ports: { inputs: definition.inputs }, params: musicParams, edges, outputsOf, maxListItems: 120 }).inputs;
assert.deepEqual(resolve(music), resolve(oldMusic));
assert.equal(engine.computeCacheKey(music, musicParams, resolve(music)), engine.computeCacheKey(oldMusic, musicParams, resolve(oldMusic)));
assert.equal(resolve(music, [{ from: { node: 'duration', port: 'duration' }, to: { node: 'n1', port: 'length' } }], () => ({ duration: numberValue(180.2) })).length.value, 180.2);

async function localAudio() {
  const binaries = ffmpeg.binaries();
  if (!binaries.available) { console.log('ffmpeg unavailable: skipped local assembly'); return; }
  const session = await store.createSession({ kind: 'workflow' });
  const sessionId = session.id;
  const scratch = await assets.createScratchDir(sessionId);
  const originalTool = tools.executeTool;
  const originalFetch = global.fetch;
  const requests = [];
  const logs = [];
  let failText;
  let outcome;
  try {
    global.fetch = async () => { throw new Error('No network in dialogue tests'); };
    const source = path.join(scratch, 'line.wav');
    await ffmpeg.runProcess(binaries.ffmpeg, ['-nostdin', '-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.4:sample_rate=24000', '-ac', '1', source]);
    const buffer = await fs.readFile(source);
    tools.executeTool = async (ctx, name, args) => {
      assert.equal(name, 'generate_speech');
      assert.equal(ctx, toolCtx);
      if (args.text === failText) throw new Error('mock failure after one paid line');
      requests.push(args);
      const asset = await store.saveAsset(sessionId, { kind: 'audio', buffer, ext: '.wav', prompt: args.text, cost: 0.01 });
      return { asset };
    };
    const toolCtx = {};
    const ctx = { sessionId, toolCtx, config: {}, user: null, signal: new AbortController().signal, log: (line) => logs.push(line), withLocalSlot: (fn) => fn(), saveOutputFile: (options) => assets.saveOutputFile(sessionId, options) };
    const run = (text, overrides = {}, voices = {}) => def.execute(ctx, { text: textValue(text), ...voices }, registry.normalizeParams(def, { ...params, ...overrides }));
    outcome = await run('Anchor: Hello.\n\nClaudia: Facts.');
    assert.equal(requests.length, 2);
    assert.deepEqual(requests.map((r) => r.voice_id), [params.voice_a, params.voice_b]);
    assert.deepEqual(outcome.cost, { usd: 0.02 });
    const audio = outcome.variants[0].audio;
    const probe = await ops.probeMedia(assets.assetFilePath(audio), { ffprobePath: binaries.ffprobe });
    assert.equal(probe.duration, 3.2);
    assert.equal(outcome.variants[0].duration.value, probe.duration);
    assert.deepEqual(JSON.parse(outcome.variants[0].timing.value).map((line) => [line.start, line.end]), [[0.5, 0.9], [1.8, 2.2]]);
    const rawProbe = await ffmpeg.runProcess(binaries.ffprobe, ['-v', 'error', '-show_streams', '-of', 'json', assets.assetFilePath(audio)]);
    const stream = JSON.parse(rawProbe.stdout).streams[0];
    assert.equal(Number(stream.sample_rate), 48000);
    assert.equal(stream.channels, 2);
    await run('Claudia: Facts.\nAnchor: Hello.', { name_a: 'Anchor', name_b: 'Claudia', pause_line: 0.1 });
    assert.equal(requests.length, 2, 'reorder and pauses reuse recordings');
    const cached = await run('Anchor: Hello.\nClaudia: Facts.', {}, { voice_a: textValue('  '), voice_b: textValue('') });
    assert.deepEqual(cached.cost, { usd: 0 });
    assert.match(logs.at(-1), /0 lines newly spoken, 2 from cache/);
    await run('Anchor: Hello again.\nClaudia: Facts.');
    assert.equal(requests.length, 3, 'only the changed line is paid');
    await run('Anchor: Hello again.\nClaudia: Facts.', {}, { voice_b: textValue('connected-voice') });
    assert.equal(requests.length, 4, 'only the changed speaker voice is paid');
    assert.equal(requests.at(-1).voice_id, 'connected-voice');
    await run('Anchor: Hello.\nClaudia: Facts.', { model_id: 'eleven_multilingual_v2' });
    assert.equal(requests.length, 6, 'another model records both lines');
    const cacheFile = path.join(store.sessionAssetDir(sessionId), 'dialogue-lines.json');
    let index = JSON.parse(await fs.readFile(cacheFile, 'utf8'));
    const missingId = index[dialogue.lineCacheKey(params.voice_b, params.model_id, 'Facts.')];
    await fs.rm(assets.assetFilePath(await assets.valueFromAsset(sessionId, missingId)));
    await run('Anchor: Hello.\nClaudia: Facts.');
    assert.equal(requests.length, 7, 'a missing file is regenerated');
    failText = 'Failure.';
    await assert.rejects(run('Anchor: Retained.\nClaudia: Failure.'), /mock failure/);
    failText = undefined;
    const beforeRetry = requests.length;
    await run('Anchor: Retained.\nClaudia: Failure.');
    assert.equal(requests.length, beforeRetry + 1, 'completed lines survive failure');
    const beforeParallel = requests.length;
    await Promise.all([run('Anchor: Parallel A.'), run('Anchor: Parallel B.')]);
    index = JSON.parse(await fs.readFile(cacheFile, 'utf8'));
    for (const text of ['Parallel A.', 'Parallel B.']) assert.ok(index[dialogue.lineCacheKey(params.voice_a, params.model_id, text)]);
    assert.equal(requests.length, beforeParallel + 2);
    const controller = new AbortController(); controller.abort();
    await assert.rejects(def.execute({ ...ctx, signal: controller.signal }, { text: textValue('Anchor: Cancelled.') }, params), { name: 'AbortError' });

    // Real runOp mixing with a shorter looped bed, then a longer trimmed bed, both ducking choices.
    const mix = registry.get('audio.mix_bed');
    const shortBed = await assets.valueFromAsset(sessionId, (await store.saveAsset(sessionId, { kind: 'audio', buffer, ext: '.wav', prompt: 'short bed', cost: 0 })).id);
    for (const ducking of [true, false]) {
      const mixed = await mix.execute(ctx, { voice: audio, bed: shortBed }, registry.normalizeParams(mix, { ducking }));
      assert.equal((await ops.probeMedia(assets.assetFilePath(mixed.variants[0].audio), { ffprobePath: binaries.ffprobe })).duration, probe.duration);
    }
    const longMix = await mix.execute(ctx, { voice: shortBed, bed: audio }, registry.normalizeParams(mix, { ducking: false, bed_volume: 0, fade_in: 0, fade_out: 0 }));
    const mixedFile = assets.assetFilePath(longMix.variants[0].audio);
    assert.equal((await ops.probeMedia(mixedFile, { ffprobePath: binaries.ffprobe })).duration, 0.4);
    const decode = async (file) => (await ffmpeg.runProcess(binaries.ffmpeg, ['-v', 'error', '-i', file, '-ar', '48000', '-ac', '2', '-f', 'md5', '-'])).stdout;
    assert.equal(await decode(mixedFile), await decode(assets.assetFilePath(shortBed)), 'zero-volume bed leaves the voice samples and start intact');
  } finally {
    tools.executeTool = originalTool;
    global.fetch = originalFetch;
    await assets.removeScratchDir(scratch);
    await store.deleteSession(sessionId);
  }
}
localAudio().then(() => console.log('test-dialogue.js: ok')).catch((err) => { console.error(err); process.exitCode = 1; });
