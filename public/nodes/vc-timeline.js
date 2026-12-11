'use strict';

// Frame-exact timeline edits. Gestures always use their original layer plus a total pointer delta, never accumulated deltas.
// Snapping compares both moving edges; trimming preserves the opposite edge and never creates a negative source offset.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./video-composer-model'));
  else root.OCDNodes.vcTimeline = factory(root.OCDNodes.videoComposerModel);
})(typeof window !== 'undefined' ? window : this, function (model) {
  const { FPS, frame, clamp } = model;
  const ticks = seconds => Math.round(frame(seconds) * FPS);
  function targets(layers, id, playhead) {
    return [...new Set([frame(playhead), ...Array.from({ length: 181 }, (_, n) => n),
      ...layers.filter(layer => layer.id !== id).flatMap(layer => [layer.start, model.layerEnd(layer)])])];
  }
  function snap(time, points = [], threshold = 0) {
    let best = frame(time), distance = threshold + 1e-9;
    for (const point of points) {
      const delta = Math.abs(point - time);
      if (delta < distance) { best = frame(point); distance = delta; }
    }
    return best;
  }
  function edit(layer, delta, edge = 'move', { points = [], threshold = 0, max = 180, snapping = true } = {}) {
    const start = ticks(layer.start), duration = ticks(layer.duration), end = start + duration;
    const limit = ticks(max), offset = ticks(delta);
    const resolve = value => ticks(snapping ? snap(value / FPS, points, threshold) : value / FPS);
    if (edge === 'left') {
      const media = layer.type === 'video' || layer.type === 'audio';
      const next = clamp(resolve(start + offset), Math.max(0, media ? start - ticks(layer.trim_in) : 0), end - 1);
      return { start: next / FPS, duration: (end - next) / FPS,
        ...(media ? { trim_in: (ticks(layer.trim_in) + next - start) / FPS } : {}) };
    }
    if (edge === 'right') return { duration: (clamp(resolve(end + offset), start + 1, limit) - start) / FPS };
    let next = start + offset;
    if (snapping) {
      const left = resolve(next) - next, right = resolve(next + duration) - (next + duration);
      next += Math.abs(left) <= Math.abs(right) && left !== 0 ? left : right || left;
    }
    return { start: clamp(next, 0, Math.max(0, limit - duration)) / FPS };
  }
  function moveKey(layer, at, delta) {
    const original = (layer.keys || []).find(key => key.at === at);
    if (!original) return { keys: layer.keys || [] };
    const next = clamp(ticks(at) + ticks(delta), 0, ticks(layer.duration)) / FPS;
    return { keys: model.normalizeKeys([...(layer.keys || []).filter(key => key.at !== at && key.at !== next), { ...original, at: next }], layer) };
  }
  function deleteKey(layer, at) { return { keys: (layer.keys || []).filter(key => key.at !== at) }; }
  function timecode(time) {
    const value = Math.max(0, ticks(time));
    return [Math.floor(value / (60 * FPS)), Math.floor(value / FPS) % 60, value % FPS].map(n => String(n).padStart(2, '0')).join(':');
  }
  return { targets, snap, edit, moveKey, deleteKey, timecode };
});
