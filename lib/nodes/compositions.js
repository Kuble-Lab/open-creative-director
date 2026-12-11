'use strict';

// The param kinds that hold the layers of a stage ({ layers: [...] }) and the model that cleans each of them:
//   composition         the Composer (image.composer), public/nodes/composer-model.js
//   video_composition   the Video Composer (video.composer), public/nodes/video-composer-model.js (layers over time)
// The registry, the edit service and the assistant read them from here, so a new stage kind is one line.

const composerModel = require('../../public/nodes/composer-model');
const videoComposerModel = require('../../public/nodes/video-composer-model');

const MODELS = Object.freeze({ composition: composerModel, video_composition: videoComposerModel });
const KINDS = Object.freeze(Object.keys(MODELS));

const isCompositionKind = (kind) => Object.hasOwn(MODELS, kind);
const modelOf = (kind) => (isCompositionKind(kind) ? MODELS[kind] : null);

module.exports = { KINDS, isCompositionKind, modelOf };
