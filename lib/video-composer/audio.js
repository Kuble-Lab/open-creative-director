'use strict';

// Pure sound helpers for video.composer. collectTracks translates the document into a small, explicit mixing plan; audioMixArgs
// turns that plan into ffmpeg arguments. The node stages the sources, runs the process and publishes the resulting movie. This
// module never probes media or starts ffmpeg, so both the plan and the filter graph can be tested without a renderer or provider.
// Each source is trimmed before its timestamps are reset, faded and delayed onto the movie clock. Mixing keeps the requested
// volumes (amix normalize=0), pads silence when necessary and cuts exactly to the movie duration; the rendered picture is copied.

const model = require('../../public/nodes/video-composer-model');
const image = require('../../public/nodes/composer-model');
const num = (n) => String(Math.round(n * 1e9) / 1e9);
const valueAt = (sources, key) => sources instanceof Map ? sources.get(key) : Object.hasOwn(sources, key) ? sources[key] : undefined;

// Sources use the same keys as compile.files (input:videos:0, input:audios:0, asset:3), with staged filenames as values.
// A { file } entry is accepted too. Known non-looping source lengths cut the plan at EOF; unknown lengths are left to ffmpeg.
// Hidden, silent, muted, missing or exhausted sources are omitted. Video opacity does not alter its independently controlled audio.
function collectTracks(doc, { sources = {}, mediaDurations = {}, durationOf } = {}) {
  const tracks = [];
  for (const layer of model.normalizeComposition(doc).layers) {
    if (!['video', 'audio'].includes(layer.type) || layer.hidden || layer.muted || layer.volume <= 0) continue;
    const source = valueAt(sources, model.sourceKey(layer));
    const file = typeof source === 'string' ? source : source?.file;
    if (typeof file !== 'string' || !file) continue;
    const sourceDuration = model.mediaDuration(layer, { mediaDurations, durationOf });
    const duration = sourceDuration && !layer.loop ? Math.min(layer.duration, Math.max(0, sourceDuration - layer.trim_in)) : layer.duration;
    if (duration <= 0) continue;
    const fadeIn = layer.type === 'audio' ? layer.fade_in : layer.enter.type === 'fade' ? layer.enter.duration : 0;
    const fadeOut = layer.type === 'audio' ? layer.fade_out : layer.exit.type === 'fade' ? layer.exit.duration : 0;
    tracks.push({ file, start: layer.start, trimIn: layer.trim_in, duration,
      volume: layer.volume, fadeIn: Math.min(fadeIn, duration), fadeOut: Math.min(fadeOut, duration), loop: layer.loop });
  }
  return tracks;
}

function audioMixArgs({ tracks = [], duration, outFile, videoFile }) {
  if (!Number.isFinite(duration) || duration <= 0 || duration > model.LIMITS.duration) throw new RangeError('movie duration must be in (0,180]');
  if (typeof outFile !== 'string' || !outFile || typeof videoFile !== 'string' || !videoFile) throw new TypeError('videoFile and outFile are required');
  const active = tracks.filter((track) => track && typeof track.file === 'string' && track.file && Number.isFinite(track.duration) && track.duration > 0)
    .map((track) => ({ ...track,
      start: image.numberIn(track.start, 0, duration, 0, 9),
      trimIn: image.numberIn(track.trimIn, 0, Number.MAX_SAFE_INTEGER, 0, 9),
      volume: image.numberIn(track.volume, 0, 2, 1, 9)
    })).filter((track) => track.start < duration && track.volume > 0);
  const args = ['-y', '-i', videoFile];
  const filters = [];
  active.forEach((track, index) => {
    if (track.loop) args.push('-stream_loop', '-1');
    args.push('-i', track.file);
    // Trim to the layer window before delaying it. Fades use the track's local clock, never the source's trim offset.
    const seconds = Math.min(track.duration, duration - track.start);
    const fadeIn = image.numberIn(track.fadeIn, 0, seconds, 0, 9);
    const fadeOut = image.numberIn(track.fadeOut, 0, seconds, 0, 9);
    const chain = [`atrim=start=${num(track.trimIn)}:duration=${num(seconds)}`, 'asetpts=PTS-STARTPTS'];
    if (fadeIn > 0) chain.push(`afade=t=in:st=0:d=${num(fadeIn)}`);
    if (fadeOut > 0) chain.push(`afade=t=out:st=${num(seconds - fadeOut)}:d=${num(fadeOut)}`);
    // Rebuild timestamps from samples after the delay as well: some ffmpeg versions emit repeated timestamps for delayed
    // looped inputs. amix otherwise sees only the leading silence and the AAC encoder receives a backwards-running clock.
    chain.push(`volume=${num(track.volume)}`, `adelay=${Math.round(track.start * 1000)}:all=1`, 'asetpts=N/SR/TB');
    filters.push(`[${index + 1}:a]${chain.join(',')}[a${index}]`);
  });
  if (active.length) {
    // amix can emit NOPTS once its first input ends. Rebuild the mixed clock from samples before padding:
    // otherwise apad can start at a huge negative timestamp and never reach the time-based trim.
    const inputs = active.map((_, index) => `[a${index}]`).join('');
    filters.push(`${inputs}amix=inputs=${active.length}:normalize=0:duration=longest,asetpts=N/SR/TB,apad=whole_dur=${num(duration)},atrim=duration=${num(duration)}[aout]`);
  } else {
    args.push('-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo');
    filters.push(`[1:a]atrim=duration=${num(duration)},asetpts=PTS-STARTPTS[aout]`);
  }
  args.push('-filter_complex', filters.join(';'), '-map', '0:v:0', '-map', '[aout]', '-c:v', 'copy',
    '-c:a', 'aac', '-b:a', '192k', '-t', num(duration), '-movflags', '+faststart', outFile);
  return args;
}

module.exports = { audioMixArgs, collectTracks };
