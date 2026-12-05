'use strict';
// Exercise the real route handlers without binding a port (also works in restricted sandboxes).
const assert = require('assert/strict');
const express = require('express');
const vm = require('vm');
const access = require('../lib/access');
const styles = require('../lib/hud-styles');
const { registerHudStyleRoutes } = require('../lib/hud-style-routes');
const app = express(); registerHudStyleRoutes(app);
const owner = { active: true, email: 'hud-api@example.com', kind: 'internal' };
const other = { ...owner, email: 'hud-api-other@example.com' };
const admin = { ...owner, admin: true };
async function invoke(url, { method = 'get', params = {}, body, query = {}, viewer = owner, headers = {} } = {}) {
  const route = app._router.stack.find((layer) => layer.route?.path === url && layer.route.methods[method]).route;
  let status = 200, type, payload;
  const res = { status(code) { status = code; return this; }, json(value) { payload = value; return this; }, type(value) { type = value; return this; }, send(value) { payload = value; return this; }, set() { return this; } };
  const req = { params, body, query, ip: 'local', get(name) { return headers[name]; } };
  const saved = access.viewerOf; access.viewerOf = () => viewer;
  try { await route.stack.at(-1).handle(req, res); } finally { access.viewerOf = saved; }
  return { status, type, body: payload };
}
async function main() {
  const ids = [];
  const root = '/api/hud-styles', single = root + '/:id';
  try {
    const listing = await invoke(root); assert.equal(listing.status, 200); assert.ok(listing.body.builtins.some((s) => s.id === 'news' && s.hasFrame && s.vars.includes('bg-page')));
    const made = await invoke(root, { method: 'post', body: { label: 'API HUD', base: 'news' } });
    assert.equal(made.status, 201); ids.push(made.body.id); const params = { id: made.body.id };
    const get = await invoke(single, { params }); assert.equal(get.body.editable, true);
    assert.equal((await invoke(single, { params, viewer: other })).status, 404);
    const changed = await invoke(single, { method: 'patch', params, body: { label: 'Changed' } }); assert.equal(changed.body.label, 'Changed');
    assert.equal((await invoke(single, { method: 'patch', params, body: { base: 'bad' } })).status, 400);
    assert.equal((await invoke(single, { method: 'patch', params, body: {}, viewer: other })).status, 404);
    const shared = await invoke(root, { method: 'post', viewer: admin, body: { label: 'Shared', base: 'hud' } }); ids.push(shared.body.id);
    assert.equal((await invoke(single, { method: 'patch', params: { id: shared.body.id }, body: {} })).status, 403);
    const duplicate = await invoke(single + '/duplicate', { method: 'post', params }); assert.equal(duplicate.status, 201); ids.push(duplicate.body.id);
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jGf8AAAAASUVORK5CYII=', 'base64');
    const asset = await invoke(single + '/assets', { method: 'post', params, body: png, query: { kind: 'logo' }, headers: { 'X-File-Name': 'demo.png' } });
    assert.equal(asset.status, 201); assert.ok(asset.body.file);
    const assetParams = { ...params, file: asset.body.file };
    assert.deepEqual((await invoke(single + '/assets/:file', { params: assetParams })).body, png);
    assert.equal((await invoke(single + '/assets/:file', { params: assetParams, viewer: other })).status, 404);
    assert.equal((await invoke(single + '/assets/:file', { method: 'delete', params: assetParams })).status, 200);
    assert.equal((await invoke(single + '/assets', { method: 'post', params, body: Buffer.from('bad'), query: { kind: 'logo' }, headers: { 'X-File-Name': 'bad.png' } })).status, 400);
    const html = await invoke(root + '/preview', { method: 'post', body: { style: changed.body, time: 4 } });
    assert.equal(html.status, 200); assert.equal(html.type, 'text/html');
    assert.ok(html.body.includes(`data-style="${params.id}"`));
    assert.ok(html.body.includes('hud-preview-seek')); assert.ok(html.body.includes('timeline')); assert.ok(!/<video\b[^>]*\bsrc=/.test(html.body));
    assert.match(html.body, /connect-src 'none'/);
    // Execute the preview-only clock adapter: query time, pause, parent messages, clamping.
    const times = [], listeners = {};
    const parent = {}, timeline = { pause() { times.push('pause'); }, seek(t, suppress) { times.push(['seek', t, suppress]); } };
    const sandbox = { URLSearchParams, location: { search: '?t=3' }, document: { documentElement: { dataset: {} } }, parent, __timelines: { main: timeline }, __hudRenderAt(t) { times.push(t); }, addEventListener(type, fn) { listeners[type] = fn; } };
    sandbox.window = sandbox;
    const clockScript = [...html.body.matchAll(/<script>([\s\S]*?)<\/script>/g)].at(-1)[1];
    vm.runInNewContext(clockScript, sandbox);
    assert.equal(times.at(-1), 3);
    assert.deepEqual(times[1], ['seek', 3, false]);
    listeners.message({ source: parent, data: { type: 'hud-preview-seek', time: 20 } });
    assert.equal(times.at(-1), 8);
    listeners.message({ source: {}, data: { type: 'seek', t: 1 } });
    assert.equal(times.at(-1), 8, 'unrelated windows cannot seek the preview');
    listeners.message({ source: parent, data: { type: 'seek', t: 2 } });
    assert.equal(times.at(-1), 2);

    assert.equal((await invoke(root + '/preview', { method: 'post', body: { style: { ...changed.body, frameHtml: '<script>alert(1)</script>' } } })).status, 400);
    assert.equal((await invoke(root + '/preview', { method: 'post', body: { style: changed.body, time: 9 } })).status, 400);
    assert.equal((await invoke(root + '/preview', { method: 'post', body: { style: changed.body, format: 'jpeg' } })).status, 400);
    const old = process.env.HUD_PREVIEW_CHROME; process.env.HUD_PREVIEW_CHROME = '';
    try { const unavailable = await invoke(root + '/preview', { method: 'post', body: { style: changed.body, format: 'png' } }); assert.equal(unavailable.status, 501); assert.equal(unavailable.body.code, 'HUD_PREVIEW_UNAVAILABLE'); }
    finally { if (old === undefined) delete process.env.HUD_PREVIEW_CHROME; else process.env.HUD_PREVIEW_CHROME = old; }
    assert.equal((await invoke(root + '/from-branding', { method: 'post', body: { branding: 'missing' } })).status, 404);
    const limited = { ...owner, email: 'api-quota@example.com' };
    for (let i = 0; i < 10; i++) { const s = await styles.createStyle({ label: 'quota', base: 'hud' }, { viewer: limited }); ids.push(s.id); }
    assert.equal((await invoke(root, { method: 'post', viewer: limited, body: { label: 'Too many', base: 'hud' } })).status, 409);
    for (let i = 0; i < 20; i++) await invoke(root + '/preview', { method: 'post', body: { style: changed.body } });
    assert.equal((await invoke(root + '/preview', { method: 'post', body: { style: changed.body } })).status, 429);
    assert.equal((await invoke(single, { method: 'delete', params })).status, 200);
    assert.equal((await invoke(single, { params })).status, 404);
  } finally { for (const id of ids) await styles.deleteStyle(id).catch(() => {}); }
  console.log('test-hud-styles-api.js: ok');
}
main().catch((err) => { console.error(err); process.exitCode = 1; });
