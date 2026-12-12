'use strict';

// Sound-plan and ffmpeg-argument tests for video.composer. No providers, processes or media files are needed: explicit assertions
// cover input-option placement, local trim/fade clocks, all-channel delays, unchanged mix levels and the silent-movie fallback.
const assert = require('node:assert/strict');
const { audioMixArgs, collectTracks } = require('../lib/video-composer/audio');
const graph = (args) => args[args.indexOf('-filter_complex') + 1];
const base = { duration: 12, outFile: 'out.mp4', videoFile: 'picture.mp4' };
const none = audioMixArgs(base);
assert.deepEqual(none.slice(0, 7), ['-y', '-i', 'picture.mp4', '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo']);
assert.equal(graph(none), '[1:a]atrim=duration=12,asetpts=PTS-STARTPTS[aout]');
assert.deepEqual(none.slice(none.indexOf('-map')), ['-map', '0:v:0', '-map', '[aout]', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', '-t', '12', '-movflags', '+faststart', 'out.mp4']);

const tracks = [{ file: 'voice.wav', start: 1.233333333333, trimIn: 3, duration: 5, volume: 0.7, fadeIn: 0.5, fadeOut: 1, loop: false }];
const before = JSON.stringify(tracks);
const one = audioMixArgs({ ...base, tracks });
assert.equal(JSON.stringify(tracks), before);
assert.deepEqual(one.slice(0, 5), ['-y', '-i', 'picture.mp4', '-i', 'voice.wav']);
assert.ok(!one.includes('-stream_loop'));
assert.equal(graph(one), '[1:a]atrim=start=3:duration=5,asetpts=PTS-STARTPTS,afade=t=in:st=0:d=0.5,afade=t=out:st=4:d=1,volume=0.7,adelay=1233:all=1,asetpts=N/SR/TB[a0];[a0]amix=inputs=1:normalize=0:duration=longest,asetpts=N/SR/TB,apad=whole_dur=12,atrim=duration=12[aout]');

const several = audioMixArgs({ ...base, tracks: [
  ...tracks,
  { file: 'music.wav', start: 2.5, trimIn: 1.2, duration: 20, volume: 1.5, fadeIn: 1, fadeOut: 2, loop: true },
  { file: 'fx.wav', start: 0, trimIn: 0, duration: 0.1, volume: 2, loop: false }
] });
assert.deepEqual(several.slice(0, 11), ['-y', '-i', 'picture.mp4', '-i', 'voice.wav', '-stream_loop', '-1', '-i', 'music.wav', '-i', 'fx.wav']);
assert.match(graph(several), /\[2:a\]atrim=start=1.2:duration=9.5,asetpts=PTS-STARTPTS,afade=t=in:st=0:d=1,afade=t=out:st=7.5:d=2,volume=1.5,adelay=2500:all=1,asetpts=N\/SR\/TB\[a1\]/);
assert.match(graph(several), /\[3:a\]atrim=start=0:duration=0.1,asetpts=PTS-STARTPTS,volume=2,adelay=0:all=1,asetpts=N\/SR\/TB\[a2\]/);
assert.ok(graph(several).endsWith('[a0][a1][a2]amix=inputs=3:normalize=0:duration=longest,asetpts=N/SR/TB,apad=whole_dur=12,atrim=duration=12[aout]'));
const defaults = audioMixArgs({ ...base, tracks: [{ file: 'a.wav', duration: 2 }] });
assert.match(graph(defaults), /atrim=start=0:duration=2,asetpts=PTS-STARTPTS,volume=1,adelay=0:all=1/);
const absent = audioMixArgs({ ...base, tracks: [{ file: 'a.wav', duration: 1, volume: 0 }, { file: 'late.wav', duration: 1, start: 12 }, { file: '', duration: 1 }, { file: 'bad', duration: -1 }] });
assert.equal(graph(absent), graph(none));
assert.throws(() => audioMixArgs({ ...base, duration: NaN }), /duration/);
assert.throws(() => audioMixArgs({ ...base, duration: 0 }), /duration/);
assert.throws(() => audioMixArgs({ ...base, duration: 181 }), /duration/);
assert.throws(() => audioMixArgs({ ...base, outFile: '' }), /outFile/);

const doc = { layers: [
  { id: 'audio', type: 'audio', input: 1, start: 0.1, duration: 4, trim_in: 2, volume: 0.5, fade_in: 0.3, fade_out: 1 },
  { id: 'video', type: 'video', asset: 3, start: 3, duration: 5, trim_in: 1, volume: 1.5, loop: true,
    enter: { type: 'fade', duration: 0.5 }, exit: { type: 'fade', duration: 1 } },
  { type: 'video', input: 1, duration: 2, enter: { type: 'pop', duration: 1 }, exit: { type: 'slide-left', duration: 1 } },
  { type: 'video', muted: true }, { type: 'audio', volume: 0 }, { type: 'audio', hidden: true },
  { type: 'audio', input: 2 }, { type: 'image' }, { type: 'text' }, { type: 'shape' }
] };
const sources = { 'input:audios:1': 'a.wav', 'asset:3': { file: 'v.mp4' }, 'input:videos:1': 'other.mp4', 'input:videos:0': 'muted.mp4', 'input:audios:0': 'quiet.wav' };
const plan = collectTracks(doc, { sources });
assert.deepEqual(plan, [
  { file: 'a.wav', start: 0.1, trimIn: 2, duration: 4, volume: 0.5, fadeIn: 0.3, fadeOut: 1, loop: false },
  { file: 'v.mp4', start: 3, trimIn: 1, duration: 5, volume: 1.5, fadeIn: 0.5, fadeOut: 1, loop: true },
  { file: 'other.mp4', start: 0, trimIn: 0, duration: 2, volume: 1, fadeIn: 0, fadeOut: 0, loop: false }
]);
assert.deepEqual(collectTracks(doc), []);
assert.deepEqual(collectTracks(doc, { sources: new Map(Object.entries(sources)) }), plan);
const cut = collectTracks(doc, { sources, mediaDurations: { 'input:audios:1': 2.5, 'asset:3': 2 } });
assert.equal(cut[0].duration, 0.5);
assert.equal(cut[0].fadeOut, 0.5);
assert.equal(cut[1].duration, 5, 'looping source is not cut at its first EOF');
assert.equal(collectTracks(doc, { sources, mediaDurations: { 'input:audios:1': 1 } }).length, 2);
assert.equal(collectTracks(doc, { sources, durationOf: (layer) => layer.id === 'audio' ? 2.5 : null })[0].duration, 0.5);
const integrated = audioMixArgs({ ...base, tracks: plan });
assert.match(graph(integrated), /adelay=100:all=1/);
assert.match(graph(integrated), /adelay=3000:all=1/);
for (const type of ['wipe-left', 'wipe-right', 'wipe-up', 'wipe-down', 'iris', 'blur']) {
  const plan = collectTracks([{ type: 'video', enter: { type, duration: 1 }, exit: { type, duration: 1 } }], { sources: { 'input:videos:0': 'v.mp4' } });
  assert.equal(plan[0].fadeIn, 0); assert.equal(plan[0].fadeOut, 0);
}
console.log('test-video-composer-audio.js: ok');
