'use strict';

// Timeline review through agent access (MCP) and the node assistant: the same service as the timeline view of the app
// (lib/timeline/service.js through the run service). Read the clips of a cutting node, approve or reopen them, send
// feedback on one clip (the language model rewrites its prompt and, for clips animated from a generated still, the prompt
// of that still), and apply feedback again that a new plan made stale. Nothing here starts a run: the answers carry the
// run request for estimate_run and run_workflow, so the normal cost path (max_usd, account budget) applies.
//
//   read   get_timeline
//   start  review_timeline_clips  timeline_clip_feedback  apply_video_review_feedback  reapply_timeline_feedback

const { ToolError, defineTool } = require('./tools');
const { linkUrl } = require('./links');
const nodeLocks = require('../nodes/node-locks');

const schemaId = { type: 'string', minLength: 1, maxLength: 64, pattern: '^[A-Za-z0-9_-]+$' };
const schemaKey = { type: 'string', minLength: 1, maxLength: 160, pattern: '^[A-Za-z0-9_][A-Za-z0-9_.:-]*$' };
const workflowUrl = (context, id) => linkUrl(context.publicBase, `/#w=${encodeURIComponent(id)}`);
const runArgs = (request) => request && (request.mode === 'items'
  ? request.itemGroups
    ? { mode: 'items', item_groups: request.itemGroups.map(group => ({ node_id: group.nodeId, items: group.items })) }
    : { mode: 'items', node_id: request.nodeId, items: request.items }
  : { mode: request.mode, node_ids: request.nodeIds });
const RUN_NEXT = 'Nothing has run yet. Call estimate_run with run_request, ask the person before paid work, then run_workflow with the same arguments and max_usd.';

const ERRORS = {
  TIMELINE_UNAVAILABLE: 'This node has no timeline yet (or none at all). Call get_timeline without node_id for the cutting nodes, and run the nodes before it first.',
  TIMELINE_CLIP_NOT_FOUND: 'There is no clip with this key. Use a key from get_timeline.',
  TIMELINE_REROLL_UNAVAILABLE: 'This clip does not come from a node that can make single clips again.',
  TIMELINE_FEEDBACK_UNAVAILABLE: 'This clip takes no feedback (no prompt or still prompt can be traced). It can only be approved or made again.',
  TIMELINE_BAD_ANSWER: 'The language model did not return usable prompts. Nothing was changed; try again with clearer feedback.',
  TIMELINE_ASSET_MISSING: 'A clip that is still missing cannot be approved.',
  RUN_ACTIVE: 'A run is active for this workflow. Wait until it has finished (get_run), then try again.',
  REV_CONFLICT: 'The workflow was changed at the same time. Read get_timeline again and repeat the call.',
  LOGIN_UNCONFIRMED: 'The login of this person is not confirmed; the workflow cannot be changed.'
};

function timelineError(err) {
  if (err instanceof ToolError) return err;
  if (err && err.code === 'NODE_LOCKED') return new ToolError(`NODE_LOCKED: ${err.message} ${nodeLocks.AGENT_HINT}`);
  const text = err && ERRORS[err.code];
  if (text) return new ToolError(`${err.code}: ${text}`);
  if (err && err.code === 'INVALID_REQUEST') return new ToolError(`INVALID_REQUEST: ${err.message}`);
  return err;
}

