'use strict';

// Splits a Video Composer movie into render chunks. A render job takes at most MAX_SECONDS of film and at most MAX_FILES files
// beside its page (lib/tools/render.js), so a chunk ends at the earlier of the two: at MAX_SECONDS, or at the last layer boundary
// before the visual media in view would exceed MAX_FILES. Chunks are whole frames, follow each other without gaps and cover the
// movie exactly. Pure: the node supplies the document and the movie length, this module only plans.

const model = require('../../public/nodes/video-composer-model');

const MAX_SECONDS = 24;
// lib/tools/shared.js MAX_RENDER_ASSETS: the files one render job may take
const MAX_FILES = 10;

// The visual media layers (videos and images that are shown), as { from, to, key } in frames.
function mediaSpans(doc) {
  return model.normalizeComposition(doc).layers
    .filter((layer) => !layer.hidden && (layer.type === 'video' || layer.type === 'image'))
    .map((layer) => ({ from: Math.round(layer.start * model.FPS), to: Math.round(model.layerEnd(layer) * model.FPS), key: model.sourceKey(layer) }));
}

function filesIn(spans, from, to) {
  const keys = new Set();
  for (const span of spans) if (span.from < to && span.to > from) keys.add(span.key);
  return keys;
}

class TooManyFilesError extends Error {
  constructor(at, count) {
    super(`at ${Math.round((at / model.FPS) * 10) / 10} s, ${count} videos and images are shown at the same time; a render job takes at most ${MAX_FILES}`);
    this.code = 'VIDEO_COMPOSER_TOO_MANY_MEDIA';
    this.data = { at: Math.round((at / model.FPS) * 10) / 10, count, max: MAX_FILES };
  }
}

// Returns [{ index, t0, length, frames }] for a movie of `duration` seconds.
function planChunks(doc, duration, { maxSeconds = MAX_SECONDS, maxFiles = MAX_FILES } = {}) {
  const total = Math.round(model.frame(duration) * model.FPS);
  if (!(total > 0)) throw new RangeError('the movie needs at least one frame');
  const limit = Math.round(maxSeconds * model.FPS);
  const spans = mediaSpans(doc);
  const boundaries = [...new Set(spans.flatMap((span) => [span.from, span.to]))].sort((a, b) => a - b);
  const chunks = [];
  for (let from = 0; from < total;) {
    let to = Math.min(total, from + limit);
    if (filesIn(spans, from, to).size > maxFiles) {
      // the longest chunk that ends on a layer boundary and stays within the files a job takes
      const fitting = boundaries.filter((edge) => edge > from && edge < to && filesIn(spans, from, edge).size <= maxFiles);
      if (!fitting.length) throw new TooManyFilesError(from, filesIn(spans, from, Math.min(to, boundaries.find((edge) => edge > from) ?? to)).size);
      to = fitting[fitting.length - 1];
    }
    chunks.push({ index: chunks.length, t0: from / model.FPS, length: (to - from) / model.FPS, frames: to - from });
    from = to;
  }
  return chunks;
}

// The source keys a chunk shows (the files its render job needs).
function chunkSources(doc, chunk) {
  const from = Math.round(chunk.t0 * model.FPS);
  return [...filesIn(mediaSpans(doc), from, from + chunk.frames)];
}

module.exports = { planChunks, chunkSources, TooManyFilesError, MAX_SECONDS, MAX_FILES };
