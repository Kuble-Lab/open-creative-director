'use strict';

const path = require('node:path');
const camera = require('../glb-camera');
const ffmpeg = require('../ffmpeg');
const assets = require('./assets');
const { listValue } = require('./types');

const custom = { param: 'camera_view', equals: 'custom' };
const angles = [
  { id: 'azimuth', kind: 'slider', min: -180, max: 180, step: 1, default: 0 },
  { id: 'elevation', kind: 'slider', min: -90, max: 90, step: 1, default: 12 }
];
const aspect = { id: 'aspect_ratio', kind: 'select', options: camera.RATIOS, default: '1:1' };
const style = { id: 'backdrop', kind: 'select', options: camera.STYLES, default: 'studio', inline: true };
const common = {
  inputs: [{ id: 'model', type: 'model3d', required: true, suggest: 'runway.mesh' }],
  timeoutMs: camera.TIMEOUT + 60000
};

async function execute(ctx, inputs, params, movie) {
  const model = inputs.model;
  if (model?.type !== 'model3d' || model.sessionId !== ctx.sessionId || !/\.glb$/i.test(model.file)) throw new Error('Expected a workflow GLB.');
  const plan = camera.shot(params, movie);
  const dir = await assets.createScratchDir(ctx.sessionId);
  try {
    await camera.render(assets.assetFilePath(model), dir, plan, ctx.signal);
    ctx.signal?.throwIfAborted();
    if (movie) {
      const video = await assets.saveOutputFile(ctx.sessionId, {
        kind: 'video', ext: '.mp4', sourceFile: path.join(dir, 'orbit.mp4'), prompt: '360° · ' + model.assetId,
        duration: params.duration, alpha: false
      });
      return { variants: [{ video }] };
    }
    const views = [];
    for (const [i, [azimuth, elevation]] of plan.angles.entries()) {
      views.push(await assets.saveOutputFile(ctx.sessionId, {
        kind: 'image', ext: '.png', sourceFile: path.join(dir, i + '.png'), alpha: params.backdrop === 'transparent',
        prompt: model.assetId + ' · ' + azimuth + '° / ' + elevation + '°'
      }));
    }
    const variant = { image: views[0] };
    if (views.length > 1) variant.views = listValue('image', views);
    return { variants: [variant] };
  } finally {
    await assets.removeScratchDir(dir);
  }
}

const single = [{ id: 'image', type: 'image' }];
const series = { outputs: [...single, { id: 'views', type: 'image[]' }] };
function registerAll(registry) {
  registry.register({
    ...common, type: 'image.camera_3d', category: 'image', label: '3D Camera',
    description: 'Render one angle or a set of views from a GLB locally. Image always returns one frame, Views returns the full set.',
    keywords: ['camera', '3d', 'glb', 'turnaround', 'reference', 'product', 'angle', 'views', 'render'],
    outputs: single, portVariants: { param: 'camera_view', values: { hero: { outputs: single }, catalog: series, turntable: series } },
    params: [
      { id: 'camera_view', kind: 'select', options: camera.PRESETS, default: 'hero', inline: true },
      ...angles.map(param => ({ ...param, showIf: custom, inline: true })),
      style, aspect, { id: 'camera_size', kind: 'select', options: ['standard', 'large'], default: 'standard' }
    ],
    execute: (ctx, inputs, params) => execute(ctx, inputs, params, false)
  });
  registry.register({
    ...common, type: 'video.orbit_3d', category: 'video', label: '3D Orbit',
    description: 'Render a full rotation around the same GLB with fixed framing as a local 24 fps MP4 loop.',
    keywords: ['360', '3d', 'glb', 'orbit', 'loop', 'turntable', 'product', 'camera'],
    outputs: [{ id: 'video', type: 'video' }],
    params: [
      { id: 'duration', kind: 'integer', min: 2, max: 8, default: 4, inline: true },
      { ...style, options: camera.STYLES.filter(id => id !== 'transparent') }, aspect,
      ...angles, { id: 'reverse', kind: 'boolean', default: false }
    ],
    available: () => {
      if (!ffmpeg.binaries().available) return 'ffmpeg/ffprobe not found';
      return ffmpeg.hasEncoder('libx264') ? true : 'ffmpeg has no libx264';
    },
    execute: (ctx, inputs, params) => execute(ctx, inputs, params, true)
  });
}

module.exports = { registerAll };
