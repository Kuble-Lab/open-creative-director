'use strict';

// The layers of image.layers carry their name and box into the result items (get_workflow_results, get_run), so an agent
// can place them in a Composer (found in the live example workflow, 2026-12-09).
const assert = require('node:assert/strict');
const { itemsOfVariant } = require('../lib/nodes/run-service');

const layer = (assetId, extra) => ({ type: 'image', sessionId: 'sess-abc123', assetId, url: `/assets/sess-abc123/${assetId}.png`, ...extra });
const items = itemsOfVariant({
  layers: { type: 'list', itemType: 'image', items: [
    layer('bg01', { label: 'Hintergrund', box: { x: 0, y: 0, w: 100, h: 100 } }),
    layer('fg01', { label: 'Roter Kreis', box: { x: 54.3, y: 37, w: 33.6, h: 33.6 } }),
    layer('fg02', { box: { x: 'bad', y: 0, w: 1, h: 1 } })
  ] }
});
assert.equal(items.length, 3);
assert.equal(items[0].label, 'Hintergrund');
assert.deepEqual(items[1].box, { x: 54.3, y: 37, w: 33.6, h: 33.6 });
assert.equal(items[1].label, 'Roter Kreis');
assert.equal(Object.hasOwn(items[2], 'label'), false);
assert.equal(Object.hasOwn(items[2], 'box'), false, 'an invalid box is left out');
const plain = itemsOfVariant({ image: layer('img01') });
assert.equal(Object.hasOwn(plain[0], 'label') || Object.hasOwn(plain[0], 'box'), false, 'an ordinary image has no layer fields');
console.log('test-layer-result-items.js: ok');
