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

  function createSession(deps, env = window) {
    const { workflowId, model, lang, share, audio } = deps;
    const controller = new AbortController();
    const streams = [];
    const calls = new Map();
    const readCaption = captions();
    let pc, channel, timer, clock, started;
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
    const failed = () => stop('connection');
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
      if (['error', 'interaction.failed', 'interaction.requires_reconnection'].includes(event.event_type)) return failed();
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
      if (!devices?.getUserMedia || !env.RTCPeerConnection || (share && !devices.getDisplayMedia)) return stop('unsupported');
      env.addEventListener('pagehide', close);
      try {
        // Display capture needs transient user activation. Never request system audio.
        if (share) await capture(devices.getDisplayMedia({ audio: false, video: { frameRate: { ideal: 1, max: 1 } } }));
        await capture(devices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } }));
      } catch {
        return stop('permission');
      }
      if (!current()) return close();
      try {
        timer = setTimeout(failed, 35000);
        pc = new env.RTCPeerConnection();
        // Offer audio first even when the display picker had to run first.
        for (const stream of [...streams].reverse()) for (const track of stream.getTracks()) pc.addTrack(track, stream);
        pc.ontrack = ({ track }) => {
          if (!current() || track.kind !== 'audio') return;
          audio.srcObject = new env.MediaStream([track]);
          audio.play().catch(() => { if (current()) deps.onBlocked(); });
        };
        pc.onconnectionstatechange = () => {
          if (['failed', 'closed', 'disconnected'].includes(pc.connectionState)) failed();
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
          // Reconfirm after ten minutes. A muted session also incurs usage.
          clock = setInterval(() => {
            if (!current()) return close();
            const elapsed = Math.floor((Date.now() - started) / 1000);
            if (elapsed >= 600) return stop('limit');
            deps.onTime(elapsed);
          }, 1000);
        };
        await pc.setLocalDescription(await pc.createOffer());
        if (!current()) return close();
        const { answer } = await deps.negotiate(workflowId, { model, lang, offer: pc.localDescription.sdp }, controller.signal);
        if (!current()) return close();
        await pc.setRemoteDescription({ type: 'answer', sdp: answer });
      } catch (error) {
        stop(({ LIVE_NO_KEY: 'key', RATE_LIMITED: 'rate', FORBIDDEN: 'forbidden' })[error.code] || 'connection');
      }
    }

    return { start, stop: close, mute };
  }

  return { createSession, context, handleTool, captions };
});
