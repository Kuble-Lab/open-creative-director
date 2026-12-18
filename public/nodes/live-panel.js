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
      icon('microphone', 17), el('span', { text: t('title') }), icon('chevron-down', 15, 'nv-live-chevron'));
    const model = el('select', { class: 'nv-input nv-select', 'aria-label': t('model') },
      el('option', { value: 'gemini-live-duplex-1', text: 'Gemini Live Duplex 1' }),
      el('option', { value: 'gemini-live-1', text: 'Gemini Live 1' }));
    const research = el('input', { type: 'checkbox' });
    const allow = el('label', { class: 'nv-live-option' }, research, t('research'));
    const action = (key, symbol, handler) => el('button', {
      type: 'button', class: 'nv-btn nv-btn-primary nv-live-action', onclick: handler
    }, icon(symbol, 17), el('span', { text: t(key) }));
    const start = action('start', 'microphone', begin);
    const setup = el('div', { class: 'nv-live-stack hidden' },
      el('label', { class: 'nv-live-model' }, el('span', { text: t('model') }), model), start, note(t('notice')));
    const configure = action('configure', 'key', async () => {
      screen.stop();
      configure.disabled = true;
      try {
        if (!(await deps.configureGemini())) error.textContent = t('settingsFailed');
      } catch {
        error.textContent = t('settingsFailed');
      } finally {
        configure.disabled = false;
      }
    });
    const retry = button('retry', checkKey);
    const studio = el('a', { class: 'nv-live-studio', href: 'https://aistudio.google.com/apikey', target: '_blank',
      rel: 'noopener noreferrer', text: t('studio') });
    const info = el('p', { class: 'nv-live-note', role: 'status' });
    const gate = el('div', { class: 'nv-live-stack' }, info, configure, row(studio, retry));
    start.disabled = true;
    const state = el('span', { role: 'status', class: 'nv-live-status' });
    const timer = el('span', { class: 'nv-live-time' });
    const muted = button('mute', toggleMute);
    const stop = button('stop', finish);
    const audio = el('audio', { autoplay: true, playsinline: true });
    const listen = button('listen', () => audio.play().then(() => hide(listen, true)).catch(() => {}));
    const user = note(), bot = note(), run = note();
    const proposal = el('div', { class: 'nv-live-proposal hidden' });
    const activity = OCD.liveWorkflow.createActivity(deps, proposal);
    const expand = button('details', () => showConversation(!root.classList.contains('is-expanded')));
    expand.classList.add('nv-live-expand');
    const active = el('div', { class: 'nv-live-stack nv-live-controls hidden' }, row(state, timer), row(muted, stop, listen, expand));
    const details = el('div', { class: 'nv-live-stack nv-live-details hidden' }, allow, user, bot, run);
    const error = el('p', { role: 'alert', class: 'nv-live-error' });
    const video = el('video', { class: 'nv-live-preview hidden', muted: true, playsinline: true, 'aria-label': t('screenPreview') });
    const screenAction = button('pickScreen', () => {
      if (screenState === 'idle') screen.choose();
      else screen.stop();
    });
    const screenInfo = el('p', { class: 'nv-live-note', role: 'status' });
    const copyLink = button('copyLink', async () => {
      const id = deps.getWorkflowId();
      if (!id) return;
      const url = global.location.origin + global.location.pathname + '#w=' + encodeURIComponent(id) + '&assistant=1';
      try {
        await global.navigator.clipboard.writeText(url);
        copyLink.textContent = t('copied');
      } catch { screenInfo.textContent = url; }
    });
    const screenBox = el('div', { class: 'nv-live-screen hidden' }, row(screenAction, copyLink), video, screenInfo);
    const content = el('div', { id: 'live-setup', class: 'nv-live-content hidden' }, gate, error, setup, active, screenBox, details, audio);
    header.setAttribute('aria-controls', content.id);
    const root = el('section', { class: 'nv-live' }, header, content);
    if (!deps.activityHost) root.append(activity.host);

    function showConversation(full) {
      root.classList.toggle('is-expanded', full);
      expand.textContent = t(full ? 'showCanvas' : 'details');
      expand.setAttribute('aria-expanded', String(full));
    }
    let session = null, isMuted = false, pending = null;
    let workflowId = null, check = null, connected = false, screenState = 'idle';
    const screen = OCD.liveScreen.createScreen({
      video,
      onState(next, problem) {
        screenState = next;
        showScreen(problem);
        paintStatus();
      }
    }, global);

    function paintStatus() {
      if (!connected) return;
      const sharing = screenState === 'sending';
      state.textContent = t(isMuted ? (sharing ? 'mutedSharing' : 'muted') : (sharing ? 'sharing' : 'listening'));
    }

    function showScreen(problem) {
      const available = screen.available();
      const picked = ['preparing', 'preview', 'sending'].includes(screenState);
      const selecting = screenState === 'selecting';
      hide(video, !picked);
      hide(screenAction, !available);
      hide(copyLink, available && !problem);
      copyLink.textContent = t('copyLink');
      screenAction.textContent = t(picked ? (connected ? 'endShare' : 'endPreview') :
        selecting ? 'cancelShare' : connected ? 'share' : 'pickScreen');
      screenAction.classList.toggle('nv-btn-danger-ghost', picked);
      const hint = problem || (!available ? 'screenUnavailable' : selecting ? 'screenSelecting' :
        screenState === 'sending' ? 'screenSending' :
        screenState === 'preparing' ? 'screenPreparing' : picked ? (connected ? 'screenPreparing' : 'screenLocal') : '');
      screenInfo.textContent = hint ? t(hint) : '';
      screenInfo.classList.toggle('nv-live-error', Boolean(problem));
      if (picked || problem) screenBox.scrollIntoView?.({ block: 'nearest' });
    }

    function showAccessProblem(reason) {
      const admin = Boolean(deps.canConfigureGemini?.());
      const keyIssue = ['key', 'auth', 'access'].includes(reason);
      const msg = !admin && keyIssue ? 'adminKey' : reason;
      gateState(msg, admin && keyIssue, reason !== 'forbidden' && !(admin && reason === 'key'));
      hide(screenBox, reason === 'forbidden');
      if (reason !== 'forbidden') showScreen();
    }

    function gateState(message, canSetUp = false, canRetry = false) {
      hide(setup, true);
      start.disabled = true;
      info.textContent = t(message);
      hide(configure, !canSetUp);
      hide(studio, !canSetUp);
      hide(retry, !canRetry);
      hide(gate, false);
    }

    function checkKey() {
      const id = deps.getWorkflowId();
      if (!id || session || header.getAttribute('aria-expanded') !== 'true') return;
      check?.abort();
      const controller = new AbortController();
      check = controller;
      error.textContent = '';
      screen.stop();
      hide(screenBox, true);
      gateState('checking');
      // Opening the assistant never requests microphone or screen access.
      OCD.api.startLive(id, { check: true }, controller.signal).then(result => {
        if (controller.signal.aborted || deps.getWorkflowId() !== id) return;
        if (!result.ready) return showAccessProblem(result.reason || 'key');
        hide(screenBox, false);
        showScreen();
        hide(gate, true);
        hide(setup, false);
        content.scrollTop = 0;
        start.disabled = false;
      }).catch(errorInfo => {
        if (!controller.signal.aborted && deps.getWorkflowId() === id) {
          showAccessProblem(errorInfo.status === 403 ? 'forbidden' : errorInfo.code === 'RATE_LIMITED' ? 'rate' : 'checkFailed');
        }
      });
    }

    function show() {
      header.setAttribute('aria-expanded', 'true');
      hide(content, false);
      content.scrollTop = 0;
      checkKey();
    }

    header.addEventListener('click', () => {
      if (session) return;
      if (header.getAttribute('aria-expanded') !== 'true') return show();
      clear();
    });

    function finish() { session?.stop(); }

    function toggleMute() {
      isMuted = !isMuted;
      session?.mute(isMuted);
      muted.textContent = t(isMuted ? 'unmute' : 'mute');
      muted.setAttribute('aria-pressed', String(isMuted));
      paintStatus();
    }

    function insertWorkflow(args) {
      if (!connected || !session || deps.getWorkflowId() !== workflowId || deps.blockLiveInsert?.()) return null;
      const prepared = OCD.liveWorkflow.prepare(args, deps);
      const action = deps.insertLiveNodes(prepared);
      if (!action) return null;
      propose(null);
      showConversation(false);
      activity.collapse();
      activity.rememberInsertion(action);
      return action.nodeIds.map((id, index) => {
        const { label, type } = prepared.insert.nodes[index];
        return { id, type, title: label, configured: deps.getReg().types.get(type)?.available === true };
      });
    }

    function propose(value) {
      pending = value;
      proposal.replaceChildren();
      hide(proposal, !value);
      if (!value) return;
      activity.collapse();
      showConversation(false);
      const isRun = value.kind === 'run';
      const accept = button(isRun ? 'review' : 'copy', () => {
        if (!session || pending !== value || deps.getWorkflowId() !== workflowId) return;
        if (value.kind === 'request') {
          showConversation(true);
          if (!appendDraft(value.text)) { error.textContent = t('full'); return; }
          activity.add(t('copiedDraft'));
          return propose(null);
        }
        if (deps.isRunActive() || deps.historyRevision() !== value.revision) {
          propose(null);
          return activity.add(t('stale'));
        }
        propose(null);
        if (!deps.getGraph().nodes.some(node => node.id === value.id)) return activity.add(t('stale'));
        activity.add(t('reviewing', { name: value.label }), [value.id]);
        Promise.resolve(deps.startRun({ mode: 'node', nodeIds: [value.id], force: false, manualApproval: true }))
          .catch(() => { if (session) activity.add(t('stale')); });
      }, true);
      const discard = button('discard', () => {
        if (pending !== value) return;
        propose(null);
        activity.add(t('withdrawn'));
      });
      proposal.append(note(isRun ? t('target', { label: value.label }) : value.text),
        row(accept, discard));
    }

    function assistantResult(message) {
      if (!connected) return;
      const ids = [...(message.card?.nodeIds || []), ...(message.editCard?.adopted ? message.editCard.nodeIds : [])];
      if (ids.length) activity.add(t('edited', { count: ids.length }), ids);
      else if (message.runCard) activity.add(t('textRun'));
      else activity.add(t('textNoChange'));
    }

    function refresh(event) {
      if (!event || event.type === 'run_started') activity.reconcile();
      if (!session) return;
      activity.event(event);
      const status = deps.getRun();
      const label = status.active ? 'running' : status.status;
      run.textContent = ['running', 'completed', 'failed', 'cancelled', 'interrupted', 'finished'].includes(label)
        ? t('run') + ' · ' + T(`nodes.run.result.${label}`) : '';
      if (pending && pending.kind !== 'request' && (status.active || deps.historyRevision() !== pending.revision)) {
        propose(null);
        activity.add(t('stale'));
      }
    }

    function reset(reason = '') {
      session = null;
      if (connected) {
        if (pending) activity.add(t('withdrawn'));
        activity.end();
      }
      connected = false;
      root.classList.remove('is-connected');
      showConversation(false);
      screen.stop();
      workflowId = null;
      header.disabled = false;
      root.classList.remove('is-live');
      hide(setup, false);
      hide(gate, true);
      hide(active, true);
      hide(screenBox, false);
      hide(details, true);
      research.checked = false;
      propose(null);
      user.textContent = bot.textContent = run.textContent = timer.textContent = '';
      error.textContent = reason ? t(reason) : '';
      content.scrollTop = 0;
      OCD.timelineUi?.current()?.liveEnded?.();
      if (['key', 'auth', 'access', 'forbidden'].includes(reason)) {
        error.textContent = '';
        showAccessProblem(reason);
      }
      if (['micDenied', 'micBusy', 'micMissing', 'micFailed', 'micTimeout', 'unsupported', 'transport', 'signal'].includes(reason)) hide(copyLink, false);
    }

    function begin() {
      if (session || start.disabled || !deps.getWorkflowId()) return;
      workflowId = deps.getWorkflowId();
      error.textContent = '';
      activity.clear();
      header.disabled = true;
      hide(setup, true);
      hide(active, false);
      hide(listen, true);
      root.classList.add('is-live');
      state.textContent = t('requestMic');
      content.scrollTop = 0;
      hide(screenBox, true);
      isMuted = false;
      muted.disabled = true;
      muted.textContent = t('mute');
      muted.setAttribute('aria-pressed', 'false');
      const timeline = () => {
        const current = OCD.timelineUi?.current();
        return current?.workflowId === workflowId ? current : null;
      };
      session = OCD.liveDirector.createSession({
        workflowId, model: model.value, lang: deps.getLang(), screen, audio,
        onConnecting() { state.textContent = t('connecting'); },
        insertWorkflow,
        onTool: activity.tool,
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
          connected = true;
          root.classList.add('is-connected');
          showConversation(false);
          activity.start();
          hide(screenBox, false);
          hide(details, false);
          showScreen();
          paintStatus();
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

    function clear({ keepHistory = false } = {}) {
      check?.abort();
      if (session) finish();
      else reset();
      if (!keepHistory) activity.clear();
      header.setAttribute('aria-expanded', 'false');
      hide(content, true);
    }
    return { root, clear, refresh, assistantResult, show, checkKey, stopScreen: () => screen.stop(), focus: () => header.focus({ preventScroll: true }), running: () => Boolean(session) };
  }

  OCD.livePanel = { createPanel };
})(window);
