'use strict';

// A small offline turntable. Decode the mesh once per shot, in a separate process.
// Stream RGBA directly to ffmpeg so a movie never needs a folder of raw frames.
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { pipeline } = require('node:stream/promises');
const { buildScene, parseGlb, orbitBounds, renderToRgba, encodePng } = require('./glb-preview');
const ffmpeg = require('./ffmpeg');

const FPS = 24;
const ANGLES = {
  hero: [35, 16], front: [0, 0], left: [-90, 0], back: [180, 0], right: [90, 0], top: [0, 90], bottom: [0, -90]
};
const SETS = {
  catalog: ['hero', 'front', 'left', 'back', 'right', 'top'].map(key => ANGLES[key]),
  turntable: Array.from({ length: 8 }, (_, i) => [45 * i, 12])
};
const PRESETS = [...Object.keys(ANGLES), ...Object.keys(SETS), 'custom'];
const STYLES = ['studio', 'night', 'white', 'transparent'];
const RATIOS = ['1:1', '16:9', '9:16'];
const TIMEOUT = 15 * 60 * 1000;

function shot(params, movie) {
  const { aspect_ratio: ratio, backdrop, azimuth, elevation, duration, camera_view: preset } = params;
  if (!RATIOS.includes(ratio) || !STYLES.includes(backdrop) || (movie && backdrop === 'transparent')) throw new Error('Invalid camera format.');
  if (!Number.isFinite(azimuth) || Math.abs(azimuth) > 180 || !Number.isFinite(elevation) || Math.abs(elevation) > 90) throw new Error('Invalid camera angle.');
  if (movie && (!Number.isInteger(duration) || duration < 2 || duration > 8)) throw new Error('Invalid shot duration.');
  if (!movie && !PRESETS.includes(preset)) throw new Error('Invalid view preset.');
  const [long, short] = movie ? [1280, 720] : params.camera_size === 'large' ? [1920, 1080] : [1280, 720];
  const square = movie ? 960 : params.camera_size === 'large' ? 1920 : 1024;
  const [width, height] = ratio === '1:1' ? [square, square] : ratio === '16:9' ? [long, short] : [short, long];
  const frames = duration * FPS;
  const angles = movie
    ? Array.from({ length: frames }, (_, i) => [azimuth + (params.reverse ? -1 : 1) * 360 * i / frames, elevation])
    : SETS[preset] || [preset === 'custom' ? [azimuth, elevation] : ANGLES[preset]];
  return { width, height, angles, backdrop, movie, locked: movie || preset === 'turntable' };
}

// Approximate the contact patch by the bounds of the lowest 6% of the mesh.
// Project it onto the floor with the current camera, including the tilt of its axes.
function footprint(scene) {
  const [left, bottom, rear] = scene.min;
  const [right, top, front] = scene.max;
  const threshold = bottom + (top - bottom) * 0.06;
  let x0 = right, x1 = left, z0 = front, z1 = rear;
  for (const { pos } of scene.items) {
    for (let i = 0; i < pos.length; i += 3) {
      if (pos[i + 1] > threshold) continue;
      x0 = Math.min(x0, pos[i]);
      x1 = Math.max(x1, pos[i]);
      z0 = Math.min(z0, pos[i + 2]);
      z1 = Math.max(z1, pos[i + 2]);
    }
  }
  return { x: (x0 + x1) / 2, y: bottom, z: (z0 + z1) / 2,
    rx: Math.max(x1 - x0, (right - left) * 0.25) / 2, rz: Math.max(z1 - z0, (front - rear) * 0.25) / 2 };
}

function floorShadow(project, { x, y, z, rx, rz }, size) {
  const [cx, cy] = project(x, y, z);
  const [u, v] = project(x + rx, y, z);
  const [w, h] = project(x, y, z + rz);
  const xx = (u - cx) ** 2 + (w - cx) ** 2 + (0.04 * size) ** 2;
  const yy = (v - cy) ** 2 + (h - cy) ** 2 + (0.015 * size) ** 2;
  const xy = (u - cx) * (v - cy) + (w - cx) * (h - cy);
  const det = xx * yy - xy * xy;
  return { cx, cy, a: yy / det, b: -2 * xy / det, c: xx / det, softX: 1 / (xx + (0.12 * size) ** 2), softY: 1 / (yy + (0.076 * size) ** 2) };
}

function backdropFor(width, height, style) {
  if (style === 'transparent') return null;
  const bg = new Uint8ClampedArray(width * height * 3);
  if (style === 'white') return bg.fill(255);
  const dark = style === 'night';
  const base = dark ? [16, 20, 30] : [222, 225, 230];
  const light = dark ? [52, 62, 76] : [33, 30, 25];
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const glow = Math.exp(-2.8 * ((x / width - 0.41) ** 2 + (y / height - 0.45) ** 2));
      const at = (y * width + x) * 3;
      for (let i = 0; i < 3; i += 1) bg[at + i] = base[i] + light[i] * glow;
    }
  }
  return bg;
}

