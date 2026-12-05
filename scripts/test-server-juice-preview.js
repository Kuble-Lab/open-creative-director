'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const http = require('node:http');
const { Readable, Duplex } = require('node:stream');
const express = require('express');
const { createIsolatedApp } = require('./support/isolated-app');

// Run the actual asset middleware and static-file transport without a TCP listening socket.
function request(app, url, { as = null, method = 'GET' } = {}) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    const socket = new Duplex({ read() {}, write(chunk, _encoding, done) { chunks.push(Buffer.from(chunk)); done(); } });
    const req = new Readable({ read() { this.push(null); } });
    Object.assign(req, { url, method, headers: { host: 'localhost' }, kubleUser: as || 'lokal', socket, connection: socket, httpVersionMajor: 1, httpVersionMinor: 1 });
    const res = new http.ServerResponse(req);
    res.assignSocket(socket);
    res.on('error', reject);
    res.on('finish', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      resolve({ status: res.statusCode, headers: new Headers(res.getHeaders()), text: raw.slice(raw.indexOf('\r\n\r\n') + 4) });
      socket.destroy();
    });
    app.handle(req, res, (err) => { if (err) reject(err); else res.status(404).end(); });
  });
}

(async () => {
  const iso = await createIsolatedApp({ loadServer: false });
  try {
    const store = iso.load('lib/store');
    await store.ensureDirs();
    iso.setEnv('AUTH_WHOAMI_URL', 'https://whoami.invalid');
    const app = express();
    const source = '// Session assets.' + fs.readFileSync(path.join(__dirname, '..', 'server.js'), 'utf8').split('// Session assets.')[1].split('const PUBLIC_REF_MIME')[0];
    vm.runInNewContext(source, { app, express, PATHS: { assetsDir: path.join(iso.root, 'assets'), thumbsDir: path.join(iso.root, 'thumbs') }, store,
      access: iso.load('lib/access'), thumbnails: iso.load('lib/thumbnails') });
    const api = (url, options) => request(app, url, options);
    const session = await store.createSession({ owner: 'alice@example.org' });
    const html = '<!doctype html><html><script>document.body.dataset.ready="yes"</script><body>Juice</body></html>';
    const asset = await store.saveAsset(session.id, { kind: 'document', buffer: Buffer.from(html), ext: '.html', prompt: '', cost: null });
    const text = await store.saveAsset(session.id, { kind: 'document', buffer: Buffer.from('Text'), ext: '.txt', prompt: '', cost: null });
    const url = `/preview${asset.url}`;
    const preview = await api(url, { as: 'alice@example.org' });
    assert.equal(preview.status, 200);
    assert.equal(preview.text, html, 'serve the original HTML including inline scripts');
    assert.equal(preview.headers.get('content-type'), 'text/html; charset=utf-8');
    assert.equal(preview.headers.get('content-disposition'), 'inline');
    assert.equal(preview.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(preview.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(preview.headers.get('cache-control'), 'private, no-store');
    const csp = preview.headers.get('content-security-policy');
    assert.match(csp, /^sandbox allow-scripts;/);
    assert.ok(!csp.includes('allow-same-origin'));
    for (const directive of ["default-src 'none'", "script-src 'unsafe-inline'", "connect-src 'none'", "form-action 'none'", "base-uri 'none'", "frame-ancestors 'self'",
      "style-src 'unsafe-inline' https://fonts.googleapis.com", 'font-src https://fonts.gstatic.com data:',
      'img-src data: blob: https://images.tryjuice.ai https://designs.tryjuice.ai', 'media-src https://images.tryjuice.ai https://designs.tryjuice.ai']) assert.ok(csp.includes(directive), directive);
    for (const as of ['bob@example.org', null]) assert.equal((await api(url, { as })).status, 404);
    assert.equal((await api(`/preview${text.url}`, { as: 'alice@example.org' })).status, 404);
    assert.equal((await api(`/preview/assets/${session.id}/missing.html`, { as: 'alice@example.org' })).status, 404);
    const download = await api(asset.url, { as: 'alice@example.org' });
    assert.equal(download.status, 200);
    assert.equal(download.headers.get('content-disposition'), 'attachment');
    assert.match(download.headers.get('content-security-policy'), /sandbox/);
    assert.ok(!download.headers.get('content-security-policy').includes('allow-scripts'));
    assert.equal((await api(url, { as: 'alice@example.org', method: 'HEAD' })).headers.get('content-disposition'), 'inline');
    for (const raw of [
      `/preview/assets/${session.id}/..%2F${session.id}%2F${asset.file}`,
      `/preview/assets/${session.id}/%252e%252e/secret.html`,
      '/preview/assets/%00/test.html'
    ]) assert.equal((await api(raw, { as: 'alice@example.org' })).status, 404, raw);
    assert.equal((await api(`/preview/assets//${session.id}/${asset.file}`, { as: 'bob@example.org' })).status, 404);
    await store.updateSessionSharing(session.id, { shareMode: 'team' });
    assert.equal((await api(url, { as: 'bob@example.org' })).status, 200, 'same visibility as assets after sharing');
    await store.updateSessionSharing(session.id, { shareMode: 'private' });
    assert.equal((await api(url, { as: 'bob@example.org' })).status, 404, 'revoked access cannot use a public cache');
    iso.setEnv('AUTH_WHOAMI_URL', undefined);
    assert.equal((await api(url)).status, 200, 'local mode remains available');
    assert.equal((await api(`/preview${text.url}`)).status, 404);
  } finally { await iso.cleanup(); }
  console.log('test-server-juice-preview.js: ok');
})().catch((error) => { console.error(error); process.exitCode = 1; });
