'use strict';

const { refusalError } = require('../planner-refusal');

// The planner of the music video with the HUD (WP44, part 2): the logic behind the node music_video.hud_plan. Pure functions, no network, no files (the
// node, with the language model, the song slices and the costs, is lib/nodes/nodes-music-video-hud.js). What it makes:
//
//   planGrid()           the time grid, deterministic and without a language model: the windows of the singer (5 to 8 s, from a gap between two words to a
//                        gap, the end on a beat; WP52a: in a dense song also from a gap between two words inside a line, up to 10 s), the cuts on the beats
//                        and the strong hits, the units (one picture each: sung, story clip or still), the transitions and the drops
//   suggestBroll()       (WP52a) the units the code suggests for B-roll, pictures without the figure that show the image of the line
//   systemPrompt() / userPrompt()   what the model is told (the prompts of the brief, with their placeholders filled)
//   readAnswer()         the answer of the model, checked (the problems go back to the model in a second try); salvageJson() takes the complete parts
//                        of an answer that was cut off at the limit of tokens (WP52a)
//   completeContent()    the answer plus plain values (from the figure and the lines) for what the model did not deliver
//   buildPlan()          everything the next nodes need: the shots (music_video.edit), the lists of prompts, the graphics (graphics v1, lib/music-video-hud/
//                        graphics.js)
//   checkLayout()        the finished graphics through the layout of the renderer: which devices it leaves out (a wide device in a close-up)
//   boardText()          the board for the approval, in English; estimateCost() the price of the whole run
//
// A unit is the part of the film that one picture covers: a sung window (2 or 3 cuts: punch-ins on the beats), a story unit (a clip of the video model, 1 or
// 2 cuts) or a still (a picture with a slow move, 1 or 2 cuts). The model writes one plate (the picture) for every unit and the graphics for every lyric
// line; it never sets a time, a size or a position: the code does (the graphics show from their own word on, the layout of the renderer keeps them off the face).

const planLib = require('../music-video-plan');
const lyricsTiming = require('../lyrics-timing');
const languageLib = require('../language-detect');
const graphicsLib = require('./graphics');
const themes = require('./themes');
const targetsLib = require('./targets');

const { LIMITS } = graphicsLib;
// the places a tag can point at (WP51, targets.js)
const TAG_TARGETS = targetsLib.TARGETS;

const FPS = graphicsLib.FPS;
const MAX_UNITS = planLib.MAX_SHOTS;
const MAX_LINES = graphicsLib.MAX.lines;
const MAX_WORDS = graphicsLib.MAX.words;
const MAX_DEVICES = graphicsLib.MAX.devices;
// how many problems of an answer are told to the model in the second try
const MAX_PROBLEMS_TOLD = 30;

const round3 = (value) => Math.round(value * 1000) / 1000;
const round2 = (value) => Math.round(value * 100) / 100;
const clamp = (value, low, high) => Math.min(high, Math.max(low, value));
const finite = (value) => typeof value === 'number' && Number.isFinite(value);
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const keyOf = (seconds) => Math.round(seconds * 1000);

/* ---------- the settings ---------- */

const DEFAULTS = Object.freeze({ cutsPerMinute: 24, maxUnits: 50, lipsyncSecondsPerMinute: 22, motionShare: 1, clipSeconds: 5 });
const RANGES = Object.freeze({ cutsPerMinute: [14, 40], maxUnits: [6, MAX_UNITS], lipsyncSecondsPerMinute: [0, 60], motionShare: [0, 1], clipSeconds: [2, 10] });

function normalizeSettings(options = {}) {
  const read = (name) => {
    const value = Number(options[name]);
    return Number.isFinite(value) ? clamp(value, RANGES[name][0], RANGES[name][1]) : DEFAULTS[name];
  };
  return {
    cutsPerMinute: read('cutsPerMinute'),
    maxUnits: Math.round(read('maxUnits')),
    lipsyncSecondsPerMinute: read('lipsyncSecondsPerMinute'),
    motionShare: read('motionShare'),
    clipSeconds: read('clipSeconds')
  };
}

/* ---------- the figure ---------- */

const FIGURE_KEY = /^\s*(NAME|FULL|SHORT|CREDIT)\s*:\s*(.*)$/i;
// lines of the text of the person that are notes for the model, not forms of the identity
const NOTE_KEY = /^\s*(LOOKS?|FACE|NEVER|WARDROBE|VOICE|STYLE|NOTES?)\s*:/i;
const squash = (value) => String(value ?? '').replace(/\s+/g, ' ').trim();

// The text of the field "Figure": the lines NAME:, FULL: (the full identity form, for close shots), SHORT: (for wide shots) and CREDIT: (the line for the end
// card); other labelled lines (LOOKS:, FACE:, NEVER: ...) are notes for the model. Without a FULL: line the free text (what is none of the labelled lines) is the
// full form, and without any labels the whole text is; the model then derives the short form (the answer's "figure_short").
function parseFigure(input) {
  const raw = String(input ?? '').replace(/\r\n?/g, '\n').trim();
  const found = {};
  const notes = [];
  const free = [];
  let current = null;
  for (const line of raw.split('\n')) {
    const match = FIGURE_KEY.exec(line);
    if (match) {
      current = match[1].toLowerCase();
      found[current] = squash(match[2]);
    } else if (NOTE_KEY.test(line)) {
      current = 'note';
      notes.push(squash(line));
    } else if (!line.trim()) {
      current = null;
    } else if (current === 'note') {
      notes[notes.length - 1] = squash(`${notes[notes.length - 1]} ${line}`);
    } else if (current) {
      found[current] = squash(`${found[current]} ${line}`);
    } else {
      free.push(line);
    }
  }
  const freeText = squash(free.join(' '));
  const full = found.full || freeText || squash(raw);
  if (found.full && freeText) notes.push(freeText);
  const name = squash(found.name || '');
  return {
    raw,
    name,
    full,
    short: found.short || '',
    credit: found.credit || '',
    notes,
    hasShort: Boolean(found.short),
    hasFull: Boolean(found.full),
    hudName: name ? name.toUpperCase().slice(0, 16).trim() : ''
  };
}

// A short form from the full one for the case that the model wrote none: the first parts of the sentence.
function deriveShort(full) {
  const parts = String(full || '').split(/,\s*/);
  let out = '';
  for (const part of parts) {
    if (out && `${out}, ${part}`.length > 190) break;
    out = out ? `${out}, ${part}` : part;
    if (out.length >= 110) break;
  }
  return out || squash(full);
}

/* ---------- the song: sections ---------- */

// the mean length of a cut by the kind of section (the Stilblatt of the reference video), in seconds
const CUT_SECONDS = Object.freeze({ intro: 1.3, verse: 1.6, chorus: 2.7, bridge: 2.2, drop: 1.6, outro: 4.4 });
const MIN_CHAPTER_SEC = 6;
const NAMED_KINDS = [
  ['drop', /\bdrop\b/i],
  ['intro', /intro|vorspiel|introducci/i],
  ['outro', /outro|ending|schluss|coda|\bfinal/i],
  ['bridge', /bridge|\bbreak\b|zwischenspiel|puente|middle\s*8/i],
  ['chorus', /chorus|refrain|\bhook\b|ritornell|estribillo|\bcoro\b/i],
  ['verse', /verse|strophe|vers[eo]\b|couplet|estrofa|pre-?chorus|pre-?refrain/i]
];

// The sections of the analysis as the chapters of the film: a section shorter than MIN_CHAPTER_SEC joins the one before it (the first one joins the next).
function chapterSections(analysis) {
  const list = analysis.sections.map((section) => ({ ...section }));
  let index = 0;
  while (list.length > 1 && index < list.length) {
    const section = list[index];
    if (section.end - section.start >= MIN_CHAPTER_SEC) {
      index += 1;
      continue;
    }
    if (index > 0) {
      list[index - 1].end = section.end;
      list.splice(index, 1);
    } else {
      list[1].start = section.start;
      list.splice(0, 1);
    }
    index = 0;
  }
  return list.map((section, position) => ({
    index: position,
    name: section.name,
    start: position === 0 ? 0 : round3(section.start),
    end: position === list.length - 1 ? analysis.duration : round3(section.end),
    energy: round3(planLib.energyBetween(analysis.energy, section.start, section.end) || section.energy || 0)
  }));
}

// The kind of every section: from its name when it says (Verse, Chorus, Refrain, Bridge, Drop ...), else from its place and its loudness: the first one is the
// intro, the last one the outro, the loud ones are choruses, one that is far louder than the one before it is a drop.
function sectionKinds(sections) {
  const peak = Math.max(0, ...sections.map((section) => section.energy));
  return sections.map((section, index) => {
    for (const [kind, pattern] of NAMED_KINDS) if (pattern.test(section.name)) return kind;
    const loud = peak > 0 && section.energy >= 0.8 * peak;
    if (sections.length > 2 && index === sections.length - 1 && !loud) return 'outro';
    if (sections.length > 1 && index === 0 && !loud) return 'intro';
    if (loud) {
      const before = index > 0 ? sections[index - 1].energy : null;
      return before !== null && peak > 0 && before <= 0.7 * section.energy && section.energy >= 0.95 * peak ? 'drop' : 'chorus';
    }
    return 'verse';
  });
}

const sectionIndexAt = (sections, time) => {
  let found = 0;
  for (const section of sections) if (time >= section.start - 1e-9) found = section.index;
  return found;
};

/* ---------- the song: the lyric lines with their words ---------- */

const cleanWord = (value) => graphicsLib.cleanText(value, 32);

// How far from its line a word may lie and still belong to it (the times of the words and of the lines come from one alignment, but are rounded apart).
const WORD_REACH_S = 0.15;

// Every word of the timing belongs to ONE line, the one it lies in or is nearest to (within WORD_REACH_S): two lines that follow each other closely must not both
// take the word between them. Returns one list of timing words for each line.
function wordsByLine(read, timingWords) {
  const lists = read.map(() => []);
  for (const word of timingWords) {
    if (!word || !Number.isFinite(word.start)) continue;
    let best = -1;
    let bestDistance = WORD_REACH_S + 1e-9;
    read.forEach((line, at) => {
      const distance = word.start < line.start ? line.start - word.start : word.start > line.end ? word.start - line.end : 0;
      if (distance < bestDistance - 1e-9) {
        best = at;
        bestDistance = distance;
      }
    });
    if (best >= 0) lists[best].push(word);
  }
  return lists;
}

// The words of a line [{ text, start, end }]: the words of the timing that are sung in it (`inside`, see wordsByLine); without words (a timing of lines only) the
// text of the line spread over its time by the length of the words.
function wordsFor(line, inside) {
  const words = [];
  for (const word of inside) {
    const text = cleanWord(word.text);
    if (!text) continue;
    words.push({ text, start: round3(word.start), end: round3(Math.max(word.start + 0.05, Number.isFinite(word.end) ? word.end : word.start + 0.3)) });
  }
  if (words.length) return words.slice(0, MAX_WORDS);
  const tokens = String(line.text).split(/\s+/).map(cleanWord).filter(Boolean).slice(0, MAX_WORDS);
  const weight = tokens.reduce((sum, token) => sum + token.length + 1, 0);
  let at = line.start;
  return tokens.map((token) => {
    const length = ((token.length + 1) / weight) * (line.end - line.start);
    const word = { text: token, start: round3(at), end: round3(Math.max(at + 0.05, at + length - 0.03)) };
    at += length;
    return word;
  });
}

// The timing of the input (JSON text or object), parsed (lib/lyrics-timing.js parseTiming), or null where it is none.
const readTiming = (timingInput) => lyricsTiming.parseTiming(typeof timingInput === 'string' ? timingInput : JSON.stringify(timingInput || {}));

// How the timing found the lines of a choir (WP48): { source: 'marks' | 'detect' | 'none', model?, reason? } as lib/lyrics-timing.js and the tool lyrics_timing
// write it, or null where the timing says nothing about it (a timing without `voices`, or one made before).
const VOICE_SOURCES = Object.freeze(['marks', 'detect', 'none']);
function voicesOf(timing) {
  const voices = timing && isObject(timing.voices) ? timing.voices : null;
  if (!voices || !VOICE_SOURCES.includes(voices.source)) return null;
  const out = { source: voices.source };
  if (typeof voices.model === 'string' && voices.model) out.model = graphicsLib.cleanText(voices.model, 80);
  if (typeof voices.reason === 'string' && voices.reason) out.reason = graphicsLib.cleanText(voices.reason, 40);
  return out;
}

// The lines of the timing (parsed) with their words, in order, without overlaps, each in the chapter it sings in:
//   [{ index, text, start, end, words, section, voice? }]
// A line without a word that can be drawn is left out (the lines of the graphics and of the prompt have the same numbers). A line that the figure does
// not sing (a choir, backing vocals: WP48) carries voice: 'choir'.
function readLyrics(timing, duration, sections) {
  const read = planLib.readLines(timing || { lines: [] }, duration);
  const out = [];
  const inside = wordsByLine(read, timing ? timing.words || [] : []);
  for (const [at, line] of read.entries()) {
    const words = wordsFor(line, inside[at]);
    if (!words.length) continue;
    words.sort((a, b) => a.start - b.start);
    const start = round3(Math.min(line.start, words[0].start));
    const end = round3(Math.max(line.end, words[words.length - 1].end));
    out.push({ index: out.length, text: squash(line.text), start, end, words, section: 0, ...(line.voice === 'choir' ? { voice: 'choir' } : {}) });
    if (out.length >= MAX_LINES) break;
  }
  for (const line of out) line.section = sectionIndexAt(sections, (line.words[0].start + line.words[line.words.length - 1].end) / 2);
  return out;
}

const lastWordEnd = (line) => line.words[line.words.length - 1].end;
const firstWordStart = (line) => line.words[0].start;

/* ---------- the beats and the places where a cut may be ---------- */

// A song without a clear pulse has no beats in a hand-written analysis: a regular grid at the tempo of the song or 120 BPM.
function regularBeats(bpm, duration) {
  const period = 60 / (bpm > 30 && bpm < 300 ? bpm : 120);
  const out = [];
  for (let at = period; at < duration - 0.2; at += period) out.push(round3(at));
  return out;
}

// The places where a cut may be: every beat, and the strong hits that are not on a beat (a hit within 25 ms of a beat only gives that beat its strength).
//   [{ t, down (the first beat of a bar), strength (0 .. 1: of the hit on it), offBeat }]
function snapPoints(analysis, grid) {
  const beats = analysis.beats.length ? analysis.beats : regularBeats(analysis.bpm, analysis.duration);
  const downs = new Set(grid.downbeats.map(keyOf));
  const points = beats.map((time) => ({ t: time, down: downs.has(keyOf(time)), strength: 0, offBeat: false }));
  for (const hit of grid.hits) {
    if (hit.strength < 0.5) continue;
    let near = null;
    for (const point of points) if (!point.offBeat && Math.abs(point.t - hit.t) <= 0.025 && (!near || Math.abs(point.t - hit.t) < Math.abs(near.t - hit.t))) near = point;
    if (near) near.strength = Math.max(near.strength, hit.strength);
    else points.push({ t: round3(hit.t), down: false, strength: hit.strength, offBeat: true });
  }
  return points.sort((a, b) => a.t - b.t);
}

// The place for a cut near `ideal` (at most `tolerance` away, between `from` and `to`): the nearest one, a strong hit or the first beat of a bar counting
// as a little nearer than they are, a hit between two beats as a little farther. null when there is none.
function pickSnap(snaps, ideal, tolerance, from, to) {
  let best = null;
  for (const point of snaps) {
    if (point.t < from - 1e-9 || point.t > to + 1e-9) continue;
    const distance = Math.abs(point.t - ideal);
    if (distance > tolerance) continue;
    const score = distance - (point.strength >= 0.8 ? 0.2 : 0) - (point.down ? 0.12 : 0) + (point.offBeat ? 0.06 : 0);
    if (!best || score < best.score - 1e-9) best = { point, score };
  }
  return best ? best.point : null;
}

/* ---------- the windows of the singer ---------- */

// A window for the lip sync: 5 to 8 s (the sound must be at least 5 s long: PERFORMANCE_MIN_SEC adds a margin for the rounding), begins in a gap between two words
// 0.3 to 0.7 s before its first word and ends in a gap, on a beat; it holds whole lines, one after the other.
const WINDOW_MIN = planLib.PERFORMANCE_MIN_SEC;
const WINDOW_MAX = 8;
const LEAD_MIN = 0.3;
const LEAD_MAX = 0.7;
const TAIL_MIN = 0.12;
const GAP_MARGIN = 0.04;
const SUNG_SHARE_MIN = 0.6;
// WP52a: a dense song (lines that run into each other, refrains without a pause) leaves few gaps for a window of whole lines: a real song of 3:28 got 5
// windows with 33 s where 22 s per minute ask for 76. When the windows of whole lines give less than WINDOW_GOAL of the seconds asked for, windows are added
// that begin and end in a gap BETWEEN two words (at least WORD_GAP_MIN long, inside a line or between two lines) and may be up to WINDOW_MAX_LONG long (the lip
// sync takes 5 s up to 15 min and costs 1.2 times above 15 s, fal.h3_lipsync; 10 s keep a sung picture short enough to stay alive with its punch-ins). A
// cut never lies inside a word (every word of the timing counts, also one that no line drew) and a window holds no word of a choir.
const WINDOW_GOAL = 0.8;
const WORD_GAP_MIN = 0.12;
const WINDOW_MAX_LONG = 10;
// between two windows there is room for a unit of its own (as planLib.pickWindows keeps it)
const WINDOW_SPACING = 1.5;
const GUEST_WINDOW_MIN = 1.2;
const DUET_GAP_MAX = 1.0;
const DUET_MIN = 5;
const DUET_MAX = 15;

// Duets are chosen before the solo windows. Consider whole-line prefixes inside every close run of lyrics, then keep the best non-overlapping
// windows within the shared seconds and unit budgets. All timing words, including words not assigned to a lyric line, block both window edges.
function duetWindows({ lines, timing, snaps, sections, kinds, analysis, settings }) {
  const duration = analysis.duration;
  const blockers = [...(timing.words || []).filter((word) => finite(word?.start) && finite(word?.end)), ...lines.flatMap((line) => line.words)];
  const inside = (time) => blockers.some((word) => time > word.start + 1e-6 && time < word.end - 1e-6);
  const safeSnaps = snaps.filter((point) => !inside(point.t));
  const ordered = lines.slice().sort((a, b) => firstWordStart(a) - firstWordStart(b) || a.index - b.index);
  const candidates = [];
  for (let first = 0; first < ordered.length; first += 1) {
    const firstWord = firstWordStart(ordered[first]);
    const before = Math.max(0, ...blockers.filter((word) => word.end <= firstWord).map((word) => word.end));
    const low = Math.max(0, before, firstWord - 0.5);
    const snap = pickSnap(snaps, firstWord - 0.5, 1, low, firstWord);
    let start = round3(snap ? snap.t : low);
    if (start < WINDOW_SPACING && !blockers.some((word) => word.end > 0 && word.start < start)) start = 0;
    if (inside(start) || !distanceBetween(start)) continue;
    const voices = new Set();
    let lastEnd = 0;
    for (let last = first; last < ordered.length; last += 1) {
      const line = ordered[last];
      if (last > first && firstWordStart(line) - lastWordEnd(ordered[last - 1]) > DUET_GAP_MAX + 1e-6) break;
      lastEnd = Math.max(lastEnd, lastWordEnd(line));
      if (lastEnd - start > DUET_MAX + 1e-6) break;
      voices.add(line.voice === 'choir' ? 'guest' : 'lead');
      if (voices.size < 2) continue;
      // Do not split overlapping lines: the next scene must own every word of its first lyric line.
      const nextLine = ordered[last + 1];
      if (nextLine && firstWordStart(nextLine) < lastEnd - 1e-6) continue;
      const next = Math.min(duration, ...blockers.filter((word) => word.start >= lastEnd - 1e-6).map((word) => word.start));
      const endLow = Math.max(lastEnd, start + DUET_MIN);
      const endHigh = Math.min(next, start + DUET_MAX, duration);
      if (endLow > endHigh + 1e-6) continue;
      const endSnap = pickSnap(snaps, Math.min(lastEnd + TAIL_MIN, endHigh), 1, endLow, endHigh);
      let end = round3(endSnap ? endSnap.t : Math.min(Math.max(lastEnd + TAIL_MIN, endLow), endHigh));
      if (duration - end < WINDOW_SPACING && duration - start <= DUET_MAX && !blockers.some((word) => word.end > end && word.start < duration)) end = duration;
      if (inside(end) || !distanceBetween(duration - end)) continue;
      if (ordered.some((other) => firstWordStart(other) < end - 1e-6 && lastWordEnd(other) > start + 1e-6 && (firstWordStart(other) < start - 1e-6 || lastWordEnd(other) > end + 1e-6))) continue;
      const kind = kinds[sectionIndexAt(sections, (start + end) / 2)];
      candidates.push({ start, end, voice: 'duet', safeSnaps, score: planLib.energyBetween(analysis.energy, start, end) + (kind === 'chorus' || kind === 'drop' ? 0.25 : 0) });
    }
  }
  const target = settings.lipsyncSecondsPerMinute * duration / 60;
  const cap = Math.max(0, Math.floor((settings.maxUnits - 1) / 2));
  const picked = [];
  let seconds = 0;
  // Prefer longer complete exchanges on equal scores, leaving fewer short, unusable tails of a long chain.
  for (const original of candidates.sort((a, b) => b.score - a.score || (b.end - b.start) - (a.end - a.start) || a.start - b.start)) {
    const candidate = { ...original };
    const empty = (from, to) => !blockers.some((word) => word.end > Math.min(from, to) + 1e-6 && word.start < Math.max(from, to) - 1e-6);
    // Pieces of a long exchange may meet at one gap. Do not reserve an impossible story unit in a short breath between them.
    for (const other of picked) {
      if (Math.abs(candidate.start - other.end) < WINDOW_SPACING && empty(candidate.start, other.end)) candidate.start = other.end;
      if (Math.abs(candidate.end - other.start) < WINDOW_SPACING && empty(candidate.end, other.start)) candidate.end = other.start;
    }
    const length = candidate.end - candidate.start;
    if (length < DUET_MIN - 1e-6 || length > DUET_MAX + 1e-6) continue;
    if (picked.length >= cap || seconds + length > target + 1e-6) continue;
    if (!windowFree(candidate, picked)) continue;
    picked.push(candidate);
    seconds += length;
  }
  return picked.sort((a, b) => a.start - b.start);
}

const windowFree = (candidate, windows) => windows.every((other) =>
  (candidate.start >= other.end - 1e-6 && distanceBetween(candidate.start - other.end)) ||
  (candidate.end <= other.start + 1e-6 && distanceBetween(other.start - candidate.end)));


// All the windows that the lines allow, each from the shortest run of lines that is long enough (as music_video.plan does): { start, end, first, last, score }.
// `relaxed`: a window may end in the gap without a beat (for a song whose lines are too close for a beat to fall between them). A line of a choir (WP48) is
// never in a window: the figure does not sing it, so no run starts on it and a run stops before it; a window ends before such a line begins and starts after
// it ends (the gaps around a line), and none lies before the first line of the figure.
function windowCandidates({ lines, snaps, sections, kinds, analysis, relaxed }) {
  const duration = analysis.duration;
  const out = [];
  for (let first = 0; first < lines.length; first += 1) {
    if (lines[first].voice === 'choir') continue;
    const firstWord = firstWordStart(lines[first]);
    const before = first > 0 ? lastWordEnd(lines[first - 1]) : 0;
    const low = Math.max(firstWord - LEAD_MAX, before + GAP_MARGIN, 0);
    const high = firstWord - LEAD_MIN;
    let start;
    if (low <= high + 1e-9) {
      const beat = pickSnap(snaps, firstWord - 0.5, 1, low, high);
      start = beat ? beat.t : clamp(firstWord - 0.5, low, high);
    } else if (first === 0 && before === 0 && firstWord >= 0.12) {
      // the voice comes at the very start of the song: the window starts with the song
      start = 0;
    } else if (relaxed && firstWord - before >= 0.12) {
      // the lines are too close for a lead of 0.3 s: the window starts in the middle of the gap
      start = (before + firstWord) / 2;
    } else {
      continue;
    }
    start = round3(start);
    for (let last = first; last < lines.length; last += 1) {
      if (lines[last].voice === 'choir') break;
      const lastEnd = lastWordEnd(lines[last]);
      if (lastEnd + TAIL_MIN - start > WINDOW_MAX) break;
      const next = last + 1 < lines.length ? firstWordStart(lines[last + 1]) : duration;
      const endLow = Math.max(lastEnd + TAIL_MIN, start + WINDOW_MIN);
      const endHigh = Math.min(next - GAP_MARGIN, start + WINDOW_MAX, duration);
      if (endLow > endHigh + 1e-9) continue;
      let end;
      const found = snaps.find((point) => point.t >= endLow - 1e-9 && point.t <= endHigh + 1e-9);
      if (found) end = found.t;
      else if (duration >= endLow - 1e-9 && duration <= endHigh + 1e-9) end = duration;
      else if (relaxed) end = round3(endLow);
      else continue;
      // mostly sung: the words of the lines in it against the whole length
      let sung = 0;
      for (let index = first; index <= last; index += 1) sung += lastWordEnd(lines[index]) - firstWordStart(lines[index]);
      if (sung / (end - start) < SUNG_SHARE_MIN) continue;
      const middle = (start + end) / 2;
      const kind = kinds[sectionIndexAt(sections, middle)];
      out.push({ start, end, first, last, score: planLib.energyBetween(analysis.energy, start, end) + (kind === 'chorus' || kind === 'drop' ? 0.25 : 0) });
      break;
    }
  }
  return out;
}

// The windows that are made: as many as the seconds of lip sync per minute ask for, the choruses and the loud parts first, spread over the song.
function chooseWindows({ candidates, settings, duration }) {
  const target = (settings.lipsyncSecondsPerMinute * duration) / 60;
  if (!(target > 0) || !candidates.length) return [];
  // the units are a limit: between two windows (and before the first, behind the last) there is at least one unit of its own
  const cap = Math.max(0, Math.floor((settings.maxUnits - 1) / 2));
  if (cap < 1) return [];
  const length = (list) => list.reduce((sum, item) => sum + item.end - item.start, 0);
  const maxCount = Math.min(cap, candidates.length);
  let count = clamp(Math.round(target / 6.2), 1, maxCount);
  let picked = planLib.pickWindows(candidates, count, duration);
  while (picked.length === count && length(picked) < 0.9 * target && count < maxCount) {
    count += 1;
    picked = planLib.pickWindows(candidates, count, duration);
  }
  return picked.map((window) => candidates.find((candidate) => Math.abs(candidate.start - window.start) < 1e-6 && Math.abs(candidate.end - window.end) < 1e-6)).filter(Boolean);
}

// WP52a: the windows that begin and end in a gap between two words (see WINDOW_GOAL): from every word after a gap of at least WORD_GAP_MIN the shortest run of
// words that is long enough and mostly sung, up to WINDOW_MAX_LONG. `blockers`: every word of the timing ({ start, end }), none of which a cut may split.
// The start lies 0.3 to 0.7 s before the first word where the gap allows it (on a beat where one falls there), else in the middle of the gap; the end on the
// first beat or strong hit in the gap after the last word, else just after the word (in the middle of a short gap). { start, end, first, last, score, words: true }
function wordWindowCandidates({ lines, blockers, snaps, sections, kinds, analysis }) {
  const duration = analysis.duration;
  const seq = [];
  for (const line of lines) for (const word of line.words) seq.push({ start: word.start, end: word.end, line: line.index, choir: line.voice === 'choir' });
  seq.sort((a, b) => a.start - b.start || a.end - b.end);
  const blocked = (time) => blockers.some((word) => time > word.start + 1e-6 && time < word.end - 1e-6);
  const out = [];
  for (let first = 0; first < seq.length; first += 1) {
    const word = seq[first];
    if (word.choir) continue;
    const before = first > 0 ? seq[first - 1].end : 0;
    const gap = word.start - before;
    let start;
    if (first === 0 && word.start < LEAD_MIN) start = 0;
    else if (gap < WORD_GAP_MIN - 1e-9) continue;
    else if (gap < LEAD_MIN + 2 * GAP_MARGIN) start = (before + word.start) / 2;
    else {
      const low = Math.max(word.start - LEAD_MAX, before + GAP_MARGIN, 0);
      const high = word.start - LEAD_MIN;
      const beat = pickSnap(snaps, word.start - 0.5, 1, low, high);
      start = beat ? beat.t : clamp(word.start - 0.5, low, high);
    }
    start = round3(start);
    if (blocked(start)) continue;
    let sung = 0;
    for (let last = first; last < seq.length; last += 1) {
      const end = seq[last];
      if (end.choir) break;
      // the singing: every word, and the short breaths between the words of a run
      sung += end.end - end.start + (last > first && end.start - seq[last - 1].end < 0.5 ? Math.max(0, end.start - seq[last - 1].end) : 0);
      if (end.end + Math.min(TAIL_MIN, 0.04) - start > WINDOW_MAX_LONG) break;
      const next = last + 1 < seq.length ? seq[last + 1].start : duration;
      const after = next - end.end;
      if (last + 1 < seq.length && after < WORD_GAP_MIN - 1e-9) continue;
      const endLow = Math.max(end.end + Math.min(TAIL_MIN, after / 3), start + WINDOW_MIN);
      const endHigh = Math.min(next - Math.min(GAP_MARGIN, after / 3), start + WINDOW_MAX_LONG, duration);
      if (endLow > endHigh + 1e-9) continue;
      const snap = snaps.find((point) => point.t >= endLow - 1e-9 && point.t <= endHigh + 1e-9);
      let stop;
      if (snap) stop = snap.t;
      else if (duration >= endLow - 1e-9 && duration <= endHigh + 1e-9) stop = duration;
      else stop = endHigh - endLow < 0.3 ? (endLow + endHigh) / 2 : endLow;
      stop = round3(stop);
      if (blocked(stop)) continue;
      if (sung / (stop - start) < SUNG_SHARE_MIN) continue;
      const kind = kinds[sectionIndexAt(sections, (start + stop) / 2)];
      out.push({ start, end: stop, first: word.line, last: end.line, score: planLib.energyBetween(analysis.energy, start, stop) + (kind === 'chorus' || kind === 'drop' ? 0.25 : 0), words: true });
      break;
    }
  }
  return out;
}

// WP52a: the windows of whole lines (`windows`) and as many more of `candidates` (wordWindowCandidates) as it takes to reach 90% of the seconds asked for: the
// choruses and the loud parts first, spread over the song (a first round keeps the middles of the windows apart), never overlapping and with room for a unit
// between two windows, within the limit of the units.
function addWordWindows({ windows, candidates, settings, duration }) {
  const target = (settings.lipsyncSecondsPerMinute * duration) / 60;
  const cap = Math.max(0, Math.floor((settings.maxUnits - 1) / 2));
  const length = (list) => list.reduce((sum, item) => sum + item.end - item.start, 0);
  const picked = windows.slice();
  const count = Math.max(picked.length + 1, Math.round(target / 6.5));
  const middle = (item) => (item.start + item.end) / 2;
  const free = (candidate, spacing) =>
    picked.every((other) => candidate.start >= other.end + WINDOW_SPACING - 1e-9 || candidate.end <= other.start - WINDOW_SPACING + 1e-9) &&
    candidate.start >= (candidate.start < 1e-6 ? 0 : WINDOW_SPACING) - 1e-9 &&
    (duration - candidate.end < 1e-6 || duration - candidate.end >= WINDOW_SPACING - 1e-9) &&
    picked.every((other) => Math.abs(middle(candidate) - middle(other)) >= spacing);
  const ordered = candidates.slice().sort((a, b) => b.score - a.score || a.start - b.start);
  for (const spacing of [duration / (2 * count), 0]) {
    for (const candidate of ordered) {
      if (picked.length >= cap || length(picked) >= 0.9 * target) break;
      if (free(candidate, spacing)) picked.push(candidate);
    }
  }
  return picked.sort((a, b) => a.start - b.start);
}

