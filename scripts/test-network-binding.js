'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const { isOpenNetwork } = require('../lib/access');

assert.match(fs.readFileSync(require.resolve('../.env.example'), 'utf8'), /^HOST=127\.0\.0\.1$/m);
for (const host of ['127.0.0.1', '::1', 'localhost', 'LOCALHOST']) {
  assert.equal(isOpenNetwork(host, {}), false, host);
}
for (const host of ['0.0.0.0', '::', '192.168.1.10', 'server.local']) {
  assert.equal(isOpenNetwork(host, {}), true, host);
  assert.equal(isOpenNetwork(host, { AUTH_WHOAMI_URL: '  ' }), true, host);
  assert.equal(isOpenNetwork(host, { AUTH_WHOAMI_URL: 'https://example.org/whoami' }), false, host);
}
console.log('test-network-binding.js: ok');
