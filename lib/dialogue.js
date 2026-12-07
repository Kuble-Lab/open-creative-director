'use strict';

// Pure parsing, pricing and sample-aligned audio plans; no provider calls or file access.
const crypto = require('crypto');
const RATE = 48000;
const DEFAULTS = Object.freeze({ pause_line: 0.35, pause_paragraph: 0.9, lead_in: 0.5, tail: 1 });
const samples = (seconds) => Math.round(seconds * RATE);
const seconds = (count) => count / RATE;
const shape = 'aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo';

function parseDialogue(text, { name_a = '', name_b = '' } = {}) {
  const names = [name_a, name_b].map((name) => String(name || '').trim());
  const key = (name) => name.toLocaleLowerCase();
  // both names given: only they count; otherwise new speaker names are found in the text (a third one is an error)
  const fixed = Boolean(names[0] && names[1]);
  if (names[0] && names[1] && key(names[0]) === key(names[1])) throw new Error('Dialogue: A and B need different names');
  const lines = [];
  let speaker = 'A';
  let paragraph = false;
  for (const source of String(text || '').split(/\r?\n/)) {
    let words = source.trim();
    if (!words) { if (lines.length) paragraph = true; continue; }
    const match = /^([^:]+):\s*(.*)$/.exec(words);
    if (match) {
      const name = match[1].trim();
      let index = names.findIndex((known) => known && key(known) === key(name));
      const valid = /^\p{Lu}/u.test(name) && [...name].length <= 32 && name.split(/\s+/).length <= 3 && !/[.,!?;]/.test(name);
      if (index >= 0 || (valid && !fixed)) {
        if (index < 0) {
          index = names.findIndex((known) => !known);
          if (index < 0) throw new Error(`Dialogue supports at most two speakers: ${[...names, name].join(', ')}`);
          names[index] = name;
        }
        speaker = index === 0 ? 'A' : 'B';
        words = match[2].trim();
        if (!words) throw new Error(`Dialogue: no text after ${name}:`);
      }
    }
    if ([...words].length > 2500) throw new Error('Dialogue: each line allows at most 2500 characters');
    lines.push({ speaker, text: words, paragraph: paragraph && lines.length > 0 });
    paragraph = false;
  }
  if (!lines.length) throw new Error('Dialogue: enter at least one line of speech');
  return lines.map((line) => ({ ...line, name: names[line.speaker === 'A' ? 0 : 1] || line.speaker }));
}

function dialogueLyrics(lines) {
  return lines.map((line) => `${line.paragraph ? '\n' : ''}${line.speaker === 'B' ? `(${line.text.replace(/[()]/g, '')})` : line.text}`).join('\n');
}

function lineCacheKey(voiceId, modelId, text) {
  return crypto.createHash('sha256').update(JSON.stringify([voiceId, modelId, text])).digest('hex');
}

function dialogueEstimate(params, context, price) {
  if (context?.connected?.has('text')) return null;
  let lines;
  try { lines = parseDialogue(params.text, params); } catch (_) { return null; }
  const prices = lines.map((line) => price(line.text, params.model_id));
  return prices.every(Number.isFinite) ? prices.reduce((sum, value) => sum + value, 0) : null;
}

function bounded(params, id, max) {
  const value = Number(params[id] ?? DEFAULTS[id]);
  if (!Number.isFinite(value) || value < 0 || value > max) throw new Error(`${id}: expected 0 to ${max} seconds`);
  return value;
}

function dialoguePlan(lines, durations, params = {}) {
  if (!lines.length || durations.length !== lines.length) throw new Error('Dialogue: missing line durations');
  const settings = Object.fromEntries(Object.keys(DEFAULTS).map((id) => [id, bounded(params, id, id === 'pause_line' ? 3 : 5)]));
  const parts = [];
  const labels = [];
  const timing = [];
  let cursor = 0;
  function silence(length) {
    const count = samples(length);
    if (!count) return;
    const label = `gap${labels.length}`;
    parts.push(`anullsrc=r=48000:cl=stereo,atrim=end_sample=${count},${shape}[${label}]`);
    labels.push(`[${label}]`);
    cursor += count;
  }
  silence(settings.lead_in);
  lines.forEach((line, index) => {
    if (!Number.isFinite(durations[index]) || durations[index] <= 0) throw new Error(`Dialogue: line ${index + 1} has no audio duration`);
    if (index) silence(line.paragraph ? settings.pause_paragraph : settings.pause_line);
    const count = samples(durations[index]);
    timing.push({ speaker: line.speaker, name: line.name, text: line.text, start: seconds(cursor), end: seconds(cursor + count) });
    parts.push(`[${index}:a]${shape},apad,atrim=end_sample=${count},asetpts=PTS-STARTPTS[line${index}]`);
    labels.push(`[line${index}]`);
    cursor += count;
  });
  silence(settings.tail);
  parts.push(`${labels.join('')}concat=n=${labels.length}:v=0:a=1[out]`);
  return { graph: parts.join(';'), outputs: [{ kind: 'audio', container: 'wav', args: ['-ar', '48000', '-ac', '2'] }], timing, duration: seconds(cursor) };
}

function mixBedGraph(params, infos) {
  const duration = infos[0]?.duration;
  if (!infos[0]?.audio || !Number.isFinite(duration) || duration <= 0) throw new Error('voice: no audio duration');
  if (!infos[1]?.audio || !(infos[1].duration > 0)) throw new Error('bed: no audio duration');
  const count = samples(duration);
  const whole = `apad,atrim=end_sample=${count},asetpts=PTS-STARTPTS`;
  const volume = Math.min(1, Math.max(0, Number(params.bed_volume ?? 0.2)));
  const fadeIn = Math.min(duration, Math.max(0, Number(params.fade_in ?? 1.5)));
  const fadeOut = Math.min(duration, Math.max(0, Number(params.fade_out ?? 3)));
  const fades = `${fadeIn ? `,afade=t=in:st=0:d=${fadeIn}` : ''}${fadeOut ? `,afade=t=out:st=${Math.max(0, duration - fadeOut)}:d=${fadeOut}` : ''}`;
  const parts = [`[0:a]${shape},${whole}[vo]`, `[1:a]${shape},atrim=end_sample=${count},asetpts=PTS-STARTPTS,volume=${volume}${fades}[bed]`];
  if (params.ducking !== false) parts.push('[vo]asplit=2[side][say]', '[bed][side]sidechaincompress=threshold=0.02:ratio=8:attack=15:release=350[duck]', `[say][duck]amix=inputs=2:duration=first:normalize=0,${whole}[out]`);
  else parts.push(`[vo][bed]amix=inputs=2:duration=first:normalize=0,${whole}[out]`);
  return { graph: parts.join(';'), inputOpts: [[], ['-stream_loop', '-1']], outputs: [{ kind: 'audio', container: 'wav', args: ['-ar', '48000', '-ac', '2'] }] };
}

module.exports = { parseDialogue, dialogueLyrics, lineCacheKey, dialogueEstimate, dialoguePlan, mixBedGraph };
