'use strict';

const fsp = require('fs/promises');
const path = require('path');
const dialogue = require('../dialogue');
const tools = require('../tools');
const store = require('../store');
const elevenlabs = require('../elevenlabs');
const ffmpeg = require('../ffmpeg');
const { abortError } = require('./jobs');
const assets = require('./assets');
const { runOp } = require('./nodes-edit');
const { chooseSpeechVoice } = require('./nodes-generate');
const { textValue, numberValue } = require('./types');

const ALICE = 'Xb7hH8MSUJpSbSDYk0k2';
// Serialize a session's cache updates, including simultaneous dialogue nodes, without losing paid lines.
const sessions = new Map();
async function inSession(sessionId, task) {
  const previous = sessions.get(sessionId) || Promise.resolve();
  const pending = previous.catch(() => {}).then(task);
  sessions.set(sessionId, pending);
  try { return await pending; } finally { if (sessions.get(sessionId) === pending) sessions.delete(sessionId); }
}
const ffmpegAvailable = () => ffmpeg.binaries().available ? true : 'ffmpeg/ffprobe not found';

async function speakDialogue(ctx, inputs, params) {
  const lines = dialogue.parseDialogue(inputs.text.value, params);
  const voices = {};
  for (const speaker of ['A', 'B']) {
    if (!lines.some((line) => line.speaker === speaker)) continue;
    const id = `voice_${speaker.toLowerCase()}`;
    voices[speaker] = await chooseSpeechVoice(ctx, { voice: inputs[id] }, { voice_id: params[id] }) || tools.DEFAULT_ELEVENLABS_VOICE_ID;
  }
  const model = String(params.model_id || '').trim() || tools.DEFAULT_ELEVENLABS_MODEL_ID;
  return inSession(ctx.sessionId, async () => {
    const file = path.join(store.sessionAssetDir(ctx.sessionId), 'dialogue-lines.json');
    let cache = {};
    try { cache = JSON.parse(await fsp.readFile(file, 'utf8')); } catch (err) { if (err.code !== 'ENOENT' && !(err instanceof SyntaxError)) throw err; }
    if (!cache || Array.isArray(cache) || typeof cache !== 'object') cache = {};
    const values = [];
    let fresh = 0;
    let reused = 0;
    let usd = 0;
    let unknown = false;
    for (const line of lines) {
      if (ctx.signal?.aborted) throw abortError();
      const key = dialogue.lineCacheKey(voices[line.speaker], model, line.text);
      let value;
      if (typeof cache[key] === 'string') {
        try {
          const candidate = await assets.valueFromAsset(ctx.sessionId, cache[key]);
          if (candidate.type === 'audio' && (await fsp.stat(assets.assetFilePath(candidate))).size > 0) value = candidate;
        } catch (_) { /* Missing or archived assets are spoken again. */ }
      }
      if (value) reused += 1;
      else {
        const outcome = await tools.executeTool(ctx.toolCtx, 'generate_speech', { text: line.text, voice_id: voices[line.speaker], model_id: model });
        if (!outcome?.asset) throw new Error('generate_speech returned no asset');
        value = await assets.valueFromAsset(ctx.sessionId, outcome.asset.id);
        cache[key] = value.assetId;
        // Persist each paid line immediately: later failures keep the completed recordings.
        await store.writeAtomicJson(file, cache);
        fresh += 1;
        if (Number.isFinite(outcome.asset.cost)) usd += outcome.asset.cost;
        else unknown = true;
      }
      values.push(value);
    }
    ctx.log(`${fresh} lines newly spoken, ${reused} from cache`);
    let plan;
    const [audio] = await runOp(ctx, {
      label: 'Dialogue', files: values.map(assets.assetFilePath),
      build: (infos) => {
        if (infos.some((info) => !info.audio)) throw new Error('Dialogue: a line has no audio');
        plan = dialogue.dialoguePlan(lines, infos.map((info) => info.duration), params);
        return plan;
      }
    });
    return {
      variants: [{ audio, lyrics: textValue(dialogue.dialogueLyrics(lines)), timing: textValue(JSON.stringify(plan.timing)), duration: numberValue(plan.duration) }],
      cost: unknown ? undefined : { usd }
    };
  });
}

