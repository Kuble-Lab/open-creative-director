'use strict';

// A provider-free editor fixture: moving a bar commits its start and playback advances the same frame clock as the stage.
const assert = require('node:assert/strict');
const { runBrowserTest } = require('./support/browser');
runBrowserTest('test-browser-video-composer.js', async ({ page, workflow, open }) => {
  const id = await workflow(); await open(id, 'editor');
  await page.evaluate(() => {
    const { videoComposer, videoComposerModel: model } = window.OCDNodes;
    const fixture = window.vcFixture = { workflow: { canManage: true }, commits: [], node: { id: 'vc', params: {
      layers: { layers: [{ ...model.newLayer('shape', [], { start: 0, duration: 8 }), id: 'back' }, { ...model.newLayer('text', [], { text: '<b>Literal title</b>', start: 1, duration: 4 }), id: 'title' }] }, duration: 'auto'
    } } };
    videoComposer.open({ nodeId: 'vc', getNode: () => fixture.node, getWorkflow: () => fixture.workflow, sources: () => ({}),
      commit: patch => { Object.assign(fixture.node.params, patch); fixture.commits.push(patch); } });
  });
  await page.waitForSelector('.nv-vcmp-bar[data-id="title"]');
  assert.equal(await page.$eval('.nv-vcmp-layer[data-id="title"] .nv-vcmp-content', node => node.querySelector('b')), null, 'text stays literal');
  const box = await page.$eval('.nv-vcmp-bar[data-id="title"]', node => { const r = node.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; });
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2); await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + 60, box.y + box.height / 2, { steps: 4 }); await page.mouse.up();
  assert.equal(await page.evaluate(() => window.vcFixture.node.params.layers.layers.find(layer => layer.id === 'title').start), 2);
  await page.click('.nv-vcmp-play');
  await page.waitForFunction(() => window.OCDNodes.videoComposer.current().time >= .2);
  assert.ok(await page.$eval('.nv-vcmp-playhead', node => parseFloat(node.style.left)) > 0);
  await page.keyboard.press('Space');
  const paused = await page.evaluate(() => window.OCDNodes.videoComposer.current().time);
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  assert.equal(await page.evaluate(() => window.OCDNodes.videoComposer.current().time), paused);
  // Undo/redo include timing, and module/layer permissions are re-evaluated when refreshing.
  await page.keyboard.down('Control'); await page.keyboard.press('z'); await page.keyboard.up('Control');
  assert.equal(await page.evaluate(() => window.vcFixture.node.params.layers.layers.find(layer => layer.id === 'title').start), 1);
  await page.keyboard.down('Control'); await page.keyboard.down('Shift'); await page.keyboard.press('z'); await page.keyboard.up('Shift'); await page.keyboard.up('Control');
  assert.equal(await page.evaluate(() => window.vcFixture.node.params.layers.layers.find(layer => layer.id === 'title').start), 2);
  // Existing keys enable auto-key for a stage gesture. Base geometry stays untouched; the whole drag is one undo step.
  await page.evaluate(() => {
    const model = window.OCDNodes.videoComposerModel, fixture = window.vcFixture;
    fixture.node.params.layers.layers.push(model.newLayer('shape', fixture.node.params.layers.layers,
      { id: 'unused', start: 0, duration: 8, x: 5, y: 20, w: 20, h: 20, keys: [{ at: 0, x: 20 }] }));
    const keyed = fixture.node.params.layers.layers[fixture.node.params.layers.layers.length - 1]; keyed.id = 'keyed';
    fixture.node.params.layers.layers.push({ ...model.newLayer('subtitles', fixture.node.params.layers.layers,
      { start: 0, duration: 8, cues: [{ start: 1, end: 2, text: 'Timed <i>caption</i>' }] }), id: 'subs' });
    window.OCDNodes.videoComposer.current().refreshSources();
    window.OCDNodes.videoComposer.current().seek(3);
  });
  await page.click('.nv-vcmp-row[data-id="keyed"] .nv-vcmp-name');
  const commitsBefore = await page.evaluate(() => window.vcFixture.commits.length);
  const stageBox = await page.$eval('.nv-vcmp-layer[data-id="keyed"]', node => { const r = node.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; });
  await page.mouse.move(stageBox.x + stageBox.w / 2, stageBox.y + stageBox.h / 2); await page.mouse.down();
  await page.mouse.move(stageBox.x + stageBox.w / 2 + 40, stageBox.y + stageBox.h / 2 + 10, { steps: 5 }); await page.mouse.up();
  const keyed = await page.evaluate(() => window.vcFixture.node.params.layers.layers.find(layer => layer.id === 'keyed'));
  assert.equal(keyed.x, 5); assert.equal(keyed.keys.length, 2);
  assert.ok(keyed.keys.find(key => key.at === 3).x > 20);
  assert.equal(await page.evaluate(() => window.vcFixture.commits.length), commitsBefore + 1);
  await page.keyboard.down('Control'); await page.keyboard.press('z'); await page.keyboard.up('Control');
  assert.equal(await page.evaluate(() => window.vcFixture.node.params.layers.layers.find(layer => layer.id === 'keyed').keys.length), 1);
  // At an existing key time, the gesture updates that key rather than adding one or touching the base box.
  await page.evaluate(() => window.OCDNodes.videoComposer.current().seek(0));
  const existingBox = await page.$eval('.nv-vcmp-layer[data-id="keyed"]', node => { const r = node.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; });
  await page.mouse.move(existingBox.x + existingBox.w / 2, existingBox.y + existingBox.h / 2); await page.mouse.down();
  await page.mouse.move(existingBox.x + existingBox.w / 2 + 25, existingBox.y + existingBox.h / 2, { steps: 4 }); await page.mouse.up();
  const updatedKey = await page.evaluate(() => window.vcFixture.node.params.layers.layers.find(layer => layer.id === 'keyed'));
  assert.equal(updatedKey.x, 5); assert.equal(updatedKey.keys.length, 1); assert.ok(updatedKey.keys[0].x > 20);
  // Cue visibility is evaluated on seek, including backwards and exact end boundaries. No subtitle markup becomes DOM.
  await page.evaluate(() => window.OCDNodes.videoComposer.current().seek(1));
  assert.equal(await page.$eval('.nv-vcmp-layer[data-id="subs"] .nv-vcmp-content', node => node.textContent), 'Timed caption');
  assert.equal(await page.$('.nv-vcmp-layer[data-id="subs"] i'), null);
  await page.evaluate(() => window.OCDNodes.videoComposer.current().seek(2));
  assert.equal(await page.$eval('.nv-vcmp-layer[data-id="subs"]', node => node.style.display), 'none');
  await page.evaluate(() => window.OCDNodes.videoComposer.current().seek(1.5));
  assert.equal(await page.$eval('.nv-vcmp-layer[data-id="subs"]', node => node.style.display), '');
  // A selected diamond receives Delete; it must not delete its layer.
  await page.click('.nv-vcmp-row[data-id="keyed"] .nv-vcmp-name');
  await page.click('.nv-vcmp-bar[data-id="keyed"] .nv-vcmp-key');
  await page.keyboard.press('Delete');
  assert.equal(await page.evaluate(() => window.vcFixture.node.params.layers.layers.find(layer => layer.id === 'keyed').keys.length), 0);
  await page.evaluate(() => {
    window.vcFixture.workflow.canManage = false; window.vcFixture.node.locked = true;
    window.OCDNodes.videoComposer.current().refreshSources();
  });
  assert.equal(await page.$$eval('.nv-vcmp-props input, .nv-vcmp-props select, .nv-vcmp-props button', controls => controls.length > 0 && controls.every(node => node.disabled)), true);
  await page.evaluate(() => window.OCDNodes.videoComposer.current().close());
  assert.equal(await page.$('.nv-vcmp'), null);
}).catch(error => { console.error(error); process.exitCode = 1; });
