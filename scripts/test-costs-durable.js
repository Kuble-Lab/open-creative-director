'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const costs = require('../lib/costs');

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'costs-durable-'));
  const file = path.join(root, 'journal');
  const pendingFile = path.join(root, 'pending');
  const opts = { file, pendingFile };
  const entry = { ts: new Date().toISOString(), type: 'brain', sessionId: 's', model: 'model', user: 'local', cost: 0.1 };
  const record = costs.recordCost;
  try {
    const first = await costs.recordCostDurable(entry, opts);
    assert.match(first.bookingId, /^cost:/);
    assert.equal(fs.existsSync(pendingFile), false);
    const attempts = [];
    costs.recordCost = async (row) => {
      attempts.push(row.bookingId);
      throw new Error('journal offline');
    };
    const queued = await costs.withVia({ keyId: 'k1234567890123456', keyName: 'test' }, () => costs.recordCostDurable(entry, opts));
    assert.deepEqual(attempts, Array(3).fill(queued.bookingId));
    assert.equal(JSON.parse(fs.readFileSync(pendingFile)).keyName, 'test');
    await assert.rejects(costs.recordCostDurable(entry, { file, pendingFile: root }), /EISDIR/);
    fs.appendFileSync(pendingFile, JSON.stringify(first) + '\n');
    costs.recordCost = async (row, target) => {
      if (row.bookingId === queued.bookingId) throw new Error('still offline');
      fs.appendFileSync(pendingFile, JSON.stringify({ ...entry, bookingId: 'during-replay' }) + '\n');
      return record(row, target);
    };
    await costs.flushPendingCosts(opts);
    assert.deepEqual(fs.readFileSync(pendingFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line).bookingId),
      [queued.bookingId, 'during-replay']);
    costs.recordCost = record;
    await Promise.all([costs.flushPendingCosts(opts), costs.flushPendingCosts(opts)]);
    assert.equal(fs.readFileSync(pendingFile, 'utf8'), '');
    assert.deepEqual((await costs.readCosts(file)).map((row) => row.bookingId), [first.bookingId, queued.bookingId, 'during-replay']);
  } finally {
    costs.recordCost = record;
    fs.rmSync(root, { recursive: true, force: true });
  }
  console.log('test-costs-durable.js: ok');
}

main().catch((err) => { console.error(err); process.exitCode = 1; });
