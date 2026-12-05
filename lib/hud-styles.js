'use strict';

const fs = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
const { PATHS } = require('./config');
const store = require('./store');
const brandings = require('./brandings');
const custom = require('./music-video-hud/custom-styles');
const themes = require('./music-video-hud/themes');
const DIR = path.join(PATHS.root, 'data', 'hud-styles');
const MAX_OWNED_STYLES = 10;
const MIME = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.ttf': 'font/ttf', '.otf': 'font/otf' };
const { ownerOf, visibleTo, editableBy } = brandings;
function error(code, message, errors) {
  return Object.assign(new Error(message), { code, ...(errors ? { data: { errors } } : {}) });
}
const invalid = (message) => error('HUD_STYLE_INVALID', message, [message]);
const missing = (id) => error('HUD_STYLE_NOT_FOUND', `Der HUD-Stil "${id}" existiert für dein Konto nicht (gelöscht oder gehört jemand anderem). Wähle einen eigenen oder einen eingebauten Stil.`);
function ownerForNew(viewer) {
  try { return brandings.ownerForNew(viewer); } catch (_) { throw error('HUD_STYLE_FORBIDDEN', 'Zum Anlegen eines HUD-Stils anmelden.'); }
}
function dir(id) { if (!custom.ID_PATTERN.test(String(id))) throw missing(id); return path.join(DIR, id); }
function filename(file) {
  if (typeof file !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,179}$/.test(file) || !MIME[path.extname(file).toLowerCase()]) throw invalid('Ungültiger Asset-Dateiname.');
  return file;
}
async function atomic(file, value) {
  const tmp = `${file}.${crypto.randomBytes(8).toString('hex')}.tmp`;
  try { await fs.writeFile(tmp, value); await fs.rename(tmp, file); } finally { await fs.rm(tmp, { force: true }); }
}
async function readStyle(id, { viewer } = {}) {
  let value;
  try { value = JSON.parse(await fs.readFile(path.join(dir(id), 'style.json'), 'utf8')); }
  catch (err) { if (err.code === 'ENOENT') throw missing(id); throw err; }
  if (!visibleTo(value, viewer)) throw missing(id);
  return value;
}
async function editable(id, viewer) {
  const value = await readStyle(id, { viewer });
  if (!editableBy(value, viewer)) throw error('HUD_STYLE_FORBIDDEN', 'Gemeinsame HUD-Stile können nur Admins ändern.');
  return value;
}
async function listStyles({ viewer } = {}) {
  let entries;
  try { entries = await fs.readdir(DIR); } catch (err) { if (err.code === 'ENOENT') return []; throw err; }
  const found = [];
  for (const id of entries) {
    if (!custom.ID_PATTERN.test(id)) continue;
    try {
      const s = await readStyle(id, { viewer });
      found.push({ ...Object.fromEntries(['id', 'label', 'base', 'accent', 'updatedAt', 'source'].map((key) => [key, s[key]])), owner: ownerOf(s), editable: editableBy(s, viewer) });
    } catch (err) { if (err.code !== 'HUD_STYLE_NOT_FOUND' && err.code !== 'ENOENT' && !(err instanceof SyntaxError)) throw err; }
  }
  return found.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}
