'use strict';

// The editor of the HUD styles (public/nodes/hud-styles-ui.js) without a browser: the node-view scripts run in a vm with
// the small DOM stand-in of scripts/support/fake-dom.js, the server is a fetch that answers from a table. Checked:
//   - the inspector of the two HUD nodes offers "Stile …" next to the parameter "Stil" and the button opens the dialog
//   - the list shows the built-in styles and the person's own
//   - "Neu aus Basis" (news) fills the form with the values of the base
//   - saving sends POST /api/hud-styles with the expected body; a refused style (400) shows its message at the field
//   - after saving the lists of the nodes are read again and "Für diesen Node verwenden" hands the id to the node
//   - the preview asks for a PNG first and, after one 501, stays with an iframe (sandbox without allow-same-origin)
//   - closing with unsaved changes asks first
// No port, no network, no paid call.

const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');

const { FakeNode, loadPage } = require('./support/fake-dom');
const graphLib = require('../public/nodes/graph');
const registry = require('../lib/nodes/registry');

const root = path.resolve(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
const flush = async (times = 6) => {
  for (let i = 0; i < times; i += 1) await new Promise((resolve) => setImmediate(resolve));
};

const PREVIEW_HTML = '<!doctype html><html><body><div id="main-composition">preview</div></body></html>';
const NEW_ID = 'u-news-eigener-stil-ab12';

// GET /api/hud-styles: news in the shape of the contract (vars as { name, value }), kuble in the shape with the names and
// the values beside them; one style of the person, one shared style of an admin that can only be looked at.
function catalog(extra = []) {
  return {
    builtins: [
      {
        id: 'news',
        label: 'News',
        accent: '#B026FF',
        hasFrame: true,
        vars: [
          { name: 'bg-page', value: '#000000' },
          { name: 'ink-white', value: '#ffffff' },
          { name: 'red-main', value: '#d90404' },
          { name: 'neon-violet', value: 'var(--acc)' },
          { name: 'karaoke-bg', value: 'linear-gradient(180deg, rgba(28, 30, 38, 0.94) 0%, rgba(4, 5, 7, 0.98) 100%)' },
          { name: 'crawl-seconds', value: 46 },
          { name: 'logo-size', value: '2.35cqw' },
          { name: 'logo-inset' }
        ],
        slots: { hd: 'HD NEWS', breaking: 'BREAKING NEWS' },
        post: { glitch: 'rgb', grain: 1, vignette: true, bloom: false },
        glitches: ['rgb', 'prism', 'vhs', 'riso']
      },
      {
        id: 'kuble',
        label: 'Kuble',
        base: 'kuble',
        accent: '#2E5CFF',
        hasFrame: false,
        vars: ['night', 'ink', 'logo-size', 'logo-inset'],
        colors: { night: '#05070C', ink: '#F2F4F8' },
        slots: {},
        post: { glitch: 'prism', grain: 0.57, vignette: true, bloom: true },
        glitches: ['rgb', 'prism', 'vhs', 'riso']
      }
    ],
    styles: [
      ...extra,
      { id: 'u-mine-1', label: 'Mein Stil', base: 'kuble', accent: '#FF8800', owner: 'me@example.com', editable: true, updatedAt: '2026-12-01T10:00:00.000Z', source: 'manual' },
      { id: 'u-shared-1', label: 'Hausstil', base: 'news', accent: '#00AA88', owner: null, editable: false, updatedAt: '2026-11-01T10:00:00.000Z', source: 'manual' }
    ]
  };
}

function response(status, body, kind = 'json') {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => {
      if (kind !== 'json') throw new Error('not JSON');
      return body;
    },
    text: async () => (kind === 'json' ? JSON.stringify(body) : body),
    blob: async () => ({ size: 1, type: 'image/png' })
  };
}

