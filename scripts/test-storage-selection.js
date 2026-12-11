'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { FakeNode, makeDocument } = require('./support/fake-dom');

async function main() {
  const { document } = makeDocument();
  const elements = {};
  for (const [, id] of fs.readFileSync(require.resolve('../public/storage.html'), 'utf8').matchAll(/ id="([^"]+)"/g)) {
    const element = elements[id] = new FakeNode('div');
    element.value = '';
    element.replaceChildren = (...children) => {
      element.textContent = '';
      element.append(...children);
    };
  }
  document.getElementById = (id) => elements[id];
  Object.defineProperty(elements.owner, 'options', { get: () => elements.owner.children });
  const dialog = elements.confirm;
  dialog.showModal = () => { dialog.open = true; };
  function close(value) {
    assert.equal(dialog.open, true);
    dialog.open = false;
    if (value !== undefined) dialog.returnValue = value;
    dialog.fire('close');
  }

  const empty = { bytes: 0, files: 0 };
  const sessions = [{ id: 'a', owner: 'Alice' }, { id: 'b', owner: 'Bob' }];
  const report = {
    scope: 'all', accounts: true, sessions, owners: sessions,
    archive: { available: true, connected: true, canUse: true },
    totals: { byType: { video: empty, image: empty, audio: empty, document: empty, other: empty } },
    files: [
      { sessionId: 'a', name: 'sun', file: 'sun.jpg', type: 'image', size: 5, archived: true },
      { sessionId: 'b', name: 'moon', file: 'moon.mp4', type: 'video', size: 9, assetId: 'm', url: '/moon.mp4' }
    ]
  };
  const requests = [];
  async function fetch(url, options) {
    if (url === 'api/storage/delete') {
      const { files } = JSON.parse(options.body);
      requests.push(files);
      return { ok: true, json: async () => ({ deleted: files, failed: [], freedBytes: 5 }) };
    }
    return { ok: true, json: async () => report };
  }
  vm.runInNewContext(fs.readFileSync(require.resolve('../public/storage.js'), 'utf8'), {
    document, window: { t: (key) => key, getLang: () => 'en' },
    Option: class extends FakeNode {
      constructor(label, value) { super('option'); this.textContent = label; this.value = value; }
    },
    fetch, AbortController, clearTimeout
  });
  await new Promise(setImmediate);
  assert.equal(elements.status.textContent, '');
  const checks = () => elements.files.querySelectorAll('input');
  function selectBoth() {
    assert.equal(checks().length, 2);
    for (const check of checks()) {
      check.checked = true;
      check.fire('change');
    }
    assert.equal(elements.archiveSelected.disabled, false);
  }
  for (const [id, value] of [['type', 'image'], ['owner', 'Alice'], ['place', 'archive'], ['search', 'sun']]) {
    selectBoth();
    const field = elements[id];
    const before = field.value;
    const event = id === 'search' ? 'input' : 'change';
    field.value = value;
    field.fire(event);
    assert.deepEqual(checks().map((check) => check.checked), [true], id);
    assert.equal(elements.archiveSelected.disabled, true, id);
    elements.deleteSelected.fire('click');
    assert.equal(elements.confirmList.children.length, 1, id);
    close('cancel');
    field.value = before;
    field.fire(event);
    assert.deepEqual(checks().map((check) => check.checked), [false, true], id);
  }
  elements.deleteSelected.fire('click');
  close('ok');
  await new Promise(setImmediate);
  assert.deepEqual(requests, [[{ sessionId: 'a', file: 'sun.jpg' }]]);
  selectBoth();
  elements.deleteSelected.fire('click');
  close(); // Escape does not supply a new return value.
  assert.equal(requests.length, 1);
  elements.search.value = 'no match';
  elements.search.fire('input');
  assert.equal(elements.deleteSelected.disabled, true);
  assert.equal(elements.selection.textContent, '');
  console.log('test-storage-selection.js: ok');
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
