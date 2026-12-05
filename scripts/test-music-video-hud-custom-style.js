'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const vm = require('vm');
const custom = require('../lib/music-video-hud/custom-styles');
const themes = require('../lib/music-video-hud/themes');
const metrics = require('../lib/music-video-hud/metrics');
const ttf = require('../lib/music-video-hud/ttf');
const graphicsLib = require('../lib/music-video-hud/graphics');
const composition = require('../lib/music-video-hud/composition');
const post = require('../lib/music-video-hud/postpass');
const pageSandbox = require('./support/hud-page-sandbox');
const seed = (base = 'news', changes = {}) => ({ schema: 1, id: 'u-demo', label: 'My broadcast', base, ...changes });
const scope = '#main-composition[data-style="u-demo"]';
const invalid = (fn, message) => assert.throws(fn, (error) => error.code === 'HUD_STYLE_INVALID' && error.data.errors.length > 0, message);
const check = (changes, base = 'news') => custom.validateStyle(seed(base, changes));
const input = graphicsLib.demoGraphics({ duration: 64 });
const prepare = (style, options = {}) => graphicsLib.prepareGraphics(input, { style, ...options }).graphics;
const page = (graphics, options = {}) => composition.buildChunkHtml({ graphics, chunk: { start: 24, duration: 12, clipSeconds: 12 }, options });
const raster = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jGf8AAAAASUVORK5CYII=';
const fontBytes = fs.readFileSync(path.join(__dirname, '../lib/fonts/anton/Anton-Regular.ttf'));
const font = { family: 'My Face', mime: 'font/ttf', data: `data:font/ttf;base64,${fontBytes.toString('base64')}` };

assert.equal(custom.SCHEMA_VERSION, 1);
assert.deepEqual(custom.BASES, themes.NAMES);
assert.deepEqual(custom.GLITCHES, ['rgb', 'prism', 'vhs', 'riso']);
for (const base of custom.BASES) {
  const style = custom.validateStyle(seed(base)).style;
  assert.equal(style.base, base);
  assert.equal(style.owner, null);
  assert.equal(style.accent, themes.get(base).accent.toUpperCase());
  const graphics = prepare(style, { theme: base === 'news' ? 'kuble' : 'news' });
  assert.equal(graphics.theme, base === 'hud' ? undefined : base, 'basis ID always wins; default HUD stays absent');
  const html = page(graphics);
  assert.match(html, /data-style="u-demo"/);
  const browser = pageSandbox(html);
  browser.draw(2);
  assert.equal(browser.sandbox.HudThemes.get(base).id, base);
  assert.equal(browser.sandbox.HudThemes.get(base).customStyle, true);
  assert.equal(custom.mergeTheme(themes.get(base), style).id, base);
}
assert.deepEqual(custom.allowedVars('hud'), ['logo-size', 'logo-inset']);
for (const base of ['kuble', 'camcorder', 'zine']) for (const name of Object.keys(themes.get(base).colors)) assert.ok(custom.allowedVars(base).includes(name));
invalid(() => check({ base: 'other' }));
invalid(() => check({ schema: 2 }));
for (const id of ['demo', 'u-a', 'u-ABC', 'u-' + 'x'.repeat(32), 'u-a"><script>']) invalid(() => check({ id }));
invalid(() => check({ vars: { alien: '#fff' } }));
invalid(() => check({ frameHtml: '<div>hi</div>' }, 'hud'));
invalid(() => check({ label: 'x'.repeat(49) }));
invalid(() => check({ slots: { show: 'x'.repeat(65) } }));
invalid(() => check({ slots: { alien: 'text' } }));
invalid(() => check({ slots: { headlines: Array(33).fill('line') } }));
invalid(() => check({ vars: Object.fromEntries(Array.from({ length: 25 }, (_, i) => ['x' + i, 1])) }, 'kuble'));
assert.equal(Object.keys(check({ vars: { ...themes.get('news').vars } }).style.vars).length, Object.keys(themes.get('news').vars).length, 'every news token can be overridden together');
for (const value of ['#fff', '#123456', '#12345678', 'rgb(12,34,56)', 'rgba(1,2,3,.2)', '12px', '15%', '.2cqw', '1cqh', '2em', '2rem', '1vw', '1vh', 46,
  'linear-gradient(180deg, #fff 0%, rgba(1,2,3,.2) 100%)', 'radial-gradient(ellipse 75% 65% at 50% 42%, #13161e 0%, #08090d 70%)', "'Own Font'", 'var(--st-bg-page)', 'var(--acc)']) check({ vars: { 'bg-page': value } });