// The server of the test. `create` is a queue of answers of POST /api/hud-styles; `png` says whether Chromium exists.
function makeServer({ png = false } = {}) {
  const calls = [];
  const created = [];
  const state = { create: [], png };
  const fetch = async (url, init = {}) => {
    const method = init.method || 'GET';
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : init.body;
    calls.push({ method, url, body });
    if (method === 'GET' && url === 'api/hud-styles') return response(200, catalog(created));
    if (method === 'GET' && url === 'api/hud-styles/u-mine-1') {
      return response(200, { style: { id: 'u-mine-1', label: 'Mein Stil', base: 'kuble', accent: '#FF8800', vars: { night: '#101010' }, slots: { show: 'Abendschau', headlines: ['Eins', 'Zwei'] }, fonts: { display: { file: 'display-1.ttf' } }, logo: { branding: 'kuble', file: 'logo.png', position: 'bl' }, post: { glitch: 'vhs', grain: 1.2, vignette: false, bloom: true }, extraCss: '.x{color:red}', frameHtml: null, source: 'manual' }, editable: true });
    }
    if (method === 'GET' && url === `api/hud-styles/${NEW_ID}`) return response(200, { style: created[0].full, editable: true });
    if (method === 'POST' && url === 'api/hud-styles/preview') {
      if (body.format === 'png') return state.png ? response(200, null, 'blob') : response(501, { code: 'HUD_PREVIEW_UNAVAILABLE', error: 'Chromium ist für die HUD-Vorschau nicht verfügbar.' });
      return response(200, PREVIEW_HTML, 'text');
    }
    if (method === 'POST' && url === 'api/hud-styles') {
      const next = state.create.shift();
      if (next) return response(next.status, next.body);
      const full = { ...body, id: NEW_ID, accent: body.accent.toUpperCase() };
      created.unshift({ id: NEW_ID, label: body.label, base: body.base, accent: full.accent, owner: 'me@example.com', editable: true, updatedAt: '2026-12-05T10:00:00.000Z', source: body.source, full });
      return response(201, { style: full });
    }
    return response(404, { code: 'HUD_STYLE_NOT_FOUND', error: `unexpected ${method} ${url}` });
  };
  return { fetch, calls, state, created };
}

function page(server, windowExtras = {}) {
  const optionCalls = [];
  const loaded = loadPage('de', {
    scripts: ['node-ui', 'preview', 'hud-styles-ui', 'inspector'],
    api: {
      options: async (source) => {
        optionCalls.push(source);
        return { options: [] };
      }
    },
    window: { fetch: server.fetch, ...windowExtras }
  });
  return { ...loaded, optionCalls };
}

const byClass = (node, name) => node.find((child) => child.classes && child.classes.has(name));
const dialogs = (page_) => page_.root.children.filter((child) => child.classes.has('nv-dialog-backdrop'));
const visible = (node) => !node.hidden;
// an id set as a property or as an attribute (a browser keeps the two in step, the stand-in does not)
const idOf = (node) => node.id || (node.getAttribute ? node.getAttribute('id') : null);

// the control a label names (label[for] -> the node with that id)
function control(scope, label) {
  const labels = scope.find((node) => node.tagName === 'LABEL' && node.textContent === label);
  assert.equal(labels.length, 1, `one field «${label}», found ${labels.length}`);
  const id = labels[0].getAttribute('for');
  const found = scope.find((node) => idOf(node) === id);
  assert.equal(found.length, 1, `the control of «${label}»`);
  return found[0];
}

function fieldOf(scope, label) {
  const input = control(scope, label);
  return scope.find((node) => node.classes && node.classes.has('nv-hs-field') && node.find((child) => child === input).length > 0)[0];
}

function button(scope, text) {
  const found = scope.find((node) => node.tagName === 'BUTTON' && node.textContent === text && visible(node));
  assert.equal(found.length, 1, `one button «${text}», found ${found.length}`);
  return found[0];
}

function type(input, value) {
  input.value = value;
  input.fire('input');
}

function key(page_, name) {
  for (const fn of [...(page_.document.listeners.keydown || [])]) fn({ key: name, target: null, preventDefault() {}, stopPropagation() {} });
}

/* ---------- 1. pure helpers and wiring ---------- */