// Guest answers keep their own voice even when they are too short for the audio model: the node pads their audio, while the film keeps the actual
// duration. Every timing word is a blocker, including words omitted by line alignment. Runs stop at any lead word. A long run takes the longest prefix
// ending at a word gap of WORD_GAP_MIN; the rest is considered as another window. Lead windows are never moved to make room for the guest.
function addGuestWindows({ windows, lines, timing, snaps, sections, kinds, analysis, settings }) {
  const duration = analysis.duration;
  const guestWords = lines.filter((line) => line.voice === 'choir').flatMap((line) => line.words.map((word) => ({ ...word, line: line.index, guest: true })));
  const seq = lines.filter((line) => line.voice !== 'choir').flatMap((line) => line.words.map((word) => ({ ...word, guest: false })));
  seq.push(...guestWords);
  for (const word of timing.words || []) {
    if (!finite(word.start) || !finite(word.end)) continue;
    // Aligned words occur twice. A timing-only word is lead unless it is wholly inside an aligned guest word.
    if (seq.some((other) => word.start >= other.start - 1e-6 && word.end <= other.end + 1e-6)) continue;
    seq.push({ ...word, guest: false });
  }
  seq.sort((a, b) => a.start - b.start || a.end - b.end);
  const runs = [];
  for (const word of seq) {
    if (!word.guest) continue;
    const previous = runs[runs.length - 1];
    const last = previous && previous[previous.length - 1];
    if (last && !seq.some((other) => !other.guest && other.end > last.end && other.start < word.start)) previous.push(word);
    else runs.push([word]);
  }
  const candidates = [];
  const inside = (time) => seq.some((word) => time > word.start + 1e-6 && time < word.end - 1e-6);
  const empty = (from, to) => !seq.some((word) => word.end > from + 1e-6 && word.start < to - 1e-6);
  for (const run of runs) {
    for (let first = 0; first < run.length;) {
      const word = run[first];
      const before = Math.max(0, ...seq.filter((other) => other.end <= word.start).map((other) => other.end));
      const low = Math.max(0, before, word.start - 0.5);
      const startSnap = pickSnap(snaps, word.start - 0.5, 1, low, word.start);
      let start = startSnap ? startSnap.t : low;
      let last = first;
      for (let at = first; at < run.length && run[at].end - start <= WINDOW_MAX_LONG; at += 1) {
        if (at === run.length - 1 || run[at + 1].start - run[at].end >= WORD_GAP_MIN) last = at;
      }
      const tail = run[last];
      const next = Math.min(duration, ...seq.filter((other) => other.start >= tail.end).map((other) => other.start));
      const endHigh = Math.min(next, start + WINDOW_MAX_LONG);
      const endLow = Math.min(endHigh, tail.end + TAIL_MIN);
      const endSnap = pickSnap(snaps, endLow, 1, endLow, endHigh);
      let end = endSnap ? endSnap.t : endLow;
      if (end - start < GUEST_WINDOW_MIN) {
        end = Math.min(endHigh, start + GUEST_WINDOW_MIN);
        start = Math.max(before, end - GUEST_WINDOW_MIN);
      }
      // Adjacent pieces of one long guest run meet at the same word gap, rather than competing for an impossible story unit between them.
      const previous = candidates[candidates.length - 1];
      if (previous && previous.end <= word.start && start < previous.end && empty(start, previous.end)) start = previous.end;
      // A narrow gap cannot hold its own unit. Abut the neighbour only when no word would be swallowed by stretching the guest window.
      for (const other of [{ end: 0 }, ...windows, ...candidates]) {
        if (start >= other.end - 1e-6 && start - other.end < WINDOW_SPACING && empty(other.end, start)) start = other.end;
      }
      for (const other of [...windows, { start: duration }]) {
        if (end <= other.start + 1e-6 && other.start - end < WINDOW_SPACING && empty(end, other.start)) end = other.start;
      }
      start = round3(start);
      end = round3(end);
      const length = end - start;
      if (length >= GUEST_WINDOW_MIN - 1e-6 && length <= WINDOW_MAX_LONG + 1e-6 && !inside(start) && !inside(end) &&
          !seq.some((other) => !other.guest && other.end > start + 1e-6 && other.start < end - 1e-6) &&
          distanceBetween(start) && distanceBetween(duration - end) && windows.every((other) =>
            (start >= other.end - 1e-6 && distanceBetween(start - other.end)) || (end <= other.start + 1e-6 && distanceBetween(other.start - end)))) {
        const kind = kinds[sectionIndexAt(sections, (start + end) / 2)];
        candidates.push({ start, end, voice: 'guest', score: planLib.energyBetween(analysis.energy, start, end) + (kind === 'chorus' || kind === 'drop' ? 0.25 : 0) });
      }
      first = last + 1;
    }
  }
  const picked = windows.slice();
  const cap = Math.max(0, Math.floor((settings.maxUnits - 1) / 2));
  if (settings.lipsyncSecondsPerMinute > 0) for (const candidate of candidates.sort((a, b) => b.score - a.score || a.start - b.start)) {
    if (picked.length >= cap) break;
    if (picked.every((other) => (candidate.start >= other.end - 1e-6 && distanceBetween(candidate.start - other.end)) || (candidate.end <= other.start + 1e-6 && distanceBetween(other.start - candidate.end)))) picked.push(candidate);
  }
  return picked.sort((a, b) => a.start - b.start);
}

// Coverage is by complete words across any number of guest windows: a split run can cover one long line with more than one sung unit.
const guestLineCovered = (line, windows) => line.words.every((word) => windows.some((window) => (window.voice === 'guest' || window.voice === 'duet') && word.start >= window.start - 1e-6 && word.end <= window.end + 1e-6));

const distanceBetween = (gap) => Math.abs(gap) < 1e-6 || gap >= WINDOW_SPACING - 1e-6;

// How many cuts a sung window gets: one for a short guest answer under 2.2 s, otherwise the existing 2 / 3 / 4 punch-ins.
const windowCutCount = (length) => (length < 2.2 ? 1 : length < 6.2 ? 2 : length < 9 ? 3 : 4);

// The cuts inside a window: 2 to 4 punch-ins on the beats (1.0 / 1.35 / 1.0 / 1.35, windowCutCount). `hook`: the window is the first unit, its first cut is at
// most 1.5 s long.
const MIN_CUT = 0.9;
const HOOK_MAX_CUT = 1.5;
const HOOK_MIN_CUT = 0.6;
const PUNCH_IN = 1.35;
const PUNCH_IN_STILL = 1.3;

function windowCuts(window, snaps, hook) {
  const length = window.end - window.start;
  const count = windowCutCount(length);
  if (count === 1) return [{ start: window.start, end: window.end, zoom: 1 }];
  const ideals = [];
  if (hook) {
    ideals.push(window.start + 1.35);
    for (let index = 1; index < count - 1; index += 1) ideals.push(window.start + 1.35 + (index * (length - 1.35)) / (count - 1));
  } else {
    for (let index = 1; index < count; index += 1) ideals.push(window.start + (index * length) / count);
  }
  const inner = [];
  let previous = window.start;
  for (const [position, ideal] of ideals.entries()) {
    const from = position === 0 && hook ? window.start + HOOK_MIN_CUT : previous + 1.2;
    const to = position === 0 && hook ? Math.min(window.start + HOOK_MAX_CUT, window.end - (window.voice ? MIN_CUT : 0)) : window.end - 1.2;
    const point = pickSnap(snaps, ideal, 0.45 * (length / count), from, to) || pickSnap(snaps, ideal, length, from, to);
    if (!point) continue;
    inner.push(point.t);
    previous = point.t;
  }
  const edges = [window.start, ...inner, window.end];
  const zooms = edges.length > 4 ? [1, PUNCH_IN, 1, PUNCH_IN] : [1, PUNCH_IN, 1];
  return edges.slice(0, -1).map((start, index) => ({ start, end: edges[index + 1], zoom: edges.length === 2 ? 1 : Math.min(window.voice === 'duet' ? 1.15 : PUNCH_IN, zooms[index % zooms.length]) }));
}

/* ---------- the cuts between the windows ---------- */

// How many cuts a stretch of `length` seconds gets: by the mean length of a cut, at most `maxCut` long each and at least MIN_CUT.
function cutCount(length, mean, maxCut) {
  const most = Math.max(1, Math.floor(length / MIN_CUT));
  const wanted = Math.max(Math.round(length / mean), Math.ceil(length / maxCut - 1e-9));
  return Math.max(1, Math.min(wanted, most));
}

// The cuts of a stretch [from, to]: `count` of about the same length, each cut on the place that is nearest to its ideal time (beat, first beat of a bar, strong
// hit); a cut that is longer than `maxCut` is cut again. `hook`: the first cut is at most 1.5 s long.
function fillStretch({ from, to, count, snaps, maxCut, hook }) {
  const length = to - from;
  const points = [];
  let previous = from;
  if (hook && length > HOOK_MAX_CUT + MIN_CUT) {
    const first = pickSnap(snaps, from + 1.2, 0.6, from + HOOK_MIN_CUT, from + HOOK_MAX_CUT);
    if (first) {
      points.push(first.t);
      previous = first.t;
    }
  }
  const remaining = Math.max(1, count - points.length);
  const step = (to - previous) / remaining;
  for (let index = 1; index < remaining; index += 1) {
    const ideal = previous + step * index;
    const point = pickSnap(snaps, ideal, Math.max(0.3, 0.45 * step), (points.length ? points[points.length - 1] : from) + MIN_CUT, to - MIN_CUT);
    if (point) points.push(point.t);
  }
  // no cut longer than maxCut
  let edges = [from, ...points, to];
  for (let guard = 0; guard < 40; guard += 1) {
    const at = edges.findIndex((edge, index) => index + 1 < edges.length && edges[index + 1] - edge > maxCut + 1e-9);
    if (at < 0) break;
    const a = edges[at];
    const b = edges[at + 1];
    const point = pickSnap(snaps, (a + b) / 2, (b - a) / 2 - MIN_CUT, a + MIN_CUT, b - MIN_CUT);
    if (!point) break;
    edges = [...edges.slice(0, at + 1), point.t, ...edges.slice(at + 1)];
  }
  return edges.slice(0, -1).map((start, index) => ({ start, end: edges[index + 1], zoom: 1 }));
}

/* ---------- the units ---------- */

// Takes the cuts of a piece two by two where there would be too many units: `needed` pairs of neighbours (in one piece: not across a window or a change of chapter)
// that are together at most `limit` long (a clip is `clip_seconds` long), the shortest pairs first. The first cut of the film stays alone (the hook). Returns the
// indexes of the first cut of every pair, or null when there are not enough pairs.
function choosePairs(items, needed, limit) {
  if (needed <= 0) return [];
  const candidates = [];
  for (let index = 0; index + 1 < items.length; index += 1) {
    const a = items[index];
    const b = items[index + 1];
    if (!a.piece && a.piece !== 0) continue;
    if (a.piece !== b.piece || a.lock || b.lock) continue;
    const length = b.end - a.start;
    if (length <= limit + 1e-9) candidates.push({ index, length });
  }
  candidates.sort((x, y) => x.length - y.length || x.index - y.index);
  const used = new Set();
  const pairs = [];
  for (const candidate of candidates) {
    if (used.has(candidate.index) || used.has(candidate.index + 1)) continue;
    used.add(candidate.index);
    used.add(candidate.index + 1);
    pairs.push(candidate.index);
    if (pairs.length >= needed) break;
  }
  return pairs.length >= needed ? pairs : null;
}

// The units for a target number of cuts: the windows of the singer and the pieces between them (and between the changes of chapter) cut into cuts on the beats; when
// the units are more than `maxUnits` allows, neighbouring cuts share a unit. Returns { units, scale }, or { needed } (how many units there are at the least) when the units
// cannot be fitted.
//   windows    [{ start, end }] in order
//   cutsAt     the times at which a chapter begins and a cut is made (on a beat, outside the windows)
function layOutUnits({ windows, cutsAt, kinds, sections, snaps, settings, duration, targetCuts }) {
  // the intervals of the film: the windows, and the pieces in between cut at the changes of chapter
  const boundaries = [0, duration];
  for (const window of windows) boundaries.push(window.start, window.end);
  for (const at of cutsAt) boundaries.push(at);
  const times = [...new Set(boundaries.map(keyOf))].sort((a, b) => a - b).map((key) => key / 1000);
  const intervals = [];
  for (let index = 0; index + 1 < times.length; index += 1) {
    const from = times[index];
    const to = times[index + 1];
    const window = windows.find((item) => Math.abs(item.start - from) < 1e-6 && Math.abs(item.end - to) < 1e-6);
    intervals.push(window ? { window, from, to } : { from, to });
  }
  const kindAt = (time) => kinds[sectionIndexAt(sections, time)];
  const meanAt = (interval, scale) => CUT_SECONDS[kindAt((interval.from + interval.to) / 2)] * scale;
  const windowCutTotal = windows.reduce((sum, window) => sum + windowCutCount(window.end - window.start), 0);
  const total = (scale) => windowCutTotal + intervals.reduce((sum, interval) => (interval.window ? sum : sum + cutCount(interval.to - interval.from, meanAt(interval, scale), settings.clipSeconds)), 0);
  // the scale of the mean lengths of the Stilblatt that gives the number of cuts that is asked for (the larger one when two are as near)
  let scale = 1;
  let gap = Infinity;
  for (let candidate = 0.3; candidate <= 6; candidate += 0.02) {
    const difference = Math.abs(total(candidate) - targetCuts);
    if (difference < gap - 1e-9 || (Math.abs(difference - gap) <= 1e-9 && candidate > scale)) {
      gap = difference;
      scale = candidate;
    }
  }
  const items = [];
  intervals.forEach((interval, index) => {
    if (interval.window) {
      items.push({ type: 'window', window: interval.window, start: interval.from, end: interval.to, hook: index === 0 && interval.from < 0.001 });
      return;
    }
    const hook = index === 0;
    const cuts = fillStretch({ from: interval.from, to: interval.to, count: cutCount(interval.to - interval.from, meanAt(interval, scale), settings.clipSeconds), snaps, maxCut: settings.clipSeconds, hook });
    cuts.forEach((cut, position) => items.push({ type: 'cut', start: cut.start, end: cut.end, piece: index, lock: hook && position === 0 }));
  });
  const pairs = choosePairs(items, items.length - settings.maxUnits, settings.clipSeconds);
  if (pairs === null) return { needed: items.length };
  const paired = new Set(pairs);
  const units = [];
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    if (item.type === 'window') {
      units.push({ kind: 'performance', ...(item.window.voice ? { voice: item.window.voice } : {}), start: item.start, end: item.end, cuts: windowCuts(item.window, item.window.safeSnaps || snaps, item.hook) });
    } else if (paired.has(index)) {
      const next = items[index + 1];
      units.push({ kind: 'still', start: item.start, end: next.end, cuts: [{ start: item.start, end: item.end, zoom: 1 }, { start: next.start, end: next.end, zoom: PUNCH_IN_STILL }] });
      index += 1;
    } else {
      units.push({ kind: 'still', start: item.start, end: item.end, cuts: [{ start: item.start, end: item.end, zoom: 1 }] });
    }
  }
  return { units, scale };
}

// Which of the units that the singer does not sing are clips of the video model (`motion_share` of them): the longest ones first and the loudest, since a clip
// costs the same whatever part of it is used. The first unit (the portrait of the hook) stays a still, unless the share is 1: then every unit moves. A unit on a
// line of a choir (`choir`: the indexes of those lines, WP48) is always a clip: the figure does not sing there, others do or she listens, so the picture moves; it
// counts towards the share.
function chooseStories(units, share, choir = new Set()) {
  let made = 0;
  for (const unit of units) {
    if (unit.kind === 'performance' || !unit.lines.some((index) => choir.has(index))) continue;
    unit.kind = 'story';
    made += 1;
  }
  const open = units.filter((unit) => unit.kind !== 'performance' && (unit.index > 0 || share >= 1));
  const count = Math.min(open.length, Math.round(share * units.filter((unit) => unit.kind !== 'performance').length));
  if (count <= 0) return;
  const ranked = open.slice().sort((a, b) => b.end - b.start + 1.5 * b.energy - (a.end - a.start + 1.5 * a.energy) || a.index - b.index);
  // not three clips of the video model in a row (a rhythm of picture, picture, clip): the first round skips a unit that would make a run of three
  for (const strict of [true, false]) {
    for (const unit of ranked) {
      if (made >= count) return;
      if (unit.kind === 'story') continue;
      const before = units[unit.index - 1];
      const beforeThat = units[unit.index - 2];
      const after = units[unit.index + 1];
      const afterThat = units[unit.index + 2];
      const run = (a, b) => a && b && a.kind === 'story' && b.kind === 'story';
      if (strict && (run(before, beforeThat) || run(before, after) || run(after, afterThat))) continue;
      unit.kind = 'story';
      made += 1;
    }
  }
}

/* ---------- transitions and drops ---------- */

const GLITCH_HIT = 0.8;

// The transition at the start of every cut: `flash` at a chapter that starts with a jump in the loudness, `wipe` at some other changes of chapter, `glitch` on a cut that
// lies on a strong hit, else `cut`. At most every fourth cut is not a hard cut (the changes of chapter first, then the hardest hits).
function chooseTransitions({ cuts, sections, snaps, analysis }) {
  const transitions = cuts.map(() => 'cut');
  const budget = Math.floor(cuts.length / 4);
  if (budget < 1) return transitions;
  const candidates = [];
  let wipes = 0;
  cuts.forEach((cut, index) => {
    if (index === 0) return;
    const section = sections.find((item) => item.index > 0 && Math.abs(item.start - cut.start) <= 0.6 && item.cut);
    if (section) {
      const before = planLib.energyBetween(analysis.energy, Math.max(0, cut.start - 4), cut.start);
      const after = planLib.energyBetween(analysis.energy, cut.start, cut.start + 4);
      if (after - before >= 0.12) candidates.push({ index, kind: 'flash', rank: 0 });
      else {
        wipes += 1;
        if (wipes % 2 === 1) candidates.push({ index, kind: 'wipe', rank: 1 });
      }
      return;
    }
    const point = snaps.find((item) => Math.abs(item.t - cut.start) < 1e-6);
    if (point && point.strength >= GLITCH_HIT) candidates.push({ index, kind: 'glitch', rank: 2 - point.strength });
  });
  candidates.sort((a, b) => a.rank - b.rank || a.index - b.index);
  for (const candidate of candidates.slice(0, budget)) transitions[candidate.index] = candidate.kind;
  return transitions;
}

// The drops: the strongest jumps of the loudness (the mean of the next 4 s against the 4 s before), at most 3, 20 s apart, on the first beat of a bar.
function findDrops(analysis, grid, sections, kinds) {
  const energy = analysis.energy;
  const found = [];
  for (let second = 6; second + 4 <= energy.length && second < analysis.duration - 2; second += 1) {
    const before = planLib.energyBetween(energy, second - 4, second);
    const after = planLib.energyBetween(energy, second, second + 4);
    if (after - before >= 0.15) found.push({ at: second, rise: after - before });
  }
  sections.forEach((section) => {
    if (kinds[section.index] === 'drop' && section.start >= 6) found.push({ at: section.start, rise: 1 });
  });
  found.sort((a, b) => b.rise - a.rise || a.at - b.at);
  const drops = [];
  for (const candidate of found) {
    if (drops.length >= 3) break;
    const down = grid.downbeats.filter((time) => Math.abs(time - candidate.at) <= 1.5).sort((a, b) => Math.abs(a - candidate.at) - Math.abs(b - candidate.at))[0];
    const at = round3(down === undefined ? candidate.at : down);
    if (at < 6 || at > analysis.duration - 1 || drops.some((other) => Math.abs(other - at) < 20)) continue;
    drops.push(at);
  }
  return drops.sort((a, b) => a - b);
}

/* ---------- the grid ---------- */

// The film cut on the beats, without a language model. Returns
//   { duration, bpm, settings, sections, kinds, lines, units, cuts, drops, music, warnings, stats }
//   sections  the chapters [{ index, name, kind, start, end, energy, cut }] (`cut`: the chapter begins at a cut)
//   lines     the lyric lines with their words [{ index, text, start, end, words, section }]
//   units     [{ index, kind: 'performance'|'story'|'still', start, end, section, energy, lines: [index], cuts: [{ start, end, zoom, transition }], windowSeconds }]
//   cuts      all cuts in order, with the number of their unit: [{ start, end, unit, zoom, transition }]
//   music     { bpm, beats, downbeats, hits, energy } for graphics v1
//   warnings  codes: NO_WINDOWS (no stretch of lines long enough for the lip sync), FEWER_CUTS (the units do not allow so many cuts), OFF_BEAT_WINDOWS,
//             NO_LINES (WP48: the timing has no sung line, an instrumental song or no words recognised: the film has no sung unit and no graphics for lines)
//   voices    (WP48, only where the timing says it) how the lines of a choir were found: { source: 'marks' | 'detect' | 'none', model?, reason? }
// A line of a choir (voice 'choir', WP48) gets no window and its units are clips of the video model. Throws MUSICVIDEO_ANALYSIS_INVALID (no usable analysis) and
// HUDPLAN_NO_LINES (no timing that can be read).
function planGrid(analysisInput, timingInput, options = {}) {
  const analysis = planLib.parseAnalysis(analysisInput);
  if (!analysis) throw Object.assign(new Error('The analysis of the song is missing or unreadable'), { code: 'MUSICVIDEO_ANALYSIS_INVALID' });
  const beatGrid = planLib.parseBeatGrid(analysisInput);
  const settings = normalizeSettings(options);
  const duration = analysis.duration;
  const warnings = [];
  const sections = chapterSections(analysis);
  const kinds = sectionKinds(sections);
  const timing = readTiming(timingInput);
  if (!timing) throw Object.assign(new Error('The timing is missing or unreadable: connect the times of "Lyrics timing"'), { code: 'HUDPLAN_NO_LINES' });
  const lines = readLyrics(timing, duration, sections);
  if (!lines.length) warnings.push('NO_LINES');
  const snaps = snapPoints(analysis, beatGrid);

  const duetActive = options.guest && options.duetScenes === 'auto';
  const duets = duetActive ? duetWindows({ lines, timing, snaps, sections, kinds, analysis, settings }) : [];
  const duetSeconds = duets.reduce((sum, window) => sum + window.end - window.start, 0);
  const soloSettings = duets.length ? { ...settings, lipsyncSecondsPerMinute: Math.max(0, settings.lipsyncSecondsPerMinute - duetSeconds * 60 / duration), maxUnits: Math.max(1, settings.maxUnits - duets.length * 2) } : settings;
  const available = (list) => duets.length ? list.filter((window) => windowFree(window, duets)) : list;

  // 1. the windows of the singer
  let candidates = available(windowCandidates({ lines, snaps, sections, kinds, analysis, relaxed: false }));
  let windows = chooseWindows({ candidates, settings: soloSettings, duration });
  if (settings.lipsyncSecondsPerMinute > 0 && windows.length < Math.min(2, Math.round((settings.lipsyncSecondsPerMinute * duration) / 60 / 6.2))) {
    // the lines are so close that no beat falls into the gaps: a window may end in a gap without one
    const relaxed = chooseWindows({ candidates: available(windowCandidates({ lines, snaps, sections, kinds, analysis, relaxed: true })), settings: soloSettings, duration });
    if (relaxed.length > windows.length) {
      windows = relaxed;
      warnings.push('OFF_BEAT_WINDOWS');
    }
  }
  // WP52a: too few seconds from whole lines (a dense song): more windows from the gaps between two words
  const lipsyncTarget = (soloSettings.lipsyncSecondsPerMinute * duration) / 60;
  const sungSeconds = (list) => list.reduce((sum, window) => sum + window.end - window.start, 0);
  if (lipsyncTarget > 0 && lines.length && sungSeconds(windows) < WINDOW_GOAL * lipsyncTarget) {
    const blockers = [...(timing.words || []).filter((word) => word && Number.isFinite(word.start) && Number.isFinite(word.end)), ...lines.flatMap((line) => line.words)];
    const more = addWordWindows({ windows, candidates: available(wordWindowCandidates({ lines, blockers, snaps, sections, kinds, analysis })), settings: soloSettings, duration });
    if (sungSeconds(more) > sungSeconds(windows) + 1e-6) {
      windows = more;
      warnings.push('WORD_WINDOWS');
    }
  }
  if (duetActive) {
    const target = settings.lipsyncSecondsPerMinute * duration / 60;
    let seconds = duetSeconds;
    windows = windows.filter((window) => {
      if (seconds + window.end - window.start > target + 1e-6) return false;
      seconds += window.end - window.start;
      return true;
    });
    windows.push(...duets);
  }
  if (!options.guest && settings.lipsyncSecondsPerMinute > 0 && !windows.length && lines.length) warnings.push('NO_WINDOWS');
  if (options.guest) {
    const beforeGuest = windows;
    windows = addGuestWindows({ windows, lines, timing, snaps, sections, kinds, analysis, settings });
    if (duetActive) {
      let seconds = sungSeconds(beforeGuest);
      windows = windows.filter((window) => {
        if (beforeGuest.includes(window)) return true;
        if (seconds + window.end - window.start > settings.lipsyncSecondsPerMinute * duration / 60 + 1e-6) return false;
        seconds += window.end - window.start;
        return true;
      });
    }
    if (!lines.some((line) => line.voice === 'choir')) warnings.push('NO_GUEST_LINES');
  }
  windows.sort((a, b) => a.start - b.start);

  // 2. the chapters that begin at a cut: on a beat or a hit within 0.6 s, outside the windows, 1.2 s from every other cut
  const fixed = [0, duration, ...windows.flatMap((window) => [window.start, window.end])];
  const cutsAt = [];
  for (const section of sections.slice(1)) {
    const point = pickSnap(snaps, section.start, 0.6, 0, duration);
    if (!point) continue;
    const insideWindow = windows.some((window) => point.t > window.start - 0.05 && point.t < window.end + 0.05);
    if (insideWindow || [...fixed, ...cutsAt].some((other) => Math.abs(other - point.t) < 1.2)) continue;
    cutsAt.push(point.t);
    section.start = point.t;
    section.cut = true;
  }
  sections.forEach((section, index) => {
    section.end = index + 1 < sections.length ? sections[index + 1].start : duration;
    section.kind = kinds[index];
    section.cut = Boolean(section.cut);
  });

  // 3. the units: for as many cuts as asked for; when the units are too many for the limit, fewer cuts
  const requested = Math.max(1, Math.round((duration * settings.cutsPerMinute) / 60));
  let target = requested;
  let laid = null;
  let sufficient = Infinity;
  for (let attempt = 0; attempt < 14 && !(laid && laid.units); attempt += 1) {
    laid = layOutUnits({ windows, cutsAt, kinds, sections, snaps, settings, duration, targetCuts: target });
    if (!laid.units) {
      const expanded = layOutUnits({ windows, cutsAt, kinds, sections, snaps, settings: { ...settings, maxUnits: MAX_UNITS }, duration, targetCuts: target });
      sufficient = Math.min(sufficient, expanded.units ? expanded.units.length : expanded.needed);
      target = Math.max(1, Math.floor(target * 0.92));
    }
  }
  if (!laid.units && options.guest) {
    const guests = windows.filter((window) => window.voice === 'guest').sort((a, b) => a.score - b.score || (a.end - a.start) - (b.end - b.start));
    for (const guest of guests) {
      windows = windows.filter((window) => window !== guest);
      target = requested;
      for (let attempt = 0; attempt < 14; attempt += 1) {
        laid = layOutUnits({ windows, cutsAt, kinds, sections, snaps, settings, duration, targetCuts: target });
        if (laid.units) break;
        target = Math.max(1, Math.floor(target * 0.92));
      }
      if (laid.units) break;
    }
  }
  if (!laid.units && duetActive) {
    for (const duet of windows.filter((window) => window.voice === 'duet').sort((a, b) => a.score - b.score || a.start - b.start)) {
      windows = windows.filter((window) => window !== duet);
      target = requested;
      for (let attempt = 0; attempt < 14; attempt += 1) {
        laid = layOutUnits({ windows, cutsAt, kinds, sections, snaps, settings, duration, targetCuts: target });
        if (laid.units) break;
        target = Math.max(1, Math.floor(target * 0.92));
      }
      if (laid.units) break;
    }
  }
  if (duetActive && lines.some((line) => line.voice === 'choir') && !windows.some((window) => window.voice === 'duet')) warnings.push('NO_DUET_WINDOWS');
  if (options.guest && lines.some((line) => line.voice === 'choir') && !windows.some((window) => window.voice === 'guest' || window.voice === 'duet')) warnings.push('NO_GUEST_WINDOWS');
  if (options.guest && settings.lipsyncSecondsPerMinute > 0 && !windows.length && lines.length) warnings.push('NO_WINDOWS');
  if (!laid.units) {
    laid.needed = sufficient;
    // every unit that is not sung is at most one clip long: a long song needs more units than allowed (`needed` is a sufficient limit from the tried layouts)
    throw Object.assign(new Error(`The song is ${Math.round(duration)} s long: with units of at most ${settings.clipSeconds} s a limit of ${laid.needed} units is sufficient, but at most ${settings.maxUnits} are allowed. ${laid.needed <= MAX_UNITS ? `Set maximum units to at least ${laid.needed}, or increase the clip length, or use a shorter song` : `Increase the clip length or use a shorter song (maximum ${MAX_UNITS} units)`}`), {
      code: 'HUDPLAN_TOO_LONG',
      data: { seconds: Math.round(duration), units: settings.maxUnits, clip: settings.clipSeconds, needed: laid.needed, limit: MAX_UNITS }
    });
  }
  const units = laid.units;
  if (target < requested) warnings.push('FEWER_CUTS');

  // 4. what every unit knows: its chapter, its loudness, its lines; which units are clips of the video model
  units.forEach((unit, index) => {
    unit.index = index;
    unit.duration = round3(unit.end - unit.start);
    unit.section = sectionIndexAt(sections, (unit.start + unit.end) / 2);
    unit.energy = round3(planLib.energyBetween(analysis.energy, unit.start, unit.end));
    unit.lines = lines
      .filter((line) => Math.min(unit.end, lastWordEnd(line)) - Math.max(unit.start, firstWordStart(line)) >= 0.3 || ((unit.voice === 'duet' || (unit.voice === 'guest' && line.voice === 'choir')) && line.words.some((word) => word.start >= unit.start - 1e-6 && word.end <= unit.end + 1e-6)))
      .map((line) => line.index);
  });
  // A line that already has guest lip sync must not turn a silent unit touching its envelope into a story clip. Coverage can span several windows.
  const storyLines = lines.filter((line) => line.voice === 'choir' && (!options.guest || !guestLineCovered(line, windows)));
  chooseStories(units, settings.motionShare, new Set(storyLines.map((line) => line.index)));
  let clip = { story: 0, performance: 0, still: 0, duet: 0 };
  for (const unit of units) unit.clip = clip[unit.voice === 'duet' ? 'duet' : unit.kind]++;

  // 5. the cuts in order, with their transitions
  const cuts = [];
  for (const unit of units) for (const cut of unit.cuts) cuts.push({ start: round3(cut.start), end: round3(cut.end), unit: unit.index, zoom: cut.zoom, transition: 'cut' });
  const transitions = chooseTransitions({ cuts, sections, snaps, analysis });
  cuts.forEach((cut, index) => {
    cut.transition = transitions[index];
  });
  let at = 0;
  for (const unit of units) {
    unit.cuts = cuts.slice(at, at + unit.cuts.length);
    at += unit.cuts.length;
  }

  const sung = units.filter((unit) => unit.kind === 'performance');
  return {
    duration,
    ...(options.guest ? { guest: true } : {}),
    ...(duetActive ? { duetScenes: 'auto' } : {}),
    bpm: analysis.bpm,
    settings,
    sections,
    kinds,
    lines,
    units,
    cuts,
    drops: findDrops(analysis, beatGrid, sections, kinds),
    music: {
      bpm: analysis.bpm || 120,
      beats: snaps.filter((point) => !point.offBeat).map((point) => point.t),
      downbeats: beatGrid.downbeats,
      hits: beatGrid.hits.map((hit) => ({ t: round3(hit.t), strength: round3(hit.strength) })),
      energy: analysis.energy.map((value) => round3(value))
    },
    warnings,
    ...(voicesOf(timing) ? { voices: voicesOf(timing) } : {}),
    stats: {
      cuts: cuts.length,
      cutsPerMinute: round2((cuts.length * 60) / duration),
      requestedCuts: requested,
      units: units.length,
      sung: sung.length,
      ...(options.guest ? { guestSung: sung.filter((unit) => unit.voice === 'guest').length, guestLipsyncSeconds: round2(sung.filter((unit) => unit.voice === 'guest').reduce((sum, unit) => sum + unit.duration, 0)) } : {}),
      ...(duetActive ? { duetSung: sung.filter((unit) => unit.voice === 'duet').length, duetLipsyncSeconds: round2(sung.filter((unit) => unit.voice === 'duet').reduce((sum, unit) => sum + unit.duration, 0)) } : {}),
      story: units.filter((unit) => unit.kind === 'story').length,
      still: units.filter((unit) => unit.kind === 'still').length,
      lipsyncSeconds: round2(sung.reduce((sum, unit) => sum + unit.duration, 0))
    }
  };
}