const definitions = [
  {
    type: 'audio.dialogue', category: 'audio', provider: 'elevenlabs', label: 'Speak a dialogue (ElevenLabs)',
    keywords: ['dialogue', 'two speakers', 'elevenlabs'],
    description: 'One line per turn: Name: Text. Blank lines add paragraph pauses; unlabelled lines continue the speaker. At most two speakers. Connected influencer voices replace the choices in the node. Caches each recording separately and joins it as 48 kHz stereo WAV with a guest-marked text sheet and measured line timing.',
    inputs: [{ id: 'text', type: 'text', required: true, param: 'text' }, { id: 'voice_a', type: 'text' }, { id: 'voice_b', type: 'text' }],
    outputs: [{ id: 'audio', type: 'audio' }, { id: 'lyrics', type: 'text' }, { id: 'timing', type: 'text' }, { id: 'duration', type: 'number' }],
    params: [
      { id: 'text', kind: 'textarea', default: '', inline: true },
      { id: 'name_a', kind: 'text', default: '' }, { id: 'name_b', kind: 'text', default: '' },
      { id: 'voice_a', kind: 'select', optionsSource: 'elevenlabs-voices', default: tools.DEFAULT_ELEVENLABS_VOICE_ID },
      { id: 'voice_b', kind: 'select', optionsSource: 'elevenlabs-voices', default: ALICE },
      { id: 'model_id', kind: 'select', optionsSource: 'elevenlabs-tts-models', default: tools.DEFAULT_ELEVENLABS_MODEL_ID, noDefaultEntry: true },
      { id: 'pause_line', kind: 'number', min: 0, max: 3, default: 0.35 },
      { id: 'pause_paragraph', kind: 'number', min: 0, max: 5, default: 0.9 },
      { id: 'lead_in', kind: 'number', min: 0, max: 5, default: 0.5 },
      { id: 'tail', kind: 'number', min: 0, max: 5, default: 1 }
    ],
    paid: true, cost: { unit: 'usd', history: false, estimate: (params, context) => dialogue.dialogueEstimate(params, context, tools.speechEstimateUsd) },
    available: () => elevenlabs.hasKey() ? ffmpegAvailable() : 'ELEVENLABS_API_KEY is not set',
    validate: (params, ports) => {
      if (ports.text?.connected) return [];
      try { dialogue.parseDialogue(params.text, params); return []; } catch (err) { return [err.message]; }
    },
    execute: speakDialogue
  },
  {
    type: 'audio.mix_bed', category: 'edit-audio', label: 'Lay a music bed under speech',
    keywords: ['music bed', 'ducking'],
    description: 'Local mix: loops or trims the music bed to the exact voice duration, fades only the bed and optionally ducks it under speech. The voice stays at time zero and at its original speed. Free, 48 kHz stereo WAV.',
    inputs: [{ id: 'voice', type: 'audio', required: true }, { id: 'bed', type: 'audio', required: true }],
    outputs: [{ id: 'audio', type: 'audio' }],
    params: [
      { id: 'bed_volume', kind: 'slider', min: 0, max: 1, step: 0.01, default: 0.2 },
      { id: 'ducking', kind: 'boolean', default: true },
      { id: 'fade_in', kind: 'number', min: 0, max: 10, default: 1.5 },
      { id: 'fade_out', kind: 'number', min: 0, max: 10, default: 3 }
    ],
    cost: { unit: 'local' }, available: ffmpegAvailable,
    execute: async (ctx, inputs, params) => {
      const [audio] = await runOp(ctx, { label: 'Speech with music bed', files: [inputs.voice, inputs.bed].map(assets.assetFilePath), build: (infos) => dialogue.mixBedGraph(params, infos) });
      return { variants: [{ audio }] };
    }
  }
];

module.exports = { definitions, registerAll: (registry) => definitions.forEach((definition) => registry.register(definition)) };