function testHelpers() {
  const { OCD } = page(makeServer());
  const hud = OCD.hudStyles;
  assert.deepEqual([...hud.NODE_TYPES], ['music_video.hud_plan', 'music_video.hud_render']);
  assert.equal(hud.OPTIONS_SOURCE, 'hud-styles');

  const data = hud.normalizeCatalog(catalog());
  assert.deepEqual(data.builtins.map((item) => item.id), ['news', 'kuble']);
  assert.equal(data.briefing, false, 'the briefing is off until the server offers it');
  assert.equal(hud.normalizeCatalog({ ...catalog(), briefing: { available: true }, juiceAvailable: true }).briefing, true);
  const [news, kuble] = data.builtins;
  assert.deepEqual(JSON.parse(JSON.stringify(news.tokens.find((token) => token.name === 'crawl-seconds'))), { name: 'crawl-seconds', value: 46 });
  assert.equal(news.tokens.find((token) => token.name === 'logo-inset').value, undefined, 'a token without a value of the base');
  assert.deepEqual(JSON.parse(JSON.stringify(kuble.tokens)), [{ name: 'night', value: '#05070C' }, { name: 'ink', value: '#F2F4F8' }, { name: 'logo-size' }, { name: 'logo-inset' }], 'names with the values beside them are read too');

  // the body of a stored style: only what differs, numbers stay numbers, headlines are lines, no frame without a base frame
  const draft = hud.draftFromBase(news, 'Test');
  draft.vars = { 'crawl-seconds': '30', 'bg-page': '#111111', 'logo-inset': '' };
  draft.slots = { show: '  Abendschau ', channel: '   ', headlines: 'Eins\n\n Zwei \n' };
  draft.frameHtml = '<div>{{show}}</div>';
  draft.fonts.display = { branding: 'kuble', file: 'a.ttf', family: 'Montserrat' };
  draft.logo = { file: 'logo-1.png', position: 'tl' };
  const body = JSON.parse(JSON.stringify(hud.payloadOf(draft, news)));
  assert.deepEqual(body, {
    label: 'Test', base: 'news', accent: '#B026FF', vars: { 'crawl-seconds': 30, 'bg-page': '#111111' }, slots: { show: 'Abendschau', headlines: ['Eins', 'Zwei'] },
    fonts: { display: { branding: 'kuble', file: 'a.ttf', family: 'Montserrat' } }, logo: { file: 'logo-1.png', position: 'tl' },
    post: { glitch: 'rgb', grain: 1, vignette: true, bloom: false }, extraCss: '', frameHtml: '<div>{{show}}</div>', source: 'manual'
  });
  assert.equal('id' in body, false, 'the id is in the address, never in the body');
  const onKuble = hud.draftFromBase(kuble, 'K');
  onKuble.frameHtml = '<div>x</div>';
  assert.equal(hud.payloadOf(onKuble, kuble).frameHtml, null, 'no frame HTML for a base without a frame');

  // the field a message of the server belongs to
  for (const [message, field] of [
    ['label must be text of at most 48 characters without controls', 'label'],
    ['label must not be empty', 'label'],
    ['accent must be a hex RGB colour', 'accent'],
    ['unknown variable foo-bar', 'var:foo-bar'],
    ['unsafe variable value for bg-page', 'var:bg-page'],
    ['logo-size must be a CSS length', 'var:logo-size'],
    ['unknown slot wire', 'slot:wire'],
    ['headlines must contain at most 32 lines', 'slot:headlines'],
    ['breaking must be text of at most 64 characters without controls', 'slot:breaking'],
    ['HTML tag is not allowed', 'frameHtml'],
    ['frameHtml requires a base with frameHtml', 'frameHtml'],
    ['CSS function attr is not allowed', 'extraCss'],
    ['only @keyframes with u- names is allowed', null],
    ['font is not TTF/OTF', 'fonts'],
    ['logo magic bytes do not match a raster image', 'logo'],
    ['invalid post option grain', 'post:grain'],
    ['style snapshot is too large', null]
  ]) assert.equal(hud.fieldOfMessage(message), field, message);

  assert.equal(hud.safeFileName('Schöne Schrift Bold.TTF'), 'Schone-Schrift-Bold.ttf');
  assert.equal(hud.safeFileName('../../logo .png'), 'logo.png');
  assert.match(hud.safeFileName('日本.otf'), /^[a-zA-Z0-9][a-zA-Z0-9._-]*\.otf$/);
}

function testWiring() {
  const html = read('public/index.html');
  const script = html.indexOf('<script src="nodes/hud-styles-ui.js"></script>');
  assert.ok(script > html.indexOf('<script src="nodes/node-ui.js"></script>'), 'the editor loads after node-ui.js');
  assert.ok(script < html.indexOf('<script src="nodes/inspector.js"></script>'), 'the editor loads before the inspector');
  const source = read('public/nodes/hud-styles-ui.js');
  assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write/.test(source), 'texts of a style never become markup of the app');
  assert.match(source, /sandbox: 'allow-scripts'/);
  assert.ok(!source.includes('allow-same-origin'), 'the preview frame never gets the origin of the app');
  assert.match(read('public/nodes/inspector.js'), /OCD\.hudStyles\.fieldAction\(node, param/);
  const css = read('public/nodes/nodes.css');
  for (const name of ['.nv-dialog.is-hud', '.nv-hs-list', '.nv-hs-form', '.nv-hs-preview', '.nv-hs-frame', '.nv-hs-banner[hidden]']) assert.ok(css.includes(name), `style of ${name}`);
}

/* ---------- 2. from the inspector to a stored style ---------- */

