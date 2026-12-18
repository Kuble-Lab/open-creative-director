'use strict';

// Two local RTC peers. The app uses its real panel, media lifecycle and data
// channel. The test owns every track and never calls a device or external API.
const assert = require('node:assert/strict');
const { runBrowserTest } = require('./support/browser');
const { makePdf } = require('./support/pdf');
const path = require('node:path');
const fs = require('node:fs/promises');

function installTestMedia() {
  const log = window.captureTest = { mics: [], screens: [], frames: 0, deny: false, deniedMic: false, auth: false };
  const capture = document.createElement('canvas');
  capture.width = 1600;
  capture.height = 900;
  const ctx = capture.getContext('2d');
  const paint = () => {
    ctx.fillStyle = '#194073';
    ctx.fillRect(0, 0, capture.width, capture.height);
    ctx.fillStyle = '#efe9d3';
    ctx.font = '65px sans-serif';
    ctx.fillText('Test frame ' + log.frames, 60, 145);
  };
  Object.defineProperty(navigator, 'mediaDevices', { value: {
    async getDisplayMedia(options) {
      if (!navigator.userActivation.isActive || options.audio !== false) throw new DOMException('No click', 'InvalidStateError');
      if (log.deny) throw new DOMException('Dismissed', 'NotAllowedError');
      const stream = capture.captureStream(2);
      paint();
      log.screens.push(stream.getVideoTracks()[0]);
      return stream;
    },
    async getUserMedia() {
      if (log.deniedMic) throw new DOMException('No mic', 'NotAllowedError');
      const ac = new AudioContext();
      const tone = ac.createOscillator();
      const mute = ac.createGain();
      mute.gain.value = 0;
      const dest = ac.createMediaStreamDestination();
      tone.connect(mute).connect(dest);
      tone.start();
      log.mics.push(dest.stream.getAudioTracks()[0]);
      return dest.stream;
    }
  } });
  const original = window.fetch.bind(window);
  window.fetch = async (url, options) => {
    if (!String(url).endsWith('/assistant/live')) return original(url, options);
    const request = JSON.parse(options.body);
    if (request.check) return Response.json(log.auth ? { ready: true } : { ready: false, reason: 'auth' });
    const pc = log.peer = new RTCPeerConnection();
    pc.ontrack = e => { log.voice = e.track; };
    pc.ondatachannel = ({ channel }) => {
      log.channel = channel;
      channel.onmessage = async event => {
        const msg = JSON.parse(event.data);
        if (msg.event_type !== 'input.video.append') return;
        if (event.data.length > 65536 || msg.mime_type !== 'image/jpeg') throw new Error('Invalid frame');
        const image = new Image();
        image.src = 'data:image/jpeg;base64,' + msg.data;
        await image.decode();
        if (image.naturalWidth !== 1280 || image.naturalHeight !== 720) throw new Error('Invalid size');
        log.frames++;
        paint();
      };
    };
    await pc.setRemoteDescription({ type: 'offer', sdp: request.offer });
    await pc.setLocalDescription(await pc.createAnswer());
    if (pc.iceGatheringState !== 'complete') await new Promise(resolve => {
      pc.onicegatheringstatechange = () => { if (pc.iceGatheringState === 'complete') resolve(); };
      setTimeout(resolve, 3000);
    });
    return Response.json({ answer: pc.localDescription.sdp });
  };
}

