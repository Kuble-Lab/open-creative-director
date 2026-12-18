'use strict';

const assert = require('node:assert/strict');
const { createIsolatedApp } = require('./support/isolated-app');
const { checkAccess, negotiate } = require('../lib/nodes/live-director');
const { createScreen } = require('../public/nodes/live-screen');
const live = require('../public/nodes/live-director');

const offer = 'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n';
const payload = { offer, lang: 'de', model: 'gemini-live-duplex-1' };
const key = 'fake-test-live-setting';
const answer = 'v=0\r\ns=answer';
const token = 'fake/token?';
const endpoint = 'https://generativelanguage.googleapis.com/v1beta/interactions';

function provider(calls) {
  return async (url, init) => {
    calls.push({ url, headers: init.headers, data: JSON.parse(init.body) });
    assert.equal(init.method, 'POST');
    if (url === endpoint) return Response.json({ id: 'test-id' });
    if (url === endpoint + '/test-id/auth_tokens') return Response.json({ auth_token: token });
    assert.equal(url, endpoint + '/test-id:webrtc?auth_token=' + encodeURIComponent(token));
    return Response.json({ answer_sdp: answer, auth_token: token });
  };
}

const models = 'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1';
async function auth() {
  const unauthenticated = () => Response.json([{ error: { message: 'API key not valid ' + key,
    status: 'UNAUTHENTICATED', details: [{ reason: 'ACCESS_TOKEN_TYPE_UNSUPPORTED' }] } }], { status: 401 });
  assert.deepEqual(await checkAccess({ key: '' }), { ready: false, reason: 'key' });
  assert.deepEqual(await checkAccess({ key, request: async () => unauthenticated() }), { ready: false, reason: 'auth' });
  assert.deepEqual(await checkAccess({ key, request: async () => { throw new Error(key); } }), { ready: false, reason: 'network' });
  for (const [status, reason] of [[403, 'access'], [429, 'quota'], [503, 'providerDown'], [400, 'checkFailed']]) {
    assert.deepEqual(await checkAccess({ key, request: async () => Response.json({ error: { message: key } }, { status }) }), { ready: false, reason });
  }
  for (const [index, reason] of ['auth', 'auth', 'signal'].entries()) {
    const replies = provider([]);
    let step = 0;
    await assert.rejects(negotiate(payload, { key, request: async (url, init) => step++ === index ? unauthenticated() : replies(url, init) }),
      error => error.code === 'LIVE_CONNECT' && error.reason === reason && !JSON.stringify(error).includes(key));
  }
  for (const [index, reason] of ['session', 'token', 'signal'].entries()) {
    const replies = provider([]);
    let step = 0;
    await assert.rejects(negotiate(payload, { key, request: async (url, init) => step++ === index ? Response.json({}) : replies(url, init) }),
      error => error.reason === reason);
  }
  assert.equal(live.connectionError({ code: 'LIVE_CONNECT', reason: 'auth' }), 'auth');
  assert.equal(live.connectionError({ code: 'LIVE_CONNECT', reason: key }), 'connection');
}