function renderInspector(page_, type_, onParam) {
  const reg = graphLib.indexRegistry(JSON.parse(JSON.stringify(registry.publicRegistry())));
  const host = new FakeNode('div');
  const inspector = page_.OCD.inspector.createInspector({ host, getReg: () => reg, callbacks: { onParam } });
  inspector.render({
    workflow: { id: 'test' },
    graph: { nodes: [{ id: 'n', type: type_, typeVersion: 1, x: 0, y: 0, params: { theme: 'news' } }], edges: [], notes: [], groups: [] },
    selection: { nodes: new Set(['n']), notes: new Set(), groups: new Set(), edge: null }
  });
  return { host, inspector };
}

async function testEditor() {
  const server = makeServer();
  const page_ = page(server);
  const { OCD } = page_;
  const T = OCD.ui.T;

  // the planner offers the button too
  const planner = renderInspector(page_, 'music_video.hud_plan', () => {});
  assert.equal(planner.host.find((node) => node.dataset && node.dataset.hudStyles === '1').length, 1, 'the planner has «Stile …»');
  planner.inspector.dispose();
  // a node that is not a HUD node has none
  assert.equal(OCD.hudStyles.fieldAction({ type: 'image.generate' }, { id: 'theme' }), null);
  assert.equal(OCD.hudStyles.fieldAction({ type: 'music_video.hud_render' }, { id: 'quality' }), null);

  const params = [];
  const { host, inspector } = renderInspector(page_, 'music_video.hud_render', (...args) => params.push(args));
  const actions = host.find((node) => node.dataset && node.dataset.hudStyles === '1');
  assert.equal(actions.length, 1, 'the renderer has «Stile …» at the parameter «Stil»');
  assert.equal(actions[0].textContent, 'Stile …');
  assert.equal(dialogs(page_).length, 0);

  actions[0].fire('click');
  const handle = OCD.hudStyles.open();
  assert.equal(OCD.hudStyles.open(), handle, 'one editor at a time');
  await handle.ready;
  await flush();
  assert.equal(dialogs(page_).length, 1, 'the dialog is open');
  const backdrop = dialogs(page_)[0];
  const panel = byClass(backdrop, 'nv-dialog')[0];
  assert.equal(panel.getAttribute('role'), 'dialog');
  assert.equal(panel.getAttribute('aria-modal'), 'true');
  const titled = backdrop.find((node) => idOf(node) === panel.getAttribute('aria-labelledby'));
  assert.equal(titled.length, 1);
  assert.equal(titled[0].textContent, 'HUD-Stile');

  // list: the person's own styles and the built-in ones; the style of the node (news) is the one shown
  const names = () => byClass(backdrop, 'nv-hs-item-name').map((node) => node.textContent);
  assert.deepEqual(names(), ['Mein Stil', 'Hausstil', 'News', 'Kuble']);
  assert.deepEqual(byClass(backdrop, 'nv-hs-group').map((node) => node.textContent), ['Eigene Stile', 'Eingebaut']);
  const subs = byClass(backdrop, 'nv-hs-item-sub').map((node) => node.textContent);
  assert.equal(subs[0], 'Kuble');
  assert.equal(subs[1], 'Gemeinsam · News', 'a shared style of an admin says so');
  const activeItem = () => byClass(backdrop, 'nv-hs-item').filter((node) => node.classes.has('is-active'));
  assert.equal(activeItem().length, 1);
  assert.equal(activeItem()[0].getAttribute('aria-current'), 'true');
  assert.equal(byClass(activeItem()[0], 'nv-hs-item-name')[0].textContent, 'News');
  assert.equal(byClass(backdrop, 'nv-hs-fieldset')[0].disabled, true, 'a built-in style is read only');
  assert.equal(byClass(backdrop, 'nv-hs-foot-status')[0].textContent, T('nodes.hudStyles.status.builtin'));
  const briefing = backdrop.find((node) => node.tagName === 'BUTTON' && node.textContent === 'Aus Briefing');
  assert.equal(briefing.length, 1);
  assert.equal(briefing[0].hidden, true, '«Aus Briefing» stays hidden until the server offers it');

  // preview: a PNG is asked for first; the 501 moves to the iframe for good
  const previews = () => server.calls.filter((call) => call.url === 'api/hud-styles/preview');
  assert.deepEqual(previews().map((call) => call.body.format), ['png', 'html']);
  assert.equal(previews()[0].body.time, 2);
  assert.equal('id' in previews()[0].body.style, false, 'a style that is not stored is previewed without an id');
  const frames = () => backdrop.find((node) => node.tagName === 'IFRAME');
  assert.equal(frames().length, 1, 'the preview is an iframe after the 501');
  assert.equal(frames()[0].getAttribute('sandbox'), 'allow-scripts');
  assert.ok(!String(frames()[0].getAttribute('sandbox')).includes('allow-same-origin'));
  assert.equal(frames()[0].srcdoc, PREVIEW_HTML);
  assert.equal(frames()[0].getAttribute('src'), null, 'the page comes as srcdoc, not as an address');
  assert.equal(byClass(backdrop, 'nv-hs-free')[0].textContent, 'kostenlos');
  // the time slider: 0 to 8 seconds; in the iframe the page seeks by a message, no new request
  const time = control(backdrop, 'Zeitpunkt');
  assert.equal(time.getAttribute('min'), '0');
  assert.equal(time.getAttribute('max'), '8');
  const posted = [];
  frames()[0].contentWindow = { postMessage: (message, target) => posted.push([message, target]) };
  time.value = '5.5';
  time.fire('input');
  time.fire('change');
  await flush();
  assert.deepEqual(JSON.parse(JSON.stringify(posted)), [[{ type: 'hud-preview-seek', time: 5.5 }, '*'], [{ type: 'hud-preview-seek', time: 5.5 }, '*']]);
  assert.equal(previews().length, 2, 'seeking in the iframe asks the server nothing');

  // «Neu aus Basis»: choose news in the small dialog
  button(backdrop, 'Neu aus Basis').fire('click');
  await flush();
  assert.equal(dialogs(page_).length, 2, 'the choice of the base is a dialog above the editor');
  const chooser = dialogs(page_)[1];
  const baseChoice = chooser.find((node) => node.tagName === 'SELECT')[0];
  assert.deepEqual(baseChoice.children.map((option) => option.getAttribute('value')), ['news', 'kuble']);
  baseChoice.value = 'news';
  button(chooser, 'Anlegen').fire('click');
  await flush();
  assert.equal(dialogs(page_).length, 1);

  // the form holds the values of the base
  const name = control(backdrop, 'Name');
  assert.equal(name.value, 'News (eigener Stil)');
  assert.equal(name.getAttribute('maxlength'), '48');
  const base = control(backdrop, 'Basis');
  assert.equal(base.value, 'news');
  assert.equal(base.disabled, true);
  assert.equal(control(backdrop, 'Akzent').value, '#B026FF');
  assert.equal(byClass(backdrop, 'nv-hs-fieldset')[0].disabled, false);
  assert.equal(control(backdrop, 'bg-page').value, '#000000');
  assert.equal(control(backdrop, 'red-main').value, '#d90404');
  assert.equal(control(backdrop, 'neon-violet').value, 'var(--acc)', 'a value that is no hex colour is a text field');
  assert.equal(control(backdrop, 'crawl-seconds').value, '46');
  assert.equal(control(backdrop, 'Glitch').value, 'rgb');
  assert.deepEqual(control(backdrop, 'Glitch').children.map((option) => option.getAttribute('value')), ['rgb', 'prism', 'vhs', 'riso']);
  const grain = control(backdrop, 'Filmkorn');
  assert.deepEqual([grain.getAttribute('min'), grain.getAttribute('max'), grain.value], ['0', '2', '1']);
  assert.equal(control(backdrop, 'Vignette').getAttribute('aria-checked'), 'true');
  assert.equal(control(backdrop, 'Bloom (Lichtschein)').getAttribute('aria-checked'), 'false');
  assert.equal(control(backdrop, 'HD-Badge').getAttribute('placeholder'), 'HD NEWS', 'a slot shows the text of the base');
  assert.equal(control(backdrop, 'HD-Badge').value, '');
  for (const label of ['Sendung', 'Sender', 'Gast', 'Schlagzeilen', 'Zusatz-CSS', 'Rahmen-HTML']) control(backdrop, label);
  assert.equal(control(backdrop, 'Rahmen-HTML').tagName, 'TEXTAREA');
  assert.ok(backdrop.find((node) => node.classes && node.classes.has('nv-field-hint') && node.textContent.includes('{{show}}')).length, 'the frame field explains the placeholders');
  assert.ok(backdrop.find((node) => node.classes && node.classes.has('nv-hs-notice') && /kein Script/.test(node.textContent)).length, 'the safety rules are stated');
  const advanced = backdrop.find((node) => node.tagName === 'DETAILS' && node.dataset.key === 'advanced')[0];
  assert.equal(advanced.open, false, 'the code fields are folded');
  assert.equal(byClass(backdrop, 'nv-hs-foot-status')[0].textContent, T('nodes.hudStyles.status.new'));
  assert.deepEqual(names(), ['News (eigener Stil)', 'Mein Stil', 'Hausstil', 'News', 'Kuble'], 'the new style stands in the list');

  // saving: the server refuses the name, the message stands at the field
  const save = button(backdrop, 'Speichern');
  assert.equal(save.disabled, false);
  server.state.create.push({ status: 400, body: { code: 'HUD_STYLE_INVALID', error: 'Invalid HUD style: label must be text of at most 48 characters without controls', errors: ['label must be text of at most 48 characters without controls', 'CSS function attr is not allowed'] } });
  save.fire('click');
  await flush();
  const posts = () => server.calls.filter((call) => call.method === 'POST' && call.url === 'api/hud-styles');
  assert.equal(posts().length, 1);
  assert.deepEqual(posts()[0].body, {
    label: 'News (eigener Stil)', base: 'news', accent: '#B026FF', vars: {}, slots: {}, fonts: {}, logo: null,
    post: { glitch: 'rgb', grain: 1, vignette: true, bloom: false }, extraCss: '', frameHtml: null, source: 'manual'
  });
  const nameField = fieldOf(backdrop, 'Name');
  assert.ok(nameField.classes.has('has-error'));
  const nameError = byClass(nameField, 'nv-field-error')[0];
  assert.equal(nameError.hidden, false);
  assert.equal(nameError.textContent, 'label must be text of at most 48 characters without controls');
  assert.equal(nameError.getAttribute('role'), 'alert');
  assert.equal(control(backdrop, 'Name').getAttribute('aria-invalid'), 'true');
  assert.equal(control(backdrop, 'Name').getAttribute('aria-describedby'), idOf(nameError));
  const cssField = fieldOf(backdrop, 'Zusatz-CSS');
  assert.equal(byClass(cssField, 'nv-field-error')[0].textContent, 'CSS function attr is not allowed');
  assert.equal(backdrop.find((node) => node.tagName === 'DETAILS' && node.dataset.key === 'advanced')[0].open, true, 'a message in a folded part opens it');
  assert.equal(fieldOf(backdrop, 'Akzent').classes.has('has-error'), false);
  assert.equal(dialogs(page_).length, 1, 'the editor stays open');

  // an empty name never reaches the server
  type(control(backdrop, 'Name'), '   ');
  assert.equal(byClass(fieldOf(backdrop, 'Name'), 'nv-field-error')[0].hidden, true, 'typing clears the message of the field');
  button(backdrop, 'Speichern').fire('click');
  await flush();
  assert.equal(posts().length, 1);
  assert.equal(byClass(fieldOf(backdrop, 'Name'), 'nv-field-error')[0].textContent, T('nodes.hudStyles.error.name'));

  // changes: a colour, a slot, the look; then the style is stored
  type(control(backdrop, 'Name'), 'Abendnachrichten');
  type(control(backdrop, 'Akzent'), '#00ccaa');
  type(control(backdrop, 'bg-page'), '#101820');
  type(control(backdrop, 'crawl-seconds'), '30');
  type(control(backdrop, 'HD-Badge'), 'UHD');
  type(control(backdrop, 'Schlagzeilen'), 'Erste Zeile\nZweite Zeile');
  control(backdrop, 'Vignette').fire('click');
  const grainNow = control(backdrop, 'Filmkorn');
  grainNow.value = '0.5';
  grainNow.fire('input');
  assert.equal(byClass(backdrop, 'nv-hs-foot-status')[0].textContent, T('nodes.hudStyles.status.dirty'));
  const optionsBefore = page_.optionCalls.filter((source) => source === 'hud-styles').length;
  button(backdrop, 'Speichern').fire('click');
  await flush();
  assert.equal(posts().length, 2);
  assert.deepEqual(posts()[1].body, {
    label: 'Abendnachrichten', base: 'news', accent: '#00ccaa', vars: { 'bg-page': '#101820', 'crawl-seconds': 30 }, slots: { hd: 'UHD', headlines: ['Erste Zeile', 'Zweite Zeile'] }, fonts: {}, logo: null,
    post: { glitch: 'rgb', grain: 0.5, vignette: false, bloom: false }, extraCss: '', frameHtml: null, source: 'manual'
  });
  assert.equal(page_.optionCalls.filter((source) => source === 'hud-styles').length, optionsBefore + 1, 'the style lists of the nodes are read again');
  assert.deepEqual(names(), ['Abendnachrichten', 'Mein Stil', 'Hausstil', 'News', 'Kuble']);
  assert.equal(byClass(backdrop, 'nv-hs-foot-status')[0].textContent, T('nodes.hudStyles.status.saved'));
  assert.equal(button(backdrop, 'Speichern').disabled, true, 'nothing to save');
  assert.equal(control(backdrop, 'Akzent').value, '#00CCAA', 'the form shows what the server stored');
  assert.equal(control(backdrop, 'bg-page').value, '#101820');
  // a reset puts the value of the base back
  const reset = byClass(fieldOf(backdrop, 'bg-page'), 'nv-field-action')[0];
  assert.equal(reset.hidden, false);
  assert.equal(byClass(fieldOf(backdrop, 'red-main'), 'nv-field-action')[0].hidden, true, 'no reset for an unchanged token');
  reset.fire('click');
  assert.equal(control(backdrop, 'bg-page').value, '#000000');
  assert.equal(reset.hidden, true);
  assert.equal(button(backdrop, 'Speichern').disabled, false);

  // the preview of a stored style carries its id and never asks for a PNG again
  button(backdrop, 'Aktualisieren').fire('click');
  await flush();
  const last = previews()[previews().length - 1];
  assert.equal(last.body.format, 'html');
  assert.equal(last.body.style.id, NEW_ID);
  assert.equal('bg-page' in last.body.style.vars, false, 'the preview shows the form, not the stored state');
  assert.equal(previews().filter((call) => call.body.format === 'png').length, 1, 'after the 501 the server is not asked for a picture again');

  // «Für diesen Node verwenden»: the change is stored (PATCH), the node gets the id, the dialog closes
  let closedWith = 'open';
  handle.then(() => {
    closedWith = 'closed';
  });
  const patchServer = server.calls.length;
  // PATCH of the new style: answered like the server does, with the stored style
  const original = page_.window.fetch;
  page_.window.fetch = async (url, init = {}) => {
    if (init.method === 'PATCH' && url === `api/hud-styles/${NEW_ID}`) {
      const body = JSON.parse(init.body);
      server.calls.push({ method: 'PATCH', url, body });
      return response(200, { style: { ...body, id: NEW_ID } });
    }
    return original(url, init);
  };
  button(backdrop, 'Für diesen Node verwenden').fire('click');
  await flush();
  const patches = server.calls.slice(patchServer).filter((call) => call.method === 'PATCH');
  assert.equal(patches.length, 1);
  assert.deepEqual(patches[0].body.vars, { 'crawl-seconds': 30 });
  assert.equal(params.length, 1);
  assert.deepEqual([params[0][0], params[0][1], params[0][2]], ['n', 'theme', NEW_ID]);
  assert.equal(dialogs(page_).length, 0, 'the dialog is closed');
  assert.equal(closedWith, 'closed');
  assert.equal((page_.document.listeners.keydown || []).length, 0, 'no key listener stays behind');
  inspector.dispose();
}