runBrowserTest('test-live-screen-ui.js', async ({ page, workflow, open, temp }) => {
  await page.evaluateOnNewDocument(installTestMedia);
  await page.setViewport({ width: 559, height: 668 });
  await open(await workflow(), 'workflow');
  await page.click('.nv-assistant-btn');
  const has = text => page.waitForFunction(value => document.querySelector('.nv-live').innerText.includes(value), {}, text);
  const screen = () => page.click('.nv-live-screen button:not(.hidden)');
  const start = () => page.click('.nv-live-stack:not(.hidden) .nv-live-action:not(.hidden)');
  await has('Google rejected');
  assert.equal(await page.evaluate(() => captureTest.mics.length), 0);
  await screen();
  await has('Local preview');
  assert.equal(await page.evaluate(() => captureTest.frames), 0);
  await page.evaluate(() => { captureTest.auth = true; });
  await page.click('.nv-live .nv-live-stack:not(.hidden) button.nv-btn-sm');
  await has('Start voice chat');
  assert.equal(await page.evaluate(() => captureTest.screens[0].readyState), 'ended');
  await page.evaluate(() => { captureTest.deniedMic = true; });
  await start();
  await has('Microphone permission denied');
  await page.evaluate(() => { captureTest.deniedMic = false; captureTest.deny = true; });
  await screen();
  await has('No screen selected');
  await start();
  await has('Speak now');
  await page.waitForFunction(() => captureTest.voice?.readyState === 'live');
  await page.evaluate(() => { captureTest.deny = false; });
  await screen();
  await has('Sharing screen with Google');
  await page.waitForFunction(() => captureTest.frames >= 1);
  await screen();
  await has('Speak now');
  assert.deepEqual(await page.evaluate(() => [captureTest.mics[0].readyState, captureTest.screens[1].readyState]), ['live', 'ended']);
  const count = await page.evaluate(() => captureTest.frames);
  await screen();
  await page.waitForFunction(before => captureTest.frames > before, {}, count);
  const tool = (name, args, id) => page.evaluate((name, args, id) => {
    window.captureTest.channel.send(JSON.stringify({ event_type: 'function_call', name, arguments: args, call_id: id }));
  }, name, args, id);
  const activity = text => page.waitForFunction(expected =>
    document.querySelector('.nv-live-work-line').innerText.includes(expected), {}, text);
  const nodeCount = () => page.evaluate(() => window.OCDNodes.editor.getGraph().nodes.length);
  const before = await nodeCount();
  await page.evaluate(() => captureTest.channel.send(JSON.stringify({ events: [
    { event_type: 'step.start', step: { type: 'google_search_call' } },
    { event_type: 'step.start', step: { type: 'google_search_result' } }
  ] })));
  await activity('Search results received');
  await tool('get_context', {}, 'read');
  await activity('Inspected workflow');
  await tool('prepare_run', { node_id: 'brief' }, 'prepare');
  await activity('awaiting approval');
  await page.waitForSelector('.nv-node.nv-live-target');
  await tool('dismiss_proposal', {}, 'dismiss');
  await activity('Proposal discarded');
  const steps = [
    { kind: 'text', title: 'A scene', text: 'A small train station' },
    { kind: 'result', title: 'Finished text', from_step: 1 }
  ];
  await tool('insert_workflow', { steps }, 'insert');
  await activity('nothing started');
  assert.equal(await nodeCount(), before + 2, 'no preview or submit click is required');
  assert.equal(await page.$('.nv-live-work .nv-btn-primary'), null);
  assert(await page.$eval('.nv-canvas-host', el => el.getBoundingClientRect().height > 140));
  await tool('insert_workflow', { steps }, 'insert');
  await tool('get_context', {}, 'after-insert');
  await activity('Inspected workflow');
  assert.equal(await nodeCount(), before + 2, 'replayed tool call cannot insert a duplicate');
  assert.equal(await page.$$eval('.nv-node.nv-live-target', nodes => nodes.length), 2);
  assert(await page.evaluate(() => {
    const g = window.OCDNodes.editor.getGraph();
    const [first, second] = g.nodes.slice(-2);
    return g.edges.some(e => e.from.node === first.id && e.to.node === second.id) && first.params.text === 'A small train station';
  }));
  await page.click('.nv-live-links button');
  await page.waitForFunction(() => document.querySelectorAll('.nv-node.nv-live-target').length === 1);
  await page.click('.nv-live-work button[aria-expanded]');
  await page.waitForSelector('.nv-live-history:not(.hidden)');
  assert((await page.$$eval('.nv-live-history li', rows => rows.length)) >= 5);
  await page.click('.nv-live-undo');
  assert.equal(await page.$eval('.nv-live-last', element => element.textContent), 'Last insertion undone');
  assert.equal(await nodeCount(), before, 'one undo removes the entire insertion');
  await tool('insert_workflow', { steps }, 'insert-again');
  await activity('nothing started');
  assert.equal(await nodeCount(), before + 2);
  await page.evaluate(() => window.OCDNodes.editor.applyParams('brief', { text: 'Changed manually' }));
  await page.waitForSelector('.nv-live-undo.hidden');
  assert.equal(await page.evaluate(() => window.OCDNodes.editor.getGraph().nodes.find(n => n.id === 'brief').params.text), 'Changed manually');
  await tool('insert_workflow', { steps: [{ kind: 'result', from_step: 2 }] }, 'invalid');
  await activity('Nothing inserted');
  assert.equal(await nodeCount(), before + 2);
  await tool('insert_workflow', { steps: [
    { kind: 'file_upload', title: 'File Upload' },
    { kind: 'read_document', title: 'Read PDF', from_step: 1 }
  ] }, 'pdf');
  await activity('Document input added');
  const file = path.join(temp, 'test-brief.pdf');
  await fs.writeFile(file, makePdf(['Lake at sunrise', 'A second scene']));
  const [chooser] = await Promise.all([page.waitForFileChooser(), page.click('.nv-live-file')]);
  assert.equal(chooser.isMultiple(), true);
  await chooser.accept([file]);
  await page.waitForFunction(() => window.OCDNodes.editor.getGraph().nodes.some(n =>
    n.type === 'input.document' && n.params.assets?.[0]?.name === 'test-brief.pdf'));
  await activity('Document uploaded');
  await page.evaluate(() => window.OCDNodes.editor.flushSave());
  assert(await page.evaluate(() => {
    const graph = window.OCDNodes.editor.getGraph();
    const [input, reader] = graph.nodes.slice(-2);
    return input.title === 'File Upload' && input.params.assets[0].type === 'document' && reader.type === 'doc.read' &&
      graph.edges.some(e => e.from.node === input.id && e.to.node === reader.id && e.to.port === 'documents');
  }));
  if (require('../lib/documents').available() === true) {
    await page.evaluate(() => document.querySelector('.nv-node[data-type="doc.read"] .nv-node-run').click());
    await page.waitForFunction(() => {
      const editor = window.OCDNodes.editor;
      const id = editor.getGraph().nodes.at(-1).id;
      const result = window.OCDNodes.run.selectedVariant(editor.getState().results, id);
      return result?.text?.value?.includes('Lake at sunrise') && result.text.value.includes('A second scene');
    });
  }
  await page.click('.nv-live-expand');
  await page.click('.nv-asst-close');
  await page.waitForFunction(() => [...captureTest.mics, ...captureTest.screens].every(track => track.readyState === 'ended'));
  await activity('Call ended');
  await page.click('.nv-live-work .nv-icon-btn');
  await page.waitForSelector('.nv-live-work.hidden');
  await page.evaluate(() => captureTest.peer.close());
}).catch(error => { console.error(error); process.exitCode = 1; });