function composite(data, bg, width, shadow) {
  if (!bg) return;
  for (let i = 0, j = 0; i < data.length; i += 4, j += 3) {
    if (data[i + 3] === 255) continue;
    const a = data[i + 3] / 255;
    let light = 1;
    if (shadow) {
      const dx = (i / 4) % width - shadow.cx;
      const dy = Math.floor(i / 4 / width) - shadow.cy;
      const d2 = dx * dx * shadow.a + dx * dy * shadow.b + dy * dy * shadow.c;
      light -= 0.36 * Math.exp(-1.6 * d2) + 0.18 * Math.exp(-1.3 * (dx * dx * shadow.softX + dy * dy * shadow.softY));
    }
    for (let k = 0; k < 3; k += 1) data[i + k] = Math.round(data[i + k] * a + bg[j + k] * light * (1 - a));
    data[i + 3] = 255;
  }
}

async function draw(file, dir, plan) {
  const scene = buildScene(parseGlb(fs.readFileSync(file)), { warn: () => { throw new Error('CAMERA_TEXTURE'); } });
  const { width, height, angles, backdrop, movie, locked } = plan;
  const bounds = locked ? orbitBounds(scene, angles[0][1]) : null;
  const bg = backdropFor(width, height, backdrop);
  const patch = footprint(scene);
  for (const [i, [azimuthDeg, elevationDeg]] of angles.entries()) {
    let shadow;
    const { data } = renderToRgba(scene, { width, height, azimuthDeg, elevationDeg, bounds, margin: 0.095,
      onProjection(project) {
        if (backdrop !== 'white' && elevationDeg >= 0 && elevationDeg < 60) {
          shadow = floorShadow(project, patch, Math.min(width, height));
        }
      }
    });
    composite(data, bg, width, shadow);
    if (movie) {
      if (!process.stdout.write(data)) await once(process.stdout, 'drain');
    } else {
      fs.writeFileSync(path.join(dir, i + '.png'), encodePng(width, height, data));
    }
  }
}

function cameraError(code) {
  return Object.assign(new Error('Could not render this GLB. Check the geometry, textures and local ffmpeg installation.'), { code });
}

async function runShot(file, dir, plan, signal) {
  signal?.throwIfAborted();
  const binary = plan.movie ? ffmpeg.binaries().ffmpeg : null;
  if (plan.movie && !binary) throw cameraError('CAMERA_RENDER');
  const args = ['--max-old-space-size=2048', __filename, file, dir, JSON.stringify(plan)];
  const children = [];
  const stop = () => { for (const child of children) if (child.exitCode === null) child.kill('SIGKILL'); };
  const deadline = AbortSignal.timeout(TIMEOUT);
  deadline.addEventListener('abort', stop, { once: true });
  signal?.addEventListener('abort', stop, { once: true });
  function start(command, params, stdio) {
    const child = spawn(command, params, { stdio, windowsHide: true });
    children.push(child);
    let message = '';
    child.stderr.on('data', bytes => { message = (message + bytes).slice(-1024); });
    const done = once(child, 'close').then(([code]) => {
      if (code !== 0) throw cameraError(message.includes('CAMERA_TEXTURE') ? 'CAMERA_TEXTURE' : 'CAMERA_RENDER');
    });
    return { child, done };
  }
  try {
    const renderer = start(process.execPath, args, ['ignore', 'pipe', 'pipe']);
    if (!plan.movie) return await renderer.done;
    const encoder = start(binary, ['-nostdin', '-v', 'error', '-f', 'rawvideo', '-pix_fmt', 'rgba',
      '-s', plan.width + 'x' + plan.height, '-framerate', String(FPS), '-i', 'pipe:0', '-an', '-c:v', 'libx264',
      '-threads', '2', '-crf', '17', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', path.join(dir, 'orbit.mp4')], ['pipe', 'ignore', 'pipe']);
    await Promise.all([renderer.done, encoder.done, pipeline(renderer.child.stdout, encoder.child.stdin)]);
  } catch (err) {
    stop();
    signal?.throwIfAborted();
    if (deadline.aborted) throw cameraError('CAMERA_TIMEOUT');
    throw err.code === 'CAMERA_TEXTURE' ? err : cameraError('CAMERA_RENDER');
  } finally {
    signal?.removeEventListener('abort', stop);
    deadline.removeEventListener('abort', stop);
  }
}

// Limit memory across workflows. Cancellation while queued must not start a child.
let queue = Promise.resolve();
function render(file, dir, plan, signal) {
  const result = queue.then(() => runShot(file, dir, plan, signal));
  queue = result.catch(() => {});
  return result;
}

if (require.main === module) {
  draw(process.argv[2], process.argv[3], JSON.parse(process.argv[4])).catch(err => {
    process.stderr.write(err.message + '\n');
    process.exitCode = 1;
  });
}

module.exports = { render, shot, PRESETS, STYLES, RATIOS, TIMEOUT, FPS };
