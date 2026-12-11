'use strict';

const assert = require('node:assert/strict');
const { app } = require('../server');
const costs = require('../lib/costs');
const budget = require('../lib/budget');
const or = require('../lib/openrouter');
const store = require('../lib/store');
const images = require('../lib/tools/images-assets');
const llm = require('../lib/nodes/llm');
const { flatFor, unknownJobCost, FLAT_BILLING, FLAT_USD } = require('../lib/billing/prices');

async function main() {
  const journal = [];
  const settled = [];
  costs.recordCost = async (entry) => journal.push(entry);
  budget.settle = (key, amount) => settled.push([key, amount]);
  process.env.AUTH_WHOAMI_URL = '';
  or.hasKey = () => true;
  or.postJson = async () => ({ choices: [{ message: { content: 'invalid' } }], usage: { cost: 0.03 } });
  const route = app._router.stack.find((layer) => layer.route?.path === '/api/roles/generate');
  const res = { status(code) { this.code = code; return this; }, json(body) { this.body = body; } };
  await route.route.stack.at(-1).handle({ body: { name: 'Test', brief: 'test' } }, res);
  assert.equal(res.code, 502);
  assert.match(JSON.stringify(res.body), /JSON/);
  assert.equal(journal[0].sessionId, 'roles');
  assert.equal(journal[0].cost, 0.03);

  process.env.AUTH_WHOAMI_URL = 'https://example.invalid';
  process.env.INTERNAL_EMAIL_DOMAINS = 'internal.example';
  const user = 'guest@example.org';
  assert.equal(flatFor('chat', user), FLAT_USD.chat());
  assert.equal(flatFor('image', 'a@internal.example'), null);
  assert.equal(unknownJobCost({ user: 'a@internal.example' }), null);
  assert.deepEqual(unknownJobCost({ user, estimateUsd: 0.23 }), { usd: 0.23, billing: FLAT_BILLING });
  assert.equal(unknownJobCost({ user, reservedUsd: 0.01 }).usd, Math.min(0.01, FLAT_USD.job()));

  const ctx = { user, config: { imageModel: 'vendor/image' }, sessionId: 's', budgetKey: 'run', emit() {} };
  const generate = () => images.runGenerateImage(ctx, { prompt: 'test' });
  const data = [{ b64_json: 'YQ==' }];
  or.createImage = async () => ({ data, usage: { cost: 0.12 } });
  store.saveAsset = async () => { throw new Error('disk full'); };
  await assert.rejects(generate(), /disk full/);
  assert.equal(journal.at(-1).cost, 0.12);
  assert.ok(journal.at(-1).bookingId);
  or.createImage = async () => ({ data: [{}], usage: { cost: 0.04 } });
  await assert.rejects(generate(), /Bilddaten/);
  assert.deepEqual(settled, [['run', 0.12], ['run', 0.04]]);
  store.saveAsset = async (_, asset) => ({ ...asset, id: 'img', file: 'img.png' });
  or.createImage = async () => ({ data });
  const { asset } = await generate();
  assert.equal(asset.costEstimated, true);
  assert.equal(asset.cost, FLAT_USD.image());
  assert.equal(journal.at(-1).billing, FLAT_BILLING);
  assert.equal(journal.at(-1).assetId, 'img', 'a saved image is booked with its asset id');
  assert.equal(journal[0].assetId, undefined, 'a failed save is booked without one');
  or.createImage = async () => ({ data, usage: { cost: 0 } });
  assert.equal((await generate()).asset.cost, 0);
  assert.equal(journal.at(-1).billing, undefined);

  budget.begin = async () => ({ release() {} });
  or.postJson = async () => ({ choices: [{ message: { content: 'ok' } }], usage: { cost: null } });
  const answer = await llm.completeText({ user, model: 'vendor/text', prompt: 'test' });
  assert.equal(answer.bookedUsd, FLAT_USD.llm());
  assert.equal(journal.at(-1).billing, FLAT_BILLING);
  assert.equal(journal.length, 6);
  console.log('test-costs-provider.js: ok');
}

main().catch((err) => { console.error(err); process.exitCode = 1; });
