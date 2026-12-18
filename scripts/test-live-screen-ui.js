'use strict';

// Two local RTC peers. The app uses its real panel, media lifecycle and data
// channel. The test owns every track and never calls a device or external API.
const assert = require('node:assert/strict');
const { runBrowserTest } = require('./support/browser');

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

runBrowserTest('test-live-screen-ui.js', async ({ page, workflow, open }) => {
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
  await page.click('.nv-asst-close');
  await page.waitForFunction(() => [...captureTest.mics, ...captureTest.screens].every(track => track.readyState === 'ended'));
  await page.evaluate(() => captureTest.peer.close());
}).catch(error => { console.error(error); process.exitCode = 1; });
