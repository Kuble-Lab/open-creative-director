'use strict';

// Check the page contract without executing generated HTML. Animation and chunk-boundary behaviour are tested through the exact
// shared frameState function used by the runtime; markup checks cover the HyperFrames clip clock, source omissions and escaping.
const assert = require('node:assert/strict');
const { compile } = require('../lib/video-composer/compile');
const model = require('../public/nodes/video-composer-model');
const { GSAP_URL } = require('../lib/explainer-scene');
const doc = model.normalizeComposition([
  { id: 'v', type: 'video', start: 22, duration: 6, trim_in: 3, name: 'A "name" & <tag>', rotation: 25,
    enter: { type: 'slide-left', duration: 1 }, exit: { type: 'fade', duration: 1 }, radius: 10 },
  { id: 'next', type: 'video', input: 1, start: 25.02, duration: 1.1, trim_in: 1 / 30, fit: 'contain' },
  { id: 'image', type: 'image', asset: 3, start: 24, duration: 4, flip_x: true, flip_y: true },
  { id: 'title', type: 'text', text: '</script><script>alert("bad")</script> & <b>text</b>', start: 23, duration: 5,
    gradient: { type: 'radial', stops: [{ at: 0, color: '#fff' }, { at: 100, color: '#000' }] } },
  { id: 'shape', type: 'shape', shape: 'ellipse', fill: '#12345678', start: 24, duration: 4 },
  { id: 'sound', type: 'audio', start: 24, duration: 4 },
  { id: 'hidden', type: 'shape', hidden: true, start: 24, duration: 4 },
  { id: 'old', type: 'video', start: 0, duration: 24 },
  { id: 'future', type: 'shape', start: 28, duration: 1 },
  { id: 'missing', type: 'image', input: 2, start: 24, duration: 4 }
]);
const before = JSON.stringify(doc);
const options = { canvas: { width: 1920, height: 1080 }, t0: 24, length: 4, background: '#123456',
  files: { 'input:videos:0': 'one.mp4', 'input:videos:1': 'two.mp4', 'asset:3': 'image" onerror="bad.png' },
  fonts: [{ family: 'My "font"</style><script>bad</script>', weight: 700, file: 'font")};body{color:red}/*</style>.woff2' }]
};
const { html, skipped } = compile(doc, options);
assert.equal(JSON.stringify(doc), before, 'compilation cannot mutate an undo snapshot');
assert.deepEqual(skipped, [{ id: 'missing', source: 'input:images:2' }]);
assert.match(html, /<div id="main" data-composition-id="main" data-width="1920" data-height="1080" data-start="0" data-duration="4" data-fps="30">/);
assert.match(html, /background:#123456/);
assert.ok(html.includes(`<script src="${GSAP_URL}"></script>`));
assert.ok(html.includes('Content-Security-Policy'));
const clips = [...html.matchAll(/<video\b[^>]*>/g)].map((match) => match[0]);
assert.equal(clips.length, 2);
assert.match(clips[0], /class="clip" muted playsinline src="one.mp4" data-start="0" data-duration="4" data-media-start="5" data-track-index="0"/);
assert.match(clips[1], /src="two.mp4" data-start="1.0333333333333334" data-duration="1.1" data-media-start="0.03333333333333333" data-track-index="1"/);
assert.match(clips[1], /object-fit:contain/);
assert.match(html, /aria-label="A &quot;name&quot; &amp; &lt;tag&gt;"/);
assert.match(html, /src="image&quot; onerror=&quot;bad.png"/);
assert.match(html, /transform:scale\(-1,-1\)/);
assert.match(html, /border-radius:50%;background:#12345678/);
assert.match(html, /radial-gradient/);
assert.ok(html.includes('&lt;/script&gt;&lt;script&gt;alert(&quot;bad&quot;)&lt;/script&gt; &amp; &lt;b&gt;text&lt;/b&gt;'));
assert.ok(!html.includes('<script>alert('));
assert.ok(!html.includes('</style><script>bad'));
assert.ok(!html.includes('url("font")'));
assert.match(html, /@font-face\{font-family:/);
assert.match(html, /font-weight:700;src:url/);
for (const id of ['hidden', 'sound', 'old', 'future', 'missing']) assert.ok(!html.includes(`id="vc-${id}"`));
assert.ok(html.indexOf('id="vc-v"') < html.indexOf('id="vc-title"'), 'bottom-first layer order is retained');
const payload = JSON.parse(/window\.__VIDEO_COMPOSER_DATA=([^\n]+);<\/script>/.exec(html)[1]);
assert.equal(payload.doc.layers.find((layer) => layer.id === 'title').text, doc.layers.find((layer) => layer.id === 'title').text);
assert.ok(html.includes('\\u003c/script\\u003e'));
assert.ok(html.includes('OCDNodes.composerModel = factory()'));
assert.ok(html.includes('OCDNodes.videoComposerModel = factory('));
assert.ok(html.includes('function applyAt(t)'));
assert.ok(html.includes('gsap.timeline({ paused: true })'));
assert.ok(html.includes('applyAt(data.t0 + clock.t)'));
assert.ok(html.includes('window.__timelines.main = timeline'));
assert.ok(!html.includes('innerHTML'));

// Runtime logic: global document time survives chunking and backwards seeks. At the next chunk's first frame the layer is fully
// entered, while its last half-second fades. The JSON document embedded in the page yields exactly the same visible layer states.
for (const t of [24, 25, 27.5, 24, 28]) {
  const expected = model.frameState(doc, t).filter((state) => payload.doc.layers.some((layer) => layer.id === state.id));
  assert.deepEqual(model.frameState(payload.doc, t), expected);
}
assert.equal(model.frameState(payload.doc, 24).find((state) => state.id === 'v').dx, 0);
assert.equal(model.frameState(payload.doc, 27.5).find((state) => state.id === 'v').opacity, 0.875);
assert.deepEqual(model.frameState(payload.doc, 28), []);

const first = compile([{ type: 'video', start: 0.1, duration: 0.2, trim_in: 0.1, loop: true }], {
  sources: new Map([['input:videos:0', 'clip.mp4']]), t0: 0, length: 0.4
}).html;
// a loop without a known source length stays one clip
assert.match(first, /playsinline src="clip.mp4" data-start="0.1" data-duration="0.2" data-media-start="0.1"/);
const loopChunk = compile([{ type: 'video', start: 0, duration: 10, trim_in: 1, loop: true }], {
  files: { 'input:videos:0': 'clip.mp4' }, t0: 4, length: 2, mediaDurations: { 'input:videos:0': 3 }
}).html;
// a known length: one clip per pass through the source, each on its own media time
assert.match(loopChunk, /data-start="0" data-duration="1" data-media-start="2"/);
assert.match(loopChunk, /data-start="1" data-duration="1" data-media-start="0"/);
assert.equal(loopChunk.match(/<video /g).length, 2);
const connectedText = compile([{ type: 'text', text_input: 0, text: 'fallback' }], { length: 1, texts: ['<b>connected</b>'] }).html;
assert.ok(connectedText.includes('&lt;b&gt;connected&lt;/b&gt;'));
assert.match(compile({}, { length: 1, background: 'red' }).html, /background:#000000/);
assert.deepEqual(compile([{ type: 'image' }], { length: 1 }).skipped, [{ id: 'l1', source: 'input:images:0' }]);
assert.throws(() => compile({}, { canvas: { width: 0, height: 1080 }, length: 1 }), /canvas/);
assert.throws(() => compile({}, { t0: 179, length: 2 }), /chunk/);
assert.throws(() => compile({}, { length: 0 }), /chunk/);
// Exercise the actual embedded runtime at multiple forward/backward times, not a second animation implementation.
const vm = require('node:vm');
const motion = model.normalizeComposition([
  { id: 'moving', type: 'shape', duration: 4, x: 1, y: 2, w: 30, h: 40,
    keys: [{ at: 0, x: 10, w: 20, ease: 'linear' }, { at: 4, x: 50, w: 60 }], enter: { type: 'wipe-left', duration: 1 } },
  { id: 'captions', type: 'subtitles', duration: 4, text_input: 0, color: '#ffffff', box_color: '#000000', box_opacity: .5 }
]);
const motionPage = compile(motion, { length: 4, texts: ['WEBVTT\n\n00:00.000 --> 00:01.000\n<i>Safe</i> &amp; sound\n\n00:02.000 --> 00:03.000\nNext'] }).html;
assert.ok(motionPage.includes('Safe &amp; sound'));
assert.ok(!motionPage.includes('<i>Safe</i>'));
assert.match(motionPage, /clip-path:inset\(0 100% 0 0\)/);
assert.match(motionPage, /left:192px;top:21.6px;width:384px;/);
const motionData = JSON.parse(/window\.__VIDEO_COMPOSER_DATA=([^\n]+);<\/script>/.exec(motionPage)[1]);
const elements = new Map(motionData.doc.layers.map(layer => ['vc-' + layer.id, { style: {}, firstElementChild: { firstElementChild: { textContent: '' } } }]));
const sandbox = { Map, window: { __VIDEO_COMPOSER_DATA: motionData },
  document: { getElementById: id => elements.get(id) }, gsap: { timeline: () => ({ to() {} }) } };
sandbox.self = sandbox.window;
vm.createContext(sandbox);
for (const source of ['composer-model.js', 'video-composer-model.js']) vm.runInContext(require('node:fs').readFileSync(require.resolve('../public/nodes/' + source), 'utf8'), sandbox);
vm.runInContext(require('node:fs').readFileSync(require.resolve('../lib/video-composer/runtime.browser.js'), 'utf8'), sandbox);
for (const time of [0, .5, 2, 3, .5]) {
  sandbox.window.__videoComposerApplyAt(time);
  const state = model.frameState(motionData.doc, time).find(state => state.id === 'moving');
  const expected = model.frameCss(state, motionData.canvas);
  for (const field of Object.keys(expected)) assert.equal(elements.get('vc-moving').style[field], expected[field]);
  const subtitle = elements.get('vc-captions');
  assert.equal(subtitle.style.visibility, time < 1 || time >= 2 && time < 3 ? 'visible' : 'hidden');
}
sandbox.window.__videoComposerApplyAt(.5);
assert.equal(elements.get('vc-moving').style.left, '288px');
assert.equal(elements.get('vc-moving').style.width, '480px');
assert.equal(elements.get('vc-moving').style.clipPath, 'inset(0 12.5% 0 0)');
assert.equal(elements.get('vc-captions').firstElementChild.firstElementChild.textContent, 'Safe & sound');
console.log('test-video-composer-compile.js: ok');