/* ---------- 3. an own style, a shared style, closing ---------- */

async function testOwnAndClosing() {
  const server = makeServer();
  const page_ = page(server);
  const { OCD } = page_;

  // opened with the id of an own style: it is loaded into the form
  const handle = OCD.hudStyles.open({ selected: 'u-mine-1' });
  await handle.ready;
  await flush();
  const backdrop = dialogs(page_)[0];
  assert.equal(control(backdrop, 'Name').value, 'Mein Stil');
  assert.equal(control(backdrop, 'Basis').value, 'kuble');
  assert.equal(control(backdrop, 'night').value, '#101010', 'the override of the style, not the value of the base');
  assert.equal(control(backdrop, 'ink').value, '#F2F4F8');
  assert.equal(control(backdrop, 'Sendung').value, 'Abendschau');
  assert.equal(control(backdrop, 'Schlagzeilen').value, 'Eins\nZwei');
  assert.equal(control(backdrop, 'Glitch').value, 'vhs');
  assert.equal(control(backdrop, 'Zusatz-CSS').value, '.x{color:red}');
  assert.equal(backdrop.find((node) => node.tagName === 'LABEL' && node.textContent === 'Rahmen-HTML').length, 0, 'no frame field for a base without a frame');
  assert.deepEqual(byClass(backdrop, 'nv-hs-asset-name').map((node) => node.textContent), ['display-1.ttf', 'Schrift der Basis', 'logo.png']);
  const thumb = byClass(backdrop, 'nv-hs-logo-thumb')[0];
  assert.equal(thumb.getAttribute('src'), 'api/brandings/kuble/assets/logo.png');
  const corners = backdrop.find((node) => node.getAttribute && node.getAttribute('role') === 'radio');
  assert.deepEqual(corners.map((node) => node.getAttribute('aria-checked')), ['false', 'false', 'true', 'false'], 'the logo sits bottom left');
  assert.equal(button(backdrop, 'Löschen').hidden, false);
  assert.equal(backdrop.find((node) => node.tagName === 'BUTTON' && node.textContent === 'Für diesen Node verwenden')[0].hidden, true, 'no node asked: no «use» button');
  assert.equal(button(backdrop, 'Speichern').disabled, true);
  // a file that is no TTF/OTF is refused at the field, nothing is uploaded
  const fontFile = backdrop.find((node) => node.tagName === 'INPUT' && node.getAttribute('type') === 'file')[0];
  assert.equal(fontFile.getAttribute('accept'), '.ttf,.otf');
  fontFile.files = [{ name: 'Brand.woff2', type: 'font/woff2' }];
  fontFile.fire('change');
  await flush();
  assert.equal(byClass(fieldOf_group(backdrop, 'Display-Schrift (Titel)'), 'nv-field-error')[0].textContent, OCD.ui.T('nodes.hudStyles.error.fontType'));
  assert.equal(server.calls.filter((call) => /assets/.test(call.url)).length, 0);

  // Escape without changes closes at once
  key(page_, 'Escape');
  await flush();
  assert.equal(dialogs(page_).length, 0);

  // Escape with changes asks; «Weiter bearbeiten» keeps the editor, «Verwerfen» closes it without a request
  const again = OCD.hudStyles.open({ selected: 'u-mine-1' });
  await again.ready;
  await flush();
  const second = dialogs(page_)[0];
  type(control(second, 'Name'), 'Mein Stil 2');
  key(page_, 'Escape');
  await flush();
  assert.equal(dialogs(page_).length, 2, 'unsaved changes: a question');
  const question = dialogs(page_)[1];
  assert.equal(byClass(question, 'nv-dialog-title')[0].textContent, 'Änderungen speichern?');
  button(question, 'Weiter bearbeiten').fire('click');
  await flush();
  assert.equal(dialogs(page_).length, 1);
  assert.equal(control(second, 'Name').value, 'Mein Stil 2');
  // leaving for another style asks as well
  byClass(second, 'nv-hs-item').find((node) => node.textContent.startsWith('Hausstil')).fire('click');
  await flush();
  assert.equal(dialogs(page_).length, 2);
  button(dialogs(page_)[1], 'Weiter bearbeiten').fire('click');
  await flush();
  button(second, 'Schliessen').fire('click');
  await flush();
  button(dialogs(page_)[1], 'Verwerfen').fire('click');
  await flush();
  assert.equal(dialogs(page_).length, 0);
  assert.equal(server.calls.filter((call) => call.method !== 'GET' && call.url !== 'api/hud-styles/preview').length, 0, 'discarding stores nothing');
}