/* ---------- B-roll (WP52a) ---------- */

// The owner, 2026-10-10: "every cut is just her; there is no B-roll that fits what is sung, explosions and so on". A part of the units that are not sung shows the
// image of the line without the figure (B-roll): `broll_share` of them (DEFAULT_BROLL_SHARE), the model chooses them from the suggestion of the code and the
// answer is checked against BROLL_SLACK (readAnswer). Unit 0 (the hook) and every sung unit show the figure; never more than BROLL_RUN_MAX units without her in a row.
const DEFAULT_BROLL_SHARE = 0.35;
const BROLL_SHARE_RANGE = Object.freeze([0, 0.6]);
const BROLL_RUN_MAX = 3;
// the answer may have this much less or more B-roll than asked for (35%: 25% to 50% of the units that are not sung)
const BROLL_SLACK = Object.freeze({ below: 0.1, above: 0.15 });

const brollShareOf = (value) => {
  const number = Number(value);
  return Number.isFinite(number) ? clamp(number, BROLL_SHARE_RANGE[0], BROLL_SHARE_RANGE[1]) : DEFAULT_BROLL_SHARE;
};

// The units that may be B-roll: neither sung nor the hook.
const brollOpen = (grid) => grid.units.filter((unit) => unit.kind !== 'performance' && unit.index > 0);

// How many units without the figure an answer may have: { min, max, wanted } of `open` units.
function brollRange(open, share) {
  if (!(share > 0) || !open) return { min: 0, max: 0, wanted: 0 };
  return {
    min: Math.floor(Math.max(0, share - BROLL_SLACK.below) * open + 1e-9),
    max: Math.ceil(Math.min(1, share + BROLL_SLACK.above) * open - 1e-9),
    wanted: Math.round(share * open)
  };
}

// The units the code suggests for B-roll (a Set of indexes): `share` of the open units, the drops, the cuts with a flash, wipe or glitch (a strong hit) and the
// choruses first, then the loud ones; spread over the song (first one in a row and a fair part per chapter, then two, then BROLL_RUN_MAX in a row).
function suggestBroll(grid, share = DEFAULT_BROLL_SHARE) {
  const open = brollOpen(grid);
  const count = brollRange(open.length, brollShareOf(share)).wanted;
  const picked = new Set();
  if (count <= 0) return picked;
  const hard = new Set(grid.cuts.filter((cut, at) => at > 0 && cut.transition !== 'cut').map((cut) => cut.unit));
  const score = (unit) =>
    unit.energy +
    (grid.drops.some((time) => time >= unit.start - 0.5 && time < unit.end) ? 0.6 : 0) +
    (hard.has(unit.index) ? 0.3 : 0) +
    (['chorus', 'drop'].includes(grid.sections[unit.section].kind) ? 0.25 : 0) +
    (unit.lines.length ? 0.1 : 0);
  const ranked = open.slice().sort((a, b) => score(b) - score(a) || a.index - b.index);
  const run = (index) => {
    let length = 1;
    for (let at = index - 1; picked.has(at); at -= 1) length += 1;
    for (let at = index + 1; picked.has(at); at += 1) length += 1;
    return length;
  };
  const inChapter = (section) => open.filter((unit) => unit.section === section).length;
  const taken = (section) => [...picked].filter((index) => grid.units[index].section === section).length;
  // spread first: the best unit of every stretch of the song (a third of the count, in equal stretches of the open units), so that B-roll does not gather in the
  // loud second half (a real song with a long quiet first part got none in its first minute)
  const stretches = Math.max(1, Math.round(count / 3));
  for (let part = 0; part < stretches && picked.size < count; part += 1) {
    const stretch = open.slice(Math.floor((part * open.length) / stretches), Math.floor(((part + 1) * open.length) / stretches));
    const best = ranked.find((unit) => stretch.includes(unit) && run(unit.index) <= 1);
    if (best) picked.add(best.index);
  }
  for (const [limit, fair] of [[1, true], [2, true], [BROLL_RUN_MAX, false]]) {
    for (const unit of ranked) {
      if (picked.size >= count) break;
      if (picked.has(unit.index) || run(unit.index) > limit) continue;
      if (fair && taken(unit.section) >= Math.ceil((count * inChapter(unit.section)) / open.length) + 1) continue;
      picked.add(unit.index);
    }
  }
  return picked;
}



/* ---------- the prompts ---------- */

// The texts of the brief for the planner. Only the {{...}} places are filled in (fill()); nothing else in these texts changes. (The brief shows the format of the rows of
// {{sections}}, {{lines}} and {{units}} in a note behind each placeholder: those notes are for the code, not for the model, and are not sent; sectionRows, lineRows and
// unitRows write exactly those rows, the units with their chapter at the end.)
const SYSTEM_TEMPLATE = `You are the director and motion designer of an AI pop music video: a photoreal AI singer, hard cuts on the beat, and on top of every shot a dense layer of graphics that explains each lyric line like an interface would. {{theme_block}} Your board decides whether the film is a banger or slop. Be specific, witty and concrete; never generic.

You receive the song (sections, lines with times, the units the code has already cut on the beat), the figure, the idea and the style. You answer with ONE JSON object and nothing else, in exactly the schema at the end.

THE FILM
- Write a treatment: one paragraph, what the film is about and why it is funny or moving. The lyrics carry the story; the pictures and graphics make every line land in one glance.
- Pick ONE through-line device: an on-screen counter that escalates across the film and pays off at the end (examples: "BREAKUP TEXTS DRAFTED 01 → 07 → 49 → 2,401", "HOURS AWAKE 18 → 36 → 72 → 410", "FOLLOWERS LOST ×12 → ×1,200 → ×980,000"). One value per chapter, always growing, the last one absurd.
- Name every chapter (one per song section) in 1 to 3 words, uppercase, like "LAST TRAIN", "NO SIGNAL", "LOUD AGAIN". Give each chapter one look for the figure (wardrobe), one set and one light, so chapters read as different worlds. Plant objects early that pay off later.
- Ticker: 8 to 12 short uppercase status lines that belong to this story and escalate ("UNREAD MESSAGES: 41", "COFFEE LEVEL 3%", "NEIGHBOURS AWAKE: ALL"). Each at most 40 characters.

THE HOOK
- Unit 0 is a close portrait of the figure with all identifying features; its display words state the premise. People meet the film muted in a feed and decide in a second: no black frame, no title card first.

THE PICTURES (one plate per unit)
- Write every plate prompt in this order: framing first (ECU, CU, MCU, MS, MWS, WS, FS, EWS or OTS, plus lens feel), then the placeholder [FIGURE] where the figure is (the code puts in her identity text: the full form for ECU to MS, the short form for MWS and wider; never describe her face, hair or age yourself), then the chapter look, the action with its end state, the place, the light, then "photographic film still, cinematic light, natural colour, film grain", and last "no text, no letters, no logos". A plate without the figure has no [FIGURE].
- Performance units (the figure sings): face and the whole mouth visible, facing the camera or slightly turned, nothing in front of the mouth (no microphone at the lips, no hands, no hair), an expression that fits the words. Vary the framing between ECU, CU and MCU.
- Story and still units with the figure: concrete sets and props that show the line (a laundromat at 3 a.m., a rooftop pool in the rain, a phone on a kitchen table, a karaoke booth, a city at night); the whole figure, a back view or the figure seen through glass counts, hands alone do not. Other people are described one by one (age, build, hair, clothes) and never resemble real public figures. Name objects precisely ("a small white electric robotaxi with a lidar dome", not "a car"); give exact counts ("exactly four engineers").
{{silent_rule}}
{{broll_rule}}
- Motion prompts (story units only): one sentence of story beat, the blocking at the start, ONE camera move with start, direction and end, the end state of the action, exact counts, and "No text, letters or logos." At most 60 words. A unit without the figure moves hard: an explosion, a flood, a fast camera move.
- Never: real people or celebrities, brand names or logos, text in the picture, a second copy of the figure, anyone who reads under 18, nudity, the word "young", violence against people or anyone hurt. Metaphors such as needle, vein, blood, poison or drugs are never shown literally: show them as light, data, threads, networks or screens.

THE GRAPHICS (the screen explains every line, densely)
- Every line gets one to three graphics that SHOW its meaning, one for each thing the line names (a number, a place, a time, an object, something someone says). A dense line ("Forty drafts to you, then my nerve gave out at three") gets three: a list of the drafts, a chart of the nerve, a running clock. A short sung hook gets one. Each graphic enters on its own naming word: give that word's index as its "key". Choose the type by what the words say:
  number → counter (int, percent, money, clock, fraction, multiplier), chart, progress, list
  claim or category → tag, stamp
  place or process → spec, blueprint, pin, list, chart
  speech or technology → terminal, chat, notification, voice
  time → clock, stopwatch
  correction → strike
  yes/no, on/off → toggle
- Use at least six different types in the film and never open three lines in a row with the same type. Graphics must look real (numbers, labels and interfaces that could exist), escalate across the film, and read on a phone in one glance. Numbers that appear twice are the same number.
- Close-ups leave room only beside the face: on ECU and CU units choose narrow graphics (counter, tag, stamp, toggle, progress, clock, stopwatch, notification, pin); wide ones (chart, spec, blueprint, terminal, list, chat, voice) belong on MS or wider units, or on units without the figure.
- You never set times, sizes or positions: the code shows each graphic from its key word until the screen needs the place, and keeps it off the face.
- A tag draws a line to the place on the figure its words name: give every tag a "target" (face, eyes, mouth, hair, hands, outfit, object or none), e.g. "LIP GLOSS ON" → mouth, "EYELINER 2 MM" → eyes, "NEW BOB" → hair. The line finds the face, the eyes, the mouth, the hair and the clothes; hands, an object and none get no line.
- Display words: most lines also get 1 to 4 rows of big words taken from the line (each row at most 14 characters). Use "condensed" (heavy, uppercase) for punchlines and the chorus, "serif" (italic, lower case) for soft or intimate lines, "around" (one word left and one word right of the head) for two-word hits on centred close-ups. Mark at most one row with "box": true (the accent box). Skip display words when the line is long and the graphic already says it.
- For every unit say where the figure stands ("subject": "left", "center" or "right") and how close the camera is ("framing"): the code keeps the graphics off the face with it.

LIMITS AND FORMAT
- All on-screen texts in {{hud_language}}, uppercase for HUD, tags, stamps and condensed rows. The lyrics themselves are never rewritten.
- Respect every length limit in the device catalogue below. No emoji.

DEVICE CATALOGUE
{{device_catalogue}}

ANSWER SCHEMA
{{answer_schema}}`;

const USER_TEMPLATE = `IDEA
{{brief}}

STYLE
{{style}}

FIGURE (identity text; the code puts it in for [FIGURE])
{{figure}}

SONG
duration {{duration}} s, about {{bpm}} BPM, lyrics language {{lyrics_language}}
sections:
{{sections}}

LINES (index, time, section, words with their index)
{{lines}}{{choir}}

UNITS (already cut on the beat by the code; one plate per unit{{units_note}})
{{units}}

Return the JSON object now.`;

// The schema the answer has to follow; answerSchema() adds the notes after it.
const ANSWER_SCHEMA = `{
  "treatment": "string, one paragraph",
  "hud": {
    "title": "string ≤ 22, uppercase, the device name, e.g. NIGHT SHIFT",
    "counter_label": "string ≤ 12, e.g. DRAFT",
    "counter_values": [1, 7, 49, 2401],
    "console": "string ≤ 40, e.g. NIGHT LOG · CLAUDIA CONSOLE",
    "figure": "string ≤ 16, the figure's name in uppercase",
    "instances_label": "string ≤ 12, e.g. LISTENERS",
    "instances_values": [12, 1200, 980000],
    "ticker": ["8 to 12 strings ≤ 40"]
  },
  "chapters": [ { "section": 0, "name": "≤ 18, uppercase", "look": "wardrobe of the figure", "set": "the place", "light": "the light" } ],
  "units": [ { "index": 0, "framing": "CU", "with_figure": true, "subject": "center", "plate": "full plate prompt with [FIGURE]", "motion": "motion prompt or empty for performance and still units" }, { "index": 5, "framing": "WS", "with_figure": false, "shows": "let the flood begin", "plate": "full plate prompt without the figure", "motion": "motion prompt" } ],
  "lines": [ { "index": 0, "key": 1, "display": { "style": "condensed", "rows": [ { "text": "DRAFTS", "size": "xl", "box": false } ] }, "graphics": [ { "key": 1, "type": "list", "title": "DRAFT LOG", "rows": ["D-0141 HEY ...... DELETED", "D-0142 HI ...... DELETED"] }, { "key": 6, "type": "chart", "title": "NERVE · LEVEL", "values": [12, 18, 31, 64], "marker": "SEND? 64%" }, { "key": 10, "type": "stopwatch", "label": "SLEEP CLOCK · RUNNING", "from": "03:12:43:00" } ] } ],
  "endcard": { "title": "≤ 32, uppercase", "lines": ["one or two lines ≤ 60"] }
}`;

// The sentence about the look of the film, by the style (the parameter `theme`).
const THEME_BLOCKS = Object.freeze({
  hud: `The look is the "HUD" style that is all over X right now: electric blue on photoreal footage, heavy condensed type, a busy interface frame with a ticker and a recording badge, RGB glitches on the hits.`,
  kuble: `The look is "Kuble": night-ink darkness, Kuble Blue light and one warm amber spark, bold geometric type, loud on the beat (blue light pulses, prism glitches, amber sparks) and clean in between. Build the picture world from white plaster and crystal sculptures, blue glow, warm amber sparkle, dark material surfaces and clean architecture with hard light; the figure and the story stay free. On-screen texts are precise and witty, never hype; "Kuble" names the look only and never appears on screen.`,
  camcorder: `The look is "Camcorder": consumer tape footage, plain white monospaced labels, a small red REC light, a battery and a fixed date stamp, running song timecode, fine grain and horizontal tape tracking. Use candid handheld framing, practical light and everyday locations. Keep the singing face clear; precise words and numbers explain the lyrics.`,
  news: `The look is "News": a cable-TV news broadcast with glossy layered red, white and black lower thirds, neon violet accents, a channel bug, breaking banner, LIVE song clock and a two-line ticker. Use studio desks, practical broadcast lighting, reporter locations and field coverage drawn from the lyrics. Keep the singing face and mouth free of the frame; place faces above the lower thirds and away from the top-right guest frame. Never invent news claims: the headlines are song lyrics or supplied text.`,
  zine: `The look is "Zine": a photocopied fanzine printed in two riso colours, fluorescent pink and blue, on warm paper. The film reads as a grey, hard photocopy under a blue halftone screen; words sit on torn paper slips, labels are rubber stamps, tape holds the corners, the second colour sits slightly off register. Build the picture world from bold simple shapes with strong contrast and clear silhouettes: copy shops, cutting mats, pinboards, stairwells, concrete, rooftops, hard daylight or a single lamp; avoid delicate colour moods, they are lost in the print. Keep the singing face clear; on-screen words are short, handmade and cheeky.`
});

// The template of the figure sheet (the text for the node that makes the portrait): the full form of the figure goes in.
const SHEET_TEMPLATE = `Character reference portrait for a music video, photographic film still: {{figure_full}}. Head and shoulders, facing the camera, neutral calm expression, mouth closed, plain mid-grey studio background, soft even key light from the front, natural colour, sharp focus on the eyes, 85 mm lens. Exactly one person. No text, no letters, no logos.`;
// With reference images (WP50): the images go to the model with the prompt (image.generate, input "images"). Without reference images SHEET_TEMPLATE stays as it
// was, byte for byte (the key of the sheet of a saved workflow must not change).
// - claudia (a figure of the app, lib/music-video-hud/figures.js): her face comes from the photographs, not from the words. The canon text was written for
//   Midjourney; with its "angular face, defined cheekbones and a strong jawline" next to the images Nano Banana still drew her gaunt and harder (live test of
//   2026-10-10: three prompts side by side, this one met the official images best), so the prompt names her and her age instead of quoting the canon, says that
//   the face is the one of the two photographs and the face sheet the same head, and lists what else the images fix (the bob with the bangs, the one streak, the
//   star clip, the microphone). The images of claudia.gallery are drawn sheets and film stills in other looks: the clothes and the light come from the text.
// - own (pictures on "figure_image"): the full form of the figure as before, and the face, the hair and every accessory from the pictures.
const SHEET_TAIL = 'Head and shoulders, facing the camera, neutral calm expression, mouth closed, a plain dark top, plain mid-grey studio background, soft even key light from the front, natural colour, sharp focus on the eyes, 85 mm lens. Exactly one person. No text, no letters, no logos.';
const SHEET_TEMPLATES_REFERENCES = Object.freeze({
  claudia:
    'Character reference portrait for a music video, photographic film still of Claudia by anabology, an adult woman in her late twenties. The attached images are official reference images of her. ' +
    'Her face is exactly the face in the two photographs, the same person: the shape of the face, the eyes, the brows, the nose, the full lips, the light freckles and the pale skin; the drawn face sheet shows the same head from six angles. ' +
    "Take her glossy black blunt jaw-length bob with heavy straight bangs, the one clay-orange streak through the bangs on her right side (the viewer's left), the small flat clay-orange eight-pointed star clip on her left side above the ear and the thin headset microphone at her cheek exactly from them as well. " +
    `Take nothing else from the references: not the drawn style or the grid of the face sheet, not their clothes, light, background, colour grade or framing; those come from this text. Photographic, not illustrated. ${SHEET_TAIL}`,
  own:
    'Character reference portrait for a music video, photographic film still: {{figure_full}}. The attached images show this person: take the face, the hair and every accessory exactly from them, and the age from the text. ' +
    `Take nothing else from the images: not their clothes, light, background, colour grade or framing; those come from this text. ${SHEET_TAIL}`
});

const fill = (template, values) => template.replace(/\{\{(\w+)\}\}/g, (_match, name) => (Object.prototype.hasOwnProperty.call(values, name) ? String(values[name]) : ''));

// The languages of the texts on the screen: the name for the prompt, and the AI label of the end card.
const HUD_LANGUAGES = Object.freeze({
  en: Object.freeze({ name: 'English', label: 'AI-GENERATED MUSIC VIDEO', note: 'Images, clips and graphics made with AI' }),
  de: Object.freeze({ name: 'German (Swiss High German, always "ss", never the sharp s)', label: 'KI-GENERIERTES MUSIKVIDEO', note: 'Bilder, Clips und Grafiken mit KI erstellt' }),
  es: Object.freeze({ name: 'Spanish', label: 'VIDEOCLIP GENERADO CON IA', note: 'Imágenes, clips y gráficos creados con IA' })
});
const LYRICS_LANGUAGES = Object.freeze({ en: 'English', de: 'German', es: 'Spanish' });

/* ---------- how big the devices are, and how much room the face leaves ---------- */

// One valid body for every type (within the limits), to measure how big a device of the type typically is.
const SAMPLE_BODIES = Object.freeze({
  counter: { label: 'COUNT 1', format: 'int', from: 0, to: 11 },
  tag: { text: 'TAG 1 · LINE 3' },
  stamp: { text: 'CHECKED', count: 2 },
  strike: { text: 'LEADING', mode: 'strike' },
  toggle: { label: 'OPTION 1', states: ['ON', 'OFF?'] },
  progress: { label: 'LOAD 1', from: 4, to: 41 },
  clock: { time: '00:07', label: 'LOCAL 1', arc: 0.9 },
  stopwatch: { from: '03:52:17:00', label: 'CLOCK 1' },
  notification: { app: 'ALERTS', title: 'Notice 1', text: 'Gate: open', time: 'now' },
  pin: { label: 'HERE', x: 0.5, y: 0.5 },
  chart: { title: 'CHART 1', values: [23, 27, 26, 34, 41, 58], marker: 'MAX 60%' },
  list: { title: 'LOG 1', rows: ['G-2210 ENTRY ..... PASS', 'G-2211 EXIT ...... PASS', 'G-2212 SPEED ..... PASS'] },
  spec: { title: 'SPEC 1', rows: [['TYPE', 'LATCH'], ['RATING', 'BAY 4 EAST'], ['OWNER', 'UNKNOWN']], redact: 2 },
  terminal: { prompt: '$', lines: ['tail -n 3 log', 'ticket 03 accepted', 'queue: 12 left'] },
  chat: { messages: [{ from: 'them', text: 'are you at home yet?' }, { from: 'her', text: 'no, still at the club' }] },
  blueprint: { title: 'FIG 1', labels: { a: 'A · SENSOR', b: 'B · HINGE' }, dims: [2.1, 1.4] },
  voice: { label: 'VOICE · HUMMING', db: -32 }
});

const sizeCache = new Map();

// The typical size in pixels of every type on the 1920 x 1080 screen in a style, measured with the layout of graphics.js: { type: { w, h } }. The classes of the brief
// ("narrow" and "wide") are not the sizes the layout works with: a clock is wider than a list. These numbers are.
function typicalSizes(theme) {
  const name = themes.resolve(theme);
  if (sizeCache.has(name)) return sizeCache.get(name);
  const sizes = {};
  for (const [type, body] of Object.entries(SAMPLE_BODIES)) {
    const input = {
      duration: 10,
      cuts: [{ start: 0, end: 10, kind: 'story', framing: 'MS', subject: 'center' }],
      lines: [{ start: 0, end: 3, key: 0, words: [{ text: 'a', start: 0, end: 1 }] }],
      graphics: [{ id: 'sample', line: 0, key: 0, start: 1, end: 5, type, position: 'mid-right', ...body }]
    };
    const planned = graphicsLib.normalizeGraphics(input, { theme: name }).graphics;
    const device = (planned.graphics || planned.devices || [])[0];
    if (!device) continue;
    const size = graphicsLib.measure(device, themes.get(name));
    sizes[type] = { w: Math.round(size.w), h: Math.round(size.h) };
  }
  sizeCache.set(name, Object.freeze(sizes));
  return sizeCache.get(name);
}

// The room the face of a unit leaves beside it: { left, right } in pixels between the zone of the face and the safe edge of the screen (a gap kept free).
function freeLanes({ framing, subject, kind = 'story' }) {
  const zone = graphicsLib.faceZone({ framing, subject, kind });
  if (!zone) return { left: graphicsLib.SAFE.right - graphicsLib.SAFE.left, right: graphicsLib.SAFE.right - graphicsLib.SAFE.left };
  return { left: Math.max(0, zone.x0 - graphicsLib.SAFE.left - graphicsLib.GAP), right: Math.max(0, graphicsLib.SAFE.right - zone.x1 - graphicsLib.GAP) };
}

// The width a device needs at the least: its typical width at the smallest scale the layout allows.
const narrowestWidth = (type, sizes) => (sizes[type] ? Math.round(sizes[type].w * (graphicsLib.MIN_SCALE[type] || 1)) : 0);

// The types that fit into `room` pixels of width, the smallest first (at most `count`).
function typesFitting(room, sizes, count = 4) {
  return GRAPHIC_TYPES.filter((type) => sizes[type] && narrowestWidth(type, sizes) <= room && type !== 'strike' && type !== 'pin')
    .sort((a, b) => sizes[a].w * sizes[a].h - sizes[b].w * sizes[b].h)
    .slice(0, count);
}

// The device catalogue of the prompt: the fields of every type with the limits of the normalisers of graphics.js (the LIMITS table is the one source), and how big a
// device of the type typically is, so that the model can see what finds room beside a face.
function deviceCatalogue({ theme = themes.DEFAULT } = {}) {
  const L = LIMITS;
  const sizes = typicalSizes(theme);
  const at = (type) => (sizes[type] ? ` — about ${sizes[type].w} x ${sizes[type].h} px` : '');
  const lane = (framing) => freeLanes({ framing, subject: 'center' }).left;
  const far = (framing) => freeLanes({ framing, subject: 'left' }).right;
  const room = [
    'Sizes are typical ones on the 1920 x 1080 screen (the layout shrinks a device by up to 20 or 30% where it must, a tag never). Beside the face a device finds about',
    `${lane('ECU')} px per side in an ECU, ${lane('CU')} in a CU, ${lane('MCU')} in an MCU, ${lane('MS')} in an MS and ${lane('MWS')} in an MWS or wider shot when the figure is in the middle;`,
    `with the figure at the left or right edge ("subject") the far side has ${far('ECU')} px in an ECU, ${far('CU')} in a CU, ${far('MCU')} in an MCU and ${far('MS')} in an MS.`
  ].join(' ');
  return [
    room,
    `display (the field "display" of a line, not an entry of "graphics"): {"style": "condensed | serif | around", "rows": [1 to ${L.display.rows} rows {"text": ≤ ${L.display.text} characters, "size": "xl | l | m", "box": true | false}]}; "around" takes ${L.display.around} rows; at most one row has "box": true`,
    `counter: {"type": "counter", "label": ≤ ${L.counter.label} characters, "format": "int | percent | money | clock | fraction | multiplier", "from": number, "to": number}, plus "total" for fraction; for clock "from" and "to" are "HH:MM:SS:FF"${at('counter')}`,
    `tag: {"type": "tag", "text": ≤ ${L.tag.text} characters, "target": "${TAG_TARGETS.join(' | ')}"}${at('tag')}`,
    `stamp: {"type": "stamp", "text": ≤ ${L.stamp.text} characters, "count": 1 to ${L.stamp.count}}${at('stamp')}`,
    `strike: {"type": "strike", "text": ≤ ${L.strike.text} characters, "mode": "strike | redact"}${at('strike')}`,
    `spec: {"type": "spec", "title": ≤ ${L.spec.title} characters, "rows": [${L.spec.minRows} to ${L.spec.rows} pairs ["label" ≤ ${L.spec.label}, "value" ≤ ${L.spec.value}]], "redact": row index or null}${at('spec')}`,
    `blueprint: {"type": "blueprint", "title": ≤ ${L.blueprint.title} characters, "labels": {"a": ≤ ${L.blueprint.label}, "b": ≤ ${L.blueprint.label}}, "dims": [height, width]}${at('blueprint')}`,
    `chart: {"type": "chart", "title": ≤ ${L.chart.title} characters, "values": [${L.chart.minValues} to ${L.chart.values} numbers from 0 to 100], "marker": ≤ ${L.chart.marker} characters}${at('chart')}`,
    `terminal: {"type": "terminal", "lines": [1 to ${L.terminal.lines} lines, each ≤ ${L.terminal.line} characters], "prompt": ≤ ${L.terminal.prompt} characters}${at('terminal')}`,
    `chat: {"type": "chat", "messages": [1 to ${L.chat.messages} of {"from": "them | her", "text": ≤ ${L.chat.text} characters}]}${at('chat')}`,
    `notification: {"type": "notification", "app": ≤ ${L.notification.app}, "title": ≤ ${L.notification.title}, "text": ≤ ${L.notification.text}, "time": ≤ ${L.notification.time} characters}${at('notification')}`,
    `voice: {"type": "voice", "label": ≤ ${L.voice.label} characters, "db": -120 to 0}${at('voice')}`,
    `clock: {"type": "clock", "time": "HH:MM", "label": ≤ ${L.clock.label} characters, "arc": 0 to 1}${at('clock')}`,
    `stopwatch: {"type": "stopwatch", "from": "HH:MM:SS:FF", "label": ≤ ${L.stopwatch.label} characters}${at('stopwatch')}`,
    `list: {"type": "list", "title": ≤ ${L.list.title} characters, "rows": [1 to ${L.list.rows} rows, each ≤ ${L.list.row} characters]}${at('list')}`,
    `toggle: {"type": "toggle", "label": ≤ ${L.toggle.label} characters, "states": ["ON", "OFF?"] (each ≤ ${L.toggle.state} characters)}${at('toggle')}`,
    `progress: {"type": "progress", "label": ≤ ${L.progress.label} characters, "from": 0 to 100, "to": 0 to 100}${at('progress')}`,
    `pin: {"type": "pin", "label": ≤ ${L.pin.label} characters, "x": 0.05 to 0.95, "y": 0.12 to 0.85}${at('pin')}`
  ]
    .map((line) => `- ${line}`)
    .join('\n');
}

// The schema of the answer and the notes that go with it. `needShort`: the figure has no SHORT form, so the answer carries one ("figure_short").
function answerSchema({ needShort = false } = {}) {
  const notes = [
    '- "counter_values" and "instances_values" have exactly one value per chapter and rise; the values in the example only show the shape.',
    '- "chapters" has one entry for each section of the list, with its section number.',
    '- "units" has one entry for each unit of the list, with its index; "motion" is empty for performance and still units. "with_figure" is false only for a unit without the figure (B-roll): it has "shows", the words of the sung line (or of the idea) whose image it shows, and needs no "subject".',
    '- "lines" has one entry for each line of the list, with its index; "key" is the index of the key word of the line (for the big words), "display" may be null, "graphics" has 1 to 3 entries whose "key" values are word indexes of that line in ascending order. The fields of a graphic follow the device catalogue (a chart has 5 to 12 values).',
    '- Texts are strings, numbers are numbers.'
  ];
  if (needShort) {
    notes.push('- The figure has no SHORT form: add the top-level key "figure_short" with one sentence of its identifying features (keep everything that makes the figure recognisable); the code puts it in for [FIGURE] in the plates of MWS and wider units.');
  }
  return `${ANSWER_SCHEMA}\n\nNOTES ON THE SCHEMA\n${notes.join('\n')}`;
}

// The rule of the pictures without the figure (WP52a), by the share of B-roll that is asked for (none: every unit shows the figure).
function brollRule(share = DEFAULT_BROLL_SHARE) {
  const value = brollShareOf(share);
  if (!(value > 0)) return '- Every unit shows the figure ("with_figure": true): this film has no pictures without her.';
  const percent = (number) => `${Math.round(number * 100)}%`;
  return [
    `- B-roll: about ${percent(value)} of the story and still units (at least ${percent(Math.max(0, value - BROLL_SLACK.below))}, at most ${percent(Math.min(1, value + BROLL_SLACK.above))}) show NO figure ("with_figure": false). The code suggests them ("b-roll" in the list of units: the drops, the strong hits and the choruses, spread over the song); take most of them, and swap one for a neighbour where that line has the stronger picture. Never more than ${BROLL_RUN_MAX} units without the figure in a row; unit 0 and every performance unit show the figure, and she stays on screen for most of the film.`,
    '- A B-roll plate shows the concrete image of the line sung in it (or of the idea where no line is sung), big and cinematic, and "shows" names it with the words of that line: "clone me again" → rows of identical blank mannequins or mirror images without a face; "let the flood begin" → a flood of light and data pouring through a night city; "take the whole sky" → a night sky taken over by glowing screens; a hard beat → an explosion of light, glass or sparks. No two B-roll units show the same picture. No second figure, no real people, brands or logos; crowds only from far away and without recognisable faces; explosions hurt no one. Wide graphics (chart, spec, list, terminal) fit B-roll best.'
  ].join('\n');
}