function insertionTests() {
  const { prepare } = require('../public/nodes/live-workflow');
  const graph = require('../public/nodes/graph');
  const assistant = require('../public/nodes/assistant-ui');
  const reg = graph.indexRegistry(require('../lib/nodes/registry').publicRegistry());
  const source = graph.addNode(reg, graph.emptyGraph(), 'input.prompt', { x: 0, y: 0, params: { prompt: 'Original' } });
  const options = { getReg: () => reg, getGraph: () => source.graph, historyRevision: () => 4 };
  const build = steps => prepare({ steps }, options);
  const prepared = build([
    { kind: 'image', title: 'Still', from_node: source.node.id, params: { model: 'not accepted' } },
    { kind: 'video', title: 'Move', text: 'Pull back', from_step: 1 },
    { kind: 'result', title: 'Final', from_step: 2 }
  ]);
  assert.equal(prepared.revision, 4);
  assert.equal(prepared.insert.nodes.length, 3);
  assert.deepEqual(prepared.insert.nodes.map(n => n.params), [{}, { prompt: 'Pull back' }, {}]);
  const sub = assistant.buildSubgraph(prepared.insert).sub;
  const added = graph.insertSubgraph(source.graph, sub, { reg, fresh: true });
  assert.deepEqual(added.skippedLinks, []);
  assert.equal(added.ids.edges.length, 3);
  assert.equal(source.graph.nodes.length, 1);
  assert.equal(added.graph.edges[1].to.port, 'first_frame');
  assert.equal(added.graph.nodes[0].params.prompt, 'Original');
  assert.equal(build([{ kind: 'research', text: 'Topic' }, { kind: 'script', text: 'Brief', from_step: 1 },
    { kind: 'speech', from_step: 2 }]).insert.nodes[1].params.system, 'Brief');
  const files = build([
    { kind: 'file_upload', title: 'File Upload', text: '/not-a-file', params: { assets: ['forged'] } },
    { kind: 'read_document', title: 'Read locally', from_step: 1 },
    { kind: 'script', text: 'Summarize in German', from_step: 2 },
    { kind: 'explainer', text: 'Give three examples', from_step: 1 }
  ]).insert;
  assert.deepEqual(files.nodes.map(n => n.type), ['input.document', 'doc.read', 'llm.chat', 'explainer.plan']);
  assert.equal(files.nodes[0].label, 'File Upload');
  assert.deepEqual(files.nodes[0].params, {}, 'the model cannot select or attach a file');
  assert.equal(files.nodes[2].params.system, 'Summarize in German');
  assert.equal(files.nodes[3].params.brief, 'Give three examples');
  assert.deepEqual(files.edges.map(e => [e.from.port, e.to.port]), [
    ['documents', 'documents'], ['text', 'prompt'], ['documents', 'documents']
  ]);
  const chain = graph.insertSubgraph(source.graph, assistant.buildSubgraph(files).sub, { reg, fresh: true });
  assert.deepEqual(chain.skippedLinks, []);
  assert.deepEqual(chain.graph.nodes[1].params.assets, []);
  const more = prepare({ steps: [{ kind: 'read_document', from_node: chain.graph.nodes[1].id }] },
    { ...options, getGraph: () => chain.graph });
  assert.equal(more.insert.edges[0].from.node, chain.graph.nodes[1].id);
  for (const [kind, target, port] of [['image_upload', 'image', 'images'], ['image_upload', 'video', 'first_frame'],
    ['video_upload', 'video', 'ref_videos'], ['audio_upload', 'video', 'ref_audios']]) {
    const pair = build([{ kind, text: 'ignore' }, { kind: target, from_step: 1, text: 'Sample' }]).insert;
    assert.deepEqual(pair.nodes[0].params, {});
    assert.equal(pair.edges[0].to.port, port);
    assert.deepEqual(graph.insertSubgraph(source.graph, assistant.buildSubgraph(pair).sub, { reg, fresh: true }).skippedLinks, []);
  }
  for (const rows of [[], [{ kind: 'file_upload' }, { kind: 'image', from_step: 1 }],
    [{ kind: 'text' }, { kind: 'read_document', from_step: 1 }], Array(9).fill({ kind: 'text' }), [{ kind: 'delete' }], [{ kind: 'result' }],
    [{ kind: 'image', from_node: 'missing' }], [{ kind: 'text', from_step: 1 }],
    [{ kind: 'video' }, { kind: 'image', from_step: 1 }], [{ kind: 'text' }, { kind: 'speech', from_step: 2 }]]) {
    assert.throws(() => build(rows));
  }
}

