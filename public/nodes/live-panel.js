'use strict';

(function (global) {
  const OCD = global.OCDNodes;

  function createPanel(deps, appendDraft) {
    const { el, icon, T } = OCD.ui;
    const t = (key, vars) => T(`nodes.live.${key}`, vars);
    const button = (key, handler, primary = false) => el('button', {
      type: 'button', class: 'nv-btn nv-btn-sm' + (primary ? ' nv-btn-primary' : ''), text: t(key), onclick: handler
    });
    const row = (...children) => el('div', { class: 'nv-live-row' }, ...children);
    const note = (text = '') => el('p', { class: 'nv-live-note', text });
    const hide = (node, hidden) => node.classList.toggle('hidden', hidden);
    const header = el('button', { type: 'button', class: 'nv-live-toggle', 'aria-expanded': 'false' },
      icon('audio', 16), el('span', { text: t('title') }));
    const model = el('select', { class: 'nv-input nv-select', 'aria-label': t('model') },
      el('option', { value: 'gemini-live-duplex-1', text: 'Gemini Live Duplex 1' }),
      el('option', { value: 'gemini-live-1', text: 'Gemini Live 1' }));
    const share = el('input', { type: 'checkbox' });
    const research = el('input', { type: 'checkbox' });
    const allow = el('label', { class: 'nv-live-option' }, research, t('research'));
    const screen = el('label', { class: 'nv-live-option' }, share, t('share'));
    const start = button('start', begin, true);
    const setup = el('div', { class: 'nv-live-stack' }, model, note(t('notice')), screen, start);
    const state = el('span', { role: 'status', class: 'nv-live-status' });
    const timer = el('span', { class: 'nv-live-time' });
    const muted = button('mute', toggleMute);
    const stop = button('stop', finish);
    const audio = el('audio', { autoplay: true, playsinline: true });
    const listen = button('listen', () => audio.play().then(() => hide(listen, true)).catch(() => {}));
    const user = note(), bot = note(), run = note();
    const proposal = el('div', { class: 'nv-live-proposal hidden' });
    const active = el('div', { class: 'nv-live-stack hidden' }, row(state, timer), row(muted, stop, listen), allow, user, bot, run, proposal);
    const error = el('p', { role: 'alert', class: 'nv-live-error' });
    const content = el('div', { class: 'nv-live-content hidden' }, setup, active, error, audio);
    const root = el('section', { class: 'nv-live' }, header, content);
    let session = null, isMuted = false, pending = null;
    let workflowId = null, check = null;
    header.addEventListener('click', () => {
      const expand = header.getAttribute('aria-expanded') !== 'true';
      header.setAttribute('aria-expanded', String(expand));
      hide(content, !expand);
      check?.abort();
      if (!expand) return;
      error.textContent = '';
      const controller = new AbortController();
      check = controller;
      start.disabled = true;
      // Check the workflow and key before requesting access to a microphone or screen.
      OCD.api.startLive(deps.getWorkflowId(), { check: true }, controller.signal).then(result => {
        if (controller.signal.aborted) return;
        start.disabled = !result.ready;
        if (!result.ready) error.textContent = t('key');
      }).catch(errorInfo => {
        if (!controller.signal.aborted) error.textContent = t(errorInfo.status === 403 ? 'forbidden' : 'connection');
      });
    });
    function finish() { session?.stop(); }

    function toggleMute() {
      isMuted = !isMuted;
      session?.mute(isMuted);
      muted.textContent = t(isMuted ? 'unmute' : 'mute');
      muted.setAttribute('aria-pressed', String(isMuted));
      state.textContent = t(isMuted ? (share.checked ? 'mutedSharing' : 'muted') : (share.checked ? 'sharing' : 'listening'));
    }

    function propose(value) {
      pending = value;
      proposal.replaceChildren();
      hide(proposal, !value);
      if (!value) return;
      const isRun = value.kind === 'run';
      const accept = button(isRun ? 'review' : 'copy', () => {
        if (!session || pending !== value || deps.getWorkflowId() !== workflowId) return;
        if (!isRun) {
          if (!appendDraft(value.text)) { error.textContent = t('full'); return; }
          return propose(null);
        }
        propose(null);
        if (deps.isRunActive() || deps.historyRevision() !== value.revision ||
            !deps.getGraph().nodes.some(node => node.id === value.id)) {
          error.textContent = t('stale');
          return;
        }
        Promise.resolve(deps.startRun({ mode: 'node', nodeIds: [value.id], force: false, manualApproval: true }))
          .catch(() => { if (session) error.textContent = t('stale'); });
      }, true);
      proposal.append(note(isRun ? t('target', { label: value.label }) : value.text), row(accept, button('discard', () => propose(null))));
    }

    function refresh() {
      if (!session) return;
      const status = deps.getRun();
      const label = status.active ? 'running' : status.status;
      run.textContent = ['running', 'completed', 'failed', 'cancelled', 'interrupted', 'finished'].includes(label)
        ? t('run') + ' · ' + T(`nodes.run.result.${label}`) : '';
      if (pending?.kind === 'run' && (status.active || deps.historyRevision() !== pending.revision)) propose(null);
    }

    function reset(reason = '') {
      session = null;
      workflowId = null;
      header.disabled = false;
      root.classList.remove('is-live');
      hide(setup, false);
      hide(active, true);
      share.checked = research.checked = false;
      propose(null);
      user.textContent = bot.textContent = run.textContent = timer.textContent = '';
      error.textContent = reason ? t(reason) : '';
      content.scrollTop = 0;
      OCD.timelineUi?.current()?.liveEnded?.();
    }

    function begin() {
      if (session || start.disabled || !deps.getWorkflowId()) return;
      workflowId = deps.getWorkflowId();
      error.textContent = '';
      header.disabled = true;
      hide(setup, true);
      hide(active, false);
      hide(listen, true);
      root.classList.add('is-live');
      state.textContent = t('connecting');
      isMuted = false;
      muted.disabled = true;
      muted.textContent = t('mute');
      muted.setAttribute('aria-pressed', 'false');
      const timeline = () => {
        const current = OCD.timelineUi?.current();
        return current?.workflowId === workflowId ? current : null;
      };
      session = OCD.liveDirector.createSession({
        workflowId, model: model.value, lang: deps.getLang(), share: share.checked, audio,
        timeline, propose, getResearch: deps.getResearch, allowResearch: () => research.checked,
        getGraph: deps.getGraph, getSelection: deps.getSelection,
        getRun: deps.getRun, historyRevision: deps.historyRevision,
        getWorkflowId: deps.getWorkflowId, negotiate: OCD.api.startLive,
        onCaption({ source, text }) {
          const line = source === 'user' ? user : bot;
          line.textContent = (source === 'user' ? t('you') : 'Gemini') + ' · ' + text;
          line.scrollTop = line.scrollHeight;
        },
        onEnd: reset,
        onOpen() {
          muted.disabled = false;
          state.textContent = t(share.checked ? 'sharing' : 'listening');
          timer.textContent = '00:00';
          refresh();
        },
        onBlocked() { hide(listen, false); },
        onTime(seconds) {
          timer.textContent = [Math.floor(seconds / 60), seconds % 60].map(n => String(n).padStart(2, '0')).join(':');
        }
      });
      session.start().catch(() => { finish(); error.textContent = t('connection'); });
    }

    function clear() {
      check?.abort();
      if (session) finish();
      else reset();
      header.setAttribute('aria-expanded', 'false');
      hide(content, true);
    }
    return { root, clear, refresh, running: () => Boolean(session) };
  }

  OCD.livePanel = { createPanel };
})(window);
