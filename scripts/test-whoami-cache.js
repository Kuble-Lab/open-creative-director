'use strict';

const assert = require('assert/strict');
const { createWhoamiMiddleware, CACHE_TTL_MS, FAILURE_CACHE_TTL_MS } = require('../lib/whoami');

function fixture(options = {}) {
  let time = 0;
  const calls = [];
  const middleware = createWhoamiMiddleware({
    getUrl: () => 'https://example.com/whoami',
    now: () => time,
    fetchImpl: async (_url, { headers }) => {
      const cookie = headers.Cookie;
      calls.push(cookie);
      if (cookie === 'failure') throw new Error('Stub-Ausfall');
      return Response.json({ logged_in: true, email: cookie + '@example.com' });
    },
    ...options
  });
  return {
    calls,
    advance(ms) { time += ms; },
    run(cookie) {
      const req = { headers: { cookie } };
      return middleware(req, {}, () => req.kubleUser);
    }
  };
}

async function main() {
  const lru = fixture({ maxEntries: 2, maxLookupsPerSec: 10 });
  for (const key of ['a', 'b', 'a', 'c', 'a', 'b']) await lru.run(key);
  assert.deepEqual(lru.calls, ['a', 'b', 'c', 'b']);

  const ttl = fixture({ maxEntries: 2, maxLookupsPerSec: 10 });
  await ttl.run('a');
  await ttl.run('failure');
  ttl.advance(FAILURE_CACHE_TTL_MS);
  await ttl.run('b');
  await ttl.run('a');
  assert.deepEqual(ttl.calls, ['a', 'failure', 'b'], 'Abgelaufene Fehler zuerst entfernen');
  ttl.advance(CACHE_TTL_MS - FAILURE_CACHE_TTL_MS);
  await ttl.run('a');
  assert.deepEqual(ttl.calls, ['a', 'failure', 'b', 'a'], 'Treffer verlängern die TTL nicht');

  const burst = fixture({ maxLookupsPerSec: 1 });
  assert.deepEqual(await Promise.all([burst.run('a'), burst.run('a')]), ['a@example.com', 'a@example.com']);
  assert.deepEqual(burst.calls, ['a']);

  process.env.AUTH_WHOAMI_MAX_LOOKUPS_PER_SEC = '2';
  const rate = fixture();
  await rate.run('a');
  rate.advance(900);
  await rate.run('b');
  assert.equal(await rate.run('c'), 'lokal');
  assert.equal(await rate.run('a'), 'a@example.com');
  assert.deepEqual(rate.calls, ['a', 'b']);
  rate.advance(100);
  assert.equal(await rate.run('c'), 'c@example.com');
  assert.equal(await rate.run('d'), 'lokal');
  assert.deepEqual(rate.calls, ['a', 'b', 'c']);
  console.log('test-whoami-cache.js: ok');
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