function inspectAsset(buffer, file, kind) {
  filename(file);
  const mime = MIME[path.extname(file).toLowerCase()];
  if (!Buffer.isBuffer(buffer) || !buffer.length || !['font', 'logo'].includes(kind) || !mime.startsWith(kind === 'font' ? 'font/' : 'image/')) throw invalid('Asset-Typ passt nicht zu kind.');
  if (buffer.length > custom.LIMITS[kind]) throw invalid('Asset überschreitet die Grössenbegrenzung.');
  const magic = buffer.subarray(0, 4).toString('latin1');
  const ok = mime === 'font/ttf' ? ['\x00\x01\x00\x00', 'true'].includes(magic) : mime === 'font/otf' ? magic === 'OTTO' : mime === 'image/png' ? buffer.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10])) : mime === 'image/jpeg' ? buffer[0] === 255 && buffer[1] === 216 && buffer[2] === 255 : buffer.length >= 12 && magic === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP';
  if (!ok) throw invalid('Magic Bytes passen nicht zum Asset-Typ.');
  if (kind === 'font') {
    try { const m = require('./music-video-hud/ttf').readMetrics(buffer); if (![...m.advances].some(([c, w]) => c >= 33 && c <= 126 && w > 0)) throw new Error(); }
    catch (_) { throw invalid('Schriftmetriken können nicht gelesen werden.'); }
  }
  return mime;
}
async function assetData(id, ref, kind, viewer) {
  if (!ref || typeof ref !== 'object' || Array.isArray(ref)) throw invalid('Asset-Verweis fehlt.');
  if (ref.data !== undefined) return ref;
  const file = filename(ref.file);
  let buffer;
  if (ref.branding) {
    if (typeof ref.branding !== 'string' || !store.isValidId(ref.branding)) throw invalid('Ungültige Branding-Referenz.');
    await brandings.readVisibleBranding(ref.branding, viewer);
    buffer = await brandings.readBrandingAsset(ref.branding, file);
  } else buffer = await readAsset(id, file, { viewer });
  const mime = inspectAsset(buffer, file, kind);
  return kind === 'logo' ? { data: `data:${mime};base64,${buffer.toString('base64')}`, position: ref.position } : { family: 'HUD ' + path.basename(file, path.extname(file)).replace(/[^a-zA-Z0-9 _-]/g, ' '), mime, data: `data:${mime};base64,${buffer.toString('base64')}` };
}
async function hydrate(input, { viewer } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid('Stil muss ein Objekt sein.');
  let size;
  try { size = Buffer.byteLength(JSON.stringify(input)); } catch (_) { throw invalid('Stil muss JSON-kompatibel sein.'); }
  if (size > custom.LIMITS.snapshot) throw invalid('Stil überschreitet die Grössenbegrenzung.');
  // Validate cheap text/code fields before resolving any files.
  custom.validateStyle({ ...input, fonts: {}, logo: null });
  const value = { ...input, fonts: {} };
  if (input.fonts !== undefined && (!input.fonts || typeof input.fonts !== 'object' || Array.isArray(input.fonts))) throw invalid('fonts muss ein Objekt sein.');
  for (const [role, ref] of Object.entries(input.fonts || {})) {
    if (!['display', 'text'].includes(role)) throw invalid('Unbekannte Schriftrolle.');
    value.fonts[role] = await assetData(input.id, ref, 'font', viewer);
  }
  if (input.logo) value.logo = await assetData(input.id, input.logo, 'logo', viewer);
  return custom.validateStyle(value).style;
}
async function resolveStyle(id, { viewer } = {}) { return custom.snapshot(await hydrate(await readStyle(id, { viewer }), { viewer })); }
function newId(label) {
  const slug = String(label || 'style').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 22) || 'style';
  return `u-${slug}-${crypto.randomBytes(2).toString('hex')}`;
}
async function stored(input, { viewer } = {}) {
  const source = input.source ?? 'manual';
  if (typeof source !== 'string' || !/^(manual|briefing|branding:[a-zA-Z0-9_-]+)$/.test(source)) throw invalid('Ungültige Herkunft.');
  const validated = await hydrate(input, { viewer });
  // Embedded assets are imported; stored packages only contain safe, portable file references.
  for (const [role, font] of Object.entries(validated.fonts)) {
    const original = input.fonts[role];
    if (!original.data) validated.fonts[role] = { ...(original.branding ? { branding: original.branding } : {}), file: filename(original.file) };
    else {
      const file = `${role}-${crypto.randomBytes(4).toString('hex')}.${font.mime === 'font/otf' ? 'otf' : 'ttf'}`;
      await atomic(path.join(dir(input.id), 'assets', file), Buffer.from(font.data.split(',')[1], 'base64'));
      validated.fonts[role] = { file };
    }
  }
  if (validated.logo) {
    const original = input.logo;
    if (!original.data) validated.logo = { ...(original.branding ? { branding: original.branding } : {}), file: filename(original.file), position: original.position };
    else {
      const ext = /data:image\/(png|jpeg|webp);/.exec(original.data)[1];
      const file = `logo-${crypto.randomBytes(4).toString('hex')}.${ext}`;
      await atomic(path.join(dir(input.id), 'assets', file), Buffer.from(original.data.split(',')[1], 'base64'));
      validated.logo = { file, position: original.position };
    }
  }
  return { ...validated, source, createdAt: input.createdAt, updatedAt: new Date().toISOString() };
}
async function createStyle(input, { viewer } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalid('Stil muss ein Objekt sein.');
  return store.withLock('hud-styles-create', async () => {
    const owner = ownerForNew(viewer);
    if (owner && (await listStyles()).filter((s) => s.owner === owner).length >= MAX_OWNED_STYLES) throw error('HUD_STYLE_LIMIT', 'Höchstens 10 eigene HUD-Stile erlaubt.');
    await fs.mkdir(DIR, { recursive: true });
    let id;
    for (;;) { id = newId(input.label); try { await fs.mkdir(dir(id)); break; } catch (err) { if (err.code !== 'EEXIST') throw err; } }
    try {
      await fs.mkdir(path.join(dir(id), 'assets'));
      const result = await stored({ ...input, id, owner, createdAt: new Date().toISOString() }, { viewer });
      await atomic(path.join(dir(id), 'style.json'), JSON.stringify(result, null, 2));
      return result;
    } catch (err) { await fs.rm(dir(id), { recursive: true, force: true }); throw err; }
  });
}
async function updateStyle(id, patch, { viewer } = {}) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw invalid('Patch muss ein Objekt sein.');
  return store.withLock(`hud-style-${id}`, async () => {
    const current = await editable(id, viewer);
    const result = await stored({ ...current, ...patch, id, owner: current.owner, createdAt: current.createdAt }, { viewer });
    await atomic(path.join(dir(id), 'style.json'), JSON.stringify(result, null, 2));
    return result;
  });
}
async function deleteStyle(id, { viewer } = {}) {
  return store.withLock(`hud-style-${id}`, async () => { await editable(id, viewer); await fs.rm(dir(id), { recursive: true, force: true }); });
}
async function duplicateStyle(id, { viewer } = {}) {
  const current = await readStyle(id, { viewer });
  const resolved = await resolveStyle(id, { viewer });
  return createStyle({ ...resolved, label: Array.from(current.label).slice(0, 40).join('') + ' Kopie', source: current.source }, { viewer });
}
async function saveAsset(id, { buffer, filename: name, kind }, { viewer } = {}) {
  return store.withLock(`hud-style-${id}`, async () => {
    await editable(id, viewer);
    const mime = inspectAsset(buffer, name, kind);
    const entries = await fs.readdir(path.join(dir(id), 'assets'));
    if (entries.length >= 20) throw invalid('Höchstens 20 Assets pro Stil.');
    const file = `${kind}-${crypto.randomBytes(6).toString('hex')}${path.extname(name).toLowerCase()}`;
    await atomic(path.join(dir(id), 'assets', file), buffer);
    return { file, mime };
  });
}
async function readAsset(id, file, { viewer } = {}) {
  await readStyle(id, { viewer }); filename(file);
  try { return await fs.readFile(path.join(dir(id), 'assets', file)); } catch (err) { if (err.code === 'ENOENT') throw missing(id); throw err; }
}
async function deleteAsset(id, file, { viewer } = {}) {
  return store.withLock(`hud-style-${id}`, async () => {
    const current = await editable(id, viewer); filename(file);
    if ([...Object.values(current.fonts), current.logo].some((ref) => ref && !ref.branding && ref.file === file)) throw invalid('Das Asset wird noch vom Stil verwendet.');
    try { await fs.unlink(path.join(dir(id), 'assets', file)); } catch (err) { if (err.code === 'ENOENT') throw missing(id); throw err; }
  });
}
function builtins() {
  return themes.NAMES.map((id) => {
    const t = themes.get(id);
    return { id, label: t.label, base: id, accent: t.accent, hasFrame: Boolean(t.frameHtml), vars: custom.allowedVars(id), colors: { 'logo-size': '64px', 'logo-inset': '32px', ...(t.vars || t.colors || {}) }, slots: { ...(t.slots || {}) }, glitches: custom.GLITCHES.slice(), post: { glitch: t.post.glitch, grain: t.post.grain, vignette: Boolean(t.post.vignette), bloom: Boolean(t.post.bloom) } };
  });
}
// The colours of a branding by what they are for, read from role and name in German or English ("Primaer", "Seiten-Hintergrund", "Text gedaempft").
const COLOR_ROLES = [
  ['muted', /ged(?:ae|ä)mpft|muted|secondary|sekund/],
  ['primary', /prim(?:ae|ä)r|primary|brand|marke|haupt|signal/],
  ['accent', /akzent|accent|highlight/],
  ['background', /hintergrund|background|page|seite/],
  ['surface', /fl(?:ae|ä)che|surface|karte|card|panel/],
  ['text', /^text\b|^ink\b|foreground|schrift/]
];
function brandingColors(list) {
  const out = {};
  for (const color of list || []) {
    if (!/^#[0-9a-f]{6}$/i.test(color.hex || '')) continue;
    const words = `${color.role || ''} ${color.name || ''}`.toLowerCase();
    // the first colour of a role wins; variants (hover, hell, light, mode, erhoeht) never stand for a role
    if (/hover|hell|light|mode|erh(?:oe|ö)ht|raised|stark|border|semantik/.test(words)) continue;
    const role = COLOR_ROLES.find(([, pattern]) => pattern.test(words));
    if (role && !out[role[0]]) out[role[0]] = color.hex.toUpperCase();
  }
  return out;
}
const shade = (hex, amount) => {
  const parts = [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16));
  const mixed = parts.map((v) => Math.round(amount >= 0 ? v + (255 - v) * amount : v * (1 + amount)));
  return `#${mixed.map((v) => v.toString(16).padStart(2, '0')).join('')}`;
};
const band = (hex) => `linear-gradient(180deg, ${shade(hex, 0.18)} 0%, ${hex} 50%, ${shade(hex, -0.45)} 100%)`;
// Which tokens of a base the colours of a branding fill.
function brandingVars(base, c) {
  const vars = {};
  const set = (name, value) => { if (value && custom.allowedVars(base).includes(name)) vars[name] = value; };
  if (base === 'news') {
    if (c.primary) for (const name of ['bug-red', 'banner-red', 'live-red', 'ticker-category-red', 'developing-red', 'lower-chapter-red', 'guest-lower-red']) set(name, band(c.primary));
    set('red-main', c.primary);
    set('bg-page', c.background);
    set('ink-white', c.text);
  } else if (base === 'kuble') {
    set('night', c.background); set('night2', c.surface); set('ink', c.text); set('ink3', c.muted); set('blue', c.primary); set('amber', c.accent);
  } else if (base === 'zine') {
    set('blue', c.primary);
  } else if (base === 'camcorder') {
    set('ink', c.text); set('dim', c.muted);
  }
  return vars;
}
async function styleFromBranding(brandingId, { viewer, base = 'news' } = {}) {
  if (!themes.NAMES.includes(base)) throw invalid('Unbekannte Basis.');
  const b = await brandings.readVisibleBranding(brandingId, viewer);
  const warnings = [], theme = themes.get(base);
  const input = { id: newId(b.name), label: Array.from(`${b.name} HUD`).slice(0, 48).join(''), base, source: `branding:${b.id}`, vars: {}, fonts: {} };
  const colors = brandingColors(b.colors);
  // the accent of the page (karaoke, pips, glow): the warm counterpoint where the branding has one, else its main colour
  input.accent = colors.accent || colors.primary || theme.accent;
  if (base === 'kuble' && colors.primary) input.accent = colors.primary;
  input.vars = brandingVars(base, colors);
  if (!Object.keys(colors).length) warnings.push('Keine Farbrollen im Branding erkannt; Farben der Basis bleiben.');
  const typography = b.typography || [];
  const files = [...new Set(typography.filter((f) => f.file && /\.(ttf|otf)$/i.test(f.file)).map((f) => path.basename(f.file)))];
  if (typography.some((f) => /\.(woff2?)$/i.test(f.file || ''))) warnings.push('WOFF/WOFF2 übersprungen; HUD unterstützt TTF/OTF.');
  // a second font only when the branding has a second file (one file is the display face, and the text keeps the base or shares it)
  if (files[0]) input.fonts.display = { branding: b.id, file: files[0] };
  if (files[1]) input.fonts.text = { branding: b.id, file: files[1] };
  const logos = b.logos || [];
  const logo = logos.find((l) => /\.(png|jpe?g|webp)$/i.test(l.file || ''));
  if (logos.some((l) => /\.svg$/i.test(l.file || ''))) warnings.push('SVG übersprungen; HUD unterstützt PNG/JPEG/WebP.');
  // the corner the base leaves free (Kuble has its counter at the top right)
  if (logo) input.logo = { branding: b.id, file: path.basename(logo.file), position: base === 'kuble' ? 'br' : 'tr' };
  // A file that is too large or not readable drops out with a warning; the rest of the branding still makes a style.
  // Checked one after the other with what is already kept, so the second font or the logo drops out when the page budget is used up.
  const kept = {};
  for (const role of Object.keys(input.fonts)) {
    try { await hydrate({ ...input, fonts: { ...kept, [role]: input.fonts[role] }, logo: null }, { viewer }); kept[role] = input.fonts[role]; }
    catch (err) { warnings.push(`Schrift ${input.fonts[role].file} übersprungen: ${(err.data && err.data.errors && err.data.errors[0]) || err.message}`); }
  }
  input.fonts = kept;
  if (input.logo) {
    try { await hydrate({ ...input, logo: input.logo }, { viewer }); }
    catch (err) { warnings.push(`Logo ${input.logo.file} übersprungen: ${(err.data && err.data.errors && err.data.errors[0]) || err.message}`); delete input.logo; }
  }
  const validated = await hydrate(input, { viewer });
  return { ...validated, fonts: input.fonts, logo: input.logo || null, source: input.source, warnings };
}
module.exports = { DIR, MIME, MAX_OWNED_STYLES, ownerOf, visibleTo, editableBy, ownerForNew, readStyle, listStyles, createStyle, updateStyle, deleteStyle, duplicateStyle, resolveStyle, hydrate, saveAsset, readAsset, deleteAsset, builtins, styleFromBranding, invalid };