function createTimelineTools({ service, fileLinks = null } = {}) {
  const svc = typeof service === 'function' ? service : () => service;
  const guarded = (handler) => async (args, context) => {
    try {
      return await handler(args, context);
    } catch (err) {
      throw timelineError(err);
    }
  };

  // A signed download link for a clip file (24 h), like the result links of get_workflow_results.
  function clipLink(asset, context) {
    if (!asset || !fileLinks || context.app === true) return {};
    const match = /^\/assets\/([^/]+)\/([^/?#]+)$/.exec(String(asset.url || ''));
    if (!match) return {};
    try {
      const signed = fileLinks.sign({ sessionId: decodeURIComponent(match[1]), file: decodeURIComponent(match[2]) });
      return { url: linkUrl(context.publicBase, `/mcp/files/${signed.token}`), expires_at: signed.expiresAt };
    } catch (_) {
      return {};
    }
  }

  function clipView(clip, { prompts, links, context }) {
    const feedback = clip.review?.feedback || [];
    const last = feedback[feedback.length - 1];
    return {
      findings: clip.findings || [],
      key: clip.key,
      kind: clip.kind,
      ...(clip.label ? { label: clip.label } : {}),
      start: clip.start,
      duration: clip.duration,
      ...(clip.text ? { line: clip.text } : {}),
      status: clip.missing ? 'missing' : clip.review?.status === 'approved' ? 'approved' : 'open',
      asset: clip.asset ? { asset_id: clip.asset.id, ...(Number.isFinite(clip.asset.duration) ? { duration_seconds: clip.asset.duration } : {}), ...(links ? clipLink(clip.asset, context) : {}) } : null,
      ...(clip.over > 0 ? { longer_than_place_seconds: Math.round(clip.over * 10) / 10 } : {}),
      producer: clip.producer ? { node_id: clip.producer.nodeId, item: clip.producer.item } : null,
      still: clip.imageSource ? { node_id: clip.imageSource.nodeId, item: clip.imageSource.item } : null,
      feedback_capability: clip.feedbackCapability || null,
      feedback_stale: Boolean(clip.feedbackStale),
      ...(last ? { last_feedback: { text: last.text, at: last.at } } : {}),
      ...(prompts ? { prompt: clip.prompt ?? null, still_prompt: clip.imagePrompt ?? null } : {})
    };
  }

  const getTimeline = defineTool({
    name: 'get_timeline',
    title: 'Read the timeline review of a cut',
    description:
      'Shows the clips a cutting node (music video edit, explainer edit, concat) puts into the film: where and how long each clip sits, its sung or spoken line, ' +
      'whether it is approved, where it was made (producer node and list item, and the still it is animated from), what feedback it takes and whether earlier feedback went stale after a new plan. ' +
      'For a matching video review, clips include findings with IDs for apply_video_review_feedback. The review field includes unassigned findings. ' +
      'Without node_id it lists the cutting nodes of the workflow that have a timeline. clip_key narrows the answer to one clip; include_prompts adds the current prompts; include_links adds 24-hour download links of the clip files.',
    inputSchema: {
      type: 'object',
      properties: {
        workflow_id: schemaId,
        node_id: { ...schemaId, description: 'The cutting node; omit to list them.' },
        clip_key: schemaKey,
        include_prompts: { type: 'boolean' },
        include_links: { type: 'boolean' }
      },
      required: ['workflow_id'],
      additionalProperties: false
    },
    right: 'read',
    annotations: { readOnlyHint: true },
    handler: guarded(async (args, context) => {
      if (args.node_id === undefined) {
        const found = await svc().timelineNodes(context.viewer, args.workflow_id);
        return { workflow_id: found.workflowId, url: workflowUrl(context, found.workflowId),
          nodes: found.nodes.map((entry) => ({ node_id: entry.nodeId, type: entry.type, label: entry.label, duration: entry.duration, clips: entry.clips })),
          next: found.nodes.length ? 'Call get_timeline with node_id to see its clips.' : 'No cutting node has clips yet: run the workflow (or the nodes before the cut) first.' };
      }
      const found = await svc().timelineView(context.viewer, args.workflow_id, args.node_id);
      const view = found.timeline;
      let clips = view.clips;
      if (args.clip_key !== undefined) {
        clips = clips.filter((clip) => clip.key === args.clip_key);
        if (!clips.length) throw new ToolError(`TIMELINE_CLIP_NOT_FOUND: ${ERRORS.TIMELINE_CLIP_NOT_FOUND}`);
      }
      const options = { prompts: args.include_prompts === true || args.clip_key !== undefined, links: args.include_links === true, context };
      const all = view.clips;
      return {
        workflow_id: found.workflowId,
        url: workflowUrl(context, found.workflowId),
        node_id: view.nodeId,
        label: view.label,
        duration: view.duration,
        review_required: view.reviewRequired || view.review === 'required' || undefined,
        ...(view.review && typeof view.review === 'object' ? { review: view.review } : {}),
        counts: {
          total: all.length,
          approved: all.filter((clip) => !clip.missing && clip.review?.status === 'approved').length,
          missing: all.filter((clip) => clip.missing).length,
          stale_feedback: all.filter((clip) => clip.feedbackStale).length
        },
        clips: clips.map((clip) => clipView(clip, options)),
        ...(all.some((clip) => clip.feedbackStale) ? { note: 'Some feedback no longer applies because the text before it was made again (for example the plan). reapply_timeline_feedback rewrites the new prompts with the last feedback.' } : {})
      };
    })
  });

  const reviewClips = defineTool({
    name: 'review_timeline_clips',
    title: 'Approve or reopen timeline clips',
    description:
      'Approves clips of a timeline (status approved) or takes an approval back (status open), as the person does in the timeline view. Give clip_keys or one kind (for example story or performance). ' +
      'An approval belongs to the current clip file; a clip made again is open again. Missing clips cannot be approved. Nothing runs and nothing is charged. Ask the person before approving on their behalf.',
    inputSchema: {
      type: 'object',
      properties: {
        workflow_id: schemaId,
        node_id: schemaId,
        status: { type: 'string', enum: ['approved', 'open'] },
        clip_keys: { type: 'array', items: schemaKey, minItems: 1, maxItems: 500 },
        kind: { type: 'string', pattern: '^[a-z_]{1,32}$' }
      },
      required: ['workflow_id', 'node_id', 'status'],
      additionalProperties: false
    },
    right: 'start',
    annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false },
    handler: guarded(async (args, context) => {
      if ((args.clip_keys === undefined) === (args.kind === undefined)) throw new ToolError('Give either clip_keys or kind.');
      const found = await svc().timelineReview(context.viewer, args.workflow_id, args.node_id,
        { status: args.status, ...(args.clip_keys ? { keys: args.clip_keys } : { kind: args.kind }) });
      const all = found.timeline.clips;
      return { workflow_id: found.workflowId, url: workflowUrl(context, found.workflowId), node_id: args.node_id, status: args.status,
        counts: { total: all.length, approved: all.filter((clip) => !clip.missing && clip.review?.status === 'approved').length } };
    })
  });

  const clipFeedback = defineTool({
    name: 'timeline_clip_feedback',
    title: 'Send feedback on one timeline clip',
    description:
      'Feedback in words on one clip, as in the timeline view. The language model rewrites the prompt of this clip only; for a clip animated from a generated still (image to video, lip sync) it also rewrites the prompt of that still ' +
      'when the feedback is about who or what is visible (remove a person, face, clothing, place). The rewrite is a small paid language model call within the account budget; it saves the workflow but makes no clip. ' +
      'Empty text changes nothing and only returns the run request to make the clip again. The answer has run_request: give it to estimate_run and, after the person agrees, to run_workflow with max_usd. Refused while a run is active.',
    inputSchema: {
      type: 'object',
      properties: {
        workflow_id: schemaId,
        node_id: schemaId,
        clip_key: schemaKey,
        text: { type: 'string', maxLength: 8000, description: 'What should be different about the clip; empty only to make it again unchanged.' }
      },
      required: ['workflow_id', 'node_id', 'clip_key', 'text'],
      additionalProperties: false
    },
    right: 'start',
    annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: true },
    handler: guarded(async (args, context) => {
      const answer = await svc().timelineFeedback(context.viewer, args.workflow_id, args.node_id, args.clip_key, args.text);
      return { workflow_id: answer.workflowId, url: workflowUrl(context, answer.workflowId), clip_key: args.clip_key,
        ...(Number.isSafeInteger(answer.rev) ? { rev: answer.rev } : {}),
        prompt: answer.prompt ?? null, ...(answer.imagePrompt ? { still_prompt: answer.imagePrompt } : {}),
        run_request: runArgs(answer.runRequest), next: RUN_NEXT };
    })
  });

  const applyVideoReview = defineTool({
    name: 'apply_video_review_feedback',
    title: 'Apply video review findings to timeline clips',
    description: 'Use the cutting node and finding_ids from get_timeline or severity (default error, warning includes errors). ' +
      'text_override maps finding IDs to replacement feedback. Saves one combined feedback per clip. Prompt rewrites may incur small model charges within the account budget. ' +
      'No clip runs. Estimate the returned run_request before starting. Refused during an active run.',
    inputSchema: {
      type: 'object',
      properties: {
        workflow_id: schemaId, node_id: schemaId,
        finding_ids: { type: 'array', items: { type: 'string', minLength: 1, maxLength: 160 }, minItems: 1, maxItems: 500 },
        severity: { type: 'string', enum: ['error', 'warning'] },
        text_override: { type: 'object', additionalProperties: { type: 'string', maxLength: 8000 } }
      },
      required: ['workflow_id', 'node_id'], additionalProperties: false
    },
    right: 'start',
    annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: true },
    handler: guarded(async ({ workflow_id, node_id, ...selection }, context) => {
      const answer = await svc().timelineVideoReviewFeedback(context.viewer, workflow_id, node_id, selection);
      return { workflow_id: answer.workflowId, url: workflowUrl(context, answer.workflowId), node_id, rev: answer.rev,
        applied: answer.applied, skipped: answer.skipped, run_request: answer.runRequest && { ...runArgs(answer.runRequest), strict_items: true },
        next: answer.runRequest ? RUN_NEXT : 'No feedback applied. Check skipped and get_timeline.' };
    })
  });

  const reapply = defineTool({
    name: 'reapply_timeline_feedback',
    title: 'Apply stale timeline feedback again',
    description:
      'Feedback stops applying when the text before it is made again (for example the planner ran again); get_timeline marks such clips with feedback_stale. ' +
      'This rewrites the new prompts of those clips (or only of clip_keys) with their last feedback, one small paid language model call per clip within the account budget, and saves the workflow. ' +
      'No clip is made: run_request names the producing nodes for one run in which only the changed items are made again (estimate_run first, then run_workflow with max_usd).',
    inputSchema: {
      type: 'object',
      properties: { workflow_id: schemaId, node_id: schemaId, clip_keys: { type: 'array', items: schemaKey, minItems: 1, maxItems: 500 } },
      required: ['workflow_id', 'node_id'],
      additionalProperties: false
    },
    right: 'start',
    annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: true },
    handler: guarded(async (args, context) => {
      const answer = await svc().timelineReapply(context.viewer, args.workflow_id, args.node_id, { keys: args.clip_keys });
      return { workflow_id: answer.workflowId, url: workflowUrl(context, answer.workflowId),
        rewritten: answer.rewritten.map((entry) => ({ clip_key: entry.key, feedback: entry.text, prompt: entry.prompt, ...(entry.imagePrompt ? { still_prompt: entry.imagePrompt } : {}) })),
        ...(answer.failed ? { failed: { clip_key: answer.failed.key, reason: timelineError(answer.failed).message || answer.failed.message } } : {}),
        run_request: runArgs(answer.runRequest),
        next: answer.runRequest ? RUN_NEXT : 'No clip had stale feedback; nothing changed.' };
    })
  });

  return [getTimeline, reviewClips, clipFeedback, applyVideoReview, reapply];
}

module.exports = { createTimelineTools, timelineError };
