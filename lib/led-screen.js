'use strict';

// The LED screen look (a film shown on an LED wall and filmed again, as in many trailers): a fine grid of glowing dots with dark gaps between them.
// The picture is partly reduced to one colour per dot (half way between the film and a true pixel grid, so faces stay readable), a little more
// saturated and lifted (the gaps take light away, and an LED is never fully black), then a mask with the dots goes over it (made once, a single
// frame that the overlay repeats) and a slight blur softens the dots as a camera lens would. Only ffmpeg filters of every build: scale, blend, eq,
// lutyuv, color, geq, overlay, gblur.
//
//   normalize({ size, strength })                  the clamped settings
//   grid(width, height, size)                      { cols, rows }: the number of dots across and down
//   maskAlpha({ width, height, size, strength })   the geq expression of the darkness of the mask (0 to 255)
//   ledGraph({ input, output, width, height, size, strength, prefix })
//                                                  a piece of a filter graph from the label `input` to the label `output` (labels without brackets)

const DEFAULTS = Object.freeze({ size: 5, strength: 0.75 });
const LIMITS = Object.freeze({ size: [3, 24], strength: [0, 1] });
// the dot: a rounded square (p-norm 3) with this radius in units of its cell; inside it gets a little darker towards its edge
const DOT_RADIUS = 0.36;
const DOT_FALLOFF = 0.35;

const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const round = (value, digits = 4) => Math.round(value * 10 ** digits) / 10 ** digits;

function normalize({ size, strength } = {}) {
  const s = Number(size);
  const k = Number(strength);
  return {
    size: Number.isFinite(s) ? clamp(Math.round(s), LIMITS.size[0], LIMITS.size[1]) : DEFAULTS.size,
    strength: Number.isFinite(k) ? round(clamp(k, LIMITS.strength[0], LIMITS.strength[1]), 3) : DEFAULTS.strength
  };
}

function grid(width, height, size) {
  const w = Math.max(1, Math.round(width));
  const h = Math.max(1, Math.round(height));
  return { cols: Math.max(1, Math.round(w / size)), rows: Math.max(1, Math.round(h / size)) };
}

function maskAlpha({ width, height, size, strength }) {
  const { cols, rows } = grid(width, height, size);
  const u = `(X*${cols}/${width}-floor(X*${cols}/${width})-0.5)`;
  const v = `(Y*${rows}/${height}-floor(Y*${rows}/${height})-0.5)`;
  const d = `pow(pow(abs(${u}),3)+pow(abs(${v}),3),1/3)`;
  // anti-aliased edge: a little more than one pixel wide
  const soft = round(1.2 / size);
  const dot = `clip((${DOT_RADIUS}-${d})/${soft}+0.5,0,1)`;
  return `${round(255 * strength, 2)}*(1-${dot}*(1-${DOT_FALLOFF}*pow(min(1,${d}/${DOT_RADIUS}),2)))`;
}

function ledGraph({ input, output, width, height, size, strength, prefix = 'led' }) {
  const settings = normalize({ size, strength });
  const w = Math.round(width);
  const h = Math.round(height);
  if (!(w > 0 && h > 0)) throw new Error('LED screen: the size of the picture is unknown');
  const k = settings.strength;
  const { cols, rows } = grid(w, h, settings.size);
  const pixel = round(0.6 * k, 3);
  const gain = round(1 + 0.7 * k, 3);
  const lift = round(8 * k, 2);
  const sigma = round(Math.max(0.3, settings.size * 0.09), 2);
  const p = prefix;
  return [
    `[${input}]format=yuv420p,setsar=1,split=2[${p}o][${p}q]`,
    `[${p}q]scale=${cols}:${rows}:flags=area,scale=${w}:${h}:flags=neighbor,setsar=1[${p}px]`,
    `[${p}px][${p}o]blend=all_mode=normal:all_opacity=${pixel},eq=saturation=${round(1 + 0.25 * k, 3)},lutyuv=y='clip(16+${lift}+(val-16)*${gain},0,255)'[${p}lit]`,
    `color=c=black:s=${w}x${h}:r=1:d=1,format=rgba,geq=r=0:g=0:b=0:a='${maskAlpha({ width: w, height: h, size: settings.size, strength: k })}'[${p}mask]`,
    `[${p}lit][${p}mask]overlay=x=0:y=0:format=yuv420:eof_action=repeat,gblur=sigma=${sigma},format=yuv420p[${output}]`
  ].join(';');
}

module.exports = { DEFAULTS, LIMITS, normalize, grid, maskAlpha, ledGraph };
