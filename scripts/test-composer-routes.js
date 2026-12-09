'use strict';

// Exercise the registered Express handlers even where the sandbox cannot listen.
// The same assertions also run over a real ephemeral HTTP server when permitted.
const assert = require('node:assert/strict');
const express = require('express');
const http = require('node:http');
const access = require('../lib/access');
const loadTestModule = require('./support/load-test-module');
const { registerNodeRoutes, STATUS_BY_CODE } = loadTestModule(require.resolve('../lib/nodes/routes'), [], {
  '../access': { ...access, viewerOf: () => viewer, canUse: () => canUse }
});

let viewer = { active: false, email: 'test@example.invalid' };
let canUse = true;
const calls = [];
const info = { estimateUsd: 0.235, available: true, layers: '3', resolution: '2K' };
const outcome = { nodeId: 'composer', layerId: 'photo', params: { layers: { layers: [] }, assets: [] }, newAssets: [], parts: [], costUsd: 0.1 };
const root = '/api/workflows/workflow/composer/composer';

function failure(code) {
  return Object.assign(new Error(`Test ${code}`), { code, params: { estimateUsd: info.estimateUsd } });
}

function makeApp() {
  const app = express();
  app.use(express.json());
  registerNodeRoutes(app, {
    engine: {}, timelineService: {},
    sessions: { isValidId: (id) => typeof id === 'string' && /^[A-Za-z0-9_-]+$/.test(id) },
    store: { readWorkflow: async () => ({ id: 'workflow' }) },
    composerService: {
      textInfo: (options) => { calls.push({ kind: 'text-info', options }); return info; },
      textToLayers: async (who, id, request) => {
        calls.push({ kind: 'text', viewer: who, id, request });
        if (request.layerId?.startsWith('error:')) throw failure(request.layerId.slice(6));
        return outcome;
      },
      splitInfo: (options) => { calls.push({ kind: 'info', options }); return info; },
      splitLayer: async (who, id, request) => {
        calls.push({ kind: 'split', viewer: who, id, request });
        if (request.prompt?.startsWith('error:')) throw failure(request.prompt.slice(6));
        return outcome;
      }
    }
  });
  return app;
}

function handlerClient(app) {
  return async (method, url, body) => {
    const parsed = new URL(url, 'http://test.invalid');
    const match = /^\/api\/workflows\/([^/]+)\/composer\/([^/]+)\/(split-info|split|text-info|text-to-layers)$/.exec(parsed.pathname);
    assert.ok(match, 'the test URL must name a Composer route');
    const routePath = `/api/workflows/:id/composer/:nodeId/${match[3]}`;
    const layer = app._router.stack.find((entry) => entry.route?.path === routePath && entry.route.methods[method.toLowerCase()]);
    assert.ok(layer, `${method} ${routePath} is registered`);
    const req = { params: { id: decodeURIComponent(match[1]), nodeId: decodeURIComponent(match[2]) },
      query: Object.fromEntries(parsed.searchParams), body, headers: {} };
    const response = { status: 200, body: undefined };
    const res = { status(code) { response.status = code; return this; }, json(value) { response.body = value; return this; } };
    await layer.route.stack.at(-1).handle(req, res);
    assert.notEqual(response.body, undefined, 'the async route must finish its response');
    return response;
  };
}

function httpClient(port) {
  return (method, url, body) => new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const req = http.request({ host: '127.0.0.1', port, path: url, method,
      headers: data === null ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { text += chunk; });
      res.on('error', reject);
      res.on('end', () => {
        try { resolve({ status: res.statusCode, body: JSON.parse(text) }); } catch (error) { reject(error); }
      });
    });
    req.setTimeout(5000, () => req.destroy(new Error('Composer HTTP request timed out')));
    req.on('error', reject);
    req.end(data);
  });
}