async function protocol() {
  for (const model of [payload.model, 'gemini-live-1']) {
    const calls = [];
    const result = await negotiate({ ...payload, model, tools: ['ignore'], system_instruction: 'ignore' }, { key, request: provider(calls) });
    assert.deepEqual(result, { answer });
    assert.equal(calls.length, 3);
    assert.equal(calls[0].headers['x-goog-api-key'], key);
    assert.equal(calls[1].headers['x-goog-api-key'], key);
    assert.equal(calls[2].headers['x-goog-api-key'], undefined);
    assert.equal(calls[0].data.model, model);
    assert.equal(calls[0].data.store, false);
    assert.equal(calls[0].data.generation_config.speech_config[0].language, 'de-DE');
    assert.deepEqual(calls[0].data.tools.map(t => t.name || t.type), ['get_context', 'get_research', 'insert_workflow', 'prepare_run', 'draft_request', 'draft_feedback', 'dismiss_proposal', 'google_search']);
    assert.notEqual(calls[0].data.system_instruction, 'ignore');
    const kinds = calls[0].data.tools.find(t => t.name === 'insert_workflow').parameters.properties.steps.items.properties.kind.enum;
    for (const kind of ['file_upload', 'read_document', 'explainer', 'image_upload', 'video_upload', 'audio_upload']) assert(kinds.includes(kind));
    assert.match(calls[0].data.system_instruction, /PDF, TXT or Markdown/);
    assert.deepEqual(calls[2].data, { offer_sdp: offer });
  }
  await assert.rejects(negotiate(payload, { key: '' }), { code: 'LIVE_NO_KEY' });
  for (const bad of [{ model: 'other' }, { lang: '__proto__' }, { lang: {} }, { offer: 'x'.repeat(66000) }, { offer: 'v=0' }]) {
    await assert.rejects(negotiate({ ...payload, ...bad }, { key, request: provider([]) }), { code: 'INVALID_REQUEST' });
  }
  await assert.rejects(negotiate(payload, { key, request: () => { throw new Error(key + token); } }),
    e => e.code === 'LIVE_CONNECT' && !e.message.includes(key) && !e.message.includes(token));
}