for (const value of ['red', 'url(https://bad)', 'calc(1px + 2px)', '#fff;display:none', 'expression(alert(1))', 'var(--other)', Infinity]) invalid(() => check({ vars: { 'bg-page': value } }));
invalid(() => check({ vars: { 'logo-size': '100' } }));
check({ vars: { 'logo-size': '32px', 'logo-inset': '2cqw' } });
for (const field of ['extraCss', 'frameHtml']) invalid(() => check({ [field]: ' '.repeat(custom.LIMITS[field] + 1) }));
invalid(() => check({ extraCss: 'ä'.repeat(custom.LIMITS.extraCss / 2 + 1) }));
invalid(() => check({ extraCss: ' '.repeat(custom.LIMITS.snapshot + 1) }));

for (const attack of ['<script>alert(1)</script>', '<style>.x{}</style>', '<iframe></iframe>', '<object></object>', '<embed>', '<link>', '<meta>', '<base>', '<form></form>', '<input>', '<img src=x onerror=alert(1)>', '<svg></svg>',
  '<div onerror="alert(1)"></div>', '<div onclick="x"></div>', '<div class="javascript:alert(1)"></div>', '<div class="data:text/html,x"></div>',
  '<div class="java&#x73;cript&#58;alert(1)"></div>', '<div style="background:u\\72l(https://bad)"></div>', '<div style="width:expression(1)"></div>', '<!--[if IE]><script>x</script><![endif]-->',
  '<div>{{invalid-slot}}</div>', '<div>{{#flag}}x{{/wrong}}</div>', '<div>{{#flag}}x</div>', '<div style="{{show}}"></div>', '<div class=no></div>', '<div><span></div>', '<div/>', '<div><', '<div>']) {
  invalid(() => custom.sanitizeHtml(attack), attack);
}
assert.equal(custom.sanitizeHtml('<header class="a"><b style="color: #fff; opacity: .5">{{show}}</b>{{#hasGuest}}<span hidden aria-label="A &amp; B">{{guest}}</span>{{/hasGuest}}<br/></header>'),
  '<header class="a"><b style="color:#fff;opacity:.5">{{show}}</b>{{#hasGuest}}<span hidden="" aria-label="A &amp; B">{{guest}}</span>{{/hasGuest}}<br></header>');
