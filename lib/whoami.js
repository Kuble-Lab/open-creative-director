'use strict';

const crypto = require('crypto');

// A clear answer (200 with or without a login, 401, 403) is remembered for 10 s. A technical failure (timeout, network
// error, HTTP 5xx or any other unexpected answer) only for 2 s, so a short outage does not keep people anonymous.
const CACHE_TTL_MS = 10000;
const FAILURE_CACHE_TTL_MS = 2000;
const REQUEST_TIMEOUT_MS = 3000;

function cookieHash(cookie) {
  return crypto.createHash('sha256').update(String(cookie || '')).digest('hex');
}

function createWhoamiMiddleware({
  getUrl = () => process.env.AUTH_WHOAMI_URL,
  fetchImpl = fetch,
  now = Date.now,
  maxEntries = 5000,
  maxLookupsPerSec = Number(process.env.AUTH_WHOAMI_MAX_LOOKUPS_PER_SEC || 200)
} = {}) {
  const cache = new Map();
  const inFlight = new Map();
  const starts = [];
  const limit = Number.isSafeInteger(maxLookupsPerSec) && maxLookupsPerSec >= 0 ? maxLookupsPerSec : 200;
  const capacity = Number.isSafeInteger(maxEntries) && maxEntries >= 0 ? maxEntries : 5000;

  async function lookup(url, cookie, key, currentTime) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    timer.unref?.();
    let user = 'lokal';
    let ttl = FAILURE_CACHE_TTL_MS;
    try {
      const response = await fetchImpl(url, {
        method: 'GET',
        headers: cookie ? { Cookie: cookie } : {},
        signal: controller.signal
      });
      if (response.ok) {
        const body = await response.json();
        if (body?.logged_in && typeof body.email === 'string' && body.email.trim()) {
          // Lower case, so the address matches owners, admins and cost rows regardless of how the login spells it.
          user = body.email.trim().toLowerCase();
        }
        ttl = CACHE_TTL_MS;
      } else if (response.status === 401 || response.status === 403) {
        ttl = CACHE_TTL_MS; // a clear "not logged in"
      }
    } catch (_) {
      user = 'lokal';
      ttl = FAILURE_CACHE_TTL_MS;
    } finally {
      clearTimeout(timer);
    }

    // LRU order differs from expiry order. Reclaim expired entries before evicting a live one.
    const finished = now();
    for (const [hash, entry] of cache) {
      if (entry.expires <= finished) cache.delete(hash);
    }
    const expires = currentTime + ttl;
    if (expires > finished && capacity > 0) {
      if (cache.size >= capacity) cache.delete(cache.keys().next().value);
      cache.set(key, { user, expires });
    }
    return user;
  }

  return async function kubleUser(req, _res, next) {
    req.kubleUser = 'lokal';
    const url = String(getUrl() || '').trim();
    if (!url) return next();

    const cookie = String(req.headers?.cookie || '');
    const key = cookieHash(cookie);
    const cached = cache.get(key);
    const currentTime = now();
    if (cached) {
      cache.delete(key);
      if (cached.expires > currentTime) {
        cache.set(key, cached);
        req.kubleUser = cached.user;
        return next();
      }
    }

    let pending = inFlight.get(key);
    if (!pending) {
      // Only new lookups count against the rolling one-second limit.
      while (starts.length && starts[0] <= currentTime - 1000) starts.shift();
      if (starts.length >= limit) return next();
      starts.push(currentTime);
      pending = lookup(url, cookie, key, currentTime).finally(() => inFlight.delete(key));
      inFlight.set(key, pending);
    }
    req.kubleUser = await pending;
    return next();
  };
}

module.exports = { createWhoamiMiddleware, cookieHash, CACHE_TTL_MS, FAILURE_CACHE_TTL_MS, REQUEST_TIMEOUT_MS };
