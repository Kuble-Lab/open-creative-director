'use strict';

// A portable, validated style package. No files, URLs or executable user code are resolved here.
const themes = require('./themes');
const metrics = require('./metrics');
const ttf = require('./ttf');
const { mergeTheme, rgb, hex } = require('./style-overrides');
const SCHEMA_VERSION = 1;
const ID_PATTERN = /^u-[a-z0-9][a-z0-9-]{1,30}$/;
const BASES = themes.NAMES;
const LIMITS = Object.freeze({ extraCss: 64 * 1024, frameHtml: 64 * 1024, logo: 256 * 1024,
  font: 768 * 1024, fonts: 768 * 1024, label: 48, slotText: 64, vars: 24, headlines: 32,
  // What a style adds to a chunk page (fonts and logo as base64, plus its own CSS and HTML): the built-in pages reach
  // about 700 KB and the render node refuses pages over 1.8 MB.
  page: 1100 * 1024,
  // Binary limits above are decoded bytes; this bounds the complete JSON transport too.
  snapshot: 2 * 1024 * 1024 });
// These are the four post-pass dispatch modes, rather than the individual beat-effect events.
const GLITCHES = Object.freeze([...new Set(BASES.map((base) => themes.get(base).post.glitch))]);
const object = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
function invalid(message) {
  const error = new Error(`Invalid HUD style: ${message}`);
  error.code = 'HUD_STYLE_INVALID';
  error.data = { errors: [message] };
  throw error;
}
function bytes(value, max, name) {
  if (typeof value !== 'string' || Buffer.byteLength(value) > max) invalid(`${name} must be text of at most ${max} bytes`);
  return value;
}
function shortText(value, max, name) {
  if (typeof value !== 'string' || Array.from(value).length > max || /[\u0000-\u001f\u007f]/.test(value)) invalid(`${name} must be text of at most ${max} characters without controls`);
  return value.trim();
}
function allowedVars(base) {
  if (!BASES.includes(base)) invalid('unknown base');
  const theme = themes.get(base);
  return [...Object.keys(theme.vars || theme.colors || {}), 'logo-size', 'logo-inset'].filter((v, i, all) => all.indexOf(v) === i);
}

// Decode CSS escapes before checking semantics. Non-hex escapes and control characters fail closed.
function cssText(input) {
  bytes(input, LIMITS.extraCss, 'CSS');
  let clean = input.replace(/\/\*[\s\S]*?\*\//g, '');
  if (/\/\*/.test(clean)) invalid('unclosed CSS comment');
  clean = clean.replace(/\\([0-9a-f]{1,6})(?:\r\n|\s)?/gi, (_m, hex) => {
    const n = parseInt(hex, 16);
    if (!n || n > 0x10ffff || n >= 0xd800 && n <= 0xdfff) invalid('invalid CSS escape');
    return String.fromCodePoint(n);
  });
  if (/[\\<\u0000-\u0008\u000b\u000e-\u001f\u007f]/.test(clean)) invalid('unsafe CSS character or escape');
  if (/expression\s*\(|(?:javascript|vbscript)\s*:|(?:^|[^\w-])(?:behavior|-moz-binding)\s*:/i.test(clean)) invalid('unsafe CSS expression or property');
  return clean;
}

// Split only at top level, preserving strings, functions and selector attribute lists.
function splitTop(text, delimiter) {
  const out = [];
  let start = 0, quote = '', depth = 0, square = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) { if (ch === quote) quote = ''; continue; }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '(') depth++;
    else if (ch === ')') { if (--depth < 0) invalid('unbalanced CSS function'); }
    else if (ch === '[') square++;
    else if (ch === ']') { if (--square < 0) invalid('unbalanced CSS selector'); }
    else if (!depth && !square && ch === delimiter) { out.push(text.slice(start, i)); start = i + 1; }
  }
  if (quote || depth || square) invalid('unclosed CSS string, function or selector');
  out.push(text.slice(start));
  return out;
}
const FUNCTIONS = new Set(['url', 'var', 'rgb', 'rgba', 'linear-gradient', 'radial-gradient', 'repeating-linear-gradient',
  'repeating-radial-gradient', 'calc', 'min', 'max', 'clamp', 'translate', 'translatex', 'translatey', 'translate3d', 'scale',
  'scalex', 'scaley', 'scale3d', 'rotate', 'rotatex', 'rotatey', 'rotatez', 'skew', 'skewx', 'skewy', 'matrix', 'matrix3d',
  'perspective', 'blur', 'brightness', 'contrast', 'grayscale', 'hue-rotate', 'invert', 'opacity', 'saturate', 'sepia',
  'drop-shadow', 'cubic-bezier', 'steps', 'inset', 'circle', 'ellipse', 'polygon']);
