'use strict';

// Lock UI integration, including a stale-tab server rejection. No provider calls.
const assert = require('node:assert/strict');
const { runBrowserTest } = require('./support/browser');
const lock = { by: 'owner@example.test', at: '2026-12-11T12:00:00Z' };

runBrowserTest('test-browser-node-locks.js', async ({ page, workflow, open, store }) => {
  const id = await workflow();
  const saved = await store.getWorkflow(id);
  const lockedGraph = { ...saved.workflow.graph, nodes: saved.workflow.graph.nodes.map((entry) => entry.id === 'brief' ? { ...entry, locked: lock } : entry) };
  await store.saveGraph(id, { actor: { system: true }, baseRev: saved.workflow.rev, graph: lockedGraph });
  await open(id, 'editor');
  await page.evaluate(() => {
    const { editor, main } = window.OCDNodes;
    editor.getWorkflow().canManage = false; // Model a collaborator; the fixture itself runs in local mode.
    main.canvas.render(editor.getGraph());
    main.setSelection({ nodes: ['brief'], notes: [], groups: [], edge: null });
  });
  await page.waitForSelector('.nv-lock-notice');
  assert.equal(await page.$eval('.nv-node[data-id="brief"] .nv-node-lock', el => !el.classList.contains('hidden')), true);
  assert.equal(await page.$eval('.nv-insp-title', el => el.disabled), true);
  assert.equal(await page.$eval('.nv-insp-fields textarea', el => el.disabled), true);
  assert.equal(await page.$eval('.nv-insp-lock', el => el.disabled), true);
  assert.equal(await page.$eval('.nv-node[data-id="brief"] textarea', el => el.disabled), true);
  const original = await page.evaluate(() => JSON.stringify(window.OCDNodes.editor.getGraph()));
  await page.evaluate(() => window.OCDNodes.editor.deleteSelection());
  assert.equal(await page.evaluate(() => JSON.stringify(window.OCDNodes.editor.getGraph())), original, 'locked delete keeps the graph');
  assert.equal(await page.$eval('.nv-node[data-id="brief"] .nv-node-run', el => el.disabled), false, 'running remains available');
  // A mixed selection removes only the unprotected node (final has no edge to brief).
  await page.evaluate(() => {
    const main = window.OCDNodes.main;
    main.setSelection({ nodes: ['brief', 'final'], notes: [], groups: [], edge: null });
    main.deleteSelection();
  });
  assert.deepEqual(await page.evaluate(() => window.OCDNodes.editor.getGraph().nodes.filter(n => ['brief', 'final'].includes(n.id)).map(n => n.id)), ['brief']);
  await page.evaluate(() => window.OCDNodes.editor.flushSave());
  // Composer can be inspected without any provider calls or a Composer executor in this fixture.
  await page.evaluate(() => {
    const { composer, composerModel: model } = window.OCDNodes;
    const fixed = { ...model.newLayer('shape', [], { locked: true }), id: 'fixed' };
    const free = { ...model.newLayer('shape', [], {}), id: 'free' };
    const fixture = window.lockComposerFixture = { workflow: { canManage: false }, commits: 0,
      node: { id: 'composer', params: { layers: { layers: [fixed, free] } } } };
    composer.open({ nodeId: 'composer', getNode: () => fixture.node, getWorkflow: () => fixture.workflow,
      sources: () => ({}), commit: () => { fixture.commits++; } });
  });
  await page.click('.nv-cmp-row[data-id="fixed"]');
  assert.equal(await page.$$eval('.nv-cmp-right input, .nv-cmp-right select, .nv-cmp-right button', controls => controls.length > 0 && controls.every(el => el.disabled)), true);
  assert.equal(await page.$eval('.nv-cmp-row[data-id="fixed"]', el => el.draggable), false);
  assert.equal(await page.$eval('.nv-cmp-row[data-id="fixed"] button:last-child', el => el.disabled), true);
  await page.keyboard.press('Delete');
  assert.equal(await page.evaluate(() => window.OCDNodes.composer.current().layers.length), 2);
  await page.evaluate(() => {
    window.lockComposerFixture.node.locked = true;
    window.OCDNodes.composer.current().refreshSources();
  });
  await page.click('.nv-cmp-row[data-id="free"]');
  assert.equal(await page.$$eval('.nv-cmp-right input, .nv-cmp-right select, .nv-cmp-right button', controls => controls.every(el => el.disabled)), true);
  assert.equal(await page.evaluate(() => window.lockComposerFixture.commits), 0);
  await page.click('.nv-cmp-done');
  // NODE_LOCKED from a stale tab must reload, discard local edits and stop retrying.
  const recovered = await page.evaluate(async () => {
    const { main, api, editor } = window.OCDNodes;
    const save = api.saveWorkflow;
    let calls = 0;
    api.saveWorkflow = async () => { calls++; throw Object.assign(new Error('locked'), { status: 403, code: 'NODE_LOCKED' }); };
    main.applyParams('gate', { key: 'local edit' });
    await editor.flushSave().catch(() => {});
    api.saveWorkflow = save;
    return { calls, key: editor.getGraph().nodes.find(n => n.id === 'gate').params.key, dirty: editor.getState().dirtyContent, status: editor.getState().saveState };
  });
  assert.deepEqual(recovered, { calls: 1, key: 'gate', dirty: false, status: 'saved' });
}).catch(error => { console.error(error); process.exitCode = 1; });
