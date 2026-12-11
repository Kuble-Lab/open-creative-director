'use strict';

const assert = require('node:assert/strict');
const { createRegistry } = require('../lib/nodes/registry');
const { registerAll } = require('../lib/nodes/nodes-video-review');
const { computeCacheKey, effectiveParams } = require('../lib/nodes/engine');
const { createTimelineService } = require('../lib/timeline/service');
const { createTimelineTools } = require('../lib/mcp/timeline-tools');
const { listValue, textValue } = require('../lib/nodes/types');

async function main() {
  const registry = createRegistry();
  registerAll(registry);
  registry.register({ type: 'test.cut', category: 'video', inputs: [{ id: 'clips', type: 'video', multiple: true }],
    outputs: [{ id: 'video', type: 'video' }], execute: async () => {},
    timeline: () => ({ duration: 4, clips: [0, 1].map(item => ({ key: 'clip:' + item, start: item * 2, duration: 2, item, port: 'clips' })) }) });
  registry.register({ type: 'test.list', category: 'input', outputs: [{ id: 'video', type: 'video[]' }], execute: async () => {} });
  const review = { id: 'check', type: 'video.review', params: { mode: 'film' } };
  const edge = (node, to, port) => ({ from: { node, port: 'video' }, to: { node: to, port } });
  const workflow = { id: 'w', rev: 1, graph: {
    nodes: [{ id: 'list', type: 'test.list' }, { id: 'cut', type: 'test.cut', params: { review: 'required' } }, review],
    edges: [edge('list', 'cut', 'clips'), edge('cut', 'check', 'video')]
  } };
  const asset = assetId => ({ type: 'video', sessionId: 's', assetId });
  const stored = (variant, cacheKey) => ({ selected: { entry: 'e', variant: 0 }, history: [{ id: 'e', cacheKey, variants: [variant] }] });
  const videos = listValue('video', [asset('a'), asset('b')]);
  const film = asset('film');
  const results = { nodes: { list: stored({ video: videos }), cut: stored({ video: film }) } };
  const def = registry.get(review.type);
  function setReport(video, findings) {
    const report = { mode: review.params.mode, duration: 4, passed: false, usd: 0.5, findings };
    results.nodes.check = stored({ report: textValue(JSON.stringify(report)) },
      computeCacheKey(def, effectiveParams(registry, def, review), { video }));
  }
  const service = createTimelineService({ registry, store: { getWorkflow: async () => ({ workflow, results }) }, resolveAsset: async v => v });
  const timeline = () => service.getTimeline('w', 'cut');
  const overlap = { start: 1, end: 3 }, boundary = { start: 2, end: 3 }, global = { start: 0, end: 4 };
  setReport(listValue('video', [film]), [overlap, boundary, global]);
  const view = await timeline();
  for (const [i, f] of [overlap, boundary, global].entries()) {
    Object.assign(f, { id: 'legacy-' + (i + 1), severity: null, category: null, message: null, suggested_feedback: null });
  }
  assert.deepEqual((await timeline()).clips, view.clips);
  assert.deepEqual(view.clips.map(c => c.findings), [[overlap], [overlap, boundary]]);
  assert.deepEqual(view.review, { nodeId: 'check', passed: false, usd: 0.5, unassigned: [global] });
  const tool = createTimelineTools({ service: { timelineView: async () => ({ workflowId: 'w', timeline: view }) } }).find(t => t.name === 'get_timeline');
  const answer = await tool.handler({ workflow_id: 'w', node_id: 'cut' }, { viewer: {} });
  assert.deepEqual(answer.review, view.review);
  assert.equal(answer.review_required, true);
  assert.deepEqual(answer.clips[1].findings, [overlap, boundary]);
  const missing = createTimelineService({ registry, store: { getWorkflow: async () => ({ workflow, results }) },
    resolveAsset: async v => v.assetId === 'a' ? null : v });
  const skipped = await missing.applyVideoReviewFeedback({ active: false }, 'w', 'cut', { rev: 1, finding_ids: ['legacy-1'] });
  assert.deepEqual(skipped.skipped, [
    { finding_id: 'legacy-1', clip_key: 'clip:0', reason: 'clip_missing' },
    { finding_id: 'legacy-1', clip_key: 'clip:1', reason: 'feedback_unavailable' }
  ]);
  results.nodes.cut = stored({ video: asset('new') });
  assert.equal((await timeline()).review, undefined);
  review.params.mode = 'clips';
  workflow.graph.edges[1] = edge('list', 'check', 'video');
  setReport(videos, [{ clip: 1, start: 0, end: 1 }]);
  assert.deepEqual((await timeline()).clips.map(c => c.findings.length), [0, 1]);
  console.log('test-video-review-timeline.js: ok');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