function safeValue(value) {
  if (/[{}@]/.test(value)) invalid('CSS declarations cannot contain blocks or at-rules');
  splitTop(value, ';');
  const withoutUrls = value.replace(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^()]*))\s*\)/gi, (_m, a, b, c) => {
    const url = (a ?? b ?? c).trim();
    if (!/^data:image\/(?:png|jpeg|webp|gif);base64,[a-z0-9+/]+={0,2}$/i.test(url)) invalid('CSS url() only allows embedded raster images');
    return '';
  });
  if (/url\s*\(/i.test(withoutUrls)) invalid('invalid CSS url()');
  for (const match of withoutUrls.matchAll(/([\w-]+)\s*\(/g)) if (!FUNCTIONS.has(match[1].toLowerCase())) invalid(`CSS function ${match[1]} is not allowed`);
  // image-set and other string-based resource functions are intentionally outside this vocabulary.
  if (/\b(?:https?|ftp|file|data)\s*:/i.test(withoutUrls)) invalid('CSS resource URLs are not allowed');
  return value;
}
function declarations(input) {
  const clean = cssText(input);
  const result = [];
  for (const entry of splitTop(clean, ';')) {
    if (!entry.trim()) continue;
    const match = /^\s*((?:--)?[a-z][\w-]*)\s*:\s*([\s\S]+)$/i.exec(entry);
    if (!match || /^(?:behavior|-moz-binding)$/i.test(match[1])) invalid('invalid or unsafe CSS declaration');
    const value = safeValue(match[2].trim());
    if (/^animation(?:-name)?$/i.test(match[1])) {
      for (const token of value.replace(/(?:cubic-bezier|steps)\([^)]*\)/gi, '').match(/[a-z][\w-]*/gi) || []) {
        if (!/^u-/.test(token) && !/^(?:s|ms|none|infinite|normal|reverse|alternate|alternate-reverse|forwards|backwards|both|running|paused|ease|ease-in|ease-out|ease-in-out|linear|step-start|step-end)$/i.test(token)) invalid('custom animation names must start with u-');
      }
    }
    result.push(`${match[1]}:${value}`);
  }
  return result.join(';');
}
function sanitizeCss(input, scopeSelector) {
  if (typeof scopeSelector !== 'string' || !/^#main-composition\[data-style="u-[a-z0-9][a-z0-9-]{1,30}"\]$/.test(scopeSelector)) invalid('invalid CSS scope');
  const clean = cssText(input);
  function rules(source, keyframes = false) {
    let at = 0, output = '';
    while (at < source.length) {
      if (/^\s*$/.test(source.slice(at))) break;
      const open = source.indexOf('{', at);
      if (open < 0) invalid('CSS rule needs a block');
      const selector = source.slice(at, open).trim();
      let depth = 1, quote = '', end = open + 1;
      for (; end < source.length && depth; end++) {
        const ch = source[end];
        if (quote) { if (ch === quote) quote = ''; }
        else if (ch === '"' || ch === "'") quote = ch;
        else if (ch === '{') depth++;
        else if (ch === '}') depth--;
      }
      if (depth || quote) invalid('unclosed CSS block');
      const body = source.slice(open + 1, end - 1);
      if (selector.startsWith('@')) {
        if (keyframes || !/^@keyframes\s+u-[a-z0-9-]+$/i.test(selector)) invalid('only @keyframes with u- names is allowed');
        output += `${selector}{${rules(body, true)}}`;
      } else {
        const selectors = splitTop(selector, ',').map((part) => {
          const s = part.trim();
          if (keyframes) {
            if (!/^(?:from|to|(?:\d+(?:\.\d+)?|\.\d+)%)$/i.test(s)) invalid('invalid keyframe selector');
            return s;
          }
          if (!s || /[{}@;<>]/.test(s) || /:root\b|(?:^|[^\w-])(?:html|body)\b/i.test(s)) invalid('unsafe or global CSS selector');
          return `${scopeSelector} ${s}`;
        });
        output += `${selectors.join(',')}{${declarations(body)}}`;
      }
      at = end;
    }
    return output;
  }
  return rules(clean);
}

const TAGS = new Set('div span i b strong em small p header footer section ul li br'.split(' '));
const attrEscape = (v) => v.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
function entities(value) {
  return value.replace(/&(#x[0-9a-f]+|#\d+|amp|quot|apos|lt|gt|colon|tab|newline);?/gi, (_m, name) => {
    if (name[0] === '#') {
      const code = name[1].toLowerCase() === 'x' ? parseInt(name.slice(2), 16) : Number(name.slice(1));
      if (!code || code > 0x10ffff || code >= 0xd800 && code <= 0xdfff) invalid('invalid HTML entity');
      return String.fromCodePoint(code);
    }
    return { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>', colon: ':', tab: '\t', newline: '\n' }[name.toLowerCase()];
  });
}
function sanitizeHtml(input) {
  bytes(input, LIMITS.frameHtml, 'frameHtml');
  if (/<!--|-->|<!|<\?/.test(input)) invalid('HTML comments and declarations are not allowed');
  // Keep slot and flag templates; reject every other template language construct.
  const flags = [];
  for (const match of input.matchAll(/\{\{([\s\S]*?)\}\}/g)) {
    if (!/^[#/]?\w+$/.test(match[1])) invalid('invalid HTML slot placeholder');
    if (match[1][0] === '#') flags.push(match[1].slice(1));
    if (match[1][0] === '/' && flags.pop() !== match[1].slice(1)) invalid('unbalanced HTML flag');
  }
  if (flags.length || /\{\{|\}\}/.test(input.replace(/\{\{[#/]?\w+\}\}/g, ''))) invalid('unbalanced HTML template');
  const stack = [];
  let output = '', at = 0;
  while (at < input.length) {
    if (input[at] !== '<') {
      const next = input.indexOf('<', at);
      output += input.slice(at, next < 0 ? input.length : next);
      at = next < 0 ? input.length : next;
      continue;
    }
    const tag = /^<\s*(\/?)\s*([a-z][a-z0-9-]*)([^<>]*?)>/i.exec(input.slice(at));
    if (!tag || !TAGS.has(tag[2].toLowerCase())) invalid('HTML tag is not allowed');
    const name = tag[2].toLowerCase();
    let attrs = tag[3], rendered = '';
    if (tag[1]) {
      if (attrs.trim() || stack.pop() !== name) invalid('unbalanced HTML tags');
      output += `</${name}>`;
    } else {
      const selfClosing = /\/\s*$/.test(attrs);
      if (selfClosing) attrs = attrs.replace(/\/\s*$/, '');
      if (selfClosing && name !== 'br') invalid('only br may be self closing');
      const seen = new Set();
      while (attrs.trim()) {
        const attribute = /^\s+([a-z][\w-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'))?/i.exec(attrs);
        if (!attribute) invalid('HTML attributes must be quoted');
        const key = attribute[1].toLowerCase();
        if (seen.has(key) || !/^(?:class|id|hidden|style|aria-[a-z-]+)$/.test(key)) invalid(`HTML attribute ${key} is not allowed`);
        seen.add(key);
        let value = entities(attribute[2] ?? attribute[3] ?? '');
        if (/\{\{|\}\}/.test(value)) invalid('slot placeholders are only allowed in HTML text');
        if (/(?:javascript|vbscript|data)\s*:/i.test(value.replace(/[\u0000-\u0020]/g, ''))) invalid('unsafe HTML attribute URL');
        if (key === 'style') value = declarations(value);
        rendered += ` ${key}="${attrEscape(value)}"`;
        attrs = attrs.slice(attribute[0].length);
      }
      output += `<${name}${rendered}>`;
      if (name !== 'br') stack.push(name);
    }
    at += tag[0].length;
  }
  if (stack.length) invalid('unclosed HTML tag');
  return output;
}

// A deliberately small value grammar for tokens, separate from the more general stylesheet declarations.
function tokenValue(value) {
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value !== 'string' || value.length > 2048 || /[;{}<>@\\]/.test(value)) return false;
  let rest = value.trim();
  const atom = /^(?:#[0-9a-f]{8}\b|#[0-9a-f]{6}\b|#[0-9a-f]{3}\b|[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:px|%|cqw|cqh|rem|em|vw|vh|deg)?(?=$|[\s,)])|[+-]?(?:\d+(?:\.\d+)?|\.\d+)%|var\(--(?:st-[a-z0-9-]+|acc)\)|'[^'"\n<>]*'|"[^'"\n<>]*")/i;
  // Recognise functions recursively, then restrict all remaining bare words to gradient/font grammar.
  function consume(text) {
    let s = text.trim(), count = 0;
    while (s) {
      const fn = /^(rgb|rgba|linear-gradient|radial-gradient)\(/i.exec(s);
      if (fn) {
        let depth = 1, end = fn[0].length;
        for (; end < s.length && depth; end++) { if (s[end] === '(') depth++; if (s[end] === ')') depth--; }
        if (depth || !consume(s.slice(fn[0].length, end - 1))) return false;
        s = s.slice(end);
      } else {
        const m = atom.exec(s) || /^(?:ellipse|circle|at|to|top|bottom|left|right|center|closest-side|farthest-side|closest-corner|farthest-corner|sans-serif|serif|monospace|inset)\b/i.exec(s);
        if (!m) return false;
        s = s.slice(m[0].length);
      }
      count++;
      s = s.replace(/^[\s,]+/, '');
    }
    return count > 0;
  }
  return consume(rest);
}
function dataAsset(data, mimes, max, name) {
  if (typeof data !== 'string' || data.length > Math.ceil(max / 3) * 4 + 80) invalid(`${name} is too large or missing`);
  const match = /^data:([^;,]+);base64,([a-z0-9+/]+={0,2})$/i.exec(data);
  if (!match || !mimes.includes(match[1]) || match[2].length % 4) invalid(`${name} has an invalid data URL or MIME type`);
  const buffer = Buffer.from(match[2], 'base64');
  if (buffer.toString('base64') !== match[2] || !buffer.length || buffer.length > max) invalid(`${name} has invalid base64 or exceeds its size limit`);
  return { buffer, mime: match[1] };
}
function validateStyle(input, { assets } = {}) { // Reserved for callers that manage assets; snapshots are always self contained.
  if (!object(input)) invalid('style must be an object');
  let size;
  try { size = Buffer.byteLength(JSON.stringify(input)); } catch (_) { invalid('style must be JSON safe'); }
  if (size > LIMITS.snapshot) invalid('style snapshot is too large');
  if (input.schema !== undefined && input.schema !== SCHEMA_VERSION) invalid('unknown schema version');
  if (typeof input.id !== 'string' || !ID_PATTERN.test(input.id)) invalid('invalid style id');
  if (!BASES.includes(input.base)) invalid('unknown base');
  const base = themes.get(input.base), warnings = [];
  const label = shortText(input.label, LIMITS.label, 'label');
  if (!label) invalid('label must not be empty');
  let accent = input.accent === undefined ? base.accent : input.accent;
  if (typeof accent !== 'string' || !/^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(accent)) invalid('accent must be a hex RGB colour');
  if (accent.length === 4) accent = '#' + [...accent.slice(1)].map((v) => v + v).join('');
  const style = { schema: SCHEMA_VERSION, id: input.id, label, owner: input.owner == null ? null : shortText(input.owner, 128, 'owner'),
    base: input.base, accent: accent.toUpperCase(), vars: {}, slots: {}, fonts: {}, logo: null,
    post: { glitch: base.post.glitch, grain: base.post.grain, vignette: Boolean(base.post.vignette), bloom: Boolean(base.post.bloom) },
    extraCss: '', frameHtml: null };
  for (const field of ['vars', 'slots', 'fonts', 'post']) if (input[field] !== undefined && !object(input[field])) invalid(`${field} must be an object`);
  const vars = Object.entries(input.vars || {});
  if (vars.length > (base.vars ? allowedVars(input.base).length : LIMITS.vars)) invalid('too many variable overrides');
  for (const [name, value] of vars) {
    if (!allowedVars(input.base).includes(name)) invalid(`unknown variable ${name}`);
    if (!tokenValue(value)) invalid(`unsafe variable value for ${name}`);
    if (/^logo-(?:size|inset)$/.test(name) && (typeof value !== 'string' || !/^(?:\d+(?:\.\d+)?|\.\d+)(?:px|%|cqw|cqh|em|rem|vw|vh)$/.test(value))) invalid(`${name} must be a CSS length`);
    style.vars[name] = value;
  }
  const names = [...Object.keys(base.slots || {}), 'show', 'channel', 'lead', 'guest', 'headlines'];
  for (const [name, value] of Object.entries(input.slots || {})) {
    if (!names.includes(name)) invalid(`unknown slot ${name}`);
    if (name === 'headlines') {
      const lines = Array.isArray(value) ? value : typeof value === 'string' ? value.split(/\r?\n/) : null;
      if (!lines || lines.length > LIMITS.headlines) invalid('headlines must contain at most 32 lines');
      style.slots[name] = lines.map((v) => shortText(v, LIMITS.slotText, name));
    } else style.slots[name] = shortText(value, LIMITS.slotText, name);
  }
  let fontBytes = 0;
  for (const [role, font] of Object.entries(input.fonts || {})) {
    if (!['display', 'text'].includes(role) || !object(font)) invalid('unknown font role');
    const family = shortText(font.family, 80, 'font family');
    if (!family || !/^[\p{L}\p{N} _-]+$/u.test(family)) invalid('invalid font family');
    const { buffer, mime } = dataAsset(font.data, ['font/ttf', 'font/otf'], LIMITS.font, 'font');
    if (font.mime !== mime) invalid('font MIME type does not match its data URL');
    const magic = buffer.subarray(0, 4).toString('latin1');
    if (!(mime === 'font/ttf' ? ['\x00\x01\x00\x00', 'true'].includes(magic) : magic === 'OTTO')) invalid('font is not TTF/OTF');
    fontBytes += buffer.length;
    let measured;
    try { measured = ttf.readMetrics(buffer); } catch (_) { invalid('font metrics cannot be read'); }
    const advances = [...measured.advances].filter(([code, width]) => code >= 33 && code <= 126 && Number.isFinite(width) && width > 0).map(([, width]) => width);
    if (!advances.length) invalid('font has no measurable character advances');
    const average = advances.reduce((sum, v) => sum + v, 0) / advances.length;
    const face = base.faces[role === 'display' ? 'display' : 'sans'];
    const sizeAdjust = Math.min(1.4, Math.max(0.6, metrics.load()[face].average / average));
    style.fonts[role] = { family, mime, data: font.data, sizeAdjust };
  }
  if (fontBytes > LIMITS.fonts) invalid('combined font size exceeds the limit');
  let logoBytes = 0;
  if (input.base === 'kuble' && style.fonts.text) warnings.push('Kuble shares Montserrat for display and text; display wins when both are supplied, otherwise text replaces the shared family.');
  if (input.logo != null) {
    if (!object(input.logo)) invalid('logo must be an object');
    const { buffer, mime } = dataAsset(input.logo.data, ['image/png', 'image/jpeg', 'image/webp'], LIMITS.logo, 'logo');
    const valid = mime === 'image/png' ? buffer.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10])) :
      mime === 'image/jpeg' ? buffer[0] === 255 && buffer[1] === 216 && buffer[2] === 255 :
        buffer.length >= 12 && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP';
    if (!valid) invalid('logo magic bytes do not match a raster image');
    if (!['tl', 'tr', 'bl', 'br'].includes(input.logo.position)) invalid('unknown logo position');
    style.logo = { data: input.logo.data, position: input.logo.position };
    logoBytes = buffer.length;
  }
  for (const [name, value] of Object.entries(input.post || {})) {
    if (!own(style.post, name)) invalid(`unknown post option ${name}`);
    if (name === 'glitch' ? !GLITCHES.includes(value) : name === 'grain' ? typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 2 : typeof value !== 'boolean') invalid(`invalid post option ${name}`);
    style.post[name] = value;
  }
  if (input.extraCss !== undefined) {
    bytes(input.extraCss, LIMITS.extraCss, 'extraCss');
    // Store validated, unscoped source so repeated validation/scoping is idempotent.
    sanitizeCss(input.extraCss, `#main-composition[data-style="${style.id}"]`);
    style.extraCss = input.extraCss;
  }
  if (input.frameHtml != null) {
    if (!base.frameHtml) invalid('frameHtml requires a base with frameHtml');
    style.frameHtml = sanitizeHtml(input.frameHtml);
  }
  const pageBytes = Math.ceil((fontBytes + logoBytes) / 3) * 4 + Buffer.byteLength(style.extraCss || '') + Buffer.byteLength(style.frameHtml || '');
  if (pageBytes > LIMITS.page) invalid('fonts, logo and custom code together are too large for the page');
  return { style, errors: [], warnings };
}
function snapshot(input) {
  const { style } = validateStyle(input);
  const { owner, ...copy } = style;
  if (Buffer.byteLength(JSON.stringify(copy)) > LIMITS.snapshot) invalid('style snapshot is too large');
  function freeze(value) { if (value && typeof value === 'object') { for (const child of Object.values(value)) freeze(child); Object.freeze(value); } return value; }
  return freeze(copy);
}
module.exports = { SCHEMA_VERSION, ID_PATTERN, BASES, LIMITS, GLITCHES, allowedVars, validateStyle, sanitizeCss, sanitizeHtml, snapshot, mergeTheme, rgb, hex };