async function exercise(request) {
  calls.length = 0;
  let result = await request('GET', `${root}/split-info?layers=3&resolution=2K`);
  assert.deepEqual(result, { status: 200, body: info });
  assert.deepEqual(calls.at(-1), { kind: 'info', options: { layers: '3', resolution: '2K' } });
  const body = { layerId: 'photo', assetId: 'asset-1', layers: '3', resolution: '2K', prompt: 'Split', lang: 'en', maxUsd: 1, apply: true };
  result = await request('POST', `${root}/split`, body);
  assert.deepEqual(result, { status: 200, body: outcome });
  assert.deepEqual(calls.at(-1), { kind: 'split', viewer, id: 'workflow', request: { ...body, nodeId: 'composer', apply: false } },
    'the route delegates the options but always leaves the editor in charge of applying the patch');
  await request('POST', `${root}/split`, { assetId: '../foreign', layerId: 123 });
  assert.equal(calls.at(-1).request.assetId, undefined);
  assert.equal(calls.at(-1).request.layerId, '');
  for (const [code, status] of [
    ['COMPOSER_NEEDS_APPROVAL', 409], ['COMPOSER_LAYER_NOT_FOUND', 404], ['COMPOSER_SOURCE_MISSING', 409],
    ['COMPOSER_UNAVAILABLE', 409], ['INVALID_REQUEST', 400], ['FORBIDDEN_FOR_ROLE', 403]
  ]) {
    assert.equal(STATUS_BY_CODE[code], status);
    result = await request('POST', `${root}/split`, { ...body, prompt: `error:${code}` });
    assert.equal(result.status, status, code);
    assert.equal(result.body.code, code);
    assert.equal(result.body.error, `Test ${code}`);
    assert.deepEqual(result.body.params, { estimateUsd: info.estimateUsd }, 'structured approval details reach the client');
  }
  result = await request('GET', `${root}/text-info?resolution=2K`);
  assert.deepEqual(result, { status: 200, body: info });
  assert.deepEqual(calls.at(-1), { kind: 'text-info', options: { resolution: '2K' } });
  const textBody = { layerId: 'photo', assetId: 'asset-1', resolution: '2K', lang: 'en', maxUsd: 1, apply: true };
  result = await request('POST', `${root}/text-to-layers`, textBody);
  assert.deepEqual(result, { status: 200, body: outcome });
  assert.deepEqual(calls.at(-1), { kind: 'text', viewer, id: 'workflow', request: { ...textBody, nodeId: 'composer', apply: false } });
  await request('POST', `${root}/text-to-layers`, { layerId: 123, assetId: '../foreign' });
  assert.equal(calls.at(-1).request.assetId, undefined);
  assert.equal(calls.at(-1).request.layerId, '');
  for (const [code, status] of [['COMPOSER_NO_TEXT', 409], ['COMPOSER_NEEDS_APPROVAL', 409], ['COMPOSER_UNAVAILABLE', 409], ['FORBIDDEN_FOR_ROLE', 403]]) {
    assert.equal(STATUS_BY_CODE[code], status);
    result = await request('POST', `${root}/text-to-layers`, { ...textBody, layerId: `error:${code}` });
    assert.equal(result.status, status);
    assert.equal(result.body.code, code);
    assert.deepEqual(result.body.params, { estimateUsd: info.estimateUsd });
  }
  const count = calls.length;
  for (const [method, url] of [['GET', '/api/workflows/bad%20id/composer/composer/split-info'],
    ['POST', '/api/workflows/workflow/composer/bad%20id/split'],
    ['GET', '/api/workflows/bad%20id/composer/composer/text-info'], ['POST', '/api/workflows/workflow/composer/bad%20id/text-to-layers']]) {
    result = await request(method, url, {});
    assert.deepEqual([result.status, result.body.code], [400, 'INVALID_ID']);
  }
  assert.equal(calls.length, count, 'invalid ids never reach the service');
  viewer = { active: true, email: 'test@example.invalid' };
  canUse = false;
  try {
    for (const [method, action] of [['GET', 'split-info'], ['POST', 'split'], ['GET', 'text-info'], ['POST', 'text-to-layers']]) {
      result = await request(method, `${root}/${action}`, method === 'POST' ? body : undefined);
      assert.deepEqual([result.status, result.body.code], [404, 'WORKFLOW_NOT_FOUND']);
    }
    assert.equal(calls.length, count, 'both routes guard workflow access before service calls');
  } finally {
    viewer = { active: false, email: 'test@example.invalid' };
    canUse = true;
  }
}

async function main() {
  const app = makeApp();
  await exercise(handlerClient(app));
  console.log('ok Composer route handlers (in process)');
  const server = http.createServer(app);
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
  } catch (error) {
    if (error.code !== 'EPERM' && error.code !== 'EACCES') throw error;
    console.log(`skip Composer HTTP transport (listen ${error.code}); registered handlers were tested in process`);
    console.log('test-composer-routes.js: ok');
    return;
  }
  try {
    await exercise(httpClient(server.address().port));
    console.log('ok Composer routes over HTTP');
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
  console.log('test-composer-routes.js: ok');
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
