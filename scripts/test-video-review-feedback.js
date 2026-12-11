'use strict';

const assert = require('node:assert/strict');
const { fixture } = require('./support/timeline');
const { createRunService } = require('../lib/nodes/run-service');
const { createTimelineTools } = require('../lib/mcp/timeline-tools');
const { createWorkflowTools } = require('../lib/mcp/workflow-tools');
const { textValue } = require('../lib/nodes/types');

async function main() {
  const texts = [];
  const f = await fixture({ notes: true, complete: async ({ prompt }) => {
    texts.push(JSON.parse(prompt).feedback);
    return { text: 'New prompt ' + texts.length };
  } });
  try {
    const finding = (id, start, end, severity = 'error') => ({ id, start, end, severity, category: 'audio',
      who: 'speaker', message: 'Issue ' + id, suggested_feedback: 'Fix ' + id });
    const findings = [finding('a', 0, 1), finding('b', 1, 3, 'warning'), finding('c', 6, 7),
      finding('film', 0, 8), finding('quiet', 4, 5, 'info')];
    f.registry.register({ type: 'video.review', category: 'video', inputs: [{ id: 'video', type: 'video', multiple: true }],
      outputs: [{ id: 'report', type: 'text' }], execute: async () => ({ variants: [{
        report: textValue(JSON.stringify({ mode: 'film', duration: 8, passed: false, usd: 0.2, findings }))
      }] }) });
    await f.edit(graph => {
      graph.nodes.push({ id: 'check', type: 'video.review', params: {}, x: 0, y: 0 });
      graph.edges.push({ id: 'review', from: { node: 'cut', port: 'video' }, to: { node: 'check', port: 'video' } });
    });
    assert.equal((await f.run()).status, 'completed');
    const service = createRunService({ ...f, timeline: f.service, sessions: { isValidId: () => true } });
    const tools = Object.fromEntries(createTimelineTools({ service }).map(t => [t.name, t]));
    const ctx = { viewer: { active: false }, app: true };
    const args = { workflow_id: f.id, node_id: 'cut' };
    const apply = selection => tools.apply_video_review_feedback.handler({ ...args, ...selection }, ctx);
    assert.equal(tools.apply_video_review_feedback.right, 'start');
    const protocol = require('../lib/mcp/protocol').createProtocol({ tools: Object.values(tools) });
    const denied = await protocol.handle({ context: { ...ctx, key: { right: 'read' } },
      message: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'apply_video_review_feedback', arguments: args } } });
    assert.match(denied.json.result.content[0].text, /may only read/);
    const view = await tools.get_timeline.handler(args, ctx);
    assert.deepEqual(view.clips[0].findings, findings.slice(0, 2));
    assert.deepEqual(view.review, { nodeId: 'check', passed: false, usd: 0.2, unassigned: [findings[3]] });
    const busy = f.engine.isBusy;
    f.engine.isBusy = () => true;
    await assert.rejects(apply({}), /RUN_ACTIVE/);
    f.engine.isBusy = busy;
    for (const bad of [{ finding_ids: [] }, { severity: 'info' }, { severity: 'error', finding_ids: ['a'] }, { text_override: { a: 1 } }]) {
      await assert.rejects(apply(bad), /INVALID_REQUEST/);
    }
    assert.equal(texts.length, 0);
    const single = await apply({ finding_ids: ['b', 'a', 'b', 'unknown', 'film'], text_override: { a: 'Custom' } });
    assert.deepEqual(texts, ['Custom\nFix b', 'Fix b']);
    assert.deepEqual(single.applied, [{ clip_key: 'clip:0', finding_ids: ['a', 'b'] }, { clip_key: 'clip:1', finding_ids: ['b'] }]);
    assert.deepEqual(single.skipped, [{ finding_id: 'film', reason: 'unassigned' }, { finding_id: 'unknown', reason: 'unknown_id' }]);
    assert.deepEqual(single.run_request, { mode: 'items', strict_items: true, node_id: 'make', items: [0, 1] });
    assert.equal((await apply({ finding_ids: ['unknown'] })).run_request, null);
    const warnings = await apply({ severity: 'warning' });
    assert.deepEqual(warnings.applied.map(a => a.finding_ids), [['a', 'b'], ['b'], ['c']]);
    const errors = await apply({});
    assert.deepEqual(errors.applied.map(a => a.finding_ids), [['a'], ['c']]);
    assert.deepEqual(errors.run_request, { mode: 'items', strict_items: true, item_groups: [{ node_id: 'make', items: [0] }, { node_id: 'notes', items: [1] }] });
    assert.match(errors.next, /estimate_run/);
    assert.equal(f.calls.make, 4);
    const estimate = createWorkflowTools({ service }).find(t => t.name === 'estimate_run');
    const plan = await estimate.handler({ workflow_id: f.id, ...errors.run_request }, ctx);
    assert.equal(plan.can_start, false, JSON.stringify(plan));
    const itemGroups = errors.run_request.item_groups.map(g => ({ nodeId: g.node_id, items: g.items }));
    await assert.rejects(f.engine.plan(f.id, { mode: 'items', itemGroups: [...itemGroups, itemGroups[0]] }), /Duplicate/);
    await assert.rejects(f.engine.start(f.id, { mode: 'items', itemGroups, strictItems: true }), /Item 2 of node make/);
    assert.equal(f.calls.make, 4);
    // Remove the separate, still unrendered warning edit before estimating this error-only batch.
    await f.edit(graph => { delete graph.nodes.find(n => n.id === 'make').itemEdits.prompt[1]; });
    const clean = await estimate.handler({ workflow_id: f.id, ...errors.run_request }, ctx);
    assert.equal(clean.can_start, true, JSON.stringify(clean));
    const started = await service.start(ctx.viewer, f.id, { mode: 'items', itemGroups, strictItems: true, maxUsd: 0 });
    const run = await f.engine.whenFinished(f.id, started.runId);
    assert.equal(run.status, 'completed', JSON.stringify(run.errors));
    assert.deepEqual(run.itemGroups, itemGroups);
    assert.equal(f.calls.make, 6);
  } finally { await f.cleanup(); }
}
main().then(() => console.log('test-video-review-feedback.js: ok')).catch(err => { console.error(err); process.exitCode = 1; });
