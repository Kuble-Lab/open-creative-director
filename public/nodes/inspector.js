'use strict';

// Right-hand inspector (SPEC §12.2): auto-generated parameter form of the selected node, dynamic
// Higgsfield model parameters, connection overview, notes / groups / edges and workflow info.
// Everything is generated from the registry descriptors; no per-type code except the generic
// `dynamic: 'higgsfield-model'` param convention of the Higgsfield nodes.
(function (global) {
  const OCD = (global.OCDNodes = global.OCDNodes || {});
  const graphLib = OCD.graph;
  const ui = OCD.ui;
  const api = OCD.api;
  const { el } = ui;

  const DYNAMIC = 'higgsfield-model';

  function approvedNodes(results) {
    return Object.entries(results?.nodes || {}).filter(([, node]) => node?.approved && node.history?.some((entry) => entry.id === node.approved.entry && entry.variants?.[node.approved.variant]));
  }

  function downstreamApprovals(edges, changed, results) {
    const reached = new Set(changed);
    let size;
    do {
      size = reached.size;
      for (const edge of edges) if (reached.has(edge.from.node)) reached.add(edge.to.node);
    } while (size !== reached.size);
    return approvedNodes(results).map(([id]) => id).filter((id) => reached.has(id));
  }

  function affectedApprovals(before, after, results) {
    if (!before || !after || !approvedNodes(results).length) return [];
    const changed = new Set();
    const signature = (node) => JSON.stringify(node && [node.type, node.typeVersion, Object.fromEntries(Object.entries(node.params || {}).filter(([key]) => key !== 'label' && key !== 'title')), node.itemEdits]);
    const old = new Map((before.nodes || []).map((node) => [node.id, node]));
    for (const node of after.nodes || []) {
      if (signature(old.get(node.id)) !== signature(node)) changed.add(node.id);
      old.delete(node.id);
    }
    for (const id of old.keys()) changed.add(id);
    const edges = [...(before.edges || []), ...(after.edges || [])];
    const incoming = (graph, id) => JSON.stringify((graph.edges || []).filter((edge) => edge.to.node === id).map((edge) => [edge.from, edge.to]));
    for (const edge of edges) if (incoming(before, edge.to.node) !== incoming(after, edge.to.node)) changed.add(edge.to.node);
    return downstreamApprovals(edges, changed, results);
  }

  let warnedResults = null;
  const warnedApprovals = new Set();
  function warnApprovalChanges(before, after, results, { repeat = false } = {}) {
    if (warnedResults !== results) {
      warnedResults = results;
      warnedApprovals.clear();
    }
    const affected = affectedApprovals(before, after, results).filter((id) => (repeat || !warnedApprovals.has(id)));
    if (!affected.length) return;
    affected.forEach((id) => warnedApprovals.add(id));
    ui.toast(ui.T('nodes.compare.changeWarning', { nodes: affected.join(', ') }), { kind: 'warn' });
  }

  // Wrap the shared API boundary so toolbar, keyboard and context-menu runs also warn.
  function installApprovalGuard(api, getState) {
    const start = api.startRun;
    api.startRun = async (id, request) => {
      const state = getState();
      if (state.workflow?.id !== id) return start(id, request);
      for (let attempt = 0; attempt < 3; attempt++) {
        const fresh = await api.getWorkflow(id);
        if (approvedNodes(fresh.results).length) {
          const plan = await api.plan(id, request);
          const affected = approvedNodes(fresh.results).filter(([nodeId, node]) => {
            const status = plan.nodes?.[nodeId]?.status;
            return ['stale', 'forced'].includes(status) || (status === 'cached' && node.selected?.entry === node.approved.entry && node.selected.variant === node.approved.variant);
          }).map(([nodeId]) => nodeId);
          if (affected.length && !(await ui.confirmDialog({ title: ui.T('nodes.compare.approved'), message: ui.T('nodes.compare.runWarning', { nodes: affected.join(', ') }), focus: 'cancel' }))) {
            throw new Error(ui.T('nodes.compare.cancelled'));
          }
        }
        try {
          return await start(id, { ...request, reviewRevision: fresh.results?.reviewRevision || 0 });
        } catch (error) {
          if (error.code !== 'REVIEW_CONFLICT' || attempt === 2) throw error;
        }
      }
    };
    api.selectVariant = async (id, nodeId, entry, variant) => {
      for (let attempt = 0; attempt < 3; attempt++) {
        const fresh = await api.getWorkflow(id);
        const node = fresh.results?.nodes?.[nodeId];
        const approved = node?.approved;
        const replacing = approved && node.selected?.entry === approved.entry && node.selected.variant === approved.variant && (entry !== approved.entry || variant !== approved.variant);
        const graph = fresh.workflow?.graph;
        const downstream = graph ? downstreamApprovals(graph.edges || [], [nodeId], fresh.results).filter((id) => id !== nodeId) : [];
        if ((replacing || downstream.length) && !(await ui.confirmDialog({ title: ui.T('nodes.compare.approved'), message: ui.T('nodes.compare.selectionWarning'), focus: 'cancel' }))) throw new Error(ui.T('nodes.compare.cancelled'));
        try {
          return await api.request('PATCH', `/api/workflows/${encodeURIComponent(id)}/results/${encodeURIComponent(nodeId)}`, { entry, variant, reviewRevision: fresh.results?.reviewRevision || 0 });
        } catch (error) {
          if (error.code !== 'REVIEW_CONFLICT' || attempt === 2) throw error;
        }
      }
    };
  }

  function createInspector({ host, getReg, callbacks }) {
    const cb = callbacks || {};
    let lastKey = null;
    let widgets = new Map();
    let dynamicWidgets = [];
    let actionsSlot = null;
    let current = null;
    let runRefs = null; // { nodeId?, runEl, scenesEl?, histEl? } containers refreshed by refreshRun() without rebuilding the form
    // The rows ticked in the scene table, per node and result: `${nodeId}:${entryId}` -> Set of item numbers (from 0). A new result starts empty.
    const sceneTicks = new Map();
    let approvalSaving = false;
    let lengthRefs = null; // { nodeId, el }: the line about the song length of a music node, refreshed by refreshRun()
    // Fields whose visibility follows the value of another param (showIf on a param): they stay in the form and are shown or
    // hidden in place by applyGates(), so typing never builds the form again. { el, showIf, inverse }
    let gates = [];
    // Model descriptions are shared with the limits of the inputs (ui.modelDetail); when the one of the selected model
    // arrives, the form is built again.
    const stopModelWatch = ui.onModelChange((modelId) => {
      if (current && lastKey && current.node?.params?.model === modelId) {
        lastKey = null;
        render(current, { force: true });
      }
    });

    function clearWidgets() {
      lengthRefs = null;
      gates = [];
      for (const widget of widgets.values()) widget.dispose && widget.dispose();
      for (const widget of dynamicWidgets) widget.dispose && widget.dispose();
      widgets = new Map();
      dynamicWidgets = [];
    }

    /* ---------- Higgsfield model descriptions ---------- */

    function modelState(modelId) {
      return ui.modelDetail(modelId);
    }

    function parseExtra(text) {
      try {
        const parsed = JSON.parse(text || '{}');
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
      } catch (_) {
        return {};
      }
    }

    function dynamicValue(descriptor, params) {
      if (descriptor.target === 'extra_params') return parseExtra(params.extra_params)[descriptor.id];
      const raw = params[descriptor.target];
      return raw === '' ? undefined : raw;
    }

    function dynamicPatch(descriptor, value, params) {
      if (descriptor.target === 'extra_params') {
        const extra = parseExtra(params.extra_params);
        if (value === undefined || value === null || value === '' || (Array.isArray(value) && !value.length)) delete extra[descriptor.id];
        else extra[descriptor.id] = value;
        return { extra_params: JSON.stringify(extra) };
      }
      if (descriptor.target === 'duration') return { duration: value === undefined || value === '' ? null : Number(value) };
      return { [descriptor.target]: value === undefined || value === null ? '' : String(value) };
    }

    function dynamicField(descriptor, node, onChange) {
      const values = descriptor.options || [];
      const numeric = values.length > 0 && values.every((option) => typeof option === 'number');
      const spec = { id: descriptor.id, kind: descriptor.kind, min: descriptor.min, max: descriptor.max, optional: true };
      if (descriptor.kind === 'select') {
        spec.options = [{ value: '', label: ui.T('nodes.option.default') }, ...values.map((option) => ({ value: String(option), label: String(option) }))];
      }
      if (descriptor.kind === 'boolean') spec.kind = 'boolean';
      const raw = dynamicValue(descriptor, node.params);
      const initial = descriptor.kind === 'select' ? (raw === undefined || raw === null ? '' : String(raw)) : raw;
      const widget = ui.paramWidget(spec, initial === undefined ? (descriptor.kind === 'boolean' ? false : null) : initial, {
        node,
        compact: false,
        onChange: (value, meta) => {
          let next = value;
          if (descriptor.kind === 'select') next = value === '' ? undefined : numeric ? Number(value) : value;
          if ((descriptor.kind === 'number' || descriptor.kind === 'integer') && (value === null || value === undefined)) next = undefined;
          onChange(descriptor, next, meta);
        },
        uploadFile: () => Promise.reject(new Error('n/a'))
      });
      dynamicWidgets.push(widget);
      const label = descriptor.label + (descriptor.required ? ' *' : '');
      return ui.field(label, widget.el, { hint: descriptor.description || '' });
    }


    /* ---------- run section and history (WP6) ---------- */

    function statusLine(info) {
      const line = el('div', { class: 'nv-run-line' });
      const status = info.status;
      line.dataset.status = status || '';
      line.append(el('span', { class: 'nv-status-dot' }));
      line.append(el('span', { class: 'nv-run-line-text', text: status ? ui.statusLabel(status) : ui.T('nodes.run.idle') }));
      const run = info.run;
      if (run && run.startedAt && (status === 'running' || status === 'waiting_job')) {
        line.append(el('span', { class: 'nv-status-time', dataset: { since: String(run.startedAt) }, text: cb.run.formatDuration(Date.now() - run.startedAt) }));
      } else if (run && run.startedAt && run.endedAt) {
        line.append(el('span', { class: 'nv-run-line-meta', text: cb.run.formatDuration(run.endedAt - run.startedAt) }));
      }
      return line;
    }

    function renderNodeRun(container, nodeId) {
      const info = cb.run && cb.run.info(nodeId);
      container.textContent = '';
      if (!info || !info.def) return;
      const body = el('div', { class: 'nv-run-body' });
      body.append(statusLine(info));
      if (info.renderText) body.append(el('div', { class: 'nv-field-hint', text: info.renderText }));
      const buttons = el('div', { class: 'nv-insp-buttons' });
      const runBtn = el('button', { type: 'button', class: 'nv-btn nv-btn-sm nv-btn-primary', disabled: info.busy || !info.canRun }, ui.icon('play', 12), el('span', { text: ui.T('nodes.run.node') }));
      runBtn.addEventListener('click', () => cb.run.runNode(nodeId));
      const fromBtn = el('button', { type: 'button', class: 'nv-btn nv-btn-sm', disabled: info.busy || !info.canRun, title: ui.T('nodes.run.fromHint') }, ui.icon('skip', 13), el('span', { text: ui.T('nodes.run.from') }));
      fromBtn.addEventListener('click', () => cb.run.runFrom(nodeId));
      buttons.append(runBtn, fromBtn);
      // the timeline review of a cutting node (timeline-ui.js)
      if (info.def.timeline && cb.onTimeline) {
        const timelineBtn = el('button', { type: 'button', class: 'nv-btn nv-btn-sm nv-insp-timeline', title: ui.T('nodes.timeline.openHint') }, ui.icon('video', 13), el('span', { text: ui.T('nodes.timeline.open') }));
        timelineBtn.addEventListener('click', () => cb.onTimeline(nodeId));
        buttons.append(timelineBtn);
      }
      body.append(buttons);
      if (info.status === 'error') {
        const box = el('div', { class: 'nv-notice is-error' }, ui.icon('warning', 14), el('span', { class: 'nv-notice-text nv-scroll', text: info.message || ui.T('nodes.run.failedNode') }));
        const retry = el('button', { type: 'button', class: 'nv-btn nv-btn-sm', disabled: info.busy }, ui.icon('refresh', 13), el('span', { text: ui.T('nodes.common.retry') }));
        retry.addEventListener('click', () => cb.run.retryNode(nodeId));
        body.append(box, retry);
        // A refused music prompt or song text comes with ElevenLabs' own suggestion: the card shows it cut short, a longer one
        // (a whole song text) is shown here in full, with a button to copy it.
        const suggestion = info.run && info.run.data && typeof info.run.data.suggestion === 'string' ? info.run.data.suggestion.trim() : '';
        if (suggestion && (suggestion.length > 280 || suggestion.includes('\n'))) {
          const copy = el('button', { type: 'button', class: 'nv-btn nv-btn-sm' }, ui.icon('copy', 13), el('span', { text: ui.T('nodes.preview.copy') }));
          copy.addEventListener('click', async () => {
            const ok = await OCD.preview.copyText(suggestion);
            ui.toast(ok ? ui.T('nodes.preview.copied') : ui.T('nodes.preview.copyFailed'), { kind: ok ? undefined : 'warn' });
          });
          body.append(el('div', { class: 'nv-suggestion' }, el('div', { class: 'nv-field-label', text: ui.T('nodes.music.suggestionTitle') }), el('pre', { class: 'nv-suggestion-text nv-scroll', text: suggestion }), copy));
        }
      } else if ((info.status === 'invalid' || info.status === 'unavailable' || info.status === 'skipped' || info.status === 'cancelled') && info.message) {
        body.append(el('div', { class: 'nv-notice is-warn' }, ui.icon('warning', 14), el('span', { class: 'nv-notice-text', text: info.message })));
        // the remedy of the card ("Put the Motion HTML writer in front", "Choose a suitable node …") as a button here too
        if (info.status === 'invalid' && info.fix && cb.onFix) {
          const fix = el('button', { type: 'button', class: 'nv-btn nv-btn-sm nv-insp-fix', title: info.fix.title || '', dataset: { fix: info.fix.id } }, ui.icon(info.fix.icon || 'sparkle', 13), el('span', { text: info.fix.label }));
          fix.addEventListener('click', () => cb.onFix(nodeId, info.fix.id, info.fix));
          body.append(fix);
        }
      } else if (info.status === 'invalid') {
        body.append(el('div', { class: 'nv-notice is-warn' }, ui.icon('warning', 14), el('span', { class: 'nv-notice-text', text: ui.T('nodes.statusHint.invalid') })));
      }
      if (info.log.length && (info.status === 'running' || info.status === 'waiting_job' || info.status === 'error')) {
        const log = el('ul', { class: 'nv-run-log' });
        for (const label of info.log.slice(-4)) log.append(el('li', { text: label }));
        body.append(log);
      }
      container.append(body);
    }

    // "1:05" for 65 seconds (the length of a song text as people read it)
    function clock(ms) {
      const seconds = Math.round(ms / 1000);
      return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
    }

    // The line under the song text field: the first problem with its line number, or the number of sections and the length.
    // Follows the field while typing and when the text changes from outside; empty while the field is empty.
    function planCheck(widget, initial, model) {
      const musicPlan = OCD.musicPlan;
      const hint = el('div', { class: 'nv-field-hint nv-plan-check', role: 'status' });
      const show = (text) => {
        const value = String(text || '');
        hint.classList.remove('is-error', 'is-ok');
        if (!value.trim()) {
          hint.textContent = ui.T('nodes.music.planFormat');
          return;
        }
        const { plan, errors } = musicPlan.parse(value, { model });
        const problem = errors[0];
        if (problem) {
          hint.classList.add('is-error');
          hint.textContent = ui.issueText({ code: problem.code, data: problem.data, message: problem.message });
        } else {
          hint.classList.add('is-ok');
          hint.textContent = ui.T('nodes.music.planOk', { count: plan.sections.length, duration: clock(musicPlan.totalMs(plan)) });
        }
      };
      widget.el.addEventListener('input', () => show(widget.get()));
      const baseSet = widget.set;
      widget.set = (next) => {
        baseSet(next);
        show(next);
      };
      show(initial);
      return hint;
    }

    function entryPrompt(entry) {
      const params = entry.params || {};
      for (const key of ['prompt', 'text', 'brief', 'notes', 'template']) {
        if (typeof params[key] === 'string' && params[key].trim()) return params[key].trim();
      }
      return '';
    }

    function primaryValue(variant, info) {
      const order = [...info.outputOrder.filter((id) => id in variant), ...Object.keys(variant).filter((id) => !info.outputOrder.includes(id))];
      const visible = order.filter((id) => info.isOutput || !info.hiddenPorts.has(id));
      return variant[visible[0]] || variant[order[0]] || null;
    }

    async function approve(nodeId, entry, variant, approved, container) {
      const state = OCD.editor?.getState();
      const id = state?.workflow?.id;
      if (!id || approvalSaving || cb.run.info(nodeId)?.busy) return;
      approvalSaving = true;
      renderHistory(container, nodeId);
      try {
        const node = await api.request('PATCH', `/api/workflows/${encodeURIComponent(id)}/results/${encodeURIComponent(nodeId)}`, { entry, variant, approved });
        if (state.workflow?.id === id) state.results = { ...state.results, nodes: { ...state.results?.nodes, [nodeId]: node } };
      } catch (error) {
        ui.toast(ui.T('nodes.compare.saveFailed', { error: error.message }), { kind: 'error' });
      } finally {
        approvalSaving = false;
        if (state.workflow?.id === id) renderHistory(container, nodeId);
      }
    }

    function renderHistory(container, nodeId) {
      const info = cb.run && cb.run.info(nodeId);
      container.textContent = '';
      if (!info || !info.def) return;
      const history = (info.results && info.results.history) || [];
      const wrap = el('section', { class: 'nv-insp-section nv-history' });
      wrap.append(el('h3', { class: 'nv-insp-heading', text: `${ui.T('nodes.history.title')}${history.length ? ` · ${history.length}` : ''}` }));
      if (!history.length) {
        wrap.append(el('div', { class: 'nv-hint', text: ui.T('nodes.history.empty') }));
        container.append(wrap);
        return;
      }
      if (info.selected) {
        const tools = el('div', { class: 'nv-insp-buttons nv-history-tools' });
        const open = el('button', { type: 'button', class: 'nv-btn nv-btn-sm' }, ui.icon('fullscreen', 13), el('span', { text: ui.T('nodes.run.menu.open') }));
        open.addEventListener('click', () => cb.run.openResult(nodeId));
        const save = el('button', { type: 'button', class: 'nv-btn nv-btn-sm' }, ui.icon('download', 13), el('span', { text: ui.T('nodes.preview.download') }));
        save.addEventListener('click', () => cb.run.downloadResult(nodeId));
        tools.append(open, save);
        // a text result as an editable Prompt node (the menu of the node has the same entry; here it states why it is off)
        if (info.adopt) {
          const adopt = el('button', { type: 'button', class: 'nv-btn nv-btn-sm', disabled: info.adopt.reason !== 'ok', title: info.adopt.reason === 'ok' ? ui.T('nodes.run.menu.useAsTextHint') : ui.T(`nodes.run.menu.useAsText.${info.adopt.reason}`), dataset: { adopt: info.adopt.reason } }, ui.icon('extract', 13), el('span', { text: ui.T('nodes.run.menu.useAsText') }));
          adopt.addEventListener('click', () => cb.run.adoptText(nodeId));
          tools.append(adopt);
        }
        if (cb.run.sendToChat) {
          const send = el('button', { type: 'button', class: 'nv-btn nv-btn-sm' }, ui.icon('send', 13), el('span', { text: ui.T('nodes.send.button') }));
          send.addEventListener('click', () => cb.run.sendToChat(nodeId));
          tools.append(send);
        }
        wrap.append(tools);
      }
      wrap.append(el('p', { class: 'nv-hint', text: ui.T('nodes.compare.selectionHelp') }));
      const entries = history.flatMap((entry) => (entry.variants || []).map((variant, index) => ({ entry, variant, index })));
      if (entries.length > 1) {
        const compare = el('button', { type: 'button', class: 'nv-btn nv-btn-sm nv-compare-open', text: ui.T('nodes.compare.open') });
        compare.addEventListener('click', () => {
          let close = () => {};
          const body = OCD.preview.comparisonPanel(entries, {
            selected: info.selected, approved: info.results.approved, busy: info.busy || approvalSaving,
            costText: cb.run.costText,
            onSelect: async (entry, index) => { close(); await cb.run.selectVariant(nodeId, entry, index); },
            onApprove: async (entry, index, value) => { close(); await approve(nodeId, entry, index, value, container); }
          });
          ui.dialog({ title: ui.T('nodes.compare.open'), body, width: 1200, onOpen: (panel) => { close = () => panel.querySelector('.nv-dialog-actions button').click(); }, buttons: [{ label: ui.T('nodes.common.close'), cancel: true }] });
        });
        wrap.append(compare);
      }
      const list = el('div', { class: 'nv-history-list' });
      for (const entry of history) {
        const selectedEntry = Boolean(info.selected && info.selected.entry === entry.id);
        const item = el('div', { class: `nv-history-entry ${selectedEntry ? 'is-selected' : ''}`.trim() });
        const meta = el('div', { class: 'nv-history-meta' });
        const when = entry.createdAt ? new Date(entry.createdAt) : null;
        meta.append(el('span', { class: 'nv-history-time', text: when && !Number.isNaN(when.getTime()) ? when.toLocaleString([], { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : '' }));
        if (entry.user) meta.append(el('span', { class: 'nv-history-user', text: ui.T('nodes.history.by', { user: entry.user }), title: entry.user }));
        if (Number.isFinite(entry.durationMs)) meta.append(el('span', { text: cb.run.formatDuration(entry.durationMs) }));
        const cost = cb.run.costText(entry.cost);
        if (cost) meta.append(el('span', { class: 'nv-history-cost', text: cost }));
        item.append(meta);
        const prompt = entryPrompt(entry);
        if (prompt) item.append(el('div', { class: 'nv-history-prompt', text: OCD.preview.shortText(prompt, 90), title: prompt }));
        const variants = el('div', { class: 'nv-history-variants' });
        (entry.variants || []).forEach((variant, index) => {
          const chosen = selectedEntry && info.selected.variant === index;
          const button = el('button', {
            type: 'button',
            class: `nv-history-variant ${chosen ? 'is-selected' : ''}`.trim(),
            title: ui.T('nodes.history.select', { n: index + 1 }),
            'aria-label': ui.T('nodes.history.select', { n: index + 1 }),
            'aria-pressed': chosen ? 'true' : 'false',
            disabled: info.busy
          });
          button.append(OCD.preview.thumb(primaryValue(variant, info), { poster: OCD.preview.posterOf(Object.values(variant)) }));
          if ((entry.variants || []).length > 1) button.append(el('span', { class: 'nv-history-index', text: String(index + 1) }));
          button.addEventListener('click', () => cb.run.selectVariant(nodeId, entry.id, index));
          const approved = info.results.approved?.entry === entry.id && info.results.approved.variant === index;
          const mark = el('button', { type: 'button', class: 'nv-btn nv-btn-sm nv-approve', disabled: info.busy || approvalSaving, title: ui.T(approved ? 'nodes.compare.unapprove' : 'nodes.compare.approve'), 'aria-pressed': approved ? 'true' : 'false', text: ui.T(approved ? 'nodes.compare.approved' : 'nodes.compare.approve') });
          mark.addEventListener('click', () => approve(nodeId, entry.id, index, !approved, container));
          variants.append(el('div', { class: 'nv-history-choice' }, button, mark));
        });
        item.append(variants);
        (entry.variants || []).forEach((variant, index) => {
          const documents = Object.values(variant).flatMap((value) => OCD.preview.leaves(value)).filter((value) => ui.documentPreviewUrl(value));
          if (!documents.length) return;
          const previews = el('div', { class: 'nv-history-documents' });
          if (entry.variants.length > 1) previews.append(el('div', { class: 'nv-pv-label', text: ui.T('nodes.compare.variant', { n: index + 1 }) }));
          documents.forEach((value) => previews.append(ui.documentPreviewElement(value)));
          item.append(previews);
        });
        if (selectedEntry) item.append(el('span', { class: 'nv-history-badge', text: ui.T('nodes.history.selected') }));
        // "Delete" for this entry (asked about first, see the run controller); not offered while a run is active
        if (cb.run.deleteResult) {
          const remove = el('button', {
            type: 'button',
            class: 'nv-btn nv-btn-sm nv-btn-danger-ghost nv-history-delete',
            title: ui.T('nodes.history.deleteEntry'),
            'aria-label': ui.T('nodes.history.deleteEntry'),
            disabled: info.busy,
            dataset: { action: 'delete-entry', entry: entry.id }
          }, ui.icon('trash', 13), el('span', { text: ui.T('nodes.history.delete') }));
          remove.addEventListener('click', () => cb.run.deleteResult(nodeId, entry.id));
          item.append(el('div', { class: 'nv-history-actions' }, remove));
        }
        list.append(item);
      }
      wrap.append(list);
      if (cb.run.deleteResult) {
        const removeAll = el('button', {
          type: 'button',
          class: 'nv-btn nv-btn-sm nv-btn-danger-ghost nv-history-delete-all',
          disabled: info.busy,
          dataset: { action: 'delete-all' }
        }, ui.icon('trash', 13), el('span', { text: ui.T('nodes.history.deleteAll') }));
        removeAll.addEventListener('click', () => cb.run.deleteResult(nodeId));
        wrap.append(el('div', { class: 'nv-history-footer' }, removeAll));
      }
      container.append(wrap);
    }

    /* ---------- scene table (WP35) ---------- */

    // One row per item of the list the selected result holds (number, preview, main text, length) with "Make again" per row and for
    // the ticked rows: single items of the list are made again, the others stay as they are (run mode 'items'). Nothing here
    // starts a run by itself: the buttons go through the run controller, with its plan, its confirmation of the cost and its budget.
    function renderScenes(container, nodeId) {
      container.textContent = '';
      const data = cb.run && cb.run.scenes ? cb.run.scenes(nodeId) : null;
      if (!data) return;
      const key = `${nodeId}:${data.entryId}`;
      for (const other of [...sceneTicks.keys()]) if (other.startsWith(`${nodeId}:`) && other !== key) sceneTicks.delete(other);
      const ticked = sceneTicks.get(key) || new Set();
      for (const index of [...ticked]) if (index >= data.count) ticked.delete(index);
      sceneTicks.set(key, ticked);
      const costText = (cost) => (cost.usd !== null || cost.credits !== null ? cb.run.costText({ usd: cost.usd ?? undefined, credits: cost.credits ?? undefined }, { estimate: true }) : '');
      const hintFor = (cost) => {
        if (!cost.paid) return ui.T('nodes.badge.free');
        return cost.unknown ? ui.T('nodes.scenes.costUnknown') : ui.T('nodes.scenes.cost', { amount: costText(cost) });
      };
      const canStart = data.aligned && data.canRun && !data.busy;
      const wrap = el('section', { class: 'nv-insp-section nv-scenes', dataset: { node: nodeId, aligned: data.aligned ? 'true' : 'false' } });
      wrap.append(el('h3', { class: 'nv-insp-heading', text: `${ui.T('nodes.scenes.title')} · ${data.count}` }));
      if (!data.aligned) wrap.append(el('div', { class: 'nv-hint nv-scenes-note', text: ui.T('nodes.scenes.notPerItem') }));

      const viewable = data.rows.map((row) => row.value).filter((value) => OCD.preview.isViewable(value));
      const list = el('ol', { class: 'nv-scenes-list' });
      const toolbar = el('div', { class: 'nv-scenes-toolbar' });
      const all = el('input', { type: 'checkbox', class: 'nv-scenes-all', 'aria-label': ui.T('nodes.scenes.selectAll'), disabled: !data.aligned });
      const regenSelected = el('button', { type: 'button', class: 'nv-btn nv-btn-sm nv-scenes-regen-selected' }, ui.icon('refresh', 13), el('span', { class: 'nv-scenes-regen-label' }));
      const selectedCost = el('span', { class: 'nv-scenes-selected-cost' });
      const checks = [];
      const paintToolbar = () => {
        const count = ticked.size;
        all.checked = count > 0 && count === data.count;
        all.indeterminate = count > 0 && count < data.count;
        regenSelected.disabled = !canStart || count === 0;
        regenSelected.querySelector('.nv-scenes-regen-label').textContent = count ? ui.T('nodes.scenes.regenerateSelectedCount', { count }) : ui.T('nodes.scenes.regenerateSelected');
        selectedCost.textContent = count ? hintFor(OCD.sceneTable.selectionCost(data.rows.filter((row) => ticked.has(row.index)).map((row) => row.cost || data.cost))) : '';
        checks.forEach(({ box, index }) => {
          box.checked = ticked.has(index);
        });
      };
      all.addEventListener('change', () => {
        ticked.clear();
        if (all.checked) for (const row of data.rows) ticked.add(row.index);
        paintToolbar();
      });
      regenSelected.addEventListener('click', () => cb.run.runItems(nodeId, [...ticked]));
      toolbar.append(el('label', { class: 'nv-scenes-all-label' }, all, el('span', { text: ui.T('nodes.scenes.selectAll') })), regenSelected, selectedCost);
      wrap.append(toolbar);

      for (const row of data.rows) {
        const item = el('li', { class: 'nv-scene-row', dataset: { index: String(row.index), kind: row.kind } });
        const box = el('input', { type: 'checkbox', class: 'nv-scene-check', 'aria-label': ui.T('nodes.scenes.selectRow', { n: row.number }), disabled: !data.aligned });
        box.addEventListener('change', () => {
          if (box.checked) ticked.add(row.index);
          else ticked.delete(row.index);
          paintToolbar();
        });
        checks.push({ box, index: row.index });
        const number = el('span', { class: 'nv-scene-number', text: String(row.number) });
        let preview;
        if (row.kind === 'audio') {
          preview = el('div', { class: 'nv-scene-preview is-audio' }, OCD.preview.mediaNode(row.value));
        } else if (OCD.preview.isViewable(row.value)) {
          preview = el('button', { type: 'button', class: 'nv-scene-preview', title: ui.T('nodes.scenes.open', { n: row.number }), 'aria-label': ui.T('nodes.scenes.open', { n: row.number }) }, OCD.preview.thumb(row.value, { poster: OCD.preview.posterOf([row.value]) }));
          preview.addEventListener('click', () => OCD.preview.openViewer(viewable.map((value) => ({ value })), Math.max(0, viewable.indexOf(row.value)), { title: `${ui.T('nodes.scenes.title')} ${row.number}` }));
        } else {
          preview = el('div', { class: 'nv-scene-preview' }, OCD.preview.thumb(row.value));
        }
        const main = el('div', { class: 'nv-scene-main' });
        const meta = el('div', { class: 'nv-scene-meta' });
        if (row.edit && cb.onParam) {
          // the text of the scene as a field (the planner takes it word for word: only this scene is made again)
          const edit = row.edit;
          item.classList.add('has-edit');
          const area = el('textarea', { class: 'nv-input nv-textarea nv-scene-edit', rows: 4, spellcheck: 'true', maxlength: 1500, 'aria-label': ui.T('nodes.scenes.editText', { n: row.number }), title: ui.T('nodes.scenes.editHint') });
          area.value = edit.value;
          area.disabled = graphLib.locks.isLockedFor(graphLib.getNode(current.graph, edit.nodeId), current.workflow);
          const save = (value) => {
            const next = OCD.sceneTable.withEdit(data.edits, edit, value);
            if (JSON.stringify(next) === JSON.stringify(data.edits || {})) {
              area.value = edit.value;
              return;
            }
            cb.onParam(edit.nodeId, edit.param, next, { commit: true });
            renderScenes(container, nodeId);
          };
          area.addEventListener('change', () => save(area.value));
          area.addEventListener('wheel', (event) => {
            if (area.scrollHeight > area.clientHeight && !event.ctrlKey && !event.metaKey) event.stopPropagation();
          });
          main.append(area);
          if (edit.changed || edit.pending) {
            meta.append(el('span', { class: `nv-badge nv-scene-edited ${edit.pending ? 'is-redo' : ''}`.trim(), text: ui.T(edit.pending ? 'nodes.scenes.editPending' : 'nodes.scenes.edited'), title: edit.pending ? ui.T('nodes.scenes.editPendingHint') : '' }));
          }
          if (edit.changed) {
            const reset = el('button', { type: 'button', class: 'nv-scene-reset', disabled: area.disabled, title: edit.original, text: ui.T('nodes.scenes.editReset') });
            reset.addEventListener('click', () => save(''));
            meta.append(reset);
          }
        } else {
          main.append(el('div', { class: `nv-scene-text ${row.text ? '' : 'is-empty'}`.trim(), text: row.text ? OCD.preview.shortText(row.text, 160) : ui.T('nodes.scenes.noText'), title: row.text || '' }));
        }
        if (row.itemEdit) {
          meta.append(el('span', { class: 'nv-badge nv-scene-edited', text: ui.T(row.itemEdit.stale ? 'nodes.scenes.itemEditStale' : 'nodes.scenes.itemEdited') }));
          if (cb.onRemoveItemEdit) {
            const reset = el('button', { type: 'button', class: 'nv-scene-reset', disabled: data.busy || graphLib.locks.isLockedFor(graphLib.getNode(current.graph, nodeId), current.workflow), text: ui.T('nodes.scenes.itemEditRemove') });
            reset.addEventListener('click', () => cb.onRemoveItemEdit(nodeId, row.itemEdit.port, row.index));
            meta.append(reset);
          }
        }
        if (row.duration !== null) meta.append(el('span', { class: 'nv-scene-duration', text: OCD.sceneTable.clock(row.duration), title: ui.T('nodes.scenes.duration') }));
        meta.append(el('span', { class: 'nv-scene-cost', text: hintFor(row.cost || data.cost) }));
        main.append(meta);
        const again = el('button', { type: 'button', class: 'nv-btn nv-btn-sm nv-scene-regen', disabled: !canStart, title: data.aligned ? ui.T('nodes.scenes.regenerateRow', { n: row.number }) : ui.T('nodes.scenes.notPerItem'), 'aria-label': ui.T('nodes.scenes.regenerateRow', { n: row.number }) }, ui.icon('refresh', 13), el('span', { text: ui.T('nodes.scenes.regenerate') }));
        again.addEventListener('click', () => cb.run.runItems(nodeId, [row.index]));
        item.append(box, number, preview, main, again);
        list.append(item);
      }
      wrap.append(list);
      container.append(wrap);
      paintToolbar();
    }

    function renderWorkflowRun(container) {
      const info = cb.run && cb.run.workflow();
      container.textContent = '';
      if (!info) return;
      const wrap = el('section', { class: 'nv-insp-section' });
      wrap.append(el('h3', { class: 'nv-insp-heading', text: ui.T('nodes.run.section') }));
      const buttons = el('div', { class: 'nv-insp-buttons' });
      const all = el('button', { type: 'button', class: 'nv-btn nv-btn-sm nv-btn-primary', disabled: info.active }, ui.icon('play', 12), el('span', { text: ui.T('nodes.run.all') }));
      all.addEventListener('click', () => cb.run.runAll());
      // every node again, nothing from the cache (asks first, with the cost)
      const again = el('button', { type: 'button', class: 'nv-btn nv-btn-sm', disabled: info.active, title: ui.T('nodes.run.menu.runAllAgainHint') }, ui.icon('refresh', 13), el('span', { text: ui.T('nodes.run.menu.runAllAgain') }));
      again.addEventListener('click', () => cb.run.runAllAgain());
      const zip = el('button', { type: 'button', class: 'nv-btn nv-btn-sm', disabled: !info.hasOutputs }, ui.icon('zip', 13), el('span', { text: ui.T('nodes.run.menu.zip') }));
      zip.addEventListener('click', () => cb.run.downloadZip());
      buttons.append(all, again, zip);
      wrap.append(buttons);
      // What the workflow has cost so far, all runs together: the total first, then what it is made of.
      const totals = info.totals;
      if (totals && totals.count > 0) {
        wrap.append(el('h3', { class: 'nv-insp-heading nv-insp-subheading', text: ui.T('nodes.cost.total.heading') }));
        const box = el('div', {});
        box.append(el('div', { class: 'nv-cost-total-amount', text: cb.run.money(totals.totalUsd) }));
        const since = totals.firstAt ? new Date(totals.firstAt).toLocaleDateString([], { day: '2-digit', month: '2-digit', year: 'numeric' }) : '';
        const notes = [ui.T('nodes.cost.total.allRuns'), since ? ui.T('nodes.cost.total.since', { date: since }) : ''];
        if (totals.credits > 0) notes.push(ui.T('nodes.cost.total.credits', { credits: Math.round(totals.credits).toLocaleString() }));
        box.append(el('div', { class: 'nv-cost-total-note', text: notes.filter(Boolean).join(' · ') }));
        const kindLabel = (type) => {
          const key = `nodes.cost.kind.${type}`;
          const label = ui.T(key);
          return label === key ? type : label;
        };
        const rows = el('div', { class: 'nv-cost-rows' });
        for (const row of totals.byType || []) {
          rows.append(el('div', { class: 'nv-cost-row' }, el('span', { class: 'nv-cost-row-main', text: kindLabel(row.type) }), el('span', { class: 'nv-cost-row-count', text: `${row.count}×` }), el('span', { class: 'nv-cost-row-usd', text: cb.run.money(row.usd) })));
        }
        box.append(rows);
        if ((totals.byModel || []).length) {
          const detail = el('details', { class: 'nv-cost-models' });
          detail.append(el('summary', { text: ui.T('nodes.cost.total.byModel') }));
          const list = el('div', { class: 'nv-cost-rows' });
          for (const row of totals.byModel) {
            list.append(el('div', { class: 'nv-cost-row' }, el('span', { class: 'nv-cost-row-main', text: row.model, title: `${kindLabel(row.type)} · ${row.model}` }), el('span', { class: 'nv-cost-row-count', text: `${row.count}×` }), el('span', { class: 'nv-cost-row-usd', text: cb.run.money(row.usd) })));
          }
          detail.append(list);
          box.append(detail);
        }
        wrap.append(box);
      }
      if (info.recent.length) {
        wrap.append(el('h3', { class: 'nv-insp-heading nv-insp-subheading', text: ui.T('nodes.run.recent') }));
        const list = el('div', { class: 'nv-runs' });
        for (const run of info.recent) {
          const row = el('div', { class: 'nv-run-row', dataset: { status: run.status } });
          const when = run.startedAt ? new Date(run.startedAt) : null;
          row.append(el('span', { class: 'nv-status-dot' }));
          row.append(el('span', { class: 'nv-run-row-main', text: `${ui.T(`nodes.run.result.${run.status}`)}${when ? ` · ${when.toLocaleString([], { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })}` : ''}`, title: run.user || '' }));
          const cost = cb.run.costText(run.cost);
          if (cost) row.append(el('span', { class: 'nv-run-row-cost', text: cost }));
          const download = el('button', { type: 'button', class: 'nv-icon-btn', title: ui.T('nodes.run.menu.zip'), 'aria-label': ui.T('nodes.run.menu.zip') }, ui.icon('zip', 13));
          download.addEventListener('click', () => cb.run.downloadZip(run.id));
          row.append(download);
          list.append(row);
        }
        wrap.append(list);
      }
      container.append(wrap);
    }

    // The read-only line that stands in for the hidden "Length" of a music node: where the length comes from. With a node to
    // lead to, it is a button that selects that node. `planText`: the song text field as typed right now.
    function paintLengthNote(planText) {
      if (!lengthRefs || !cb.run || !cb.run.lengthNote) return;
      const note = cb.run.lengthNote(lengthRefs.nodeId, planText === undefined ? undefined : { planText });
      const target = lengthRefs.el;
      target.textContent = '';
      target.hidden = !note;
      if (!note) return;
      if (note.nodeId && cb.run.selectNode) {
        const button = el('button', { type: 'button', class: 'nv-note-link', title: ui.T('nodes.music.length.goTo'), text: note.text });
        button.addEventListener('click', () => cb.run.selectNode(note.nodeId));
        target.append(button);
      } else {
        target.textContent = note.text;
      }
    }

    function refreshRun() {
      paintLengthNote();
      if (!runRefs || !cb.run) return;
      if (runRefs.nodeId) {
        renderNodeRun(runRefs.runEl, runRefs.nodeId);
        if (runRefs.scenesEl) renderScenes(runRefs.scenesEl, runRefs.nodeId);
        renderHistory(runRefs.histEl, runRefs.nodeId);
      } else {
        renderWorkflowRun(runRefs.runEl);
      }
    }

    /* ---------- sections ---------- */

    function section(title, ...children) {
      const wrap = el('section', { class: 'nv-insp-section' });
      if (title) wrap.append(el('h3', { class: 'nv-insp-heading', text: title }));
      wrap.append(...children);
      return wrap;
    }

    function actionButton(iconName, label, onClick, options = {}) {
      const button = el('button', { type: 'button', class: `nv-btn nv-btn-sm ${options.danger ? 'nv-btn-danger-ghost' : ''}`.trim() }, ui.icon(iconName, 14), el('span', { text: label }));
      button.addEventListener('click', onClick);
      return button;
    }

    function nodeTitle(node, reg) {
      const def = reg.types.get(node.type);
      return node.title || (def ? ui.typeLabel(def) : node.type);
    }

    function connectionRows(node, ctx, reg) {
      const wrap = el('div', { class: 'nv-conn-list' });
      const ports = graphLib.portsFor(reg, node);
      const visibleInputs = ports.inputs.filter((port) => !port.hidden);
      if (!visibleInputs.length) return null;
      for (const port of visibleInputs) {
        const edges = graphLib.incomingEdges(ctx.graph, node.id, port.id);
        const base = graphLib.parseType(port.type)?.base || 'any';
        const row = el('div', { class: 'nv-conn-row' });
        row.append(el('i', { class: `nv-pal-dot nv-port-${base}` }), el('span', { class: 'nv-conn-port', text: ui.portLabel(port.id) }));
        const targets = el('span', { class: 'nv-conn-targets' });
        if (!edges.length) {
          targets.append(el('span', { class: 'nv-conn-empty', text: port.required ? ui.T('nodes.inspector.required') : ui.T('nodes.inspector.notConnected') }));
        }
        for (const edge of edges) {
          const source = ctx.graph.nodes.find((n) => n.id === edge.from.node);
          const chip = el('span', { class: 'nv-conn-chip' });
          chip.append(el('span', { text: source ? `${nodeTitle(source, reg)} · ${ui.portLabel(edge.from.port)}` : edge.from.node }));
          const drop = el('button', { type: 'button', class: 'nv-icon-btn', disabled: graphLib.locks.edgeTouchesLock(ctx.graph, edge, ctx.workflow), title: ui.T('nodes.inspector.disconnect'), 'aria-label': ui.T('nodes.inspector.disconnect') }, ui.icon('x', 11));
          drop.addEventListener('click', () => cb.onDisconnect && cb.onDisconnect(edge.id));
          chip.append(drop);
          targets.append(chip);
        }
        row.append(targets);
        wrap.append(row);
      }
      return wrap;
    }

    /* ---------- Design App (WP7) ---------- */

    function switchRow(labelText, on, onToggle, hintText) {
      const button = el('button', { type: 'button', class: `nv-switch nv-nodrag ${on ? 'is-on' : ''}`.trim(), role: 'switch', 'aria-checked': on ? 'true' : 'false', 'aria-label': labelText });
      button.append(el('span', { class: 'nv-switch-knob' }));
      button.addEventListener('click', onToggle);
      const row = el('div', { class: 'nv-app-switch' }, el('div', { class: 'nv-app-switch-text' }, el('span', { class: 'nv-field-label', text: labelText }), hintText ? el('span', { class: 'nv-field-hint', text: hintText }) : null), button);
      return row;
    }

    // Output node: expose its result as an output of the Design App, and (only then) say whether the app shows it first, for approval.
    // The switch marks step 1; a marked output also gets the choice of its step (1 to 5, or off), so outputs of a later step are made
    // after the approval of the earlier ones. An output of a later step shows only that choice (the switch is about step 1).
    function appOutputSection(node) {
      const exposed = cb.app.isOutput(node.id);
      const rows = [switchRow(ui.T('nodes.app.outputToggle'), exposed, () => cb.app.toggleOutput(node.id), ui.T('nodes.app.outputHint'))];
      if (exposed) {
        const step = cb.app.approveStep(node.id);
        if (step <= 1) rows.push(switchRow(ui.T('nodes.app.approveToggle'), step === 1, () => cb.app.setApprove(node.id, step === 1 ? 0 : 1), ui.T('nodes.app.approveHint')));
        if (step >= 1) rows.push(approveStepRow(node.id, step));
      }
      return section(ui.T('nodes.app.section'), ...rows);
    }

    // The step of the approval of a marked output: off, or 1 to 5 (outputs with the same number come in the same step).
    function approveStepRow(nodeId, step) {
      const label = ui.T('nodes.app.approveStep');
      const select = el('select', { class: 'nv-input nv-select nv-nodrag nv-app-step', 'aria-label': label });
      select.append(el('option', { value: '0', text: ui.T('nodes.app.approveStepOff') }));
      for (let number = 1; number <= 5; number += 1) select.append(el('option', { value: String(number), text: String(number) }));
      select.value = String(step);
      select.addEventListener('change', () => cb.app.setApprove(nodeId, Number(select.value)));
      return el('div', { class: 'nv-app-switch' }, el('div', { class: 'nv-app-switch-text' }, el('span', { class: 'nv-field-label', text: label }), el('span', { class: 'nv-field-hint', text: ui.T('nodes.app.approveStepHint') })), select);
    }

    function appRow(kind, entry, index, total, ctx) {
      const reg = getReg();
      const node = ctx.graph.nodes.find((n) => n.id === entry.node);
      const def = node && reg.types.get(node.type);
      const title = node ? nodeTitle(node, reg) : entry.node;
      const row = el('div', { class: 'nv-app-row', dataset: { kind, index: String(index) } });
      const input = el('input', { class: 'nv-input', type: 'text', maxlength: 120, 'aria-label': ui.T('nodes.app.label'), placeholder: kind === 'inputs' ? ui.paramLabel(entry.param) : title });
      input.value = entry.label || '';
      input.addEventListener('input', () => cb.app.setLabel(kind, index, input.value, { commit: false }));
      input.addEventListener('change', () => cb.app.setLabel(kind, index, input.value, { commit: true }));
      const sub = el('div', { class: 'nv-app-row-sub' });
      sub.append(el('span', { text: kind === 'inputs' ? `${title} · ${ui.paramLabel(entry.param)}` : title }));
      const batch = kind === 'inputs' && def && (node.type === 'input.text_list' || node.type === 'input.media_list');
      if (batch) sub.append(el('span', { class: 'nv-badge is-batch', title: ui.T('nodes.app.batchHint'), text: ui.T('nodes.app.batch') }));
      const step = kind === 'outputs' ? cb.app.approveStep(entry.node) : 0;
      if (step === 1) sub.append(el('span', { class: 'nv-badge is-app', title: ui.T('nodes.app.approveToggle'), text: ui.T('nodes.app.approveBadge') }));
      else if (step) sub.append(el('span', { class: 'nv-badge is-app', text: ui.T('nodes.app.approveBadgeStep', { step }) }));
      // An input that reaches no app output changes nothing in the result (for example after "Use as text"): mark it.
      const cut = kind === 'inputs' && node && ctx.deadAppInputs && ctx.deadAppInputs.has(`${entry.node}\u0000${entry.param}`);
      if (cut) {
        row.classList.add('is-dead');
        sub.append(el('span', { class: 'nv-badge is-warn', title: ui.T('nodes.app.noOutputReach'), text: ui.T('nodes.app.noOutputReachBadge') }));
      }
      const tools = el('div', { class: 'nv-app-row-tools' });
      const up = el('button', { type: 'button', class: 'nv-icon-btn', title: ui.T('nodes.app.moveUp'), 'aria-label': ui.T('nodes.app.moveUp'), disabled: index === 0 }, ui.icon('arrowUp', 13));
      const down = el('button', { type: 'button', class: 'nv-icon-btn', title: ui.T('nodes.app.moveDown'), 'aria-label': ui.T('nodes.app.moveDown'), disabled: index === total - 1 }, ui.icon('arrowDown', 13));
      const drop = el('button', { type: 'button', class: 'nv-icon-btn', title: ui.T('nodes.app.remove'), 'aria-label': ui.T('nodes.app.remove') }, ui.icon('x', 12));
      up.addEventListener('click', () => cb.app.move(kind, index, -1));
      down.addEventListener('click', () => cb.app.move(kind, index, 1));
      drop.addEventListener('click', () => cb.app.remove(kind, index));
      tools.append(up, down, drop);
      const focus = el('button', { type: 'button', class: 'nv-app-row-title', title: ui.T('nodes.app.showNode') }, sub);
      focus.addEventListener('click', () => cb.app.focusNode(entry.node));
      row.append(el('div', { class: 'nv-app-row-main' }, input, focus), tools);
      return row;
    }

    // Workflow level panel: switch, title, description, exposed inputs / outputs, open / copy link.
    function appPanel(ctx) {
      const app = cb.app.get();
      const wrap = el('section', { class: 'nv-insp-section nv-app-panel' });
      wrap.append(el('h3', { class: 'nv-insp-heading', text: ui.T('nodes.app.section') }));
      wrap.append(switchRow(ui.T('nodes.app.enabled'), app.enabled, () => cb.app.setEnabled(!app.enabled), ui.T('nodes.app.enabledHint')));
      const title = el('input', { class: 'nv-input', type: 'text', maxlength: 120, 'aria-label': ui.T('nodes.app.title'), placeholder: ctx.workflow ? ctx.workflow.name : '' });
      title.value = app.title || '';
      title.addEventListener('input', () => cb.app.setMeta({ title: title.value }, { commit: false }));
      title.addEventListener('change', () => cb.app.setMeta({ title: title.value }, { commit: true }));
      const description = el('textarea', { class: 'nv-input nv-textarea', rows: 2, maxlength: 2000, 'aria-label': ui.T('nodes.app.description'), placeholder: ui.T('nodes.app.descriptionPlaceholder') });
      description.value = app.description || '';
      description.addEventListener('input', () => cb.app.setMeta({ description: description.value }, { commit: false }));
      description.addEventListener('change', () => cb.app.setMeta({ description: description.value }, { commit: true }));
      wrap.append(el('div', { class: 'nv-insp-fields nv-app-meta' }, ui.field(ui.T('nodes.app.title'), title), ui.field(ui.T('nodes.app.description'), description)));

      const dead = new Set(graphLib.appInputsWithoutOutput(ctx.graph, app).map((entry) => `${entry.node}\u0000${entry.param}`));
      ctx = { ...ctx, deadAppInputs: dead };
      const block = (kind, headingKey, emptyKey) => {
        const list = el('div', { class: 'nv-app-list' });
        const entries = app[kind] || [];
        entries.forEach((entry, index) => list.append(appRow(kind, entry, index, entries.length, ctx)));
        if (!entries.length) list.append(el('div', { class: 'nv-hint nv-app-empty', text: ui.T(emptyKey) }));
        return el('div', { class: 'nv-app-block' }, el('h4', { class: 'nv-app-subheading', text: `${ui.T(headingKey)}${entries.length ? ` · ${entries.length}` : ''}` }), list);
      };
      wrap.append(block('inputs', 'nodes.app.inputs', 'nodes.app.noInputs'), block('outputs', 'nodes.app.outputs', 'nodes.app.noOutputs'));
      if (app.enabled && (!(app.inputs || []).length || !(app.outputs || []).length)) {
        wrap.append(el('div', { class: 'nv-notice is-warn nv-app-warn' }, ui.icon('warning', 14), el('span', { text: ui.T('nodes.app.incomplete') })));
      }
      const buttons = el('div', { class: 'nv-insp-buttons' });
      const openApp = el('button', { type: 'button', class: 'nv-btn nv-btn-sm nv-btn-primary', disabled: !app.enabled || !(app.inputs || []).length || !(app.outputs || []).length }, ui.icon('external', 13), el('span', { text: ui.T('nodes.app.open') }));
      openApp.addEventListener('click', () => cb.app.open());
      const copy = el('button', { type: 'button', class: 'nv-btn nv-btn-sm', disabled: !app.enabled }, ui.icon('link', 13), el('span', { text: ui.T('nodes.app.copyLink') }));
      copy.addEventListener('click', () => cb.app.copyLink());
      buttons.append(openApp, copy);
      wrap.append(buttons);
      return wrap;
    }

    // Shows or hides the fields whose visibility follows the value of another param (see `gates`), without building anything.
    function applyGates(graph, node, def, connectedPorts) {
      for (const gate of gates) {
        const visible = graphLib.isVisible(gate.showIf, node, def, connectedPorts);
        gate.el.hidden = gate.inverse ? visible : !visible;
      }
    }

    function nodeView(ctx, refresh) {
      const reg = getReg();
      const node = ctx.graph.nodes.find((n) => n.id === [...ctx.selection.nodes][0]);
      const def = reg.types.get(node.type);
      const frag = el('div', { class: 'nv-insp-body' });
      const readOnly = graphLib.locks.isLockedFor(node, ctx.workflow);
      const head = el('div', { class: 'nv-insp-head' });
      const chip = el('span', { class: 'nv-node-icon', dataset: { cat: def?.category || 'unknown' } });
      chip.append(ui.categoryIcon(def ? def.category : 'unknown', 16));
      const titleWrap = el('div', { class: 'nv-insp-titlewrap' });
      const titleInput = el('input', {
        class: 'nv-input nv-insp-title',
        type: 'text',
        maxlength: 120,
        'aria-label': ui.T('nodes.inspector.title'),
        placeholder: def ? ui.typeLabel(def) : node.type
      });
      titleInput.value = node.title || '';
      titleInput.disabled = readOnly;
      titleInput.addEventListener('input', () => cb.onTitle && cb.onTitle(node.id, titleInput.value, { commit: false }));
      titleInput.addEventListener('change', () => cb.onTitle && cb.onTitle(node.id, titleInput.value, { commit: true }));
      titleWrap.append(titleInput, el('div', { class: 'nv-insp-sub', text: def ? `${ui.categoryLabel(def.category)} · ${node.type}` : node.type }));
      const lockLabel = ui.T(graphLib.locks.isLocked(node) ? 'nodes.lock.unlock' : 'nodes.lock.lock');
      const lockButton = el('button', { type: 'button', class: 'nv-btn nv-btn-sm nv-insp-lock',
        disabled: !graphLib.locks.canManage(ctx.workflow),
        title: graphLib.locks.canManage(ctx.workflow) ? lockLabel : ui.T('nodes.lock.manageOnly'),
        'aria-label': lockLabel
      }, ui.icon(graphLib.locks.isLocked(node) ? 'lock' : 'unlock', 14), el('span', { text: lockLabel }));
      lockButton.addEventListener('click', () => cb.onLock && cb.onLock(node.id, !graphLib.locks.isLocked(node)));
      head.append(chip, titleWrap, lockButton);
      frag.append(head);
      if (readOnly) frag.append(el('div', { class: 'nv-notice is-warn nv-lock-notice', role: 'status' }, ui.icon('lock', 14),
        el('span', { text: ui.T(node.locked?.by ? 'nodes.lock.noticeBy' : 'nodes.lock.notice', { by: node.locked?.by || '' }) })));
      widgets.set('__title', { set: (value) => { if (document.activeElement !== titleInput) titleInput.value = value || ''; } });

      runRefs = null;
      if (!def) {
        frag.append(el('div', { class: 'nv-notice is-warn' }, ui.icon('warning', 14), el('span', { text: ui.T('nodes.card.unknownType', { type: node.type }) })));
      } else {
        if (cb.run) {
          const runEl = el('section', { class: 'nv-insp-section nv-insp-run' });
          const scenesEl = el('div', { class: 'nv-insp-scenes' });
          const histEl = el('div', { class: 'nv-insp-history' });
          runRefs = { nodeId: node.id, runEl, scenesEl, histEl };
          frag.append(runEl, scenesEl, histEl);
          refreshRun();
        }
        if (def.available !== true) {
          frag.append(el('div', { class: 'nv-notice is-warn' }, ui.icon('warning', 14), el('span', { text: `${ui.T('nodes.inspector.unavailable')} ${typeof def.available === 'string' ? ui.availabilityReason(def.available) : ''}`.trim() })));
        }
        if (def.experimental) frag.append(el('div', { class: 'nv-notice' }, ui.icon('sparkle', 14), el('span', { text: ui.T('nodes.inspector.experimental') })));

        const effective = graphLib.effectiveParams(def, node);
        const connectedPorts = new Set(graphLib.incomingEdges(ctx.graph, node.id).map((edge) => edge.to.port));
        const ports = graphLib.portsFor(reg, node);
        const fields = el('div', { class: 'nv-insp-fields' });

        const hasDynamic = def.params.some((param) => param.dynamic === DYNAMIC);
        const modelId = hasDynamic ? String(effective.model || '') : '';
        const model = modelId ? modelState(modelId) : null;
        const useDynamic = Boolean(model && model.state === 'ready' && model.data);

        lengthRefs = null;
        gates = [];
        // The line that stands in for the hidden "Length" of a music node: where the length comes from.
        const addLengthNote = () => {
          const noteEl = el('div', { class: 'nv-field-hint nv-length-note', role: 'status' });
          lengthRefs = { nodeId: node.id, el: noteEl };
          const noteField = ui.field(ui.paramLabel('length'), noteEl);
          fields.append(noteField);
          // typing in the song text field changes the line at once
          const planWidget = widgets.get('plan');
          if (planWidget && planWidget.el) planWidget.el.addEventListener('input', () => paintLengthNote(planWidget.get()));
          paintLengthNote();
          return noteField;
        };
        for (const param of def.params) {
          if (param.internal) continue;
          // Hidden by a connection only: no field. Hidden by the value of another param (the song text, a mode): the field is
          // built anyway and shown or hidden in place (applyGates), so that typing does not build the form again.
          const structural = graphLib.isVisible(param.showIf, node, def, connectedPorts, { ignoreParams: true });
          const gated = structural && graphLib.dependsOnParam(param.showIf);
          if (!structural) {
            // "Generate music" without its own length: the line says where the length comes from instead of a hidden field.
            if (param.id === 'length' && node.type === 'audio.music' && cb.run && cb.run.lengthNote) addLengthNote();
            continue;
          }
          if (gated && param.id === 'length' && node.type === 'audio.music' && cb.run && cb.run.lengthNote) {
            // the song text hides the length: the line takes its place
            gates.push({ el: addLengthNote(), showIf: param.showIf, inverse: true });
          }
          if (param.dynamic === DYNAMIC && useDynamic) continue;
          if (param.dynamic === DYNAMIC && param.id === 'extra_params' && modelId && !useDynamic && model && model.state === 'loading') continue;
          const linked = ports.inputs.find((port) => port.param === param.id && connectedPorts.has(port.id));
          if (linked) {
            fields.append(ui.field(ui.paramLabel(param.id), el('div', { class: 'nv-param-linked' }, ui.icon('link', 13), el('span', { text: ui.T('nodes.card.fromInput', { name: ui.portLabel(linked.id) }) }))));
            continue;
          }
          const widget = ui.paramWidget(param, effective[param.id], {
            node,
            compact: false,
            // the model list marks the models that do not fit the connections of the node
            usage: param.optionsSource ? () => graphLib.capabilityUsage(reg, ctx.graph, node.id) : undefined,
            ...ui.promptFieldOptions(node, param, ports.inputs),
            onChange: (value, meta) => cb.onParam && cb.onParam(node.id, param.id, value, meta),
            uploadFile: (file, options) => (cb.uploadFile ? cb.uploadFile(node.id, file, options) : Promise.reject(new Error('Upload unavailable')))
          });
          widgets.set(param.id, widget);
          const inlineField = ['boolean'].includes(param.kind);
          const fieldOptions = { inline: inlineField };
          const extractPort = param.kind === 'textarea' && cb.onExtractPrompt && reg.types.has('input.prompt')
            ? ports.inputs.find((port) => port.param === param.id && port.type === 'text' && !port.hidden && !connectedPorts.has(port.id))
            : null;
          if (extractPort) {
            fieldOptions.action = { icon: 'extract', label: ui.T('nodes.prompt.extractShort'), title: ui.T('nodes.prompt.extract'), onClick: () => cb.onExtractPrompt(node.id, extractPort.id) };
          }
          // the layers of the Composer are laid out in its editor, not typed into an app form
          if (cb.app && !['composition', 'video_composition'].includes(param.kind)) {
            const active = cb.app.isExposed(node.id, param.id);
            fieldOptions.expose = {
              active,
              title: ui.T(active ? 'nodes.app.unexpose' : 'nodes.app.expose'),
              onToggle: () => cb.app.toggleInput(node.id, param.id)
            };
          }
          // HTML field of a Motion graphics node: "Convert to HTML with AI" next to the label. The button exists while the
          // input is unconnected and is shown only when the field holds free text (syncValues toggles it while typing,
          // so the inspector is not rebuilt and the field keeps its focus).
          if (param.id === 'html' && node.type === 'video.motion_graphics' && cb.onConvertMotionHtml && !connectedPorts.has('html')) {
            fieldOptions.action = {
              icon: 'sparkle',
              label: ui.T('nodes.motion.convert'),
              title: ui.T('nodes.motion.convertTitle'),
              onClick: () => cb.onConvertMotionHtml(node.id),
              dataset: { motionConvert: '1' },
              hidden: !graphLib.canConvertMotionHtml(reg, ctx.graph, node.id)
            };
          }
          // Style of the HUD music video: "Styles…" opens the editor of the person's own styles (hud-styles-ui.js); a style
          // chosen there with "Use for this node" becomes the value of the field.
          const hudStyleAction = OCD.hudStyles ? OCD.hudStyles.fieldAction(node, param, { value: effective[param.id], onUse: (id) => cb.onParam && cb.onParam(node.id, param.id, id, { commit: true }) }) : null;
          if (hudStyleAction) fieldOptions.action = hudStyleAction;
          const hint = ui.paramHint(def.type, param.id);
          if (hint) fieldOptions.hint = hint;
          const fieldEl = ui.field(ui.paramLabel(param.id), widget.el, fieldOptions);
          // Song text of the music node: the check of the format while typing (the same module the server checks with)
          if (param.id === 'plan' && node.type === 'audio.music' && OCD.musicPlan) fieldEl.append(planCheck(widget, effective.plan, effective.model));
          // The song length of "Song text and structure" reaches 10 minutes: the range stands under the field.
          if (param.id === 'length' && node.type === 'audio.music_plan') fieldEl.append(el('div', { class: 'nv-field-hint', text: ui.T('nodes.music.lengthRange') }));
          fields.append(fieldEl);
          if (gated) gates.push({ el: fieldEl, showIf: param.showIf, inverse: false });
        }
        applyGates(ctx.graph, node, def, connectedPorts);

        if (hasDynamic && modelId) {
          const block = el('div', { class: 'nv-insp-model' });
          if (!model || model.state === 'loading') {
            block.append(el('div', { class: 'nv-hint', text: ui.T('nodes.inspector.modelLoading') }));
          } else if (model.state === 'error') {
            block.append(el('div', { class: 'nv-notice is-warn' }, ui.icon('warning', 14), el('span', { text: ui.T('nodes.inspector.modelUnavailable', { error: model.error || '' }) })));
          } else {
            const data = model.data;
            const info = el('div', { class: 'nv-model-info' });
            info.append(el('strong', { text: data.name }));
            if (data.provider) info.append(el('span', { class: 'nv-hint', text: ` · ${data.provider}` }));
            if (data.credits && data.credits.perUnit !== null && data.credits.perUnit !== undefined) {
              const unit = data.credits.unit === 'per_second' ? ui.T('nodes.inspector.perSecond') : ui.T('nodes.inspector.perImage');
              info.append(el('div', { class: 'nv-hint', text: ui.T('nodes.inspector.credits', { credits: data.credits.perUnit, unit }) }));
            }
            // what the model takes at its inputs, and a warning when the connected inputs do not fit it
            const caps = { references: data.references || null, audio: data.audio || null };
            const takes = ui.capabilitiesText(caps);
            if (takes) info.append(el('div', { class: 'nv-hint nv-model-takes', text: ui.T('nodes.inspector.takes', { caps: takes }) }));
            const misfit = ui.misfitText(caps, graphLib.capabilityUsage(reg, ctx.graph, node.id));
            if (misfit) info.append(el('div', { class: 'nv-model-misfit', text: ui.T('nodes.inspector.misfit', { misfit }) }));
            block.append(info);
            for (const descriptor of data.params) {
              block.append(
                dynamicField(descriptor, node, (desc, value, meta) => {
                  const latest = ctx.graph.nodes.find((n) => n.id === node.id) || node;
                  cb.onParams && cb.onParams(node.id, dynamicPatch(desc, value, latest.params), meta, `dyn:${desc.id}`);
                })
              );
            }
          }
          fields.append(block);
        }
        if (readOnly) ui.readOnlyControls(fields, { allowComposer: true });
        frag.append(section(ui.T('nodes.inspector.params'), fields.children.length ? fields : el('div', { class: 'nv-hint', text: ui.T('nodes.inspector.noParams') })));

        if (cb.app && node.type === 'output.result') {
          const appSection = appOutputSection(node);
          if (readOnly) ui.readOnlyControls(appSection);
          frag.append(appSection);
        }

        // What the node is for, an example, tips, ports and cost (node-help.js); collapsible, the state is remembered.
        if (cb.help) frag.append(cb.help.section(node.type));

        const conn = connectionRows(node, ctx, reg);
        if (conn) frag.append(section(ui.T('nodes.inspector.inputs'), conn));

        const outputs = ports.outputs.filter((port) => !port.hidden);
        if (outputs.length) {
          const list = el('div', { class: 'nv-conn-list' });
          for (const port of outputs) {
            const base = graphLib.parseType(port.type)?.base || 'any';
            const count = graphLib.outgoingEdges(ctx.graph, node.id, port.id).length;
            list.append(
              el(
                'div',
                { class: 'nv-conn-row' },
                el('i', { class: `nv-pal-dot nv-port-${base} ${graphLib.parseType(port.type)?.list ? 'is-list' : ''}`.trim() }),
                el('span', { class: 'nv-conn-port', text: ui.portLabel(port.id) }),
                el('span', { class: 'nv-conn-targets' }, el('span', { class: 'nv-conn-empty', text: count ? ui.T('nodes.inspector.usedBy', { count }) : ui.T('nodes.inspector.unused') }))
              )
            );
          }
          frag.append(section(ui.T('nodes.inspector.outputs'), list));
        }
      }

      actionsSlot = el('div', { class: 'nv-inspector-actions', dataset: { slot: 'actions' } });
      frag.append(actionsSlot);
      frag.append(
        section(
          null,
          el(
            'div',
            { class: 'nv-insp-buttons' },
            actionButton('duplicate', ui.T('nodes.action.duplicate'), () => cb.onDuplicate && cb.onDuplicate()),
            actionButton('trash', ui.T('nodes.action.delete'), () => cb.onDelete && cb.onDelete(), { danger: true })
          )
        )
      );
      return frag;
    }

    function multiView(ctx) {
      const total = ctx.selection.nodes.size + ctx.selection.notes.size + ctx.selection.groups.size;
      const frag = el('div', { class: 'nv-insp-body' });
      frag.append(
        el('div', { class: 'nv-insp-empty' }, el('div', { class: 'nv-insp-count', text: String(total) }), el('div', { text: ui.T('nodes.inspector.multi', { count: total }) }))
      );
      actionsSlot = el('div', { class: 'nv-inspector-actions', dataset: { slot: 'actions' } });
      frag.append(actionsSlot);
      frag.append(
        section(
          null,
          el(
            'div',
            { class: 'nv-insp-buttons' },
            actionButton('duplicate', ui.T('nodes.action.duplicate'), () => cb.onDuplicate && cb.onDuplicate()),
            actionButton('group', ui.T('nodes.action.group'), () => cb.onGroupSelection && cb.onGroupSelection()),
            actionButton('trash', ui.T('nodes.action.delete'), () => cb.onDelete && cb.onDelete(), { danger: true })
          )
        )
      );
      return frag;
    }

    function noteView(ctx) {
      const note = ctx.graph.notes.find((n) => n.id === [...ctx.selection.notes][0]);
      const frag = el('div', { class: 'nv-insp-body' });
      const area = el('textarea', { class: 'nv-input nv-textarea', rows: 8, 'aria-label': ui.T('nodes.note.title'), placeholder: ui.T('nodes.note.placeholder') });
      area.value = note.text;
      area.addEventListener('input', () => cb.onNote && cb.onNote(note.id, { text: area.value }, { commit: false }));
      area.addEventListener('change', () => cb.onNote && cb.onNote(note.id, { text: area.value }, { commit: true }));
      widgets.set('__note', { set: (value) => { if (document.activeElement !== area) area.value = value || ''; } });
      frag.append(section(ui.T('nodes.note.title'), area));
      frag.append(section(null, el('div', { class: 'nv-insp-buttons' }, actionButton('trash', ui.T('nodes.action.delete'), () => cb.onDelete && cb.onDelete(), { danger: true }))));
      return frag;
    }

    function groupView(ctx) {
      const group = ctx.graph.groups.find((g) => g.id === [...ctx.selection.groups][0]);
      const frag = el('div', { class: 'nv-insp-body' });
      const title = el('input', { class: 'nv-input', type: 'text', maxlength: 120, 'aria-label': ui.T('nodes.group.title'), placeholder: ui.T('nodes.group.untitled') });
      title.value = group.title;
      title.addEventListener('input', () => cb.onGroup && cb.onGroup(group.id, { title: title.value }, { commit: false }));
      title.addEventListener('change', () => cb.onGroup && cb.onGroup(group.id, { title: title.value }, { commit: true }));
      widgets.set('__groupTitle', { set: (value) => { if (document.activeElement !== title) title.value = value || ''; } });
      const colors = el('div', { class: 'nv-swatches', role: 'radiogroup', 'aria-label': ui.T('nodes.group.color') });
      for (const color of graphLib.GROUP_COLORS) {
        const swatch = el('button', {
          type: 'button',
          class: `nv-swatch ${group.color === color ? 'is-active' : ''}`.trim(),
          dataset: { color },
          role: 'radio',
          'aria-checked': group.color === color ? 'true' : 'false',
          title: ui.T(`nodes.color.${color}`),
          'aria-label': ui.T(`nodes.color.${color}`)
        });
        swatch.addEventListener('click', () => cb.onGroup && cb.onGroup(group.id, { color }, { commit: true }));
        colors.append(swatch);
      }
      frag.append(section(ui.T('nodes.group.title'), ui.field(null, title)), section(ui.T('nodes.group.color'), colors));
      frag.append(
        section(
          null,
          el(
            'div',
            { class: 'nv-insp-buttons' },
            actionButton('x', ui.T('nodes.action.ungroup'), () => cb.onDelete && cb.onDelete()),
          )
        )
      );
      return frag;
    }

    function edgeView(ctx) {
      const reg = getReg();
      const edge = ctx.graph.edges.find((e) => e.id === ctx.selection.edge);
      const frag = el('div', { class: 'nv-insp-body' });
      const from = ctx.graph.nodes.find((n) => n.id === edge.from.node);
      const to = ctx.graph.nodes.find((n) => n.id === edge.to.node);
      const list = el('div', { class: 'nv-conn-list' });
      list.append(
        el('div', { class: 'nv-conn-row' }, el('span', { class: 'nv-conn-port', text: ui.T('nodes.inspector.from') }), el('span', { class: 'nv-conn-targets', text: from ? `${nodeTitle(from, reg)} · ${ui.portLabel(edge.from.port)}` : edge.from.node })),
        el('div', { class: 'nv-conn-row' }, el('span', { class: 'nv-conn-port', text: ui.T('nodes.inspector.to') }), el('span', { class: 'nv-conn-targets', text: to ? `${nodeTitle(to, reg)} · ${ui.portLabel(edge.to.port)}` : edge.to.node }))
      );
      frag.append(section(ui.T('nodes.inspector.connection'), list));
      frag.append(section(null, el('div', { class: 'nv-insp-buttons' }, actionButton('trash', ui.T('nodes.inspector.disconnect'), () => cb.onDisconnect && cb.onDisconnect(edge.id), { danger: true }))));
      return frag;
    }

    function workflowView(ctx) {
      const frag = el('div', { class: 'nv-insp-body' });
      if (!ctx.workflow) return frag;
      if (cb.run) {
        const runEl = el('div', { class: 'nv-insp-run-wrap' });
        runRefs = { runEl };
        frag.append(runEl);
        renderWorkflowRun(runEl);
      }
      const desc = el('textarea', { class: 'nv-input nv-textarea', rows: 4, maxlength: 2000, 'aria-label': ui.T('nodes.inspector.description'), placeholder: ui.T('nodes.inspector.descriptionPlaceholder') });
      desc.value = ctx.workflow.description || '';
      desc.addEventListener('input', () => cb.onWorkflowMeta && cb.onWorkflowMeta({ description: desc.value }, { commit: false }));
      desc.addEventListener('change', () => cb.onWorkflowMeta && cb.onWorkflowMeta({ description: desc.value }, { commit: true }));
      widgets.set('__desc', { set: (value) => { if (document.activeElement !== desc) desc.value = value || ''; } });
      const stats = el('div', { class: 'nv-stats' });
      const stat = (label, value) => el('div', { class: 'nv-stat' }, el('span', { class: 'nv-stat-value', text: String(value) }), el('span', { class: 'nv-stat-label', text: label }));
      stats.append(stat(ui.T('nodes.inspector.statNodes'), ctx.graph.nodes.length), stat(ui.T('nodes.inspector.statEdges'), ctx.graph.edges.length), stat(ui.T('nodes.inspector.statNotes'), ctx.graph.notes.length));
      const meta = [];
      if (ctx.workflow.updatedBy) meta.push(ui.T('nodes.inspector.updatedBy', { name: ctx.workflow.updatedBy }));
      frag.append(section(ui.T('nodes.inspector.workflow'), stats, meta.length ? el('div', { class: 'nv-hint', text: meta.join(' · ') }) : null));
      frag.append(section(ui.T('nodes.inspector.description'), desc));
      if (cb.app) frag.append(appPanel(ctx));
      const tips = el('ul', { class: 'nv-tips' });
      for (const key of ['nodes.tip.palette', 'nodes.tip.connect', 'nodes.tip.pan', 'nodes.tip.zoom', 'nodes.tip.undo']) tips.append(el('li', { text: ui.T(key) }));
      frag.append(section(ui.T('nodes.inspector.tips'), tips));
      return frag;
    }

    /* ---------- render ---------- */

    function signature(ctx) {
      const reg = getReg();
      const sel = ctx.selection;
      const parts = [ctx.workflow?.id || '', sel.nodes.size, sel.notes.size, sel.groups.size, sel.edge || ''];
      if (sel.nodes.size === 1 && !sel.notes.size && !sel.groups.size) {
        const node = ctx.graph.nodes.find((n) => n.id === [...sel.nodes][0]);
        if (node) {
          const def = reg.types.get(node.type);
          const connected = graphLib.incomingEdges(ctx.graph, node.id).map((edge) => `${edge.to.port}<${edge.from.node}.${edge.from.port}`).sort();
          const visible = def ? def.params.filter((p) => !p.internal && graphLib.isVisible(p.showIf, node, def, new Set(connected.map((c) => c.split('<')[0])), { ignoreParams: true })).map((p) => p.id) : [];
          const model = def && def.params.some((p) => p.dynamic === DYNAMIC) ? node.params.model : '';
          const variant = def?.portVariants ? node.params[def.portVariants.param] : '';
          const titleOf = (id) => {
            const n = ctx.graph.nodes.find((x) => x.id === id);
            return n ? n.title || n.type : '';
          };
          const sources = connected.map((c) => titleOf(c.split('<')[1].split('.')[0]));
          const outCount = graphLib.outgoingEdges(ctx.graph, node.id).length;
          const modelReady = model ? ui.peekModelDetail(model)?.state : '';
          const exposure = cb.app ? cb.app.signature(node.id) : '';
          parts.push(JSON.stringify(node.locked || null), ctx.workflow?.canManage, node.id, node.type, visible.join(','), connected.join(','), model, variant, modelReady, outCount, sources.join(','), exposure, JSON.stringify(node.itemEdits || {}));
        }
      } else if (sel.notes.size === 1 && sel.nodes.size === 0) {
        parts.push([...sel.notes][0]);
      } else if (sel.groups.size === 1 && sel.nodes.size === 0) {
        const group = ctx.graph.groups.find((g) => g.id === [...sel.groups][0]);
        parts.push(group?.id, group?.color);
      } else if (sel.edge) {
        const edge = ctx.graph.edges.find((e) => e.id === sel.edge);
        parts.push(JSON.stringify(edge));
      } else if (!sel.nodes.size && !sel.notes.size && !sel.groups.size) {
        parts.push(ctx.graph.nodes.length, ctx.graph.edges.length, ctx.graph.notes.length, cb.app ? cb.app.signature() : '');
      }
      return parts.join('|');
    }

    function syncValues(ctx) {
      const reg = getReg();
      const sel = ctx.selection;
      if (sel.nodes.size === 1 && !sel.notes.size && !sel.groups.size) {
        const node = ctx.graph.nodes.find((n) => n.id === [...sel.nodes][0]);
        if (!node) return;
        const def = reg.types.get(node.type);
        const effective = def ? graphLib.effectiveParams(def, node) : {};
        for (const [id, widget] of widgets) {
          if (id === '__title') widget.set(node.title);
          else widget.set(effective[id]);
        }
        if (gates.length) applyGates(ctx.graph, node, def, new Set(graphLib.incomingEdges(ctx.graph, node.id).map((edge) => edge.to.port)));
        const convert = host.querySelector('[data-motion-convert]');
        if (convert) convert.hidden = !graphLib.canConvertMotionHtml(reg, ctx.graph, node.id);
        const model = def && def.params.some((p) => p.dynamic === DYNAMIC) ? ui.peekModelDetail(String(effective.model || '')) : null;
        if (model && model.state === 'ready') {
          // Dynamic widgets keep their own state; values are re-read only on rebuild (signature change).
        }
      } else if (sel.notes.size === 1) {
        const note = ctx.graph.notes.find((n) => n.id === [...sel.notes][0]);
        widgets.get('__note')?.set(note?.text);
      } else if (sel.groups.size === 1) {
        const group = ctx.graph.groups.find((g) => g.id === [...sel.groups][0]);
        widgets.get('__groupTitle')?.set(group?.title);
      } else if (!sel.nodes.size && !sel.notes.size && !sel.groups.size && !sel.edge) {
        widgets.get('__desc')?.set(ctx.workflow?.description);
      }
    }

    // Which view the inspector shows (workflow, node, note, group or connection): focus and scroll position are only carried
    // over to a rebuilt form of the same view, never into another selection.
    function viewId(ctx) {
      const sel = ctx.selection;
      return [ctx.workflow?.id || '', [...sel.nodes].join(','), [...sel.notes].join(','), [...sel.groups].join(','), sel.edge || ''].join('|');
    }

    const FIELD_TAGS = 'input, textarea, select';

    // The field of the inspector that has the focus, so that it can be found again in a rebuilt form: its label and its place
    // among the fields with that label, the cursor or selection and the scroll position of the field and of the inspector.
    function captureFocus() {
      const active = document.activeElement;
      if (!active || active === document.body || !host.contains(active) || !active.matches(FIELD_TAGS)) return null;
      const label = active.getAttribute('aria-label') || '';
      const same = [...host.querySelectorAll(active.tagName)].filter((item) => (item.getAttribute('aria-label') || '') === label);
      let start = null;
      let end = null;
      let direction = 'none';
      try {
        start = active.selectionStart;
        end = active.selectionEnd;
        direction = active.selectionDirection || 'none';
      } catch (_) {
        /* not a text field (number, checkbox ...) */
      }
      return { tag: active.tagName, label, index: Math.max(0, same.indexOf(active)), start, end, direction, scrollTop: active.scrollTop, hostScroll: host.scrollTop };
    }

    function restoreFocus(saved) {
      if (!saved) return;
      const same = [...host.querySelectorAll(saved.tag.toLowerCase())].filter((item) => (item.getAttribute('aria-label') || '') === saved.label && !item.closest('[hidden]'));
      const target = same[saved.index] || same[0];
      host.scrollTop = saved.hostScroll;
      if (!target || target.disabled) return;
      try {
        target.focus({ preventScroll: true });
      } catch (_) {
        target.focus();
      }
      if (saved.start !== null && saved.start !== undefined) {
        try {
          target.setSelectionRange(saved.start, saved.end, saved.direction);
        } catch (_) {
          /* the field has no cursor */
        }
      }
      target.scrollTop = saved.scrollTop;
      host.scrollTop = saved.hostScroll;
    }

    let lastViewId = null;

    function render(ctx, options = {}) {
      current = { ...ctx, node: ctx.graph.nodes.find((n) => n.id === [...ctx.selection.nodes][0]) };
      if (!getReg()) return;
      const key = signature(ctx);
      if (!options.force && key === lastKey) {
        syncValues(ctx);
        return;
      }
      lastKey = key;
      // A rebuild while someone types (a connection arrived, the model description came in ...) keeps the field, the cursor
      // and the scroll position of the same view.
      const view = viewId(ctx);
      const saved = view === lastViewId ? captureFocus() : null;
      lastViewId = view;
      clearWidgets();
      actionsSlot = null;
      runRefs = null;
      host.textContent = '';
      const sel = ctx.selection;
      const refresh = () => render(current, { force: true });
      let built;
      if (sel.edge && !sel.nodes.size && !sel.notes.size && !sel.groups.size && ctx.graph.edges.some((e) => e.id === sel.edge)) built = edgeView(ctx);
      else if (sel.nodes.size === 1 && !sel.notes.size && !sel.groups.size) built = nodeView(ctx, refresh);
      else if (sel.notes.size === 1 && !sel.nodes.size && !sel.groups.size) built = noteView(ctx);
      else if (sel.groups.size === 1 && !sel.nodes.size && !sel.notes.size) built = groupView(ctx);
      else if (sel.nodes.size + sel.notes.size + sel.groups.size > 1) built = multiView(ctx);
      else built = workflowView(ctx);
      host.append(built);
      restoreFocus(saved);
      if (callbacksRendered) callbacksRendered(actionsSlot, ctx);
    }

    let callbacksRendered = cb.onRendered || null;

    return {
      render,
      refreshRun,
      renderHistory,
      getActionsSlot: () => actionsSlot,
      invalidate: () => {
        lastKey = null;
      },
      dispose: () => {
        stopModelWatch();
        clearWidgets();
      }
    };
  }

  OCD.inspector = { createInspector, approvedNodes, affectedApprovals, warnApprovalChanges, installApprovalGuard };
})(window);
