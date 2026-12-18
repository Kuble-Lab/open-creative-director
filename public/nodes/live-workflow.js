'use strict';

// Only allowlisted kinds, titles, text and typed links enter the editor. Never
// forward model-supplied params, asset URLs or operations on existing nodes.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.OCDNodes.liveWorkflow = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  // node type, literal text parameter, optional input for a previous text output
  const kinds = new Map([
    ['prompt', ['input.prompt', 'prompt']],
    ['text', ['input.text', 'text']],
    ['research', ['llm.research', 'topic', 'topic']],
    ['script', ['llm.chat', 'prompt', 'prompt']],
    ['image', ['image.generate', 'prompt', 'prompt']],
    ['video', ['video.generate', 'prompt', 'prompt']],
    ['speech', ['audio.tts', 'text', 'text']],
    ['music', ['audio.music', 'prompt', 'prompt']],
    ['file_upload', ['input.document']],
    ['image_upload', ['input.image']],
    ['video_upload', ['input.video']],
    ['audio_upload', ['input.audio']],
    ['read_document', ['doc.read']],
    ['explainer', ['explainer.plan', 'brief', 'text']],
    ['result', ['output.result', 'label', 'inputs']]
  ]);
  const clean = (value, length) => typeof value === 'string' ? value.trim().slice(0, length) : '';

  // Choose ports from the actual output type, never from a spoken file name.
  function destination(kind, textPort, output) {
    if (kind === 'result') return 'inputs';
    if (output === 'document[]' && (kind === 'read_document' || kind === 'explainer')) return 'documents';
    if (output === 'text') return textPort;
    if (output === 'image' && kind === 'video') return 'first_frame';
    if (output === 'image' && kind === 'image') return 'images';
    if (output === 'video' && kind === 'video') return 'ref_videos';
    if (output === 'video' && kind === 'music') return 'match';
    if (output === 'audio' && kind === 'video') return 'ref_audios';
    return null;
  }

  function prepare(args, deps) {
    const steps = args?.steps;
    if (!Array.isArray(steps) || !steps.length || steps.length > 8) throw new Error('Expected 1 to 8 steps');
    const reg = deps.getReg();
    const nodes = [], edges = [];
    const existing = deps.getGraph().nodes;
    for (const step of steps) {
      const spec = kinds.get(step?.kind);
      if (!spec) throw new Error('Unknown step');
      const [type, param, textPort] = spec;
      const def = reg.types.get(type);
      if (!def || def.restricted) throw new Error('Step unavailable');
      const ref = 'step' + (nodes.length + 1);
      const label = clean(step.title, 80) || type;
      const text = clean(step.text, 1800);
      const params = {};
      let linkedText = false;
      if (step.from_step !== undefined && (!Number.isInteger(step.from_step) || step.from_step < 1 || step.from_step > nodes.length)) {
        throw new Error('Invalid step reference');
      }
      if (step.from_step || step.from_node) {
        const old = clean(step.from_node, 120);
        if (old && step.from_step) throw new Error('Choose one input');
        if (!old && !step.from_step) throw new Error('Invalid node reference');
        const source = old ? existing.find(n => n.id === old) : nodes[step.from_step - 1];
        const outputs = reg.types.get(source?.type)?.outputs || [];
        const port = outputs.find(p => !p.hidden && destination(step.kind, textPort, p.type));
        if (!source || !port) throw new Error('Incompatible source');
        const input = destination(step.kind, textPort, port.type);
        linkedText = port.type === 'text' && input === param;
        edges.push({ from: old ? { node: old, port: port.id } : { ref: source.ref, port: port.id }, to: { ref, port: input } });
      }
      if (step.kind === 'result' && !step.from_step && !step.from_node) throw new Error('Missing result input');
      // Upload values and paths can come only from the editor's own file picker.
      if (param && text && !linkedText) params[param] = text;
      if (linkedText && step.kind === 'script' && text) params.system = text;
      nodes.push({ ref, type, label, params });
    }
    return { insert: { nodes, edges }, revision: deps.historyRevision() };
  }

  function createActivity(deps, proposal) {
    const { el, T, icon } = deps.OCD.ui;
    const t = (key, vars) => T(`nodes.live.${key}`, vars);
    const host = deps.activityHost || el('section', { class: 'nv-live-work hidden' });
    const last = el('div', { class: 'nv-live-last', role: 'status', 'aria-live': 'polite' });
    const list = el('ol', { class: 'nv-live-history hidden' });
    const more = el('button', { type: 'button', class: 'nv-btn nv-btn-sm', text: t('history'), 'aria-expanded': 'false' });
    const jump = el('button', { type: 'button', class: 'nv-btn nv-btn-sm hidden', text: t('showNode') });
    const dismiss = el('button', { type: 'button', class: 'nv-icon-btn hidden', 'aria-label': T('nodes.common.close') }, icon('x', 15));
    const undo = el('button', { type: 'button', class: 'nv-btn nv-btn-sm nv-live-undo hidden', text: T('nodes.assistant.undo') });
    const title = el('strong', { class: 'nv-live-work-title', text: t('activity') });
    const line = el('div', { class: 'nv-live-work-line' }, icon('audio', 16), title, last, undo, jump, more, dismiss);
    const links = el('div', { class: 'nv-live-links hidden' });
    host.replaceChildren(line, links, list, proposal);
    const history = [];
    let currentId = null, targets = [], previous = '', ended = false;
    let insertion = null;
    const documents = new Map();
    function rememberInsertion(action) {
      insertion = action;
      undo.classList.toggle('hidden', !action);
    }
    undo.addEventListener('click', () => {
      if (!insertion || deps.getWorkflowId() !== currentId || deps.isRunActive()) return;
      const action = insertion;
      rememberInsertion(null);
      const undone = action.undo();
      const text = undone ? t('undone') : t('stale');
      if (ended) { last.textContent = text; mark([]); }
      else add(text);
    });
    const label = id => {
      const node = deps.getGraph().nodes.find(item => item.id === id);
      if (!node) return '';
      const def = deps.getReg()?.types.get(node.type);
      return clean(node.title, 70) || (def ? deps.OCD.ui.typeLabel(def) : node.type);
    };
    function expand(show) {
      list.classList.toggle('hidden', !show);
      more.setAttribute('aria-expanded', String(show));
      more.textContent = t(show ? 'hideHistory' : 'history');
    }
    function mark(ids) {
      targets = ids.filter(id => label(id));
      jump.classList.toggle('hidden', !targets.length);
      documents.clear();
      const uploads = targets.filter(id => {
        const node = deps.getGraph().nodes.find(item => item.id === id);
        if (node?.type === 'input.document') documents.set(id, node.params?.assets?.length || 0);
        return ['input.document', 'input.image', 'input.video', 'input.audio'].includes(node?.type);
      });
      links.classList.toggle('hidden', targets.length < 2 && !uploads.length);
      const choose = uploads.slice(0, 8).map(id => {
        const text = uploads.length > 1 ? t('chooseFor', { name: label(id) }) : t('chooseFile');
        const button = el('button', { type: 'button', class: 'nv-btn nv-btn-sm nv-live-file', title: text },
          icon('upload', 14), el('span', { text }));
        button.addEventListener('click', () => {
          if (currentId === deps.getWorkflowId() && targets.includes(id)) deps.pickLiveFile?.(id);
        });
        return button;
      });
      links.replaceChildren(...choose, ...targets.slice(0, 8).map(id => {
        const item = el('button', { type: 'button', class: 'nv-btn nv-btn-sm', text: label(id) });
        item.addEventListener('click', () => {
          if (currentId !== deps.getWorkflowId() || !label(id)) return;
          deps.markLiveNodes?.([id]);
          deps.showLiveNodes?.([id]);
        });
        return item;
      }));
      deps.markLiveNodes?.(targets);
    }
    function clear() {
      currentId = null;
      rememberInsertion(null);
      previous = '';
      history.length = 0;
      mark([]);
      expand(false);
      last.textContent = '';
      list.replaceChildren();
      host.classList.add('hidden');
    }
    function add(text, ids = []) {
      if (ended || !currentId || deps.getWorkflowId() !== currentId) return;
      const signature = JSON.stringify([text, ids]);
      if (previous === signature) return;
      previous = signature;
      last.textContent = text;
      mark(ids);
      const now = new Date();
      const time = [now.getHours(), now.getMinutes(), now.getSeconds()].map(n => String(n).padStart(2, '0')).join(':');
      history.unshift({ text, time });
      history.length = Math.min(30, history.length);
      list.replaceChildren(...history.map(item => el('li', {}, el('time', { text: item.time }), el('span', { text: item.text }))));
    }
    function start() {
      clear();
      currentId = deps.getWorkflowId();
      ended = false;
      dismiss.classList.add('hidden');
      host.classList.remove('hidden');
      host.classList.remove('is-ended');
      title.textContent = t('activity');
      add(t('idle'));
    }
    function end() {
      if (!currentId) return;
      ended = true;
      deps.markLiveNodes?.([]);
      host.classList.add('is-ended');
      dismiss.classList.remove('hidden');
      title.textContent = t('ended');
    }
    function tool(name, args, result, failed) {
      if (name === 'insert_workflow') {
        if (failed || !result.inserted) return add(t('notInserted'));
        const ids = result.nodes.map(n => n.id);
        const file = result.nodes.some(node => node.type === 'input.document');
        add(t(file ? 'documentInserted' : 'inserted', { count: ids.length }), ids);
        deps.showLiveNodes?.(ids);
        return;
      }
      if (failed) return add(t('toolFailed'));
      switch (name) {
        case 'google_search_call': return add(t('searching'));
        case 'google_search_result': return add(t('searched'));
        case 'get_context':
          return add(result.timeline ? t('readClip', { clip: result.timeline.clip, time: result.timeline.seconds }) :
            t('read', { count: result.node_count }), deps.getSelection());
        case 'get_research':
          return add(t(result.available ? 'researchRead' : 'researchNotReady'), [args?.node_id]);
        case 'prepare_run': return add(t('runProposed', { name: label(args?.node_id) }), [args?.node_id]);
        case 'draft_request': return add(t('drafted'));
        case 'draft_feedback': return add(t('feedbackDrafted'));
        case 'dismiss_proposal': return add(t('withdrawn'));
      }
    }
    function reconcile() {
      if (insertion && (insertion.revision !== deps.historyRevision() || deps.isRunActive())) rememberInsertion(null);
      if (!currentId || currentId !== deps.getWorkflowId() || !targets.length) return;
      for (const [id, lastCount] of documents) {
        const node = deps.getGraph().nodes.find(item => item.id === id);
        const count = node?.params?.assets?.length || 0;
        documents.set(id, count);
        if (count > lastCount) {
          if (ended) last.textContent = t('documentAdded');
          else add(t('documentAdded'), targets);
          break;
        }
      }
      if (targets.some(id => !label(id)) && targets.some(id => label(id))) mark(targets);
      if (targets.every(id => !label(id))) {
        if (ended) mark([]);
        else add(t('removed'));
      }
    }
    function event(e) {
      if (!e || !currentId || ended) return;
      if (e.type === 'run_started') add(t('runStarted'), e.targets || []);
      if (e.type === 'run_approval' && e.approval) add(t('approval'));
      if (e.type === 'node_status') {
        const name = label(e.nodeId);
        if (!name) return;
        const action = { running: 'runningNode', waiting_job: 'runningNode', done: 'finishedNode', cached: 'cachedNode', error: 'failedNode' }[e.status];
        if (action) add(t(action, { name }), [e.nodeId]);
      }
      if (e.type === 'run_finished') {
        const result = ['completed', 'failed', 'cancelled', 'interrupted'].includes(e.status) ? e.status : 'finished';
        add(t('run') + ' · ' + T(`nodes.run.result.${result}`), targets);
      }
    }
    more.addEventListener('click', () => expand(more.getAttribute('aria-expanded') !== 'true'));
    dismiss.addEventListener('click', clear);
    jump.addEventListener('click', () => {
      if (currentId !== deps.getWorkflowId()) return;
      mark(targets);
      if (targets.length) deps.showLiveNodes?.(targets);
    });
    return { host, add, start, end, clear, event, tool, reconcile, rememberInsertion, collapse: () => expand(false) };
  }

  return { prepare, createActivity };
});