async function permissions() {
  const owner = 'owner@staff.example.com';
  const iso = await createIsolatedApp({ env: { GEMINI_API_KEY: key, INTERNAL_EMAIL_DOMAINS: 'staff.example.com' } });
  const orig = global.fetch;
  const calls = [];
  const fake = provider(calls);
  let checks = 0;
  global.fetch = (url, init) => {
    if (String(url).startsWith('http://127.0.0.1:')) return orig(url, init);
    if (url === models) {
      assert.equal(init.method, 'GET');
      assert.equal(init.headers['x-goog-api-key'], key);
      assert.equal(init.body, undefined);
      return ++checks === 1 ? Response.json([{ error: { message: key } }], { status: 401 }) : Response.json({ models: [] });
    }
    assert.ok(String(url).startsWith(endpoint));
    return fake(url, init);
  };
  try {
    await iso.listen();
    const create = await iso.request('/api/workflows', { method: 'POST', as: owner, json: { name: 'Live' } });
    const id = create.body.workflow.id;
    const post = (as, json = payload, headers = {}) => iso.request('/api/workflows/' + id + '/assistant/live', { as, method: 'POST', json, headers });
    assert.equal((await post('guest@example.test')).status, 403);
    assert.equal((await post('unrelated@staff.example.com')).status, 404);
    assert.equal((await post(owner, payload, { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
    assert.equal(checks, 0);
    assert.deepEqual((await post(owner, { check: true })).body, { ready: false, reason: 'auth' });
    assert.deepEqual((await post(owner, { check: true })).body, { ready: true });
    assert.equal(checks, 2);
    assert.equal((await post(owner, {})).status, 400);
    assert.equal(calls.length, 0);
    const res = await post(owner);
    assert.equal(res.status, 200, res.text);
    assert.deepEqual(res.body, { answer });
    assert.equal(res.headers.get('cache-control'), 'no-store');
    for (let i = 0; i < 3; i++) assert.equal((await post(owner)).status, 200);
    assert.equal((await post(owner)).status, 429);
    assert.equal(calls.length, 12);
  } finally {
    global.fetch = orig;
    await iso.cleanup();
  }
}

function client() {
  const replies = [], tracks = [], proposals = [], captions = [], reasons = [];
  let workflow = 'workflow', pc, channel, open = 0;
  const media = (kind) => {
    const track = { kind, enabled: true, stop() { this.stopped = true; } };
    tracks.push(track);
    return { getTracks: () => [track], getAudioTracks: () => kind === 'audio' ? [track] : [], getVideoTracks: () => kind === 'video' ? [track] : [] };
  };
  const env = {
    addEventListener() {}, removeEventListener() {},
    navigator: { mediaDevices: { getUserMedia: async () => media('audio'), getDisplayMedia: async () => media('video') } },
    RTCPeerConnection: class {
      constructor() { pc = this; }
      addTrack() {}
      createDataChannel(label) {
        assert.equal(label, 'events');
        return channel = { readyState: 'connecting', send: body => replies.push(JSON.parse(body)), close() { this.closed = true; } };
      }
      async createOffer() { return { sdp: offer }; }
      async setLocalDescription(value) { this.localDescription = value; }
      async setRemoteDescription(value) { assert.deepEqual(value, { type: 'answer', sdp: answer }); channel.readyState = 'open'; channel.onopen(); }
      close() { this.closed = true; }
    }
  };
  const deps = {
    ...payload, workflowId: workflow, audio: { pause() {} },
    getWorkflowId: () => workflow,
    getGraph: () => ({ nodes: [{ id: 'a', type: 'llm.research', params: { prompt: 'excluded' } }] }),
    getSelection: () => ['a'], historyRevision: () => 12, getRun: () => ({ nodes: {}, active: false, status: 'idle' }),
    timeline: () => ({ liveContext: () => ({ seconds: 14 }), draftFeedback: id => id === 'clip' }),
    propose: value => proposals.push(value), onCaption: row => captions.push(row),
    negotiate: async (id, body, signal) => { assert.equal(id, workflow); assert.deepEqual(body, payload); assert.ok(!signal.aborted); return { answer }; },
    onOpen: () => open++, onEnd: reason => reasons.push(reason), onTime() {}
  };
  const event = data => channel.onmessage({ data: JSON.stringify(data) });
  const tool = (name, args = {}, id = name) => {
    event({ event_type: 'function_call', call_id: id, name, arguments: args });
    return replies.at(-1);
  };
  return { deps, env, tracks, reasons, replies, captions, proposals, event, tool, media,
    remote: () => {
      const events = { label: 'events', readyState: 'open', send: body => replies.push(JSON.parse(body)), close() {} };
      pc.ondatachannel({ channel: events });
      return events;
    },
    change: () => { workflow = 'other'; }, opened: () => open, closed: () => pc.closed && channel.closed };
}

function screens(b) {
  const states = [];
  const video = { readyState: 4, videoWidth: 1920, videoHeight: 1080, async play() {}, pause() {} };
  b.env.document = { createElement: () => ({
    getContext: () => ({ drawImage() {} }),
    toDataURL() { return 'data:image/jpeg;base64,' + (this.width > 720 ? 'x'.repeat(68000) : 'ZGF0YQ=='); }
  }) };
  const screen = createScreen({ video, onState: (next, error) => states.push({ next, error }) }, b.env);
  return { states, video, screen };
}

async function screenTests() {
  const b = client();
  const { states, screen, video } = screens(b);
  let asked = false;
  b.env.navigator.mediaDevices.getDisplayMedia = options => {
    asked = true;
    assert.deepEqual(options, { video: true, audio: false });
    return Promise.resolve(b.media('video'));
  };
  const first = screen.choose();
  assert(asked, 'opens the picker in the actual click');
  await first;
  assert.equal(states.at(-1).next, 'preview');
  assert.equal(b.replies.length, 0, 'screen preview never sends frames on its own');
  assert.equal(screen.frame(65536), 'ZGF0YQ==', 'shrink oversized frames');
  assert(video.muted);
  b.tracks[0].onended();
  assert.equal(screen.frame(), null);
  assert.equal(video.srcObject, null);
  let resolve;
  b.env.navigator.mediaDevices.getDisplayMedia = () => new Promise(done => { resolve = done; });
  const pending = screen.choose();
  screen.stop();
  resolve(b.media('video'));
  await pending;
  assert(b.tracks.at(-1).stopped);
  for (const [name, reason] of [['NotAllowedError', 'screenDenied'], ['NotReadableError', 'screenSystem'], ['InvalidStateError', 'screenFocus']]) {
    b.env.navigator.mediaDevices.getDisplayMedia = () => Promise.reject({ name });
    await screen.choose();
    assert.equal(states.at(-1).error, reason);
  }
  delete b.env.navigator.mediaDevices.getDisplayMedia;
  await screen.choose();
  assert.equal(states.at(-1).error, 'screenUnavailable');
  assert.equal(b.tracks.filter(t => t.kind === 'audio').length, 0);
}

async function browser() {
  const b = client();
  const { screen, states } = screens(b);
  b.deps.screen = screen;
  await screen.choose();
  const session = live.createSession(b.deps, b.env);
  await session.start();
  try {
    assert.equal(b.opened(), 1);
    assert.equal(states.at(-1).next, 'sending');
    assert.deepEqual(b.replies[0], { event_type: 'input.video.append', mime_type: 'image/jpeg', data: 'ZGF0YQ==' });
    b.tracks[0].onended();
    assert(b.tracks[0].stopped);
    assert(!b.closed() && !b.tracks[1].stopped, 'ending screen share keeps voice connected');
    session.mute(true);
    assert.equal(b.tracks[1].enabled, false);
    assert.equal(b.tracks[0].enabled, true);
    session.mute(false);
    const info = b.tool('get_context');
    assert.equal(info.result.timeline.seconds, 14);
    assert.equal(info.result.nodes[0].selected, true);
    assert(!JSON.stringify(info).includes('excluded'));
    const read = () => live.handleTool(b.deps, 'get_research', { node_id: 'a' });
    b.deps.allowResearch = () => false;
    assert.equal(read().available, false);
    b.deps.allowResearch = () => true;
    b.deps.getResearch = () => ({ notes: 'Research notes', sources: 'source', entryId: 'e1', secret: 'excluded' });
    const run = b.deps.getRun();
    b.deps.getRun = () => run;
    run.nodes.a = { status: 'running' };
    assert.equal(read().available, false);
    run.nodes.a = { status: 'done', entryId: 'e2' };
    assert.equal(read().available, false);
    run.nodes.a.entryId = 'e1';
    assert.deepEqual(read(), { available: true, node_id: 'a', notes: 'Research notes', sources: 'source' });
    assert.equal(live.handleTool(b.deps, 'get_research', { node_id: 'other' }).available, false);
    assert(b.tool('get_research', { node_id: 'a' }).result.available);
    b.deps.allowResearch = () => false;
    assert(!b.tool('get_research', { node_id: 'a' }).result.available, 'repeated call checks current consent');
    assert.equal(b.tool('prepare_run', { node_id: 'missing' }).is_error, true);
    assert.equal(b.tool('prepare_run', { node_id: 'a' }, 'run').result.started, false);
    b.tool('prepare_run', { node_id: 'a' }, 'run');
    assert.equal(b.proposals.length, 1);
    b.tool('dismiss_proposal');
    assert.equal(b.proposals.at(-1), null);
    let inserted = 0;
    b.deps.insertWorkflow = () => { inserted++; return [{ id: 'b', title: 'Fahrt', type: 'video.generate' }]; };
    const first = b.tool('insert_workflow', { steps: [] }, 'insert');
    assert(first.result.inserted && !first.result.started);
    assert.equal(first.result.nodes[0].id, 'b');
    const replay = b.tool('insert_workflow', { steps: [] }, 'insert');
    assert.deepEqual(replay, first);
    assert.equal(inserted, 1);
    run.active = true;
    assert.equal(b.tool('insert_workflow', { steps: [] }, 'busy').result.inserted, false);
    assert.equal(inserted, 1);
    run.active = false;
    b.tool('draft_request', { text: 'Kürzer' });
    assert.equal(b.proposals.at(-1).text, 'Kürzer');
    assert.equal(b.tool('draft_feedback', { clip_key: 'old', text: 'Nein' }).is_error, true);
    assert.equal(b.tool('draft_feedback', { clip_key: 'clip', text: 'Ja' }, 'feedback').result.sent, false);
    assert.equal(b.tool('delete_workflow').is_error, true);
    for (const source of ['user', 'model']) b.event({ event_type: 'output.transcript.start', transcript_id: source, source });
    for (const source of ['user', 'model', 'user']) b.event({ event_type: 'output.transcript.delta', transcript_id: source, text: source });
    assert.deepEqual(b.captions.map(c => c.text), ['user', 'model', 'useruser']);
    const remote = b.remote();
    assert.equal(b.opened(), 1, 'the remote channel must not reset the session clock');
    remote.onmessage({ data: new TextEncoder().encode(JSON.stringify({ events: [
      { event_type: 'output.transcript.start', source: 'user', transcript_id: 'two' },
      { event_type: 'output.transcript.delta', transcript_id: 'two', text: 'Licht' },
      { event_type: 'function_call', name: 'draft_request', call_id: 'new', arguments: { text: 'Licht ändern' } }
    ] })).buffer });
    assert.equal(b.captions.at(-1).text, 'Licht');
    assert.equal(b.proposals.at(-1).text, 'Licht ändern');
    remote.onclose();
    assert(!b.closed(), 'the first channel is still available');
    b.change();
    b.tool('draft_request', { text: 'late' }, 'late');
    assert.equal(b.proposals.length, 4);
    assert(b.closed());
    assert.equal(b.replies.at(-1).event_type, 'interaction.complete');
    assert(b.tracks.every(t => t.stopped));
  } finally { session.stop(); }
  assert.deepEqual(b.reasons, ['']);

  const late = client();
  let resolve;
  late.env.navigator.mediaDevices.getUserMedia = () => new Promise(done => { resolve = done; });
  const pending = live.createSession(late.deps, late.env);
  const starting = pending.start();
  pending.stop();
  resolve(late.media('audio'));
  await starting;
  assert(late.tracks[0].stopped);
  assert.equal(late.opened(), 0);

  const voiceOnly = client();
  delete voiceOnly.env.navigator.mediaDevices.getDisplayMedia;
  const voice = live.createSession(voiceOnly.deps, voiceOnly.env);
  await voice.start();
  assert.equal(voiceOnly.opened(), 1, 'no display API required for voice');
  voice.stop();
  for (const [name, reason] of [['NotAllowedError', 'micDenied'], ['NotFoundError', 'micMissing'], ['NotReadableError', 'micBusy']]) {
    const denied = client();
    denied.env.navigator.mediaDevices.getUserMedia = async () => { throw { name }; };
    await live.createSession(denied.deps, denied.env).start();
    assert.deepEqual(denied.reasons, [reason]);
  }

  const failure = client();
  failure.deps.negotiate = async () => { throw Object.assign(new Error(), { code: 'LIVE_NO_KEY' }); };
  await live.createSession(failure.deps, failure.env).start();
  assert.deepEqual(failure.reasons, ['key']);
  assert(failure.tracks.every(t => t.stopped));
}

(async () => {
  insertionTests();
  await auth();
  await screenTests();
  await protocol();
  await permissions();
  await browser();
  console.log('test-live-director.js: ok');
})().catch(error => { console.error(error); process.exitCode = 1; });