// The system prompt: `theme` hud | kuble, `hudLanguage` en | de | es, `brollShare` (WP52a) the share of the units without the figure.
function systemPrompt({ theme = themes.DEFAULT, hudLanguage = 'en', needShort = false, brollShare = DEFAULT_BROLL_SHARE, guest = null, duetScenes = 'off' } = {}) {
  const duet = guest && duetScenes === 'auto';
  const language = HUD_LANGUAGES[hudLanguage] || HUD_LANGUAGES.en;
  const text = fill(SYSTEM_TEMPLATE, {
    theme_block: THEME_BLOCKS[themes.resolve(theme)] || THEME_BLOCKS.hud,
    silent_rule: guest ? (duet ? GUEST_RULE.replace('Never put the other singer into that image.', 'The exception is a duet performance unit: both [FIGURE] and [GUEST] stand side by side in MS or MCU, facing the camera, both faces and entire mouths visible throughout one continuous shot; describe only set, camera and light.') : GUEST_RULE) : SILENT_RULE,
    broll_rule: guest ? brollRule(brollShare).replace('show NO figure ("with_figure": false)', 'show neither lead nor guest ("with_figure": false, "with_guest": false)').replace('unit 0 and every performance unit show the figure, and she stays on screen for most of the film', 'unit 0 and every performance unit show their designated singer, and the singers together stay on screen for most of the film') : brollRule(brollShare),
    hud_language: language.name,
    device_catalogue: deviceCatalogue({ theme }),
    answer_schema: answerSchema({ needShort }) + (guest ? '\nGuest plates use [GUEST]. with_figure describes the lead; with_guest describes the guest. Both may be true only in story or still units.' + (duet ? ' Duet performance units are the exception: both are true there.' : '') : '')
  });
  return guest ? text.replace('Unit 0 is a close portrait of the figure', 'Unit 0 is a close portrait of its singer (the guest if marked guest, otherwise the lead)')
    .replace('Performance units (the figure sings)', 'Performance units (the designated lead or guest sings)')
    .replace('then the placeholder [FIGURE] where the figure is', 'then [FIGURE] for the lead or [GUEST] for the guest where that person is')
    .replace('A plate without the figure has no [FIGURE].', 'A plate without the lead has no [FIGURE]; a plate without the guest has no [GUEST].')
    .replace('Other people are described one by one', 'The guest always uses [GUEST]; additional people are described one by one') : text;
}

const tenth = (seconds) => (Math.round(seconds * 10) / 10).toFixed(1);
const rangeText = (start, end) => `${tenth(start)}-${tenth(end)} s`;

// The name of a chapter for the model: as the analysis calls it, plus the kind the code derived where the name does not say it.
function chapterLabel(section) {
  const name = squash(section.name).toLowerCase();
  return name.includes(section.kind) ? name : `${name} [${section.kind}]`;
}

function sectionRows(grid) {
  const peak = Math.max(0, ...grid.sections.map((section) => section.energy));
  return grid.sections.map((section) => `${section.index} ${chapterLabel(section)} ${rangeText(section.start, section.end)} energy ${planLib.energyWord(section.energy, peak)}`).join('\n');
}

// A line of a choir ends with "| choir" (WP48); the rows of every other line are the ones of before.
function lineRows(grid) {
  return grid.lines
    .map((line) => `${line.index} | ${rangeText(line.start, line.end)} | ${chapterLabel(grid.sections[line.section])} | ${line.words.map((word, at) => `${at}:${word.text}`).join(' ')}${line.voice === 'choir' ? (grid.guest ? ' | guest' : ' | choir') : ''}`)
    .join('\n');
}

// The indexes of the lines of a choir (WP48), and of the units that lie on them.
const choirLines = (grid) => grid.lines.filter((line) => line.voice === 'choir').map((line) => line.index);
const choirUnits = (grid, lines = choirLines(grid)) => grid.units.filter((unit) => unit.lines.some((index) => lines.includes(index))).map((unit) => unit.index);

// What the model is told about the lines of a choir, behind the lines (WP48). Empty for a song without them, so its prompt is the one of before, byte for byte.
function choirBlock(grid, guest = null) {
  const lines = choirLines(grid);
  if (grid.guest) {
    const sung = grid.units.filter((unit) => unit.voice === 'guest');
    const covered = new Set(grid.lines.filter((line) => line.voice === 'choir' && guestLineCovered(line, grid.units)).map((line) => line.index));
    const remaining = choirUnits(grid, lines.filter((index) => !covered.has(index))).filter((index) => grid.units[index].kind !== 'performance');
    return `\n\nGUEST LINES (marked "guest" above): ${rangesText(lines) || 'none'}\nThe guest ${guest?.name || '(guest)'} sings these lines. Units ${rangesText(sung.map((unit) => unit.index)) || 'none'} are the guest's sung units: [GUEST] alone, facing the camera, face and mouth visible, no [FIGURE]. In lead performance units [FIGURE] is alone, no [GUEST]. The remaining units on guest lines (${rangesText(remaining) || 'none'}) have no lip sync: mouths closed, listening or showing the lyric image. Both people may appear in story and still units, always silent. These lines get their graphics like every other line.${grid.duetScenes === 'auto' ? ' Duet units show [FIGURE] and [GUEST] side by side, both faces and mouths fully visible, facing the camera, in a two-shot (MS or MCU), without a cut; the plate describes set, camera and light.' : ''}`;
  }
  if (!lines.length) return '';
  const units = choirUnits(grid, lines);
  return [
    '',
    '',
    `CHOIR LINES (marked "choir" above): ${rangesText(lines)}`,
    `A choir or backing voices sing these lines, not the figure. No sung unit lies on them; in the units on them (${units.length ? rangesText(units) : 'none'}) the figure does not sing: the mouth closed, listening, or other singers sing, as the idea suggests. These lines get their graphics like every other line.`
  ].join('\n');
}

// A unit on a drop ends with "| drop", one the code suggests for B-roll (WP52a, `broll`: a Set of indexes) with "| b-roll".
function unitRows(grid, broll = new Set()) {
  const dropIn = (unit) => grid.drops.some((time) => time >= unit.start - 0.5 && time < unit.end);
  return grid.units
    .map((unit) => `${unit.index} | ${unit.kind}${unit.voice === 'guest' ? ' (guest)' : unit.voice === 'duet' ? ' (duet)' : ''} | ${rangeText(unit.start, unit.end)} | lines ${unit.lines.length ? unit.lines.join(',') : '-'} | cuts ${unit.cuts.length} | chapter ${unit.section}${dropIn(unit) ? ' | drop' : ''}${broll.has(unit.index) ? ' | b-roll' : ''}`)
    .join('\n');
}

// The figure as the model reads it: the full form, the short form (or the request to write one) and the notes of the person.
function figureBlock(figure) {
  const rows = [];
  if (figure.name) rows.push(`NAME: ${figure.name}`);
  rows.push(`FULL: ${figure.full}`);
  rows.push(figure.short ? `SHORT: ${figure.short}` : 'SHORT: (none given: write it yourself and return it as "figure_short")');
  for (const note of figure.notes) rows.push(note);
  return rows.join('\n');
}

const lyricsLanguageOf = (grid) => LYRICS_LANGUAGES[languageLib.detectLanguage(grid.lines.map((line) => line.text).join('\n'))] || 'English';

// The user message. `problems` and `previous`: the second try (what was wrong in the answer, and the answer itself). `broll` (WP52a): the units the code suggests
// for pictures without the figure (suggestBroll), marked in the list of units. `kept` (WP52a): the second try after an answer that was cut off; it asks only for
// what is missing (continuePrompt).
function userPrompt({ brief, originalIdea = '', sound = null, style, figure, guest = null, grid, problems = [], previous = '', broll = new Set(), kept = null }) {
  let text = contextPrompt(originalIdea, sound, 'ORIGINAL IDEA') + fill(USER_TEMPLATE, {
    brief: String(brief || '').trim(),
    style: String(style || '').trim() || '(none given)',
    figure: figureBlock(figure) + (guest ? `\n\nGUEST (second reference sheet; the code puts this identity in for [GUEST])\n${figureBlock({ ...guest, short: guest.short || deriveShort(guest.full) })}` : ''),
    duration: Math.round(grid.duration),
    bpm: grid.bpm ? Math.round(grid.bpm) : 'unknown',
    lyrics_language: lyricsLanguageOf(grid),
    sections: sectionRows(grid),
    lines: grid.lines.length ? lineRows(grid) : '(none: the song has no sung line; "lines" is an empty list, the graphics are the HUD and the end card)',
    choir: choirBlock(grid, guest),
    units_note: broll.size ? '; "b-roll": suggested for a picture without the figure' : '',
    units: unitRows(grid, broll)
  });
  if (kept) return text.replace('Return the JSON object now.', continueBlock(kept, grid, figure, guest));
  if (problems.length) {
    const shown = problems.slice(0, MAX_PROBLEMS_TOLD);
    const more = problems.length > shown.length ? `\n- and ${problems.length - shown.length} more of the same kind` : '';
    const retry = [
      'YOUR PREVIOUS ANSWER HAD THESE PROBLEMS (fix every one of them, keep everything that was fine, and answer with the complete JSON object again)',
      ...shown.map((problem) => `- ${problem}`)
    ].join('\n');
    const answer = previous ? `\n\nYOUR PREVIOUS ANSWER\n${String(previous).trim()}` : '';
    text = text.replace('Return the JSON object now.', `${retry}${more}${answer}\n\nReturn the JSON object now.`);
  }
  return text;
}


// WP52a: what an answer that was cut off still lacks: { treatment, hud, endcard, figureShort (bools), chapters, units, lines (the missing indexes) }.
function missingParts(kept, grid, figure, guest = null) {
  const data = validParts(kept, { grid, figure, guest });
  const indexes = (list, count, field) => {
    const seen = indexedEntries(list, count, field);
    return Array.from({ length: count }, (_item, at) => at).filter((at) => !seen.has(at));
  };
  return {
    treatment: !(typeof data.treatment === 'string' && data.treatment.trim()),
    hud: !isObject(data.hud),
    endcard: !isObject(data.endcard),
    figureShort: Boolean(figure && !figure.hasShort) && !(typeof data.figure_short === 'string' && data.figure_short.trim()),
    chapters: indexes(data.chapters, grid.sections.length, 'section'),
    units: indexes(data.units, grid.units.length, 'index'),
    lines: indexes(data.lines, grid.lines.length, 'index')
  };
}

// WP52a: the end of the user message of the second try after an answer that was cut off at the limit of tokens: what is kept, the kept parts themselves (so that
// the rest fits them), and the request for the missing parts only (the kept ones are not written twice, so the second answer is short).
function continueBlock(kept, grid, figure, guest = null) {
  const missing = missingParts(kept, grid, figure, guest);
  const wanted = [];
  if (missing.treatment) wanted.push('"treatment"');
  if (missing.figureShort) wanted.push('"figure_short"');
  if (missing.hud) wanted.push('"hud"');
  if (missing.chapters.length) wanted.push(`"chapters" with the sections ${rangesText(missing.chapters)}`);
  if (missing.units.length) wanted.push(`"units" with the units ${rangesText(missing.units)}`);
  if (missing.lines.length) wanted.push(`"lines" with the lines ${rangesText(missing.lines)}`);
  if (missing.endcard) wanted.push('"endcard"');
  return [
    'YOUR PREVIOUS ANSWER WAS CUT OFF AT THE LIMIT OF TOKENS. Its valid complete parts are kept and used as they are (below). Missing parts include invalid entries and missing, invalid or duplicate indexes: write those parts again. Answer with ONE JSON object that holds only what is missing:',
    `${wanted.join(', ') || 'nothing'}, in the schema above and with the same indexes. Keep the story, the chapters, the looks and the counters of the kept parts and the rules of the whole film (the share of B-roll, no run of three graphic types). Think briefly and write compactly.`,
    '',
    'YOUR ANSWER SO FAR (kept)',
    JSON.stringify(kept),
    '',
    'Return the JSON object now.'
  ].join('\n');
}

// The prompt of the figure sheet (the text for the node that makes the portrait): the full form of the figure. `references` (WP50): null for a sheet from the
// text alone (the prompt of before), 'claudia' when the official images of Claudia go with it, 'own' for images of the person's own figure.
function sheetPrompt(figure, references = null) {
  const figureFull = squash(figure.full).replace(/[.;:,\s]+$/, '');
  const template = references ? SHEET_TEMPLATES_REFERENCES[references] : null;
  return fill(template || SHEET_TEMPLATE, { figure_full: figureFull });
}

/* ---------- the brief from the song (WP48) ---------- */

// When the field "Idea" is empty, the node first asks the same model for a brief made from the song (one call, and one more when it fails), then plans with it
// as the IDEA. The brief takes the images of the lyrics (lines with their part and time), the parts with their energy, the tempo, the length, the figure (name and
// short form), the look and the language of the graphics; it names the passages of a choir in the arc. Its language is the person's where the node knows it (the
// parameter brief_language, which the template sets in the language of the interface), else English; the words on the screen are in the language of the graphics.
// The headings of the seven parts in the language of the brief; BRIEF_PARTS says what each part holds.
const BRIEF_LANGUAGES = Object.freeze({
  en: Object.freeze({ name: 'English', headings: Object.freeze(['Theme', 'Arc', 'Machine in the HUD', 'Look', 'Graphics for the lines', 'End card', 'Not']) }),
  de: Object.freeze({
    name: 'German (Swiss High German: always "ss", never the sharp s)',
    headings: Object.freeze(['Thema', 'Bogen', 'Maschine im HUD', 'Look', 'Grafiken zu den Zeilen', 'Schlusskarte', 'Nicht'])
  }),
  es: Object.freeze({ name: 'Spanish', headings: Object.freeze(['Tema', 'Arco', 'Máquina del HUD', 'Look', 'Gráficos de las líneas', 'Tarjeta final', 'No']) })
});
const BRIEF_PARTS = Object.freeze([
  'one sentence: what the film is about',
  'one line per part of the song, in order (intro, verses, pre-chorus, choruses, bridge, outro, as the song has them), each starting with "- " and the name of the part: what we see, where, what changes; name the passages that a choir sings',
  'the name of the machine in uppercase, what it counts (a number that rises from part to part, the last value absurd), who watches, the topics of the ticker',
  'the clothes of the figure, the places and the light, and how they change over the film',
  'which interface graphics show which images of the lyrics (logs, counters, charts, maps, chats, lists, terminals, notifications)',
  'a title in uppercase and one sentence',
  'what must not appear'
]);

const BRIEF_SYSTEM_TEMPLATE = `You write the brief for an AI pop music video in the HUD style: a photoreal AI singer (the figure), hard cuts on the beat, and on top of every shot a dense layer of interface graphics that explains each lyric line. A director turns your brief into the film, shot by shot. {{theme_block}}

Read the lyrics closely. The brief takes the images, places, numbers, names and turns of THIS song and builds the story from them; never a generic theme that would fit any song. Where the song has no lyrics, build the story from the parts of the song, their energy and the figure.{{context_rules}}

WRITE
- In {{brief_language}}, 200 to 300 words, plain text without Markdown, short and concrete, in exactly these seven parts, each starting with its heading and a colon:
{{parts}}
- Every word that appears on the screen (the name of the machine, what it counts, who watches, the ticker, the end card) is in {{hud_language}}.

RULES
- No real brands, logos, products, companies or people, and no company name in the picture.
- The figure is always an adult. Nothing suggestive or explicit.
- No link between the figure and an AI provider, an AI model or a tech company.
- Metaphors of the lyrics such as needle, vein, blood, wound or poison are never shown literally: no drugs, no injections, no violence, no blood. Show them as light, data, threads, networks, screens or gestures.
- The figure sings only the lines that are not marked "choir": where a choir or backing voices sing, the figure is silent (the mouth closed, listening) or others sing.
- Answer with the brief only: no title, no preface, no notes after it.`;

const BRIEF_USER_TEMPLATE = `SONG
duration {{duration}} s, about {{bpm}} BPM, lyrics language {{lyrics_language}}
parts (index, name, time, energy):
{{sections}}

LYRICS (index | time | part | line)
{{lyrics}}

FIGURE
{{figure}}

Write the brief now.`;

// The tokens the model may use for the brief, thinking included: the answer is about 300 words.
const BRIEF_MAX_TOKENS = 8000;
// One call, and one more after an error, an empty answer or a brief that is too short; then the node stops with HUDPLAN_BRIEF_FAILED.
const BRIEF_ATTEMPTS = 2;
const BRIEF_MIN_WORDS = 80;
const IDEA_MAX_WORDS = BRIEF_MIN_WORDS;
// A longer answer is cut at a line break (it goes into the prompt of the planner).
const BRIEF_MAX_CHARS = 6000;
// For the price: the answer (about 300 words and a little thinking), and the length of such a brief in the prompt of the planner before it exists.
const BRIEF_OUTPUT_TOKENS = 1200;
const BRIEF_TYPICAL_CHARS = 2000;

const wordCount = (text) => String(text || '').split(/\s+/).filter(Boolean).length;

// The system prompt of the brief: the look, the language of the brief and its parts, the language of the graphics.
function briefSystemPrompt({ theme = themes.DEFAULT, hudLanguage = 'en', briefLanguage = 'en', idea = '', sound = null, guest = null } = {}) {
  const language = BRIEF_LANGUAGES[briefLanguage] || BRIEF_LANGUAGES.en;
  const text = fill(BRIEF_SYSTEM_TEMPLATE, {
    theme_block: THEME_BLOCKS[themes.resolve(theme)] || THEME_BLOCKS.hud,
    context_rules: (idea ? '\nThe IDEA is binding: preserve every detail and give it precedence over all guidance except RULES. Use the song only to fill what the idea leaves open.' : '') + (sound ? '\nUse SOUND to ground places, light, clothing and pacing in what is heard. Keep the HUD style.' : ''),
    brief_language: language.name,
    parts: language.headings.map((heading, at) => `${at + 1}. ${heading}: ${BRIEF_PARTS[at]}`).join('\n'),
    hud_language: (HUD_LANGUAGES[hudLanguage] || HUD_LANGUAGES.en).name
  });
  return guest ? text.replace('name the passages that a choir sings', 'name the passages that the guest sings').replace('- The figure sings only the lines that are not marked "choir": where a choir or backing voices sing, the figure is silent (the mouth closed, listening) or others sing.', '- The lead sings unmarked lines; the guest sings lines marked "guest". Each is alone in their performance units, facing camera, mouth visible; both keep their mouths closed in all story and still units.') : text;
}

// The lyrics for the brief: every line with its time and part, a line of a choir marked; for a song without lines, what to build from instead.
function briefLyricRows(grid) {
  if (!grid.lines.length) return '(none: the song has no sung line, it is instrumental or no words were recognised; build the film from the parts, their energy and the figure)';
  const rows = grid.lines.map((line) => `${line.index} | ${rangeText(line.start, line.end)} | ${chapterLabel(grid.sections[line.section])} | ${line.text}${line.voice === 'choir' ? (grid.guest ? ' | guest' : ' | choir') : ''}`);
  if (grid.guest) rows.push('', 'The lines marked "guest" are sung by the guest, not by the lead: name these answers in the arc.');
  else if (choirLines(grid).length) rows.push('', 'The lines marked "choir" are sung by a choir or backing voices, not by the figure: name these passages in the arc.');
  return rows.join('\n');
}

// The idea of the person and what Gemini heard, in front of the prompt of the brief (label IDEA) and of the planner (label ORIGINAL IDEA, since
// its IDEA block holds the brief written from it).
function contextPrompt(idea, sound, label = 'IDEA') {
  return (idea ? `${label} (binding; preserve every detail; takes precedence over everything except RULES): ${idea}\nFill only what the idea leaves open from the song.\n\n` : '') +
    (sound ? `SOUND: ${JSON.stringify(sound)}\nMatch the images, places, light, clothing and pace to this sound while keeping the HUD style.\n\n` : '');
}

// The user message of the brief: the song (length, tempo, parts with their energy), the lyrics and the figure (name and short form).
function briefUserPrompt({ grid, figure, guest = null, idea = '', sound = null }) {
  return contextPrompt(idea, sound) + fill(BRIEF_USER_TEMPLATE, {
    duration: Math.round(grid.duration),
    bpm: grid.bpm ? Math.round(grid.bpm) : 'unknown',
    lyrics_language: grid.lines.length ? lyricsLanguageOf(grid) : 'none',
    sections: sectionRows(grid),
    lyrics: briefLyricRows(grid),
    figure: [`NAME: ${figure.name || '(no name)'}`, `LOOK: ${squash(figure.short || deriveShort(figure.full))}`].join('\n') + (guest ? `\n\nGUEST\n${figureBlock({ ...guest, short: guest.short || deriveShort(guest.full) })}${choirBlock(grid, guest)}` : '')
  });
}

// The tokens of the call for the brief, for the price: the prompt by its length, the answer by BRIEF_OUTPUT_TOKENS.
function briefTokens(promptChars, charsPerToken = 3) {
  return { input: Math.ceil(promptChars / charsPerToken), output: BRIEF_OUTPUT_TOKENS };
}

