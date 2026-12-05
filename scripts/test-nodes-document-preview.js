'use strict';

// Exercise the real UI renderers without a server, browser, or provider requests.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { loadPage, FakeNode } = require('./support/fake-dom');

const html = { type: 'document', url: '/assets/session/design.html', name: 'Landing <page>', file: 'design.html' };
const pdf = { type: 'document', url: '/assets/session/report.pdf', file: 'report.pdf' };
const frames = (node) => node.find((child) => child.tagName === 'IFRAME');

function testUrlsAndLinks() {
  const calls = [];
  const { OCD } = loadPage('de', { api: { rel: (url) => { calls.push(url); return url.replace(/^\//, ''); } } });
  const { ui } = OCD;
  assert.equal(ui.documentPreviewUrl(html), 'preview/assets/session/design.html');
  assert.equal(calls.at(-1), '/preview/assets/session/design.html', 'preview URLs go through api.rel for subpath hosting');
  assert.equal(ui.documentPreviewUrl({ ...html, url: 'assets/session/design.HTML' }), 'preview/assets/session/design.HTML');
  for (const value of [pdf, null, { ...html, type: 'image' }, { ...html, url: '/assets/session/design.html.zip' },
    { ...html, url: '/assets/session/design.html?download=1' }, { ...html, url: 'https://other.test/assets/s/design.html' },
    { ...html, url: '//other.test/assets/s/design.html' }, { ...html, url: '/elsewhere/design.html' },
    { ...html, url: '/preview/assets/session/design.html' }]) {
    assert.equal(ui.documentPreviewUrl(value), '', `no preview for ${JSON.stringify(value)}`);
  }
  const chip = ui.documentElement(html);
  const links = chip.find((node) => node.tagName === 'A');
  assert.equal(links.length, 2);
  assert.equal(links[0].textContent, 'Vorschau öffnen');
  assert.equal(links[0].getAttribute('href'), 'preview/assets/session/design.html');
  assert.equal(links[0].getAttribute('target'), '_blank');
  assert.equal(links[0].getAttribute('rel'), 'noopener noreferrer');
  assert.equal(links[0].fire('click').stopped, true);
  assert.equal(links[1].getAttribute('href'), 'assets/session/design.html', 'the original download stays available');
  assert.equal(ui.documentElement(pdf).find((node) => node.tagName === 'A').length, 1);
  assert.equal(frames(ui.documentPreviewElement(pdf)).length, 0);
}

function testSandboxAndSizing() {
  const observers = [];
  class ResizeObserver {
    constructor(callback) { this.callback = callback; observers.push(this); }
    observe(target) { this.target = target; }
    disconnect() { this.disconnected = true; }
  }
  const { OCD } = loadPage('en', { window: { ResizeObserver } });
  const box = OCD.ui.documentPreviewElement(html);
  const frame = frames(box)[0];
  assert.equal(frame.getAttribute('sandbox'), 'allow-scripts');
  assert.equal(frame.getAttribute('referrerpolicy'), 'no-referrer');
  assert.equal(frame.getAttribute('loading'), 'lazy');
  assert.equal(frame.getAttribute('srcdoc'), null);
  assert.equal(frame.getAttribute('src'), 'preview/assets/session/design.html');
  assert.equal(frame.getAttribute('title'), 'Preview: Landing <page>');
  const buttons = box.find((node) => node.tagName === 'BUTTON');
  assert.deepEqual(buttons.map((button) => button.textContent), ['Desktop', 'Mobile']);
  const observer = observers[0];
  observer.target.clientWidth = 640;
  observer.callback();
  assert.equal(frame.style.width, '1280px');
  assert.equal(frame.style.transform, 'scale(0.5)');
  assert.equal(frame.parentNode.style.height, '400px');
  buttons[1].fire('click');
  assert.equal(buttons[0].getAttribute('aria-pressed'), 'false');
  assert.equal(buttons[1].getAttribute('aria-pressed'), 'true');
  assert.equal(frame.style.width, '390px');
  assert.equal(frame.style.transform, 'scale(1)', 'phone view is not stretched');
  assert.equal(frame.parentNode.style.width, '390px');
  assert.equal(frame.parentNode.style.height, '800px');
  observer.target.clientWidth = 195;
  observer.callback();
  assert.equal(frame.style.transform, 'scale(0.5)', 'phone view also fits narrow containers');
  assert.equal(frame.parentNode.style.width, '195px');
  Object.defineProperty(box, 'isConnected', { value: false });
  observer.callback();
  assert.equal(observer.disconnected, true, 'discarded previews release their observer');
  const spanish = loadPage('es').OCD.ui.documentPreviewElement(html);
  assert.equal(frames(spanish)[0].getAttribute('title'), 'Vista previa: Landing <page>');
  assert.deepEqual(spanish.find((node) => node.tagName === 'BUTTON').map((node) => node.textContent), ['Escritorio', 'Móvil']);
}

function testResultsAndViewer() {
  const { OCD, root } = loadPage('de');
  const body = new FakeNode('div');
  OCD.preview.renderCardPreview(body, [{ port: 'document', value: html }]);
  assert.equal(frames(body).length, 1, 'document results have an inline preview');
  OCD.preview.renderCardPreview(body, [{ port: 'documents', value: { type: 'list', items: [html, pdf] } }]);
  assert.equal(frames(body).length, 1, 'HTML in result lists has an inline preview too');
  assert.equal(OCD.preview.isViewable(html), true);
  assert.equal(OCD.preview.isViewable(pdf), false);
  const viewer = OCD.preview.openViewer([{ value: html }]);
  assert.ok(viewer, 'the large result view accepts HTML documents');
  assert.equal(frames(root).length, 1);
  const download = root.find((node) => node.tagName === 'A' && node.hasAttribute('download'))[0];
  assert.equal(download.getAttribute('href'), 'assets/session/design.html');
  viewer.close();
  assert.equal(frames(root).length, 0);
}

function testHistory() {
  const { OCD } = loadPage('de', { scripts: ['node-ui', 'preview', 'inspector'] });
  let selected;
  const variants = [{ document: html }, { documents: { type: 'list', items: [pdf, html] } }];
  const info = { def: {}, outputOrder: ['document'], hiddenPorts: new Set(), results: { history: [{ id: 'entry', variants }] } };
  const inspector = OCD.inspector.createInspector({ host: new FakeNode('aside'), getReg: () => ({}), callbacks: {
    run: { info: () => info, costText: () => '', selectVariant: (...args) => { selected = args; } }
  } });
  const history = new FakeNode('div');
  inspector.renderHistory(history, 'node');
  assert.equal(frames(history).length, 2, 'each HTML variant in the history has an independent preview');
  const choices = history.find((node) => node.classes.has('nv-history-variant'));
  choices[1].fire('click');
  assert.deepEqual(selected, ['node', 'entry', 1], 'preview additions preserve variant selection');
  assert.equal(frames(choices[0]).length, 0, 'iframes are outside the selection button');
  inspector.dispose();
}

async function testAppResults() {
  const workflow = { id: 'wf', name: 'HTML app', graph: {
    nodes: [{ id: 'out', type: 'output.result', params: {} }, { id: 'brief', type: 'input.prompt', params: { prompt: 'A website' } }], edges: [], groups: [], notes: []
  }, app: { enabled: true, inputs: [{ node: 'brief', param: 'prompt' }], outputs: [{ node: 'out', label: 'Website' }] } };
  const { OCD, window, document } = loadPage('en', { api: {
    getWorkflow: async () => ({ workflow, results: { nodes: { out: {
      selected: { entry: 'entry', variant: 0 }, history: [{ id: 'entry', variants: [{ result: html }] }]
    } } } }),
    assets: async () => ({ assets: [] }), outputsZipUrl: () => 'outputs.zip',
    openEvents: () => ({ close() {} }),
    plan: async () => ({ valid: true, nodes: {}, order: [], issues: [], totals: { paidNodes: 0, usd: 0, credits: 0, unknownNodes: 0 } })
  } });
  OCD.run = require('../public/nodes/run');
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../public/nodes/app-mode.js'), 'utf8'), {
    window, document, localStorage: window.localStorage, setTimeout, clearTimeout, setInterval, clearInterval, URL, console
  });
  const host = new FakeNode('div');
  const reg = { types: new Map([
    ['output.result', { type: 'output.result', label: 'Result', params: [], inputs: [], outputs: [] }],
    ['input.prompt', { type: 'input.prompt', label: 'Prompt', params: [{ id: 'prompt', kind: 'text' }], inputs: [], outputs: [] }]
  ]) };
  const app = OCD.appMode.createAppView({ host });
  try {
    await app.open('wf', reg);
    assert.equal(frames(host).length, 1, 'app list results include the document preview');
    const previewLink = host.find((node) => node.classes.has('nv-doc-preview-open'))[0];
    assert.equal(previewLink.getAttribute('href'), 'preview/assets/session/design.html');
    app.close();
    window.localStorage.setItem('ocd-nodes-app-results-view', 'gallery');
    await app.open('wf', reg);
    assert.equal(frames(host).length, 1, 'app gallery results include the document preview');
    assert.ok(host.find((node) => node.classes.has('nv-appgal-tile')).length);
  } finally {
    app.close();
  }
}

(async () => {
  testUrlsAndLinks();
  testSandboxAndSizing();
  testResultsAndViewer();
  testHistory();
  await testAppResults();
  console.log('test-nodes-document-preview.js: ok');
})().catch((error) => { console.error(error); process.exitCode = 1; });
