'use strict';

// Builds one Video Composer render page for the interval [t0, t0 + length). The render node supplies the media files beside this
// page and drives a paused GSAP timeline; the embedded model determines every layer's state. This builder performs no media work,
// starts no processes and writes no files. It reads only our own module sources to embed them, leaving callers to stage files,
// split the movie into chunks and render them. Text and attributes are escaped, CSS strings quoted, and script JSON uses the same
// encoder as the music-video HUD. People can provide text, never executable markup.

const fs = require('node:fs');
const path = require('node:path');
const model = require('../../public/nodes/video-composer-model');
const image = require('../../public/nodes/composer-model');
const { GSAP_URL, CSP_META } = require('../explainer-scene');
const { jsonForScript } = require('../music-video-hud/composition');

const escapeHtml = (value) => String(value).replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
// CSS escapes have a trailing space so the following character cannot extend a hex escape. This also prevents a closing style tag.
const cssString = (value) => '"' + String(value).replace(/[\x00-\x1f\x7f"'\\<>&\u2028\u2029]/g, (char) => `\\${char.charCodeAt(0).toString(16)} `) + '"';
const readSource = (file) => fs.readFileSync(path.resolve(__dirname, file), 'utf8');
const lookup = (files, key) => files instanceof Map ? files.get(key) : Object.hasOwn(files, key) ? files[key] : undefined;

// `weight` is one weight or the [min, max] range of a variable font; `style` 'italic' for the italic-only faces of the app.
function fontFaces(fonts) {
  const weightOf = (weight) => Array.isArray(weight)
    ? `${model.intIn(weight[0], 1, 1000, 100)} ${model.intIn(weight[weight.length - 1], 1, 1000, 900)}`
    : `${model.intIn(weight, 1, 1000, 400)}`;
  return fonts.filter((font) => font && typeof font.family === 'string' && typeof font.file === 'string').map((font) =>
    `@font-face{font-family:${cssString(font.family)};font-weight:${weightOf(font.weight)};src:url(${cssString(font.file)});font-display:block}`
  ).join('\n');
}

function layerStyle(layer, canvas) {
  const box = image.boxPx(layer, canvas);
  const common = `left:${box.x}px;top:${box.y}px;width:${box.w}px;height:${box.h}px;`;
  if (['text', 'subtitles'].includes(layer.type)) {
    const gradient = layer.type !== 'subtitles' && layer.gradient ? `background:${image.gradientCss(layer.gradient)};background-clip:text;-webkit-background-clip:text;color:transparent;` : '';
    return common + `height:auto;font-family:${cssString(layer.font)};font-weight:${layer.weight};font-size:${image.fontPx(layer, canvas)}px;` +
      `color:${layer.color};text-align:${layer.align};line-height:${layer.line_height};letter-spacing:${layer.letter_spacing}em;` +
      (layer.shadow ? 'text-shadow:0 2px 8px #00000080;' : '') + gradient;
  }
  const radius = layer.type === 'shape' && layer.shape === 'ellipse' ? '50%' : `${Math.min(box.w, box.h) * layer.radius / 100}px`;
  return common + `overflow:hidden;border-radius:${radius};` + (layer.type === 'shape' ? `background:${layer.gradient ? image.gradientCss(layer.gradient) : layer.fill};` : '');
}

// The clip elements of one video layer within the chunk frames [from, to). HyperFrames seeks every clip on its own clock, so a looping
// layer with a known source length becomes one clip per pass through the source (each starting at the right media time); a layer that
// does not loop, or whose source length is unknown, is one clip.
function videoClips(layer, { from, to, startFrame, file, track, sourceDuration }) {
  const clip = (start, end, mediaStart) =>
    `<video class="clip" muted playsinline src="${escapeHtml(file)}" data-start="${(start - startFrame) / model.FPS}" data-duration="${(end - start) / model.FPS}" ` +
    `data-media-start="${model.frame(mediaStart)}" data-track-index="${track}" style="object-fit:${layer.fit}"></video>`;
  const mediaAt = (frameNo) => layer.trim_in + frameNo / model.FPS - layer.start;
  if (!layer.loop || !sourceDuration) return clip(from, to, mediaAt(from));
  const period = Math.max(1, Math.round(sourceDuration * model.FPS));
  const clips = [];
  for (let at = from; at < to;) {
    const offset = Math.round(mediaAt(at) * model.FPS) % period;
    const end = Math.min(to, at + period - offset);
    clips.push(clip(at, end, offset / model.FPS));
    at = end;
  }
  return clips.join('');
}

// `files` maps model source keys to staged filenames; `sources` is accepted as the original plan's name for that same mapping.
// Missing media produces { id, source } in skipped. Only layers intersecting this chunk are emitted, in their original z-order.
function compile(doc, options = {}) {
  const composition = model.normalizeComposition(doc);
  const canvas = options.canvas || model.canvasSize({});
  if (![canvas.width, canvas.height].every((n) => Number.isInteger(n) && n > 0 && n <= image.LIMITS.maxEdge)) throw new RangeError('canvas needs positive integer width and height');
  const t0 = model.frame(options.t0 ?? 0);
  const length = model.frame(options.length ?? model.docDuration(composition));
  if (t0 < 0 || length <= 0 || t0 + length > model.LIMITS.duration + 1e-9) throw new RangeError('chunk must be within 0..180 seconds and at least one frame long');
  const endFrame = Math.round((t0 + length) * model.FPS);
  const startFrame = Math.round(t0 * model.FPS);
  const files = options.files || options.sources || {};
  const skipped = [];
  const layers = [];
  const htmlLayers = [];
  for (const layer of composition.layers) {
    if (layer.hidden || layer.type === 'audio') continue;
    const from = Math.max(startFrame, Math.round(layer.start * model.FPS));
    const to = Math.min(endFrame, Math.round(model.layerEnd(layer) * model.FPS));
    if (to <= from) continue;
    let content = '';
    if (layer.type === 'video' || layer.type === 'image') {
      const source = model.sourceKey(layer);
      const file = lookup(files, source);
      if (typeof file !== 'string' || !file) { skipped.push({ id: layer.id, source }); continue; }
      if (layer.type === 'video') {
        content = videoClips(layer, { from, to, startFrame, file, track: layers.length, sourceDuration: model.mediaDuration(layer, options) });
      } else {
        content = `<img src="${escapeHtml(file)}" alt="" style="object-fit:${layer.fit};transform:scale(${layer.flip_x ? -1 : 1},${layer.flip_y ? -1 : 1})">`;
      }
    } else if (['text', 'subtitles'].includes(layer.type)) content = escapeHtml(image.layerText(layer, options.texts));
    if (layer.type === 'subtitles') {
      // Resolve the input once, then the embedded model selects the active cue at every seek.
      layer.cues = model.subtitleCues(layer, options.texts); layer.text_input = null;
      const active = model.frameState({ layers: [layer] }, t0)[0];
      const paint = layer.gradient ? `background-image:${image.gradientCss(layer.gradient)};background-clip:text;-webkit-background-clip:text;color:transparent;` : '';
      content = `<span style="background-color:${model.subtitleBackground(layer)};box-decoration-break:clone;-webkit-box-decoration-break:clone"><span style="${escapeHtml(paint)}">${escapeHtml(active?.text || '')}</span></span>`;
    }
    const initial = model.frameState({ layers: [layer] }, t0)[0];
    let style = layerStyle(layer, canvas);
    if (initial) {
      const css = model.frameCss(initial, canvas);
      if (['text', 'subtitles'].includes(layer.type) && !layer.keys.length) css.height = 'auto';
      style += Object.entries(css).map(([key, value]) => `${key.replace(/[A-Z]/g, letter => '-' + letter.toLowerCase())}:${value};`).join('');
    }
    htmlLayers.push(`<div id="vc-${layer.id}" class="vc-layer vc-${layer.type}" data-layer-id="${layer.id}" aria-label="${escapeHtml(layer.name)}" style="${escapeHtml(style)}">${content}</div>`);
    layers.push(layer);
  }
  const background = (image.hexColor(options.background) || '#000000').slice(0, 7);
  const data = { doc: { layers }, canvas, t0, duration: length, mediaDurations: options.mediaDurations instanceof Map ? Object.fromEntries(options.mediaDurations) : options.mediaDurations || {} };
  const scripts = ['../../public/nodes/composer-model.js', '../../public/nodes/video-composer-model.js', './runtime.browser.js'].map(readSource);
  if (scripts.some((source) => /<\/script/i.test(source))) throw new Error('an embedded composer module contains a closing script tag');
  return { html: `<!doctype html>
<html lang="en"><head><meta charset="utf-8">${CSP_META}
<style>${fontFaces(options.fonts || [])}
html,body{margin:0;width:${canvas.width}px;height:${canvas.height}px;overflow:hidden}
#main{position:relative;overflow:hidden;width:${canvas.width}px;height:${canvas.height}px;background:${background}}
.vc-layer{position:absolute;transform-origin:center;visibility:hidden;box-sizing:border-box}
.vc-text,.vc-subtitles{white-space:pre-wrap;overflow-wrap:break-word}
.vc-layer>video,.vc-layer>img{display:block;width:100%;height:100%}
</style><script src="${GSAP_URL}"></script></head><body>
<div id="main" data-composition-id="main" data-width="${canvas.width}" data-height="${canvas.height}" data-start="0" data-duration="${length}" data-fps="${model.FPS}">
${htmlLayers.join('\n')}
<script>window.__VIDEO_COMPOSER_DATA=${jsonForScript(data)};</script>
${scripts.map((source) => `<script>${source}</script>`).join('\n')}
</div></body></html>`, skipped };
}

module.exports = { compile };
