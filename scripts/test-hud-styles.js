'use strict';
const assert = require('assert/strict');
const fs = require('fs/promises');
const path = require('path');
const styles = require('../lib/hud-styles');
const brandings = require('../lib/brandings');
const custom = require('../lib/music-video-hud/custom-styles');
const user = (email, kind = 'internal', admin = false) => ({ active: true, email, kind, admin });
const owner = user('hud-owner@example.com'), other = user('hud-other@example.com'), admin = user('hud-admin@example.com', 'admin', true), participant = user('hud-participant@example.com', 'participant');
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jGf8AAAAASUVORK5CYII=', 'base64');
const seed = (changes = {}) => ({ label: 'My HUD', base: 'news', ...changes });
const rejects = (fn, code) => assert.rejects(fn, (err) => err.code === code);
async function main() {
  const ids = [], brandingIds = [];
  const make = async (value = seed(), viewer = owner) => { const s = await styles.createStyle(value, { viewer }); ids.push(s.id); return s; };
  try {
    assert.equal(styles.ownerOf({ owner: ' ADA@EXAMPLE.COM ' }), 'ada@example.com');
    assert.equal(styles.ownerForNew(admin), null);
    assert.equal(styles.ownerForNew(null), null);
    const own = await make();
    assert.match(own.id, /^u-my-hud-[a-f0-9]{4}$/);
    assert.equal(own.owner, owner.email);
    assert.equal((await styles.readStyle(own.id, { viewer: owner })).id, own.id);
    await rejects(() => styles.readStyle(own.id, { viewer: other }), 'HUD_STYLE_NOT_FOUND');
    await rejects(() => styles.updateStyle(own.id, {}, { viewer: other }), 'HUD_STYLE_NOT_FOUND');
    await rejects(() => styles.deleteStyle(own.id, { viewer: other }), 'HUD_STYLE_NOT_FOUND');
    assert.equal((await styles.listStyles({ viewer: other })).some((s) => s.id === own.id), false);
    assert.equal((await styles.listStyles({ viewer: owner })).find((s) => s.id === own.id).editable, true);
    const shared = await make(seed(), admin);
    assert.equal((await styles.readStyle(shared.id, { viewer: other })).owner, null);
    await rejects(() => styles.readStyle(shared.id, { viewer: participant }), 'HUD_STYLE_NOT_FOUND');
    await rejects(() => styles.updateStyle(shared.id, seed(), { viewer: other }), 'HUD_STYLE_FORBIDDEN');
    const personal = await make(seed(), participant);
    assert.equal(personal.owner, participant.email);
    const updated = await styles.updateStyle(own.id, { label: 'Changed', owner: other.email, accent: '#123456' }, { viewer: admin });
    assert.equal(updated.owner, owner.email);
    assert.equal(updated.createdAt, own.createdAt);
    assert.equal(updated.accent, '#123456');
    await rejects(() => styles.createStyle(seed({ extraCss: '@import "https://bad.invalid";' }), { viewer: owner }), 'HUD_STYLE_INVALID');
    await rejects(() => styles.saveAsset(own.id, { kind: 'logo', filename: '../bad.png', buffer: PNG }, { viewer: owner }), 'HUD_STYLE_INVALID');
    await rejects(() => styles.saveAsset(own.id, { kind: 'logo', filename: 'bad.png', buffer: Buffer.from('bad') }, { viewer: owner }), 'HUD_STYLE_INVALID');
    await rejects(() => styles.saveAsset(own.id, { kind: 'logo', filename: 'bad.png', buffer: Buffer.alloc(custom.LIMITS.logo + 1) }, { viewer: owner }), 'HUD_STYLE_INVALID');
    await rejects(() => styles.saveAsset(own.id, { kind: 'font', filename: 'bad.ttf', buffer: Buffer.from([0,1,0,0]) }, { viewer: owner }), 'HUD_STYLE_INVALID');
    const font = await fs.readFile(path.join(__dirname, '../lib/fonts/anton/Anton-Regular.ttf'));
    const logoRef = await styles.saveAsset(own.id, { kind: 'logo', filename: 'logo.png', buffer: PNG }, { viewer: owner });
    const fontRef = await styles.saveAsset(own.id, { kind: 'font', filename: 'display.ttf', buffer: font }, { viewer: owner });
    await rejects(() => styles.readAsset(own.id, logoRef.file, { viewer: other }), 'HUD_STYLE_NOT_FOUND');
    await styles.updateStyle(own.id, { logo: { file: logoRef.file, position: 'tr' }, fonts: { display: { file: fontRef.file } } }, { viewer: owner });
    const resolved = await styles.resolveStyle(own.id, { viewer: owner });
    assert.match(resolved.logo.data, /^data:image\/png;base64,/);
    assert.match(resolved.fonts.display.data, /^data:font\/ttf;base64,/);
    assert.equal('owner' in resolved, false);
    assert.ok(Object.isFrozen(resolved));
    await rejects(() => styles.deleteAsset(own.id, logoRef.file, { viewer: owner }), 'HUD_STYLE_INVALID');
    const copy = await styles.duplicateStyle(own.id, { viewer: owner }); ids.push(copy.id);
    assert.notEqual(copy.id, own.id);
    assert.deepEqual((await styles.resolveStyle(copy.id, { viewer: owner })).logo, resolved.logo);
    const b = await brandings.createBranding({ name: 'HUD Test Brand', owner: owner.email }); brandingIds.push(b.id);
    const bLogo = await brandings.saveBrandingAsset(b.id, { buffer: PNG, filename: 'brand.png' });
    const bFont = await brandings.saveBrandingAsset(b.id, { buffer: font, filename: 'brand.ttf' });
    await brandings.saveBrandingAsset(b.id, { buffer: Buffer.from('<svg></svg>'), filename: 'vector.svg' });
    await brandings.saveBrandingAsset(b.id, { buffer: Buffer.from('wOF2'), filename: 'browser.woff2' });
    await brandings.updateBranding(b.id, { colors: [{ role: 'primary', hex: '#112233' }, { role: 'background', hex: '#223344' }, { role: 'text', hex: '#eeeeee' }], typography: [{ file: bFont.file }, { file: 'assets/browser.woff2' }], logos: [{ file: 'assets/vector.svg' }, { file: bLogo.file }] });
    const draft = await styles.styleFromBranding(b.id, { viewer: owner });
    assert.equal(draft.label, 'HUD Test Brand HUD');
    assert.equal(draft.base, 'news');
    assert.equal(draft.accent, '#112233');
    assert.equal(draft.vars['bg-page'], '#223344');
    assert.equal(draft.vars['ink-white'], '#EEEEEE');
    assert.equal(draft.fonts.display.branding, b.id);
    assert.equal(draft.warnings.length, 2);
    await rejects(() => styles.readStyle(draft.id), 'HUD_STYLE_NOT_FOUND');
    // German roles as a real branding writes them; variants (hover, hell, Light-Mode, erhoeht, Semantik) never stand for a role.
    // Two fonts that are each allowed but together exceed the limit: the second drops out with a warning.
    const big = Buffer.alloc(Math.floor(custom.LIMITS.fonts * 0.6)); font.copy(big);
    const g = await brandings.createBranding({ name: 'Marke DE', owner: owner.email }); brandingIds.push(g.id);
    const gA = await brandings.saveBrandingAsset(g.id, { buffer: big, filename: 'a.ttf' });
    const gB = await brandings.saveBrandingAsset(g.id, { buffer: big, filename: 'b.ttf' });
    await brandings.updateBranding(g.id, { colors: [
      { role: 'Seiten-Hintergrund', hex: '#05070C' }, { role: 'Karte erhoeht', hex: '#161B28' }, { role: 'Text gedaempft', hex: '#8892A6' },
      { role: 'Text', hex: '#F2F4F8' }, { role: 'Primaer Hover', hex: '#4E7BFF' }, { role: 'Primaer', name: 'Kuble Blue', hex: '#2E5CFF' },
      { role: 'Akzent hell', hex: '#F8C465' }, { role: 'Akzent', hex: '#EDAA3C' }, { role: 'Semantik', name: 'Fehler', hex: '#F2545B' }],
      typography: [{ file: gA.file }, { file: gB.file }] });
    const de = await styles.styleFromBranding(g.id, { viewer: owner });
    assert.equal(de.accent, '#EDAA3C');
    assert.equal(de.vars['bg-page'], '#05070C');
    assert.equal(de.vars['ink-white'], '#F2F4F8');
    assert.ok(de.fonts.display);
    assert.equal(de.fonts.text, undefined);
    assert.ok(de.warnings.some((w) => /b\.ttf/.test(w)), de.warnings.join(' | '));
    const deKuble = await styles.styleFromBranding(g.id, { viewer: owner, base: 'kuble' });
    assert.equal(deKuble.base, 'kuble');
    assert.equal(deKuble.accent, '#2E5CFF');
    const fromBrand = await make(draft);
    assert.match((await styles.resolveStyle(fromBrand.id, { viewer: owner })).fonts.display.data, /^data:font\/ttf/);
    await rejects(() => styles.styleFromBranding(b.id, { viewer: other }), 'BRANDING_NOT_FOUND');
    // Visibility of linked brand assets is checked every time, even when the style itself is visible.
    await brandings.deleteBranding(b.id);
    await rejects(() => styles.resolveStyle(fromBrand.id, { viewer: owner }), 'BRANDING_NOT_FOUND');
    const quotaUser = user('hud-quota@example.com');
    const creations = await Promise.allSettled(Array.from({ length: 11 }, () => make(seed(), quotaUser)));
    assert.equal(creations.filter((r) => r.status === 'fulfilled').length, 10);
    assert.equal(creations.find((r) => r.status === 'rejected').reason.code, 'HUD_STYLE_LIMIT');
    await styles.updateStyle(own.id, { logo: null, fonts: {} }, { viewer: owner });
    await styles.deleteAsset(own.id, logoRef.file, { viewer: owner });
    await rejects(() => styles.readAsset(own.id, logoRef.file, { viewer: owner }), 'HUD_STYLE_NOT_FOUND');
    assert.ok(styles.builtins().every((s) => Array.isArray(s.vars) && s.slots && s.post && s.colors));
  } finally {
    for (const id of ids) await styles.deleteStyle(id).catch(() => {});
    for (const id of brandingIds) await brandings.deleteBranding(id).catch(() => {});
  }
  console.log('test-hud-styles.js: ok');
}
main().catch((err) => { console.error(err); process.exitCode = 1; });
