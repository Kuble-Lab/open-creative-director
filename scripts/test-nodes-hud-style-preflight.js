'use strict';
const assert = require('assert/strict');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const { createRegistry } = require('../lib/nodes/registry');
const { createWorkflowsStore } = require('../lib/nodes/workflows-store');
const { createEngine } = require('../lib/nodes/engine');
const { createEventBus } = require('../lib/nodes/events');
const sessions = require('../lib/store');
const { hudStylePreflight, definitions } = require('../lib/nodes/nodes-music-video-hud');
const styles = require('../lib/hud-styles');
const { textValue } = require('../lib/nodes/types');
const node = (id, type, params = {}) => ({ id, type, typeVersion: 1, x: 0, y: 0, params });
async function main() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'hud-preflight-'));
  const bus = createEventBus(), registry = createRegistry(), created = [];
  let paid = 0, executed = 0, preflight = 0;
  registry.register({ type: 't.paid', category: 'text', paid: true, cost: { unit: 'usd', estimate: () => ({ usd: 1 }) }, outputs: [{ id: 'out', type: 'text' }], execute: async () => { paid++; return { variants: [{ out: textValue('paid') }] }; } });
  registry.register({ type: 't.hud', category: 'text', params: [{ id: 'theme', kind: 'select', optionsSource: 'hud-styles', default: 'hud' }], inputs: [{ id: 'in', type: 'text' }], outputs: [{ id: 'out', type: 'text' }], preflight: async (params, ctx) => { preflight++; await hudStylePreflight(params, ctx); }, execute: async () => { executed++; return { variants: [{ out: textValue('rendered') }] }; } });
  const store = createWorkflowsStore({ dir, registry, events: bus });
  const engine = createEngine({ store, registry, events: bus, getConfig: () => ({}) });
  try {
    const make = async (graph) => { const { workflow } = await store.createWorkflow({ name: 'Preflight', graph }); created.push(workflow); return workflow; };
    const workflow = await make({ nodes: [node('n1', 't.paid'), node('n2', 't.hud', { theme: 'u-missing-1234' })], edges: [{ id: 'e1', from: { node: 'n1', port: 'out' }, to: { node: 'n2', port: 'in' } }] });
    const plan = await engine.plan(workflow.id);
    assert.ok(plan.issues.some((i) => i.code === 'HUD_STYLE_NOT_FOUND' && i.nodeId === 'n2'));
    await assert.rejects(() => engine.start(workflow.id, { maxUsd: 2 }), (err) => err.code === 'HUD_STYLE_NOT_FOUND' && err.nodeId === 'n2');
    assert.equal(paid, 0); assert.equal(executed, 0); assert.equal(engine.activeRun(workflow.id), null);
    const cachedWorkflow = await make({ nodes: [node('n1', 't.hud')], edges: [] });
    const id = await engine.start(cachedWorkflow.id); await engine.whenFinished(cachedWorkflow.id, id);
    assert.equal(executed, 1);
    const count = preflight;
    const cachedPlan = await engine.plan(cachedWorkflow.id);
    assert.equal(cachedPlan.nodes.n1.status, 'cached'); assert.equal(preflight, count, 'cached nodes do not run preflight');
    const render = definitions.find((d) => d.type === 'music_video.hud_render');
    const planner = definitions.find((d) => d.type === 'music_video.hud_plan');
    assert.deepEqual(await render.cacheStamp({ theme: 'auto', effects: 'off' }, { inputs: {} }), { faces: 'cuts' });
    assert.deepEqual(await render.cacheStamp({ theme: 'kuble', effects: 'strong' }, { inputs: {} }), { effects: 'character', faces: 'cuts' });
    const saved = await styles.createStyle({ label: 'Cache style', base: 'news' });
    try {
      const before = await planner.cacheStamp({ theme: saved.id, model: 'explicit' }, {});
      await styles.updateStyle(saved.id, { accent: '#112233' });
      assert.notEqual(before.style, (await planner.cacheStamp({ theme: saved.id, model: 'explicit' }, {})).style);
      const snapshot = await styles.resolveStyle(saved.id);
      const auto = await render.cacheStamp({ theme: 'auto', effects: 'off' }, { inputs: { graphics: textValue(JSON.stringify({ style: snapshot })) } });
      assert.ok(auto.style);
      const unstyled = await planner.cacheStamp({ theme: 'hud', model: 'explicit' }, {});
      assert.equal(unstyled, undefined);
      await assert.rejects(() => render.preflight({ theme: 'auto' }, { inputs: { graphics: textValue(JSON.stringify({ cuts: [{}], style: { ...snapshot, frameHtml: '<script>bad()</script>' } })) } }), (err) => err.code === 'HUD_STYLE_INVALID');
    } finally { await styles.deleteStyle(saved.id); }
    // A style can disappear while a run waits for cost approval; resume checks again before paying.
    const waitingStyle = await styles.createStyle({ label: 'Waiting style', base: 'news' });
    const waiting = await make({ nodes: [node('n1', 't.paid'), node('n2', 't.hud', { theme: waitingStyle.id })], edges: [{ id: 'e1', from: { node: 'n1', port: 'out' }, to: { node: 'n2', port: 'in' } }] });
    let unsubscribe;
    const approval = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Approval did not appear')), 3000);
      unsubscribe = bus.subscribe(waiting.id, (event) => {
        if (event.type === 'run_approval' && event.approval) { clearTimeout(timer); resolve(); }
      });
    });
    let waitingRun;
    try {
      waitingRun = await engine.start(waiting.id, { maxUsd: 0 });
      await approval;
      await styles.deleteStyle(waitingStyle.id);
      await assert.rejects(() => engine.resume(waiting.id, waitingRun, { maxUsd: 2 }), (err) => err.code === 'HUD_STYLE_NOT_FOUND');
      assert.equal(paid, 0, 'resume cannot pay after a resource was deleted');
    } finally {
      unsubscribe?.();
      if (waitingRun) { engine.cancel(waiting.id, waitingRun); await engine.whenFinished(waiting.id, waitingRun); }
      await styles.deleteStyle(waitingStyle.id).catch(() => {});
    }
  } finally {
    for (const w of created) { await store.deleteWorkflow(w.id).catch(() => {}); await sessions.deleteSession(w.sessionId).catch(() => {}); }
    await fs.rm(dir, { recursive: true, force: true });
  }
  console.log('test-nodes-hud-style-preflight.js: ok');
}
main().catch((err) => { console.error(err); process.exitCode = 1; });
