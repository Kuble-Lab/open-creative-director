'use strict';

// Design App view of the node view (SPEC §14, WP7): `#app=<workflowId>` renders a clean page without
// canvas. The form is generated from workflow.app.inputs with the same param widgets as the inspector,
// the run sends the form values as `overrides` (the saved graph is never changed), live status comes from
// the SSE stream through the pure reducer of run.js, and the outputs of the app are shown as a result
// gallery with download, viewer and "send to chat". Lists (text list, media list) make the run a batch:
// the engine maps the flow once per item. Outputs that the builder marked "show first for approval" make the run
// go in steps, one per stage of marks and a last one for the rest (stageFlow below). Only in-app dialogs, texts of users and LLMs via
// textContent.
(function (global) {
  const OCD = (global.OCDNodes = global.OCDNodes || {});
  const graphLib = OCD.graph;
  const ui = OCD.ui;
  const api = OCD.api;
  const runLib = OCD.run;
  const { el, icon, T } = ui;

  const enc = encodeURIComponent;
  const LS_PREFIX = 'ocd-nodes-app-';
  const LS_RESULTS_VIEW = 'ocd-nodes-app-results-view';
  const PLAN_DELAY = 900;
  const MAX_LIST_ITEMS = 50;

  function lsGet(key) {
    try {
      return global.localStorage.getItem(key);
    } catch (_) {
      return null;
    }
  }

  function lsSet(key, value) {
    try {
      global.localStorage.setItem(key, value);
    } catch (_) {
      /* storage may be unavailable */
    }
  }

  // The field of the form an issue of the plan is about, or null: an empty field (data.field, the parameter) of the node of the issue or of the node it
  // names (data.node: the input node that feeds it, WP48), when the form shows that field. `fields`: [{ node: { id }, param: { id }, visible, label }].
  function fieldOfIssue(issue, fields) {
    const data = issue && issue.data;
    if (!data || typeof data.field !== 'string') return null;
    const nodeId = typeof data.node === 'string' ? data.node : issue.nodeId;
    return (fields || []).find((field) => field.visible !== false && field.node && field.node.id === nodeId && field.param && field.param.id === data.field) || null;
  }

  // Mirrors parseTextList of lib/nodes/nodes-basic.js: lines, or blocks separated by a line `---`.
  function countTextItems(text) {
    const lines = String(text || '').split(/\r?\n/);
    let items;
    if (lines.some((line) => line.trim() === '---')) {
      items = [];
      let block = [];
      for (const line of lines) {
        if (line.trim() === '---') {
          items.push(block.join('\n'));
          block = [];
        } else {
          block.push(line);
        }
      }
      items.push(block.join('\n'));
    } else {
      items = lines;
    }
    return items.map((item) => item.trim()).filter(Boolean).length;
  }

  function costText(cost, options = {}) {
    const p = runLib.costParts(cost);
    const pieces = [];
    if (p.usd) pieces.push(options.estimate ? T('nodes.cost.estimate', { amount: p.usd }) : p.usd);
    if (p.credits) pieces.push(options.estimate ? T('nodes.cost.creditsEstimate', { credits: p.credits }) : T('nodes.cost.credits', { credits: p.credits }));
    return pieces.join(' · ');
  }

  function formatDate(iso) {
    if (!iso) return '';
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return '';
    try {
      return date.toLocaleString([], { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
    } catch (_) {
      return date.toLocaleString();
    }
  }

  const isAssetKind = (kind) => kind === 'asset' || kind === 'assets';

  // True when every node of the plan is cached: nothing would run, the button says "Run again".
  function allCached(plan) {
    const nodes = plan && plan.nodes ? Object.values(plan.nodes) : [];
    return nodes.length > 0 && nodes.every((node) => node.status === 'cached');
  }

  function eventTextFields(graphics) {
    const fields = [];
    const add = (prefix, item, keys, label) => {
      if (!item) return;
      for (const [key, max] of keys) fields.push({ path: `${prefix}.${key}`, value: item[key] || '', max, label, key });
    };
    add('title', graphics.title, [['text', 28], ['sub', 40]], 'title');
    (graphics.intertitles || []).forEach((item, i) => add(`intertitles.${i}`, item, [['text', 32]], 'intertitle'));
    (graphics.lower_thirds || []).forEach((item, i) => add(`lower_thirds.${i}`, item, [['name', 40], ['role', 40], ['label', 32]], 'lowerThird'));
    add('endcard', graphics.endcard, [['line', 40], ['sub', 40], ['url', 60]], 'endcard');
    return fields;
  }

  function eventTextError(field, fields, values) {
    const value = values[field.path] ?? field.value;
    if (Array.from(value).length > field.max) return 'long';
    if (['text', 'line'].includes(field.key) && !value.trim()) return 'empty';
    if (field.path.startsWith('lower_thirds.')) {
      const group = field.path.split('.').slice(0, 2).join('.') + '.';
      if (!fields.some((item) => item.path.startsWith(group) && (values[item.path] ?? item.value).trim())) return 'group';
    }
    return null;
  }

  function resumeSummary(plan) {
    const kept = [];
    const pending = [];
    for (const [id, node] of Object.entries(plan?.nodes || {})) (node.status === 'cached' ? kept : pending).push(id);
    return { kept, pending };
  }

  /* ---------- optional approval steps ---------- */

  // The builder can mark outputs of the app "show first for approval" (workflow.app.outputs[].approve, SPEC §14): `true` is step 1,
  // a whole number from 2 to 5 a later step. The app then runs in steps: each step makes only the outputs of its stage and what they
  // need, the person looks at them, and the next step starts with the approval; the last step ("Approve and finish") makes
  // everything. What an earlier step made comes from the cache, because every step sends the same form values. With marks of one
  // stage that is the two steps of before. The functions below are pure (no DOM, no requests): they decide which step is due and
  // which request starts it.

  const MAX_APPROVAL_STAGE = 5;

  // The stage of a mark: 1 for `true` (and 1), 2 to 5 for a later one, 0 for anything else (no mark; the store drops it too).
  function approvalStage(value) {
    if (value === true || value === 1) return 1;
    return Number.isInteger(value) && value >= 2 && value <= MAX_APPROVAL_STAGE ? value : 0;
  }

  // The ids of the marked outputs that still exist in the graph, in the order of the app.
  function approvalTargets(outputs, hasNode) {
    const ids = [];
    for (const entry of Array.isArray(outputs) ? outputs : []) {
      if (entry && approvalStage(entry.approve) && typeof entry.node === 'string' && hasNode(entry.node) && !ids.includes(entry.node)) ids.push(entry.node);
    }
    return ids;
  }

  // The same outputs by stage: a list of the stages that have outputs, lowest first, each the ids of its outputs in the order of the
  // app (an output listed twice counts once, with its first mark). Marks 1 and 3 are two stages: the steps are counted, not the marks.
  function approvalStages(outputs, hasNode) {
    const byStage = new Map();
    const seen = new Set();
    for (const entry of Array.isArray(outputs) ? outputs : []) {
      const stage = entry ? approvalStage(entry.approve) : 0;
      if (!stage || typeof entry.node !== 'string' || !hasNode(entry.node) || seen.has(entry.node)) continue;
      seen.add(entry.node);
      if (!byStage.has(stage)) byStage.set(stage, []);
      byStage.get(stage).push(entry.node);
    }
    return [...byStage.keys()].sort((a, b) => a - b).map((stage) => byStage.get(stage));
  }

  // The request that makes exactly the marked outputs and everything before them (the engine adds the ancestors of its targets). Like
  // the node view it is mode 'node' for one target and 'selection' for several. `force` holds for the targets only, so "again" lists
  // every node of the required set (`order` of the plan of the same request) and makes all of them again.
  function previewRequest({ targets, overrides, force = false, order = null }) {
    const nodeIds = force && Array.isArray(order) && order.length ? order.slice() : targets.slice();
    return { mode: nodeIds.length === 1 ? 'node' : 'selection', nodeIds, force, overrides };
  }

  // Which step is due and the request that starts it, read from the plans for the current form values. Nothing is remembered, so it
  // holds after a reload, and a field that changes brings back the first step whose outputs it touches.
  //   stages     the ids of the marked outputs by stage (approvalStages), every stage with at least one output
  //   previews   per stage, the plan of exactly its outputs, not forced (previewRequest); an entry is null while it is not known
  //   all        plan of the whole flow, not forced; null while it is not known
  //   hasResult  (nodeId) => the app can show a result of the output
  //   redo       "make step n again": the stage that stands for approval, forced
  // Returns null for an app without marked outputs (one step, as before), else { index, total, done, request }:
  //   total      the number of steps: one per stage, and the last one
  //   index      the step that is due, counted from 0. Below the number of stages it is the lowest stage whose outputs are not all up
  //              to date (cached, with a result): the request makes its outputs and what they need, not forced, so an earlier stage
  //              comes from the cache. Equal to the number of stages, every stage is up to date and the last step ("Approve and
  //              finish") is due: the request makes everything, and nothing made before is made again
  //   done       the rest is up to date as well: nothing is left to approve, and the request is the first step again, forced, so
  //              "Run again" asks for the approvals once more instead of making the expensive part unseen
  // With `redo` the request makes the stage before the due one again, forced (the one that stands for approval; the first one while
  // that is due itself), and `index` is that stage.
  // `stageOverrides` (optional, WP55): the form values of the request of each stage, where they differ from `overrides` (the switches of an approval
  // count only for the steps after it); `overrides` is then what the last step sends.
  function stageFlow({ stages, overrides, stageOverrides = null, previews = [], all = null, hasResult = () => true, ready = (id, nodes) => nodes[id]?.status === 'cached', redo = false }) {
    if (!Array.isArray(stages) || !stages.length || stages.some((targets) => !Array.isArray(targets) || !targets.length)) return null;
    const total = stages.length + 1;
    const planOf = (index) => (Array.isArray(previews) && previews[index]) || null;
    const current = (index) => {
      const nodes = (planOf(index) && planOf(index).nodes) || {};
      return stages[index].every((id) => ready(id, nodes) && hasResult(id));
    };
    // `force` holds for the targets only: a forced stage lists every node it needs (`order` of its plan, see previewRequest)
    const overridesOf = (index) => (Array.isArray(stageOverrides) && stageOverrides[index]) || overrides;
    const stageRequest = (index, force) => previewRequest({ targets: stages[index], overrides: overridesOf(index), force, order: planOf(index) && planOf(index).order });
    let due = 0;
    while (due < stages.length && current(due)) due += 1;
    if (due === stages.length && allCached(all)) return { index: 0, total, done: true, request: stageRequest(0, true) };
    if (redo) {
      const index = Math.max(0, due - 1);
      return { index, total, done: false, request: stageRequest(index, true) };
    }
    if (due === stages.length) return { index: due, total, done: false, request: { mode: 'all', force: false, overrides } };
    return { index: due, total, done: false, request: stageRequest(due, false) };
  }

  // Restore the last executed field params; app runs use overrides rather than changing the saved graph.
  function restoredParam(results, node, param, fallback) {
    const result = results && results.nodes && results.nodes[node.id];
    const history = result && result.history;
    const selected = (history || []).find((item) => item.id === result?.selected?.entry);
    if (selected?.params && selected.params[param] !== undefined) return selected.params[param];
    const entry = (history || []).find((item) => item.params && item.params[param] !== undefined);
    return entry ? entry.params[param] : fallback;
  }

  /* ---------- marks per file and switches per item (WP55) ---------- */

  // An input of the app that is a list of files may carry `marks` ({ node, param }: a param of kind `marks`): every file gets a choice of the options
  // of that param (the photos of the event video: auto, never AI, surely AI), kept by the asset id of the file. An output marked for approval may carry
  // `switches` ({ node, param }, a param of marks with `source`): the items its node lists at that output (every photo of the film) get a switch, sent
  // with the steps after the approval. The functions below are pure.

  // The marks that are sent: those of the files in the list now, without the first option (no mark).
  function marksOfItems(marks, items, options) {
    const out = {};
    if (!marks || typeof marks !== 'object' || Array.isArray(marks)) return out;
    const allowed = Array.isArray(options) ? options.slice(1) : [];
    for (const item of Array.isArray(items) ? items : []) {
      const id = item && typeof item.assetId === 'string' ? item.assetId : null;
      if (id && allowed.includes(marks[id])) out[id] = marks[id];
    }
    return out;
  }

  // The item list of switches as the node delivers it (a JSON text: { items: [{ id, label, value, on, auto, locked, mark, why? }], unit: { usd }, base }),
  // or null. `why` names the reason of a locked item that is not its mark (the event video: a photo the code added to fill an act).
  function switchPayload(text) {
    let data = null;
    try {
      data = JSON.parse(String(text || ''));
    } catch (_) {
      return null;
    }
    if (!data || typeof data !== 'object' || !Array.isArray(data.items)) return null;
    const items = data.items.filter((item) => item && typeof item.id === 'string' && item.id);
    const usd = data.unit && typeof data.unit.usd === 'number' && Number.isFinite(data.unit.usd) ? data.unit.usd : null;
    const base = data.base || (data.answer && data.answer.id) || null;
    return { items, usd, base };
  }

  // The switches of the shown result as a value of the param: an item whose state differs from the plan's own (`auto`) is set, so the state shown is the
  // state sent (also after a reload, when the result shown is one with switches).
  function switchesFromItems(items) {
    const value = {};
    for (const item of items || []) if (!item.locked && Boolean(item.on) !== Boolean(item.auto)) value[item.id] = item.on ? 'on' : 'off';
    return value;
  }

  // Every item with its state now (`on`), the number of items on and their price (null when one item has no price).
  function switchView(payload, value) {
    const items = (payload ? payload.items : []).map((item) => {
      const wish = value && value[item.id];
      const on = item.locked ? false : wish === 'on' ? true : wish === 'off' ? false : Boolean(item.auto);
      return { ...item, on };
    });
    const count = items.filter((item) => item.on).length;
    return { items, count, usd: payload && payload.usd !== null ? Math.round(count * payload.usd * 100) / 100 : null };
  }

  // The value after one switch: back to the plan's own decision (no entry) or the wish; a locked item stays as it is.
  function toggleSwitch(value, item, on) {
    const next = { ...(value || {}) };
    if (item.locked) return next;
    if (Boolean(on) === Boolean(item.auto)) delete next[item.id];
    else next[item.id] = on ? 'on' : 'off';
    return next;
  }

  // stageFlow for marks of one stage, in the words of the two steps: null without a mark, else { step, done, request } with
  //   step 'first'    a marked output is not up to date (or done, or redo): the request makes the marked outputs
  //   step 'approve'  they are up to date: the request makes everything
  //   targets / preview  the marked outputs (approvalTargets) and the plan of exactly them; all, hasResult, redo as above
  function approvalFlow({ targets, overrides, preview, all = null, hasResult = () => true, redo = false }) {
    const flow = stageFlow({ stages: [targets || []], overrides, previews: [preview], all, hasResult, redo });
    return flow && { step: flow.index === 0 ? 'first' : 'approve', done: flow.done, request: flow.request };
  }

  /* ---------- feedback per scene (WP56) ---------- */

  // A node with a param of kind `notes` and `source` (the explainer planner) lists scenes at that output; a node with a param of notes and
  // `items` (voice, scene) takes one item per scene when that input comes straight from one of the listed outputs (`lists`). The notes go by
  // scene id ({ s3: 'shorter', all: '...' }); a scene with a note is made again, the others come from the cache. The functions below are pure.

  // The groups of notes in a graph: [{ node, param, kind: 'script', followers: [{ node, param }] }]. `defOf(type)` gives the definition.
  function feedbackTargets(graph, defOf) {
    const out = [];
    // (a param of typed texts, `edits`, holds no notes: it is edited in the scene list of the node editor)
    const notesOf = (node) => (defOf(node.type)?.params || []).filter((param) => param.kind === 'notes' && !param.edits);
    for (const node of graph.nodes || []) {
      const param = notesOf(node).find((item) => item.source && !item.edits);
      if (!param) continue;
      const lists = new Set(param.lists || []);
      const followers = [];
      for (const edge of graph.edges || []) {
        if (edge.from.node !== node.id || !lists.has(edge.from.port)) continue;
        const next = (graph.nodes || []).find((item) => item.id === edge.to.node);
        const follower = next && notesOf(next).find((item) => item.items === edge.to.port);
        if (follower && !followers.some((item) => item.node.id === next.id)) followers.push({ node: next, param: follower });
      }
      out.push({ node, param, followers });
    }
    return out;
  }

  // The scenes of a script (JSON text of the planner): [{ id, title, narration }]; [] for a text that is not one.
  function feedbackScenes(text) {
    let script = null;
    try { script = JSON.parse(text); } catch (_) { return []; }
    const scenes = Array.isArray(script?.scenes) ? script.scenes : [];
    return scenes
      .filter((scene) => scene && typeof scene.id === 'string' && scene.id)
      .map((scene) => ({ id: scene.id, title: String(scene.on_screen?.title || scene.title || ''), narration: String(scene.narration || '') }));
  }

  // The notes that are sent for one node: the non-empty ones of the ids that exist (the scenes, and `all` where the param has it).
  function notesOfScenes(notes, ids, whole) {
    const out = {};
    if (!notes || typeof notes !== 'object' || Array.isArray(notes)) return out;
    for (const id of whole ? [...ids, 'all'] : ids) {
      if (typeof notes[id] === 'string' && notes[id].trim()) out[id] = notes[id].trim();
    }
    return out;
  }

  // The gallery of the results: every viewable leaf of every output in one flat row, in the order of the outputs. A leaf of an output with
  // several leaves carries its number in the label, so a tile and the large view name the same thing.
  function galleryItems(groups) {
    const out = [];
    for (const group of groups || []) {
      const leaves = (group && group.leaves) || [];
      leaves.forEach((leaf, index) => {
        out.push({ node: group.node, value: leaf, index, count: leaves.length, label: leaves.length > 1 ? `${group.label} ${index + 1}` : group.label });
      });
    }
    return out;
  }

  const RESULTS_VIEWS = ['list', 'gallery'];
  // The shape of the tile of a portrait film: width / height of the film, not narrower than 9:16; null for a landscape or square film
  // (or an unknown size), which keeps the tile of the view.
  function portraitRatio(width, height) {
    const w = Number(width);
    const h = Number(height);
    if (!(w > 0) || !(h > 0) || h < w * 1.1) return null;
    return Math.round(Math.max(9 / 16, w / h) * 10000) / 10000;
  }

  function resultsViewOf(stored) {
    return RESULTS_VIEWS.includes(stored) ? stored : 'list';
  }

  function createAppView({ host, callbacks }) {
    const cb = callbacks || {};
    let reg = null;
    let s = null; // state of the opened app
    let token = 0;

    const bar = el('header', { class: 'nv-appbar' });
    const backBtn = el('button', { type: 'button', class: 'nv-btn nv-back' }, icon('back', 15), el('span', { class: 'nv-btn-text' }));
    backBtn.addEventListener('click', () => cb.onBack && cb.onBack());
    const crumb = el('div', { class: 'nv-appbar-crumb' }, el('span', { class: 'nv-appbar-mark' }, icon('app', 14)), el('span', { class: 'nv-appbar-label' }));
    const editBtn = el('button', { type: 'button', class: 'nv-btn' }, icon('workflow', 14), el('span', { class: 'nv-btn-text' }));
    editBtn.addEventListener('click', () => s && cb.onEdit && cb.onEdit(s.id));
    const copyBtn = el('button', { type: 'button', class: 'nv-btn' }, icon('link', 14), el('span', { class: 'nv-btn-text' }));
    copyBtn.addEventListener('click', copyLink);
    // The same menu as in the other headers (costs, settings, help, language, sign-out).
    const accountMenu = global.OCShell ? global.OCShell.accountMenu({ variant: 'nodes' }) : null;
    bar.append(backBtn, crumb, el('div', { class: 'nv-topbar-spacer' }), copyBtn, editBtn);
    if (accountMenu) bar.append(accountMenu.element);
    const scroll = el('div', { class: 'nv-appscroll' });
    const wrap = el('div', { class: 'nv-appwrap' });
    scroll.append(wrap);
    host.append(bar, scroll);

    function labelBar() {
      backBtn.querySelector('.nv-btn-text').textContent = T('nodes.topbar.back');
      backBtn.title = T('nodes.topbar.backTitle');
      crumb.querySelector('.nv-appbar-label').textContent = T('nodes.app.viewLabel');
      editBtn.querySelector('.nv-btn-text').textContent = T('nodes.app.editWorkflow');
      editBtn.title = T('nodes.app.editWorkflowHint');
      copyBtn.querySelector('.nv-btn-text').textContent = T('nodes.app.copyLink');
    }
    labelBar();

    async function copyLink() {
      if (!s) return;
      const url = new URL(`#app=${enc(s.id)}`, `${global.location.origin}${global.location.pathname}`).href;
      const ok = await OCD.preview.copyText(url);
      // A private workflow: the link only works for others after it has been shared.
      const wf = s.workflow;
      const isPrivate = Boolean(global.OCAccess && global.OCAccess.isActive() && wf && wf.unowned === false && wf.shareMode === 'private');
      if (ok && isPrivate) ui.toast(T('nodes.app.linkCopiedPrivate'), { kind: 'warn', timeout: 8000 });
      else ui.toast(ok ? T('nodes.app.linkCopied') : T('nodes.preview.copyFailed'), { kind: ok ? undefined : 'warn' });
    }

    /* ---------- lifecycle ---------- */

    function stopTimers() {
      if (!s) return;
      clearTimeout(s.planTimer);
      clearInterval(s.ticker);
      s.ticker = null;
    }

    function closeEvents() {
      if (s && s.events) {
        s.events.close();
        s.events = null;
      }
    }

    function close() {
      for (const panel of s?.switchPanels || []) panel.dispose?.();
      token += 1;
      stopTimers();
      closeEvents();
      s = null;
      wrap.textContent = '';
    }

    function message(kind, text, actions = []) {
      wrap.textContent = '';
      const box = el('div', { class: `nv-appmsg is-${kind}` }, ui.icon(kind === 'error' ? 'warning' : 'app', 26), el('h2', { text }));
      const row = el('div', { class: 'nv-appmsg-actions' });
      for (const action of actions) {
        const button = el('button', { type: 'button', class: `nv-btn ${action.primary ? 'nv-btn-primary' : ''}`.trim(), text: action.label });
        button.addEventListener('click', action.onClick);
        row.append(button);
      }
      if (actions.length) box.append(row);
      wrap.append(box);
    }

    function showError(text) {
      close();
      message('error', text, [{ label: T('nodes.topbar.backTitle'), onClick: () => cb.onBack && cb.onBack() }]);
    }

    async function open(id, registry) {
      close();
      reg = registry || reg;
      labelBar();
      const mine = ++token;
      message('info', T('nodes.app.loading'));
      let payload;
      try {
        payload = await api.getWorkflow(id);
        // the files of the workflow give restored fields their previews; without them the fields still show their names
        payload.assets = await api.assets(id).then((answer) => (answer && Array.isArray(answer.assets) ? answer.assets : [])).catch(() => []);
      } catch (error) {
        if (mine !== token) return;
        message('error', error.status === 404 ? T('nodes.toast.notFound') : T('nodes.toast.loadFailed', { error: error.message }), [{ label: T('nodes.topbar.backTitle'), onClick: () => cb.onBack && cb.onBack() }]);
        return;
      }
      if (mine !== token) return;
      s = {
        id,
        workflow: payload.workflow,
        results: payload.results,
        assets: payload.assets || [],
        values: new Map(),
        fields: [],
        run: runLib.createRunState(),
        plan: null,
        plans: null, // an app with outputs marked for approval: { preview, all } instead of the one plan
        planError: null,
        planTimer: null,
        planToken: 0,
        ticker: null,
        starting: false,
        events: null,
        refs: null,
        sseBroken: false,
        cardSections: new Map(),
        switches: new Map() // the switches of an output (WP55): `${node}.${param}` -> { base, value }
      };
      if (payload.activeRun) s.run = { ...runLib.createRunState(), runId: typeof payload.activeRun === 'string' ? payload.activeRun : payload.activeRun.runId, active: true, status: 'running' };
      await restoreRun();
      if (!s || s.id !== id) return;
      build();
      openEvents();
      refreshPlan(0);
      if (s.run.active) startTicker();
    }

    function openEvents() {
      const id = s.id;
      s.events = api.openEvents(id, {
        onEvent: (event) => {
          if (!s || s.id !== id) return;
          dispatch(event);
        },
        onError: () => {
          if (s) s.sseBroken = true;
          checkAccess();
        },
        onOpen: () => {
          if (s && s.sseBroken) {
            s.sseBroken = false;
            reconcile();
          }
        }
      });
    }

    // The owner can take the sharing back at any time: the app then answers 404 and the stream must not linger.
    async function checkAccess() {
      if (!s || !global.OCAccess || !global.OCAccess.isActive()) return;
      const id = s.id;
      try {
        await api.getWorkflow(id);
      } catch (error) {
        if (error.status === 404 && s && s.id === id) {
          close();
          message('error', T('nodes.access.lost'), [{ label: T('nodes.topbar.backTitle'), onClick: () => cb.onBack && cb.onBack() }]);
        }
      }
    }

    async function restoreRun() {
      if (!s || !api.getRun) return;
      const current = s;
      try {
        let runId = current.run.runId;
        if (!runId && api.listRuns) runId = (await api.listRuns(current.id, 1)).runs?.[0]?.id;
        if (!runId) return;
        const record = await api.getRun(current.id, runId);
        if (s !== current || (s.run.runId && s.run.runId !== runId)) return;
        s.run = runLib.restoreRun(s.run, record);
      } catch (_) { /* retry on the next reconnect or results refresh */ }
    }

    async function reconcile() {
      if (!s) return;
      const id = s.id;
      try {
        const payload = await api.getWorkflow(id);
        if (!s || s.id !== id) return;
        s.results = payload.results;
        await restoreRun();
        if (!s || s.id !== id) return;
        renderStatus();
        if (!payload.activeRun && s.run.active) dispatch({ type: 'snapshot', activeRun: null });
        renderResults();
        renderRunButton();
      } catch (_) {
        /* the browser reconnects the stream on its own */
      }
    }

    /* ---------- definition helpers ---------- */

    function nodeOf(id) {
      return s.workflow.graph.nodes.find((node) => node.id === id) || null;
    }

    function titleOf(id) {
      const node = nodeOf(id);
      if (!node) return id;
      const def = reg.types.get(node.type);
      return node.title || (def ? ui.typeLabel(def) : node.type);
    }

    function appDef() {
      const app = s.workflow.app || {};
      return {
        enabled: app.enabled === true,
        title: app.title || s.workflow.name,
        description: app.description || '',
        inputs: Array.isArray(app.inputs) ? app.inputs : [],
        outputs: Array.isArray(app.outputs) ? app.outputs : []
      };
    }

    // The outputs that are shown first for approval, by stage (see stageFlow); none for an app that runs in one step.
    function approveStages() {
      return approvalStages(appDef().outputs, (id) => Boolean(nodeOf(id)));
    }

    // The labels of the outputs of one stage, in the order of the app.
    function stageLabels(stages, index) {
      const marked = new Set(stages[index] || []);
      return appDef().outputs.filter((entry) => marked.has(entry.node)).map((entry) => entry.label || titleOf(entry.node));
    }

    // What the person is told while a stage stands for approval: the hints of its outputs (workflow.app.outputs[].hint, for example
    // "make the song at Suno and upload it"), one after the other; empty when they have none.
    function stageHint(stages, index) {
      const marked = new Set(stages[index] || []);
      return appDef()
        .outputs.filter((entry) => marked.has(entry.node) && typeof entry.hint === 'string' && entry.hint.trim())
        .map((entry) => entry.hint.trim())
        .join(' ');
    }

    const hasResult = (nodeId) => Boolean(outputValue(nodeId));

    // The step that is due now according to the plans of the last refresh and the results shown; null for an app that runs in one
    // step, and until its plans are there. (Only the step is read here: the request needs the form values, see startRun.)
    function currentFlow() {
      const stages = approveStages();
      if (!stages.length || !s.plans) return null;
      return stageFlow({ stages, previews: s.plans.previews, all: s.plans.all, hasResult, ready: approvalReady });
    }

    // The plans that say which step is due (stageFlow): the plan of every stage, not forced, and the plan of everything, asked at once. `overridesOf(step)`
    // gives the form values of a step (the switches of an approval count only after it, WP55).
    async function askPlans(id, stages, overridesOf) {
      const plans = await Promise.all([...stages.map((targets, index) => api.plan(id, previewRequest({ targets, overrides: overridesOf(index) }))), api.plan(id, { mode: 'all', force: false, overrides: overridesOf(stages.length) })]);
      return { previews: plans.slice(0, stages.length), all: plans[stages.length] };
    }

    function storageKey() {
      return `${LS_PREFIX}${s.id}`;
    }

    function readStored() {
      try {
        const parsed = JSON.parse(lsGet(storageKey()) || '{}');
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
      } catch (_) {
        return {};
      }
    }

    function writeStored() {
      const out = {};
      for (const field of s.fields) {
        const value = s.values.get(field.key);
        if (!isAssetKind(field.param.kind) || field.touched || (Array.isArray(value) ? value.length : value)) out[field.key] = value;
        if (field.marks) out[field.marks.key] = s.values.get(field.marks.key);
      }
      out._switches = Object.fromEntries(s.switches);
      out._texts = s.texts || readStored()._texts || {};
      out._feedback = s.feedback || readStored()._feedback || {};
      lsSet(storageKey(), JSON.stringify(out));
    }

    /* ---------- build ---------- */

    function build() {
      const app = appDef();
      wrap.textContent = '';
      const usable = app.enabled && app.inputs.length && app.outputs.length;
      if (!usable) {
        message('info', app.enabled ? T('nodes.app.incompleteView') : T('nodes.app.disabledView'), [{ label: T('nodes.app.editWorkflow'), primary: true, onClick: () => cb.onEdit && cb.onEdit(s.id) }]);
        return;
      }
      const stored = readStored();
      const previous = s.values;
      s.values = new Map();
      s.fields = [];

      const grid = el('div', { class: 'nv-appgrid' });
      const formCard = el('section', { class: 'nv-appcard nv-appform', 'aria-label': app.title });
      formCard.append(el('h1', { class: 'nv-apptitle', text: app.title }));
      if (app.description) formCard.append(el('p', { class: 'nv-appdesc', text: app.description }));
      const studio = isStudio() ? el('div', { class: 'nv-studio-setup' }) : null;
      if (studio) formCard.append(studio);
      const fieldsBox = el('div', { class: 'nv-appfields' });
      formCard.append(fieldsBox);

      for (const entry of app.inputs) buildField(entry, fieldsBox, previous, stored);
      if (!s.fields.length) fieldsBox.append(el('div', { class: 'nv-hint', text: T('nodes.app.noFields') }));

      const actions = el('div', { class: 'nv-appactions' });
      // Only with outputs marked for approval: which step it is, and the way back to the step that stands for approval
      const stepLine = el('div', { class: 'nv-appstep', role: 'status' });
      const runBtn = el('button', { type: 'button', class: 'nv-btn nv-btn-primary nv-apprun' }, icon('play', 13), el('span', { class: 'nv-apprun-label' }));
      runBtn.addEventListener('click', () => startRun());
      const cancelBtn = el('button', { type: 'button', class: 'nv-btn nv-appcancel hidden' }, icon('stop', 12), el('span', { text: T('nodes.run.cancel') }));
      cancelBtn.addEventListener('click', cancelRun);
      const hint = el('div', { class: 'nv-apphint', role: 'status' });
      const redoBtn = el('button', { type: 'button', class: 'nv-btn nv-btn-sm nv-appredo hidden' }, icon('refresh', 13), el('span', { text: T('nodes.app.approveRedo', { step: 1 }) }));
      redoBtn.addEventListener('click', () => startRun({ redo: true }));
      const replanBtn = el('button', { type: 'button', class: 'nv-btn nv-btn-sm nv-appreplan hidden', text: T('nodes.app.replan') });
      replanBtn.addEventListener('click', () => startRun({ replan: true }));
      const resumeBox = el('div', { class: 'nv-appresume', role: 'status' });
      actions.append(stepLine, el('div', { class: 'nv-appactions-row' }, runBtn, cancelBtn), hint, resumeBox, replanBtn, redoBtn);
      formCard.append(actions);
      const statusBox = el('div', { class: 'nv-appstatus hidden', role: 'status' });
      formCard.append(statusBox);

      const results = el('section', { class: 'nv-appresults', 'aria-label': T('nodes.app.results') });
      const resultsHead = el('div', { class: 'nv-appresults-head' });
      const outputsBox = el('div', { class: 'nv-appoutputs' });
      results.append(resultsHead, outputsBox);

      grid.append(formCard, results);
      wrap.append(grid);
      s.refs = { studio, fieldsBox, runBtn, cancelBtn, hint, stepLine, redoBtn, replanBtn, resumeBox, statusBox, resultsHead, outputsBox };
      studioSetup();
      refreshVisibility();
      renderRunButton();
      renderStatus();
      renderResults();
    }

    function buildField(entry, container, previous, stored) {
      const node = nodeOf(entry.node);
      if (!node) return;
      const def = reg.types.get(node.type);
      const param = def && def.params.find((item) => item.id === entry.param);
      if (!param || param.internal) return;
      const connected = new Set(graphLib.incomingEdges(s.workflow.graph, node.id).map((edge) => edge.to.port));
      const ports = graphLib.portsFor(reg, node);
      const linked = ports.inputs.find((port) => port.param === param.id && connected.has(port.id));
      // An influencer may deliberately give no figure. Keep the exposed fallback field editable
      // so choosing none in the new selector still lets the person describe the figure here.
      const influencerFallback = linked && !linked.multiple && ['text', 'number'].includes(linked.type) &&
        graphLib.incomingEdges(s.workflow.graph, node.id).filter((edge) => edge.to.port === linked.id)
          .every((edge) => nodeOf(edge.from.node)?.type === 'input.influencer');
      if (linked && !influencerFallback) return; // driven by a connection
      const key = `${node.id}.${param.id}`;
      const effective = graphLib.effectiveParams(def, node);
      // what this browser kept, else what the last run used (app runs override the graph and leave it as it is), else the graph
      let initial = previous.has(key) ? previous.get(key) : stored[key] !== undefined ? stored[key] : restoredParam(s.results, node, param.id, effective[param.id]);
      if (isAssetKind(param.kind)) {
        if (previous.has(key)) initial = previous.get(key);
        else initial = stored[key] !== undefined ? stored[key] : restoredParam(s.results, node, param.id, effective[param.id]);
        if (param.kind === 'asset') initial = initial && !initial.missing ? initial : null;
        else initial = Array.isArray(initial) ? initial.filter((item) => item && !item.missing) : [];
      }
      if (isAssetKind(param.kind)) {
        // the files of the workflow fill in only what a restored value lacks for its preview: a value with more fields than the
        // last run used (the name of the upload, its date) would be another value, and the nodes after it would run again and cost
        const hydrate = (item) => {
          const found = item && s.assets.find((asset) => asset.assetId === item.assetId && (!item.sessionId || asset.sessionId === item.sessionId));
          if (!found) return item;
          const filled = { ...item };
          for (const field of ['type', 'sessionId', 'assetId', 'file', 'url']) if (filled[field] === undefined && found[field] !== undefined) filled[field] = found[field];
          return filled;
        };
        initial = Array.isArray(initial) ? initial.map(hydrate) : hydrate(initial);
      }
      s.values.set(key, initial);
      const field = { key, entry, node, def, param, connected, wrap: null, error: null, counter: null, touched: isAssetKind(param.kind) && (stored[key] === null || (Array.isArray(stored[key]) && !stored[key].length)) };
      // marks per file (WP55): their values live under the key of the param of marks
      field.marks = param.kind === 'assets' ? marksRefOf(entry.marks) : null;
      if (field.marks) {
        const kept = previous.has(field.marks.key) ? previous.get(field.marks.key) : stored[field.marks.key] !== undefined ? stored[field.marks.key] : restoredParam(s.results, field.marks.node, field.marks.param.id, field.marks.node.params[field.marks.param.id]);
        s.values.set(field.marks.key, kept && typeof kept === 'object' && !Array.isArray(kept) ? kept : {});
      }
      const widget = ui.paramWidget(param, initial, {
        node,
        compact: false,
        workflowId: s.id,
        onChange: (value, meta) => {
          field.touched = true;
          s.values.set(key, value);
          field.error = null;
          updateFieldMeta(field);
          refreshVisibility();
          if (!meta || meta.commit !== false) writeStored();
          schedulePlan();
        },
        uploadFile: (file, options) => api.upload(s.id, file, options).then((result) => result.value),
        ...(field.marks ? { itemExtra: (item) => markControl(field, item) } : {})
      });
      field.widget = widget;
      const batch = node.type === 'input.text_list' || node.type === 'input.media_list';
      const label = entry.label || (def.category === 'input' ? ui.typeLabel(def) : ui.paramLabel(param.id));
      field.label = label;
      const hint = param.kind === 'textarea' && node.type === 'input.text_list' ? T('nodes.app.listHint')
        : node.type === 'input.media_list' && param.id === 'assets' && node.params.kind === 'image' ? T('nodes.app.photoFormats') : ui.paramHint(def.type, param.id);
      const fieldEl = ui.field(label, widget.el, { hint, labelId: `app-field-${encodeURIComponent(s.id)}-${encodeURIComponent(key)}` });
      field.wrap = fieldEl;
      if (batch) {
        field.counter = el('div', { class: 'nv-batch-count' });
        fieldEl.append(field.counter);
      }
      field.errorEl = el('div', { class: 'nv-field-error hidden', role: 'alert' });
      fieldEl.append(field.errorEl);
      updateFieldMeta(field);
      container.append(fieldEl);
      s.fields.push(field);
    }

    // Batch counter and validation message of one field.
    function updateFieldMeta(field) {
      if (field.counter) {
        const value = s.values.get(field.key);
        const count = field.node.type === 'input.text_list' ? countTextItems(value) : Array.isArray(value) ? value.length : 0;
        const limit = field.node.type === 'input.text_list' ? Math.min(MAX_LIST_ITEMS, Number(field.node.params.max) || MAX_LIST_ITEMS) : MAX_LIST_ITEMS;
        field.counter.textContent = count > limit ? T('nodes.app.batchTruncated', { count, max: limit }) : T('nodes.app.batchCount', { count });
        field.counter.classList.toggle('is-warn', count > limit || count === 0);
      }
      field.errorEl.textContent = field.error || '';
      field.errorEl.classList.toggle('hidden', !field.error);
      field.wrap.classList.toggle('has-error', Boolean(field.error));
    }

    // showIf conditions of exposed params depend on the current form values of the same node.
    function virtualNode(field) {
      return virtualNodeOf(field.node);
    }

    function virtualNodeOf(node) {
      const params = { ...node.params };
      for (const other of s.fields) if (other.node.id === node.id) params[other.param.id] = s.values.get(other.key);
      return { ...node, params };
    }

    function refreshVisibility() {
      for (const field of s.fields) {
        field.visible = graphLib.isVisible(field.param.showIf, virtualNode(field), field.def, field.connected);
        field.wrap.classList.toggle('hidden', !field.visible);
        // the marks of the files follow the showIf of their param (the photos of the event video: only when they are animated by AI)
        if (field.marks) {
          const marks = field.marks;
          const connected = new Set(graphLib.incomingEdges(s.workflow.graph, marks.node.id).map((edge) => edge.to.port));
          field.marksVisible = graphLib.isVisible(marks.param.showIf, virtualNodeOf(marks.node), marks.def, connected);
          field.wrap.classList.toggle('has-marks', field.marksVisible);
        }
      }
    }

    /* ---------- marks per file and switches per item (WP55) ---------- */

    // { node, def, param, key } of a reference { node, param } to a param of marks, or null.
    function marksRefOf(ref) {
      if (!ref || typeof ref.node !== 'string' || typeof ref.param !== 'string') return null;
      const node = nodeOf(ref.node);
      const def = node && reg.types.get(node.type);
      const param = def && def.params.find((item) => item.id === ref.param && item.kind === 'marks');
      return param ? { node, def, param, key: `${node.id}.${param.id}` } : null;
    }

    // The choice of the mark of one file: the options of the param of marks (the first is no mark).
    function markControl(field, item) {
      const { param, key } = field.marks;
      const id = item && typeof item.assetId === 'string' ? item.assetId : null;
      if (!id) return null;
      const marks = s.values.get(key) || {};
      const select = el('select', { class: 'nv-input nv-select nv-asset-mark', 'aria-label': T('nodes.app.markLabel', { item: item.file || id }) });
      for (const option of param.options) select.append(el('option', { value: option, text: ui.optionLabelOf(param, option) }));
      const current = param.options.slice(1).includes(marks[id]) ? marks[id] : param.options[0];
      select.value = current;
      select.dataset.mark = current;
      select.addEventListener('click', (event) => event.stopPropagation());
      select.addEventListener('change', () => {
        const next = { ...(s.values.get(key) || {}) };
        if (select.value === param.options[0]) delete next[id];
        else next[id] = select.value;
        select.dataset.mark = select.value;
        s.values.set(key, next);
        writeStored();
        schedulePlan();
      });
      return select;
    }

    // The outputs with switches, each with the index of its stage of approval (the switches count for the steps after it).
    function switchOutputs() {
      const stages = approveStages();
      const out = [];
      for (const entry of appDef().outputs) {
        const ref = entry && marksRefOf(entry.switches);
        const stage = stages.findIndex((ids) => ids.includes(entry.node));
        if (ref && ref.param.source && stage >= 0) out.push({ entry, ref, stage });
      }
      return out;
    }

    // The items of the switches of one output: the result of their node at the output its param names (`source`), or null.
    function switchesPayloadOf(ref) {
      const result = s.results && s.results.nodes && s.results.nodes[ref.node.id];
      if (!result || !result.selected) return null;
      const entry = (result.history || []).find((item) => item.id === result.selected.entry);
      const variant = entry && ((entry.variants || [])[result.selected.variant || 0] || (entry.variants || [])[0]);
      const value = variant && variant[ref.param.source];
      return value && value.type === 'text' ? switchPayload(value.value) : null;
    }

    // The state of the switches of one output: kept while the result they are about is the same (`base`), else read from the result shown.
    function switchState(ref, payload) {
      const kept = s.switches.get(ref.key) || (payload.base !== null ? readStored()._switches?.[ref.key] : null);
      if (kept && kept.base === payload.base) {
        s.switches.set(ref.key, kept);
        return kept;
      }
      const state = { base: payload.base, value: switchesFromItems(payload.items) };
      s.switches.set(ref.key, state);
      if (kept) writeStored();
      return state;
    }

    // The panel of the switches under an output: a switch per item with its picture, the items that cannot be switched on with the reason, and the
    // Number of items on with their price; an older result without switches shows a refresh hint. `editable` is false while a run is active or the stage of the output is not done yet.
    function switchPanel(item) {
      const payload = switchesPayloadOf(item.ref);
      if (!payload || !payload.items.length) {
        const result = s.results && s.results.nodes && s.results.nodes[item.ref.node.id];
        const motion = virtualNodeOf(item.ref.node).params.photo_motion;
        const entry = result && result.selected && (result.history || []).find((value) => value.id === result.selected.entry);
        const variant = entry && (entry.variants || [])[result.selected.variant || 0];
        let hasPhotos = true;
        try {
          const shots = JSON.parse(variant?.shots?.value).shots;
          if (Array.isArray(shots)) hasPhotos = shots.some((shot) => String(shot.kind).startsWith('photo'));
        } catch (_) { /* an older result may not have a shots payload */ }
        return result && result.selected && motion === 'ai' && hasPhotos ? { el: el('p', { class: 'nv-hint', text: T('nodes.app.switchesRefresh') }), paint() {}, lock() {} } : null;
      }
      const panel = el('section', { class: 'nv-appswitches', 'aria-label': ui.paramLabel(item.ref.param.id) });
      const head = el('div', { class: 'nv-appswitches-head' }, el('h4', { class: 'nv-appswitches-title', text: ui.paramLabel(item.ref.param.id) }));
      const sum = el('span', { class: 'nv-appswitches-sum', role: 'status' });
      head.append(sum);
      const grid = el('div', { class: 'nv-appswitches-grid' });
      panel.append(head, el('p', { class: 'nv-hint', text: T('nodes.app.switchesHint') }), grid);
      const marks = marksParamOf(item.ref);
      const buttons = [];
      // the switches may change or not (a run, a stage not done yet): only the buttons follow
      const lock = () => {
        const editable = switchesEditable(item.stage);
        panel.classList.toggle('is-locked', !editable);
        for (const { button, entry } of buttons) button.disabled = !editable || Boolean(entry.locked);
      };
      const paint = () => {
        const state = switchState(item.ref, payload);
        const view = switchView(payload, state.value);
        grid.textContent = '';
        buttons.length = 0;
        for (const entry of view.items) {
          const cell = el('div', { class: `nv-appswitch${entry.on ? ' is-on' : ''}${entry.locked ? ' is-locked' : ''}` });
          // a small picture that loads when it is seen (a film may have 50 photos)
          if (entry.value && OCD.preview.isMedia(entry.value)) cell.append(el('div', { class: 'nv-appswitch-thumb' }, OCD.preview.thumb(entry.value, { cover: true })));
          const button = el('button', { type: 'button', class: `nv-switch${entry.on ? ' is-on' : ''}`, role: 'switch', 'aria-checked': entry.on ? 'true' : 'false', 'aria-label': T('nodes.app.switchItem', { item: entry.label || '' }) }, el('span', { class: 'nv-switch-knob' }));
          button.addEventListener('click', () => {
            if (!switchesEditable(item.stage) || entry.locked) return;
            state.value = toggleSwitch(state.value, entry, !entry.on);
            writeStored();
            paint();
            schedulePlan();
          });
          buttons.push({ button, entry });
          cell.append(el('div', { class: 'nv-appswitch-row' }, el('span', { class: 'nv-appswitch-name', text: entry.label || '' }), button));
          // the reason of a locked item: its own (`why`, a text of the page for it) or its mark
          const why = entry.locked && typeof entry.why === 'string' && /^[a-z]+$/.test(entry.why) && ui.tr(`nodes.app.switchLocked.${entry.why}`, '') ? T(`nodes.app.switchLocked.${entry.why}`) : null;
          if (why) cell.append(el('div', { class: 'nv-appswitch-note', text: why }));
          else if (entry.locked) cell.append(el('div', { class: 'nv-appswitch-note', text: T('nodes.app.switchLocked', { mark: marks && entry.mark ? ui.optionLabelOf(marks, entry.mark) : '' }) }));
          else if (entry.mark && marks) cell.append(el('div', { class: 'nv-appswitch-note', text: ui.optionLabelOf(marks, entry.mark) }));
          if (entry.textWarning) cell.append(el('div', { class: 'nv-appswitch-note', text: T('nodes.app.switchTextWarning') }));
          grid.append(cell);
        }
        // the wording of the param where it has one (the AI clips of the event video), else the generic one
        const id = item.ref.param.id;
        const words = (key, vars) => (ui.tr(`${key}.${id}`, '') ? T(`${key}.${id}`, vars) : T(key, vars));
        sum.textContent = view.usd === null ? words('nodes.app.switchesCount', { count: view.count }) : words('nodes.app.switchesSum', { count: view.count, usd: view.usd.toFixed(2) });
        lock();
      };
      paint();
      return { el: panel, paint, lock };
    }

    // The param of marks of the form whose marks the items show (the input of the app with marks on the same node), or null.
    function marksParamOf(ref) {
      for (const entry of appDef().inputs) {
        const marks = entry && marksRefOf(entry.marks);
        if (marks && marks.node.id === ref.node.id) return marks.param;
      }
      return null;
    }

    // Switches may change once their stage is done (it stands for approval, or everything is done) and no run is active.
    function switchesEditable(stage) {
      if (!s || s.run.active || s.starting) return false;
      const flow = currentFlow();
      return Boolean(flow) && (flow.done || flow.index > stage);
    }

    function eventTextTargets() {
      const targets = [];
      const stages = approveStages();
      const graph = s.workflow.graph;
      for (const node of graph.nodes.filter((item) => item.type === 'event_video.plan')) {
        const reaches = (id, seen = new Set()) => {
          if (id === node.id) return true;
          if (seen.has(id)) return false;
          seen.add(id);
          return graph.edges.some((edge) => edge.to.node === id && reaches(edge.from.node, seen));
        };
        const stage = stages.findIndex((ids) => ids.some((id) => reaches(id)));
        if (stage < 0) continue;
        for (const edge of graph.edges.filter((item) => item.from.node === node.id && item.from.port === 'graphics' && item.to.port === 'graphics')) {
          const render = nodeOf(edge.to.node);
          if (render?.type === 'event_video.render') targets.push({ node, render, stage, output: stages[stage].find((id) => reaches(id)) });
        }
      }
      return targets;
    }

    function textState(target) {
      const result = s.results?.nodes?.[target.node.id];
      const entry = result?.history?.find((item) => item.id === result.selected?.entry);
      const variant = entry?.variants?.[result.selected?.variant || 0];
      try {
        const fields = eventTextFields(JSON.parse(variant.graphics.value));
        const base = JSON.stringify(fields.map(({ path, value }) => [path, value]));
        const plan = switchPayload(variant.ai_switches?.value)?.base || entry.id;
        if (!s.texts) s.texts = readStored()._texts || {};
        let state = s.texts[target.render.id];
        if (!state) {
          let restored = null;
          try { restored = JSON.parse(restoredParam(s.results, target.render, 'text_overrides', target.render.params.text_overrides) || 'null'); } catch (_) { /* no saved corrections */ }
          state = { plan, base, values: restored?.base === base && (!restored.plan || restored.plan === plan) ? restored.values : {} };
        }
        if (state.plan !== plan || state.base !== base) state = { plan, base, values: {} };
        s.texts[target.render.id] = state;
        return { state, fields };
      } catch (_) { return null; }
    }

    function cardPreviewPanel(target, data) {
      const current = s;
      const box = el('div', { class: 'nv-cardpreview' });
      const controls = el('div', { class: 'nv-cardpreview-controls', role: 'group', 'aria-label': T('nodes.app.cardPreview') });
      const status = el('p', { class: 'nv-hint', role: 'status', 'aria-live': 'polite' });
      const grid = el('div', { class: 'nv-cardpreview-grid' });
      const sections = ['title', 'endcard'].filter((key) => data.fields.some((field) => field.path.startsWith(`${key}.`)));
      const savedSection = current.cardSections.get(target.render.id);
      let section = sections.includes(savedSection) ? savedSection : sections.includes('endcard') ? 'endcard' : sections[0];
      let previews = [], timer = null, revision = 0, disposed = false;
      const buttons = [];
      const show = () => {
        grid.textContent = '';
        for (const { key, button } of buttons) button.setAttribute('aria-pressed', String(key === section));
        for (const item of previews) {
          if (!item[section]) continue;
          const frame = el('iframe', { sandbox: '', title: `${T(`nodes.app.text.${section}`)} ${item.format}`, referrerpolicy: 'no-referrer', tabindex: '-1' });
          frame.srcdoc = item[section];
          frame.style.aspectRatio = `${item.width} / ${item.height}`;
          grid.append(el('figure', {}, el('figcaption', { text: item.format }), frame));
        }
      };
      for (const key of sections) {
        const button = el('button', { type: 'button', class: 'nv-btn nv-btn-sm', text: T(`nodes.app.text.${key}`), 'aria-pressed': String(key === section) });
        button.addEventListener('click', () => { section = key; current.cardSections.set(target.render.id, key); show(); });
        buttons.push({ key, button });
        controls.append(button);
      }
      const schedule = (delay = 400) => {
        clearTimeout(timer);
        const request = ++revision;
        previews = [];
        show();
        const invalid = data.fields.some((field) => eventTextError(field, data.fields, data.state.values));
        status.textContent = T(!sections.length ? 'nodes.app.cardPreviewEmpty' : invalid ? 'nodes.app.cardPreviewInvalid' : 'nodes.app.cardPreviewLoading');
        box.setAttribute('aria-busy', String(!invalid && sections.length > 0));
        if (invalid || !sections.length) return;
        timer = setTimeout(async () => {
          if (disposed || s !== current) return;
          try {
            const result = await api.cardPreview(current.id, target.render.id, JSON.stringify({ plan: data.state.plan, base: data.state.base, values: data.state.values }));
            if (disposed || s !== current || request !== revision) return;
            // fonts and logo come once per answer; each document has a slot for them (lib/event-video/card-preview.js)
            const fill = (doc) => (doc && result.slots ? doc.replace(result.slots.fonts, () => result.fonts || '').replace(result.slots.logo, () => result.logo || '') : doc);
            previews = result.previews.map((item) => ({ ...item, title: fill(item.title), endcard: fill(item.endcard) }));
            show();
            status.textContent = T('nodes.app.cardPreviewHint');
          } catch (_) {
            if (disposed || s !== current || request !== revision) return;
            status.textContent = T('nodes.app.cardPreviewError');
          }
          box.setAttribute('aria-busy', 'false');
        }, delay);
      };
      const retry = el('button', { type: 'button', class: 'nv-btn nv-btn-sm', text: T('nodes.app.cardPreviewRefresh') });
      retry.addEventListener('click', () => schedule(0));
      controls.append(retry);
      box.append(el('h4', { text: T('nodes.app.cardPreview') }), controls, status, grid);
      schedule(0);
      return { el: box, schedule, dispose: () => { disposed = true; ++revision; clearTimeout(timer); } };
    }

    function textPanel(target) {
      const data = textState(target);
      if (!data) return null;
      const panel = el('section', { class: 'nv-apptexts' }, el('h4', { text: T('nodes.app.editTexts') }), el('p', { class: 'nv-hint', text: T('nodes.app.editTextsHint') }));
      const preview = cardPreviewPanel(target, data);
      const inputs = [];
      const checks = [];
      const validate = () => checks.forEach(({ field, input, error }) => {
        const reason = eventTextError(field, data.fields, data.state.values);
        input.setAttribute('aria-invalid', reason ? 'true' : 'false');
        error.textContent = !reason ? '' : reason === 'long' ? T('nodes.app.textTooLong', { max: field.max }) : reason === 'group' ? T('nodes.app.lowerThirdEmpty') : T('nodes.app.textInvalid');
      });
      for (const field of data.fields) {
        const index = field.path.split('.').length === 3 ? ` ${Number(field.path.split('.')[1]) + 1}` : '';
        const label = `${T(`nodes.app.text.${field.label}`)}${index} · ${T(`nodes.app.text.${field.key}`)}`;
        const input = el('input', { type: 'text', class: 'nv-input', 'aria-label': label });
        input.value = data.state.values[field.path] ?? field.value;
        const error = el('span', { class: 'nv-hint', role: 'status' });
        input.addEventListener('input', () => {
          if (!switchesEditable(target.stage)) return;
          if (input.value === field.value) delete data.state.values[field.path];
          else data.state.values[field.path] = input.value;
          validate();
          preview.schedule();
          writeStored();
          schedulePlan();
        });
        checks.push({ field, input, error });
        inputs.push(input);
        panel.append(el('label', {}, el('span', { text: label }), input, error));
      }
      panel.append(preview.el);
      validate();
      const lock = () => { for (const input of inputs) input.disabled = !switchesEditable(target.stage); };
      lock();
      return { el: panel, lock, dispose: preview.dispose };
    }

    /* ---------- feedback per scene (WP56) ---------- */

    function feedbackGroups() {
      return feedbackTargets(s.workflow.graph, (type) => reg.types.get(type));
    }

    // The script the planner made last (its output `source`), or null.
    function feedbackScript(group) {
      const result = s.results?.nodes?.[group.node.id];
      const entry = result?.history?.find((item) => item.id === result.selected?.entry);
      const variant = entry?.variants?.[result.selected?.variant || 0];
      const text = variant?.[group.param.source]?.value;
      return typeof text === 'string' ? text : null;
    }

    // The notes of one node as the form holds them: kept in the browser, else those of its last run, else its saved param.
    function feedbackNotes(node, param) {
      if (!s.feedback) s.feedback = readStored()._feedback || {};
      if (!s.feedback[node.id]) {
        const restored = restoredParam(s.results, node, param.id, node.params[param.id]);
        s.feedback[node.id] = restored && typeof restored === 'object' && !Array.isArray(restored) ? { ...restored } : {};
      }
      return s.feedback[node.id];
    }

    function feedbackPanel(group) {
      const scenes = feedbackScenes(feedbackScript(group));
      if (!scenes.length) return null;
      const panel = el('section', { class: 'nv-appfeedback' }, el('h4', { text: T('nodes.app.feedback') }), el('p', { class: 'nv-hint', text: T('nodes.app.feedbackHint') }));
      const columns = [{ node: group.node, param: group.param, label: T('nodes.app.feedbackScript') }, ...group.followers.map((item) => ({
        ...item,
        label: item.node.type === 'explainer.voice' ? T('nodes.app.feedbackVoice') : item.node.type === 'explainer.scene' ? T('nodes.app.feedbackPicture') : titleOf(item.node.id)
      }))];
      const inputs = [];
      const area = (column, id, label, onChange) => {
        const notes = feedbackNotes(column.node, column.param);
        const input = el('textarea', { class: 'nv-input nv-textarea', rows: 2, 'aria-label': label, placeholder: column.label });
        input.value = notes[id] || '';
        input.addEventListener('input', () => {
          if (s.run.active || s.starting) return;
          if (input.value.trim()) notes[id] = input.value;
          else delete notes[id];
          onChange();
          writeStored();
          schedulePlan();
        });
        inputs.push(input);
        return el('label', {}, el('span', { text: column.label }), input);
      };
      if (group.param.whole) {
        panel.append(el('div', { class: 'nv-appfeedback-whole' }, area({ ...columns[0], label: T('nodes.app.feedbackWhole') }, 'all', T('nodes.app.feedbackWhole'), () => {})));
      }
      scenes.forEach((scene, index) => {
        const badge = el('span', { class: 'nv-badge is-redo', text: T('nodes.app.feedbackRedo') });
        const mark = () => {
          badge.hidden = !columns.some((column) => (feedbackNotes(column.node, column.param)[scene.id] || '').trim());
        };
        const head = el('div', { class: 'nv-appfeedback-head' }, el('strong', { text: `${index + 1}. ${scene.title || scene.id}` }), badge);
        const box = el('div', { class: 'nv-appfeedback-scene', dataset: { scene: scene.id } }, head);
        if (scene.narration) box.append(el('p', { class: 'nv-appfeedback-text', text: scene.narration }));
        const fields = el('div', { class: 'nv-appfeedback-fields' });
        for (const column of columns) fields.append(area(column, scene.id, `${scene.id} · ${column.label}`, mark));
        box.append(fields);
        mark();
        panel.append(box);
      });
      const clear = el('button', { type: 'button', class: 'nv-btn nv-btn-sm', text: T('nodes.app.feedbackClear') });
      clear.addEventListener('click', () => {
        if (s.run.active || s.starting) return;
        for (const column of columns) s.feedback[column.node.id] = {};
        writeStored();
        schedulePlan();
        renderResults();
      });
      panel.append(clear);
      const lock = () => { for (const input of [...inputs, clear]) input.disabled = Boolean(s.run.active || s.starting); };
      lock();
      return { el: panel, lock };
    }

    function replanTarget() {
      const order = s.plans?.previews?.[0]?.order || [];
      const nodes = s.workflow.graph.nodes.filter((node) => node.type === 'event_video.plan' && order.includes(node.id));
      return nodes.length === 1 ? nodes[0].id : null;
    }

    /* ---------- overrides, validation ---------- */

    // `step` (an app with approval steps, counted from 0): the switches of an output count only for the steps after its stage (WP55); without it, all.
    function buildOverrides(step = Infinity) {
      const overrides = {};
      const set = (nodeId, paramId, value) => {
        (overrides[nodeId] = overrides[nodeId] || {})[paramId] = value;
      };
      for (const field of s.fields) {
        if (!field.visible) continue;
        const value = s.values.get(field.key);
        // Do not clear persisted marks along with an untouched empty file field.
        const emptyAsset = isAssetKind(field.param.kind) && (value === null || (Array.isArray(value) && !value.length));
        if (field.marks && field.marksVisible && (!emptyAsset || field.touched)) {
          const marks = marksOfItems(s.values.get(field.marks.key), value, field.marks.param.options);
          set(field.marks.node.id, field.marks.param.id, marks);
        }
        if (value === undefined || (!field.touched && emptyAsset)) continue;
        set(field.node.id, field.param.id, value);
      }
      for (const item of switchOutputs()) {
        const payload = switchesPayloadOf(item.ref);
        const state = payload ? switchState(item.ref, payload) : null;
        if (item.stage < step && state && Object.keys(state.value).length) set(item.ref.node.id, item.ref.param.id, { ...state.value });
      }
      // the feedback per scene (WP56): only for the scenes of the script there is now, and nothing when there is no script yet
      for (const group of feedbackGroups()) {
        const ids = feedbackScenes(feedbackScript(group)).map((scene) => scene.id);
        if (!ids.length) continue;
        for (const item of [group, ...group.followers]) {
          const notes = notesOfScenes(feedbackNotes(item.node, item.param), ids, item.param.whole);
          if (Object.keys(notes).length || Object.keys(item.node.params[item.param.id] || {}).length) set(item.node.id, item.param.id, notes);
        }
      }
      for (const target of eventTextTargets()) {
        const data = textState(target);
        if (target.stage < step && data) set(target.render.id, 'text_overrides', Object.keys(data.state.values).length ? JSON.stringify({ plan: data.state.plan, base: data.state.base, values: data.state.values }) : '');
      }
      return overrides;
    }

    // Client side checks that give better messages than the plan issues; returns the first invalid field. `needed`: the ids of the
    // nodes the step that starts makes (an app with several stages of approval); a field of another node is not checked then (null:
    // every field is).
    function validateForm(needed = null) {
      let first = null;
      for (const field of s.fields) {
        field.error = null;
        if (field.visible && field.entry.optional !== true && (!needed || needed.has(field.node.id))) {
          const value = s.values.get(field.key);
          if (field.param.kind === 'asset' && (!value || value.missing)) field.error = T('nodes.app.needAsset');
          else if (field.param.kind === 'assets' && (!Array.isArray(value) || !value.length)) field.error = T('nodes.app.needAssets');
          else if (field.node.type === 'input.text_list' && countTextItems(value) === 0) field.error = T('nodes.app.needItems');
        }
        updateFieldMeta(field);
        if (field.error && !first) first = field;
      }
      return first;
    }

    // validateForm, and the first field that is not filled in comes into view. True when the form may start.
    function checkForm(needed = null) {
      const bad = validateForm(needed);
      if (bad) bad.wrap.scrollIntoView({ block: 'center', behavior: 'smooth' });
      return !bad;
    }

    /* ---------- plan (cost hint) ---------- */

    function schedulePlan() {
      clearTimeout(s.planTimer);
      s.planTimer = setTimeout(() => refreshPlan(0), PLAN_DELAY);
    }

    async function refreshPlan(delay = 0) {
      if (!s) return;
      clearTimeout(s.planTimer);
      const id = s.id;
      const mine = ++s.planToken;
      const run = async () => {
        if (!s || s.id !== id || mine !== s.planToken) return;
        try {
          const overrides = buildOverrides();
          const stages = approveStages();
          if (stages.length) {
            // outputs marked for approval: the plan of every stage and the plan of everything (what is left once the stages are done)
            const plans = await askPlans(id, stages, (step) => buildOverrides(step));
            if (!s || s.id !== id || mine !== s.planToken) return;
            s.plans = plans;
            s.plan = null;
          } else {
            const plan = await api.plan(id, { mode: 'all', overrides });
            if (!s || s.id !== id || mine !== s.planToken) return;
            s.plan = plan;
            s.plans = null;
          }
          s.planError = null;
        } catch (error) {
          if (!s || s.id !== id || mine !== s.planToken) return;
          s.plan = null;
          s.plans = null;
          s.planError = error;
        }
        renderRunButton();
      };
      if (delay) s.planTimer = setTimeout(run, delay);
      else await run();
    }

    // An issue about an empty field of the form (fieldOfIssue) names that field, since the person can fill it in here; any other issue has the wording
    // of the app ("ask the author of the workflow").
    function issueMessages(issues) {
      return (issues || [])
        .filter((issue) => issue.level === 'error')
        .map((issue) => {
          const field = fieldOfIssue(issue, s ? s.fields : []);
          if (field && (/(?:_EMPTY|_REQUIRED)$/.test(issue.code || '') || ['no_asset', 'missing_input'].includes(issue.code))) return { title: '', message: T('nodes.app.fieldEmpty', { field: field.label }) };
          return { title: issue.nodeId ? titleOf(issue.nodeId) : '', message: ui.issueText(issue, 'app') };
        });
    }

    // The words of the main button of an app with approval steps (step `index` of `count` stages and the last step): the first step,
    // a later one (it approves the stage before it), the last one. With one stage they are the words of the two steps of before.
    function stepButtonLabel(index, count) {
      if (index >= count) return T('nodes.app.approveFinish');
      if (index > 0) return T('nodes.app.stageNext', { step: index + 1 });
      return count > 1 ? T('nodes.app.stageStart', { step: 1, total: count + 1 }) : T('nodes.app.approveStart');
    }

    // The line above the button of an app with approval steps: which step it is and what it makes. While a stage stands for approval
    // and its outputs carry a hint (what to do before the next step, such as making the song and uploading it), the hint instead.
    function stepText(flow, stages) {
      const total = stages.length + 1;
      const step = flow.index + 1;
      const said = flow.index > 0 ? stageHint(stages, flow.index - 1) : '';
      if (said) return T('nodes.app.stepHint', { step, total, hint: said });
      if (flow.index === 0) return T('nodes.app.stepFirst', { total, outputs: stageLabels(stages, 0).join(', ') });
      if (flow.index < stages.length) return T('nodes.app.stepNext', { step, total, previous: stageLabels(stages, flow.index - 1).join(', '), outputs: stageLabels(stages, flow.index).join(', ') });
      return T('nodes.app.stepApprove', { step, total, outputs: stageLabels(stages, flow.index - 1).join(', ') });
    }

    function renderRunButton() {
      if (!s || !s.refs) return;
      const { runBtn, cancelBtn, hint, stepLine, redoBtn, replanBtn, resumeBox } = s.refs;
      const active = s.run.active || s.starting;
      // An app with outputs marked for approval runs in steps (stageFlow); flow is null for any other app. The plan shown is the one of
      // the step that is due: what is left to run, so the hint and the costs name only that.
      const stages = approveStages();
      const flow = currentFlow();
      for (const panel of s.switchPanels || []) panel.lock();
      const plan = flow ? (flow.index < stages.length && !flow.done ? s.plans.previews[flow.index] : s.plans.all) : s.plan;
      const summary = resumeSummary(plan);
      // only a run that did not end well (cancelled, failed, cut off by a restart) is continued; a step that ended and waits for its
      // approval, or a finished run with changed values, keeps its own label
      const resumable = !active && Boolean(s.run.runId) && ['cancelled', 'failed', 'interrupted'].includes(s.run.status) && summary.pending.length > 0;
      if (!active) s.resumeIntent = resumable;
      resumeBox.textContent = '';
      if (!active && resumable) {
        resumeBox.append(el('p', { text: T('nodes.app.resumeKept', { nodes: summary.kept.map(titleOf).join(', ') || T('nodes.app.noneKept') }) }), el('p', { text: T('nodes.app.resumePending', { nodes: summary.pending.map(titleOf).join(', ') }) }));
      }
      replanBtn.classList.toggle('hidden', active || !flow || flow.index !== 1 || flow.done || !replanTarget());
      const rerun = !active && (flow ? flow.done : allCached(plan));
      runBtn.disabled = active;
      const working = s.run.active || (s.starting && !s.asking);
      runBtn.classList.toggle('is-working', working);
      // (until the plans are there an app with marked outputs says "Start step 1": the first step is what a click would find first)
      const label = stages.length ? stepButtonLabel(flow ? flow.index : 0, stages.length) : T('nodes.app.run');
      runBtn.querySelector('.nv-apprun-label').textContent = working ? T('nodes.app.running') : rerun ? T('nodes.app.runAgain') : resumable ? T('nodes.app.resume') : label;
      cancelBtn.classList.toggle('hidden', !s.run.active);
      // "make step n again" while stage n stands for approval
      const redoable = !active && Boolean(flow) && !flow.done && flow.index > 0;
      redoBtn.classList.toggle('hidden', !redoable);
      if (redoable) redoBtn.querySelector('span').textContent = T('nodes.app.approveRedo', { step: flow.index });
      stepLine.textContent = '';
      hint.textContent = '';
      hint.className = 'nv-apphint';
      if (active) return;
      // Before a photo is selected, the studio already shows the upload target and key setup.
      if (s.refs.studio && s.fields.some(field => field.param.kind === 'asset' && !s.values.get(field.key))) return;
      if (flow && !flow.done) stepLine.textContent = stepText(flow, stages);
      if (s.planError) {
        const issues = issueMessages(s.planError.issues);
        hint.classList.add('is-warn');
        hint.append(icon('warning', 13), el('span', { text: issues.length ? `${issues[0].title ? `${issues[0].title}: ` : ''}${issues[0].message}` : s.planError.message }));
        return;
      }
      if (!plan) return;
      const info = runLib.describePlan(plan, titleOf);
      if (!info.valid) {
        const issues = issueMessages(plan.issues);
        hint.classList.add('is-warn');
        hint.append(icon('warning', 13), el('span', { text: issues.length ? `${issues[0].title ? `${issues[0].title}: ` : ''}${issues[0].message}` : T('nodes.run.invalid.body') }));
        return;
      }
      if (rerun) {
        hint.append(icon('check', 13), el('span', { text: T(flow ? 'nodes.app.upToDateSteps' : 'nodes.app.upToDate') }));
        return;
      }
      const gate = runLib.gateOf(info);
      if (gate) {
        hint.classList.add('is-warn');
        hint.append(icon('warning', 13), el('span', { text: gateText(gate) }));
        return;
      }
      if (!info.needsConfirm) {
        hint.append(icon('check', 13), el('span', { text: info.willRun ? T('nodes.app.hintFree', { count: info.willRun }) : T('nodes.app.upToDate') }));
        return;
      }
      const totals = info.totals;
      const amount = costText({ usd: totals.usd, credits: totals.credits }, { estimate: true });
      const parts = [info.paid.length === 1 ? T('nodes.app.hintPaidOne') : T('nodes.app.hintPaid', { count: info.paid.length })];
      if (amount) parts.push(amount);
      if (totals.unknownNodes) parts.push(T('nodes.run.confirm.unknownCount', { count: totals.unknownNodes }));
      hint.classList.add('is-paid');
      hint.append(el('span', { class: 'nv-badge is-paid', text: '$' }), el('span', { text: parts.join(' · ') }));
    }

    /* ---------- run ---------- */

    function issueList(issues) {
      const list = el('ul', { class: 'nv-confirm-list is-issues' });
      for (const issue of issues) {
        const item = el('li', {});
        if (issue.title) item.append(el('strong', { text: issue.title }), ': ');
        item.append(el('span', { text: issue.message }));
        list.append(item);
      }
      return list;
    }

    async function showIssues(issues) {
      await ui.dialog({
        title: T('nodes.run.invalid.title'),
        message: T('nodes.run.invalid.body'),
        body: issueList(issues),
        buttons: [{ label: T('nodes.common.close'), value: true, primary: true, cancel: true }]
      });
    }

    // Dollar amounts of the budget (participants) as the account menu shows them.
    const money = (value) => (global.OCAccess && global.OCAccess.formatUsd ? global.OCAccess.formatUsd(value) : `$${Number(value || 0).toFixed(2)}`);
    const accountRuleText = (error) => (global.OCAccess && global.OCAccess.accountRuleMessage ? global.OCAccess.accountRuleMessage(error) : null);
    const refreshBudget = () => {
      if (global.OCAccess && global.OCAccess.me().restricted) global.OCAccess.refreshMe().catch(() => {});
    };

    // The words for a participant's run that cannot start (budget used up or too small, nodes of a blocked feature).
    function gateText(gate) {
      if (gate.kind === 'blocked') return T('nodes.run.blocked.body');
      if (gate.kind === 'exhausted') return T('nodes.run.budget.exhausted');
      return T('nodes.run.budget.insufficient', { estimate: money(gate.budget.estimateUsd), remaining: money(Math.max(0, gate.budget.remainingUsd)) });
    }

    async function showGate(gate) {
      const body = el('div', { class: 'nv-confirm' });
      if (gate.kind === 'blocked') {
        const list = el('ul', { class: 'nv-confirm-list is-issues' });
        for (const nodeId of gate.nodeIds) list.append(el('li', {}, el('span', { text: titleOf(nodeId) })));
        body.append(list);
      }
      await ui.dialog({
        title: T(gate.kind === 'blocked' ? 'nodes.run.blocked.title' : 'nodes.run.budget.title'),
        message: gateText(gate),
        body,
        buttons: [{ label: T('nodes.common.close'), value: true, primary: true, cancel: true }]
      });
    }

    async function confirmPaid(info) {
      const body = el('div', { class: 'nv-confirm' });
      body.append(el('p', { class: 'nv-confirm-intro', text: T('nodes.run.confirm.intro') }));
      const list = el('ul', { class: 'nv-confirm-list' });
      for (const row of info.paid) {
        const item = el('li', {});
        item.append(el('span', { class: 'nv-confirm-name', text: row.title }));
        if (row.executions && row.executions > 1) item.append(el('span', { class: 'nv-confirm-times', text: `× ${row.executions}` }));
        const amount = row.unknown ? T('nodes.run.confirm.unknown') : costText({ usd: row.usd ?? undefined, credits: row.credits ?? undefined }, { estimate: true }) || T('nodes.run.confirm.unknown');
        item.append(el('span', { class: `nv-confirm-cost ${row.unknown ? 'is-unknown' : ''}`.trim(), text: amount }));
        list.append(item);
      }
      body.append(list);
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
      const budgetText = runLib.budgetLine(info, T, money);
      if (budgetText) body.append(el('p', { class: 'nv-confirm-budget', text: budgetText }));
      // the automatic approval (the same setting as in the node view): switched on here, later runs up to the amount start without this question
      const auto = runLib.autoApproveField(el, T, runLib.readAutoLimit(autoStorage()));
      body.append(auto.node);
      const accepted = await ui.dialog({
        title: T('nodes.run.confirm.title', { count: info.paid.length }),
        body,
        width: 480,
        focus: 'cancel',
        buttons: [
          { label: T('nodes.common.cancel'), value: false, cancel: true },
          { label: T('nodes.run.confirm.start'), value: true, primary: true, enter: false }
        ]
      });
      if (!accepted) return false;
      const limit = auto.read();
      if (limit === undefined) { ui.toast(T('nodes.run.auto.invalid'), { kind: 'error' }); return false; }
      const before = runLib.readAutoLimit(autoStorage());
      const after = runLib.writeAutoLimit(autoStorage(), limit);
      if (after !== before) ui.toast(after === null ? T('nodes.run.auto.off') : T('nodes.run.auto.on', { limit: money(after) }));
      return true;
    }

    // the browser storage of the automatic cost approval (null where there is none)
    function autoStorage() {
      try { return global.localStorage || null; } catch (_) { return null; }
    }

    // `redo`: "make step n again" of an app with outputs marked for approval (see stageFlow).
    async function startRun({ redo = false, replan = false } = {}) {
      if (!s || s.starting || s.run.active) return;
      const stages = approveStages();
      // The whole form is checked first, as always. An app with several stages of approval checks the fields of the step that starts
      // instead, once the plans have said which step that is (below): a song that only a later step needs does not stop the first one.
      const scoped = replan || stages.length > 1;
      if (!scoped && !checkForm()) return;
      const shown = currentFlow();
      if (!replan && !redo && eventTextTargets().some((target) => {
        if (!shown || (!shown.done && shown.index <= target.stage)) return false;
        const data = textState(target);
        return data && data.fields.some((field) => eventTextError(field, data.fields, data.state.values));
      })) { ui.toast(T('nodes.app.textInvalid'), { kind: 'warn' }); return; }
      const resumeIntent = !redo && !replan && s.resumeIntent;
      const id = s.id;
      s.starting = true;
      renderRunButton();
      try {
        const overrides = buildOverrides();
        // Unchanged inputs would be answered from the cache: "run again" forces fresh results. The cached state is
        // asked from the server right now (s.plan is debounced and may be stale after a quick edit). The same goes for the step of an
        // app with outputs marked for approval: it is decided from plans asked now, and the plan of the request that starts is what
        // the confirmation shows.
        let request;
        let planned = null;
        try {
          if (replan) {
            const nodeId = replanTarget();
            if (!nodeId || shown?.index !== 1 || shown.done) return;
            request = { mode: 'node', nodeIds: [nodeId], force: true, overrides: buildOverrides(0) };
            request.overrides[nodeId] = { ...request.overrides[nodeId], ai_choice: {} };
            planned = await api.plan(id, request);
            if (!s || s.id !== id) return;
            if (Object.entries(planned.nodes || {}).some(([key, node]) => key !== nodeId && node.status !== 'cached')) {
              ui.toast(T('nodes.app.replanChanged'), { kind: 'warn' });
              await refreshPlan(0);
              return;
            }
          } else if (stages.length) {
            const asked = await askPlans(id, stages, (step) => buildOverrides(step));
            if (!s || s.id !== id) return;
            const flow = stageFlow({ stages, overrides, stageOverrides: stages.map((_, step) => buildOverrides(step)), previews: asked.previews, all: asked.all, hasResult, ready: approvalReady, redo });
            // A later step makes more, and the last one the expensive part. If the button did not say so (a result came from another tab,
            // a field went back to an earlier value), nothing starts: the button and the results show how things stand now, and the next
            // click decides. The same for "make step n again" when another stage stands for approval now.
            const shownIndex = shown ? shown.index : 0;
            if ((!redo && shown && !shown.done && flow.done) || (redo ? flow.index !== Math.max(0, shownIndex - 1) : !flow.done && flow.index > shownIndex)) {
              s.plans = asked;
              s.plan = null;
              s.planError = null;
              return;
            }
            // the plan of the step that starts (a stage, or everything): its nodes are the ones whose fields have to be filled in
            const stepPlan = flow.index < stages.length ? asked.previews[flow.index] : asked.all;
            if (scoped && !checkForm(flow.request.mode === 'all' ? null : new Set((stepPlan && stepPlan.order) || []))) return;
            request = flow.request;
            // a request that is not forced is the one of a plan just asked (a stage, or everything); a forced one needs a plan of its own
            if (!request.force) planned = stepPlan;
          } else {
            const fresh = await api.plan(id, { mode: 'all', force: false, overrides });
            if (!s || s.id !== id) return;
            const force = allCached(fresh);
            if (resumeIntent && force) {
              s.plan = fresh;
              s.planError = null;
              return;
            }
            request = { mode: 'all', force, overrides };
          }
          if (!planned) planned = await api.plan(id, request);
        } catch (error) {
          if (error.issues) await showIssues(issueMessages(error.issues));
          else ui.toast(T('nodes.run.startFailed', { error: error.message }), { kind: 'error' });
          return;
        }
        const info = runLib.describePlan(planned, titleOf);
        if (!info.valid) {
          await showIssues(issueMessages(planned.issues));
          return;
        }
        const gate = runLib.gateOf(info);
        if (gate) {
          await showGate(gate);
          return;
        }
        const autoLimit = runLib.readAutoLimit(autoStorage());
        if (info.needsConfirm && runLib.autoApproves(info, autoLimit)) {
          // started without the question; a step above the person's amount stops the run and asks for a new limit
          request = { ...request, maxUsd: autoLimit, requireKnownPrices: false };
          ui.toast(T('nodes.run.auto.started', { amount: money(runLib.autoApprovalUsd(info)), limit: money(autoLimit) }), { timeout: 5000 });
        } else if (info.needsConfirm) {
          s.asking = true;
          renderRunButton();
          const confirmed = await confirmPaid(replan ? { ...info, followup: [] } : info);
          if (s) s.asking = false;
          if (!confirmed) return;
        }
        if (!s || s.id !== id) return;
        try {
          const started = await api.startRun(id, request);
          if (s && s.id === id && !s.run.active) {
            dispatch({ type: 'run_started', runId: started.runId, mode: request.mode, targets: planned.targets || [], plan: Object.fromEntries((planned.order || []).map((nodeId) => [nodeId, 'queued'])) });
          }
        } catch (error) {
          if (error.status === 409 && error.code === 'RUN_ACTIVE') ui.toast(T('nodes.run.alreadyRunning'), { kind: 'warn' });
          else if (error.status === 429) ui.toast(T('nodes.run.limit'), { kind: 'warn' });
          else if (accountRuleText(error)) {
            ui.toast(accountRuleText(error), { kind: 'warn' });
            refreshBudget();
          } else if (error.issues) await showIssues(issueMessages(error.issues));
          else ui.toast(T('nodes.run.startFailed', { error: error.message }), { kind: 'error' });
        }
      } finally {
        if (s) {
          s.starting = false;
          renderRunButton();
        }
      }
    }

    async function cancelRun() {
      if (!s || !s.run.active || !s.run.runId) return;
      const flight = runLib.inFlightNodes(s.run, (nodeId) => {
        const node = nodeOf(nodeId);
        const def = node && reg.types.get(node.type);
        return Boolean(def && def.paid);
      });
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
        const result = await api.cancelRun(s.id, s.run.runId);
        if (!result.ok) ui.toast(T('nodes.run.cancelGone'), { kind: 'warn' });
      } catch (error) {
        ui.toast(T('nodes.run.cancelFailed', { error: error.message }), { kind: 'error' });
      }
    }

    /* ---------- events ---------- */

    let resultsTimer = null;

    function dispatch(event) {
      if (!s) return;
      if (event.type === 'workflow_saved') {
        if (!s.run.active && event.rev > (s.workflow.rev || 0)) reloadDefinition();
        return;
      }
      // results deleted in the node view (another tab, another person): show what is left
      if (event.type === 'results_changed') {
        clearTimeout(resultsTimer);
        resultsTimer = setTimeout(refreshResults, 0);
        refreshPlan(0);
        return;
      }
      const wasActive = s.run.active;
      s.run = runLib.reduce(s.run, event);
      if (s.run.active && !s.ticker) startTicker();
      if (!s.run.active && s.ticker) {
        clearInterval(s.ticker);
        s.ticker = null;
      }
      renderStatus();
      renderRunButton();
      if (event.type === 'node_result' || event.type === 'run_finished' || (wasActive && !s.run.active) || s.run.resync) {
        clearTimeout(resultsTimer);
        resultsTimer = setTimeout(refreshResults, event.type === 'run_finished' ? 0 : 250);
      }
      if (event.type === 'run_finished' || (wasActive && !s.run.active)) {
        refreshPlan(0);
        refreshBudget();
      }
    }

    async function refreshResults() {
      if (!s) return;
      const id = s.id;
      try {
        const payload = await api.getWorkflow(id);
        if (!s || s.id !== id) return;
        s.results = payload.results;
        await restoreRun();
        if (!s || s.id !== id) return;
        renderResults();
        renderStatus();
        renderRunButton(); // the step that is due also depends on whether a result is there to show
        if (!s.run.active) refreshPlan(0);
      } catch (_) {
        /* the next event or reconnect refreshes again */
      }
    }

    // The builder saved a new version while the app is open: rebuild the form, keep the entered values.
    async function reloadDefinition() {
      if (!s) return;
      const id = s.id;
      try {
        const payload = await api.getWorkflow(id);
        if (!s || s.id !== id) return;
        s.workflow = payload.workflow;
        s.results = payload.results;
        build();
        refreshPlan(0);
      } catch (_) {
        /* keep the current form */
      }
    }

    function startTicker() {
      clearInterval(s.ticker);
      s.ticker = setInterval(() => {
        if (!s) return;
        const time = s.refs && s.refs.statusBox.querySelector('.nv-status-time');
        if (time && s.run.startedAt) time.textContent = runLib.formatDuration(Date.now() - s.run.startedAt);
      }, 1000);
    }

    /* ---------- status ---------- */

    // The step a partial run made, counted from 1: the highest stage whose outputs were all among its targets (a forced stage lists
    // what it needs as well); 1 when none was (a part started in the node view).
    function finishedStep(stages, targets) {
      const made = new Set(Array.isArray(targets) ? targets : []);
      let step = 1;
      stages.forEach((ids, index) => {
        if (ids.every((id) => made.has(id))) step = index + 1;
      });
      return step;
    }

    function nodeStatusRows() {
      const order = s.workflow.graph.nodes.slice().sort((a, b) => a.x - b.x || a.y - b.y);
      const rows = [];
      for (const node of order) {
        const info = s.run.nodes[node.id];
        if (!info) continue;
        rows.push({ node, info });
      }
      return rows;
    }

    // Approves a new spending limit for the run that waits (the question of the node view in short: one amount).
    async function approveLimit() {
      const run = s && s.run;
      if (!run || run.status !== 'awaiting_approval' || !run.approval) return;
      const required = run.approval.requiredUsd;
      const base = required == null ? Number(run.approval.maxUsd) || 0 : required;
      const suggested = Math.ceil((Math.max(base * 1.25, base + 0.1) - 1e-9) * 20) / 20;
      const answer = await ui.promptDialog({ title: T('nodes.run.resume'), label: T('nodes.run.maxUsd'), value: String(suggested), confirmLabel: T('nodes.run.resume'), maxLength: 12 });
      if (answer === null) return;
      const maxUsd = Number(String(answer).replace(',', '.'));
      if (!String(answer).trim() || !Number.isFinite(maxUsd) || maxUsd < 0) { ui.toast(T('nodes.run.invalidLimit'), { kind: 'error' }); return; }
      try { await api.resumeRun(s.id, run.runId, { maxUsd, requireKnownPrices: required != null }); }
      catch (error) { ui.toast((error && error.message) || T('nodes.run.invalidLimit'), { kind: 'error' }); }
    }

    // A run that waits for a new limit goes on without the person where the automatic approval covers it (the same rule as in the
    // node view): each wait is answered once; when the server refuses, the button stays.
    const autoAnswered = new Set();
    function autoResume() {
      const run = s && s.run;
      if (!run || run.status !== 'awaiting_approval' || !run.approval || !run.runId) return;
      const request = runLib.autoResumeRequest(run.approval, runLib.readAutoLimit(autoStorage()));
      const key = runLib.approvalKey(run.runId, run.approval);
      if (!request || autoAnswered.has(key)) return;
      autoAnswered.add(key);
      api.resumeRun(s.id, run.runId, request)
        .then(() => ui.toast(T('nodes.run.auto.resumed', { limit: money(request.maxUsd) }), { timeout: 5000 }))
        .catch(() => {});
    }

    function renderStatus() {
      if (!s || !s.refs) return;
      const box = s.refs.statusBox;
      const run = s.run;
      box.textContent = '';
      const awaiting = run.status === 'awaiting_approval';
      box.dataset.status = awaiting ? 'awaiting' : run.active ? 'running' : run.status;
      const hasRun = run.runId || run.active;
      box.classList.toggle('hidden', !hasRun);
      if (!hasRun) return;
      if (awaiting) autoResume();
      if (awaiting) {
        // The run stands still until a new spending limit is approved (a run with a limit: started in the node view or by an agent).
        // The app view says so and offers the approval; before, it looked like a run that works.
        const required = run.approval && run.approval.requiredUsd;
        const amount = required == null ? T('nodes.run.confirm.unknown') : `$${Number(required).toFixed(2)}`;
        const head = el('div', { class: 'nv-appstatus-head' });
        head.append(el('span', { class: 'nv-status-dot' }), el('span', { class: 'nv-appstatus-text', text: T('nodes.run.awaiting', { amount }) }));
        const approve = el('button', { type: 'button', class: 'nv-btn nv-btn-primary nv-run-resume', text: T('nodes.run.resume') });
        approve.addEventListener('click', () => approveLimit());
        box.append(head, el('div', { class: 'nv-appstatus-now', text: T('nodes.run.resumeIntro') }), approve);
        return;
      }
      const progress = runLib.progressOf(run);
      const head = el('div', { class: 'nv-appstatus-head' });
      head.append(el('span', { class: 'nv-status-dot' }));
      if (run.active || run.resync) {
        const current = runLib.activeNodeIds(run).map(titleOf);
        head.append(el('span', { class: 'nv-appstatus-text', text: T('nodes.app.statusRunning', { done: progress.done, total: progress.total || 1 }) }));
        head.append(el('span', { class: 'nv-status-time', text: run.startedAt ? runLib.formatDuration(Date.now() - run.startedAt) : '' }));
        box.append(head);
        const bar = el('div', { class: 'nv-appprogress', role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': String(progress.total || 1), 'aria-valuenow': String(progress.done) });
        bar.append(el('i', { style: `width:${Math.round((progress.total ? progress.done / progress.total : 0) * 100)}%` }));
        box.append(bar);
        if (current.length) box.append(el('div', { class: 'nv-appstatus-now', text: current.join(' · ') }));
        // a film that waits in the render queue (WP54): its place and the estimated wait, the server that starts, the part that is rendered
        for (const nodeId of runLib.activeNodeIds(run)) {
          const queue = run.nodes[nodeId] && run.nodes[nodeId].queue;
          const text = queue ? runLib.queueText(queue, T) : '';
          if (text) box.append(el('div', { class: 'nv-appstatus-queue', title: T('nodes.statusHint.renderQueue') }, icon('clock', 13), el('span', { text: current.length > 1 ? `${titleOf(nodeId)}: ${text}` : text })));
        }
      } else {
        const failed = Object.entries(run.nodes).filter(([, info]) => info.status === 'error');
        // a run of the marked outputs of one stage alone is only one of the steps: it says which
        const stages = approveStages();
        const stepDone = stages.length > 0 && Boolean(run.mode) && run.mode !== 'all' ? finishedStep(stages, run.targets) : 0;
        const text = run.status === 'completed' ? (stepDone ? T('nodes.app.statusStepDone', { step: stepDone }) : T('nodes.app.statusDone')) : run.status === 'cancelled' ? T('nodes.run.result.cancelled') : run.status === 'interrupted' ? T('nodes.run.result.interrupted') : run.status === 'failed' ? T('nodes.app.statusFailed') : T('nodes.run.result.finished');
        head.append(el('span', { class: 'nv-appstatus-text', text }));
        if (run.startedAt && run.finishedAt) head.append(el('span', { class: 'nv-status-time', text: runLib.formatDuration(run.finishedAt - run.startedAt) }));
        const cost = costText(run.cost);
        if (cost) head.append(el('span', { class: 'nv-appstatus-cost', text: cost }));
        box.append(head);
        for (const [nodeId, info] of failed.slice(0, 3)) {
          // an error with a code of its own (HUDPLAN_MODEL_FAILED: what the model delivered, what it cost, what to do) in the language of the interface
          const message = info.code && ui.hasIssueText(info.code) ? ui.issueText({ code: info.code, data: info.data, message: info.message }, 'app') : info.message || T('nodes.run.failedNode');
          box.append(el('div', { class: 'nv-notice is-error' }, icon('warning', 14), el('span', { class: 'nv-notice-text', text: `${titleOf(nodeId)}: ${message}` })));
        }
        if (run.error && !failed.length) box.append(el('div', { class: 'nv-notice is-error' }, icon('warning', 14), el('span', { class: 'nv-notice-text', text: run.error })));
      }
      const rows = nodeStatusRows();
      if (rows.length > 1) {
        const details = el('details', { class: 'nv-appsteps' });
        if (run.active) details.open = true;
        details.append(el('summary', { text: T('nodes.app.steps', { count: rows.length }) }));
        const list = el('ul', {});
        for (const row of rows) {
          const item = el('li', { dataset: { status: row.info.status } });
          const queued = row.info.queue ? runLib.queueText(row.info.queue, T) : '';
          item.append(el('span', { class: 'nv-status-dot' }), el('span', { class: 'nv-appstep-name', text: titleOf(row.node.id) }), el('span', { class: 'nv-appstep-status', text: queued || ui.statusLabel(row.info.status) }));
          if (row.info.progress && row.info.progress.total > 1) item.append(el('span', { class: 'nv-status-progress', text: `${row.info.progress.done}/${row.info.progress.total}` }));
          list.append(item);
        }
        details.append(list);
        box.append(details);
      }
    }

    /* ---------- results ---------- */

    // A planner-only run has not copied its new board into the passive output nodes yet.
    // Show the planner's values directly and accept those cached sources for approval.
    function eventApprovalValue(nodeId, nodes = null) {
      if (nodeOf(nodeId)?.type !== 'output.result' || !approveStages().some((ids) => ids.includes(nodeId))) return null;
      const edges = s.workflow.graph.edges.filter((edge) => edge.to.node === nodeId);
      if (!edges.length || edges.some((edge) => nodeOf(edge.from.node)?.type !== 'event_video.plan')) return null;
      const items = [];
      let entry;
      for (const edge of edges) {
        if (nodes && nodes[edge.from.node]?.status !== 'cached') return null;
        const result = s.results?.nodes?.[edge.from.node];
        entry = result?.history?.find((item) => item.id === result.selected?.entry);
        const value = entry?.variants?.[result.selected?.variant || 0]?.[edge.from.port];
        if (!value) return null;
        items.push(value);
      }
      const result = s.results?.nodes?.[nodeId];
      const saved = result?.history?.find((item) => item.id === result.selected?.entry);
      const value = saved?.variants?.[result.selected?.variant || 0]?.result;
      if (!nodes && JSON.stringify(value?.type === 'list' ? value.items : [value]) === JSON.stringify(items)) return null;
      return { value: { type: 'list', items }, entry, projected: true };
    }

    function approvalReady(nodeId, nodes) {
      return nodes[nodeId]?.status === 'cached' || Boolean(eventApprovalValue(nodeId, nodes));
    }

    function outputValue(nodeId) {
      const projected = eventApprovalValue(nodeId);
      if (projected) return projected;
      const result = s.results && s.results.nodes && s.results.nodes[nodeId];
      if (!result || !result.selected) return null;
      const entry = (result.history || []).find((item) => item.id === result.selected.entry);
      if (!entry) return null;
      const variant = (entry.variants || [])[result.selected.variant || 0] || (entry.variants || [])[0];
      if (!variant) return null;
      const value = variant.result !== undefined ? variant.result : Object.values(variant)[0];
      return value ? { value, entry } : null;
    }

    function leafList(value) {
      const out = [];
      const walk = (item) => {
        if (!item || typeof item !== 'object') return;
        if (item.type === 'list' && Array.isArray(item.items)) item.items.forEach(walk);
        else out.push(item);
      };
      walk(value);
      return out;
    }

    // A portrait film gets a tile of its own shape (not the 4:3 or square one with bars at the sides, where a 9:16 clip looks like
    // another format): `target` takes the ratio of the film once the browser knows its size.
    function shapeToFilm(media, target) {
      if (!media || media.tagName !== 'VIDEO') return;
      const apply = () => {
        const ratio = portraitRatio(media.videoWidth, media.videoHeight);
        if (ratio) target.style.aspectRatio = String(ratio);
      };
      if (media.readyState >= 1) apply();
      else media.addEventListener('loadedmetadata', apply, { once: true });
    }

    function modelPoster(leaf) {
      if (leaf.type !== 'model3d') return null;
      for (const result of Object.values(s.results?.nodes || {})) {
        const entry = result.history?.find(item => item.id === result.selected?.entry);
        const variant = entry?.variants?.[result.selected?.variant || 0];
        if (variant?.model?.assetId === leaf.assetId && variant.preview?.type === 'image') return variant.preview;
      }
      return null;
    }

    function leafCell(leaf, index, onOpen) {
      const cell = el('div', { class: `nv-appleaf is-${leaf.type}` });
      if (OCD.preview.isMedia(leaf)) {
        const frame = el('div', { class: 'nv-appleaf-frame' });
        const media = OCD.preview.mediaNode(leaf, { poster: modelPoster(leaf), scrolling: true });
        frame.append(media);
        shapeToFilm(media, media);
        if (leaf.type === 'image') {
          frame.classList.add('is-clickable');
          frame.addEventListener('click', () => onOpen(index));
        }
        cell.append(frame);
        const alphaHint = OCD.preview.alphaHint(leaf);
        if (alphaHint) cell.append(alphaHint);
        const tools = el('div', { class: 'nv-appleaf-tools' });
        const expand = el('button', { type: 'button', class: 'nv-pv-tool', title: T('nodes.preview.open'), 'aria-label': T('nodes.preview.open') }, icon('fullscreen', 13));
        expand.addEventListener('click', () => onOpen(index));
        tools.append(expand, OCD.preview.downloadLink(leaf));
        const toSite = OCD.preview.siteButton(leaf);
        if (toSite) tools.append(toSite);
        cell.append(tools);
      } else if (ui.documentPreviewUrl(leaf)) {
        cell.append(ui.documentPreviewElement(leaf));
      } else if (leaf.type === 'text') {
        const text = el('div', { class: 'nv-appleaf-text nv-scroll', text: leaf.value });
        cell.append(text, el('div', { class: 'nv-appleaf-tools' }, OCD.preview.copyButton(() => leaf.value)));
      } else if (leaf.type === 'number') {
        cell.append(el('div', { class: 'nv-appleaf-number', text: String(leaf.value) }));
      }
      return cell;
    }

    // One tile of the gallery: the media small, the label under it. A click on an image or a video opens the large view.
    function galleryTile(item, position, onOpen) {
      const leaf = item.value;
      const tile = el('figure', { class: `nv-appgal-tile is-${leaf.type}`, dataset: { node: item.node } });
      if (ui.documentPreviewUrl(leaf)) {
        tile.append(ui.documentPreviewElement(leaf), el('figcaption', { class: 'nv-appgal-label', text: item.label, title: item.label }));
        return tile;
      }
      const frame = el('div', { class: 'nv-appgal-frame' });
      if (OCD.preview.isMedia(leaf)) {
        const media = OCD.preview.mediaNode(leaf, { poster: modelPoster(leaf), scrolling: true, thumbWidth: 640 });
        if (leaf.type === 'video') {
          // no controls in the tile: they would take the click that opens the large view; the film plays silently under the pointer
          media.removeAttribute('controls');
          media.controls = false;
          frame.addEventListener('mouseenter', () => { const playing = media.play(); if (playing && playing.catch) playing.catch(() => {}); });
          frame.addEventListener('mouseleave', () => media.pause());
          frame.append(media, el('span', { class: 'nv-appgal-play' }, icon('play', 12)));
          shapeToFilm(media, frame);
        } else {
          frame.append(media);
        }
      } else {
        frame.append(el('div', { class: 'nv-appgal-text', text: String(leaf.value) }));
      }
      if (leaf.type === 'image' || leaf.type === 'video' || leaf.type === 'text') {
        frame.classList.add('is-clickable');
        frame.setAttribute('role', 'button');
        frame.setAttribute('tabindex', '0');
        frame.setAttribute('aria-label', `${T('nodes.preview.open')}: ${item.label}`);
        frame.addEventListener('click', () => onOpen(position));
        frame.addEventListener('keydown', (event) => {
          if (event.key !== 'Enter' && event.key !== ' ') return;
          event.preventDefault();
          onOpen(position);
        });
      }
      tile.append(frame);
      const tools = el('div', { class: 'nv-appleaf-tools' });
      const expand = el('button', { type: 'button', class: 'nv-pv-tool', title: T('nodes.preview.open'), 'aria-label': T('nodes.preview.open') }, icon('fullscreen', 13));
      expand.addEventListener('click', () => onOpen(position));
      tools.append(expand);
      if (OCD.preview.isMedia(leaf)) tools.append(OCD.preview.downloadLink(leaf));
      else if (leaf.type === 'text') tools.append(OCD.preview.copyButton(() => leaf.value));
      tile.append(tools, el('figcaption', { class: 'nv-appgal-label', text: item.label, title: item.label }));
      return tile;
    }

    function resultsView() {
      return resultsViewOf(lsGet(LS_RESULTS_VIEW));
    }

    // List (one card per output, with its switches and notes) or gallery (everything side by side); the choice holds for all apps of this browser.
    function viewToggle(view) {
      const box = el('div', { class: 'nv-appviewsw', role: 'group', 'aria-label': T('nodes.app.view') });
      for (const [key, iconName] of [['list', 'list'], ['gallery', 'app']]) {
        const label = T(`nodes.app.view.${key}`);
        const button = el('button', { type: 'button', class: 'nv-appviewsw-btn', title: label, 'aria-label': label, 'aria-pressed': String(key === view), dataset: { view: key } }, icon(iconName, 14));
        button.addEventListener('click', () => {
          if (resultsView() === key) return;
          lsSet(LS_RESULTS_VIEW, key);
          renderResults();
        });
        box.append(button);
      }
      return box;
    }

    // A bundled example is only shown before the first run of the 3D studio.
    // It never enters the ledger, the download list or a provider request.
    function studioExample() {
      const root = 'nodes/runway-studio/';
      const box = el('article', { class: 'nv-appout nv-studio' });
      const still = el('img', { class: 'nv-studio-shot', alt: '' });
      const movie = el('video', { class: 'nv-studio-shot hidden', src: root + 'loop.mp4', preload: 'none',
        playsinline: true, loop: true, muted: true, controls: true, 'aria-label': T('nodes.app.studio.play') });
      const play = el('button', { class: 'nv-btn nv-btn-sm', type: 'button' }, icon('play', 13), T('nodes.app.studio.play'));
      const strip = el('div', { class: 'nv-studio-strip' });
      const shots = ['hero', 'front', 'left', 'back', 'right', 'top'];
      const buttons = shots.map((angle, index) => {
        const label = T('nodes.option.' + angle);
        const button = el('button', { class: 'nv-studio-angle', type: 'button', title: label, 'aria-label': label },
          el('img', { src: root + index + '.webp', alt: '' }));
        button.addEventListener('click', () => show(index));
        strip.append(button);
        return button;
      });
      function show(index) {
        const playing = index === -1;
        buttons.forEach((button, i) => button.setAttribute('aria-pressed', String(i === index)));
        play.setAttribute('aria-pressed', String(playing));
        movie.classList.toggle('hidden', !playing);
        still.classList.toggle('hidden', playing);
        if (playing) {
          movie.muted = true;
          movie.play().catch(() => { /* native controls remain available */ });
        } else {
          movie.pause();
          still.src = root + index + '.webp';
          still.alt = buttons[index].title;
        }
      }
      play.addEventListener('click', () => show(-1));
      show(0);
      box.append(el('header', { class: 'nv-appout-head' },
        el('h3', { class: 'nv-appout-title', text: T('nodes.app.studio.example') }), play),
        el('div', { class: 'nv-studio-stage' }, still, movie), strip,
        el('p', { class: 'nv-hint', text: T('nodes.app.studio.caption') }));
      return box;
    }

    function isStudio() {
      const types = new Set(s.workflow.graph.nodes.map(node => node.type));
      return ['runway.mesh', 'image.camera_3d', 'video.orbit_3d'].every(type => types.has(type));
    }

    function studioSetup() {
      const box = s?.refs?.studio;
      if (!box) return;
      box.textContent = '';
      if (reg.types.get('runway.mesh')?.available !== 'RUNWAYML_API_SECRET is not set') return;
      const access = global.OCAccess?.me?.();
      if ((access?.active && !access.isAdmin) || !global.openSettingsModal) {
        box.append(T('nodes.app.studio.admin'));
        return;
      }
      const button = el('button', { type: 'button', class: 'nv-btn nv-btn-sm', text: T('nodes.app.studio.setup') });
      button.addEventListener('click', async () => {
        await global.openSettingsModal('services');
        const key = document.getElementById('settingsInput-RUNWAYML_API_SECRET');
        key?.scrollIntoView({ block: 'center' });
        key?.focus({ preventScroll: true });
      });
      box.append(el('span', { text: T('nodes.app.studio.missing') }), button);
    }

    function renderResults() {
      if (!s || !s.refs) return;
      const { outputsBox, resultsHead } = s.refs;
      const app = appDef();
      const view = resultsView();
      const gallery = view === 'gallery';
      const groups = [];
      const waiting = [];
      let extras = false;
      outputsBox.textContent = '';
      outputsBox.classList.toggle('is-gallery', gallery);
      resultsHead.textContent = '';
      resultsHead.append(el('h2', { class: 'nv-appresults-title', text: T('nodes.app.results') }));
      const headTools = el('div', { class: 'nv-appresults-tools' });
      if (s.refs.studio && !s.run.active && !s.run.runId && !app.outputs.some(entry => outputValue(entry.node))) {
        outputsBox.classList.remove('is-gallery');
        outputsBox.append(studioExample());
        return;
      }
      headTools.append(viewToggle(view));
      resultsHead.append(headTools);
      let any = false;
      let projected = false;
      // with outputs marked for approval, the step each output comes in: its stage, the last step for an output without a mark
      const stages = approveStages();
      const stepOf = new Map();
      stages.forEach((ids, index) => ids.forEach((id) => stepOf.set(id, index + 1)));
      // the switches of an output (WP55) stand under its result
      const switchesOf = new Map(switchOutputs().map((item) => [item.entry.node, item]));
      for (const panel of s.switchPanels || []) panel.dispose?.();
      s.switchPanels = [];
      const textTargets = eventTextTargets();
      for (const entry of app.outputs) {
        const node = nodeOf(entry.node);
        if (!node) continue;
        const found = outputValue(entry.node);
        const card = el('article', { class: 'nv-appout', dataset: { node: entry.node } });
        const head = el('header', { class: 'nv-appout-head' });
        head.append(el('h3', { class: 'nv-appout-title', text: entry.label || titleOf(entry.node) }));
        if (!found) {
          // an output of a later step is made after an approval: the run of an earlier step does not include it
          const step = stages.length ? stepOf.get(entry.node) || stages.length + 1 : 0;
          const later = step > 1 && !(s.run.nodes && s.run.nodes[entry.node]);
          if (gallery) {
            waiting.push({ node: entry.node, label: entry.label || titleOf(entry.node), text: later ? T('nodes.app.comesInStep', { step }) : s.run.active ? T('nodes.app.waitingResult') : T('nodes.app.noResultYet') });
            continue;
          }
          card.append(head, el('div', { class: 'nv-appout-empty' }, icon('image', 22), el('span', { text: later ? T('nodes.app.comesInStep', { step }) : s.run.active ? T('nodes.app.waitingResult') : T('nodes.app.noResultYet') })));
          outputsBox.append(card);
          continue;
        }
        any = true;
        projected = projected || Boolean(found.projected);
        const leaves = leafList(found.value).filter((leaf) => OCD.preview.isViewable(leaf));
        if (gallery) {
          groups.push({ node: entry.node, label: entry.label || titleOf(entry.node), leaves });
          extras = extras || switchesOf.has(entry.node) || textTargets.some((item) => item.output === entry.node);
          continue;
        }
        const meta = [formatDate(found.entry.createdAt), found.entry.user].filter(Boolean).join(' · ');
        const tools = el('div', { class: 'nv-appout-tools' });
        if (leaves.length > 1) tools.append(el('span', { class: 'nv-badge is-batch', text: T('nodes.app.batchCount', { count: leaves.length }) }));
        const send = el('button', { type: 'button', class: 'nv-btn nv-btn-sm' }, icon('send', 13), el('span', { text: T('nodes.send.button') }));
        send.addEventListener('click', () => OCD.assetPicker.sendToChat({ workflowId: s.id, nodeId: entry.node }));
        if (!found.projected && leaves.some(leaf => leaf.type !== 'model3d')) tools.append(send);
        head.append(tools);
        card.append(head);
        if (meta) card.append(el('div', { class: 'nv-appout-meta', text: T('nodes.app.resultFrom', { info: meta }) }));
        const open = (index) => OCD.preview.openViewer(leaves.map((leaf) => ({ value: leaf, label: entry.label || titleOf(entry.node) })), index, { title: entry.label || titleOf(entry.node) });
        const body = el('div', { class: `nv-appout-body ${leaves.length > 1 ? 'is-grid' : ''}`.trim() });
        leaves.forEach((leaf, index) => {
          const cell = leafCell(leaf, index, open);
          if (leaves.length > 1) cell.prepend(el('span', { class: 'nv-appleaf-index', text: String(index + 1) }));
          body.append(cell);
        });
        card.append(body);
        if (found.projected) card.append(el('p', { class: 'nv-hint', text: T('nodes.app.projectedPlan') }));
        const panel = switchesOf.has(entry.node) ? switchPanel(switchesOf.get(entry.node)) : null;
        if (panel) {
          card.append(panel.el);
          s.switchPanels.push(panel);
        }
        for (const target of textTargets.filter((item) => item.output === entry.node)) {
          const texts = textPanel(target);
          if (texts) { card.append(texts.el); s.switchPanels.push(texts); }
        }
        outputsBox.append(card);
      }
      if (gallery) {
        const items = galleryItems(groups);
        const open = (index) => OCD.preview.openViewer(items.map((item) => ({ value: item.value, label: item.label })), index, { title: T('nodes.app.results') });
        const grid = el('div', { class: 'nv-appgal' });
        items.forEach((item, index) => grid.append(galleryTile(item, index, open)));
        for (const item of waiting) {
          grid.append(el('figure', { class: 'nv-appgal-tile is-empty', dataset: { node: item.node } },
            el('div', { class: 'nv-appgal-frame' }, el('div', { class: 'nv-appgal-wait' }, icon('image', 20), el('span', { text: item.text }))),
            el('figcaption', { class: 'nv-appgal-label', text: item.label, title: item.label })));
        }
        outputsBox.append(grid);
        // switches, texts and notes per scene live on the cards of the list
        if (extras || feedbackGroups().length) {
          const back = el('button', { type: 'button', class: 'nv-btn nv-btn-sm', text: T('nodes.app.view.toList') });
          back.addEventListener('click', () => { lsSet(LS_RESULTS_VIEW, 'list'); renderResults(); });
          outputsBox.append(el('div', { class: 'nv-appgal-note' }, el('span', { class: 'nv-hint', text: T('nodes.app.view.extras') }), back));
        }
      } else {
        for (const group of feedbackGroups()) {
          const panel = feedbackPanel(group);
          if (panel) { outputsBox.append(panel.el); s.switchPanels.push(panel); }
        }
      }
      if (any && !projected) {
        const zip = el('a', { class: 'nv-btn nv-btn-sm', href: api.outputsZipUrl(s.id), download: '' }, icon('zip', 13), el('span', { text: T('nodes.run.menu.zip') }));
        headTools.append(zip);
      }
    }

    function relabel() {
      labelBar();
      if (!s) return;
      if (s.refs) build();
    }

    // A fresh registry (availability changed): the form is kept as it is, later reads use the new definitions.
    function setRegistry(registry) {
      if (registry) reg = registry;
      if (s?.refs?.studio) { studioSetup(); refreshPlan(0); }
    }

    return { open, close, showError, relabel, setRegistry };
  }

  OCD.appMode = {
    createAppView,
    countTextItems,
    approvalStage,
    approvalTargets,
    approvalStages,
    previewRequest,
    stageFlow,
    approvalFlow,
    fieldOfIssue,
    // WP55: marks per file and switches per item
    restoredParam,
    eventTextFields,
    resumeSummary,
    marksOfItems,
    switchPayload,
    switchesFromItems,
    switchView,
    toggleSwitch,
    // WP56: feedback per scene
    feedbackTargets,
    feedbackScenes,
    notesOfScenes,
    // gallery of the results
    galleryItems,
    portraitRatio,
    resultsViewOf
  };
})(window);
