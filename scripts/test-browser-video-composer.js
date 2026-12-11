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
  await page.evaluate(() => {
    window.vcFixture.workflow.canManage = false; window.vcFixture.node.locked = true;
    window.OCDNodes.videoComposer.current().refreshSources();
  });
  assert.equal(await page.$$eval('.nv-vcmp-props input, .nv-vcmp-props select, .nv-vcmp-props button', controls => controls.length > 0 && controls.every(node => node.disabled)), true);
  await page.evaluate(() => window.OCDNodes.videoComposer.current().close());
  assert.equal(await page.$('.nv-vcmp'), null);
}).catch(error => { console.error(error); process.exitCode = 1; });