// The answer as a brief: no code fence, no Markdown title or bold, no runs of blank lines, at most BRIEF_MAX_CHARS (cut at a line break); in German the sharp
// s becomes "ss" (Swiss High German).
function cleanBrief(text, briefLanguage = 'en') {
  let out = String(text || '').replace(/\r\n?/g, '\n').trim();
  out = out.replace(/^```[a-z]*[ \t]*\n?/i, '').replace(/\n?```\s*$/, '');
  out = out.replace(/^#+[ \t].*\n+/, '').replace(/^#+[ \t]*/gm, '').replace(/\*\*([^*\n]+)\*\*/g, '$1');
  out = out.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  if (briefLanguage === 'de') out = out.replace(/ß/g, 'ss');
  if (out.length > BRIEF_MAX_CHARS) {
    const cut = out.slice(0, BRIEF_MAX_CHARS);
    const at = cut.lastIndexOf('\n');
    out = (at > BRIEF_MAX_CHARS * 0.6 ? cut.slice(0, at) : cut).trim();
  }
  return out;
}

// What the node logs about a brief that was written: its words, the calls, what they cost (null where no call reported a price), the tokens and the model.
function briefInfoOf(written, brief) {
  const known = written.costs.filter((usd) => Number.isFinite(usd));
  return {
    words: wordCount(brief),
    attempts: written.attempts,
    usd: known.length ? Math.round(known.reduce((sum, usd) => sum + usd, 0) * 1e6) / 1e6 : null,
    usage: written.usage,
    model: written.model
  };
}

// Writes the brief from the song with `ask` (as runPlanner asks): { brief, costs, attempts, promptChars, usage, model }. A failed call (an error, an empty answer,
// a brief of fewer than BRIEF_MIN_WORDS words) is tried once more (with less thinking after an empty answer at the limit, with the problem after a short one); then
// it throws HUDPLAN_BRIEF_FAILED (`costs`: what the calls cost). `fatal(err)` ends it at once (the end of the run, an exhausted budget).
async function writeBrief({ grid, figure, guest = null, theme = themes.DEFAULT, hudLanguage = 'en', briefLanguage = 'en', idea = '', sound = null, ask, log = () => {}, fatal = () => false }) {
  const system = briefSystemPrompt({ theme, hudLanguage, briefLanguage, idea, sound, guest });
  const prompt = briefUserPrompt({ grid, figure, guest, idea, sound });
  const costs = [];
  let effort = null;
  let reason = '';
  let told = '';
  for (let attempt = 1; attempt <= BRIEF_ATTEMPTS; attempt += 1) {
    const text = told ? prompt.replace('Write the brief now.', `YOUR PREVIOUS ANSWER WAS NOT USABLE (${told}): write the complete brief again.\n\nWrite the brief now.`) : prompt;
    let result;
    try {
      result = await ask({ system, prompt: text, maxTokens: BRIEF_MAX_TOKENS, ...(effort ? { reasoningEffort: effort } : {}) });
      const refusal = refusalError(result);
      if (refusal) throw refusal;
    } catch (err) {
      if (typeof err?.usd === 'number') costs.push(err.usd);
      const refusal = refusalError(err);
      if (refusal || fatal(err)) {
        const failure = refusal || err;
        failure.costs = costs.slice();
        throw failure;
      }
      reason = errorText(err);
      if (err?.emptyAnswer && err.finishReason === 'length' && !effort) effort = RETRY_REASONING_EFFORT;
      log(`Attempt ${attempt} of ${BRIEF_ATTEMPTS}: the language model wrote no brief (${reason})`);
      continue;
    }
    costs.push(result.usd);
    const brief = cleanBrief(result.text, briefLanguage);
    const words = wordCount(brief);
    if (words >= BRIEF_MIN_WORDS) {
      return { brief, costs, attempts: attempt, promptChars: system.length + prompt.length, usage: result.usage || null, model: result.model || null };
    }
    reason = `the brief has ${words} words, at least ${BRIEF_MIN_WORDS} are needed`;
    told = reason;
    log(`Attempt ${attempt} of ${BRIEF_ATTEMPTS}: the brief is not usable (${reason})`);
  }
  throw Object.assign(new Error(`The language model wrote no usable brief in ${BRIEF_ATTEMPTS} attempts (${reason}): write the idea into the field, or run the node again`), {
    code: 'HUDPLAN_BRIEF_FAILED',
    costs,
    data: { attempts: BRIEF_ATTEMPTS }
  });
}

/* ---------- the answer of the model ---------- */

// The framings by the identity text they take: the full form up to the medium shot, the short form from the medium wide shot on.
const CLOSE_FRAMINGS = Object.freeze(['ECU', 'CU', 'MCU', 'MS']);
// A unit with the singer shows the face and the whole mouth: close, or at most a medium shot.
const SINGER_FRAMINGS = Object.freeze(['ECU', 'CU', 'MCU', 'MS']);
const HOOK_FRAMINGS = Object.freeze(['ECU', 'CU', 'MCU']);
const FIGURE_SUBJECTS = Object.freeze(['left', 'center', 'right']);
const GRAPHIC_TYPES = Object.freeze(graphicsLib.DEVICE_TYPES.filter((type) => type !== 'display'));
const GRAPHICS_PER_LINE = Object.freeze({ min: 1, max: 3 });
// WP52a: 70% before B-roll; with a third of the units that are not sung as pictures without her the figure is still on the screen for most of the film
const FIGURE_SHARE_MIN = 0.55;
const TYPES_MIN = 6;
const TYPES_FROM_LINES = 8;
const TICKER = Object.freeze({ min: 8, max: 12, limit: 40 });
const HUD_LIMITS = Object.freeze({ title: 22, counterLabel: 12, console: 40, figure: 16, instancesLabel: 12, chapter: 18, endTitle: 32, endLine: 60, endLines: 2 });
const MAX_PLATE = planLib.MAX_PROMPT_CHARS;
const FORBIDDEN_WORD = /\byoung\b/i;
const NO_TEXT_PLATE = 'no text, no letters, no logos';
const NO_TEXT_MOTION = 'No text, letters or logos.';

const characters = (value) => Array.from(String(value)).length;

// A text for the screen that is too long, cut at the last word that fits (the answer is told about it; this is the last resort when it stays so).
function fit(value, max) {
  const chars = Array.from(String(value));
  if (chars.length <= max) return String(value);
  const cut = chars.slice(0, max).join('');
  const space = cut.lastIndexOf(' ');
  return (space >= max * 0.6 ? cut.slice(0, space) : cut).replace(/[\s,;:·\-–—(]+$/, '');
}

// A text of a field, cleaned like graphics.js cleans it (no control characters, one line); over `max` characters it is a problem and the text is cut.
function limited(value, max, where, problems, upper = false) {
  const clean = graphicsLib.cleanText(value, 4 * max + 80);
  const out = upper ? clean.toUpperCase() : clean;
  const length = characters(out);
  if (length > max) {
    problems.push(`${where}: ${length} characters, at most ${max}`);
    return fit(out, max);
  }
  return out;
}

const numberOf = (value) => {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value.replace(/,/g, '')) : value;
  return typeof n === 'number' && Number.isFinite(n) ? n : null;
};

// "3:52:17:04", "03:52:17", "52:17" -> every part of two digits; null where it is none of them
function clockText(value) {
  const raw = String(value === undefined || value === null ? '' : value).trim();
  return /^\d{1,2}(:\d{1,2}){1,3}$/.test(raw) ? raw.split(':').map((part) => part.padStart(2, '0')).join(':') : null;
}

// 1, 2, 3, 7, 8 -> "1 to 3, 7 to 8"
function rangesText(list) {
  const sorted = [...new Set(list)].sort((a, b) => a - b);
  const out = [];
  for (let at = 0; at < sorted.length; at += 1) {
    let end = at;
    while (end + 1 < sorted.length && sorted[end + 1] === sorted[end] + 1) end += 1;
    out.push(end > at + 1 ? `${sorted[at]} to ${sorted[end]}` : sorted.slice(at, end + 1).join(', '));
    at = end;
  }
  return out.join(', ');
}

// The readers of the graphics: each takes the raw entry and returns the fields of the device (cut to the limits), or null for an entry that cannot be drawn.
// What is wrong is put into `problems`, with `where` in front of it.
const READERS = {
  counter(raw, where, problems) {
    const label = limited(raw.label, LIMITS.counter.label, `${where} label`, problems, true);
    let format = 'int';
    if (raw.format !== undefined && raw.format !== null && raw.format !== '') {
      if (graphicsLib.COUNTER_FORMATS.includes(raw.format)) format = raw.format;
      else problems.push(`${where}: the format "${graphicsLib.cleanText(raw.format, 20)}" is none of ${graphicsLib.COUNTER_FORMATS.join(', ')}`);
    }
    if (format === 'clock') {
      const from = clockText(raw.from);
      const to = clockText(raw.to);
      if (!from || !to) {
        problems.push(`${where}: a clock counter needs "from" and "to" as "HH:MM:SS:FF"`);
        return null;
      }
      return { label, format, from, to };
    }
    const to = numberOf(raw.to);
    if (to === null) {
      problems.push(`${where}: a counter needs a number in "to"`);
      return null;
    }
    const out = { label, format, from: Math.round(numberOf(raw.from) ?? 0), to: Math.round(to) };
    if (format === 'fraction') {
      const total = numberOf(raw.total);
      out.total = Math.round(total !== null && total > 0 ? total : Math.max(out.to, 1));
    }
    return out;
  },
  // WP51: the place the tag points at, kept when the model gave a known one; without it (or with another word) the words of the tag decide when it is
  // drawn (targets.js). Not a problem of the answer: a missing target is no reason to ask the model again.
  tag(raw, where, problems) {
    const text = limited(raw.text, LIMITS.tag.text, `${where} text`, problems);
    if (!text) problems.push(`${where}: the text is missing`);
    const target = typeof raw.target === 'string' ? raw.target.trim().toLowerCase() : '';
    if (!text) return null;
    return TAG_TARGETS.includes(target) ? { text, target } : { text };
  },
  stamp(raw, where, problems) {
    const text = limited(raw.text, LIMITS.stamp.text, `${where} text`, problems, true);
    if (!text) problems.push(`${where}: the text is missing`);
    return text ? { text, count: Math.round(clamp(numberOf(raw.count) ?? 1, 1, LIMITS.stamp.count)) } : null;
  },
  strike(raw, where, problems) {
    const text = limited(raw.text, LIMITS.strike.text, `${where} text`, problems, true);
    if (!text) problems.push(`${where}: the text is missing`);
    return text ? { text, mode: raw.mode === 'redact' ? 'redact' : 'strike' } : null;
  },
  spec(raw, where, problems) {
    const rows = [];
    for (const [at, row] of (Array.isArray(raw.rows) ? raw.rows : []).entries()) {
      if (!Array.isArray(row) || row.length < 2) continue;
      const label = limited(row[0], LIMITS.spec.label, `${where} row ${at + 1} label`, problems);
      const value = limited(row[1], LIMITS.spec.value, `${where} row ${at + 1} value`, problems);
      if (label) rows.push([label, value]);
    }
    if (rows.length > LIMITS.spec.rows) rows.length = LIMITS.spec.rows;
    if (rows.length < LIMITS.spec.minRows) {
      problems.push(`${where}: needs ${LIMITS.spec.minRows} to ${LIMITS.spec.rows} rows of ["label", "value"]`);
      return null;
    }
    const redact = Number.isInteger(raw.redact) && raw.redact >= 0 && raw.redact < rows.length ? raw.redact : null;
    return { title: limited(raw.title, LIMITS.spec.title, `${where} title`, problems), rows, redact };
  },
  blueprint(raw, where, problems) {
    const labels = isObject(raw.labels) ? raw.labels : {};
    const dims = Array.isArray(raw.dims) ? raw.dims : [];
    return {
      title: limited(raw.title, LIMITS.blueprint.title, `${where} title`, problems),
      labels: { a: limited(labels.a, LIMITS.blueprint.label, `${where} label a`, problems) || 'A', b: limited(labels.b, LIMITS.blueprint.label, `${where} label b`, problems) || 'B' },
      dims: [clamp(numberOf(dims[0]) ?? 2.1, 0.01, 99), clamp(numberOf(dims[1]) ?? 1.4, 0.01, 99)]
    };
  },
  chart(raw, where, problems) {
    const values = (Array.isArray(raw.values) ? raw.values : []).map(numberOf).filter((value) => value !== null).map((value) => clamp(value, 0, 100));
    if (values.length < LIMITS.chart.minValues) {
      problems.push(`${where}: needs ${LIMITS.chart.minValues} to ${LIMITS.chart.values} values (has ${values.length})`);
      return null;
    }
    return {
      title: limited(raw.title, LIMITS.chart.title, `${where} title`, problems),
      values: values.slice(0, LIMITS.chart.values),
      marker: limited(raw.marker, LIMITS.chart.marker, `${where} marker`, problems)
    };
  },
  terminal(raw, where, problems) {
    const lines = (Array.isArray(raw.lines) ? raw.lines : []).map((line, at) => limited(line, LIMITS.terminal.line, `${where} line ${at + 1}`, problems)).filter(Boolean);
    if (!lines.length) {
      problems.push(`${where}: needs 1 to ${LIMITS.terminal.lines} lines`);
      return null;
    }
    return { lines: lines.slice(0, LIMITS.terminal.lines), prompt: limited(raw.prompt, LIMITS.terminal.prompt, `${where} prompt`, problems) || '$' };
  },
  chat(raw, where, problems) {
    const messages = [];
    for (const [at, message] of (Array.isArray(raw.messages) ? raw.messages : []).entries()) {
      if (!isObject(message)) continue;
      const text = limited(message.text, LIMITS.chat.text, `${where} message ${at + 1}`, problems);
      if (text) messages.push({ from: message.from === 'her' ? 'her' : 'them', text });
    }
    if (!messages.length) {
      problems.push(`${where}: needs 1 to ${LIMITS.chat.messages} messages`);
      return null;
    }
    return { messages: messages.slice(0, LIMITS.chat.messages) };
  },
  notification(raw, where, problems) {
    const title = limited(raw.title, LIMITS.notification.title, `${where} title`, problems);
    const text = limited(raw.text, LIMITS.notification.text, `${where} text`, problems);
    if (!title && !text) {
      problems.push(`${where}: needs a title or a text`);
      return null;
    }
    return {
      app: limited(raw.app, LIMITS.notification.app, `${where} app`, problems, true) || 'MESSAGES',
      title,
      text,
      time: limited(raw.time, LIMITS.notification.time, `${where} time`, problems) || 'now'
    };
  },
  voice(raw, where, problems) {
    return { label: limited(raw.label, LIMITS.voice.label, `${where} label`, problems), db: clamp(numberOf(raw.db) ?? -32, -120, 0) };
  },
  clock(raw, where, problems) {
    const time = clockText(raw.time);
    if (!time) problems.push(`${where}: "time" has to be "HH:MM"`);
    return { time: (time || '12:00').split(':').slice(0, 2).join(':'), label: limited(raw.label, LIMITS.clock.label, `${where} label`, problems), arc: clamp(numberOf(raw.arc) ?? 0.5, 0, 1) };
  },
  stopwatch(raw, where, problems) {
    const from = clockText(raw.from);
    if (!from) problems.push(`${where}: "from" has to be "HH:MM:SS:FF"`);
    return { from: from || '00:00:00:00', label: limited(raw.label, LIMITS.stopwatch.label, `${where} label`, problems) };
  },
  list(raw, where, problems) {
    const rows = (Array.isArray(raw.rows) ? raw.rows : []).map((row, at) => limited(row, LIMITS.list.row, `${where} row ${at + 1}`, problems)).filter(Boolean);
    if (!rows.length) {
      problems.push(`${where}: needs 1 to ${LIMITS.list.rows} rows`);
      return null;
    }
    return { title: limited(raw.title, LIMITS.list.title, `${where} title`, problems), rows: rows.slice(0, LIMITS.list.rows) };
  },
  toggle(raw, where, problems) {
    const states = (Array.isArray(raw.states) ? raw.states : []).map((state, at) => limited(state, LIMITS.toggle.state, `${where} state ${at + 1}`, problems)).filter(Boolean);
    return { label: limited(raw.label, LIMITS.toggle.label, `${where} label`, problems), states: [states[0] || 'ON', states[1] || 'OFF?'] };
  },
  progress(raw, where, problems) {
    return {
      label: limited(raw.label, LIMITS.progress.label, `${where} label`, problems),
      from: Math.round(clamp(numberOf(raw.from) ?? 0, 0, 100)),
      to: Math.round(clamp(numberOf(raw.to) ?? 100, 0, 100))
    };
  },
  pin(raw, where, problems) {
    return { label: limited(raw.label, LIMITS.pin.label, `${where} label`, problems), x: clamp(numberOf(raw.x) ?? 0.5, 0.05, 0.95), y: clamp(numberOf(raw.y) ?? 0.5, 0.12, 0.85) };
  }
};

// The big words of a line: null for none. Rows are cut to the limits of graphics.js; "around" takes two rows, one box at most.
function readDisplay(raw, where, problems) {
  if (raw === null || raw === undefined) return null;
  if (!isObject(raw)) {
    problems.push(`${where}: "display" is an object or null`);
    return null;
  }
  let style = 'condensed';
  if (['condensed', 'serif', 'around'].includes(raw.style)) style = raw.style;
  else if (raw.style !== undefined) problems.push(`${where}: the style "${graphicsLib.cleanText(raw.style, 20)}" is none of condensed, serif, around`);
  const list = Array.isArray(raw.rows) ? raw.rows : [];
  if (list.length > LIMITS.display.rows) problems.push(`${where}: ${list.length} rows, at most ${LIMITS.display.rows}`);
  const rows = [];
  let boxes = 0;
  for (const [at, item] of list.slice(0, LIMITS.display.rows).entries()) {
    const row = isObject(item) ? item : { text: item };
    const text = limited(row.text, LIMITS.display.text, `${where} row ${at + 1}`, problems, style !== 'serif');
    if (!text) continue;
    let box = row.box === true;
    if (box && boxes >= 1) {
      problems.push(`${where}: only one row may have "box": true`);
      box = false;
    }
    if (box) boxes += 1;
    rows.push({ text, size: ['xl', 'l', 'm'].includes(row.size) ? row.size : 'l', box });
  }
  if (!rows.length) return null;
  if (style === 'around' && rows.length > LIMITS.display.around) {
    problems.push(`${where}: "around" takes ${LIMITS.display.around} rows (one word left and one right of the head)`);
    rows.length = LIMITS.display.around;
  }
  return { style, rows };
}

// The index of the longest word of a line (its key word when the answer names none).
function longestWord(line) {
  let best = 0;
  line.words.forEach((word, at) => {
    if (word.text.length > line.words[best].text.length) best = at;
  });
  return best;
}

// List positions never stand in for indexes. A duplicate invalidates every entry at that index.
function indexedEntries(list, count, field, problems = [], label = field) {
  const entries = new Map();
  const duplicate = new Set();
  for (const entry of Array.isArray(list) ? list : []) {
    if (!isObject(entry)) continue;
    const index = entry[field];
    if (!Number.isInteger(index) || index < 0 || index >= count) {
      problems.push(`${label}s: the entry with index ${graphicsLib.cleanText(index, 12)} does not belong to a ${label}`);
      continue;
    }
    if (entries.has(index) || duplicate.has(index)) {
      problems.push(`${label} ${index}: appears twice`);
      entries.delete(index);
      duplicate.add(index);
    } else entries.set(index, entry);
  }
  return entries;
}

function readLineEntries(list, grid, problems) {
  const lines = grid.lines;
  const byIndex = indexedEntries(list, lines.length, 'index', problems, 'line');
  const missing = [];
  const out = lines.map((line, index) => {
    const entry = byIndex.get(index);
    if (!entry) {
      missing.push(index);
      return null;
    }
    const words = line.words.length;
    const givenKey = numberOf(entry.key);
    const key = Number.isInteger(givenKey) ? clamp(givenKey, 0, words - 1) : longestWord(line);
    const display = readDisplay(entry.display, `line ${index} display`, problems);
    const given = Array.isArray(entry.graphics) ? entry.graphics : [];
    if (given.length < GRAPHICS_PER_LINE.min || given.length > GRAPHICS_PER_LINE.max) problems.push(`line ${index}: needs ${GRAPHICS_PER_LINE.min} to ${GRAPHICS_PER_LINE.max} graphics (has ${given.length})`);
    const graphics = [];
    for (const [at, raw] of given.slice(0, GRAPHICS_PER_LINE.max).entries()) {
      const where = `line ${index}, graphic ${at + 1}`;
      if (!isObject(raw)) {
        problems.push(`${where}: is no object`);
        continue;
      }
      const type = typeof raw.type === 'string' ? raw.type.trim().toLowerCase() : '';
      if (!GRAPHIC_TYPES.includes(type)) {
        problems.push(`${where}: the type "${graphicsLib.cleanText(raw.type, 20)}" is not in the catalogue`);
        continue;
      }
      let deviceKey = numberOf(raw.key);
      if (deviceKey === null || !Number.isInteger(deviceKey) || deviceKey < 0 || deviceKey >= words) {
        problems.push(`${where} (${type}): "key" has to be a word index of the line (0 to ${words - 1})`);
        deviceKey = clamp(Math.round(deviceKey ?? key), 0, words - 1);
      }
      const body = READERS[type](raw, `${where} (${type})`, problems);
      if (body) graphics.push({ key: deviceKey, type, ...body });
    }
    // the keys rise from graphic to graphic (equal ones only where the line has fewer words than graphics)
    const keys = graphics.map((device) => device.key);
    const strict = words >= graphics.length;
    if (keys.some((value, at) => at > 0 && (strict ? value <= keys[at - 1] : value < keys[at - 1]))) {
      problems.push(`line ${index}: the "key" values of the graphics have to rise from graphic to graphic (they are ${keys.join(', ')})`);
      graphics.sort((a, b) => a.key - b.key);
    }
    return graphics.length ? { key, display, graphics } : null;
  });
  if (missing.length) problems.push(`lines: ${missing.length === 1 ? 'line' : 'lines'} ${rangesText(missing)} ${missing.length === 1 ? 'has' : 'have'} no entry`);
  return out;
}

// The words of the identity forms that must stand in a plate, by the framing of its unit.
const matchText = (value) =>
  String(value || '')
    .toLowerCase()
    .replace(/[‘’´`]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[–—]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[.;:,\s]+$/, '');
const holdsForm = (plate, form) => Boolean(form) && matchText(plate).includes(matchText(form));

const DEFAULT_FRAMING = Object.freeze({ performance: 'CU', story: 'MWS', still: 'MS' });

// WP52a: the plates name the figure with this placeholder; the code puts in her identity text (the full form for ECU to MS, the short form for MWS and wider).
// Before, every plate repeated the identity text verbatim (about 95 tokens a unit, a third of the answer, and the most frequent problem of a second try);
// a plate that still holds the right form verbatim is taken as it is, one with the other form gets the right one, one without any gets it after the framing.
const FIGURE_PLACEHOLDER = '[FIGURE]';
const GUEST_PLACEHOLDER_TEST = /\[\s*guest\s*\]/i;
const GUEST_PLACEHOLDER_ALL = /\[\s*guest\s*\]/gi;
const PLACEHOLDER_TEST = /\[\s*figure\s*\]/i;
const PLACEHOLDER_ALL = /\[\s*figure\s*\]/gi;
const formText = (form) => squash(form).replace(/[.;:,\s]+$/, '');

// The identity text of the figure in a plate of a unit with the figure (see FIGURE_PLACEHOLDER): returns the plate, `note(text)` says what was done.
function placeFigure(plate, framing, figure, short, note) {
  const close = CLOSE_FRAMINGS.includes(framing);
  const form = close ? figure.full : short || figure.full;
  if (PLACEHOLDER_TEST.test(plate)) {
    let first = true;
    return plate.replace(PLACEHOLDER_ALL, () => {
      if (!first) return 'the same person';
      first = false;
      return formText(form);
    });
  }
  if (holdsForm(plate, form)) return plate;
  const other = close ? short : figure.full;
  if (other && holdsForm(plate, other)) {
    note(`the ${close ? 'full' : 'short'} identity text was put in for the ${close ? 'short' : 'full'} one`);
    return plate.replace(new RegExp(escapeRegExp(formText(other)), 'i'), formText(form));
  }
  note(`"${FIGURE_PLACEHOLDER}" was missing: the identity text was put in after the framing`);
  return withIdentity(plate, framing, formText(form));
}

// Internal withFigure means a visible person for the existing face zones and picture checks. With a guest, withLead and withGuest keep the two
// identities separate; the public shot's with_figure still means the lead. Sung units always contain exactly their own singer, repaired before validation.
function guestPlate(plate, framing, unit, figure, short, guest, withLead, withGuest, note) {
  const remove = (text, person, form) => {
    for (const value of [person.full, form]) if (value) text = text.replace(new RegExp(escapeRegExp(formText(value)), 'gi'), '');
    if (person.name) text = text.replace(new RegExp(`\\b${escapeRegExp(person.name)}\\b`, 'gi'), '');
    return text;
  };
  if (unit.voice === 'guest') {
    plate = remove(plate, figure, short).replace(PLACEHOLDER_ALL, '[GUEST]');
    if (!GUEST_PLACEHOLDER_TEST.test(plate) && !holdsForm(plate, guest.full) && !holdsForm(plate, guest.short)) plate = withIdentity(plate, framing, '[GUEST]');
  } else if (unit.kind === 'performance' && unit.voice !== 'duet') {
    plate = remove(plate, guest, guest.short).replace(GUEST_PLACEHOLDER_ALL, '');
  }
  if (withGuest) {
    // Resolve the guest separately so a lead placeholder elsewhere in a two-person plate is never replaced with the guest identity.
    const form = CLOSE_FRAMINGS.includes(framing) ? guest.full : guest.short || guest.full;
    if (GUEST_PLACEHOLDER_TEST.test(plate)) plate = plate.replace(GUEST_PLACEHOLDER_ALL, formText(form));
    else plate = placeFigure(plate, framing, guest, guest.short, note);
  } else if (GUEST_PLACEHOLDER_TEST.test(plate)) {
    plate = plate.replace(GUEST_PLACEHOLDER_ALL, '');
    note('a guest placeholder without a guest in this picture was removed');
  }
  if (withLead) plate = placeFigure(plate, framing, figure, short, note);
  return plate;
}

// The content words of a text (WP52a): lower case, without the small words, at least three letters.
const contentWords = (text) =>
  String(text || '')
    .split(/\s+/)
    .map(normToken)
    .filter((word) => word.length >= 3 && !TITLE_SKIP.has(word));

// WP52a: whether the words a unit without the figure "shows" are sung around it: in the lines of the unit or of the units next to it (a line runs across a cut),
// or in the idea, whether the unit has a sung line or not. Half of its words at least (the language of the lyrics, not of the plate).
function showsLine(shows, unit, grid, brief, neighbours = true) {
  const words = contentWords(shows);
  if (!words.length) return false;
  const near = new Set();
  const add = (text) => contentWords(text).forEach((word) => near.add(word));
  for (const at of neighbours ? [unit.index - 1, unit.index, unit.index + 1] : [unit.index]) {
    const other = grid.units[at];
    if (other) for (const index of other.lines) add(grid.lines[index].text);
  }
  add(brief);
  return words.filter((word) => near.has(word)).length * 2 >= words.length;
}

function readUnitEntries(list, grid, figure, short, problems, notes, { brief = '', guest = null } = {}) {
  const units = grid.units;
  const byIndex = indexedEntries(list, units.length, 'index', problems, 'unit');
  const missing = [];
  const out = units.map((unit, index) => {
    const entry = byIndex.get(index);
    if (!entry) {
      missing.push(index);
      return null;
    }
    const singer = unit.kind === 'performance';
    let framing = typeof entry.framing === 'string' ? entry.framing.trim().toUpperCase() : '';
    if (!graphicsLib.FRAMINGS.includes(framing)) {
      problems.push(`unit ${index}: "framing" has to be one of ${graphicsLib.FRAMINGS.join(', ')}`);
      framing = DEFAULT_FRAMING[unit.kind];
    }
    let withFigure = guest && unit.voice === 'guest' ? true : entry.with_figure !== false;
    if (singer && !withFigure) {
      notes.push(`unit ${index} sings, so the figure is in it`);
      withFigure = true;
    }
    const withGuest = Boolean(guest && (unit.voice === 'guest' || unit.voice === 'duet' || (unit.kind !== 'performance' && (entry.with_guest === true || entry.withGuest === true || GUEST_PLACEHOLDER_TEST.test(String(entry.plate || ''))))));
    const withLead = unit.voice === 'guest' ? false : withFigure;
    if (withGuest) withFigure = true;
    const subject = FIGURE_SUBJECTS.includes(entry.subject) ? entry.subject : 'center';
    if (singer && !SINGER_FRAMINGS.includes(framing)) problems.push(`unit ${index} (sung): the face and the whole mouth must be big enough to see: framing ECU, CU, MCU or MS, not ${framing}`);
    if (unit.voice === 'duet' && !['MS', 'MCU'].includes(framing)) {
      notes.push(`unit ${index}: a duet uses a two-shot (MS), keeping both faces visible`);
      framing = 'MS';
    }
    let plate = graphicsLib.cleanText(entry.plate, MAX_PLATE + 200);
    const where = `unit ${index} (${framing}${singer ? ', sung' : unit.kind === 'story' ? ', story' : ', still'}${withFigure ? '' : ', no figure'})`;
    if (!plate) {
      problems.push(`${where}: the plate is missing`);
      return null;
    }
    if (FORBIDDEN_WORD.test(plate) && !FORBIDDEN_WORD.test(`${figure.full} ${figure.short} ${guest?.full || ''} ${guest?.short || ''}`)) problems.push(`${where}: the plate has the word "young"`);
    let shows = '';
    if (withFigure) {
      plate = guest ? guestPlate(plate, framing, unit, figure, short, guest, withLead, withGuest, (text) => notes.push(`unit ${index}: ${text}`)) : placeFigure(plate, framing, figure, short, (text) => notes.push(`unit ${index}: ${text}`));
    } else {
      // B-roll (WP52a): no figure in the picture, and the image of a line sung around it
      if (PLACEHOLDER_TEST.test(plate)) {
        problems.push(`${where}: the plate has ${FIGURE_PLACEHOLDER} although the unit has no figure: show the image of the line without her, or set "with_figure": true`);
        plate = plate.replace(PLACEHOLDER_ALL, '').replace(/\s*,(\s*,)+/g, ',').replace(/^[\s,]+/, '');
      } else if (holdsForm(plate, figure.full) || (short && holdsForm(plate, short)) || (figure.name && new RegExp(`\\b${escapeRegExp(figure.name)}\\b`, 'i').test(plate))) {
        problems.push(`${where}: the plate describes the figure although the unit has none: show the image of the line without her, or set "with_figure": true`);
      }
      if (guest && (GUEST_PLACEHOLDER_TEST.test(plate) || holdsForm(plate, guest.full) || holdsForm(plate, guest.short))) {
        problems.push(`${where}: the plate describes the guest although neither singer is in this picture`);
        plate = plate.replace(GUEST_PLACEHOLDER_ALL, '');
      }
      shows = graphicsLib.cleanText(entry.shows, 160);
      const sung = unit.lines.map((at) => `«${fit(grid.lines[at].text, 50)}»`).join(', ');
      if (!shows) problems.push(`${where}: "shows" is missing: give the words of the line whose image it shows${sung ? ` (${sung})` : ''}`);
      else if (!contentWords(shows).length) problems.push(`${where}: "shows" («${fit(shows, 50)}») names no image: give the words of the line that carry the picture${sung ? ` (${sung})` : ''}`);
      else if (!showsLine(shows, unit, grid, brief)) notes.push(`${where}: "shows" («${fit(shows, 50)}») has no lexical match in IDEA or the nearby lyrics; review its image`);
      else if (!showsLine(shows, unit, grid, '', false)) {
        notes.push(`${where}: "shows" uses the idea or a neighbouring line`);
      }
    }
    if (characters(plate) > MAX_PLATE) problems.push(`${where}: the plate has ${characters(plate)} characters${withFigure ? ' with the identity text' : ''}, at most ${MAX_PLATE}`);
    // the ending that keeps text out of the picture: added where the model forgot it
    if (!/no text/i.test(plate)) {
      notes.push(`unit ${index}: "${NO_TEXT_PLATE}" was added to the plate`);
      plate = `${plate.replace(/[\s,.;]+$/, '')}, ${NO_TEXT_PLATE}`;
    }
    let motion = '';
    if (unit.kind === 'story') {
      motion = graphicsLib.cleanText(entry.motion, MAX_PLATE + 200);
      if (!motion) problems.push(`${where}: the motion prompt is missing`);
      else if (!/no text/i.test(motion)) motion = `${motion.replace(/\s+$/, '')} ${NO_TEXT_MOTION}`;
      if (FORBIDDEN_WORD.test(motion)) problems.push(`${where}: the motion prompt has the word "young"`);
    }
    return { framing, withFigure, ...(guest ? { withLead, withGuest } : {}), subject, plate, motion, ...(withFigure ? {} : { shows }) };
  });
  if (missing.length) problems.push(`units: ${missing.length === 1 ? 'unit' : 'units'} ${rangesText(missing)} ${missing.length === 1 ? 'has' : 'have'} no entry`);
  return out;
}

// A list of numbers with one value per chapter, rising (the counters of the HUD).
function readRising(list, count, where, problems) {
  const values = (Array.isArray(list) ? list : []).map(numberOf).filter((value) => value !== null && value >= 0).map(Math.round);
  if (!values.length) {
    problems.push(`${where}: missing (needs ${count} rising numbers, one per chapter)`);
    return null;
  }
  if (values.length !== count) problems.push(`${where}: needs ${count} values, one per chapter (has ${values.length})`);
  if (values.some((value, at) => at > 0 && value <= values[at - 1])) problems.push(`${where}: the values have to rise from chapter to chapter (they are ${values.join(', ')})`);
  // repaired so that the film can still use it: the right length, every value above the one before
  const out = [];
  for (let at = 0; at < count; at += 1) {
    const wanted = at < values.length ? values[at] : (out[at - 1] || 1) * 2;
    out.push(at === 0 ? wanted : Math.max(wanted, out[at - 1] + 1));
  }
  return out;
}

function readHud(raw, grid, figure, problems) {
  if (!isObject(raw)) {
    problems.push('hud: missing');
    return null;
  }
  const chapters = grid.sections.length;
  const hud = {
    title: limited(raw.title, HUD_LIMITS.title, 'hud.title', problems, true),
    counterLabel: limited(raw.counter_label, HUD_LIMITS.counterLabel, 'hud.counter_label', problems, true),
    counterValues: readRising(raw.counter_values, chapters, 'hud.counter_values', problems),
    console: limited(raw.console, HUD_LIMITS.console, 'hud.console', problems, true),
    figure: limited(raw.figure || figure.hudName, HUD_LIMITS.figure, 'hud.figure', problems, true),
    instancesLabel: limited(raw.instances_label, HUD_LIMITS.instancesLabel, 'hud.instances_label', problems, true),
    instancesValues: readRising(raw.instances_values, chapters, 'hud.instances_values', problems),
    ticker: []
  };
  if (!hud.title) problems.push('hud.title: missing');
  if (!hud.counterLabel) problems.push('hud.counter_label: missing');
  const ticker = (Array.isArray(raw.ticker) ? raw.ticker : []).map((entry, at) => limited(entry, TICKER.limit, `hud.ticker ${at + 1}`, problems, true)).filter(Boolean);
  if (ticker.length < TICKER.min) problems.push(`hud.ticker: needs ${TICKER.min} to ${TICKER.max} lines (has ${ticker.length})`);
  hud.ticker = ticker.slice(0, TICKER.max);
  return hud;
}

function readChapters(list, grid, problems) {
  const count = grid.sections.length;
  const byIndex = indexedEntries(list, count, 'section', problems, 'chapter');
  const missing = [];
  const out = grid.sections.map((section) => {
    const entry = byIndex.get(section.index);
    if (!entry) {
      missing.push(section.index);
      return null;
    }
    const name = limited(entry.name, HUD_LIMITS.chapter, `chapter ${section.index} name`, problems, true);
    if (!name) {
      problems.push(`chapter ${section.index}: the name is missing`);
      return null;
    }
    return { name, look: graphicsLib.cleanText(entry.look, 300), set: graphicsLib.cleanText(entry.set, 300), light: graphicsLib.cleanText(entry.light, 300) };
  });
  if (missing.length) problems.push(`chapters: needs one entry for each of the ${count} sections (${missing.length === 1 ? 'section' : 'sections'} ${rangesText(missing)} ${missing.length === 1 ? 'is' : 'are'} missing)`);
  return out;
}

function readEndcard(raw, problems) {
  if (!isObject(raw)) return null;
  const title = limited(raw.title, HUD_LIMITS.endTitle, 'endcard.title', problems, true);
  const lines = (Array.isArray(raw.lines) ? raw.lines : []).map((line, at) => limited(line, HUD_LIMITS.endLine, `endcard line ${at + 1}`, problems)).filter(Boolean).slice(0, HUD_LIMITS.endLines);
  return title || lines.length ? { title, lines } : null;
}

// The seconds of the film in which the figure is on the screen, as a share of the film (a unit without an entry counts as with the figure: its plain plate has it).
function figureShare(grid, units) {
  let seen = 0;
  grid.units.forEach((unit, index) => {
    const content = units[index];
    if (!content || content.withFigure) seen += unit.duration;
  });
  return seen / grid.duration;
}

// Two plates without the figure that are nearly the same picture (WP52a): most of their words are shared.
function samePicture(a, b) {
  const words = (text) => new Set(contentWords(text.replace(/photographic film still,?\s*cinematic light,?\s*natural colou?r,?\s*film grain|no text, no letters,? no logos/gi, '')));
  const x = words(a);
  const y = words(b);
  if (!x.size || !y.size) return false;
  let shared = 0;
  for (const word of x) if (y.has(word)) shared += 1;
  return shared / (x.size + y.size - shared) >= 0.75;
}

// What the answer has to satisfy across the entries: the hook, the share of the figure and of B-roll (WP52a), no plate twice, enough types of graphics and no
// run of three.
function checkWhole({ grid, units, lines, brollShare = DEFAULT_BROLL_SHARE }, problems) {
  const first = units[0];
  if (first && (!first.withFigure || !HOOK_FRAMINGS.includes(first.framing))) problems.push(`unit 0 (the hook): must be a close portrait of the figure (framing ECU, CU or MCU, "with_figure": true), not ${first.withFigure ? first.framing : 'a unit without the figure'}`);
  const open = brollOpen(grid);
  const without = open.filter((unit) => units[unit.index] && !units[unit.index].withFigure);
  const share = brollShareOf(brollShare);
  if (!(share > 0)) {
    if (without.length) problems.push(`units ${rangesText(without.map((unit) => unit.index))}: this film has no pictures without the figure, put her into them ("with_figure": true)`);
  } else {
    const seen = figureShare(grid, units);
    if (seen < FIGURE_SHARE_MIN - 1e-9) {
      const longest = without.slice().sort((a, b) => b.duration - a.duration);
      problems.push(`the figure is on the screen for only ${Math.round(seen * 100)}% of the film, at least ${Math.round(FIGURE_SHARE_MIN * 100)}% are needed: put the figure into more story and still units (for example units ${longest.slice(0, 6).map((unit) => unit.index).join(', ')}; the whole figure, a back view or the figure seen through glass counts, hands alone do not)`);
    }
    // the count of B-roll only where every unit has an entry (the missing ones are told on their own)
    if (open.every((unit) => units[unit.index])) {
      const range = brollRange(open.length, share);
      const suggested = [...suggestBroll(grid, share)].filter((index) => units[index] && units[index].withFigure).sort((a, b) => a - b);
      // a song without a sung line has no line to show: B-roll is free there (the units may still show the images of the idea)
      if (grid.lines.length && without.length < range.min) problems.push(`only ${without.length} of the ${open.length} story and still units show no figure, at least ${range.min} are needed (about ${Math.round(share * 100)}%, B-roll): show the image of their line without the figure in more of them (for example units ${suggested.slice(0, 6).join(', ') || open.filter((unit) => units[unit.index].withFigure).slice(0, 6).map((unit) => unit.index).join(', ')})`);
      if (without.length > range.max) problems.push(`${without.length} of the ${open.length} story and still units show no figure, at most ${range.max}: put the figure back into some of them (for example units ${without.slice(-6).map((unit) => unit.index).join(', ')})`);
    }
    // never more than BROLL_RUN_MAX units without the figure in a row
    for (let at = 0; at < units.length; at += 1) {
      if (!units[at] || units[at].withFigure) continue;
      let end = at;
      while (end + 1 < units.length && units[end + 1] && !units[end + 1].withFigure) end += 1;
      if (end - at + 1 > BROLL_RUN_MAX) problems.push(`units ${at} to ${end}: ${end - at + 1} units without the figure in a row, at most ${BROLL_RUN_MAX}: put the figure into one of them`);
      at = end;
    }
    // no two B-roll units with the same picture (one message for each unit that repeats an earlier one)
    for (let b = 1; b < without.length; b += 1) {
      const y = units[without[b].index];
      const a = without.slice(0, b).findIndex((unit) => matchText(units[unit.index].plate) !== matchText(y.plate) && samePicture(units[unit.index].plate, y.plate));
      if (a >= 0) problems.push(`units ${without[a].index} and ${without[b].index}: the two pictures without the figure are nearly the same, show a different image in each`);
    }
  }
  const seenPlates = new Map();
  units.forEach((unit, index) => {
    if (!unit) return;
    const key = matchText(unit.plate);
    if (!seenPlates.has(key)) seenPlates.set(key, []);
    seenPlates.get(key).push(index);
  });
  for (const group of seenPlates.values()) if (group.length > 1) problems.push(`units ${group.join(' and ')}: the plates are identical, write a different picture for each unit`);

  // the types: at least six different ones from eight lines on, and no three lines in a row that open with the same type
  const typed = lines.map((entry) => (entry && entry.graphics.length ? entry.graphics[0].type : null));
  const used = new Set(lines.flatMap((entry) => (entry ? entry.graphics.map((device) => device.type) : [])));
  if (grid.lines.length >= TYPES_FROM_LINES && used.size < TYPES_MIN) problems.push(`the film uses only ${used.size} different graphic types, use at least ${TYPES_MIN} (${GRAPHIC_TYPES.filter((type) => !used.has(type)).slice(0, 6).join(', ')} are free)`);
  for (let at = 2; at < typed.length; at += 1) {
    if (typed[at] && typed[at] === typed[at - 1] && typed[at] === typed[at - 2]) {
      problems.push(`lines ${at - 2}, ${at - 1} and ${at} all open with a ${typed[at]}: change the first graphic of line ${at - 1} (never the same type three lines in a row)`);
      // one message for a long run: jump past it
      while (at + 1 < typed.length && typed[at + 1] === typed[at]) at += 1;
    }
  }
}

// WP52a: the complete parts of an answer that was cut off (at the limit of tokens) or broke off (a JSON error in the middle): the object read as far as it goes.
// A value that was cut is left out, except the lists at the top (SALVAGE_LISTS), which keep their complete entries; a code fence or words before the object
// do not matter. Returns { data, cut } where `cut` says that the object did not end (data null where not even the object began). `lists`: the names of
// the lists that keep their complete entries (the event video passes its own, lib/event-video/plan.js).
const SALVAGE_LISTS = Object.freeze(['units', 'lines', 'chapters']);
function salvageJson(text, lists = SALVAGE_LISTS) {
  const raw = String(text || '');
  const open = raw.indexOf('{');
  if (open < 0) return { data: null, cut: false };
  let at = open;
  class Cut {
    constructor(partial) {
      this.partial = partial;
    }
  }
  const space = () => {
    while (at < raw.length && /\s/.test(raw[at])) at += 1;
  };
  const string = () => {
    let end = at + 1;
    while (end < raw.length && raw[end] !== '"') end += raw[end] === '\\' ? 2 : 1;
    if (end >= raw.length) throw new Cut(undefined);
    let value;
    try {
      value = JSON.parse(raw.slice(at, end + 1));
    } catch (_) {
      throw new Cut(undefined);
    }
    at = end + 1;
    return value;
  };
  const literal = () => {
    const rest = raw.slice(at, at + 40);
    const match = /^(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)/.exec(rest);
    // a literal that reaches the end of the text may have been cut ("1" of "12", "tru")
    if (!match || at + match[0].length >= raw.length) throw new Cut(undefined);
    at += match[0].length;
    return JSON.parse(match[0]);
  };
  function value(depth) {
    space();
    if (at >= raw.length) throw new Cut(undefined);
    if (raw[at] === '{') return object(depth);
    if (raw[at] === '[') return array(depth);
    if (raw[at] === '"') return string();
    return literal();
  }
  function object(depth) {
    at += 1;
    const out = {};
    for (;;) {
      space();
      if (raw[at] === '}') {
        at += 1;
        return out;
      }
      if (raw[at] !== '"') throw new Cut(out);
      let key;
      try {
        key = string();
      } catch (_) {
        throw new Cut(out);
      }
      space();
      if (raw[at] !== ':') throw new Cut(out);
      at += 1;
      try {
        out[key] = value(depth + 1);
      } catch (err) {
        if (!(err instanceof Cut)) throw err;
        if (depth === 0 && lists.includes(key) && Array.isArray(err.partial)) out[key] = err.partial;
        throw new Cut(out);
      }
      space();
      if (raw[at] === ',') at += 1;
      else if (raw[at] !== '}') throw new Cut(out);
    }
  }
  function array(depth) {
    at += 1;
    const out = [];
    for (;;) {
      space();
      if (raw[at] === ']') {
        at += 1;
        return out;
      }
      try {
        out.push(value(depth + 1));
      } catch (err) {
        if (!(err instanceof Cut)) throw err;
        throw new Cut(out);
      }
      space();
      if (raw[at] === ',') at += 1;
      else if (raw[at] !== ']') throw new Cut(out);
    }
  }
  try {
    const data = value(0);
    return { data: isObject(data) ? data : null, cut: false };
  } catch (err) {
    if (!(err instanceof Cut)) throw err;
    return { data: isObject(err.partial) ? err.partial : null, cut: true };
  }
}

// Keep raw entries only when their reader accepts them without a hard problem.
function validParts(data, options) {
  if (!isObject(data)) return {};
  const { grid, figure } = options;
  const read = readData(data, options);
  const out = { ...data };
  const bad = (prefix) => read.problems.some((problem) => prefix.test(problem));
  for (const [key, prefix] of [['treatment', /^treatment:/], ['hud', /^hud[.:]/], ['endcard', /^endcard[ .:]/], ['figure_short', /^figure_short:/]]) {
    if (bad(prefix) || (key === 'endcard' && !read.content.endcard)) delete out[key];
  }
  for (const [key, field, count, label] of [['units', 'index', grid.units.length, 'unit'], ['lines', 'index', grid.lines.length, 'line'], ['chapters', 'section', grid.sections.length, 'chapter']]) {
    if (!Array.isArray(data[key])) {
      delete out[key];
      continue;
    }
    out[key] = [...indexedEntries(data[key], count, field).values()].filter((entry) => {
      const index = entry[field];
      return read.content[key][index] && !bad(new RegExp(`^${label} ${index}(?:[ :,(])`));
    });
  }
  return out;
}

// WP52a: the kept parts of an answer that was cut off and the answer of the try after it in one object: the kept parts win, the second answer fills in what is
// missing (its entries by their index; one without an index is left out, its place in the list says nothing).
function mergeAnswers(kept, more, options) {
  kept = validParts(kept, options);
  more = validParts(more, options);
  const out = { ...more, ...kept };
  for (const [key, field] of [['units', 'index'], ['lines', 'index'], ['chapters', 'section']]) {
    const byIndex = indexedEntries(more[key], Infinity, field);
    for (const [index, entry] of indexedEntries(kept[key], Infinity, field)) byIndex.set(index, entry);
    if (byIndex.size) out[key] = [...byIndex.entries()].sort((a, b) => a[0] - b[0]).map(([, entry]) => entry);
  }
  return out;
}

// Reads the answer of the model. Returns
//   { ok, content, problems, notes }
// content: { treatment, hud, chapters, units, lines, endcard, figureShort } where an entry the answer did not deliver in a usable way is null and everything else is cut to the
// limits (so it can be used as it is); problems: what is wrong, for the second try; notes: what the code corrected without asking again. `brollShare` (WP52a): the
// share of B-roll asked for; `brief`: the idea (a B-roll unit without a line may show its image).
function readAnswer(text, options) {
  const data = planLib.parseJsonAnswer(text);
  return readData(isObject(data) ? data : null, options);
}

// The same for an answer that is already an object (WP52a: the complete parts of a cut answer, merged with the second one).
function readData(data, { grid, figure, guest = null, brollShare = DEFAULT_BROLL_SHARE, brief = '' }) {
  const problems = [];
  const notes = [];
  if (!isObject(data)) return { ok: false, content: null, problems: ['The answer is not a JSON object.'], notes };
  const shortGiven = figure.hasShort ? figure.short : '';
  let figureShort = shortGiven;
  if (!shortGiven) {
    figureShort = graphicsLib.cleanText(data.figure_short, 600);
    if (!figureShort) problems.push('figure_short: missing (the figure has no SHORT form, write one; the code puts it in for [FIGURE] in MWS and wider units)');
  }
  const treatment = graphicsLib.cleanText(data.treatment, 2000);
  if (!treatment) problems.push('treatment: missing');
  const hud = readHud(data.hud, grid, figure, problems);
  const chapters = readChapters(data.chapters, grid, problems);
  const units = readUnitEntries(data.units, grid, figure, figureShort || deriveShort(figure.full), problems, notes, { brief, guest });
  const lines = readLineEntries(data.lines, grid, problems);
  const endcard = readEndcard(data.endcard, problems);
  // a song without lines (WP48) has no entries of lines, but its hook and the share of the figure count all the same
  if (units.length && (lines.length || !grid.lines.length)) checkWhole({ grid, units, lines, brollShare }, problems);
  if (FORBIDDEN_WORD.test(treatment) && !FORBIDDEN_WORD.test(`${figure.full} ${figure.short}`)) problems.push('treatment: has the word "young"');
  return { ok: true, content: { treatment, hud, chapters, units, lines, endcard, figureShort }, problems, notes };
}

/* ---------- plain values for what the model did not deliver ---------- */

const NUMBER_WORDS = Object.freeze({
  ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20, thirty: 30, forty: 40, fifty: 50,
  sixty: 60, seventy: 70, eighty: 80, ninety: 90, hundred: 100, thousand: 1000, million: 1000000,
  zehn: 10, elf: 11, zwölf: 12, zwanzig: 20, dreissig: 30, vierzig: 40, fünfzig: 50, sechzig: 60, siebzig: 70, achtzig: 80, neunzig: 90, hundert: 100, tausend: 1000,
  diez: 10, veinte: 20, treinta: 30, cuarenta: 40, cincuenta: 50, sesenta: 60, setenta: 70, ochenta: 80, noventa: 90, cien: 100, mil: 1000, millón: 1000000
});
const PERCENT_WORDS = /^(%|percent|prozent|ciento|por)$/i;
const plainWord = (word) => String(word).replace(/^[^\p{L}\p{N}%]+|[^\p{L}\p{N}%]+$/gu, '');

// The first number a line says: a figure ("2,048", "64%") or a number word ("forty"); { at (word index), value, percent } or null.
function numberInLine(line) {
  for (let at = 0; at < line.words.length; at += 1) {
    const word = plainWord(line.words[at].text);
    const lower = word.toLowerCase();
    let value = null;
    if (/^\d[\d.,]*%?$/.test(word)) value = Math.round(Number(word.replace(/%$/, '').replace(/,/g, '')));
    else if (Object.prototype.hasOwnProperty.call(NUMBER_WORDS, lower)) value = NUMBER_WORDS[lower];
    if (value === null || !Number.isFinite(value)) continue;
    const next = line.words[at + 1] ? plainWord(line.words[at + 1].text) : '';
    return { at, value, percent: word.endsWith('%') || PERCENT_WORDS.test(next), noun: next && !PERCENT_WORDS.test(next) ? next : '' };
  }
  return null;
}

const CHAPTER_NAMES = Object.freeze({ intro: 'INTRO', verse: 'VERSE', chorus: 'CHORUS', bridge: 'BRIDGE', drop: 'THE DROP', outro: 'OUTRO' });
const ROMAN = Object.freeze(['I', 'II', 'III', 'IV', 'V', 'VI', 'VII', 'VIII', 'IX', 'X', 'XI', 'XII', 'XIII', 'XIV', 'XV', 'XVI', 'XVII', 'XVIII', 'XIX', 'XX']);
const roman = (number) => ROMAN[number - 1] || String(number);

function plainChapter(section, grid) {
  const same = grid.sections.filter((item) => item.kind === section.kind);
  const name = CHAPTER_NAMES[section.kind] || section.kind.toUpperCase();
  return { name: same.length > 1 ? `${name} ${roman(same.indexOf(section) + 1)}` : name, look: '', set: '', light: '' };
}

const clockOf = (seconds) => {
  const total = Math.max(0, Math.round(seconds));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
};

// Small words that make a poor title (English, German, Spanish).
const TITLE_SKIP = new Set([
  'a', 'an', 'the', 'of', 'in', 'on', 'and', 'about', 'with', 'to', 'for', 'who', 'that', 'is', 'are', 'ein', 'eine', 'einer', 'der', 'die', 'das', 'und', 'von', 'über', 'mit', 'zu',
  'für', 'un', 'una', 'el', 'la', 'los', 'las', 'de', 'y', 'sobre', 'con', 'para'
]);

function plainHud(grid, figure, brief, theme) {
  const sections = grid.sections.length;
  const words = squash(brief).replace(/[^\p{L}\p{N} '-]/gu, ' ').split(/\s+/).filter(Boolean);
  const title = fit(words.filter((word) => !TITLE_SKIP.has(word.toLowerCase())).slice(0, 3).join(' ').toUpperCase(), HUD_LIMITS.title) || 'MUSIC VIDEO';
  const name = figure.hudName || 'AI';
  const ticker = [
    `DURATION ${clockOf(grid.duration)}`,
    grid.bpm ? `TEMPO ${Math.round(grid.bpm)} BPM` : 'TEMPO: LIVE',
    `CHAPTERS ${sections}`,
    `LINES ${grid.lines.length}`,
    `CUTS ${grid.cuts.length}`,
    `FIGURE: ${name}`,
    `LOOK: ${themes.get(theme).label.toUpperCase()}`,
    'AI-GENERATED',
    'MODE: LIVE'
  ].map((entry) => fit(entry, TICKER.limit));
  return {
    title,
    counterLabel: 'CHAPTER',
    counterValues: Array.from({ length: sections }, (_item, at) => at + 1),
    console: fit(`${title} · ${name} CONSOLE`, HUD_LIMITS.console),
    figure: name,
    instancesLabel: '',
    instancesValues: null,
    ticker
  };
}

// The pictures of a unit by its kind and place when the model wrote none: a plain plate from the figure and the line (framing, identity, action, light, the endings).
// The first five of the variants are views of the face (for the sung units), all eight are places (for the others); with the seven lights no two units of a film of
// 50 units get the same plate.
const PLAIN_VARIANTS = Object.freeze([
  'seen from the front',
  'seen slightly from the left',
  'seen slightly from the right',
  'seen from a little below',
  'seen from a little above',
  'seen through a glass pane',
  'seen over a table with a lit screen',
  'seen against a window with daylight'
]);
const PLAIN_VIEWS = 5;
const PLAIN_LIGHTS = Object.freeze(['soft window light', 'warm tungsten light', 'cold blue dusk light', 'hard side light', 'neon glow from the side', 'overcast daylight', 'low golden light']);
const PLAIN_SUNG_FRAMINGS = Object.freeze(['CU', 'MCU']);
const PLAIN_MOTIONS = Object.freeze([
  'Slow push-in with gentle handheld movement, ending on a calm close frame.',
  'Smooth sideways dolly, the subject stays in frame and ends facing the lens.',
  'Slow pull-back that reveals the surroundings and ends on a wide, still frame.',
  'Slight orbit around the subject, ending on the starting side with a steady frame.'
]);
const PLAIN_FRAMINGS = Object.freeze({ performance: 'CU', story: 'MS', still: 'MCU' });
const PLAIN_SUBJECTS = Object.freeze(['center', 'left', 'center', 'right']);
const MOODS = Object.freeze({ low: 'calm and intimate', medium: 'focused', high: 'intense, open and loud' });

function plainUnit(unit, grid, figure, short, chapter, guest = null) {
  if (unit.voice === 'duet' && guest) {
    return { framing: 'MS', withFigure: true, withLead: true, withGuest: true, subject: 'center',
      plate: `MS, 35 mm lens, ${formText(short || figure.full)} and ${formText(guest.short || guest.full)}, side by side facing the camera, both faces and entire mouths visible, ${chapter ? [chapter.set, chapter.light].filter(Boolean).join(', ') : 'a quiet stage, soft cinematic light'}, ${NO_TEXT_PLATE}`, motion: '' };
  }
  if (unit.voice === 'guest' && guest) {
    const entry = plainUnit(unit, grid, guest, guest.short || deriveShort(guest.full), chapter);
    return { ...entry, withLead: false, withGuest: true };
  }
  const framing = unit.index === 0 ? 'CU' : unit.kind === 'performance' ? PLAIN_SUNG_FRAMINGS[unit.clip % PLAIN_SUNG_FRAMINGS.length] : PLAIN_FRAMINGS[unit.kind];
  const identity = CLOSE_FRAMINGS.includes(framing) ? figure.full : short;
  const peak = Math.max(0, ...grid.units.map((item) => item.energy));
  const mood = MOODS[planLib.energyWord(unit.energy, peak)];
  // (WP52a: without the words that must never be shown literally, such as needle, vein or blood)
  const line = unit.lines.length ? squash(grid.lines[unit.lines[0]].text.split(/\s+/).filter((word) => !NEVER_LITERAL.test(normToken(word))).join(' ')) : '';
  // a unit on a line of a choir (WP48): the figure listens, she does not sing
  const choir = unit.lines.some((index) => grid.lines[index].voice === 'choir');
  const look = chapter ? [chapter.look, chapter.set, chapter.light].filter(Boolean).join(', ') : '';
  const lens = framing === 'CU' || framing === 'ECU' ? '85 mm lens' : '35 mm lens';
  const light = PLAIN_LIGHTS[unit.index % PLAIN_LIGHTS.length];
  const action =
    unit.kind === 'performance'
      ? `singing to the camera, the mouth open, the face and the whole mouth fully visible, facing the camera or slightly turned, nothing in front of the mouth, an expression that is ${mood}, ${PLAIN_VARIANTS[unit.index % PLAIN_VIEWS]}, ${light}`
      : `${line ? (choir ? `in a scene that illustrates the line ${guest ? guest.name || 'the guest' : 'a choir'} sings: ${line}, listening with the mouth closed` : `in a scene that illustrates the sung line: ${line}`) : `in a quiet scene of the film, ${mood}`}, ${PLAIN_VARIANTS[unit.index % PLAIN_VARIANTS.length]}, ${light}`;
  const plate = [`${framing}, ${lens}`, identity, look, action, 'photographic film still, cinematic light, natural colour, film grain', NO_TEXT_PLATE].filter(Boolean).join(', ');
  return {
    framing,
    withFigure: true,
    ...(guest ? { withLead: true, withGuest: false } : {}),
    subject: unit.kind === 'performance' ? 'center' : PLAIN_SUBJECTS[unit.index % PLAIN_SUBJECTS.length],
    plate: plate.slice(0, MAX_PLATE),
    motion: unit.kind === 'story' ? `${PLAIN_MOTIONS[unit.index % PLAIN_MOTIONS.length]} ${NO_TEXT_MOTION}` : ''
  };
}

// WP52a: a plain picture without the figure for a unit the code suggests for B-roll: the image words of its line (never a literal needle, vein, blood ..., never
// the name of the figure), one of the big scenes, the set of the chapter and a light, wide; the motion is a hard one.
const PLAIN_BROLL_SCENES = Object.freeze([
  'an explosion of light and glass shards',
  'a flood of blue light and data pouring through a night street',
  'a wall of glowing screens that flicker on one by one',
  'a storm of sparks over a dark city',
  'a tunnel of light rushing past',
  'a night sky crossed by lines of light'
]);
const PLAIN_BROLL_MOTIONS = Object.freeze([
  'Fast push-in as the light bursts outward toward the lens, ending on a wide frame full of sparks.',
  'Fast sideways tracking shot as the flood of light rushes past, ending on a wide frame.',
  'Rapid pull-back that reveals the whole scene as it erupts, ending on a still wide frame.',
  'Fast crane up through the scene as it lights up, ending high above it.'
]);
const NEVER_LITERAL = /^(needles?|veins?|blood|bloody|bleeding|poison|drugs?|injections?|inject|wounds?|guns?|knife|knives|bullets?|kill|killed|killing|dead|death|die|dying|suicide|weapons?)$/i;

// The words of a line that make a picture: the longest content words (at most three), without the name of the figure and the words that must never be shown literally.
function imageWords(text, figure) {
  const name = normToken(figure.name || '');
  const words = [];
  for (const word of contentWords(text)) if (word.length >= 4 && word !== name && !NEVER_LITERAL.test(word) && !words.includes(word)) words.push(word);
  return words.sort((a, b) => b.length - a.length).slice(0, 3);
}

function plainBroll(unit, grid, figure, chapter) {
  const words = imageWords(unit.lines.map((at) => grid.lines[at].text).join(' '), figure);
  const scene = PLAIN_BROLL_SCENES[unit.index % PLAIN_BROLL_SCENES.length];
  const light = PLAIN_LIGHTS[unit.index % PLAIN_LIGHTS.length];
  const set = chapter && chapter.set && !holdsForm(chapter.set, figure.full) && !holdsForm(chapter.set, figure.short) &&
    !(figure.name && new RegExp(`\\b${escapeRegExp(figure.name)}\\b`, 'i').test(chapter.set)) ? chapter.set : '';
  const plate = ['WS, 24 mm lens, no people', words.length ? `a cinematic image of "${words.join(' ')}": ${scene}` : scene, set, light, 'photographic film still, cinematic light, natural colour, film grain', NO_TEXT_PLATE].filter(Boolean).join(', ');
  return {
    framing: 'WS',
    withFigure: false,
    subject: 'center',
    plate: plate.slice(0, MAX_PLATE),
    motion: unit.kind === 'story' ? `${PLAIN_BROLL_MOTIONS[unit.index % PLAIN_BROLL_MOTIONS.length]} ${NO_TEXT_MOTION}` : '',
    shows: words.join(' ') || scene
  };
}

// The identity text goes into a plate that lacks it: after the framing at the start (framing and lens first, then the figure), else in front.
function withIdentity(plate, framing, form) {
  const start = /^\s*([^,]*\b(?:ECU|CU|MCU|MS|MWS|WS|FS|EWS|OTS)\b[^,]*(?:,\s*[^,]*\blens\b[^,]*)?)\s*,\s*/i.exec(plate);
  return start ? `${start[1]}, ${form}, ${plate.slice(start[0].length)}` : `${framing}, ${form}, ${plate}`;
}

// What the node mends in an entry of the answer after the last try, so that it can be used: the identity text of the figure in a plate that lacks it, the word "young"
// out of the pictures (it never reaches a picture model), a plate that is too long cut at a comma. The answer was told about all of it; this is for what stays wrong.
function repairUnit(entry, figure, short, guest = null, unit = null) {
  if (unit?.voice === 'duet' && guest) entry = { ...entry, framing: ['MS', 'MCU'].includes(entry.framing) ? entry.framing : 'MS', withFigure: true, withLead: true, withGuest: true };
  let plate = entry.plate;
  if (guest) plate = guestPlate(plate, entry.framing, unit, figure, short, guest, entry.withLead ?? entry.withFigure, entry.withGuest === true, () => {});
  const form = CLOSE_FRAMINGS.includes(entry.framing) ? figure.full : short || figure.full;
  if (entry.withFigure && (!guest || (entry.withLead ?? entry.withFigure)) && !holdsForm(plate, form)) plate = withIdentity(plate, entry.framing, squash(form).replace(/[.;:,\s]+$/, ''));
  const clean = (text) => text.replace(/\byoung\s+/gi, '').replace(/\byoung\b/gi, '');
  if (!FORBIDDEN_WORD.test(`${figure.full} ${figure.short} ${guest?.full || ''} ${guest?.short || ''}`)) plate = clean(plate);
  if (characters(plate) > MAX_PLATE) {
    const room = plate.slice(0, MAX_PLATE - NO_TEXT_PLATE.length - 4);
    plate = `${room.slice(0, Math.max(room.lastIndexOf(','), room.length * 0.6))}, ${NO_TEXT_PLATE}`;
  }
  return { ...entry, plate, motion: FORBIDDEN_WORD.test(`${figure.full} ${figure.short} ${guest?.full || ''} ${guest?.short || ''}`) ? entry.motion : clean(entry.motion) };
}

// The graphics of a line without an entry: a counter for a number in the line, else a tag with the first words of the line (at most 18 characters, about 210 px: it finds
// room beside a face in a close-up even when the tail of the line before is still on the screen); the key word is the longest one.
const PLAIN_TAG_CHARS = 18;
function plainLine(line) {
  const key = longestWord(line);
  const bare = (index) => plainWord(line.words[index].text);
  const number = numberInLine(line);
  const graphics = [];
  if (number) {
    const label = number.noun ? number.noun.toUpperCase().slice(0, LIMITS.counter.label) : 'COUNT';
    graphics.push({ key: number.at, type: 'counter', label, format: number.percent ? 'percent' : 'int', from: 0, to: number.percent ? clamp(number.value, 0, 999) : number.value });
  } else {
    graphics.push({ key, type: 'tag', text: fit(line.words.map((_word, at) => bare(at)).filter(Boolean).slice(0, 3).join(' ').toUpperCase(), PLAIN_TAG_CHARS) || 'LIVE' });
  }
  const rows = [];
  const picked = line.words.map((_word, at) => ({ at, text: bare(at) })).filter((item) => item.text.length >= 3).sort((a, b) => b.text.length - a.text.length || a.at - b.at).slice(0, line.words.length >= 5 ? 2 : 1).sort((a, b) => a.at - b.at);
  for (const item of picked) rows.push({ text: fit(item.text.toUpperCase(), LIMITS.display.text), size: rows.length ? 'l' : 'xl', box: false });
  return { key, display: rows.length ? { style: 'condensed', rows } : null, graphics };
}

// Enforce the picture rules after the last answer. Every replaced unit counts as plain.
function enforcePictures(done, read, { grid, figure, guest = null, brief, brollShare }) {
  const { content, fallbacks } = done;
  const suggested = suggestBroll(grid, brollShare);
  const replace = (index, without = suggested.has(index)) => {
    const unit = grid.units[index];
    content.units[index] = without && index !== 0 && unit.kind !== 'performance'
      ? plainBroll(unit, grid, figure, content.chapters[unit.section])
      : plainUnit(unit, grid, figure, content.figureShort, content.chapters[unit.section], guest);
    if (!fallbacks.units.includes(index)) fallbacks.units.push(index);
  };
  for (const problem of read.problems || []) {
    const match = /^unit (\d+)(?:[ :,(])/.exec(problem);
    if (match) replace(Number(match[1]));
  }
  const pictureProblems = () => {
    const problems = [];
    checkWhole({ grid, units: content.units, lines: content.lines, brollShare }, problems);
    return problems.filter((problem) => !/^lines? |^the film uses/.test(problem));
  };
  let problems = pictureProblems();
  if (problems.some((problem) => /only|at most|on the screen|in a row|this film has no/.test(problem))) {
    grid.units.forEach((unit) => {
      if (content.units[unit.index].withFigure === suggested.has(unit.index)) replace(unit.index);
    });
  }
  // Repeated plates get a different checked scene, rather than a contradictory identity.
  for (let pass = 0; pass < 3; pass += 1) {
    problems = pictureProblems();
    if (!problems.length) break;
    for (const problem of problems) {
      const indexes = /^units? ([\d and]+)/.exec(problem);
      if (indexes) for (const index of indexes[1].match(/\d+/g)) replace(Number(index));
    }
  }
  fallbacks.units.sort((a, b) => a - b);
  // Read the final prompts again, including identities in units without the figure.
  const raw = content.units.map((entry, index) => ({ ...entry, index, with_figure: guest ? entry.withLead ?? entry.withFigure : entry.withFigure, ...(guest ? { with_guest: entry.withGuest === true } : {}) }));
  const local = [];
  readUnitEntries(raw, grid, figure, content.figureShort, local, [], { brief, guest });
  return [...local, ...pictureProblems()];
}

// Completes the content: every entry the answer did not deliver is made from the figure and the line. Returns { content, fallbacks } where `fallbacks` says what was made so:
//   { units: [index], lines: [index], chapters: [index], hud: bool, treatment: bool }
// `broll` (WP52a): the units the code suggests for B-roll (suggestBroll); a missing one of them becomes a plain picture without the figure.
function completeContent(content, { grid, figure, guest = null, brief = '', theme = themes.DEFAULT, broll = suggestBroll(grid) }) {
  const base = content || { treatment: '', hud: null, chapters: [], units: [], lines: [], endcard: null, figureShort: '' };
  const short = figure.short || base.figureShort || deriveShort(figure.full);
  const fallbacks = { units: [], lines: [], chapters: [], hud: false, treatment: !base.treatment };
  const chapters = grid.sections.map((section, at) => {
    if (base.chapters[at]) return base.chapters[at];
    fallbacks.chapters.push(at);
    return plainChapter(section, grid);
  });
  const units = grid.units.map((unit, at) => {
    if (base.units[at]) return repairUnit(base.units[at], figure, short, guest, unit);
    fallbacks.units.push(at);
    return broll.has(at) ? plainBroll(unit, grid, figure, chapters[unit.section]) : plainUnit(unit, grid, figure, short, chapters[unit.section], guest);
  });
  const lines = grid.lines.map((line, at) => {
    if (base.lines[at] && base.lines[at].graphics.length) return base.lines[at];
    fallbacks.lines.push(at);
    return plainLine(line);
  });
  const plain = plainHud(grid, figure, brief, theme);
  fallbacks.hud = !base.hud;
  const given = base.hud || {};
  const hud = {
    title: given.title || plain.title,
    counterLabel: given.counterLabel || plain.counterLabel,
    counterValues: given.counterValues || plain.counterValues,
    console: given.console || plain.console,
    figure: given.figure || plain.figure,
    instancesLabel: given.instancesLabel || (given.instancesValues ? 'INSTANCES' : plain.instancesLabel),
    instancesValues: given.instancesValues || plain.instancesValues,
    ticker: given.ticker && given.ticker.length >= TICKER.min ? given.ticker : [...(given.ticker || []), ...plain.ticker].slice(0, TICKER.max)
  };
  if (!given.counterValues && base.hud) fallbacks.hud = true;
  return { content: { treatment: base.treatment, hud, chapters, units, lines, endcard: base.endcard, figureShort: short }, fallbacks };
}

/* ---------- graphics v1 ---------- */

// How long a device lives: from its own word to at most the end of the line after next, or this long after the end of its own line, never beyond the chapter;
// the big words go a little after their line. The code tries these tails one after the other until the layout leaves nothing out (see layoutLoop).
const DEVICE_TAILS = Object.freeze([2.5, 1.6, 1.0, 0.5]);
const DISPLAY_TAIL_S = 0.5;
const MIN_LIFE_S = 1.6;
const MIN_DISPLAY_LIFE_S = 1.0;
const SUBJECT_X = Object.freeze({ left: 0.27, center: 0.5, right: 0.73 });
const PUNCH_CENTER_Y = 0.42;
const REC_TEXT = 'REC · CAM A · 24 FPS · ISO 800';

// The band of the screen a type likes (top, middle, bottom) on the side that is away from the figure; the layout takes the next free place when it is taken.
const BAND = Object.freeze({
  counter: 'bottom', tag: 'mid', stamp: 'mid', toggle: 'bottom', progress: 'bottom', clock: 'top', stopwatch: 'bottom', notification: 'top',
  chart: 'mid', spec: 'mid', blueprint: 'bottom', terminal: 'bottom', chat: 'mid', voice: 'bottom', list: 'mid', strike: 'top'
});
const slotOf = (band, side) => (band === 'mid' ? side : `${band}-${side}`);

// The places of the devices of one line: the preferred one first, then the others, none twice within a line.
function positionFor(type, side, taken) {
  if (type === 'strike') return 'top';
  if (type === 'pin') return 'center';
  const other = side === 'left' ? 'right' : 'left';
  const band = BAND[type] || 'mid';
  const order = [slotOf(band, side), slotOf('mid', side), slotOf('top', side), slotOf('bottom', side), slotOf(band, other), slotOf('mid', other), slotOf('top', other), slotOf('bottom', other)];
  const place = order.find((slot) => !taken.has(slot)) || order[0];
  taken.add(place);
  return place;
}

const unitAtTime = (grid, time) => grid.units.find((unit) => time >= unit.start - 1e-6 && time < unit.end - 1e-6) || grid.units[grid.units.length - 1];

const normToken = (word) => String(word).toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');

// The first word of the line that a row of the big words says (the display appears with it); the key word of the line when none matches.
function displayKey(display, line, fallback) {
  const wanted = new Set(display.rows.flatMap((row) => row.text.split(' ').map(normToken)).filter(Boolean));
  const at = line.words.findIndex((word) => wanted.has(normToken(word.text)));
  return at >= 0 ? at : fallback;
}

// The graphics (graphics v1) from the grid and the complete content. `tail`: how long a device lives after its line (DEVICE_TAILS).
// Returns { graphics, info } where info maps the id of every device to { line, key, type, unit }.
function buildGraphics({ grid, content, figure, theme, accent, hudLanguage, tail = DEVICE_TAILS[0] }) {
  const style = themes.resolve(theme);
  const language = HUD_LANGUAGES[hudLanguage] || HUD_LANGUAGES.en;
  const cuts = grid.cuts.map((cut) => {
    const unit = grid.units[cut.unit];
    const entry = content.units[cut.unit];
    const out = {
      start: cut.start,
      end: cut.end,
      kind: unit.kind,
      ...(unit.voice === 'duet' ? { voice: 'duet' } : {}),
      unit: unit.index,
      crop: { scale: cut.zoom, x: cut.zoom > 1 && entry.withFigure ? SUBJECT_X[entry.subject] : 0.5, y: cut.zoom > 1 && entry.withFigure ? PUNCH_CENTER_Y : 0.5 },
      subject: entry.withFigure ? entry.subject : 'none',
      transition: cut.transition
    };
    if (entry.withFigure) out.framing = entry.framing;
    return out;
  });
  const lines = grid.lines.map((line, at) => ({ start: line.start, end: line.end, key: content.lines[at].key, words: line.words }));

  const devices = [];
  const info = new Map();
  grid.lines.forEach((line, at) => {
    const entry = content.lines[at];
    const chapterEnd = grid.sections[line.section].end;
    const after = grid.lines[Math.min(at + 2, grid.lines.length - 1)];
    const reach = Math.min(after.end, line.end + tail, chapterEnd, grid.duration + 0.4);
    // the side away from the figure at the key word; with the figure in the middle the sides take turns from line to line
    const figureAt = (time) => {
      const unit = content.units[unitAtTime(grid, time).index];
      return unit.withFigure ? unit.subject : null;
    };
    const keyTime = line.words[Math.min(entry.key, line.words.length - 1)].start;
    const subject = figureAt(keyTime);
    const side = subject === 'left' ? 'right' : subject === 'right' ? 'left' : at % 2 ? 'left' : 'right';
    const taken = new Set();
    if (entry.display) {
      const key = displayKey(entry.display, line, entry.key);
      const start = line.start;
      const end = round3(Math.max(start + MIN_DISPLAY_LIFE_S, Math.min(line.end + DISPLAY_TAIL_S, chapterEnd, grid.duration + 0.4)));
      const position = entry.display.style === 'around' ? 'around' : slotOf('top', side);
      if (position !== 'around') taken.add(position);
      const id = `d${at}`;
      devices.push({ id, line: at, key, start: round3(start), end, type: 'display', position, style: entry.display.style, rows: entry.display.rows });
      info.set(id, { line: at, key, type: 'display', unit: unitAtTime(grid, line.words[key].start).index });
    }
    entry.graphics.forEach((graphic, n) => {
      const word = line.words[Math.min(graphic.key, line.words.length - 1)];
      const start = word.start;
      const end = round3(Math.max(start + MIN_LIFE_S, Math.min(reach, start + 12)));
      const { key, type, ...body } = graphic;
      const id = `g${at}${'abc'[n]}`;
      const device = { id, line: at, key, start: round3(start), end: Math.min(end, round3(grid.duration + 0.4)), type, position: positionFor(type, side, taken), ...body };
      if (type === 'toggle') {
        const last = line.words[line.words.length - 1].start;
        device.flips = device.end - device.start >= 1.2 ? [round3(clamp(last, device.start + 0.6, device.end - 0.4))] : [];
      }
      devices.push(device);
      info.set(id, { line: at, key, type, unit: unitAtTime(grid, start).index });
    });
  });

  // the through-line counters: one value per chapter, from the start of the chapter
  const steps = (values) => (values ? grid.sections.map((section, at) => ({ at: at === 0 ? 0 : section.start, value: values[at] })) : []);
  const hud = {
    title: content.hud.title,
    counter: { label: content.hud.counterLabel, pad: 2, steps: steps(content.hud.counterValues) },
    console: content.hud.console,
    chapters: grid.sections.map((section, at) => ({ start: section.start, end: section.end, name: content.chapters[at].name })),
    figure: content.hud.figure,
    ticker: content.hud.ticker,
    rec: REC_TEXT,
    drops: grid.drops
  };
  if (content.hud.instancesValues) hud.instances = { label: content.hud.instancesLabel || 'INSTANCES', steps: steps(content.hud.instancesValues) };

  const given = content.endcard || {};
  const note = `${language.label} · ${language.note}`;
  const own = given.lines || [];
  const endLines = figure.credit ? [...own.slice(0, 1), note, figure.credit] : [...own.slice(0, 2), note];
  const graphics = {
    version: 1,
    duration: grid.duration,
    fps: FPS,
    width: graphicsLib.WIDTH,
    height: graphicsLib.HEIGHT,
    accent: graphicsLib.accentFor(style, accent),
    theme: style,
    hud,
    music: grid.music,
    lines,
    cuts,
    graphics: devices,
    endcard: { seconds: 3, title: given.title || content.hud.title || language.label, lines: endLines.slice(0, 3) }
  };
  return { graphics, info };
}

// The finished graphics through the layout of the renderer (prepareGraphics): which devices it leaves out, and every other note it makes. Returns
//   { leftOut: [{ id, type, line, key, unit }], other: [message] }
const LEFT_OUT = /^the (\w+) "([^"]+)" \(([-\d.]+) to ([-\d.]+) s\) found no free place/;

function checkLayout(graphics, info) {
  const { warnings } = graphicsLib.prepareGraphics(graphics, { karaoke: false });
  const leftOut = [];
  const other = [];
  for (const warning of warnings) {
    const match = LEFT_OUT.exec(warning);
    if (match && info.has(match[2])) leftOut.push({ id: match[2], ...info.get(match[2]) });
    else other.push(warning);
  }
  return { leftOut, other };
}

// Builds the graphics with the longest life of the devices that leaves nothing out; if none does, the one that leaves out the fewest.
function layoutLoop(args) {
  let best = null;
  for (const tail of DEVICE_TAILS) {
    const built = buildGraphics({ ...args, tail });
    const check = checkLayout(built.graphics, built.info);
    if (!best || check.leftOut.length < best.check.leftOut.length) best = { ...built, check, tail };
    if (!check.leftOut.length) break;
  }
  return best;
}

// What the model is told about the devices the layout left out (the second try): for a device that is too wide for the room beside the face, the room and what would
// fit (or where to put the figure); for any other, that the screen was too full at that moment.
function layoutProblems(leftOut, content, { theme = themes.DEFAULT } = {}) {
  const sizes = typicalSizes(theme);
  return leftOut.map((device) => {
    const unit = content.units[device.unit];
    const where = unit ? ` (${unit.withFigure ? unit.framing : 'no figure'})` : '';
    if (device.type === 'display') return `line ${device.line}: the big words found no free place in unit ${device.unit}${where}: use fewer or shorter rows or skip them`;
    const full = `line ${device.line}: the ${device.type} found no free place in unit ${device.unit}${where}, there are too many graphics at the same time: take a graphic away from the lines around it or choose a smaller type`;
    if (!unit || !unit.withFigure || !sizes[device.type]) return full;
    const lanes = freeLanes({ framing: unit.framing, subject: unit.subject });
    const room = Math.max(lanes.left, lanes.right);
    if (narrowestWidth(device.type, sizes) <= room) return full;
    const fits = typesFitting(room, sizes);
    const remedies = [];
    if (fits.length) remedies.push(`choose a smaller type (${fits.join(', ')})`);
    if (unit.subject === 'center') remedies.push(`put the figure at the left or right of the picture in unit ${device.unit} ("subject")`);
    remedies.push(`make unit ${device.unit} wider (MS or more)`);
    return `line ${device.line}: the ${device.type} (about ${sizes[device.type].w} px wide) does not fit beside the face in unit ${device.unit} (${unit.framing}, figure ${unit.subject}: ${room} px are free): ${remedies.join(', or ')}`;
  });
}

/* ---------- the plan for the next nodes ---------- */

const NO_FIGURE_NOTE = 'The main person of the character sheet does not appear in this picture.';

// What a plate and a motion prompt of a unit with the figure that is not sung end with (see buildPlan).
const GUEST_RULE = '- Each performance unit shows exactly its singer: [FIGURE] alone for lead units, [GUEST] alone for guest units, facing the camera, face and entire mouth visible, framing ECU, CU, MCU or MS. Never put the other singer into that image. In story and still units either or both may appear, but both keep their lips closed and never speak or sing. The first reference sheet is the lead, the second is the guest.';
const SILENT_RULE = '- The figure moves her lips in performance units only: they alone get a lip sync, a moving mouth anywhere else runs against the song. In story and still units she never speaks or sings, the lips closed: show the line by what she does, not by her saying it; never write "says", "sings", "mid-phrase" or "lips parted" there.';
const SILENT_PLATE = 'The figure is not speaking or singing here: the lips are closed.';
const SILENT_MOTION = 'The figure does not speak or sing: the lips stay closed the whole time.';

// The shots (the JSON of "Cut to the beat"), the lists of prompts in the order of the units of each kind, and the graphics. `looped`: the result of layoutLoop.
// The reference model receives one continuous shot and the original song excerpt. Speaker labels follow the first entrance in this scene,
// while reference subjects always keep their fixed image order. Lyrics and entrance times are never shortened to satisfy the provider limit.
function duetPrompt({ unit, lines, figure, guest, scene = '', language = 'English', brief = '' }) {
  const selected = lines.filter((line) => (!unit.lines || unit.lines.includes(line.index)) && firstWordStart(line) >= unit.start - 1e-6 && lastWordEnd(line) <= unit.end + 1e-6)
    .slice().sort((a, b) => firstWordStart(a) - firstWordStart(b) || a.index - b.index);
  const roleOf = (line) => line.voice === 'choir' ? 'guest' : 'lead';
  const first = selected.length ? roleOf(selected[0]) : 'lead';
  const labels = { [first]: 'S1', [first === 'lead' ? 'guest' : 'lead']: 'S2' };
  const subject = { lead: '<Subject 1>', guest: '<Subject 2>' };
  const genderOf = (person, role) => {
    const read = (text) => {
      const female = /\b(woman|women|female|she|her|girl)\b/i.test(text);
      const male = /\b(man|men|male|he|him|his|guy|boy)\b/i.test(text);
      return { found: female || male, gender: female !== male ? (female ? 'female' : 'male') : null };
    };
    const own = read(`${person.full || ''} ${person.notes?.join(' ') || ''}`);
    if (own.found) return own.gender;
    // A brief may contain both people. Only clauses naming this person or role are evidence about their voice.
    const names = [role, person.name].filter(Boolean).map(escapeRegExp).join('|');
    return read(String(brief).split(/[.!?;\n]/).filter((part) => new RegExp(`\\b(?:${names})\\b`, 'i').test(part)).join(' ')).gender;
  };
  const genders = { lead: genderOf(figure, 'lead'), guest: genderOf(guest, 'guest') };
  const voice = (role) => genders[role] ? `the ${genders[role]} voice` : `the ${labels[role] === 'S1' ? 'first' : 'second'} voice`;
  const possessive = (role) => genders[role] === 'female' ? 'her' : genders[role] === 'male' ? 'his' : 'their';
  const timestamp = (time) => {
    const ms = Math.max(0, Math.round(time * 1000));
    return `${String(Math.floor(ms / 60000)).padStart(2, '0')}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}.${String(ms % 1000).padStart(3, '0')}`;
  };
  let previous = null;
  const events = selected.map((line) => {
    const role = roleOf(line);
    const other = role === 'lead' ? 'guest' : 'lead';
    const closing = previous && previous !== role ? `${subject[previous]} closes ${possessive(previous)} lips and ${possessive(previous)} mouth remains closed. ` : '';
    const lyric = String(line.text || '').replace(/\[\s*choir\s*\]\s*:?/gi, '').replace(/^\s*choir\s*:\s*/i, '').trim().replace(/^\(([\s\S]*)\)$/, '$1').trim();
    previous = role;
    return `At ${timestamp(firstWordStart(line) - unit.start)}, ${closing}${subject[role]} (${labels[role]}) sings to the camera, lip-synced to ${voice(role)} in Audio 1, <d>[${language}] ${lyric}</d> During this line the mouth of ${subject[other]} remains closed.`;
  }).join('\n');
  // The placeholders first, then the identity texts as whole words: a short form such as "Gu" must not be found inside "[FIGURE]" or "[GUEST]".
  let shot = String(scene).replace(PLACEHOLDER_ALL, subject.lead).replace(GUEST_PLACEHOLDER_ALL, subject.guest);
  for (const [person, token] of [[figure, subject.lead], [guest, subject.guest]]) {
    for (const form of [person.full, person.short].filter(Boolean).sort((a, b) => b.length - a.length)) {
      // A description longer than the scene cannot occur in it; avoid compiling an unbounded literal into a regular expression.
      if (formText(form).length > shot.length) continue;
      shot = shot.replace(new RegExp(`(?<![\\p{L}\\p{N}<\\[])${escapeRegExp(formText(form))}(?![\\p{L}\\p{N}>\\]])`, 'giu'), token);
    }
  }
  shot = squash(shot).replace(/[\s.,;]+$/, '');
  if (shot) shot += '.';
  const fixedShot = 'Both subjects stand side by side, facing the camera in a two-shot (MS or MCU), both faces and entire mouths fully visible. Both remain in frame throughout the entire shot. No cuts.';
  const render = (lead, second, set) => `${subject.lead} is ${squash(lead)} in Image 1. ${subject.guest} is ${squash(second)} in Image 2. Audio 1: fully_copy - Audio 1 is reused 1:1 as the complete final audio track of the video. It is a song excerpt with two singers: ${voice('lead').replace(/^the /, '')} (${labels.lead}) and ${voice('guest').replace(/^the /, '')} (${labels.guest}). ${subject.lead} sings only (${labels.lead}). ${subject.guest} sings only (${labels.guest}). No other audio, no subtitles, no on-screen text.\n\n[Shot 1] ${set ? `${set} ` : ''}${fixedShot}\n${events}`;
  let lead = figure.full; let second = guest.full;
  let result = render(lead, second, shot);
  if (result.length > 6999) {
    const room = Math.max(0, 6999 - render(lead, second, '').length - 1);
    shot = shot.slice(0, room);
    result = render(lead, second, shot);
  }
  if (result.length > 6999) {
    lead = fit(figure.short || deriveShort(figure.full), 190);
    second = fit(guest.short || deriveShort(guest.full), 190);
    result = render(lead, second, '');
  }
  if (result.length > 6999) throw Object.assign(new Error('The duet lyrics and identities exceed the 7000-character reference prompt limit'), { code: 'HUDPLAN_DUET_PROMPT_LONG' });
  return result;
}

function buildPlan({ grid, content, figure, guest = null, brief, looped }) {
  const scenes = grid.units.map((unit) => ({
    index: unit.index,
    start: unit.start,
    end: unit.end,
    duration: unit.duration,
    kind: unit.kind,
    section: unit.section,
    line: unit.lines.map((at) => grid.lines[at].text).join(' / ') || null,
    energy: unit.energy
  }));
  const plan = { scenes, analysis: { duration: grid.duration, bpm: grid.bpm }, cutOn: 'beats' };
  // WP52a: the picture nodes of the templates send the character sheet with every plate ("If this person appears in the picture, keep …"); a plate of B-roll
  // says that she does not appear, so the picture model does not put her in
  const figureHeadset = /\bheadset\b/i.test(`${figure.raw || figure.full || ''} ${figure.short || ''} ${brief || ''}`);
  const contents = grid.units.map((unit, at) => {
    const entry = content.units[at];
    const headset = entry.withFigure && ((unit.voice === 'guest' && guest ? /\bheadset\b/i.test(`${guest.raw || guest.full} ${guest.short}`) : figureHeadset) || /\bheadset\b/i.test(entry.plate));
    let prompt = entry.withFigure ? entry.plate : `${entry.plate.replace(/[\s.]+$/, '')}. ${guest ? `Neither ${figure.name || formText(figure.short || figure.full)} nor ${guest.name || formText(guest.short || guest.full)} appears in this picture.` : NO_FIGURE_NOTE}`;
    if (guest && unit.kind === 'performance' && unit.voice !== 'duet') prompt += unit.voice === 'guest'
      ? ` Only ${formText(guest.short || guest.full)} appears in this picture; ${figure.name || formText(figure.short || figure.full)} from the first reference sheet does not. Use the second reference sheet for the singer.`
      : ` Only ${formText(figure.short || figure.full)} appears in this picture; ${guest.name || formText(guest.short || guest.full)} from the second reference sheet does not. Use the first reference sheet for the singer.`;
    if (unit.kind === 'performance' && unit.voice !== 'duet' && ['left', 'right'].includes(entry.subject)) {
      prompt += ` Composition: the singer stands in the ${entry.subject} third of the frame, the other half is calm background.`;
    }
    if (headset) prompt += ' The figure wears only the headset microphone; their hands hold no microphone.';
    // Only a sung unit gets a lip sync. In every other unit with the figure a mouth that moves is a mouth that moves against the song (the video model
    // lets her talk as soon as the plate shows parted lips or the motion says she "introduces herself"): she is silent there, whatever the model wrote.
    const silent = entry.withFigure && unit.kind !== 'performance';
    if (silent) prompt += ` ${guest ? 'Both the lead and the guest, if present, are not speaking or singing here: their lips are closed.' : SILENT_PLATE}`;
    let motion = headset ? `${entry.motion || ''} Nothing morphs, no new microphone appears.`.trim() : entry.motion;
    if (silent && motion) motion = `${motion} ${guest ? 'Both the lead and the guest, if present, do not speak or sing: their lips stay closed the whole time.' : SILENT_MOTION}`;
    return {
      image_prompt: prompt,
      motion,
      character: unit.voice === 'guest' && guest ? guest.name : figure.name
    };
  });
  const shots = planLib.buildShots(plan, contents, { aspectRatio: '16:9', brief });
  shots.shots = shots.shots.map((shot, at) => ({
    ...shot,
    framing: content.units[at].framing,
    subject: content.units[at].withFigure ? content.units[at].subject : 'none',
    with_figure: guest ? content.units[at].withLead ?? content.units[at].withFigure : content.units[at].withFigure,
    ...(guest ? { with_guest: content.units[at].withGuest === true, ...(['guest', 'duet'].includes(grid.units[at].voice) ? { voice: grid.units[at].voice } : {}) } : {}),
    cuts: grid.units[at].cuts.length
  }));
  if (grid.duetScenes === 'auto') {
    let performance = 0; let duet = 0;
    for (const shot of shots.shots) if (shot.kind === 'performance') shot.clip = shot.voice === 'duet' ? duet++ : performance++;
    shots.performance = performance;
    shots.duet = duet;
  }
  const ofKind = (kind) => shots.shots.filter((shot) => shot.kind === kind);
  const duet = grid.units.filter((unit) => unit.voice === 'duet').map((unit) => ({ start: unit.start, end: unit.end, duration: unit.duration,
    prompt: duetPrompt({ unit, lines: grid.lines, figure, guest, scene: content.units[unit.index].plate, language: lyricsLanguageOf(grid), brief }), voice: 'duet', unit: unit.index }));
  const graphics = guest ? { ...looped.graphics, cast: { lead: figure.name, guest: guest.name }, cuts: looped.graphics.cuts.map((cut) => ['guest', 'duet'].includes(grid.units[cut.unit]?.voice) ? { ...cut, voice: grid.units[cut.unit].voice } : cut),
    // the lines of the guest keep their voice, so that a style can name who sings where no cut of the guest runs (a guest line over a story clip)
    lines: looped.graphics.lines.map((line, at) => grid.lines[at]?.voice === 'choir' && grid.lines[at].start === line.start ? { ...line, voice: 'choir' } : line) } : looped.graphics;
  return { shots, ...(grid.duetScenes === 'auto' ? { duet } : {}), performance: ofKind('performance').filter((shot) => shot.voice !== 'duet'), story: ofKind('story'), still: ofKind('still'), graphics, leftOut: looped.check.leftOut, notes: looped.check.other, tail: looped.tail };
}

/* ---------- the price ---------- */

// The tokens of one call: the prompt by its length, the answer by the units and lines (a plate and a motion for every unit, the graphics for every line, a little for the
// film itself) and the thinking. WP52a, measured on the answer of Opus 5.5 for a real song of 3:28 (2026-10-10, 33 units in about 12 600 tokens of text, 2.8 characters a
// token): about 1500 tokens for the film itself, 335 a unit of which 95 were the identity text that the code now puts in itself ([FIGURE]), so 250 a unit; the lines
// were never reached, 260 a line is the hand-written measure of before with room for a third graphic. The thinking at the effort "medium" (PLAN_REASONING_EFFORT): about
// PLAN_THINKING_TOKENS (19 348 at the model's own effort in that call). Before: 1500 + 170 a unit + 220 a line, without the thinking.
const PLAN_TEXT_TOKENS = Object.freeze({ film: 1500, unit: 250, line: 260 });
const PLAN_THINKING_TOKENS = 12000;
function llmTokens(grid, promptChars, charsPerToken = 3) {
  const text = PLAN_TEXT_TOKENS.film + PLAN_TEXT_TOKENS.unit * grid.units.length + PLAN_TEXT_TOKENS.line * grid.lines.length;
  return { input: Math.ceil(promptChars / charsPerToken), output: PLAN_THINKING_TOKENS + text, text };
}

const cents = (usd) => Math.round(usd * 10000) / 10000;
// Shared reference-video scenes use the two character sheets directly, with no separately generated scene plate.
const plateCountOf = (grid) => grid.units.filter((unit) => unit.kind !== 'performance' || unit.voice !== 'duet').length;

// The price of the whole run, from the units: the portrait sheet and a plate per unit (an image each), the lip sync of the sung units (billed by the second, at least 5 s), the clips
// of the story units, the depth map of every still, and the language model. `prices` (all in USD, null where not known; plan.js knows no price, the node reads them from the
// tables of the other nodes): { image, lipsync(seconds), clipPerSecond, depth, llm: { inputPerMillion, outputPerMillion, charsPerToken } }.
// Returns { parts, total, unknown } where `total` is null while a part is unknown. `briefChars` (WP48): the prompt of the call that wrote the brief, which then is
// a part of its own (`brief`); without it the parts are the ones of before.
function estimateCost({ grid, settings, prices, promptChars = 0, briefChars = 0 }) {
  const ofKind = (kind) => grid.units.filter((unit) => unit.kind === kind);
  const sung = ofKind('performance').filter((unit) => unit.voice !== 'duet');
  const price = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : null);
  const lipsync = typeof prices.lipsync === 'function' ? sung.map((unit) => price(prices.lipsync(Math.max(unit.duration, planLib.LIPSYNC_MIN_SEC)))) : [null];
  const llm = prices.llm && price(prices.llm.inputPerMillion) !== null && price(prices.llm.outputPerMillion) !== null ? prices.llm : null;
  const tokens = llmTokens(grid, promptChars, llm ? llm.charsPerToken : 3);
  const parts = {
    // the sheet: one image, plus its reference images where it has some (WP50: prices.sheet)
    sheet: price(prices.sheet === undefined ? prices.image : prices.sheet),
    plates: price(prices.image) === null ? null : price(prices.image) * plateCountOf(grid),
    lipsync: lipsync.every((value) => value !== null) ? lipsync.reduce((sum, value) => sum + value, 0) : null,
    clips: price(prices.clipPerSecond) === null ? null : ofKind('story').length * settings.clipSeconds * price(prices.clipPerSecond),
    depth: price(prices.depth) === null ? null : ofKind('still').length * price(prices.depth),
    llm: llm ? (tokens.input * llm.inputPerMillion + tokens.output * llm.outputPerMillion) / 1e6 : null
  };
  if (grid.duetScenes === 'auto') {
    const duets = grid.units.filter((unit) => unit.voice === 'duet');
    const charges = duets.map((unit) => price(typeof prices.duet === 'function' ? prices.duet(unit.duration) : null));
    parts.duet = charges.every((value) => value !== null) ? charges.reduce((sum, value) => sum + value, 0) : null;
  }
  if (grid.guest) parts.guestSheet = price(prices.guestSheet ?? prices.image);
  if (briefChars > 0) {
    const brief = briefTokens(briefChars, llm ? llm.charsPerToken : 3);
    parts.brief = llm ? (brief.input * llm.inputPerMillion + brief.output * llm.outputPerMillion) / 1e6 : null;
  }
  const unknown = Object.keys(parts).filter((name) => parts[name] === null);
  for (const name of Object.keys(parts)) if (parts[name] !== null) parts[name] = cents(parts[name]);
  const total = unknown.length ? null : cents(Object.values(parts).reduce((sum, value) => sum + value, 0));
  return { parts, total, unknown, tokens, perMinute: total === null ? null : cents((total * 60) / grid.duration) };
}

/* ---------- the board ---------- */

const timeText = (seconds) => `${Math.floor(seconds / 60)}:${(seconds % 60).toFixed(1).padStart(4, '0')}`;
const roughTime = (seconds) => `${Math.floor(seconds / 60)}:${String(Math.round(seconds % 60)).padStart(2, '0')}`;
const KIND_LABEL = Object.freeze({ performance: 'SUNG', story: 'STORY', still: 'STILL' });
const money = (usd) => (usd === null || usd === undefined ? 'unknown' : usd.toFixed(2));
const group = (value) => Number(value).toLocaleString('en-US');

// A short name of a device for the board: the type and its main text.
function deviceName(device) {
  const text = (() => {
    switch (device.type) {
      case 'counter': return device.format === 'clock' ? `${device.label} ${device.to}`.trim() : `${device.label} ${group(device.to)}${device.format === 'percent' ? '%' : device.format === 'multiplier' ? 'x' : ''}`.trim();
      case 'tag': case 'stamp': case 'strike': return device.text;
      case 'spec': case 'blueprint': case 'chart': case 'list': return device.title;
      case 'terminal': return device.lines[0];
      case 'chat': return device.messages[0].text;
      case 'notification': return device.title || device.text;
      case 'voice': case 'stopwatch': case 'toggle': case 'pin': return device.label;
      case 'clock': return device.label || device.time;
      case 'progress': return `${device.label} ${device.to}%`.trim();
      default: return '';
    }
  })();
  return `${device.type} «${fit(String(text || ''), 28)}»`;
}

const escapeRegExp = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// What happens in a unit, from its plate: without the framing at the start, the identity text and the endings that are the same in every plate.
function sceneText(plate, figure, short, guest = null) {
  let text = plate;
  if (guest) for (const form of [guest.full, guest.short]) if (form) text = text.replace(new RegExp(escapeRegExp(formText(form)), 'gi'), 'the guest');
  for (const form of [figure.full, short]) {
    if (form) text = text.replace(new RegExp(escapeRegExp(squash(form).replace(/[.;:,\s]+$/, '')), 'i'), 'the figure');
  }
  text = text
    .replace(/photographic film still,?\s*cinematic light,?\s*natural colou?r,?\s*film grain/i, '')
    .replace(/no text, no letters,? no logos/i, '')
    .replace(/^\s*(?:ECU|CU|MCU|MS|MWS|WS|FS|EWS|OTS)\b[^,]*,\s*(?:\d+\s*mm\s*(?:lens)?,?\s*)?/i, '');
  return fit(text.replace(/\s*,(?:\s*,)+/g, ',').replace(/^[\s,]+|[\s,.]+$/g, ''), 170);
}

// The line of the board about the lines of a choir (WP48): which lines the figure does not sing and how that was found (marked in the lyrics or heard by Gemini),
// so that they can be corrected with marks; that nothing was found, or why there was no detection. '' where the timing says nothing about it.
function choirBoardLine(grid, guest = null) {
  if (grid.guest) {
    const sung = grid.units.filter((unit) => unit.voice === 'guest' || unit.voice === 'duet');
    const lines = choirLines(grid);
    const covered = new Set(grid.lines.filter((line) => line.voice === 'choir' && guestLineCovered(line, sung)).map((line) => line.index));
    const missed = lines.filter((index) => !covered.has(index));
    return `GUEST      ${guest?.name || '(guest)'}: ${lines.length} guest lines, ${lines.filter((index) => covered.has(index)).length} with a sung window (${round2(sung.reduce((sum, unit) => sum + unit.duration, 0))} s); without a full window: ${rangesText(missed) || 'none'}${missed.length ? ' (too short, too close to another window or unit limit)' : ''}${grid.duetScenes === 'auto' ? `; ${grid.stats.duetSung} duet units (${grid.stats.duetLipsyncSeconds} s)` : ''}`;
  }
  const voices = grid.voices || null;
  const lines = grid.lines.filter((line) => line.voice === 'choir');
  const mark = 'mark the lines of a choir in the lyrics ([Choir] above them, or "Choir:" at the start of a line)';
  if (lines.length) {
    const listed = `${lines.slice(0, 12).map((line) => `${line.index} «${fit(line.text, 40)}»`).join(', ')}${lines.length > 12 ? ` and ${lines.length - 12} more` : ''}`;
    const count = `${lines.length} ${lines.length === 1 ? 'line' : 'lines'}`;
    if (voices && voices.source === 'detect') return `CHOIR      Gemini heard ${count} sung by others, not by the figure (no lip sync, story clips): ${listed}. Wrong? ${mark.charAt(0).toUpperCase()}${mark.slice(1)} and run again; marks always win.`;
    return `CHOIR      the lyrics mark ${count} as sung by others, not by the figure (no lip sync, story clips): ${listed}`;
  }
  if (!voices) return '';
  if (voices.source === 'detect') return 'CHOIR      Gemini heard no line sung by others: the figure may sing every line.';
  if (voices.source !== 'none') return '';
  const why =
    {
      no_key: 'GEMINI_API_KEY is not set',
      no_audio: 'the song could not be prepared for listening',
      no_credit: 'the prepaid credit of the Gemini key is used up',
      key: 'Google refused the Gemini key'
    }[voices.reason] || 'Gemini gave no usable answer';
  return `CHOIR      no detection of a choir (${why}): the figure may sing every line; ${mark} if the song has one.`;
}

// The board for the approval, in English: the treatment, the leitmotif, the chapters, the numbers with the estimate, then one block for every unit. On top (WP48),
// where the language model wrote the brief (`brief`: { written, fromLyrics }), a line says so; a song without lines says that.
// WP52a: `model` (modelLine) says how the language model answered, try by try; `allowedPlain` that the person allowed a plain plan (allow_plain) and the plan
// is one.
// What Gemini heard in one line (board and log): genre (subgenre), mood, instruments, vocals.
function soundLine(sound) {
  const genre = sound.subgenre && sound.subgenre.toLowerCase() !== sound.genre.toLowerCase() ? `${sound.genre} (${sound.subgenre})` : sound.genre;
  return [genre, sound.mood.join(', '), sound.instruments.join(', '), sound.vocals].filter(Boolean).join(' · ');
}

function boardText({ grid, content, figure, guest = null, plan, cost, settings, fallbacks, leftOut = [], brief = null, listening = null, sheetReferences = null, model = null, allowedPlain = false, notes = [] }) {
  const out = [];
  const short = figure.short || content.figureShort;
  if (brief && brief.written) {
    out.push(
      brief.fromIdea ? 'BRIEF      written by the language model from the song and the binding idea (see output Brief)' : brief.fromLyrics
        ? 'BRIEF      written by the language model from the lyrics, since the field "Idea" was empty (the result "Brief": copy it, change it and put it into the field to plan with it)'
        : 'BRIEF      written by the language model from the parts of the song, their energy and the figure: the song has no sung line (instrumental, or no words were recognised)',
      ''
    );
  } else if (!grid.lines.length) {
    out.push('LYRICS     the song has no sung line (instrumental, or no words were recognised): no lip sync and no graphics for lines', '');
  }
  // what Gemini heard and where the cut density came from (only when the song was to be heard)
  if (listening) {
    out.push(listening.sound ? `SOUND      Gemini heard: ${soundLine(listening.sound)}` : `SOUND      ${listening.note}`);
    out.push(`CUTS       ${settings.cutsPerMinute} per minute, ${listening.fromSong ? 'from the song' : 'from the slider'}`, '');
  }
  out.push('TREATMENT', content.treatment || '(the language model wrote none)', '');
  const values = (list) => list.map((value) => (value < 10 ? String(value).padStart(2, '0') : group(value))).join(' → ');
  const hud = content.hud;
  out.push(`LEITMOTIF  ${hud.title} · ${hud.counterLabel} ${values(hud.counterValues)}${hud.instancesValues ? ` · ${hud.instancesLabel || 'INSTANCES'} ${values(hud.instancesValues)}` : ''}`);
  out.push(
    `CHAPTERS   ${grid.sections.map((section, at) => `${roman(at + 1)} ${content.chapters[at].name} (${roughTime(section.start)}–${roughTime(section.end)}${content.chapters[at].look ? `, look ${fit(content.chapters[at].look, 70)}` : ''}${content.chapters[at].set ? `, set ${fit(content.chapters[at].set, 60)}` : ''})`).join(' · ')}`
  );
  const sung = grid.units.filter((unit) => unit.kind === 'performance');
  const withFigure = grid.units.reduce((sum, unit) => (content.units[unit.index].withFigure ? sum + unit.duration : sum), 0);
  // WP52a: the B-roll (units without the figure among the units that are not sung) and the seconds of lip sync against what was asked for
  const open = brollOpen(grid);
  const broll = open.filter((unit) => !content.units[unit.index].withFigure).length;
  const asked = round2((settings.lipsyncSecondsPerMinute * grid.duration) / 60);
  out.push(
    `NUMBERS    ${grid.cuts.length} cuts (${round2((grid.cuts.length * 60) / grid.duration)}/min) · figure ${Math.round((withFigure / grid.duration) * 100)}% on screen · B-roll ${broll} of ${open.length} story units (${open.length ? Math.round((broll / open.length) * 100) : 0}%) · lip sync ${round2(sung.reduce((sum, unit) => sum + unit.duration, 0))} s of ${asked} s asked in ${sung.length} windows · ${grid.units.length} units (${sung.length} sung, ${plan.story.length} story, ${plan.still.length} still) · estimate ${money(cost.total)} USD`
  );
  const names = { sheet: 'portrait sheet', plates: `${plateCountOf(grid)} plates`, lipsync: 'lip sync', clips: `${plan.story.length} clips`, depth: `${plan.still.length} depth maps`, llm: 'language model' };
  if (grid.duetScenes === 'auto') names.duet = 'duet clips';
  if (grid.guest) names.guestSheet = 'guest portrait sheet';
  if (Object.prototype.hasOwnProperty.call(cost.parts, 'brief')) names.brief = 'brief';
  if (Object.prototype.hasOwnProperty.call(cost.parts, 'listening')) names.listening = 'song listening';
  out.push(`ESTIMATE   ${Object.keys(names).map((name) => `${names[name]} ${money(cost.parts[name])}`).join(' + ')} = ${money(cost.total)} USD${cost.total === null ? ` (unknown: ${cost.unknown.join(', ')})` : ''}; a second attempt of the language model adds about ${money(cost.parts.llm)} USD`);
  if (model) out.push(`MODEL      ${model}`);
  for (const note of notes) out.push(`NOTE       ${note}`);
  if (fallbacks && (fallbacks.units.length || fallbacks.lines.length || fallbacks.hud || fallbacks.chapters.length || fallbacks.treatment)) {
    // WP52a: exactly which entries are plain
    const parts = [
      fallbacks.units.length ? `${fallbacks.units.length} plates (units ${rangesText(fallbacks.units)})` : '',
      fallbacks.lines.length ? `${fallbacks.lines.length} lines of graphics (lines ${rangesText(fallbacks.lines)})` : '',
      fallbacks.hud ? 'the HUD values' : '',
      fallbacks.chapters.length ? `${fallbacks.chapters.length} chapter names` : '',
      fallbacks.treatment ? 'no treatment' : ''
    ];
    out.push(`PLAIN      made without the language model: ${parts.filter(Boolean).join(', ')}${allowedPlain ? ' (a plain plan, allowed by "Allow a plain plan")' : ''}`);
  }
  // WP50: what the portrait sheet gets besides its prompt
  if (sheetReferences && sheetReferences.count > 0) {
    out.push(
      sheetReferences.kind === 'claudia'
        ? `SHEET      the portrait sheet gets ${sheetReferences.count} official reference images of Claudia (Claudia by anabology, claudia.gallery): her face, hair, streak, star clip and microphone`
        : `SHEET      the portrait sheet gets ${sheetReferences.count} reference image${sheetReferences.count === 1 ? '' : 's'} of the figure (input "Picture of the figure")`
    );
  }
  const choir = choirBoardLine(grid, guest);
  if (choir) out.push(choir);
  out.push('');

  // the devices of a line are listed in the unit its first word is sung in
  const unitOfLine = new Map();
  for (const line of grid.lines) unitOfLine.set(line.index, unitAtTime(grid, line.words[0].start).index);
  const deviceOf = new Map();
  for (const device of plan.graphics.graphics) {
    if (!deviceOf.has(device.line)) deviceOf.set(device.line, []);
    deviceOf.get(device.line).push(device);
  }
  const dropped = new Set(leftOut.map((device) => device.id));
  for (const unit of grid.units) {
    const entry = content.units[unit.index];
    const lineIndexes = grid.lines.filter((line) => unitOfLine.get(line.index) === unit.index).map((line) => line.index);
    const lyric = lineIndexes.length ? ` «${fit(grid.lines[lineIndexes[0]].text, 60)}${grid.lines[lineIndexes[0]].text.length > 60 || lineIndexes.length > 1 ? ' …' : ''}»` : '';
    const here = lineIndexes.flatMap((index) => deviceOf.get(index) || []).filter((device) => device.type !== 'display' && !dropped.has(device.id));
    const words = lineIndexes.flatMap((index) => (deviceOf.get(index) || []).filter((device) => device.type === 'display' && !dropped.has(device.id)));
    const graphics = here.length ? `  Graphics: ${here.map(deviceName).join(', ')}` : '';
    const bigWords = words.length ? ` · Words: ${words.map((device) => `${device.rows.map((row) => row.text).join(' | ')} (${device.style})`).join('; ')}` : '';
    out.push(`${String(unit.index).padStart(2, ' ')}  ${timeText(unit.start)}–${timeText(unit.end)}  ${(unit.voice === 'guest' ? 'SUNG (GUEST)' : unit.voice === 'duet' ? 'SUNG (DUET)' : KIND_LABEL[unit.kind]).padEnd(5, ' ')}  ${(entry.withFigure ? entry.framing : `${entry.framing}, no figure`).padEnd(4, ' ')}${lyric}${graphics}${bigWords}`);
    out.push(`        ${entry.withFigure ? '' : `B-ROLL${entry.shows ? ` «${fit(entry.shows, 50)}»` : ''}: `}${sceneText(entry.plate, figure, short, guest)}${entry.motion ? `  [motion: ${fit(entry.motion.replace(/\s*No text, letters or logos\.?$/i, ''), 110)}]` : ''}`);
  }
  if (leftOut.length) {
    out.push('', `LEFT OUT   ${leftOut.length} ${leftOut.length === 1 ? 'graphic' : 'graphics'} found no place beside the face and ${leftOut.length === 1 ? 'is' : 'are'} not drawn: ${leftOut.map((device) => `${device.type} on line ${device.line} (unit ${device.unit})`).join(', ')}`);
  }
  return out.join('\n');
}

/* ---------- the run ---------- */

// The tokens the model may use for its answer, thinking included. WP52a: with 32 000 (and the model's own effort) Opus 5.5 thought for 19 348 tokens and was cut
// off at unit 33 of 50 in all three live films of a real song (replayed 2026-10-10: 10 280 tokens in, 32 000 out, 284 s, 0.68 USD); the second try had the same
// limit and ended the same way, and the film was made of plain values. The answer of a film of 50 units and 35 lines is about 22 000 tokens of text (llmTokens).
// Now 64 000 with the effort "medium": according to the documentation of OpenRouter (reasoning tokens) an effort gives a thinking model at most a share of
// max_tokens for its thinking (high 80%, medium 50%, low 20%), so at least 32 000 stay for the text; Opus 5.5 takes up to 128 000 output tokens over OpenRouter
// (top_provider.max_completion_tokens of the public list of models, 2026-10-10). Tokens that are not used are not billed.
const PLAN_MAX_TOKENS = 64000;
const MODEL_MAX_TOKENS = 128000;
// Keep the existing budget for ordinary films; above it reserve half for thinking and room for JSON.
function planTokenBudget(grid) {
  if (grid.units.length <= 50) return PLAN_MAX_TOKENS;
  return Math.min(MODEL_MAX_TOKENS, Math.max(PLAN_MAX_TOKENS, Math.ceil(llmTokens(grid, 0).text * 3 / 1000) * 1000));
}
const PLAN_REASONING_EFFORT = 'medium';
// An answer that was cut off at the limit, or one that thought until the limit and wrote nothing, would end the same way again: the next try thinks less (at most a
// fifth of the limit) and, after a cut answer, asks only for the missing parts (continueBlock).
const RETRY_REASONING_EFFORT = 'low';
// One answer and one correction; large films may continue six times while adding usable parts. Empty answers have their own bounded retries.
const MAX_ATTEMPTS = 2;
const MAX_CONTINUATIONS = 6;
const EMPTY_RETRIES = 2;
const EMPTY_PAUSE_MS = 20000;
// WP52a: no silent plain plan. When after the tries nothing came from the model, or more than this share of the units or of the lines is plain, the node stops with
// HUDPLAN_MODEL_FAILED (the expensive nodes behind it do not run), unless the person allows a plain plan (allow_plain); what is plain is on the board (PLAIN).
const MAX_PLAIN_SHARE = 0.25;

const GRID_WARNING_LOGS = Object.freeze({
  NO_DUET_WINDOWS: 'No duet window fits: an exchange needs both singers, word gaps and 5 to 15 seconds within the lip-sync and unit budgets.',
  NO_GUEST_LINES: 'A guest was given, but no guest lines were marked or detected.',
  NO_GUEST_WINDOWS: 'No guest window fits: the answer is too short, too close to another window or exceeds the unit limit.',
  NO_WINDOWS: 'No stretch of lines is long enough for the lip sync (5 to 8 s in a gap between two words): there is no sung unit.',
  OFF_BEAT_WINDOWS: 'The lines are so close that some sung windows end between two beats.',
  WORD_WINDOWS: 'The lines follow each other closely: some sung windows begin or end in a gap between two words of a line (never inside a word).',
  FEWER_CUTS: 'The units do not allow so many cuts (the limit of units and the length of a clip): the film has fewer cuts than asked for.',
  NO_LINES: 'The timing has no sung line (an instrumental song, or no words were recognised): the film has no sung unit and no graphics for lines.'
});

const errorText = (err) => String(err?.message || err).slice(0, 200);

// The tokens of an answer (OpenRouter: completion_tokens with completion_tokens_details.reasoning_tokens; the subscription: output_tokens), null where not reported.
function usageOf(usage) {
  const count = (value) => {
    const number = Number(value);
    return value !== null && value !== undefined && Number.isFinite(number) && number >= 0 ? number : null;
  };
  if (!usage || typeof usage !== 'object') return { completion: null, reasoning: null };
  return {
    completion: count(usage.completion_tokens ?? usage.output_tokens),
    reasoning: count(usage.completion_tokens_details?.reasoning_tokens ?? usage.output_tokens_details?.reasoning_tokens)
  };
}

const TRY_ENDS = Object.freeze({
  complete: 'complete',
  cut: 'cut off at the limit',
  broken: 'broke off (invalid JSON)',
  'not-json': 'no JSON object',
  empty: 'empty',
  error: 'failed'
});

// WP52a: the line MODEL of the board: the model, and for every try the effort, the tokens (thinking and text), how it ended, what it delivered and what it cost.
function modelLine(records, model, grid) {
  const tries = records.map((record) => {
    const tokens =
      record.completion !== null
        ? `${group(record.completion)} of ${group(record.limit)} tokens${record.reasoning !== null ? ` (thinking ${group(record.reasoning)}, text ${group(Math.max(0, record.completion - record.reasoning))})` : ''}`
        : `limit ${group(record.limit)} tokens`;
    const delivered = record.finish === 'cut' || record.finish === 'broken' ? `, ${record.units} of ${grid.units.length} units and ${record.lines} of ${grid.lines.length} lines complete` : '';
    const usd = typeof record.usd === 'number' ? `, ${record.usd.toFixed(2)} USD` : '';
    const name = record.again ? `request ${record.request} (empty before, again${record.paused ? ' after a pause' : ''})` : `try ${record.attempt}`;
    return `${name}${record.rest ? ' (the rest)' : ''}: effort ${record.effort}, ${tokens}, ${TRY_ENDS[record.finish] || record.finish}${record.error ? ` (${fit(record.error, 80)})` : ''}${delivered}${usd}`;
  });
  return [model || 'the language model', ...tries].join(' · ');
}

// WP52a: the error of a planner whose model delivered no usable plan (see MAX_PLAIN_SHARE).
function modelFailedError({ records, costs, fallbacks, grid, model }) {
  const known = costs.filter((usd) => typeof usd === 'number' && Number.isFinite(usd));
  const usd = known.reduce((sum, value) => sum + value, 0);
  // the tokens of the last try that reported them (a failed request reports none)
  const last = records.filter((record) => record.completion !== null).pop() || { completion: null, reasoning: null };
  const plainUnits = fallbacks ? fallbacks.units.length : grid.units.length;
  const plainLines = fallbacks ? fallbacks.lines.length : grid.lines.length;
  // every way the tries ended, once: "cut off at the limit of 64,000 tokens, empty answer"
  const WHY = {
    cut: `cut off at the limit of ${group(records.find((record) => record.finish === 'cut')?.limit || PLAN_MAX_TOKENS)} tokens`,
    empty: 'empty answer',
    'not-json': 'no JSON object',
    broken: 'invalid JSON',
    error: 'failed request'
  };
  const reasons = [...new Set(records.map((record) => WHY[record.finish]).filter(Boolean))];
  const why = reasons.length ? reasons.join(', ') : 'too much is missing';
  const err = new Error(
    `The language model delivered no usable plan in ${records.length} ${records.length === 1 ? 'attempt' : 'attempts'} (${why}; ${modelLine(records, model, grid)}): ` +
      `${plainUnits} of ${grid.units.length} units and ${plainLines} of ${grid.lines.length} lines would be plain, ${usd.toFixed(2)} USD were paid. Run the node again, choose another model, ` +
      'or switch on "Allow a plain plan" to make the film with plain pictures where the model delivered none'
  );
  return Object.assign(err, {
    code: 'HUDPLAN_MODEL_FAILED',
    costs,
    data: {
      attempts: records.length,
      usd: usd.toFixed(2),
      plainUnits,
      units: grid.units.length,
      plainLines,
      lines: grid.lines.length,
      tokens: last.completion ?? 0,
      thinking: last.reasoning ?? 0,
      limit: records[records.length - 1]?.limit || PLAN_MAX_TOKENS,
      cut: records.some((record) => record.finish === 'cut'),
      model: model || ''
    }
  });
}

const entriesOf = (list) => (Array.isArray(list) ? list.filter(isObject).length : 0);

// The whole planner without the network: the grid, the model (through `ask`), the checks with a second try, the plain values for the rest, the graphics through the layout, the
// board and the estimate. `ask({ system, prompt, json, maxTokens, reasoningEffort })` returns { text, usd, usage?, finishReason?, model? } or throws (an empty answer carries
// emptyAnswer, finishReason, completionTokens, reasoningTokens and usd); `fatal(err)` says which errors end the node (the end of the run, an exhausted budget).
// `sleep(ms)` waits before the last empty-answer retry (injectable for tests). An empty `brief`
// or one below IDEA_MAX_WORDS: the same model writes it from the song and the binding idea (writeBrief, in `briefLanguage`). Listening runs before the grid; `brief` is the brief used,
// `briefWritten` says whether it was written. WP52a: an answer that was cut off keeps its complete parts and the second try asks for the rest; `allowPlain` lets a plan be
// made of plain values where the model delivered none (else HUDPLAN_MODEL_FAILED); `brollShare` the share of the units without the figure.
async function runPlanner(input) {
  const costs = [];
  try { return await runPlannerWithCosts(input, costs); }
  catch (err) { err.costs = costs.slice(); throw err; }
}

async function runPlannerWithCosts(input, costs) {
  const { analysis, timing, brief, figureText, style = '', theme = themes.DEFAULT, accent = graphicsLib.DEFAULT_ACCENT, hudLanguage = 'en', briefLanguage = 'en', options = {}, ask, log = () => {}, prices = {}, fatal = () => false, sheetReferences = null, allowPlain = false, brollShare = DEFAULT_BROLL_SHARE } = input;
  const figure = parseFigure(figureText);
  const guest = String(input.guestText || '').trim() ? parseFigure(input.guestText) : null;
  if (guest && !guest.short) guest.short = deriveShort(guest.full);
  let sound = null;
  let listeningUsd = 0;
  let listeningNote = '';
  if (input.listen !== false && input.listenSong) {
    try {
      const heard = await input.listenSong();
      sound = heard.sound;
      costs.push(heard.usd);
      listeningUsd = heard.usd || 0;
      listeningNote = `Gemini heard: ${soundLine(sound)}`;
    } catch (err) {
      if (Number.isFinite(err?.usd)) { costs.push(err.usd); listeningUsd = err.usd; }
      if (fatal(err) || err?.name === 'AbortError') throw err;
      listeningNote = `Song listening unavailable: ${err?.summary || 'failed'}. Continuing from the song analysis.`;
    }
    log(listeningNote);
  }
  const fromSong = input.cutsFromSong !== false && Number.isFinite(sound?.cutsPerMinute);
  const grid = planGrid(analysis, timing, { ...options, guest: Boolean(guest), ...(fromSong ? { cutsPerMinute: Math.max(14, Math.min(40, Math.round(sound.cutsPerMinute))) } : {}) });
  const cutsNote = `Cuts per minute: ${grid.settings.cutsPerMinute} (${fromSong ? 'song listening' : 'slider'}).`;
  log(cutsNote);
  const tokenBudget = planTokenBudget(grid);
  for (const code of grid.warnings) if (GRID_WARNING_LOGS[code]) log(GRID_WARNING_LOGS[code]);
  // The node's fatal callback also observes its run signal. Probe with an ordinary
  // error so callbacks that only classify AbortError do not cancel a live run.
  const checkStopped = () => {
    const err = new Error('The HUD planner was cancelled.');
    if (fatal(err)) {
      err.name = 'AbortError';
      err.costs = costs.slice();
      throw err;
    }
  };
  const checkedAsk = async (request) => {
    checkStopped();
    const result = await ask(request);
    const refusal = refusalError(result);
    if (refusal) throw refusal;
    return result;
  };
  const sleep = input.sleep || (async (ms) => {
    for (let left = ms; left > 0; left -= 100) {
      checkStopped();
      await new Promise((resolve) => setTimeout(resolve, Math.min(left, 100)));
    }
    checkStopped();
  });
  // the idea: the one of the person, or a brief the model writes from the song first
  let idea = String(brief || '').trim();
  const originalIdea = wordCount(idea) < IDEA_MAX_WORDS ? idea : '';
  let written = null;
  if (wordCount(idea) < IDEA_MAX_WORDS) {
    try {
      written = await writeBrief({ grid, figure, guest, theme, hudLanguage, briefLanguage, idea: originalIdea, sound, ask: checkedAsk, log, fatal });
    } catch (err) {
      costs.push(...(err.costs || (Number.isFinite(err.usd) ? [err.usd] : [])));
      throw err;
    }
    costs.push(...written.costs);
    idea = written.brief;
    log(`Brief from ${originalIdea ? 'song and idea' : 'song'}: the language model wrote the brief from ${grid.lines.length ? 'the lyrics' : 'the parts of the song, their energy and the figure (the song has no sung line)'} (${wordCount(idea)} words${written.attempts > 1 ? ', in the second attempt' : ''}).`);
  }
  const briefSource = written ? (originalIdea ? 'song and idea' : 'song') : 'person';
  log(`Brief source: ${briefSource}.`);
  const share = brollShareOf(brollShare);
  const broll = suggestBroll(grid, share);
  const system = systemPrompt({ theme, hudLanguage, guest, ...(grid.duetScenes === 'auto' ? { duetScenes: 'auto' } : {}), needShort: !figure.hasShort, brollShare: share }) + (originalIdea ? '\nThe ORIGINAL IDEA is binding: preserve every detail and give it precedence over all guidance except RULES. The IDEA is the brief written from it.' : '');
  const planCosts = [];
  const tries = [];
  const records = [];
  let effort = PLAN_REASONING_EFFORT;
  let told = [];
  let previous = '';
  let kept = null;
  let made = 0;
  let model = null;

  let empties = 0;
  let request = 0;
  let continuations = 0;
  let maxAttempts = MAX_ATTEMPTS;
  for (let attempt = 1; attempt <= maxAttempts; ) {
    checkStopped();
    request += 1;
    const rest = Boolean(kept);
    const prompt = userPrompt({ brief: idea, originalIdea, sound, style, figure, guest, grid, problems: told, previous, broll, kept });
    const record = { request, attempt, again: empties > 0, paused: empties >= EMPTY_RETRIES, rest, effort, limit: tokenBudget, finish: 'error', completion: null, reasoning: null, usd: null, units: 0, lines: 0 };
    records.push(record);
    let result;
    try {
      result = await checkedAsk({ system, prompt, json: true, maxTokens: tokenBudget, reasoningEffort: effort });
    } catch (err) {
      // a failed answer can still have been billed (an empty one carries the cost the provider reported)
      if (typeof err?.usd === 'number') {
        costs.push(err.usd);
        planCosts.push(err.usd);
        record.usd = err.usd;
      }
      const refusal = refusalError(err);
      if (refusal) throw refusal;
      if (fatal(err)) throw err;
      if (err?.model) model = model || err.model;
      if (!err?.emptyAnswer) {
        record.error = errorText(err);
        // an error of the call itself (the network, the account): the first answer is needed; a failed second one leaves the first
        if (!tries.length) throw err;
        log(`The second request to the language model failed (${errorText(err)}): the first answer is used.`);
        break;
      }
      record.finish = 'empty';
      record.completion = usageOf({ completion_tokens: err.completionTokens }).completion;
      record.reasoning = usageOf({ completion_tokens_details: { reasoning_tokens: err.reasoningTokens } }).reasoning;
      if (empties >= EMPTY_RETRIES) {
        log(`The language model wrote nothing again (${errorText(err)}).`);
        break;
      }
      empties += 1;
      // empty because the limit of tokens was reached: the model thought until the end, and the same try would end the same way
      if (err.finishReason === 'length' && effort !== RETRY_REASONING_EFFORT) {
        effort = RETRY_REASONING_EFFORT;
        log(`The model thought until the limit of ${tokenBudget} tokens and wrote nothing: the next try thinks less (effort ${effort}).`);
      }
      if (empties === EMPTY_RETRIES) {
        log(`The language model wrote nothing (${errorText(err)}): asking again in ${EMPTY_PAUSE_MS / 1000} s.`);
        await sleep(EMPTY_PAUSE_MS);
      } else log(`The language model wrote nothing (${errorText(err)}): asking again.`);
      continue;
    }
    empties = 0;
    made += 1;
    costs.push(result.usd);
    planCosts.push(result.usd);
    record.usd = typeof result.usd === 'number' ? result.usd : null;
    model = result.model || model;
    const used = usageOf(result.usage);
    record.completion = used.completion;
    record.reasoning = used.reasoning;
    const atLimit = result.finishReason === 'length' || (used.completion !== null && used.completion >= tokenBudget);
    // the answer: a whole JSON object, or the complete parts of one that was cut off or broke off
    const parsed = planLib.parseJsonAnswer(result.text);
    let data = isObject(parsed) ? parsed : null;
    let incomplete = false;
    if (!data) {
      const salvaged = salvageJson(result.text);
      if (salvaged.data) {
        data = salvaged.data;
        incomplete = true;
      }
    }
    record.finish = !data ? 'not-json' : incomplete ? (atLimit ? 'cut' : 'broken') : 'complete';
    const valid = validParts(data, { grid, figure, guest, brollShare: share, brief: idea });
    record.units = entriesOf(valid.units);
    record.lines = entriesOf(valid.lines);
    const merged = rest ? mergeAnswers(kept, data, { grid, figure, guest, brollShare: share, brief: idea }) : data;
    const read = readData(merged, { grid, figure, guest, brollShare: share, brief: idea });
    const done = completeContent(read.ok ? read.content : null, { grid, figure, guest, brief: idea, theme, broll });
    const looped = layoutLoop({ grid, content: done.content, figure, theme, accent, hudLanguage });
    const layout = layoutProblems(looped.check.leftOut, done.content, { theme });
    const lostLines = new Set(looped.check.leftOut.filter((device) => device.type !== 'display').map((device) => device.line));
    const minorLayout = lostLines.size <= grid.lines.length * 0.15;
    if (minorLayout) read.notes.push(...layout);
    const problems = [...read.problems, ...(minorLayout ? [] : layout)];
    tries.push({ attempt, read, done, looped, problems, score: read.ok ? problems.length : 1e6 + problems.length });
    const mergedValid = validParts(merged, { grid, figure, guest, brollShare: share, brief: idea });
    const progress = entriesOf(mergedValid.units) + entriesOf(mergedValid.lines) > entriesOf(kept?.units) + entriesOf(kept?.lines);
    const extend = grid.units.length > 50 && progress && continuations < MAX_CONTINUATIONS;
    if (incomplete && (attempt < MAX_ATTEMPTS || extend)) {
      // cut off (or broken off): the complete parts are kept, the next try asks only for the rest, with less thinking after the limit
      kept = validParts(merged, { grid, figure, guest, brollShare: share, brief: idea });
      told = [];
      previous = '';
      if (atLimit) effort = RETRY_REASONING_EFFORT;
      log(
        `The answer of the language model was ${atLimit ? `cut off at the limit of ${tokenBudget} tokens` : 'broken off (invalid JSON)'} after ${record.units} of ${grid.units.length} units and ${record.lines} of ${grid.lines.length} lines: ` +
          `the complete parts are kept and the next try asks only for the rest${atLimit ? ` (effort ${effort})` : ''}.`
      );
      if (extend) {
        continuations += 1;
        maxAttempts = Math.max(maxAttempts, attempt + 1);
      }
      attempt += 1;
      continue;
    }
    if (!problems.length) break;
    if (attempt < MAX_ATTEMPTS) {
      log(`The answer of the language model had ${problems.length} problem${problems.length === 1 ? '' : 's'}: asking once more (${problems.slice(0, 2).join('; ').slice(0, 200)})`);
      told = problems;
      previous = read.ok ? (rest ? JSON.stringify(merged) : result.text) : '';
      kept = null;
    }
    attempt += 1;
  }

  // the better of the answers (the later one where they are equally good), or nothing but plain values
  let best = tries.slice().sort((a, b) => a.score - b.score || b.attempt - a.attempt)[0];
  if (!best) {
    const done = completeContent(null, { grid, figure, guest, brief: idea, theme, broll });
    best = { attempt: 0, read: { ok: false, problems: [], notes: [] }, done, looped: null, problems: [], score: 0 };
  }
  const finalProblems = enforcePictures(best.done, best.read, { grid, figure, guest, brief: idea, brollShare: share });
  // with "Allow a plain plan" the person takes what the code could make: the rules that are left are notes on the board, not an error
  if (finalProblems.length && allowPlain) best.read.notes = [...(best.read.notes || []), ...finalProblems.map((problem) => `not repaired: ${problem}`)];
  else if (finalProblems.length) {
    const err = modelFailedError({ records, costs: planCosts, fallbacks: best.done.fallbacks, grid, model });
    err.message += ` Picture rules could not be repaired: ${finalProblems.join('; ')}`;
    throw err;
  }
  best.looped = layoutLoop({ grid, content: best.done.content, figure, theme, accent, hudLanguage });
  // WP52a: no silent plain plan
  const fallbacks = best.done.fallbacks;
  const failed =
    !best.read.ok ||
    fallbacks.units.length > MAX_PLAIN_SHARE * grid.units.length + 1e-9 ||
    (grid.lines.length > 0 && fallbacks.lines.length > MAX_PLAIN_SHARE * grid.lines.length + 1e-9);
  if (failed && !allowPlain) throw modelFailedError({ records, costs: planCosts, fallbacks, grid, model });
  if (!best.looped) best.looped = layoutLoop({ grid, content: best.done.content, figure, theme, accent, hudLanguage });
  if (!best.read.ok) log('The language model delivered no usable answer: the plates, the graphics and the HUD values are plain ones (allowed by "Allow a plain plan").');
  else if (failed) log(`The language model delivered too little (${fallbacks.units.length} of ${grid.units.length} plates and ${fallbacks.lines.length} of ${grid.lines.length} lines are plain): the rest is plain (allowed by "Allow a plain plan").`);
  else if (best.problems.length) log(`${best.problems.length} problem${best.problems.length === 1 ? '' : 's'} left after the last try: the node corrected them where it could (${best.problems.slice(0, 2).join('; ').slice(0, 200)})`);
  for (const note of best.read.notes || []) log(`Plan note: ${note}`);
  const content = best.done.content;
  const plan = buildPlan({ grid, content, figure, guest, brief: idea, looped: best.looped });
  const promptChars = system.length + userPrompt({ brief: idea, originalIdea, sound, style, figure, guest, grid, broll }).length;
  const cost = estimateCost({ grid, settings: grid.settings, prices, promptChars, ...(written ? { briefChars: written.promptChars } : {}) });
  if (listeningUsd > 0) {
    cost.parts.listening = listeningUsd;
    if (cost.total !== null) {
      cost.total = cents(cost.total + listeningUsd);
      cost.perMinute = cents(cost.total * 60 / grid.duration);
    }
  }
  const board = boardText({
    grid,
    content,
    figure,
    guest,
    plan,
    cost,
    settings: grid.settings,
    fallbacks,
    leftOut: best.looped.check.leftOut,
    model: modelLine(records, model, grid),
    allowedPlain: failed,
    notes: best.read.notes,
    ...(written ? { brief: { written: true, fromIdea: Boolean(originalIdea), fromLyrics: grid.lines.length > 0 } } : {}),
    ...(listeningNote ? { listening: { sound, note: listeningNote, fromSong } } : {}),
    ...(sheetReferences ? { sheetReferences } : {})
  });
  return {
    figure,
    ...(guest ? { guest, guestSheetPrompt: sheetPrompt(guest, input.guestSheetReferences?.kind) } : {}),
    grid,
    content,
    plan,
    board,
    sound,
    originalIdea,
    briefSource,
    sheetPrompt: sheetPrompt(figure, sheetReferences ? sheetReferences.kind : null),
    brief: idea,
    briefWritten: Boolean(written),
    briefInfo: written ? briefInfoOf(written, idea) : null,
    cost,
    costs,
    attempts: made,
    effort,
    tries: records,
    model,
    broll: [...broll].sort((a, b) => a - b),
    plain: failed,
    problems: best.problems,
    notes: best.read.notes || [],
    fallbacks,
    leftOut: best.looped.check.leftOut
  };
}

module.exports = {
  PLAN_MAX_TOKENS,
  MODEL_MAX_TOKENS,
  planTokenBudget,
  MAX_CONTINUATIONS,
  PLAN_REASONING_EFFORT,
  PLAN_TEXT_TOKENS,
  PLAN_THINKING_TOKENS,
  RETRY_REASONING_EFFORT,
  MAX_ATTEMPTS,
  EMPTY_RETRIES,
  EMPTY_PAUSE_MS,
  MAX_PLAIN_SHARE,
  DEFAULT_BROLL_SHARE,
  BROLL_SHARE_RANGE,
  BROLL_RUN_MAX,
  FIGURE_PLACEHOLDER,
  NO_FIGURE_NOTE,
  SILENT_RULE,
  SILENT_PLATE,
  SILENT_MOTION,
  GUEST_WINDOW_MIN,
  DUET_GAP_MAX,
  DUET_MIN,
  DUET_MAX,
  duetPrompt,
  WINDOW_SPACING,
  WINDOW_GOAL,
  WINDOW_MAX_LONG,
  WORD_GAP_MIN,
  BRIEF_LANGUAGES,
  BRIEF_MAX_TOKENS,
  BRIEF_ATTEMPTS,
  BRIEF_MIN_WORDS,
  IDEA_MAX_WORDS,
  wordCount,
  BRIEF_TYPICAL_CHARS,
  GRID_WARNING_LOGS,
  DEFAULTS,
  RANGES,
  HUD_LANGUAGES,
  DEVICE_TAILS,
  GRAPHIC_TYPES,
  HUD_LIMITS,
  TICKER,
  GRAPHICS_PER_LINE,
  FIGURE_SHARE_MIN,
  TYPES_MIN,
  normalizeSettings,
  parseFigure,
  deriveShort,
  sheetPrompt,
  planGrid,
  typicalSizes,
  freeLanes,
  typesFitting,
  deviceCatalogue,
  answerSchema,
  systemPrompt,
  userPrompt,
  briefSystemPrompt,
  briefUserPrompt,
  briefTokens,
  cleanBrief,
  writeBrief,
  readAnswer,
  readData,
  salvageJson,
  mergeAnswers,
  missingParts,
  suggestBroll,
  brollRange,
  completeContent,
  numberInLine,
  buildGraphics,
  checkLayout,
  layoutLoop,
  layoutProblems,
  buildPlan,
  llmTokens,
  estimateCost,
  boardText,
  runPlanner
};
