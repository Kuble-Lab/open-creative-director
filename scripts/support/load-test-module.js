'use strict';

const fs = require('node:fs');
const Module = require('node:module');

// Expose private helpers in an isolated CommonJS instance, without editing production
// exports or replacing the instance in require.cache. Overrides are local to this load.
module.exports = function loadTestModule(filename, helpers = [], overrides = {}) {
  const instance = new Module(filename, module);
  instance.filename = filename;
  instance.paths = Module._nodeModulePaths(require('node:path').dirname(filename));
  const originalRequire = instance.require.bind(instance);
  instance.require = (id) => Object.hasOwn(overrides, id) ? overrides[id] : originalRequire(id);
  const extra = helpers.length ? `\nmodule.exports.__test = { ${helpers.join(', ')} };\n` : '';
  instance._compile(fs.readFileSync(filename, 'utf8') + extra, filename);
  return instance.exports;
};