for (const attack of ['@import "https://bad";', '@charset "utf-8";', '@namespace x url(https://bad);', '@font-face{font-family:x;src:url(https://bad)}', '@page{}', '@supports(display:grid){.x{color:#fff}}', '@media screen{.x{color:#fff}}', '@container x{.x{color:#fff}}', '@layer x{.x{color:#fff}}',
  '.x{background:url(https://bad)}', '.x{background:url(//bad/x)}', '.x{background:url(data:image/svg+xml;base64,abcd)}', '.x{background:image-set("https://bad" 1x)}', '.x{color:expression(alert(1))}', '.x{behavior:url(x)}', '.x{-moz-binding:url(x)}', '.x{background:javascript:alert(1)}', '</style><script>x</script>',
  '.x{color:e\\78pression(1)}', '@\\69mport "https://bad";', '.x{background:u\\72l(https://bad)}', '.x{background:u\\rl(https://bad)}', '.x{color:ex/**/pression(1)}', '.x{color:red;@import x}', 'body .x{color:#fff}', ':root{color:#fff}', '.x,html{color:#fff}', '.x{color:red', '.x{color:red}garbage', '@keyframes blink{from{opacity:0}to{opacity:1}}']) {
  invalid(() => custom.sanitizeCss(attack, scope), attack);
}
invalid(() => custom.sanitizeCss('.x{}', 'body'));
assert.equal(custom.sanitizeCss('.x, .y:hover{color: #fff; opacity:.5}', scope), `${scope} .x,${scope} .y:hover{color:#fff;opacity:.5}`);
assert.equal(custom.sanitizeCss(':is(.x,.y),[class="a,b"]{opacity:.5}', scope), `${scope} :is(.x,.y),${scope} [class="a,b"]{opacity:.5}`);
assert.match(custom.sanitizeCss('.x{background:url(data:image/png;base64,YQ==)}', scope), /data:image\/png;base64,YQ==/);
assert.match(custom.sanitizeCss('@keyframes u-fade{from,50%{opacity:0}to{opacity:1}}.x{animation:u-fade 1s linear}', scope), /^@keyframes u-fade\{from,50%\{opacity:0\}to\{opacity:1\}\}#main-composition/);
assert.equal(custom.sanitizeCss('.\\78{opacity:.5}', scope), `${scope} .x{opacity:.5}`);

invalid(() => check({ fonts: { display: { family: 'x', mime: 'font/ttf', data: 'data:font/ttf;base64,bm90LWEtZm9udA==' } } }));
invalid(() => check({ fonts: { display: { ...font, mime: 'font/woff2' } } }));
invalid(() => check({ fonts: { display: { ...font, family: "x';color:red" } } }));
invalid(() => check({ fonts: { display: { ...font, data: `data:font/ttf;base64,${Buffer.alloc(custom.LIMITS.font + 1).toString('base64')}` } } }));
invalid(() => check({ logo: { data: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=', position: 'tl' } }));
invalid(() => check({ logo: { data: 'data:image/png;base64,bm90LXBuZw==', position: 'tl' } }));
invalid(() => check({ logo: { data: raster, position: 'center' } }));
invalid(() => check({ logo: { data: `data:image/png;base64,${Buffer.alloc(custom.LIMITS.logo + 1).toString('base64')}`, position: 'tl' } }));
const customFont = check({ fonts: { display: { ...font, sizeAdjust: 1000 } } }).style.fonts.display;
const advances = [...ttf.readMetrics(fontBytes).advances].filter(([code, width]) => code >= 33 && code <= 126 && width > 0).map(([, width]) => width);
assert.equal(customFont.sizeAdjust, Math.max(.6, Math.min(1.4, metrics.load().sans.average / (advances.reduce((a, b) => a + b) / advances.length))));
for (const role of ['display', 'text']) {
  const html = page(prepare(seed('news', { fonts: { [role]: font } })));
  assert.ok(html.lastIndexOf("font-family:'Inter Tight'") > html.indexOf('/* The look of the HUD'));
  assert.match(html, /size-adjust:[\d.]+%/);
  assert.ok(!html.includes("font-family:'My Face'"), 'custom font is registered under the family the basis uses');
}
const shared = check({ fonts: { display: font, text: { ...font, family: 'Second Face' } } }, 'kuble');
assert.ok(shared.warnings.some((w) => /display wins/.test(w)));
const sharedHtml = page(prepare(shared.style));
assert.equal((sharedHtml.match(/size-adjust:/g) || []).length, 1, 'one replacement per shared family');

const source = seed('news', { owner: 'owner', accent: '#159', vars: { 'red-main': '#119988', 'crawl-seconds': 12 }, slots: { show: 'STYLE SHOW', category: 'STYLE CATEGORY', headlines: ['Style headline'] }, logo: { data: raster, position: 'tr' }, extraCss: '.bug-name, .news-vocal{color:#119988}' });
const graphics = prepare(source, { accent: graphicsLib.DEFAULT_ACCENT });
assert.equal(graphics.accent, '#115599');
assert.equal(prepare(source, { accent: '#cc0099' }).accent, '#CC0099');
assert.equal(graphicsLib.normalizeGraphics(input, { style: source, accent: '#cc0099' }).graphics.accent, '#CC0099');
assert.equal(prepare(seed('hud', { accent: '#159' }), { accent: graphicsLib.DEFAULT_ACCENT }).accent, '#115599');
assert.equal(graphics.slots.show, 'STYLE SHOW');
assert.equal(graphics.slots.category, 'STYLE CATEGORY');
assert.equal(graphics.slots.headlines[0], 'Style headline');
assert.equal(graphics.style.owner, undefined);
assert.ok(Object.isFrozen(graphics.style) && Object.isFrozen(graphics.style.vars));
assert.deepEqual(JSON.parse(JSON.stringify(graphics.style)), graphics.style);
source.vars['crawl-seconds'] = 999;
source.logo.data = 'bad';
source.slots.headlines[0] = 'changed';
assert.equal(graphics.style.vars['crawl-seconds'], 12);
assert.equal(graphics.style.logo.data, raster);
assert.equal(graphics.style.slots.headlines[0], 'Style headline');
const raw = graphicsLib.prepareGraphics({ ...input, style: graphics.style, slots: { show: 'PLAN SHOW' } }, { slots: { show: 'NODE SHOW' } }).graphics;
assert.equal(raw.slots.show, 'NODE SHOW');
const html = page(graphics);
assert.match(html, /data-style="u-demo"/);
assert.match(html, /--st-logo:url\(data:image\/png;base64,/);
assert.match(html, /\.bug-emblem,[^}]*\.lt-logo-mark\{background-image:var\(--st-logo\)/);
assert.match(html, /#main-composition\[data-style="u-demo"\] \.bug-name/);
assert.ok(html.indexOf('--st-red-main:#119988') > html.indexOf('--st-red-main:#d90404'));
assert.equal(pageSandbox(html).sandbox.HudThemes.get('news').vars['crawl-seconds'], 12);
assert.equal(pageSandbox(html).sandbox.HudThemes.get('kuble').id, 'kuble');
assert.equal(themes.get('news').vars['crawl-seconds'], 46, 'the basis table was not mutated');
assert.equal(page(prepare(seed('news', { vars: { 'crawl-seconds': 7 } }))).includes('--st-crawl-seconds:7'), true);
assert.equal(pageSandbox(page(prepare(seed()))).sandbox.HudThemes.get('news').vars['crawl-seconds'], 46, 'parts cache is independent of per-page overrides');
const frame = seed('news', { frameHtml: '<section id="l-news"><b>{{show}}</b>{{#hasGuest}}<i>{{guest}}</i>{{/hasGuest}}</section>', slots: { show: 'A & B' } });
assert.match(page(prepare(frame)), /<section id="l-news"><b>A &amp; B<\/b><\/section>/);
for (const base of ['hud', 'kuble', 'camcorder', 'zine']) {
  const html = page(prepare(seed(base, { logo: { data: raster, position: 'bl' }, vars: { 'logo-size': '48px', 'logo-inset': '12px' } })));
  assert.match(html, /<div id="l-logo" class="layer"><i><\/i><\/div>/);
  assert.match(html, /bottom:var\(--st-logo-inset,32px\);left:var\(--st-logo-inset,32px\)/);
}
invalid(() => graphicsLib.normalizeGraphics({ ...input, style: seed('news', { extraCss: '@import "x";' }) }));
invalid(() => page({ ...graphics, style: { ...graphics.style, extraCss: '.x{color:expression(1)}' } }));
invalid(() => page({ ...graphics, style: { ...graphics.style, frameHtml: '<script>x</script>' } }));

// Token strings are safe CSS values, but still need escaping at HTML/XML attribute sinks.
const quoted = '\" onload=alert(1) \"';
const quotedAccent = page(prepare(seed('news', { vars: { 'accent-light': quoted } })));
assert.ok(!/<div id="main-composition"[^>]* style="[^"\n]*" onload=/.test(quotedAccent));
assert.ok(quotedAccent.includes('--st-accent-light:&quot; onload=alert(1) &quot;'));
const quotedPrism = page(prepare(seed('kuble', { vars: { blue: quoted } })), { effects: 'strong' });
assert.ok(!/<feFlood[^>]*onload=/.test(quotedPrism));
assert.ok(!/<feColorMatrix[^>]*NaN/.test(quotedPrism));

// The UMD produces exactly the same table without Node, storage or any original style object.
const browser = {};
browser.self = browser;
vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../lib/music-video-hud/style-overrides.js'), 'utf8'), browser);
assert.deepEqual(JSON.parse(JSON.stringify(browser.HudStyleOverrides.mergeTheme(themes.get('news'), graphics.style))), custom.mergeTheme(themes.get('news'), graphics.style));
for (const base of ['kuble', 'camcorder', 'zine']) {
  const key = Object.keys(themes.get(base).colors)[0];
  const html = page(prepare(seed(base, { vars: { [key]: 'rgb(17,34,51)' } })));
  assert.ok(html.includes('rgb(17,34,51)'));
  assert.ok(!/[:(,]NaN\b/.test(html));
}

const postFilter = (base, changes, params = {}) => post.buildPostArgs({ listFile: 'l', songFile: 's', outFile: 'o', graphics: prepare(seed(base, { post: changes })), params: { grain: .5, glitch: .6, ...params } }).filter;
for (const base of custom.BASES) {
  const off = postFilter(base, { grain: 0, vignette: false, bloom: false });
  assert.ok(!/noise=|vignette=|gblur=/.test(off), `${base}: disabled post filters`);
  const on = postFilter(base, { grain: 2, vignette: true, bloom: true });
  assert.match(on, /noise=c0s=12:/, `${base}: grain factor`);
  assert.match(on, /vignette=angle=/);
  assert.match(on, /gblur=sigma=9/);
  assert.ok(!/NaN|null|undefined/.test(on));
}
assert.match(postFilter('news', { glitch: 'prism' }), /colorchannelmixer/);
assert.match(postFilter('news', { glitch: 'vhs' }), /tstrip/);
assert.ok(!/rgbashift=/.test(postFilter('news', { glitch: 'riso' })));
assert.match(postFilter('zine', { glitch: 'rgb' }), /rgbashift=/);
for (const changes of [{ glitch: 'evil' }, { grain: 3 }, { grain: NaN }, { vignette: 'PI/9' }, { bloom: {} }]) invalid(() => check({ post: changes }));
invalid(() => post.buildPostArgs({ listFile: 'l', songFile: 's', outFile: 'o', graphics: { ...graphics, style: seed('news', { post: { glitch: 'evil' } }) } }));

// Existing tests pin the four older styles. Pin News too, captured using main's unmodified builder/normaliser (after #204).
const hash = (text) => crypto.createHash('sha256').update(text).digest('hex');
const standard = graphicsLib.prepareGraphics(input, { theme: 'news' }).graphics;
assert.equal(hash(page(standard, { effects: 'off', karaoke: true })), '76b469b699b2542999658e166db22f00f7a3b72fe34044336884df8da35ff3c8');
assert.equal(hash(page(standard, { effects: 'strong', karaoke: true })), '668fdce2d850f8f185ef2bb3bb8e4107588253e7771d0d0c0f409c49e4f9d5ff');
const padded = Buffer.alloc(Math.floor(custom.LIMITS.fonts / 2));
fontBytes.copy(padded);
const largeFont = { ...font, data: `data:font/ttf;base64,${padded.toString('base64')}` };
const pngOf = (size) => { const b = Buffer.alloc(size); Buffer.from(raster.split(',')[1], 'base64').copy(b); return `data:image/png;base64,${b.toString('base64')}`; };
// Fonts and the logo travel once (in the style sheet), not again in the page data. A style that uses the whole page budget
// (fonts at their combined limit, a logo and custom CSS for the rest) still fits the page of the largest built-in base.
const encoded = (n) => Math.ceil(n / 3) * 4;
const logoSize = 30 * 1024 - 3;
const budgetCss = '.x{color:red}'.padEnd(custom.LIMITS.page - encoded(custom.LIMITS.fonts - (custom.LIMITS.fonts % 2)) - encoded(logoSize + 3), ' ');
const full = { fonts: { display: largeFont, text: largeFont }, logo: { data: pngOf(logoSize), position: 'tr' } };
const bigPage = page(prepare(seed('zine', { ...full, extraCss: budgetCss })));
// a little more is refused
invalid(() => check({ ...full, extraCss: budgetCss + ' '.repeat(16) }, 'zine'));
assert.ok(Buffer.byteLength(bigPage) < composition.MAX_HTML_BYTES);
assert.ok(!/__HUD_DATA=[^\n]*data:font/.test(bigPage), 'no font data in the page data');
console.log('test-music-video-hud-custom-style.js: ok');
