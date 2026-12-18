'use strict';

// Run UX of the node view (SPEC §9.4, §11.4, §13).
// Part 1 is pure and UMD (module.exports in Node tests, window.OCDNodes.run in the browser): the SSE event
// reducer that turns server events into per-node run status, result helpers (selected variant, history,
// costs), plan descriptions for the confirmation dialog and the status a card should display.
// Part 2 (createController) is the browser glue: topbar run controls, plan / confirm / cancel flows,
// live painting of cards through canvas.setSlot, variant selection, inspector data and downloads.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else {
    root.OCDNodes = root.OCDNodes || {};
    root.OCDNodes.run = factory();
  }
})(typeof self !== 'undefined' ? self : this, function () {
  const ACTIVE_STATUSES = Object.freeze(['queued', 'running', 'waiting_job', 'awaiting_approval']);
  const FINAL_STATUSES = Object.freeze(['cached', 'done', 'error', 'skipped', 'cancelled']);
  const MAX_HISTORY = 30;

  const isActive = (status) => ACTIVE_STATUSES.includes(status);
  const isFinal = (status) => FINAL_STATUSES.includes(status);
  const isNumber = (value) => typeof value === 'number' && Number.isFinite(value);

  /* ---------- run state reducer ---------- */

  function createRunState() {
    return {
      runId: null,
      mode: null,
      targets: [],
      active: false,
      status: 'idle', // idle | running | completed | failed | cancelled | interrupted | finished
      nodes: {}, // nodeId -> { status, message?, code?, data?, progress?, queue?, startedAt?, endedAt?, entryId? }
      logs: {}, // nodeId -> [label]
      cost: { usd: 0, credits: 0 },
      error: null,
      startedAt: null,
      finishedAt: null,
      resync: false // set when the client learned that a run ended without seeing run_finished
    };
  }

  function freshRun(runId, event, now) {
    return {
      ...createRunState(),
      runId: runId || null,
      mode: (event && event.mode) || null,
      targets: (event && Array.isArray(event.targets) && event.targets) || [],
      active: true,
      status: 'running',
      startedAt: now
    };
  }

  // A different run id than the tracked one means a new run started (this tab may have missed run_started).
  function runFor(state, runId, now) {
    if (!runId) return state.runId ? state : freshRun(null, null, now);
    if (state.runId === runId) return state;
    if (!state.runId && !state.active) return { ...freshRun(runId, null, now) };
    return freshRun(runId, null, now);
  }

  function reduceSnapshot(state, active, now) {
    if (!active) {
      if (!state.active) return state;
      return { ...state, active: false, status: state.status, resync: true };
    }
    const base = state.runId === active.runId ? state : freshRun(active.runId, active, now);
    const nodes = { ...base.nodes };
    for (const [nodeId, status] of Object.entries(active.nodes || {})) {
      const previous = nodes[nodeId] || {};
      const startedAt = previous.startedAt || (status === 'running' || status === 'waiting_job' ? now : undefined);
      nodes[nodeId] = { ...previous, ...(active.nodeRenders ? { render: active.nodeRenders[nodeId] || null } : {}), status, ...(startedAt ? { startedAt } : {}), ...(isFinal(status) && !previous.endedAt ? { endedAt: now } : {}) };
    }
    return { ...base, active: true, status: active.status || 'running', approval: active.approval || null, accounting: active.accounting || base.accounting, mode: active.mode || base.mode, nodes, resync: false };
  }

  function reduceNodeStatus(state, event, now) {
    if (!event.nodeId) return state;
    const base = runFor(state, event.runId, now);
    const previous = base.nodes[event.nodeId] || {};
    const status = event.status;
    const next = { ...previous, status };
    if ('render' in event) next.render = event.render;
    if (['error', 'cancelled', 'skipped', 'cached'].includes(status)) delete next.render;
    if ((status === 'running' || status === 'waiting_job') && !previous.startedAt) next.startedAt = now;
    if (isFinal(status)) next.endedAt = now;
    else delete next.endedAt;
    if (typeof event.message === 'string' && event.message) next.message = event.message;
    else if (status !== 'error' && status !== 'skipped') delete next.message;
    // The stable error code of a failed node (nodes.issue.<code> shows its cause in the interface language).
    if ((status === 'error' || (status === 'skipped' && event.code === 'TIMELINE_REVIEW_OPEN')) && typeof event.code === 'string' && event.code) next.code = event.code;
    else delete next.code;
    // The values of that cause (the suggestion of a refused music prompt, a line number …) for the translated text.
    if ((status === 'error' || status === 'skipped') && next.code && event.data && typeof event.data === 'object' && !Array.isArray(event.data)) next.data = event.data;
    else delete next.data;
    if (event.progress && isNumber(event.progress.done) && isNumber(event.progress.total)) next.progress = { done: event.progress.done, total: event.progress.total };
    else if (isFinal(status)) delete next.progress;
    // the place of the film in the render queue (WP54): only while the node waits for its render
    const queue = status === 'waiting_job' ? cleanQueue(event.queue) : null;
    if (queue) next.queue = queue;
    else delete next.queue;
    return { ...base, active: base.active || !isFinal(status), status: base.status === 'idle' ? 'running' : base.status, nodes: { ...base.nodes, [event.nodeId]: next } };
  }

  // Pure reducer: (state, sse event, now) -> new state. Unknown events leave the state untouched.
  function reduce(state, event, now = Date.now()) {
    if (!event || typeof event.type !== 'string') return state;
    switch (event.type) {
      case 'run_record':
        return restoreRun(state, event.record);
      case 'snapshot':
        return reduceSnapshot(state, event.activeRun || null, now);
      case 'run_started': {
        const same = state.active && state.runId === event.runId;
        const base = same ? state : freshRun(event.runId, event, now);
        const nodes = { ...base.nodes };
        for (const nodeId of Object.keys(event.plan || {})) if (!nodes[nodeId]) nodes[nodeId] = { status: 'queued' };
        return { ...base, active: true, status: 'running', mode: event.mode || base.mode, targets: Array.isArray(event.targets) ? event.targets : base.targets, nodes, resync: false };
      }
      case 'node_status':
        return reduceNodeStatus(state, event, now);
      case 'node_log': {
        if (!event.nodeId || typeof event.label !== 'string') return state;
        const base = runFor(state, event.runId, now);
        const list = [...(base.logs[event.nodeId] || []), event.label].slice(-30);
        return { ...base, logs: { ...base.logs, [event.nodeId]: list } };
      }
      case 'node_result': {
        if (!event.nodeId || !event.entry) return state;
        const base = runFor(state, event.runId, now);
        return { ...base, nodes: { ...base.nodes, [event.nodeId]: { ...(base.nodes[event.nodeId] || {}), entryId: event.entry.id } } };
      }
      case 'run_accounting':
        return { ...runFor(state, event.runId, now), accounting: event.accounting };
      case 'run_approval':
        return { ...runFor(state, event.runId, now), active: true, status: event.approval ? 'awaiting_approval' : 'running', approval: event.approval };
      case 'run_cost': {
        const base = runFor(state, event.runId, now);
        return { ...base, cost: { usd: isNumber(event.usd) ? event.usd : 0, credits: isNumber(event.credits) ? event.credits : 0 } };
      }
      case 'run_finished': {
        const base = runFor(state, event.runId, now);
        const status = event.status || 'completed';
        const nodes = {};
        for (const [nodeId, node] of Object.entries(base.nodes)) {
          nodes[nodeId] = isActive(node.status) && status !== 'completed' ? { ...node, status: 'cancelled', endedAt: now } : node;
        }
        return { ...base, nodes, active: false, status, accounting: event.accounting || base.accounting, error: event.error || null, finishedAt: now, resync: false };
      }
      default:
        return state;
    }
  }

  function restoreRun(state, record) {
    if (!record || (state.runId && state.runId !== record.id)) return state;
    const nodes = {};
    for (const [id, node] of Object.entries(record.nodes || {})) nodes[id] = { ...node, entryId: node.entry,
      startedAt: node.startedAt ? new Date(node.startedAt).getTime() : undefined,
      endedAt: node.endedAt ? new Date(node.endedAt).getTime() : undefined };
    return { ...createRunState(), logs: state.logs, runId: record.id, mode: record.mode, targets: record.targets || [],
      active: ['running', 'awaiting_approval'].includes(record.status), accounting: record.accounting, approval: record.approval, status: record.status, nodes, cost: record.cost || { usd: 0, credits: 0 },
      error: record.error || null, startedAt: record.startedAt ? new Date(record.startedAt).getTime() : null,
      finishedAt: record.finishedAt ? new Date(record.finishedAt).getTime() : null };
  }

  function renderText(render, T, nodeStatus) {
    if (!render || !['rendering', 'completed'].includes(render.phase)) return '';
    const names = Array.isArray(render.names) ? render.names : Array.from({ length: Math.min(100, render.count || 0) }, (_, i) => T('nodes.render.computer', { n: i + 1 }));
    if (!names.length) return '';
    if (render.phase === 'rendering') {
      const text = T(names.length > 1 ? 'nodes.render.renderingMany' : 'nodes.render.rendering', { count: names.length, name: names.join(', ') });
      return render.total > 1 ? `${text} · ${T('nodes.render.chunks', { done: render.done, total: render.total })}` : text;
    }
    const delivered = names.map((name, i) => Array.isArray(render.names) && Array.isArray(render.counts) && render.total > 1 && typeof render.counts[i] === 'number' ? `${name} (${render.counts[i]})` : name);
    return T(['running', 'waiting_job'].includes(nodeStatus) ? 'nodes.render.finishing' : 'nodes.render.completed', { name: delivered.join(', ') });
  }

  function clearResync(state) {
    return state.resync ? { ...state, resync: false } : state;
  }

  function activeNodeIds(state) {
    return Object.entries(state.nodes)
      .filter(([, node]) => isActive(node.status))
      .map(([nodeId]) => nodeId);
  }

  function progressOf(state) {
    const all = Object.values(state.nodes);
    return { done: all.filter((node) => isFinal(node.status)).length, total: all.length };
  }

  // Provider work that a cancel cannot stop: nodes waiting for a job, and running nodes that are paid.
  function inFlightNodes(state, isPaid) {
    return Object.entries(state.nodes)
      .filter(([nodeId, node]) => node.status === 'waiting_job' || (node.status === 'running' && Boolean(isPaid && isPaid(nodeId))))
      .map(([nodeId]) => nodeId);
  }

  /* ---------- the render queue (WP54) ---------- */

  const QUEUE_PHASES = ['queued', 'starting', 'rendering'];

  function cleanQueue(raw) {
    if (!raw || typeof raw !== 'object' || !QUEUE_PHASES.includes(raw.phase)) return null;
    const out = { phase: raw.phase };
    for (const key of ['position', 'total', 'chunk', 'chunks', 'etaSeconds']) {
      if (isNumber(raw[key]) && raw[key] >= 0) out[key] = Math.round(raw[key]);
    }
    return out;
  }

  // «In der Warteschlange: Platz 2 von 3, etwa 4 min», «Render-Server startet, etwa 1 min», «Wird gerendert: Stück 2 von 3».
  // `tr(key, vars)` is the translation of the page; the minutes are rounded up (at least 1).
  function queueText(queue, tr) {
    const info = cleanQueue(queue);
    if (!info || typeof tr !== 'function') return '';
    const minutes = isNumber(info.etaSeconds) ? Math.max(1, Math.ceil(info.etaSeconds / 60)) : null;
    const eta = minutes === null ? '' : tr('nodes.queue.eta', { minutes });
    if (info.phase === 'rendering') {
      const base = info.chunks > 1 ? tr('nodes.queue.renderingChunk', { chunk: info.chunk, chunks: info.chunks }) : tr('nodes.queue.rendering');
      return eta ? `${base}, ${tr('nodes.queue.remaining', { minutes })}` : base;
    }
    if (info.phase === 'starting') return eta ? `${tr('nodes.queue.starting')}, ${eta}` : tr('nodes.queue.starting');
    const place = tr('nodes.queue.place', { position: info.position || 1, total: Math.max(info.total || 1, info.position || 1) });
    return eta ? `${place}, ${eta}` : place;
  }

  /* ---------- formatting ---------- */

  function formatDuration(ms) {
    const total = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
    const seconds = total % 60;
    const minutes = Math.floor(total / 60) % 60;
    const hours = Math.floor(total / 3600);
    if (hours) return `${hours}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
    if (minutes) return `${minutes}:${String(seconds).padStart(2, '0')}`;
    return `${seconds}s`;
  }

  function formatUsd(value) {
    if (!isNumber(value)) return '';
    // Small amounts (single LLM calls, images) keep four decimals so they do not round to $0.02.
    return `$${value < 0.1 ? value.toFixed(4) : value.toFixed(2)}`;
  }

  function formatCredits(value) {
    if (!isNumber(value)) return '';
    const rounded = Math.round(value * 10) / 10;
    return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
  }

  // { usd, credits } -> { usd: '$0.0188' | null, credits: '12' | null }; zero and missing amounts are null.
  function costParts(cost) {
    const usd = cost && isNumber(cost.usd) && cost.usd > 0 ? formatUsd(cost.usd) : null;
    const credits = cost && isNumber(cost.credits) && cost.credits > 0 ? formatCredits(cost.credits) : null;
    return { usd, credits };
  }

  /* ---------- results helpers ---------- */

  function nodeResults(results, nodeId) {
    return (results && results.nodes && results.nodes[nodeId]) || null;
  }

  function selectedRef(results, nodeId) {
    const node = nodeResults(results, nodeId);
    return node && node.selected && node.selected.entry ? { entry: node.selected.entry, variant: node.selected.variant || 0 } : null;
  }

  function selectedEntry(results, nodeId) {
    const node = nodeResults(results, nodeId);
    const ref = selectedRef(results, nodeId);
    return node && ref ? (node.history || []).find((entry) => entry.id === ref.entry) || null : null;
  }

  function selectedVariant(results, nodeId) {
    const entry = selectedEntry(results, nodeId);
    const ref = selectedRef(results, nodeId);
    if (!entry || !ref || !Array.isArray(entry.variants) || !entry.variants.length) return null;
    return entry.variants[ref.variant] || entry.variants[0] || null;
  }

  // { entry, entryId, entryIndex, entryCount, variantIndex, variantCount } of the selected result, or null.
  function variantInfo(results, nodeId) {
    const node = nodeResults(results, nodeId);
    const entry = selectedEntry(results, nodeId);
    if (!node || !entry) return null;
    const ref = selectedRef(results, nodeId);
    const variantCount = (entry.variants || []).length;
    return {
      entry,
      entryId: entry.id,
      entryIndex: (node.history || []).findIndex((item) => item.id === entry.id),
      entryCount: (node.history || []).length,
      variantIndex: Math.min(ref.variant, Math.max(0, variantCount - 1)),
      variantCount
    };
  }

  // Immutable: adds a history entry (newest first, capped) and selects its first variant.
  function applyNodeResult(results, nodeId, entry, max = MAX_HISTORY) {
    const base = results && results.nodes ? results : { version: 1, nodes: {} };
    const previous = base.nodes[nodeId] || { selected: null, history: [] };
    const history = [entry, ...(previous.history || []).filter((item) => item.id !== entry.id)].slice(0, max);
    return { ...base, nodes: { ...base.nodes, [nodeId]: { ...previous, history, selected: { entry: entry.id, variant: 0 } } } };
  }

  // Immutable local selection (optimistic; the server answers with the authoritative node results).
  function applySelection(results, nodeId, entryId, variantIndex) {
    const node = nodeResults(results, nodeId);
    if (!node) return results;
    return { ...results, nodes: { ...results.nodes, [nodeId]: { ...node, selected: { entry: entryId, variant: variantIndex } } } };
  }

  function replaceNodeResults(results, nodeId, node) {
    const base = results && results.nodes ? results : { version: 1, nodes: {} };
    return { ...base, nodes: { ...base.nodes, [nodeId]: node } };
  }

  // Next / previous variant inside the selected entry, or null when already at the edge.
  function stepVariant(results, nodeId, delta) {
    const info = variantInfo(results, nodeId);
    if (!info) return null;
    const target = info.variantIndex + delta;
    if (target < 0 || target >= info.variantCount) return null;
    return { entry: info.entryId, variant: target };
  }

  function entryCost(entry) {
    return entry && entry.cost && typeof entry.cost === 'object' ? entry.cost : null;
  }

  // Items of a variant to preview: visible output ports in port order (hidden ports only when asked,
  // e.g. the hidden `result` of output nodes).
  function previewItems(variant, portOrder, hidden, includeHidden) {
    if (!variant) return [];
    const order = Array.isArray(portOrder) ? portOrder : Object.keys(variant);
    const ids = [...order.filter((id) => id in variant), ...Object.keys(variant).filter((id) => !order.includes(id))];
    return ids.filter((id) => includeHidden || !(hidden && hidden.has(id))).map((port) => ({ port, value: variant[port] })).filter((item) => item.value !== undefined && item.value !== null);
  }

  // Every media / text value of a variant, flattened (lists expanded), for downloads and the viewer.
  function flattenValues(value, out = []) {
    if (!value || typeof value !== 'object') return out;
    if (value.type === 'list' && Array.isArray(value.items)) value.items.forEach((item) => flattenValues(item, out));
    else out.push(value);
    return out;
  }

  // The text result "Use as text" can take over, from the selected variant and the visible outputs of the node:
  //   { reason: 'ok', port, text }  exactly one plain text result
  //   { reason: 'none' }            no text result (the entry is not offered)
  //   { reason: 'multiple' }        several text results (texts on several outputs, or a list of texts and more)
  //   { reason: 'list' }            the one text result is a list of texts
  //   { reason: 'empty', port }     the text is empty
  function textResultOf(variant, outputs) {
    if (!variant) return { reason: 'none' };
    const plain = [];
    let listed = 0;
    for (const port of outputs || []) {
      const value = variant[port.id];
      if (!value || typeof value !== 'object') continue;
      if (value.type === 'text') plain.push({ port: port.id, text: String(value.value ?? '') });
      else if (value.type === 'list') listed += flattenValues(value).filter((item) => item.type === 'text').length;
    }
    if (plain.length + listed === 0) return { reason: 'none' };
    if (plain.length > 1 || listed > 1 || (plain.length && listed)) return { reason: 'multiple' };
    if (listed) return { reason: 'list' };
    if (!plain[0].text.trim()) return { reason: 'empty', port: plain[0].port };
    return { reason: 'ok', port: plain[0].port, text: plain[0].text };
  }

  /* ---------- plan helpers ---------- */

  // Summary of a plan for the confirmation dialog. titleOf(nodeId) provides display names.
  function describePlan(plan, titleOf = (id) => id) {
    const nodes = (plan && plan.nodes) || {};
    const paid = [];
    let willRun = 0;
    for (const [nodeId, node] of Object.entries(nodes)) {
      if (node.status === 'stale' || node.status === 'forced') willRun += 1;
      if (!node.paid || (node.status !== 'stale' && node.status !== 'forced')) continue;
      const executions = node.executions === null || node.executions === undefined ? null : node.executions;
      const estimate = node.estimate || null;
      const perRun = estimate ? costParts(estimate) : { usd: null, credits: null };
      paid.push({
        nodeId,
        title: titleOf(nodeId),
        executions,
        reusedItems: node.reusedItems || 0,
        estimate,
        unknown: !estimate || executions === null || (!isNumber(estimate.usd) && !isNumber(estimate.credits)),
        usd: estimate && isNumber(estimate.usd) && executions !== null ? estimate.usd * executions : null,
        credits: estimate && isNumber(estimate.credits) && executions !== null ? estimate.credits * executions : null,
        perRun,
        lastCost: node.lastCost || null
      });
    }
    const issues = (plan && plan.issues) || [];
    return {
      paid,
      changes: Object.entries(nodes).map(([nodeId, node]) => ({ nodeId, title: titleOf(nodeId), reason: node.changeReason || (node.status === 'cached' ? 'cached' : 'no_cache'), params: node.changedParams || [] })),
      willRun,
      followup: Object.values(nodes).map((node) => node.followup).filter((row) => row?.kind === 'eventAiClips'),
      totals: (plan && plan.totals) || { paidNodes: 0, usd: 0, credits: 0, unknownNodes: 0 },
      errors: issues.filter((issue) => issue.level === 'error'),
      warnings: issues.filter((issue) => issue.level !== 'error'),
      valid: plan ? plan.valid !== false : true,
      needsConfirm: paid.length > 0,
      // paid steps that run although their result reaches no output node (a forgotten connection?)
      unused: paid.filter((row) => nodes[row.nodeId] && nodes[row.nodeId].unused),
      // Participants: what is left of the budget ({ remainingUsd, estimateUsd, enough, code? }) and the nodes that
      // are not available for the account ([{ nodeId, feature }]). Both are absent for everybody else.
      budget: plan && plan.budget && typeof plan.budget === 'object' ? plan.budget : null,
      blocked: plan && Array.isArray(plan.blocked) ? plan.blocked : []
    };
  }

  // What stops a participant's run before it starts: nodes of the account's blocked features, a budget that is used up
  // or too small for the estimate. null = nothing in the way (the server checks again when the run starts).
  function gateOf(info) {
    if (!info) return null;
    if (info.blocked && info.blocked.length) return { kind: 'blocked', nodeIds: info.blocked.map((item) => item.nodeId) };
    const budget = info.budget;
    if (budget && budget.enough === false) {
      return { kind: budget.code === 'BUDGET_EXHAUSTED' ? 'exhausted' : 'insufficient', budget };
    }
    return null;
  }

  // The line in the confirmation dialog of a paid run: what is left and what this run is estimated at.
  function budgetLine(info, T, money) {
    const budget = info && info.budget;
    if (!budget) return null;
    const remaining = money(Math.max(0, Number(budget.remainingUsd) || 0));
    return Number(budget.estimateUsd) > 0
      ? T('nodes.run.confirm.budget', { remaining, estimate: money(Number(budget.estimateUsd)) })
      : T('nodes.run.confirm.budgetUnknown', { remaining });
  }

  /* ---------- automatic cost approval ---------- */

  // The person can let paid runs start without the question, up to an amount per run they set (stored in this browser,
  // the same for the node view and the app view). Off = no amount (null).
  const AUTO_APPROVE_KEY = 'ocd.nodes.autoApproveUsd';
  const AUTO_APPROVE_MAX = 10000;

  // A limit as it may be stored: a number above 0 and at most AUTO_APPROVE_MAX, else null (off).
  function cleanAutoLimit(value) {
    const number = typeof value === 'string' ? Number(value.trim().replace(',', '.')) : value;
    return isNumber(number) && number > 0 && number <= AUTO_APPROVE_MAX ? Math.round(number * 100) / 100 : null;
  }

  function readAutoLimit(storage) {
    try {
      const raw = storage && storage.getItem(AUTO_APPROVE_KEY);
      return raw === null || raw === undefined ? null : cleanAutoLimit(raw);
    } catch (_) {
      return null;
    }
  }

  // Stores a limit (null or anything that is not a valid limit switches it off); returns what is stored now.
  function writeAutoLimit(storage, value) {
    const limit = cleanAutoLimit(value);
    try {
      if (!storage) return null;
      if (limit === null) storage.removeItem(AUTO_APPROVE_KEY);
      else storage.setItem(AUTO_APPROVE_KEY, String(limit));
    } catch (_) {
      return null;
    }
    return limit;
  }

  // What a plan costs in USD for the automatic approval: the USD estimate plus its credits at the rates of the server
  // (totals.creditsUsd). Steps without a price and credits without a rate count as 0: they do not bring the question back
  // (the limit of the run still holds for everything that is booked while it runs).
  function autoApprovalUsd(info) {
    if (!info || !info.totals) return null;
    const totals = info.totals;
    const usd = isNumber(totals.usd) ? totals.usd : 0;
    return usd + (isNumber(totals.creditsUsd) ? totals.creditsUsd : 0);
  }

  // Whether a plan may start without the question: a limit is set and the known total is not above it.
  function autoApproves(info, limit) {
    // paid steps whose result reaches no output always ask: the person sees them before they cost money
    if (info && Array.isArray(info.unused) && info.unused.length) return false;
    const cost = autoApprovalUsd(info);
    return cleanAutoLimit(limit) !== null && cost !== null && cost <= limit + 1e-9;
  }

  // A run that waits for a new spending limit (started with a smaller limit, with "known prices only", or by an agent): what the
  // automatic approval answers without the person, or null when the person has to decide (off, or the run would go above the limit).
  // A step without a price goes on within the limit the run has or the person's, whichever is higher; a step with a price goes on
  // when the run stays within the person's limit.
  function autoResumeRequest(approval, limit) {
    const auto = cleanAutoLimit(limit);
    if (!approval || auto === null) return null;
    const current = isNumber(approval.maxUsd) ? approval.maxUsd : 0;
    if (approval.requiredUsd === null || approval.requiredUsd === undefined) return { maxUsd: Math.max(current, auto), requireKnownPrices: false };
    if (!isNumber(approval.requiredUsd) || approval.requiredUsd > auto + 1e-9) return null;
    return { maxUsd: Math.max(current, auto), requireKnownPrices: false };
  }

  // One wait of a run as a key: the same wait is answered automatically once (a refusal leaves the question to the person).
  const approvalKey = (runId, approval) => `${runId}|${approval && approval.nodeId}|${approval && approval.requiredUsd}|${approval && approval.maxUsd}`;

  // The field of the confirmation dialogs that switches the automatic approval on, changes its limit or switches it off.
  // el: the element helper of the page. read() gives the limit to store (null = off) or undefined when the amount is invalid.
  function autoApproveField(el, T, limit) {
    const current = cleanAutoLimit(limit);
    const box = el('div', { class: 'nv-auto-approve' });
    const toggleLabel = el('label', { class: 'nv-field is-inline', text: T('nodes.run.auto.toggle') });
    const toggle = el('input', { type: 'checkbox' });
    toggle.checked = current !== null;
    toggleLabel.append(toggle);
    const amountLabel = el('label', { class: 'nv-field', text: T('nodes.run.auto.limit') });
    const amount = el('input', { type: 'number', class: 'nv-input', min: '0.01', step: '0.5', value: String(current ?? 5) });
    amount.value = String(current ?? 5);
    amountLabel.append(amount);
    const sync = () => amountLabel.classList.toggle('hidden', !toggle.checked);
    toggle.addEventListener('change', sync);
    sync();
    box.append(toggleLabel, amountLabel, el('p', { class: 'nv-field-hint', text: T('nodes.run.auto.hint') }));
    return {
      node: box,
      read() {
        if (!toggle.checked) return null;
        const value = cleanAutoLimit(amount.value);
        return value === null ? undefined : value;
      }
    };
  }

  // The status a card shows, combining the live run state with the (stale-marking) plan.
  // Returns { status, message? } where status may be a run status or one of
  // stale | notrun | invalid | unavailable | null (no badge).
  function displayStatus({ run, planNode, hasResults, category }) {
    const runStatus = run && run.status;
    if (isActive(runStatus)) return { status: runStatus };
    if (runStatus === 'error' || runStatus === 'skipped' || runStatus === 'cancelled') {
      const coded = runStatus === 'error' || (runStatus === 'skipped' && run.code === 'TIMELINE_REVIEW_OPEN');
      return { status: runStatus, message: run.message || null, ...(coded && run.code ? { code: run.code } : {}), ...(coded && run.code && run.data ? { data: run.data } : {}) };
    }
    const planStatus = planNode && planNode.status;
    if (planStatus === 'invalid') {
      // reasonCode / reasonData (from an issue with a code) let the UI show a translated text.
      const shown = { status: 'invalid', message: planNode.reason || null };
      if (planNode.reasonCode) shown.code = planNode.reasonCode;
      if (planNode.reasonData) shown.data = planNode.reasonData;
      if (planNode.reasonPort) shown.port = planNode.reasonPort;
      return shown;
    }
    if (planStatus === 'unavailable') return { status: 'unavailable', message: planNode.reason || null };
    if (planStatus === 'stale' || planStatus === 'forced') {
      // An input node is never "not run" or out of date because of its own fields (it is free and always runs first), except one that
      // reads state of the app besides them (a branding, plan.stamped): when that changed, it shows out of date like the nodes after it.
      if (category === 'input') return planNode.stamped && hasResults ? { status: 'stale' } : { status: runStatus || null };
      return { status: hasResults ? 'stale' : 'notrun' };
    }
    return { status: runStatus || null };
  }

  // A failed node whose cause has a translated text (nodes.issue.<code>, e.g. an image the provider refused) shows it in
  // the interface language; any other error keeps the engine's message.
  function localizeError(shown, ui) {
    if (shown && shown.status === 'error' && shown.code && ui.hasIssueText(shown.code)) {
      return { ...shown, message: ui.issueText({ code: shown.code, data: shown.data, message: shown.message }) };
    }
    return shown;
  }

  // The text of a skipped node. The engine says "blocked by <node id>": the node is named by its title, and with causeOf
  // the reason it failed follows, so nobody has to look for a node called "n3" first.
  function skippedMessage(message, { T, titleOf = (id) => id, causeOf = null } = {}) {
    const blocked = /^blocked by (\S+)$/.exec(message || '');
    if (!blocked) return message || T('nodes.run.skipped');
    const text = T('nodes.run.blockedBy', { name: titleOf(blocked[1]) });
    const cause = causeOf ? String(causeOf(blocked[1]) || '').trim() : '';
    return cause ? `${text} ${cause}` : text;
  }

  function buildRunRequest({ mode, nodeIds, force, rev, nodeId, items, itemGroups, strictItems, retry }) {
    const request = { mode, force: Boolean(force) };
    if (retry) request.retry = true;
    if (mode === 'items' && strictItems) request.strictItems = true;
    if (mode === 'items' && itemGroups) {
      request.itemGroups = itemGroups;
    } else if (mode === 'items') {
      // single items of the list of one node made again (the scene table of the inspector)
      request.nodeId = nodeId;
      request.items = Array.isArray(items) ? items.slice() : [];
    } else if (mode !== 'all') {
      request.nodeIds = Array.isArray(nodeIds) ? nodeIds.slice() : [];
    }
    if (Number.isInteger(rev)) request.rev = rev;
    return request;
  }

  /* ---------- length of the music nodes ---------- */

  // The node that feeds an input and its text, from the selected result of that node: { nodeId, text } with text null
  // where there is no result yet (or it is no plain text); null where nothing is connected to the input.
  function connectedText(graph, results, nodeId, portId) {
    const edge = ((graph && graph.edges) || []).find((item) => item.to.node === nodeId && item.to.port === portId);
    if (!edge) return null;
    const variant = selectedVariant(results, edge.from.node);
    const value = variant ? variant[edge.from.port] : null;
    return { nodeId: edge.from.node, text: value && value.type === 'text' && typeof value.value === 'string' ? value.value : null };
  }

  // What the card and the inspector of a music node say about the length of the song (the numbers are milliseconds, the
  // wording is the interface's): for "Generate music" where the length comes from the song text or the video instead of
  // its own setting, for "Song text and structure" the length of its result.
  //   { kind: 'field' | 'plan', ms, nodeId? }   nodeId: the connected song text node (the line leads there)
  //   { kind: 'video' }
  //   { kind: 'result', ms, count }
  // overrides.planText: the text of the song text field as typed right now (the saved graph lags behind while typing).
  function musicLengthInfo(node, graph, results, musicPlan, overrides = {}) {
    if (!node || !musicPlan) return null;
    if (node.type === 'audio.music_plan') {
      const variant = selectedVariant(results, node.id);
      const value = variant ? variant.plan : null;
      const summary = value && value.type === 'text' && typeof value.value === 'string' ? musicPlan.describe(value.value) : null;
      return summary ? { kind: 'result', ms: summary.ms, count: summary.count } : null;
    }
    if (node.type !== 'audio.music') return null;
    const plan = connectedText(graph, results, node.id, 'plan');
    const match = connectedText(graph, results, node.id, 'match');
    const planText = overrides.planText !== undefined ? overrides.planText : node.params && node.params.plan;
    const source = musicPlan.lengthSource({
      planText,
      planConnected: Boolean(plan),
      connectedText: plan ? plan.text : null,
      matchConnected: Boolean(match)
    });
    if (!source) return null;
    return source.kind === 'plan' ? { ...source, nodeId: plan.nodeId } : source;
  }

  const pure = {
    AUTO_APPROVE_KEY,
    cleanAutoLimit,
    readAutoLimit,
    writeAutoLimit,
    autoApprovalUsd,
    autoApproves,
    autoApproveField,
    autoResumeRequest,
    approvalKey,
    ACTIVE_STATUSES,
    FINAL_STATUSES,
    MAX_HISTORY,
    isActive,
    isFinal,
    createRunState,
    reduce,
    clearResync,
    restoreRun,
    renderText,
    activeNodeIds,
    progressOf,
    inFlightNodes,
    formatDuration,
    formatUsd,
    formatCredits,
    costParts,
    queueText,
    nodeResults,
    selectedRef,
    selectedEntry,
    selectedVariant,
    variantInfo,
    applyNodeResult,
    applySelection,
    replaceNodeResults,
    stepVariant,
    entryCost,
    previewItems,
    flattenValues,
    textResultOf,
    connectedText,
    musicLengthInfo,
    describePlan,
    gateOf,
    budgetLine,
    displayStatus,
    localizeError,
    skippedMessage,
    buildRunRequest
  };

  /* ---------- browser controller ---------- */

  // deps: { OCD } (the window.OCDNodes namespace). All other modules are read lazily from it.
  function createController(deps) {
    const OCD = deps.OCD;
    const graphLib = OCD.graph;
    const api = OCD.api;
    const ui = OCD.ui;
    const bus = OCD.bus;
    const { el, icon } = ui;
    const T = ui.T;

    let runState = createRunState();
    let plan = null;
    let planRev = null;
    let planTimer = null;
    let planToken = 0;
    let recentRuns = [];
    let costTotals = null; // what the workflow has cost over all its runs (GET .../costs), or null while unknown
    let tickTimer = null;
    let pollTimer = null;
    let paintTimer = 0;
    let starting = false;
    const dirtyNodes = new Set();
    const painted = new Set();
    let paintAllNext = false;
    const parts = {};
    let attached = false;

    const S = () => OCD.editor.getState();
    const canvas = () => OCD.editor.getCanvas();
    const workflowId = () => (S().workflow ? S().workflow.id : null);
    const defOf = (nodeId) => {
      const st = S();
      const node = st.graph.nodes.find((item) => item.id === nodeId);
      return node && st.reg ? st.reg.types.get(node.type) || null : null;
    };
    const nodeOf = (nodeId) => S().graph.nodes.find((item) => item.id === nodeId) || null;
    const titleOf = (nodeId) => {
      const node = nodeOf(nodeId);
      if (!node) return nodeId;
      const def = defOf(nodeId);
      return node.title || (def ? ui.typeLabel(def) : node.type);
    };

    /* ----- length of the music nodes ----- */

    const clock = (ms) => {
      const seconds = Math.round(ms / 1000);
      return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
    };

    // The line about the length of a music node: { text, nodeId } (nodeId: where a click leads), or null. A song text in the
    // field is judged by the same module as on the server; overrides.planText is the field as typed right now.
    function lengthNote(nodeId, overrides) {
      const node = nodeOf(nodeId);
      const st = S();
      if (!node || !st.reg) return null;
      const info = musicLengthInfo(node, st.graph, st.results, OCD.musicPlan, overrides);
      if (!info) return null;
      const duration = info.ms === null || info.ms === undefined ? '' : clock(info.ms);
      if (info.kind === 'result') return { text: T('nodes.music.planResult', { duration, count: info.count }), nodeId: null };
      if (info.kind === 'video') return { text: T('nodes.music.length.video'), nodeId: null };
      if (info.kind === 'field') return { text: T(duration ? 'nodes.music.length.field' : 'nodes.music.length.fieldUnknown', { duration }), nodeId: null };
      return { text: T(duration ? 'nodes.music.length.plan' : 'nodes.music.length.planUnknown', { duration, name: titleOf(info.nodeId) }), nodeId: info.nodeId };
    }
    // What the cards showed last, to paint a music card when its line changes (a song text typed in the field, a new result).
    const lengthNotes = new Map();

    /* ----- formatting with i18n ----- */

    function costText(cost, options = {}) {
      const p = costParts(cost);
      const pieces = [];
      if (p.usd) pieces.push(options.estimate ? T('nodes.cost.estimate', { amount: p.usd }) : p.usd);
      if (p.credits) pieces.push(options.estimate ? T('nodes.cost.creditsEstimate', { credits: p.credits }) : T('nodes.cost.credits', { credits: p.credits }));
      return pieces.join(' · ');
    }

    /* ----- painting ----- */

    function hiddenPorts(node) {
      const st = S();
      return new Set(graphLib.portsFor(st.reg, node).outputs.filter((port) => port.hidden).map((port) => port.id));
    }

    function outputOrder(node) {
      return graphLib.portsFor(S().reg, node).outputs.map((port) => port.id);
    }

    function statusTooltip(status, message) {
      return message || T(`nodes.statusHint.${status}`) || '';
    }

    // What to show for a node. The plan lags behind an edit by the autosave and a second: a "missing input" it still
    // reports, but the graph has already filled (a node put in front, a value typed), shows as not run yet instead of
    // as a stale complaint; the next plan confirms.
    function shownFor(node, def, run, planNode, hasResults) {
      const shown = displayStatus({ run, planNode, hasResults, category: def && def.category });
      const st = S();
      if (shown.status === 'invalid' && shown.code === 'missing_input' && st.reg && !graphLib.missingInputs(st.reg, st.graph, node.id).length) {
        return { status: hasResults ? 'stale' : 'notrun' };
      }
      return localizeError(shown, ui);
    }

    // Text and one-click remedy of an invalid node. The cause has a translated text (nodes.issue.<code>) when it comes
    // with a code. Free text in the HTML field of a Motion graphics node offers the conversion (when it is possible);
    // a missing required input is named by its label and gets a button: the node named by the input's `suggest` hint
    // goes in front of it (one undo step), else the quick pick opens for exactly that input.
    function invalidInfo(node, shown) {
      const st = S();
      const fallback = { message: shown.message || null, fix: null };
      if (!ui.hasIssueText(shown.code)) return fallback;
      const data = { ...(shown.data || {}) };
      let variant;
      let fix = null;
      if (shown.code === 'not_html') {
        const offer = graphLib.canConvertMotionHtml(st.reg, st.graph, node.id);
        if (!offer) variant = 'plain';
        else fix = { id: 'motion-html', label: T('nodes.motion.convert'), title: T('nodes.motion.convertTitle'), icon: 'sparkle' };
      } else if (shown.code === 'missing_input') {
        // the graph is always newer than the plan: name what is missing now, not what the plan saw
        const missing = graphLib.missingInputs(st.reg, st.graph, node.id);
        if (missing.length) {
          data.port = missing.map((port) => ui.portLabel(port.id)).join(', ');
          if (missing.length > 1) variant = 'many';
          else if (missing[0].param && ['text', 'number'].includes(graphLib.parseType(missing[0].type)?.base)) variant = 'param';
          const hinted = missing.find((port) => {
            const source = graphLib.sourceFor(st.reg, port);
            return source && source.hinted;
          });
          if (hinted) {
            const name = ui.typeLabel(st.reg.types.get(graphLib.sourceFor(st.reg, hinted).type));
            fix = { id: 'add-input', port: hinted.id, label: T('nodes.fix.addInput', { name }), title: T('nodes.fix.addInputTitle', { name, port: ui.portLabel(hinted.id) }), icon: 'plus' };
          } else {
            fix = { id: 'pick-input', port: missing[0].id, label: T('nodes.fix.pickInput'), title: T('nodes.fix.pickInputTitle', { port: ui.portLabel(missing[0].id) }), icon: 'search' };
          }
        } else if (shown.port) {
          data.port = ui.portLabel(shown.port);
        }
      } else if (shown.code === 'TIMELINE_REVIEW_OPEN') {
        // the cut waits for the review of its clips: not an error to repair, the timeline is where it goes on
        fix = { id: 'timeline', label: T('nodes.timeline.open'), title: T('nodes.timeline.openHint'), icon: 'video' };
      }
      return { message: ui.issueText({ code: shown.code, data, port: shown.port, message: shown.message }, variant), fix };
    }

    // The inspector also says why the node in front failed (see skippedMessage).
    const skippedText = (message, { withCause = false } = {}) =>
      skippedMessage(message, {
        T,
        titleOf,
        causeOf: withCause
          ? (nodeId) => {
              const blocker = nodeOf(nodeId);
              const run = blocker ? runState.nodes[nodeId] : null;
              return run && run.status === 'error' ? shownFor(blocker, defOf(nodeId), run, null, false).message : null;
            }
          : null
      });

    function slotFor(node) {
      const st = S();
      const def = st.reg.types.get(node.type) || null;
      const run = runState.nodes[node.id];
      const info = variantInfo(st.results, node.id);
      const planNode = plan && plan.nodes ? plan.nodes[node.id] : null;
      const shown = shownFor(node, def, run, planNode, Boolean(info));
      const status = shown.status;
      // Invalid nodes whose cause has a translated text (nodes.issue.<code>) show it on the card, with a remedy button.
      const invalid = status === 'invalid' ? invalidInfo(node, shown) : null;
      const translated = invalid && ui.hasIssueText(shown.code) ? invalid.message : null;
      if (translated) shown.message = translated;
      const slot = {
        status: status || '',
        label: status ? ui.statusLabel(status) : '',
        message: null,
        fix: null,
        tooltip: status ? statusTooltip(status, status === 'error' ? null : shown.message) : '',
        since: null,
        progress: null,
        busy: runState.active || starting,
        canRun: Boolean(def) && def.available === true,
        working: isActive(status)
      };
      if (status === 'error') slot.message = shown.message || T('nodes.run.failedNode');
      if (translated) {
        slot.message = translated;
        slot.fix = invalid.fix;
      }
      if (status === 'invalid' && shown.code === 'TIMELINE_REVIEW_OPEN') {
        slot.label = T('nodes.timeline.waiting');
        slot.tooltip = translated || '';
      }
      if (status === 'skipped' && shown.code === 'TIMELINE_REVIEW_OPEN') {
        // the run stopped in front of the cut: the clips wait for their review (not an error)
        slot.label = T('nodes.timeline.waiting');
        slot.message = ui.issueText({ code: shown.code, data: shown.data || {}, message: shown.message });
        slot.fix = { id: 'timeline', label: T('nodes.timeline.open'), title: T('nodes.timeline.openHint'), icon: 'video' };
      } else if (status === 'skipped') slot.message = skippedText(shown.message);
      if ((status === 'running' || status === 'waiting_job') && run && run.startedAt) slot.since = run.startedAt;
      if (isActive(status) && run && run.progress) slot.progress = run.progress;
      if (status === 'waiting_job' && run && !run.progress) slot.tooltip = T('nodes.statusHint.waiting_job');
      // the film waits in the render queue (WP54): its place, or the server that starts, or the chunk that is rendered
      if (status === 'waiting_job' && run && run.queue) {
        slot.message = queueText(run.queue, T);
        slot.tooltip = T('nodes.statusHint.renderQueue');
      }

      const renderedOn = run && ['running', 'waiting_job', 'done'].includes(status) ? renderText(run.render, T, status) : '';
      if (renderedOn) slot.message = [slot.message, renderedOn].filter(Boolean).join(' · ');

      // preview of the selected result (inputs already show their asset in the widget)
      let items = [];
      if (def && def.category !== 'input') {
        const variant = selectedVariant(st.results, node.id);
        items = previewItems(variant, outputOrder(node), hiddenPorts(node), def.category === 'output');
      }
      slot.preview = items;
      const note = node.type === 'audio.music' || node.type === 'audio.music_plan' ? lengthNote(node.id) : null;
      lengthNotes.set(node.id, note ? note.text : '');
      slot.note = note;
      slot.pager = info && info.variantCount > 1 ? { index: info.variantIndex, total: info.variantCount } : null;

      // cost: last actual cost of the selected result, else the plan's estimate for paid nodes
      const actual = info ? costText(entryCost(info.entry)) : '';
      if (actual) {
        slot.cost = actual;
        slot.costKind = 'actual';
        slot.costTitle = T('nodes.cost.actualHint');
      } else if (def && def.paid && planNode && (planNode.status === 'stale' || planNode.status === 'forced') && !isActive(status)) {
        const executions = planNode.executions === null || planNode.executions === undefined ? null : planNode.executions;
        const est = planNode.estimate;
        if (est && executions !== null) {
          const total = { usd: isNumber(est.usd) ? est.usd * executions : undefined, credits: isNumber(est.credits) ? est.credits * executions : undefined };
          slot.cost = costText(total, { estimate: true });
          slot.costKind = 'estimate';
          slot.costTitle = T('nodes.cost.estimateHint');
        } else {
          slot.cost = T('nodes.cost.unknown');
          slot.costKind = 'estimate';
          slot.costTitle = T('nodes.cost.unknownHint');
        }
      } else {
        slot.cost = '';
      }
      return slot;
    }

    function flushPaint() {
      paintTimer = 0;
      const st = S();
      updateTopbar();
      if (!st.workflow || !st.reg || !canvas()) return;
      const ids = paintAllNext ? st.graph.nodes.map((node) => node.id) : [...dirtyNodes];
      paintAllNext = false;
      dirtyNodes.clear();
      const known = new Set(st.graph.nodes.map((node) => node.id));
      for (const id of ids) {
        if (!known.has(id)) continue;
        canvas().setSlot(id, slotFor(nodeOf(id)));
        painted.add(id);
      }
      updateTopbar();
      const inspector = OCD.editor.getInspector();
      if (inspector && inspector.refreshRun) inspector.refreshRun();
    }

    function schedulePaint(nodeIds) {
      if (!nodeIds) paintAllNext = true;
      else for (const id of nodeIds) dirtyNodes.add(id);
      if (!paintTimer) paintTimer = requestAnimationFrame(flushPaint);
    }

    /* ----- topbar ----- */

    function buildTopbar() {
      const host = OCD.editor.dom().runSlot;
      host.textContent = '';
      parts.runAll = el('button', { type: 'button', class: 'nv-btn nv-btn-primary nv-run-all', dataset: { tKey: 'nodes.run.allTitle' } }, icon('play', 12), el('span', { class: 'nv-btn-text', dataset: { tText: 'nodes.run.all' } }));
      parts.runSel = el('button', { type: 'button', class: 'nv-btn nv-run-sel', dataset: { tKey: 'nodes.run.selectionTitle' } }, icon('skip', 13), el('span', { class: 'nv-btn-text' }));
      parts.cancel = el('button', { type: 'button', class: 'nv-btn nv-run-cancel hidden', dataset: { tKey: 'nodes.run.cancelTitle' } }, icon('stop', 12), el('span', { class: 'nv-btn-text', dataset: { tText: 'nodes.run.cancel' } }));
      parts.resume = el('button', { type: 'button', class: 'nv-btn nv-btn-primary nv-run-resume hidden', text: T('nodes.run.resume') });
      parts.resume.addEventListener('click', () => approveRun());
      parts.summary = el('span', { class: 'nv-run-summary hidden', role: 'status' });
      // the total of all runs so far; a click shows what it is made of (the inspector of the workflow)
      parts.total = el('button', { type: 'button', class: 'nv-run-total hidden' });
      parts.total.addEventListener('click', () => canvas().setSelection({ nodes: [], notes: [], groups: [], edge: null }));
      // the automatic cost approval while it is on; a click changes the limit or switches it off
      parts.auto = el('button', { type: 'button', class: 'nv-run-auto hidden' });
      parts.auto.addEventListener('click', () => editAutoLimit());
      parts.runAll.addEventListener('click', () => startRun({ mode: 'all', force: false }));
      parts.runSel.addEventListener('click', () => runSelection());
      parts.cancel.addEventListener('click', () => cancelRun());
      host.append(parts.auto, parts.total, parts.summary, parts.resume, parts.cancel, parts.runSel, parts.runAll);
      relabelTopbar();
    }

    function relabelTopbar() {
      if (!parts.runAll) return;
      for (const node of [parts.runAll, parts.runSel, parts.cancel]) {
        const title = T(node.dataset.tKey);
        node.title = title;
        node.setAttribute('aria-label', title);
      }
      parts.resume.textContent = T('nodes.run.resume');
      parts.runAll.querySelector('.nv-btn-text').textContent = T('nodes.run.all');
      parts.cancel.querySelector('.nv-btn-text').textContent = T('nodes.run.cancel');
      updateTopbar();
    }

    function selectedNodeIds() {
      return [...S().selection.nodes];
    }

    // The mark in front of the title of the tab while a run waits for an approval ('' takes it away); the title itself stays whatever the page set.
    let awaitingRunId = null;
    let titleMark = '';
    function markTitle(mark) {
      if (typeof document === 'undefined' || mark === titleMark) return;
      const plain = titleMark && document.title.startsWith(`${titleMark} · `) ? document.title.slice(titleMark.length + 3) : document.title;
      document.title = mark ? `${mark} · ${plain}` : plain;
      titleMark = mark;
    }

    function updateTopbar() {
      if (!parts.runAll) return;
      const st = S();
      const has = Boolean(st.workflow);
      const busy = runState.active || starting;
      parts.runAll.disabled = !has || busy;
      const count = has ? selectedNodeIds().length : 0;
      parts.runSel.disabled = !has || busy || count === 0;
      parts.runSel.querySelector('.nv-btn-text').textContent = count > 1 ? T('nodes.run.selectionCount', { count }) : T('nodes.run.selection');
      parts.cancel.classList.toggle('hidden', !runState.active);
      parts.runAll.classList.toggle('hidden', !has);
      parts.runSel.classList.toggle('hidden', !has);

      let text = '';
      let title = '';
      let state = '';
      if (runState.active) {
        const progress = progressOf(runState);
        const cost = costText(runState.cost);
        text = [T('nodes.run.running'), progress.total ? T('nodes.run.progress', { done: progress.done, total: progress.total }) : '', cost].filter(Boolean).join(' · ');
        state = 'running';
      } else if (runState.runId && runState.status !== 'idle') {
        const cost = costText(runState.cost);
        text = [T(`nodes.run.result.${runState.status}`), cost].filter(Boolean).join(' · ');
        state = runState.status;
        title = T('nodes.run.lastRunHint');
      } else if (recentRuns.length) {
        const last = recentRuns[0];
        const cost = costText(last.cost);
        text = [T('nodes.run.lastRun'), cost || T(`nodes.run.result.${last.status}`)].filter(Boolean).join(' · ');
        state = last.status;
        title = `${T(`nodes.run.result.${last.status}`)} · ${last.user || ''} · ${last.startedAt ? new Date(last.startedAt).toLocaleString() : ''}`;
      }
      // A run that waits for a new spending limit does nothing until the person approves: it must not look like a run that works.
      // The summary and the button stand out, and on the change into the wait a toast and the title of the tab say so (once).
      autoResume();
      const awaiting = runState.status === 'awaiting_approval';
      parts.resume.classList.toggle('hidden', !awaiting);
      if (awaiting) {
        text = T('nodes.run.awaiting', { amount: runState.approval?.requiredUsd == null ? T('nodes.run.confirm.unknown') : money(runState.approval.requiredUsd) });
        state = 'awaiting';
      }
      if (awaiting && awaitingRunId !== runState.runId && !autoResuming) ui.toast(T('nodes.run.awaitingToast', { button: T('nodes.run.resume') }), { kind: 'warn', timeout: 20000 });
      awaitingRunId = awaiting ? runState.runId : null;
      markTitle(awaiting ? T('nodes.run.awaitingTitle') : '');
      const accounting = runState.accounting || (!runState.runId ? recentRuns[0]?.accounting : null);
      if (accounting) {
        const a = accounting;
        text += ' · ' + T('nodes.run.accounting', { booked: money(a.bookedUsd || 0), reserved: money(a.reservedUsd || 0) });
        if (a.openJobs) text += ' · ' + T('nodes.run.accountingOpen');
        if (a.unknownCost) text += ' · ' + T('nodes.run.unknownCost');
      }
      parts.summary.textContent = text;
      parts.summary.title = title;
      parts.summary.dataset.state = state;
      parts.summary.classList.toggle('hidden', !has || !text);
      const autoLimit = readAutoLimit(autoStorage());
      parts.auto.classList.toggle('hidden', !has || autoLimit === null);
      if (autoLimit !== null) {
        parts.auto.textContent = T('nodes.run.auto.chip', { limit: money(autoLimit) });
        parts.auto.title = T('nodes.run.auto.chipHint');
      }
      const spent = has && costTotals && costTotals.count > 0;
      parts.total.classList.toggle('hidden', !spent);
      if (spent) {
        parts.total.textContent = T('nodes.cost.total.chip', { amount: money(costTotals.totalUsd) });
        parts.total.title = T('nodes.cost.total.hint');
      }
    }

    /* ----- ticker and polling ----- */

    function pendingAccounting(record) {
      const finished = typeof record.finishedAt === 'number' ? record.finishedAt : Date.parse(record.finishedAt);
      return record.accounting?.openJobs > 0 && !record.accounting.financiallyComplete &&
        Number.isFinite(finished) && Date.now() - finished < 6 * 60 * 60 * 1000;
    }

    function startTimers() {
      if (!tickTimer) {
        tickTimer = setInterval(() => {
          const now = Date.now();
          for (const node of document.querySelectorAll('.nv-node .nv-status-time, .nv-run-line .nv-status-time')) {
            const since = Number(node.dataset.since);
            if (since) node.textContent = formatDuration(now - since);
          }
        }, 1000);
      }
      if (!pollTimer) pollTimer = setInterval(pollRun, 15000);
    }

    function stopTimers(force = false) {
      if (!force && (runState.active || runState.resync || pendingAccounting(runState) || recentRuns.some(pendingAccounting))) return;
      clearInterval(tickTimer);
      clearInterval(pollTimer);
      tickTimer = null;
      pollTimer = null;
    }

    // Safety net next to the SSE stream: the run record repairs missed events and a lost run_finished.
    async function pollRun() {
      const id = workflowId();
      if (id && recentRuns.some(pendingAccounting)) await loadRecentRuns();
      if (!runState.active && !runState.resync && !pendingAccounting(runState)) {
        stopTimers();
        return;
      }
      if (!id || !runState.runId) return;
      try {
        const record = await api.getRun(id, runState.runId);
        if (workflowId() !== id || runState.runId !== record.id) return;
        dispatch({ type: 'run_record', record });
        const results = S().results;
        const missing = Object.entries(record.nodes || {}).some(([nodeId, node]) => node.entry && !(nodeResults(results, nodeId)?.history || []).some((entry) => entry.id === node.entry));
        if (missing) refreshResults();
      } catch (_) {
        /* the stream is the primary channel */
      }
    }

    /* ----- events ----- */

    function dispatch(event) {
      // results deleted in another tab (or by another person): take over what is left
      if (event.type === 'results_changed') {
        refreshResults();
        schedulePlan(0);
        return;
      }
      const before = runState;
      runState = reduce(runState, event);
      if (event.type === 'node_result' && event.entry && event.nodeId) {
        const st = S();
        st.results = applyNodeResult(st.results, event.nodeId, event.entry);
        schedulePaint([event.nodeId, ...descendantIds(event.nodeId)]);
      }
      if (runState.active && !before.active) {
        plan = null;
        clearTimeout(planTimer);
        startTimers();
      }
      if (!runState.active && (before.active || (before.resync && !runState.resync))) {
        if (!runState.accounting || runState.accounting.financiallyComplete) stopTimers();
        onRunEnded(event);
      }
      if (!runState.active && runState.accounting?.financiallyComplete) stopTimers();
      if (runState.resync) {
        pollRun();
      }
      if (event.type === 'node_status' && event.nodeId) schedulePaint([event.nodeId]);
      else if (event.type !== 'node_result' && event.type !== 'node_log') schedulePaint();
      else updateTopbar();
      if (event.type === 'node_log') {
        const inspector = OCD.editor.getInspector();
        if (inspector && inspector.refreshRun) inspector.refreshRun();
      }
    }

    function descendantIds(nodeId) {
      return [...graphLib.descendants(S().graph, [nodeId])];
    }

    async function onRunEnded(event) {
      refreshBudget();
      await refreshResults();
      schedulePlan(0);
      loadRecentRuns();
      schedulePaint();
      const status = runState.status;
      if (event && event.type === 'run_finished') {
        if (status === 'completed' && event.reviewStop && event.reviewStop.nodeId) {
          // the cut waits for the review of the clips this run made: the timeline opens where it goes on
          ui.toast(T('nodes.run.toast.review'), { kind: 'warn', timeout: 9000 });
          bus.emit('timeline:review', { nodeId: event.reviewStop.nodeId });
        } else if (status === 'completed') ui.toast(T('nodes.run.toast.completed'));
        else if (status === 'failed') ui.toast(T('nodes.run.toast.failed'), { kind: 'error' });
        else if (status === 'cancelled') ui.toast(T('nodes.run.toast.cancelled'), { kind: 'warn' });
        else if (status === 'interrupted') ui.toast(T('nodes.run.toast.interrupted'), { kind: 'warn' });
      }
    }

    async function refreshResults() {
      const id = workflowId();
      if (!id) return;
      try {
        const payload = await api.getWorkflow(id);
        if (workflowId() !== id) return;
        S().results = payload.results;
        schedulePaint();
      } catch (_) {
        /* keep the local results */
      }
    }

    /* ----- plan ----- */

    function schedulePlan(delay = 1000, options = {}) {
      clearTimeout(planTimer);
      if (!workflowId()) return;
      planTimer = setTimeout(() => refreshPlan(options), delay);
    }

    async function refreshPlan() {
      const id = workflowId();
      if (!id || runState.active) return;
      const token = ++planToken;
      try {
        const result = await api.plan(id, { mode: 'all', force: false });
        if (token !== planToken || workflowId() !== id || runState.active) return;
        plan = result;
        planRev = S().rev;
        schedulePaint();
      } catch (_) {
        if (token === planToken) {
          plan = null;
          schedulePaint();
        }
      }
    }

    async function loadCostTotals() {
      const id = workflowId();
      if (!id || !api.workflowCosts) return;
      try {
        const totals = await api.workflowCosts(id);
        if (workflowId() !== id) return;
        costTotals = totals;
        updateTopbar();
        const inspector = OCD.editor.getInspector();
        if (inspector && inspector.refreshRun) inspector.refreshRun();
      } catch (_) {
        /* The total is an extra: the last known one stays until the next load. */
      }
    }

    async function loadRecentRuns() {
      const id = workflowId();
      if (!id) return;
      try {
        const payload = await api.listRuns(id, 5);
        if (workflowId() !== id) return;
        recentRuns = payload.runs || [];
        loadCostTotals();
        if (recentRuns.some(pendingAccounting)) startTimers();
        else stopTimers();
        updateTopbar();
        const inspector = OCD.editor.getInspector();
        if (inspector && inspector.refreshRun) inspector.refreshRun();
      } catch (_) {
        /* Keep pending accounting visible and retry after a temporary failure. */
      }
    }

    /* ----- starting and cancelling ----- */

    function issueList(issues) {
      const list = el('ul', { class: 'nv-confirm-list is-issues' });
      for (const issue of issues) {
        const item = el('li', {});
        const label = issue.nodeId ? titleOf(issue.nodeId) : '';
        if (label) {
          const link = el('button', { type: 'button', class: 'nv-link', text: label });
          link.addEventListener('click', () => focusNode(issue.nodeId));
          item.append(link, ': ');
        }
        item.append(el('span', { text: ui.issueText(issue) }));
        list.append(item);
      }
      return list;
    }

    function focusNode(nodeId) {
      const c = canvas();
      c.setSelection({ nodes: [nodeId], notes: [], groups: [], edge: null });
      const node = nodeOf(nodeId);
      if (node) c.centerOnWorld(node.x + 148, node.y + 60);
    }

    async function showIssues(issues) {
      await ui.dialog({
        title: T('nodes.run.invalid.title'),
        message: T('nodes.run.invalid.body'),
        body: issueList(issues.filter((issue) => issue.level === 'error')),
        buttons: [{ label: T('nodes.common.close'), value: true, primary: true, cancel: true }]
      });
    }

    // Dollar amounts of the budget (participants) as the account menu shows them.
    const money = (value) => (window.OCAccess && window.OCAccess.formatUsd ? window.OCAccess.formatUsd(value) : `$${Number(value || 0).toFixed(2)}`);
    // the browser storage of the automatic cost approval (null where there is none)
    const autoStorage = () => {
      try { return typeof window !== 'undefined' ? window.localStorage : null; } catch (_) { return null; }
    };
    const accountRuleText = (error) => (window.OCAccess && window.OCAccess.accountRuleMessage ? window.OCAccess.accountRuleMessage(error) : null);
    const refreshBudget = () => {
      if (window.OCAccess && window.OCAccess.me().restricted) window.OCAccess.refreshMe().catch(() => {});
    };

    // The toast of a run that cannot start: a refusal with a stable reason that has a translated text (nodes.issue.<reason>,
    // e.g. ITEMS_OUT_OF_RANGE with {item} and {length}) shows it, any other error shows the server's English message.
    const startFailedText = (error) => {
      if (error && typeof error.reason === 'string' && ui.hasIssueText && ui.hasIssueText(error.reason)) {
        return ui.issueText({ code: error.reason, data: error.params || {}, message: error.message });
      }
      return T('nodes.run.startFailed', { error: error.message });
    };

    // A participant's run that cannot start: the budget is used up or too small, or nodes need a feature the account
    // does not have. Nothing is started and nothing is asked.
    async function showGate(gate) {
      const body = el('div', { class: 'nv-confirm' });
      let message;
      if (gate.kind === 'blocked') {
        message = T('nodes.run.blocked.body');
        const list = el('ul', { class: 'nv-confirm-list is-issues' });
        for (const nodeId of gate.nodeIds) list.append(el('li', {}, el('span', { text: titleOf(nodeId) })));
        body.append(list);
      } else if (gate.kind === 'exhausted') {
        message = T('nodes.run.budget.exhausted');
      } else {
        message = T('nodes.run.budget.insufficient', { estimate: money(gate.budget.estimateUsd), remaining: money(Math.max(0, gate.budget.remainingUsd)) });
      }
      await ui.dialog({
        title: T(gate.kind === 'blocked' ? 'nodes.run.blocked.title' : 'nodes.run.budget.title'),
        message,
        body,
        buttons: [{ label: T('nodes.common.close'), value: true, primary: true, cancel: true }]
      });
    }

    // `all`: the question of "Run all again" (nothing is taken from the cache), with its own title and texts.
    const unusedText = (rows) => {
      const known = rows.filter((row) => isNumber(row.usd));
      const amount = known.length ? costText({ usd: known.reduce((sum, row) => sum + row.usd, 0) }, { estimate: true }) : T('nodes.run.confirm.unknown');
      return T('nodes.run.unused', { steps: rows.map((row) => row.title).join(', '), amount });
    };

    async function confirmPaid(info, { all = false, resume = false, items = false } = {}) {
      const body = el('div', { class: 'nv-confirm' });
      body.append(el('p', { class: 'nv-confirm-intro', text: T(resume ? 'nodes.run.resumeIntro' : all ? 'nodes.run.confirmAll.intro' : 'nodes.run.previewIntro') }));
      const changes = el('ul', { class: 'nv-confirm-list is-changes' });
      for (const row of info.changes || []) changes.append(el('li', { text: `${row.title}: ${T(`nodes.run.change.${row.reason}`)}${row.params.length ? ' (' + row.params.join(', ') + ')' : ''}` }));
      if (info.changes && info.changes.length) body.append(changes);
      const limitLabel = el('label', { class: 'nv-field', text: T('nodes.run.maxUsd') });
      const suggested = Math.ceil((Math.max(info.totals.usd * 1.25, info.totals.usd + 0.10) - 1e-9) * 20) / 20;
      const limit = el('input', { type: 'number', class: 'nv-input', min: '0', step: '0.0001', value: String(suggested) });
      limit.value = String(suggested);
      limitLabel.append(limit);
      body.append(limitLabel);
      const knownLabel = el('label', { class: 'nv-field is-inline', text: T('nodes.run.knownPrices') });
      const known = el('input', { type: 'checkbox' });
      const unknown = info.paid.filter((row) => row.unknown);
      known.checked = !unknown.length && !info.totals.unknownNodes;
      knownLabel.append(known);
      body.append(knownLabel);
      body.append(el('p', { class: 'nv-field-hint', text: T('nodes.run.limitHint') }));
      if (unknown.length) body.append(el('p', { class: 'nv-field-hint', text: T('nodes.run.unknownPrices', { steps: unknown.map((row) => row.title).join(', ') }) }));
      const list = el('ul', { class: 'nv-confirm-list' });
      for (const row of info.paid) {
        const item = el('li', {});
        item.append(el('span', { class: 'nv-confirm-name', text: row.title }));
        if (row.executions && row.executions > 1) item.append(el('span', { class: 'nv-confirm-times', text: `× ${row.executions}` }));
        if (row.reusedItems && !items) item.append(el('span', { class: 'nv-confirm-times', text: T('nodes.run.confirm.remainingItems', { missing: row.executions, existing: row.reusedItems }) }));
        const amount = row.unknown ? T('nodes.run.confirm.unknown') : costText({ usd: row.usd ?? undefined, credits: row.credits ?? undefined }, { estimate: true }) || T('nodes.run.confirm.unknown');
        item.append(el('span', { class: `nv-confirm-cost ${row.unknown ? 'is-unknown' : ''}`.trim(), text: amount }));
        list.append(item);
      }
      if (info.paid.length) body.append(list);
      if (info.unused && info.unused.length) body.append(el('p', { class: 'nv-field-hint', text: unusedText(info.unused) }));
      for (const row of info.followup || []) {
        body.append(el('p', { class: 'nv-confirm-note', text: T('nodes.run.confirm.aiFollowup', {
          count: row.count, amount: row.usd === null ? T('nodes.run.confirm.unknown') : costText({ usd: row.usd }, { estimate: true })
        }) }));
      }
      const totals = info.totals;
      const summary = [];
      const totalCost = costText({ usd: totals.usd, credits: totals.credits }, { estimate: true });
      if (totalCost) summary.push(T('nodes.run.confirm.total', { amount: totalCost }));
      if (totals.unknownNodes) summary.push(T('nodes.run.confirm.unknownCount', { count: totals.unknownNodes }));
      if (summary.length) body.append(el('p', { class: 'nv-confirm-total', text: summary.join(' · ') }));
      body.append(el('p', { class: 'nv-confirm-note', text: T('nodes.run.confirm.estimateNote') }));
      if (totals.credits > 0) body.append(el('p', { class: 'nv-confirm-note', text: T('nodes.run.confirm.creditsNote') }));
      body.append(el('p', { class: 'nv-confirm-note', text: T('nodes.run.confirm.noRefund') }));
      const budgetText = budgetLine(info, T, money);
      if (budgetText) body.append(el('p', { class: 'nv-confirm-budget', text: budgetText }));
      if (info.warnings.length) {
        body.append(el('h3', { class: 'nv-confirm-sub', text: T('nodes.run.confirm.warnings') }), issueList(info.warnings));
      }
      const auto = autoApproveField(el, T, readAutoLimit(autoStorage()));
      body.append(auto.node);
      const accepted = await ui.dialog({
        title: T(resume ? 'nodes.run.resume' : all ? 'nodes.run.confirmAll.title' : 'nodes.run.previewTitle'),
        body,
        width: 480,
        focus: 'cancel',
        buttons: [
          { label: T('nodes.common.cancel'), value: false, cancel: true },
          { label: T(resume ? 'nodes.run.resume' : all ? 'nodes.run.confirmAll.start' : 'nodes.run.confirm.start'), value: true, primary: true, enter: false }
        ]
      });
      if (!accepted) return false;
      const maxUsd = Number(limit.value);
      if (!limit.value.trim() || !Number.isFinite(maxUsd) || maxUsd < 0) { ui.toast(T('nodes.run.invalidLimit'), { kind: 'error' }); return false; }
      const autoLimit = auto.read();
      if (autoLimit === undefined) { ui.toast(T('nodes.run.auto.invalid'), { kind: 'error' }); return false; }
      saveAutoLimit(autoLimit);
      info.approved = { maxUsd, requireKnownPrices: known.checked };
      return true;
    }

    // A run that waits for a new limit goes on without the person where the automatic approval covers it (autoResumeRequest):
    // each wait is answered once; when the server refuses, the button and the question stay as they were.
    let autoResuming = false;
    const autoAnswered = new Set();
    function autoResume() {
      if (runState.status !== 'awaiting_approval' || !runState.approval || !runState.runId || autoResuming) return;
      const request = autoResumeRequest(runState.approval, readAutoLimit(autoStorage()));
      const key = approvalKey(runState.runId, runState.approval);
      if (!request || autoAnswered.has(key)) return;
      autoAnswered.add(key);
      autoResuming = true;
      const id = workflowId();
      api.resumeRun(id, runState.runId, request)
        .then(() => { ui.toast(T('nodes.run.auto.resumed', { limit: money(request.maxUsd) }), { timeout: 5000 }); return pollRun(); })
        .catch(() => {})
        .finally(() => { autoResuming = false; updateTopbar(); });
    }

    // Stores the limit of the automatic approval (null = off) and says so when it changed.
    function saveAutoLimit(limit) {
      const before = readAutoLimit(autoStorage());
      const after = writeAutoLimit(autoStorage(), limit);
      if (after !== before) ui.toast(after === null ? T('nodes.run.auto.off') : T('nodes.run.auto.on', { limit: money(after) }));
      updateTopbar();
    }

    // The chip of the top bar: change the limit or switch the automatic approval off (empty or 0).
    async function editAutoLimit() {
      const current = readAutoLimit(autoStorage());
      const answer = await ui.promptDialog({ title: T('nodes.run.auto.title'), label: T('nodes.run.auto.prompt'), value: current === null ? '' : String(current), confirmLabel: T('nodes.common.save'), maxLength: 12 });
      if (answer === null) return;
      const trimmed = String(answer).trim();
      if (trimmed && Number(trimmed.replace(',', '.')) !== 0 && cleanAutoLimit(trimmed) === null) { ui.toast(T('nodes.run.auto.invalid'), { kind: 'error' }); return; }
      saveAutoLimit(trimmed ? cleanAutoLimit(trimmed) : null);
    }

    async function approveRun() {
      const approval = runState.approval;
      if (!approval) return;
      const info = { paid: [], changes: [], totals: { usd: approval.requiredUsd ?? approval.maxUsd, unknownNodes: approval.requiredUsd === null ? 1 : 0 }, warnings: [] };
      if (!(await confirmPaid(info, { resume: true }))) return;
      try { await api.resumeRun(workflowId(), runState.runId, info.approved); await pollRun(); }
      catch (error) { ui.toast(startFailedText(error), { kind: 'error' }); }
    }

    async function confirmAllFree() {
      return ui.confirmDialog({ title: T('nodes.run.confirmAll.title'), message: T('nodes.run.confirmAll.free'), confirmLabel: T('nodes.run.confirmAll.start') });
    }

    async function startRun({ mode, nodeIds, force, nodeId, items, itemGroups, strictItems, retry, again = false, manualApproval = false }) {
      const st = S();
      if (!st.workflow || !st.reg) return;
      if (runState.active || starting) {
        ui.toast(T('nodes.run.alreadyRunning'), { kind: 'warn' });
        return;
      }
      if (st.conflict) {
        ui.toast(T('nodes.run.conflict'), { kind: 'warn' });
        return;
      }
      starting = true;
      updateTopbar();
      schedulePaint();
      // descriptions of models that are out of date are read again: the cards show the limit the server will apply
      ui.refreshStaleModelDetails();
      try {
        try {
          await OCD.editor.flushSave();
        } catch (error) {
          ui.toast(T('nodes.run.saveFailed', { error: error.message }), { kind: 'error' });
          return;
        }
        if (S().conflict || S().saveState === 'conflict' || S().saveState === 'offline') {
          ui.toast(T('nodes.run.conflict'), { kind: 'warn' });
          return;
        }
        const id = st.workflow.id;
        const request = buildRunRequest({ mode, nodeIds, force, nodeId, items, itemGroups, strictItems, retry });
        let planned;
        try {
          planned = await api.plan(id, request);
        } catch (error) {
          if (error.issues) await showIssues(error.issues);
          else ui.toast(startFailedText(error), { kind: 'error' });
          return;
        }
        const info = describePlan(planned, titleOf);
        if (!info.valid) {
          plan = planned;
          schedulePaint();
          // A cut that waits for the review of its clips is the only thing in the way: the timeline opens instead of a list of errors.
          const reviewStop = info.errors.length === 1 && info.errors[0].code === 'TIMELINE_REVIEW_OPEN' ? info.errors[0] : null;
          if (reviewStop) {
            ui.toast(ui.issueText(reviewStop), { kind: 'warn', timeout: 6000 });
            bus.emit('timeline:review', { nodeId: reviewStop.nodeId });
          } else await showIssues(info.errors);
          return;
        }
        const gate = gateOf(info);
        if (gate) {
          await showGate(gate);
          return;
        }
        const autoLimit = readAutoLimit(autoStorage());
        if (info.needsConfirm && !manualApproval && autoApproves(info, autoLimit)) {
          // started without the question: the limit of the run is the person's amount, a step above it stops the run and asks;
          // a step without a price does not stop it (requireKnownPrices false), or every such step would ask again
          info.approved = { maxUsd: autoLimit, requireKnownPrices: false };
          ui.toast(T('nodes.run.auto.started', { amount: money(autoApprovalUsd(info)), limit: money(autoLimit) }), { timeout: 5000 });
        } else if (info.needsConfirm) {
          const confirmed = await confirmPaid(info, { all: again, items: mode === 'items' });
          if (!confirmed) return;
        } else if (again && !(await confirmAllFree())) return;
        try {
          const started = await api.startRun(id, { ...request, ...info.approved, rev: S().rev });
          if (workflowId() === id && !runState.active) dispatch({ type: 'run_started', runId: started.runId, mode, targets: planned.targets || nodeIds || (nodeId ? [nodeId] : []), plan: Object.fromEntries((planned.order || []).map((nodeId) => [nodeId, 'queued'])) });
        } catch (error) {
          if (error.status === 409 && error.code === 'RUN_ACTIVE') {
            ui.toast(T('nodes.run.alreadyRunning'), { kind: 'warn' });
            if (error.runId) dispatch({ type: 'snapshot', activeRun: { runId: error.runId, mode: null, nodes: {} } });
          } else if (error.code === 'TIMELINE_REVIEW_OPEN') {
            // the review became open between the plan and the start
            ui.toast(ui.issueText({ code: error.code, data: error.data || {}, message: error.message }), { kind: 'warn', timeout: 6000 });
            schedulePlan(0);
          } else if (error.status === 409) {
            ui.toast(T('nodes.run.conflict'), { kind: 'warn' });
          } else if (error.status === 429) {
            ui.toast(T('nodes.run.limit'), { kind: 'warn' });
          } else if (accountRuleText(error)) {
            ui.toast(accountRuleText(error), { kind: 'warn' });
            refreshBudget();
          } else if (error.issues) {
            await showIssues(error.issues);
          } else {
            ui.toast(startFailedText(error), { kind: 'error' });
          }
        }
      } finally {
        starting = false;
        updateTopbar();
        schedulePaint();
      }
    }

    function runNode(nodeId) {
      return startRun({ mode: 'node', nodeIds: [nodeId], force: true });
    }

    // Retry keeps finished list items; the explicit run commands still offer fresh results.
    function retryNode(nodeId) {
      return startRun({ mode: 'node', nodeIds: [nodeId], force: false, retry: true });
    }

    // Every node runs again, nothing comes from the cache (like "Run again" of the app view). The plan with force says what it costs; the
    // question shows that, and "Cancel" leaves everything as it was.
    function runAllAgain() {
      return startRun({ mode: 'all', force: true, again: true });
    }

    function runFrom(nodeId) {
      const ids = [nodeId, ...descendantIds(nodeId).filter((id) => id !== nodeId)];
      return startRun({ mode: ids.length > 1 ? 'selection' : 'node', nodeIds: ids, force: false });
    }

    // Single items of the list of a node made again (the scene table): the run goes through the same plan, confirmation and budget
    // steps as every run; the items that are not asked for come from the selected result
    function runItems(nodeId, items) {
      const request = OCD.sceneTable.itemsRequest(nodeId, items);
      if (!request.items.length) return Promise.resolve();
      return startRun({ mode: 'items', nodeId, items: request.items, force: false });
    }

    // The scene table of a node as data (see public/nodes/scene-table.js), or null; `busy` and `canRun` say whether a button can start a run now
    function scenesOf(nodeId) {
      const st = S();
      const node = nodeOf(nodeId);
      const def = defOf(nodeId);
      if (!node || !def || !st.reg || !OCD.sceneTable) return null;
      const entry = selectedEntry(st.results, nodeId);
      const variant = selectedVariant(st.results, nodeId);
      const ports = graphLib.portsFor(st.reg, node);
      const table = OCD.sceneTable.sceneTable({
        nodeId,
        category: def.category,
        entry,
        variant,
        order: outputOrder(node),
        hidden: hiddenPorts(node),
        inputPorts: ports.inputs,
        itemEdits: node.itemEdits,
        edges: st.graph.edges,
        upstreamVariant: (id) => selectedVariant(st.results, id)
      });
      if (!table) return null;
      const planNode = plan && plan.nodes ? plan.nodes[nodeId] : null;
      // the text of each scene as a field, where the planner of these scenes takes typed texts (see scene-table.js)
      const target = OCD.sceneTable.editTarget({ nodeId, def, port: table.port, inputPorts: ports.inputs, edges: st.graph.edges, typeOf: (id) => defOf(id) });
      const targetNode = target ? nodeOf(target.nodeId) : null;
      const edits = targetNode ? OCD.sceneTable.sceneEdits({ target, variant: selectedVariant(st.results, target.nodeId), params: targetNode.params, count: table.count }) : null;
      return {
        ...table,
        rows: table.rows.map((row) => ({ ...row, cost: OCD.sceneTable.itemCost(planNode, def, row.index), edit: !row.itemEdit && edits ? edits[row.index] || null : null })),
        // the typed texts as the planner holds them now (the value the fields change)
        edits: edits && targetNode.params && typeof targetNode.params[target.param.id] === 'object' ? targetNode.params[target.param.id] : {},
        entryId: entry ? entry.id : null,
        cost: OCD.sceneTable.itemCost(planNode, def),
        busy: runState.active || starting,
        canRun: def.available === true
      };
    }

    function runSelection() {
      const ids = selectedNodeIds();
      if (!ids.length) {
        ui.toast(T('nodes.run.needSelection'), { kind: 'warn' });
        return Promise.resolve();
      }
      return startRun({ mode: ids.length === 1 ? 'node' : 'selection', nodeIds: ids, force: true });
    }

    async function cancelRun() {
      const id = workflowId();
      if (!id || !runState.active || !runState.runId) return;
      const flight = inFlightNodes(runState, (nodeId) => Boolean(defOf(nodeId) && defOf(nodeId).paid));
      if (flight.length) {
        const confirmed = await ui.confirmDialog({
          title: T('nodes.run.cancelWarn.title'),
          message: T('nodes.run.cancelWarn.message'),
          confirmLabel: T('nodes.run.cancelWarn.confirm'),
          cancelLabel: T('nodes.run.cancelWarn.keep'),
          danger: true
        });
        if (!confirmed) return;
      }
      try {
        const result = await api.cancelRun(id, runState.runId);
        if (!result.ok) ui.toast(T('nodes.run.cancelGone'), { kind: 'warn' });
      } catch (error) {
        ui.toast(T('nodes.run.cancelFailed', { error: error.message }), { kind: 'error' });
      }
    }

    /* ----- variant selection ----- */

    async function selectVariant(nodeId, entryId, variantIndex) {
      const id = workflowId();
      const st = S();
      const current = selectedRef(st.results, nodeId);
      if (!id || (current && current.entry === entryId && current.variant === variantIndex)) return;
      const previous = st.results;
      st.results = applySelection(st.results, nodeId, entryId, variantIndex);
      schedulePaint([nodeId, ...descendantIds(nodeId)]);
      try {
        const node = await api.selectVariant(id, nodeId, entryId, variantIndex);
        if (workflowId() !== id) return;
        S().results = replaceNodeResults(S().results, nodeId, node);
        schedulePlan(0);
        schedulePaint();
      } catch (error) {
        if (workflowId() === id) {
          S().results = previous;
          schedulePaint([nodeId]);
          ui.toast(T('nodes.run.selectFailed', { error: error.message }), { kind: 'error' });
        }
      }
    }

    function page(nodeId, delta) {
      const step = stepVariant(S().results, nodeId, delta);
      if (step) selectVariant(nodeId, step.entry, step.variant);
    }

    /* ----- deleting results (WP38e) ----- */

    // Deletes one history entry of a node (entryId), or all results of the node (entryId left out), after the confirmation. Nothing
    // is changed locally before the server has answered: it says which results are left and what became of the files. The card, the
    // preview, the history and the scene table follow through the paint; the plan tells the nodes below that they are out of date.
    // Resolves true when something was deleted.
    async function deleteResult(nodeId, entryId) {
      const id = workflowId();
      if (!id) return false;
      const all = !entryId;
      const node = nodeResults(S().results, nodeId);
      const count = node && Array.isArray(node.history) ? node.history.length : 0;
      // "Delete all" also covers a node that holds only the items a failed run kept (no history entry, but files)
      const keptItems = Boolean(node && node.partial);
      if (all ? !count && !keptItems : !(node && (node.history || []).some((entry) => entry.id === entryId))) return false;
      if (runState.active || starting) {
        ui.toast(T('nodes.history.deleteBusy'), { kind: 'warn' });
        return false;
      }
      const confirmed = await ui.confirmDialog({
        title: T(all ? 'nodes.history.deleteAll.title' : 'nodes.history.deleteEntry.title'),
        message: T(all ? (count ? 'nodes.history.deleteAll.message' : 'nodes.history.deleteAll.messageKept') : 'nodes.history.deleteEntry.message', { name: titleOf(nodeId), count }),
        confirmLabel: T(all ? 'nodes.history.deleteAll.confirm' : 'nodes.history.deleteEntry.confirm'),
        cancelLabel: T('nodes.history.deleteKeep'),
        danger: true,
        focus: 'cancel'
      });
      if (!confirmed) return false;
      try {
        const answer = all ? await api.deleteResults(id, nodeId) : await api.deleteResultEntry(id, nodeId, entryId);
        if (workflowId() !== id) return true;
        S().results = replaceNodeResults(S().results, nodeId, answer.node);
        const kept = answer.files && answer.files.kept ? answer.files.kept : 0;
        ui.toast(`${T(all ? 'nodes.history.deletedAll' : 'nodes.history.deleted')}${kept ? ` ${T('nodes.history.filesKept', { count: kept })}` : ''}`);
      } catch (error) {
        if (workflowId() !== id) return false;
        if (error.status === 404) {
          // gone already (deleted in another tab): show what is there now
          ui.toast(T('nodes.history.deleteGone'), { kind: 'warn' });
          await refreshResults();
        } else {
          ui.toast(error.code === 'RUN_ACTIVE' ? T('nodes.history.deleteBusy') : T('nodes.history.deleteFailed', { error: error.message }), { kind: 'error' });
        }
        return false;
      }
      schedulePlan(0);
      schedulePaint();
      return true;
    }

    /* ----- viewer, downloads ----- */

    function viewerItems(nodeId) {
      const node = nodeOf(nodeId);
      if (!node) return [];
      const def = defOf(nodeId);
      const variant = selectedVariant(S().results, nodeId);
      const shown = previewItems(variant, outputOrder(node), hiddenPorts(node), def && def.category === 'output');
      const list = [];
      // an edited image is compared with the image it came from (before / after slider of the viewer)
      const before = node.type === 'image.edit' ? firstInputImage(nodeId) : null;
      for (const item of shown) {
        for (const leaf of flattenValues(item.value)) list.push({ value: leaf, label: ui.portLabel(item.port), ...(before && leaf && leaf.type === 'image' ? { before } : {}) });
      }
      return list.filter((item) => OCD.preview.isViewable(item.value));
    }

    // The first image at the input "images" of a node (its selected result, or the file of an image input)
    function firstInputImage(nodeId) {
      const images = composerSources(nodeId).images;
      const first = images.find((entry) => entry.value && entry.value.type === 'image' && entry.value.url);
      return first ? first.value : null;
    }

    function openResult(nodeId, index = 0) {
      const items = viewerItems(nodeId);
      if (items.length) OCD.preview.openViewer(items, index, { title: titleOf(nodeId) });
    }

    function downloadResult(nodeId) {
      const media = viewerItems(nodeId).filter((item) => OCD.preview.isMedia(item.value));
      // a 3D result downloads the GLB file; its preview image (a second file) is not what "Download" asks for
      const models = media.filter((item) => item.value.type === 'model3d');
      const items = models.length ? models : media;
      if (!items.length) {
        ui.toast(T('nodes.run.noResult'), { kind: 'warn' });
        return;
      }
      items.forEach((item, i) => setTimeout(() => OCD.preview.download(item.value), i * 250));
    }

    function downloadZip(runId) {
      const id = workflowId();
      if (!id) return;
      const link = el('a', { href: api.outputsZipUrl(id, runId), download: '', class: 'hidden' });
      OCD.editor.dom().overlays.append(link);
      link.click();
      link.remove();
    }

    function hasOutputResults() {
      const st = S();
      return st.graph.nodes.some((node) => node.type === 'output.result' && Boolean(selectedEntry(st.results, node.id)));
    }

    // "Use as text": the text result of a node as the state of its menu entry { reason, port?, text? } (see textResultOf), or null
    // for nodes that have none (and for inputs and outputs, whose text is their own setting).
    function adoptState(nodeId) {
      const st = S();
      const node = nodeOf(nodeId);
      const def = defOf(nodeId);
      if (!node || !def || def.category === 'input' || def.category === 'output') return null;
      const outputs = graphLib.portsFor(st.reg, node).outputs.filter((port) => !port.hidden);
      const found = textResultOf(selectedVariant(st.results, nodeId), outputs);
      return found.reason === 'none' ? null : found;
    }

    function adoptText(nodeId) {
      const found = adoptState(nodeId);
      if (!found || found.reason !== 'ok') return;
      OCD.editor.adoptTextResult(nodeId, found.port, found.text);
    }

    async function copyResultUrl(nodeId) {
      const media = viewerItems(nodeId).find((item) => OCD.preview.isMedia(item.value));
      if (!media) return;
      const url = new URL(ui.mediaUrl(media.value), document.baseURI).href;
      const ok = await OCD.preview.copyText(url);
      ui.toast(ok ? T('nodes.preview.copied') : T('nodes.preview.copyFailed'), { kind: ok ? undefined : 'warn' });
    }

    /* ----- what the Composer shows (composer-ui.js) ----- */

    // The values at the inputs of a Composer node as the editor shows them: the selected result of each connected node, in the order
    // the run takes them (the order of the connections, a list giving all its items); where a node has not run yet, the file or text
    // of an input node, else nothing (the stage shows a placeholder). { images: [{ value, label }], texts: [{ text, label }], brand }
    function composerSources(nodeId) {
      const st = S();
      const edgesTo = (port) => st.graph.edges.filter((edge) => edge.to.node === nodeId && edge.to.port === port);
      const ownValue = (from, kind) => {
        if (!from) return undefined;
        if (['image', 'video', 'audio'].includes(kind) && from.type === `input.${kind}` && from.params && from.params.asset && from.params.asset.url) return { ...from.params.asset, type: kind };
        if (['image', 'video', 'audio'].includes(kind) && from.type === 'input.media_list' && Array.isArray(from.params && from.params.assets)) {
          return { type: 'list', items: from.params.assets.filter((item) => item && item.type === kind && item.url) };
        }
        if (kind === 'text' && ['input.text', 'input.prompt'].includes(from.type)) return { type: 'text', value: String((from.params && (from.params.text ?? from.params.prompt)) || '') };
        return undefined;
      };
      const collect = (port, kind) => {
        const out = [];
        for (const edge of edgesTo(port)) {
          const from = nodeOf(edge.from.node);
          const variant = selectedVariant(st.results, edge.from.node);
          let value = variant ? variant[edge.from.port] : undefined;
          if (value === undefined) value = ownValue(from, kind);
          const label = titleOf(edge.from.node);
          const items = value && value.type === 'list' && Array.isArray(value.items) ? value.items : [value];
          for (const item of items) {
            // a layer of "Split into layers" brings its own name and where it sat in the whole image (box, percent)
            const own = item && typeof item.label === 'string' && item.label.trim() ? item.label.trim() : '';
            const box = item && item.box && typeof item.box === 'object' ? item.box : null;
            if (['image', 'video', 'audio'].includes(kind)) out.push({ value: item && item.type === kind && item.url ? item : null, label: own || label, ...(box ? { box } : {}) });
            else out.push({ text: item && item.type === 'text' && typeof item.value === 'string' ? item.value : null, label });
          }
        }
        return out;
      };
      const brandEdge = edgesTo('brand')[0];
      let brand = null;
      if (brandEdge) {
        const variant = selectedVariant(st.results, brandEdge.from.node);
        const value = variant ? variant[brandEdge.from.port] : null;
        brand = value && value.type === 'text' && OCD.composerModel ? OCD.composerModel.parseProfile(value.value) : null;
      }
      return { images: collect('images', 'image'), videos: collect('videos', 'video'), audios: collect('audios', 'audio'), texts: collect('texts', 'text'), brand };
    }

    /* ----- inspector data ----- */

    const inspectorApi = {
      info(nodeId) {
        const st = S();
        const node = nodeOf(nodeId);
        if (!node || !st.reg) return null;
        const def = st.reg.types.get(node.type) || null;
        const run = runState.nodes[nodeId];
        const planNode = plan && plan.nodes ? plan.nodes[nodeId] : null;
        const results = nodeResults(st.results, nodeId);
        const shown = shownFor(node, def, run, planNode, Boolean(selectedEntry(st.results, nodeId)));
        const invalid = shown.status === 'invalid' ? invalidInfo(node, shown) : null;
        return {
          node,
          def,
          status: shown.status,
          message: (invalid ? invalid.message : shown.status === 'skipped' ? skippedText(shown.message, { withCause: true }) : shown.message) || null,
          fix: invalid ? invalid.fix : null,
          renderText: run && ['running', 'waiting_job', 'done'].includes(shown.status) ? renderText(run.render, T, shown.status) : '',
          run: run || null,
          log: runState.logs[nodeId] || [],
          plan: planNode,
          results,
          selected: selectedRef(st.results, nodeId),
          busy: runState.active || starting,
          canRun: Boolean(def) && def.available === true,
          hiddenPorts: def ? hiddenPorts(node) : new Set(),
          outputOrder: def ? outputOrder(node) : [],
          isOutput: Boolean(def) && def.category === 'output',
          adopt: adoptState(nodeId)
        };
      },
      workflow() {
        const progress = progressOf(runState);
        return {
          active: runState.active,
          runId: runState.runId,
          status: runState.status,
          cost: runState.cost,
          accounting: runState.accounting || null,
          approval: runState.approval || null,
          progress,
          recent: recentRuns,
          totals: costTotals,
          hasOutputs: hasOutputResults()
        };
      },
      runNode,
      retryNode,
      runFrom,
      runItems,
      scenes: scenesOf,
      composerSources,
      selectVariant,
      deleteResult,
      openResult,
      downloadResult,
      downloadZip,
      adoptText,
      cancel: cancelRun,
      lengthNote,
      costText,
      money,
      formatDuration,
      titleOf
    };

    /* ----- wiring ----- */

    function attach() {
      if (attached) return;
      attached = true;
      buildTopbar();
      ui.setCardActions({
        run: runNode,
        page,
        open: openResult
      });

      OCD.extensions.nodeMenu.push(({ nodeId }) => {
        const def = defOf(nodeId);
        const busy = runState.active || starting;
        const hasResult = viewerItems(nodeId).length > 0;
        const adopt = adoptState(nodeId);
        const items = [
          { label: T('nodes.run.menu.run'), icon: 'play', shortcut: '', disabled: busy || !def || def.available !== true, onClick: () => runNode(nodeId) },
          { label: T('nodes.run.menu.runFrom'), icon: 'skip', disabled: busy || !def || def.available !== true, onClick: () => runFrom(nodeId) },
          { separator: true },
          { label: T('nodes.run.menu.open'), icon: 'fullscreen', disabled: !hasResult, onClick: () => openResult(nodeId) },
          { label: T('nodes.run.menu.download'), icon: 'download', disabled: !viewerItems(nodeId).some((item) => OCD.preview.isMedia(item.value)), onClick: () => downloadResult(nodeId) },
          { label: T('nodes.run.menu.copyUrl'), icon: 'link', disabled: !viewerItems(nodeId).some((item) => OCD.preview.isMedia(item.value)), onClick: () => copyResultUrl(nodeId) }
        ];
        // The text result as an editable Prompt node. Several text results: the entry is there, disabled, and says why.
        if (adopt) {
          items.push({
            label: T('nodes.run.menu.useAsText'),
            icon: 'extract',
            disabled: adopt.reason !== 'ok',
            hint: adopt.reason === 'ok' ? T('nodes.run.menu.useAsTextHint') : T(`nodes.run.menu.useAsText.${adopt.reason}`),
            onClick: () => adoptText(nodeId)
          });
        }
        // all results of the node: asked about first, nothing can bring them back
        const stored = nodeResults(S().results, nodeId) || {};
        if ((Array.isArray(stored.history) && stored.history.length) || stored.partial) {
          items.push({ separator: true }, { label: T('nodes.run.menu.deleteResults'), icon: 'trash', danger: true, disabled: busy, onClick: () => deleteResult(nodeId) });
        }
        return items;
      });
      OCD.extensions.workflowMenu.push(() => [
        { label: T('nodes.run.menu.runAllAgain'), icon: 'refresh', disabled: runState.active || starting, hint: T('nodes.run.menu.runAllAgainHint'), onClick: () => runAllAgain() },
        { label: T('nodes.run.menu.zip'), icon: 'zip', disabled: !hasOutputResults(), onClick: () => downloadZip() }
      ]);

      bus.on('sse', (event) => {
        if (event.type === 'workflow_saved') return;
        dispatch(event);
      });
      bus.on('run:all', () => startRun({ mode: 'all', force: false }));
      bus.on('run:allAgain', () => runAllAgain());
      bus.on('run:selection', () => runSelection());
      bus.on('selection', () => updateTopbar());
      bus.on('graph', (graph) => {
        // Only cards without slot state yet (new or restored nodes) are painted; the plan refreshes the rest after autosave.
        // Cards the plan calls invalid are painted too: the edit may have removed the cause (an input filled), which
        // the card shows at once instead of with the next plan.
        const invalid = (graph.nodes || []).map((node) => node.id).filter((id) => plan && plan.nodes && plan.nodes[id] && plan.nodes[id].status === 'invalid');
        const fresh = (graph.nodes || []).map((node) => node.id).filter((id) => !painted.has(id));
        // The line about the length of a music node follows the song text typed in the field and the connections.
        const music = (graph.nodes || [])
          .filter((node) => (node.type === 'audio.music' || node.type === 'audio.music_plan') && painted.has(node.id))
          .filter((node) => {
            const note = lengthNote(node.id);
            return (note ? note.text : '') !== lengthNotes.get(node.id);
          })
          .map((node) => node.id);
        if (fresh.length || invalid.length || music.length) schedulePaint([...fresh, ...invalid, ...music]);
      });
      bus.on('saved', ({ rev }) => {
        if (rev !== planRev) schedulePlan(1000);
      });
      bus.on('workflow:open', (payload) => {
        painted.clear();
        stopTimers(true);
        clearTimeout(planTimer);
        runState = createRunState();
        plan = null;
        planRev = null;
        recentRuns = [];
        costTotals = null;
        if (payload && payload.activeRun) {
          runState = { ...createRunState(), runId: typeof payload.activeRun === 'string' ? payload.activeRun : payload.activeRun.runId, active: true, status: 'running' };
          startTimers();
        }
        schedulePaint();
        schedulePlan(0);
        loadRecentRuns();
      });
      bus.on('workflow:close', () => {
        stopTimers(true);
        clearTimeout(planTimer);
        planToken += 1;
        runState = createRunState();
        plan = null;
        recentRuns = [];
        costTotals = null;
        updateTopbar();
      });
      bus.on('reconcile', (payload) => {
        if (!payload) return;
        if (!payload.activeRun && runState.active) dispatch({ type: 'snapshot', activeRun: null });
        else schedulePaint();
      });
      updateTopbar();
    }

    return {
      attach,
      relabel() {
        relabelTopbar();
        painted.clear();
        if (canvas()) canvas().clearSlots();
        schedulePaint();
      },
      paintAll: () => schedulePaint(),
      startRun,
      runNode,
      retryNode,
      runFrom,
      runSelection,
      runAllAgain,
      cancelRun,
      selectVariant,
      deleteResult,
      page,
      openResult,
      downloadZip,
      refreshPlan: () => schedulePlan(0),
      inspectorApi,
      getRunState: () => runState,
      getPlan: () => plan
    };
  }

  return { ...pure, createController };
});