// the wrapper of a field whose label names a group of controls (span with an id, the group names it)
function fieldOf_group(scope, label) {
  const found = scope.find((node) => node.classes && node.classes.has('nv-hs-field') && node.find((child) => child.tagName === 'SPAN' && child.classes.has('nv-field-label') && child.textContent === label).length > 0);
  assert.equal(found.length, 1, `one group «${label}»`);
  return found[0];
}

/* ---------- 4. a server with Chromium: the preview is a picture ---------- */

async function testPngPreview() {
  const server = makeServer({ png: true });
  const urls = [];
  const page_ = page(server, { URL: { createObjectURL: () => (urls.push('made'), 'blob:preview-1'), revokeObjectURL: (url) => urls.push(`revoked ${url}`) } });
  const handle = page_.OCD.hudStyles.open({ selected: 'kuble' });
  await handle.ready;
  await flush();
  const backdrop = dialogs(page_)[0];
  assert.deepEqual(server.calls.filter((call) => call.url === 'api/hud-styles/preview').map((call) => call.body.format), ['png']);
  const shot = byClass(backdrop, 'nv-hs-shot');
  assert.equal(shot.length, 1);
  assert.equal(shot[0].getAttribute('src'), 'blob:preview-1');
  assert.equal(backdrop.find((node) => node.tagName === 'IFRAME').length, 0);
  key(page_, 'Escape');
  await flush();
  assert.deepEqual(urls, ['made', 'revoked blob:preview-1'], 'the picture is released when the dialog closes');
}

async function main() {
  testHelpers();
  console.log('ok testHelpers');
  testWiring();
  console.log('ok testWiring');
  await testEditor();
  console.log('ok testEditor');
  await testOwnAndClosing();
  console.log('ok testOwnAndClosing');
  await testPngPreview();
  console.log('ok testPngPreview');
  console.log('test-hud-style-editor.js: ok');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
