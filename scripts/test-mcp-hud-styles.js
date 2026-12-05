'use strict';
const assert = require('assert/strict');
const styles = require('../lib/hud-styles');
const { createHudStyleTools } = require('../lib/mcp/hud-style-tools');
const { buildTools } = require('../lib/mcp');
const { validateArguments, rightAllows } = require('../lib/mcp/tools');
async function main() {
  const viewer = { active: true, email: 'mcp-hud@example.com', kind: 'internal' }, other = { ...viewer, email: 'mcp-hud-other@example.com' };
  const tools = createHudStyleTools(), list = tools.find((t) => t.name === 'list_hud_styles'), get = tools.find((t) => t.name === 'get_hud_style');
  assert.ok(tools.every((t) => t.right === 'read' && rightAllows('read', t.right) && t.annotations.readOnlyHint));
  assert.ok(buildTools().some((t) => t.name === 'get_hud_style'));
  assert.deepEqual(validateArguments(get.inputSchema, { style_id: 'news' }), []);
  assert.ok(validateArguments(get.inputSchema, { style_id: 'news', viewer: 'somebody' }).length);
  const s = await styles.createStyle({ label: 'MCP HUD', base: 'news', logo: { position: 'tr', data: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jGf8AAAAASUVORK5CYII=' } }, { viewer });
  try {
    const all = await list.handler({}, { viewer });
    assert.ok(all.builtins.some((s) => s.id === 'news' && s.slots)); assert.ok(all.styles.some((style) => style.id === s.id && style.slots));
    const read = await get.handler({ style_id: s.id }, { viewer }); assert.equal(read.editable, true); assert.ok(read.logo.file); assert.ok(!JSON.stringify(read).includes('data:image/'));
    assert.equal((await get.handler({ style_id: 'news' }, { viewer })).base, 'news');
    assert.ok(!(await list.handler({}, { viewer: other })).styles.some((style) => style.id === s.id));
    await assert.rejects(() => get.handler({ style_id: s.id }, { viewer: other }), /HUD_STYLE_NOT_FOUND/);
  } finally { await styles.deleteStyle(s.id); }
  console.log('test-mcp-hud-styles.js: ok');
}
main().catch((err) => { console.error(err); process.exitCode = 1; });
