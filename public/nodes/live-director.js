'use strict';

// WebRTC client. No model output is ever passed to a mutating app API.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.OCDNodes.liveDirector = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  const trim = (value, max) => typeof value === 'string' ? value.trim().slice(0, max) : '';

  // Read on demand. Exclude prompts, parameters, logs, history, asset URLs and personal account data.
  function context(deps) {
    const selected = new Set(deps.getSelection());
    const graph = deps.getGraph();
    const run = deps.getRun();
    const nodes = [...graph.nodes].sort((a, b) => Number(selected.has(b.id)) - Number(selected.has(a.id)));
    return {
      node_count: nodes.length,
      nodes: nodes.slice(0, 50).map(({ id, type, title }) => ({
        id, type, title: trim(title, 60), selected: selected.has(id), status: run.nodes[id]?.status || 'idle'
      })),
      run: { active: run.active, status: run.status },
      timeline: deps.timeline()?.liveContext() || null
    };
  }

  function handleTool(deps, name, args) {
    if (name === 'get_context') return context(deps);
    if (name === 'get_research') {
      const id = args?.node_id;
      const selected = deps.getSelection();
      if (!deps.allowResearch()) return { available: false, reason: 'Research sharing is off. Ask the person to enable it in the panel.' };
      if (selected.length !== 1 || selected[0] !== id || !deps.getGraph().nodes.some(n => n.id === id && n.type === 'llm.research')) {
        return { available: false, reason: 'Select exactly one research node.' };
      }
      const run = deps.getRun();
      const result = deps.getResearch(id);
      const step = run.nodes[id];
      if (!result || !result.notes || (step && (!['done', 'cached'].includes(step.status) ||
          (step.entryId && result.entryId !== step.entryId)))) {
        return { available: false, reason: 'Result is pending, out of date or unavailable. Never substitute an earlier result.' };
      }
      return { available: true, node_id: id, notes: trim(result.notes, 5000), sources: trim(result.sources, 2500) };
    }
    if (name === 'dismiss_proposal') {
      deps.propose(null);
      return { dismissed: true, run_cancelled: false };
    }
    if (name === 'prepare_run') {
      const node = deps.getGraph().nodes.find(item => item.id === args?.node_id);
      if (!node || deps.getRun().active) throw new Error();
      deps.propose({ kind: 'run', id: node.id, label: trim(node.title, 80) || node.type, revision: deps.historyRevision() });
    } else {
      const text = trim(args?.text, 1800);
      if (!text) throw new Error();
      if (name === 'draft_request') deps.propose({ kind: 'request', text });
      else if (name === 'draft_feedback') {
        if (!deps.timeline()?.draftFeedback(args.clip_key, text)) throw new Error();
        return { drafted: true, sent: false };
      } else throw new Error();
    }
    return { proposed: true, started: false, needs_user_click: true };
  }

  // Model and user captions can overlap. Bound memory independently of speech length.
  function captions() {
    const streams = new Map();
    return (event) => {
      const { event_type: type, transcript_id: id } = event;
      if (!id) return;
      if (type === 'output.transcript.start') {
        if (streams.size >= 8) streams.delete(streams.keys().next().value);
        streams.set(id, { source: event.source === 'user' ? 'user' : 'model', text: '' });
      }
      if (type === 'output.transcript.stop') streams.delete(id);
      const row = streams.get(id);
      if (!row || type !== 'output.transcript.delta' || event.transcription_type === 'interim' || typeof event.text !== 'string') return;
      row.text = (row.text + event.text).slice(-240);
      return { ...row };
    };
  }

  const providerErrors = new Set(['auth', 'access', 'quota', 'modelUnavailable', 'session', 'token', 'signal', 'providerDown', 'network', 'timeout', 'checkFailed']);
  function connectionError(error) {
    if (error.code === 'LIVE_CONNECT' && providerErrors.has(error.reason)) return error.reason;
    if (error.code === 'LIVE_NO_KEY') return 'key';
    if (error.code === 'RATE_LIMITED') return 'rate';
    if (error.status === 403 || error.code === 'FORBIDDEN') return 'forbidden';
    return 'connection';
  }

  function microphoneError(error) {
    return ({ NotFoundError: 'micMissing', NotReadableError: 'micBusy', NotAllowedError: 'micDenied',
      SecurityError: 'micDenied', AbortError: 'micBusy' })[error?.name] || 'micFailed';
  }

  function createSession(deps, env = window) {
    const { workflowId, model, lang, screen, audio } = deps;
    const controller = new AbortController();
    const streams = [];
    const calls = new Map();
    const readCaption = captions();
    let pc, channel, timer, clock, started, disconnect;
    const stopped = () => controller.signal.aborted;
    const current = () => !stopped() && deps.getWorkflowId() === workflowId;
    const send = (event) => {
      if (channel?.readyState === 'open') channel.send(JSON.stringify(event));
    };

    function stop(reason = '') {
      if (stopped()) return;
      controller.abort();
      clearTimeout(timer);
      clearInterval(clock);
      clearTimeout(disconnect);
      screen?.stop();
      env.removeEventListener('pagehide', close);
      for (const stream of streams) stream.getTracks().forEach(track => track.stop());
      try { send({ event_type: 'interaction.complete' }); } catch { /* already disconnected */ }
      channel?.close();
      pc?.close();
      audio.pause();
      audio.srcObject = null;
      deps.onEnd(reason);
    }
    const close = () => stop();
    const failed = () => stop('transport');
    function sendScreen() {
      if (!current() || !screen || channel?.readyState !== 'open' || channel.bufferedAmount > 32768) return;
      try {
        const data = screen.frame(pc.sctp?.maxMessageSize);
        if (!data) return;
        send({ event_type: 'input.video.append', mime_type: 'image/jpeg', data });
        screen.sent();
      } catch {
        // A screen problem must not disconnect the microphone or the conversation.
        screen.stop('screenFailed');
      }
    }

    const mute = (muted) => {
      for (const stream of streams) stream.getAudioTracks().forEach(track => { track.enabled = !muted; });
    };

    async function capture(promise) {
      const stream = await promise;
      if (!current()) {
        stream.getTracks().forEach(track => track.stop());
        throw new Error();
      }
      streams.push(stream);
      for (const track of stream.getTracks()) {
        track.onended = close;
        if (track.readyState === 'ended') throw new Error();
      }
      return stream;
    }

    function receive(event) {
      if (!current()) return close();
      if (!event || typeof event.event_type !== 'string') return;
      const caption = readCaption(event);
      if (caption) deps.onCaption(caption);
      if (event.event_type === 'interaction.completed' ||
          (event.event_type === 'interaction.status_update' && event.status === 'completed')) return close();
      if (event.event_type === 'interaction.requires_reconnection') return stop('reconnect');
      if (['error', 'interaction.failed'].includes(event.event_type)) {
        const code = event.error?.code || event.code;
        return stop(code === 429 || code === 'RESOURCE_EXHAUSTED' ? 'quota' : 'sessionEnded');
      }
      if (event.event_type !== 'function_call') return;
      const { name, call_id: id } = event;
      if (!id || typeof id !== 'string' || typeof name !== 'string' || id.length > 256 || name.length > 100) return;
      // Reads must re-check selection and consent. Deduplicate only proposals and clip drafts.
      const remember = name !== 'get_context' && name !== 'get_research';
      if (remember && calls.has(id)) return send(calls.get(id));
      const reply = { event_type: 'function_result', call_id: id, name, is_error: false };
      try {
        reply.result = handleTool(deps, name, event.arguments);
      } catch {
        reply.is_error = true;
        reply.result = { error: 'Unavailable or stale. Check current context before asking again. Nothing executed.' };
      }
      if (remember) {
        if (calls.size >= 32) calls.delete(calls.keys().next().value);
        calls.set(id, reply);
      }
      send(reply);
    }

    async function start() {
      const devices = env.navigator.mediaDevices;
      if (!devices?.getUserMedia || !env.RTCPeerConnection || env.isSecureContext === false) return stop('unsupported');
      env.addEventListener('pagehide', close);
      try {
        timer = setTimeout(() => stop('micTimeout'), 30000);
        const mic = await capture(devices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } }));
        clearTimeout(timer);
        if (!mic.getAudioTracks().length) return stop('micMissing');
      } catch (error) {
        return stop(microphoneError(error));
      }
      if (!current()) return close();
      try {
        deps.onConnecting?.();
        timer = setTimeout(failed, 35000);
        pc = new env.RTCPeerConnection();
        for (const stream of streams) for (const track of stream.getAudioTracks()) pc.addTrack(track, stream);
        pc.ontrack = ({ track }) => {
          if (!current() || track.kind !== 'audio') return;
          audio.srcObject = new env.MediaStream([track]);
          audio.play().catch(() => { if (current()) deps.onBlocked(); });
        };
        pc.onconnectionstatechange = () => {
          clearTimeout(disconnect);
          if (pc.connectionState === 'disconnected' && !stopped()) disconnect = setTimeout(failed, 6000);
          if (['failed', 'closed'].includes(pc.connectionState)) failed();
        };
        channel = pc.createDataChannel('events');
        channel.onclose = failed;
        channel.onerror = failed;
        channel.onmessage = (message) => {
          try { receive(JSON.parse(message.data)); } catch { failed(); }
        };
        channel.onopen = () => {
          if (!current()) return close();
          clearTimeout(timer);
          started = Date.now();
          deps.onOpen();
          sendScreen();
          // Reconfirm after ten minutes. A muted session also incurs usage.
          clock = setInterval(() => {
            if (!current()) return close();
            const elapsed = Math.floor((Date.now() - started) / 1000);
            if (elapsed >= 600) return stop('limit');
            deps.onTime(elapsed);
            sendScreen();
          }, 1000);
        };
        await pc.setLocalDescription(await pc.createOffer());
        if (!current()) return close();
        const { answer } = await deps.negotiate(workflowId, { model, lang, offer: pc.localDescription.sdp }, controller.signal);
        if (!current()) return close();
        try { await pc.setRemoteDescription({ type: 'answer', sdp: answer }); }
        catch { stop('signal'); }
      } catch (error) {
        stop(connectionError(error));
      }
    }

    return { start, stop: close, mute };
  }

  return { createSession, context, handleTool, captions, connectionError, microphoneError };
});
