'use strict';

const assert = require('node:assert/strict');
const { createBudget } = require('../lib/budget');

async function main() {
  process.env.BUDGET_ASYNC_HOLD_USD = '2';
  const viewer = { active: true, kind: 'participant', email: 'p@example.test' };
  const budget = createBudget({
    index: { async refresh() {}, spent: () => 0 },
    teams: () => ({ membershipsOf: () => [{ budgetUsd: 5 }] })
  });
  const run = await budget.beginRun(viewer, { runId: 'planned', estimateUsd: 4 });
  const job = { runKey: run.key, asyncJob: true, reserveUnknownRun: true };
  const grant = await budget.begin(viewer, job);
  assert.equal(grant.reservedUsd, 1);
  assert.equal(budget.reservedFor(viewer.email), 5);
  await assert.rejects(budget.begin(viewer, job), { code: 'BUDGET_EXHAUSTED', remainingUsd: 0 });
  assert.equal((await budget.begin(viewer, { ...job, estimateUsd: 4 })).reservedUsd, 4);
  grant.release();
  assert.equal(budget.reservedFor(viewer.email), 4);

  // A node that learns its price late needs the entire extension before it starts.
  assert.throws(() => budget.extendRun(viewer, run.key, 2), { code: 'BUDGET_INSUFFICIENT', remainingUsd: 1 });
  assert.equal(budget.reservedFor(viewer.email), 4);
  assert.equal(budget.extendRun(viewer, run.key, 1), true);
  assert.throws(() => budget.extendRun(viewer, run.key, 1), { code: 'BUDGET_EXHAUSTED' });
  assert.equal(budget.reservedFor(viewer.email), 5);
}

main().then(() => console.log('test-budget-extend-run.js: ok')).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
