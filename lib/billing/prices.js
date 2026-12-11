'use strict';

// Prices without gaps (WP39): every paid action of a person with a budget (participant, guest) has a price. Where the provider
// reports one (usage.cost) or the app has a list price, that is booked, as before. Where neither exists, the call used to be booked
// as nothing; for a person with a budget a cautious flat amount is booked instead (billing: "Schaetzung (Pauschale)"). Admins and
// internal people are not touched: for them an unknown price stays unbooked.
//
// The full list of paid places and where each price comes from: docs/billing/GUTHABEN.md ("Preise ohne Luecken").

const access = require('../access');

const FLAT_BILLING = 'Schaetzung (Pauschale)';

function envNumber(name, fallback) {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

// The flat amounts in USD. Each can be replaced by an environment variable. They are kept low on purpose (decision 2026-10-05:
// the people with a budget are students); a flat amount only applies where neither the provider nor a list gives a price.
//   chat   one turn of the Director when OpenRouter reported no cost         BILLING_FLAT_CHAT_USD   (a turn with a long history costs 3 to 8 cents)
//   llm    one call of an LLM node or of the assistant without a reported cost   BILLING_FLAT_LLM_USD
//   image  one image from OpenRouter without a reported cost                  BILLING_FLAT_IMAGE_USD  (Nano Banana Pro 0.134, GPT Image 2.5 up to about 0.2)
//   job    an asynchronous provider job (video, fal) that ended without a price and without an estimate (the free fal node):
//          BILLING_FLAT_JOB_USD, or less when the job reserved less; the hold of lib/budget.js (BUDGET_ASYNC_HOLD_USD) stays a
//          reservation only, see unknownJobCost
const FLAT_USD = Object.freeze({
  chat: () => envNumber('BILLING_FLAT_CHAT_USD', 0.02),
  llm: () => envNumber('BILLING_FLAT_LLM_USD', 0.02),
  image: () => envNumber('BILLING_FLAT_IMAGE_USD', 0.1),
  job: () => envNumber('BILLING_FLAT_JOB_USD', 0.5)
});

// Does this address have a budget? (participants and guests, the same rule as the budget checks)
function hasBudget(user) {
  const email = access.normalizeEmail(String(user || ''));
  if (!email) return false;
  return access.isRestricted(access.viewerOf({ kubleUser: email }));
}

// The flat amount of one kind for a person, or null where nothing is to be charged (no budget, unknown kind).
function flatFor(kind, user) {
  const amount = FLAT_USD[kind] ? FLAT_USD[kind]() : null;
  return amount && hasBudget(user) ? amount : null;
}

// The price of an asynchronous provider job that finished without one. Only for a person with a budget: the estimate the job was
// started with (job.estimateUsd of a video, job.costEstimateUsd of a fal job), else the flat job amount, capped by what the
// budget held for the job (job.reservedUsd; without an estimate that is mostly the flat hold, which is a reservation, not a
// price). Returns { usd, billing } or null.
function unknownJobCost(job) {
  if (!job || !hasBudget(job.user)) return null;
  const estimate = [job.estimateUsd, job.costEstimateUsd].map(Number).find((value) => Number.isFinite(value) && value > 0);
  if (estimate) return { usd: estimate, billing: FLAT_BILLING };
  const reserved = Number(job.reservedUsd);
  const flat = FLAT_USD.job();
  return { usd: Number.isFinite(reserved) && reserved > 0 ? Math.min(reserved, flat) : flat, billing: FLAT_BILLING };
}

module.exports = { FLAT_BILLING, FLAT_USD, hasBudget, flatFor, unknownJobCost };
