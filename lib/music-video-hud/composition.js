'use strict';

// The HTML page of one chunk of the music video (WP44): the footage cut for the chunk (<video>, a file beside the page), the layers of the HUD,
// the faces as data URLs, the style sheet, themes.js + state.js + view.js + the runtime inline, the data of the chunk as JSON, and GSAP from jsDelivr
// as the clock (the contract of the render node, lib/explainer-scene.js). One page for one chunk of at most 24 s; the render node takes at most 2 MB of
// HTML. The style of the graphics (`graphics.theme`, themes.js) decides which faces and which style sheets the page carries: only the ones of its
// own style, so that a page of the second style does not carry the faces of the first.
// With the beat effects on (WP45, WP49; options.effects `subtle`, `strong` or `wild`, effects.js) the page has more: the stage in a wrapper #fxall for
// the effects over the whole picture, the footage in a wrapper #fx that the effects move and filter, the copies of the footage (<video> clips that
// HyperFrames plays from their own place in the footage: freeze, stutter, echo, mirror), the layers of noise, scanlines and light over the footage
// (under the HUD) and of snow over everything, the SVG filters and the noise texture (fxsvg.js), the part of the plan of the effects that the chunk
// needs (sliced from the plan of the whole film, so the chunks join without a seam), effects.js and its runtime. With the effects off (the default
// of this module) the page is the one of before, byte for byte.
// A chunk with a tag (WP51) carries targets.js as well (after view.js, whose brackets and lines of the tags it takes over) and the part of the track of
// the face that it needs (graphics.faces, faces.js); a chunk without a tag is the page of before, byte for byte.

const fs = require('fs');
const path = require('path');

const sceneLib = require('../explainer-scene');
const graphicsLib = require('./graphics');
const metricsLib = require('./metrics');
const themes = require('./themes');
const effectsLib = require('./effects');
const fxSvg = require('./fxsvg');
const chorusWords = require('./chorus-words');
const customStyles = require('./custom-styles');

const MAX_HTML_BYTES = 1.8 * 1024 * 1024;
const FPS = 24;
const FONT_DIR = path.join(__dirname, '..', 'fonts');

const FONTS = Object.freeze([
  { family: 'Anton', file: 'anton/Anton-Regular.ttf', weight: '400', style: 'normal', mime: 'font/ttf', format: 'truetype' },
  { family: 'Instrument Serif', file: 'instrument-serif/InstrumentSerif-Italic.ttf', weight: '400', style: 'italic', mime: 'font/ttf', format: 'truetype' },
  { family: 'JetBrains Mono', file: 'jetbrains-mono/JetBrainsMono-Medium.ttf', weight: '500', style: 'normal', mime: 'font/ttf', format: 'truetype' },
  { family: 'JetBrains Mono', file: 'jetbrains-mono/JetBrainsMono-Bold.ttf', weight: '700', style: 'normal', mime: 'font/ttf', format: 'truetype' },
  { family: 'Inter Tight', file: 'inter-tight/InterTight-latin-variable.woff2', weight: '100 900', style: 'normal', mime: 'font/woff2', format: 'woff2' }
]);

// The faces of the second style (Kuble): Montserrat (one variable file, the weights 600, 800 and 900 are used), the quiet lines in Instrument Serif
// Italic and the labels in JetBrains Mono. Anton and Inter Tight are not in its page.
const KUBLE_FONTS = Object.freeze([
  { family: 'Montserrat', file: 'montserrat/Montserrat-Variable.ttf', weight: '100 900', style: 'normal', mime: 'font/ttf', format: 'truetype' },
  FONTS[1],
  FONTS[2],
  FONTS[3]
]);
const THEME_FONTS = Object.freeze({ hud: FONTS, kuble: KUBLE_FONTS, camcorder: FONTS, zine: FONTS });

const parts = {};

// The custom properties of a style that its style sheet reads: the colours of the table (also as the three numbers of an rgba()), the width of the
// cell of a digit. The accent comes with the page (it can be set by the node).
function themeCss(theme) {
  const rgb = (value) => theme.customStyle ? customStyles.rgb(value, theme) : themes.rgb(value);
  if (theme.vars) return `#main-composition{${Object.entries(theme.vars).map(([name, value]) => `--st-${name}:${value}`).join(';')}}`;
  if (theme.id === 'camcorder') return `#main-composition{--tape-ink:${theme.colors.ink};--tape-dim:${theme.colors.dim}}`;
  if (theme.id === 'zine') return `#main-composition{--paper:${theme.colors.paper};--paper-rgb:${rgb(theme.colors.paper)};--zink:${theme.colors.ink};--riso:${theme.colors.blue};--riso-rgb:${rgb(theme.colors.blue)}}`;
  if (theme.id !== 'kuble') return '';
  const c = theme.colors;
  const vars = {
    '--night': c.night,
    '--night-rgb': rgb(c.night),
    '--night-2': c.night2,
    '--night-3': c.night3,
    '--ink-c': c.ink,
    '--ink-rgb': rgb(c.ink),
    '--ink-2': c.ink2,
    '--ink-3': c.ink3,
    '--amber': c.amber,
    '--amber-rgb': rgb(c.amber),
    '--hairline': `rgba(${rgb(c.ink)},.28)`,
    '--sub': `rgba(${rgb(c.ink)},.9)`,
    '--dial-face': `rgba(${rgb(c.night)},.5)`,
    '--dial-ring': `rgba(${rgb(c.ink)},.5)`,
    '--dial-inner': `rgba(${rgb(c.ink)},.06)`,
    '--dial-inner-ring': `rgba(${rgb(c.ink)},.34)`,
    '--cell': `${metricsLib.load()[theme.faces.number].cell}em`
  };
  return `#main-composition{${Object.entries(vars).map(([name, value]) => `${name}:${value}`).join(';')}}`;
}

// The accent of a page as custom properties: the colour, its numbers, and the lighter form for writing and glow (the table's own when the accent is the
// style's blue).
function accentVars(theme, accent) {
  const rgb = (value) => theme.customStyle ? customStyles.rgb(value, theme) : themes.rgb(value);
  if (theme.frameHtml) return `--acc:${accent};--st-accent-rgb:${rgb(accent)};--st-accent-light:${String(accent).toUpperCase() === theme.accent.toUpperCase() ? (theme.vars && theme.vars['accent-light'] || themes.lighten(accent, 0.32)) : themes.lighten(accent, 0.32)}`;
  if (theme.id !== 'kuble') return `--acc:${accent}`;
  const text = String(accent).toUpperCase() === String(theme.colors.blue).toUpperCase() ? theme.colors.blueText : themes.lighten(accent, 0.16);
  return `--acc:${accent};--acc-rgb:${rgb(accent)};--blue-t:${text};--blue-t-rgb:${rgb(text)}`;
}

// The table of the styles without the additive Zine section: the pages of the older styles keep their bytes.
const withoutZine = (text) => text
  .replace(/  \/\/ BEGIN ZINE:[\s\S]*?  \/\/ END ZINE\n\n/, '')
  .replace(/\/\* ZINE ENTRY \*\/[\s\S]*?\/\* END ZINE ENTRY \*\//, '');

const withoutNews = (text) => text
  .replace(/  \/\/ BEGIN NEWS:[\s\S]*?  \/\/ END NEWS\n\n/, '')
  .replace(/\/\* NEWS ENTRY \*\/[\s\S]*?\/\* END NEWS ENTRY \*\//, '');

// What does not change from chunk to chunk, read once for each style: the @font-face rules, the style sheet and the scripts.
function loadParts(themeId = themes.DEFAULT) {
  if (parts[themeId]) return parts[themeId];
  const theme = themes.get(themeId);
  const faces = (theme.fontList || THEME_FONTS[theme.id]).map((font) => {
    const base64 = fs.readFileSync(path.join(FONT_DIR, font.file)).toString('base64');
    return `@font-face{font-family:'${font.family}';src:url(data:${font.mime};base64,${base64}) format('${font.format}');font-weight:${font.weight};font-style:${font.style}}`;
  }).join('\n');
  const read = (name) => fs.readFileSync(path.join(__dirname, name), 'utf8');
  const table = () => theme.frameHtml ? read('themes.js') : withoutNews(read('themes.js'));
  // the sheet of the second style comes after the first one and changes what it needs to change
  const css = theme.css ? [read('styles.css'), ...theme.css.map(read), themeCss(theme)].join('\n') : theme.id === 'zine' ? `${read('styles.css')}\n${read('styles.zine.css')}\n${themeCss(theme)}` : theme.id === 'camcorder' ? `${read('styles.css')}\n${read('styles.camcorder.css')}\n${read('styles.chorus.css')}\n${themeCss(theme)}` : theme.id === 'kuble' ? `${read('styles.css')}\n${read('styles.kuble.css')}\n${themeCss(theme)}` : read('styles.css');
  parts[theme.id] = {
    faces,
    css,
    // Additive table sections are omitted for the two legacy styles: even their inline script bytes stay stable.
    themes: theme.frameHtml ? table() : theme.id === 'zine' ? table() : theme.id === 'camcorder' ? withoutZine(table()) : withoutZine(table())
      .replace(/  \/\/ BEGIN CAMCORDER:[\s\S]*?  \/\/ END CAMCORDER\n\n/, '')
      .replace(/\/\* CAMCORDER ENTRY \*\/[\s\S]*?\/\* END CAMCORDER ENTRY \*\//, ''),
    state: read('state.js'),
    view: read('view.js'),
    targets: read('targets.js'),
    runtime: read('runtime.browser.js'),
    fxCss: read('styles.fx.css'),
    effects: read('effects.js'),
    fxRuntime: read('runtime.fx.browser.js'),
    chorus: read('chorus-words.js'),
    chorusCss: read('styles.chorus.css'),
    presentation: read('presentation.browser.js'),
    zine: read('presentation.zine.browser.js'),
    adapter: theme.script ? read(theme.script) : ''
  };
  return parts[theme.id];
}

// Custom resources are appended per page, never to the cache of a built-in style.
const FACE_FAMILIES = { anton: 'Anton', mono: 'JetBrains Mono', sans: 'Inter Tight', mont6: 'Montserrat', mont8: 'Montserrat', mont9: 'Montserrat' };
function customResources(theme, style) {
  const scope = `#main-composition[data-style="${style.id}"]`;
  const faces = new Map();
  // A shared family cannot be replaced differently without changing the basis layout/CSS. Display wins.
  for (const role of ['text', 'display']) {
    const font = style.fonts[role];
    if (font) faces.set(FACE_FAMILIES[theme.faces[role === 'display' ? 'display' : 'sans']], font);
  }
  const fonts = [...faces].map(([family, font]) => `@font-face{font-family:'${family}';src:url(${font.data}) format('${font.mime === 'font/otf' ? 'opentype' : 'truetype'}');font-weight:100 900;font-style:normal;size-adjust:${font.sizeAdjust * 100}%}`).join('\n');
  const variables = { ...(theme.colors || {}), ...style.vars, ...(style.logo ? { logo: `url(${style.logo.data})` } : {}) };
  const tokens = `${scope}{${Object.entries(variables).map(([name, value]) => `--st-${name}:${value}`).join(';')}}`;
  let logoCss = '', logoHtml = '';
  if (style.logo) {
    if (theme.frameHtml) {
      logoCss = `${scope} .bug-emblem,${scope} .lt-logo-mark{background-image:var(--st-logo);background-size:contain;background-repeat:no-repeat;background-position:center;font-size:0;color:transparent;text-shadow:none}`;
    } else {
      const vertical = style.logo.position[0] === 't' ? 'top' : 'bottom';
      const horizontal = style.logo.position[1] === 'l' ? 'left' : 'right';
      logoCss = `${scope} #l-logo{z-index:20}${scope} #l-logo i{position:absolute;${vertical}:var(--st-logo-inset,32px);${horizontal}:var(--st-logo-inset,32px);width:var(--st-logo-size,64px);height:var(--st-logo-size,64px);background:var(--st-logo) center/contain no-repeat}`;
      logoHtml = '<div id="l-logo" class="layer"><i></i></div>';
    }
  }
  return { css: `\n${themeCss(theme)}\n${tokens}\n${fonts}\n${logoCss}\n${customStyles.sanitizeCss(style.extraCss, scope)}`, logoHtml,
    script: `<script>${scriptBody(fs.readFileSync(path.join(__dirname, 'style-overrides.js'), 'utf8'))}</script>\n<script>(function(){var get=HudThemes.get;var style=window.__HUD_DATA.graphics.style;var theme=HudStyleOverrides.mergeTheme(get(style.base),style);HudThemes.get=function(name){return (name||'hud')===style.base?theme:get(name);};})();</script>\n` };
}

// The plan of the effects of a film, made once for each level and strength of the glitch (every chunk of the film reads its part of the same plan).
const fxPlans = new WeakMap();
function effectsPlan(graphics, level, glitch) {
  if (!fxPlans.has(graphics)) fxPlans.set(graphics, {});
  const known = fxPlans.get(graphics);
  const key = `${level} ${glitch === undefined ? '' : glitch}`;
  if (!(key in known)) known[key] = effectsLib.planEffects(graphics, { level, glitch });
  return known[key];
}

// Derived once from the whole film, independently of the beat-effects level. Chunks keep global word indexes and part boundaries.
const chorusPlans = new WeakMap();
function chorusPlan(graphics) {
  if (!chorusPlans.has(graphics)) {
    const parts = effectsPlan(graphics, 'strong').parts;
    const face = themes.get(graphics.theme).faces.display;
    const events = chorusWords.schedule(graphics, parts, (text) => metricsLib.textWidth(face, text, 1, 0.01, false));
    const zones = graphics.cuts.map((cut) => ({ start: cut.start, end: cut.end, box: graphicsLib.faceZone(cut) }));
    chorusPlans.set(graphics, { events, parts: parts.filter((p) => p.k === 'chorus'), zones });
  }
  return chorusPlans.get(graphics);
}

// The time of a frame of the page for the start of a clip of HyperFrames: rounded down to the microsecond, never up. HyperFrames snaps the window
// of a clip to the frames, but takes the frame of the footage as floor((time - start) * fps): a start rounded up by a fraction of a microsecond
// shows the frame before the right one (checked in 0.8.139).
const frameAttr = (frame) => (Math.floor((frame / FPS) * 1e6 + 1e-6) / 1e6).toFixed(6);

// The copies of the footage in the page of a chunk: a <video> clip of the footage of the chunk for every copy of the plan that lies in it (the plan
// keeps every copy inside the footage of one chunk, effects.js seamsOf), with its own place in the footage (data-media-start), the playback rate
// that holds a frame (0.1) and its style; every clip on a track of its own.
function copiesHtml(fx, chunkStartFrame, pageFrames, clipFile) {
  return fx.copies
    .filter((copy) => copy.f >= chunkStartFrame && copy.f + copy.n <= chunkStartFrame + pageFrames && copy.m >= chunkStartFrame)
    .map((copy, index) => {
      const rate = copy.r === 1 ? '' : ` data-playback-rate="${copy.r}"`;
      const style = effectsLib.COPY_STYLES[copy.s] || '';
      return `<video id="fxc${index + 1}" class="clip" src="${clipFile}" muted playsinline data-start="${frameAttr(copy.f - chunkStartFrame)}" data-duration="${durationAttr(copy.n / FPS)}" data-media-start="${frameAttr(copy.m - chunkStartFrame)}"${rate} data-track-index="${index + 1}"${style ? ` style="${style}"` : ''}></video>`;
    })
    .join('');
}

// JSON for a <script> element: nothing in it can end the element or the line.
function jsonForScript(value) {
  return JSON.stringify(value).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

// The code of the scripts is put in as it is; a closing tag in it would end the element (the files are ours: this is a check, not a filter).
function scriptBody(code) {
  if (/<\/script/i.test(code)) throw new Error('a script of the HUD contains a closing script tag');
  return code;
}

// The attribute of the render: a hundredth of a frame below the whole frames, so that the render makes exactly the frames of the chunk
// (see durationAttr in lib/explainer-scene.js).
const durationAttr = (seconds) => sceneLib.durationAttr(seconds, FPS);

// The page of a chunk.
//   graphics   the resolved data of the whole film (resolveGraphics)
//   chunk      { start, duration, clipSeconds } (planChunks): where the chunk starts in the song, how long the page is (with the end card) and how
//              long the footage
//   clipFile   the name of the footage beside the page (an asset of the render job)
//   options    { karaoke: true, endcard: true, effects: 'off', glitch } (effects: the level of the beat effects, effects.js; anything but `subtle`, `strong`
//              and `wild` is off; glitch: the slider of the node, the strength of the glitch; plan: a plan of the effects made elsewhere, for the tools)
function buildChunkHtml({ graphics, chunk, clipFile = 'vid-001.mp4', options = {} }) {
  const speech = options.mode === 'speech';
  if (speech) options = { ...options, effects: 'off', glitch: 0, chorus_words: 'off' };
  // Resolved graphics can arrive directly from a saved plan: revalidate at the rendering boundary.
  const style = graphics.style === undefined ? null : customStyles.snapshot(graphics.style);
  if (style) {
    graphics = { ...graphics, style, theme: style.base, accent: graphicsLib.normalizeColor(graphics.accent, style.accent) };
    if (style.base === themes.DEFAULT) delete graphics.theme;
  }
  const theme = style ? customStyles.mergeTheme(themes.get(style.base), style) : themes.get(graphics.theme);
  const p = loadParts(theme.id);
  const custom = style ? customResources(theme, style) : null;
  const level = effectsLib.normalizeLevel(options.effects);
  if (!/^[A-Za-z0-9._-]{1,80}$/.test(clipFile)) throw new Error('the name of the footage is not a plain file name');
  const seconds = Number(chunk.duration ?? chunk.seconds);
  const clipSeconds = Number(chunk.clipSeconds ?? seconds);
  const frames = Math.max(1, Math.round(seconds * FPS));
  const data = {
    t0: chunk.start,
    duration: frames / FPS,
    graphics: graphicsLib.sliceGraphics(graphics, chunk.start, chunk.start + seconds),
    options: { karaoke: options.karaoke !== false, endcard: options.endcard !== false }
  };
  // The browser only merges tokens, slots and post values: the fonts and the logo are already in the style sheet, not twice in the data.
  if (data.graphics.style) data.graphics = { ...data.graphics, style: { ...data.graphics.style, fonts: {}, logo: null } };
  const words = options.chorus_words === 'on' ? chorusPlan(graphics) : null;
  const chorus = words && words.events.length && words.parts.some((p) => p.f0 < (chunk.start + seconds) * FPS && p.f1 > chunk.start * FPS) ? words : null;
  if (chorus) {
    data.chorus = {
      events: chorus.events.filter((e) => e.end > chunk.start && e.start < chunk.start + seconds),
      parts: chorus.parts.filter((p) => p.f1 > chunk.start * FPS && p.f0 < (chunk.start + seconds) * FPS),
      zones: chorus.zones.filter((z) => z.end > chunk.start && z.start < chunk.start + seconds)
    };
    // sliceGraphics normally sends the measured track only to tagged chunks; words need it too.
    if (graphics.faces && !data.graphics.faces) data.graphics.faces = { step: graphics.faces.step, points: (graphics.faces.points || []).filter((p) => p[0] >= (chunk.start - 1) * FPS && p[0] <= (chunk.start + seconds + 1) * FPS) };
  }
  const tape = theme.frame === 'camcorder';
  const extraCss = chorus && !tape ? `\n${p.chorusCss}` : '';
  const tapeFrame = tape ? '<div id="l-tape" class="layer"><div class="tape-rec"><b id="tape-dot"></b>REC</div><div class="tape-power" aria-label="Battery"><i></i></div><div id="tape-date"></div><div class="tape-clock"><div class="tape-mode">SP · 16:9</div><span id="tape-time"></span></div></div>' : '';
  const zine = theme.frame === 'zine';
  const zineFrame = zine ? `<div id="l-zine" class="layer"><div class="zine-tone"></div><div class="zine-paper"></div><div class="zine-no"><i></i><span id="zine-no"></span></div><div class="zine-stamp"><span id="zine-time"></span></div><div class="zine-dots"><b id="zine-fill"></b></div><i class="zine-tape a"></i><i class="zine-tape b"></i></div>` : '';
  const zineScript = zine ? `<script>${scriptBody(p.zine)}</script>\n` : '';
  const slots = theme.frameHtml ? { ...theme.slots, ...graphics.slots } : null;
  const styleFrame = slots ? theme.frameHtml.replace(/\{\{#(\w+)\}\}([\s\S]*?)\{\{\/\1\}\}/g, (_match, name, body) => graphics[name] ? body : '').replace(/\{\{(\w+)\}\}/g, (_match, name) => graphicsLib.escapeSlot(slots[name] || '')) : '';
  const styleScript = p.adapter ? `<script>${scriptBody(p.adapter)}</script>\n` : '';
  const wordLayer = chorus ? '<div id="l-words" hidden><span></span></div>' : '';
  const extraScript = tape || chorus ? `${chorus ? `<script>${scriptBody(p.chorus)}</script>\n` : ''}<script>${scriptBody(p.presentation)}</script>\n` : '';
  const accent = graphics.accent || (theme.id !== 'hud' ? theme.accent : graphicsLib.DEFAULT_ACCENT);
  // the beat effects: the part of the plan of the whole film that this page needs, and the pieces of the page that carry them (all empty when off)
  const plan = level === 'off' ? null : options.plan || effectsPlan(graphics, level, options.glitch);
  const fx = plan ? effectsLib.sliceEffects(plan, chunk.start, chunk.start + seconds) : null;
  const fxStyle = fx ? `\n${p.fxCss}\n#fx-grain,#fx-snow{background-image:url(${fxSvg.maps().noise})}` : '';
  // the filters in the colours of the style: a style whose glitch is a prism (Kuble) has the RGB split as a prism of amber and blue, and its blue for
  // the seam of the slices, the line of the VHS band and the negative blocks
  const prism = theme.post.glitch === 'prism';
  const fxDefs = fx ? `${fxSvg.svgDefs(prism ? { light: style ? customStyles.hex(theme.colors?.blue || theme.accent, theme) : theme.colors.blue, prism, negative: style ? customStyles.hex(theme.colors?.blue || theme.accent, theme) : theme.colors.blue } : {})}\n` : '';
  const fxAllOpen = fx ? '<div id="fxall">' : '';
  const fxAllClose = fx ? '<div id="fx-snow" class="layer"></div></div>' : '';
  const fxOpen = fx ? '<div id="fx">' : '';
  const fxCopies = fx ? copiesHtml(fx, Math.round(chunk.start * FPS), frames, clipFile) : '';
  const fxClose = fx ? '</div><div id="fx-grain" class="layer"></div><div id="fx-scan" class="layer"></div><div id="fx-light" class="layer"></div>' : '';
  const fxScripts = fx ? `<script>window.__HUD_FX=${jsonForScript(fx)};</script>\n<script>${scriptBody(p.effects)}</script>\n<script>${scriptBody(p.fxRuntime)}</script>\n` : '';
  // the brackets and lines of the tags (WP51, targets.js): only a chunk with a tag carries the script (and the track of the face, sliceGraphics)
  const targetScript = (chorus || data.graphics.devices.some((d) => d.type === 'tag')) ? `<script>${scriptBody(p.targets)}</script>\n` : '';
  // Keep music page bytes unchanged: only speech pages carry this runtime adapter and CSS.
  const speechScript = speech ? `<script>${scriptBody(fs.readFileSync(path.join(__dirname, 'speech.browser.js'), 'utf8'))}</script>\n` : '';
  const speechCss = speech ? '\n#l-news .breaking-banner-wrap,#news-meta,#l-news .scanlines,#l-news .clock-readout,#l-news .developing-strip{display:none}' : '';
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
${sceneLib.CSP_META}
<style>${p.faces}
${p.css}${fxStyle}${extraCss}${custom ? custom.css : ''}${speechCss}</style>
<script src="${sceneLib.GSAP_URL}"></script>
</head><body>
<div id="main-composition" data-composition-id="main" data-width="${graphicsLib.WIDTH}" data-height="${graphicsLib.HEIGHT}" data-start="0" data-duration="${durationAttr(seconds)}" data-fps="${FPS}"${theme.id === 'hud' ? '' : ` data-theme="${theme.id}"`} ${style ? `data-style="${style.id}" ` : ''}style="${style ? graphicsLib.escapeSlot(accentVars(theme, accent)) : accentVars(theme, accent)}">
${fxDefs}${fxAllOpen}<div id="stage">${fxOpen}<div id="cam"><video id="v1" class="clip" src="${clipFile}" muted playsinline data-start="0" data-duration="${durationAttr(clipSeconds)}" data-track-index="0"></video>${fxCopies}</div>${fxClose}
<div id="scrim" class="layer"></div><div id="vig" class="layer"></div>
${tapeFrame}${zineFrame}${styleFrame}${custom ? custom.logoHtml : ''}<div id="l-dev" class="layer"></div><div id="l-hud" class="layer"></div><div id="l-kar" class="layer"></div>${wordLayer}</div>${fxAllClose}
<div id="l-over" class="layer"></div><div id="l-end" class="layer"></div>
<script>window.__HUD_DATA=${jsonForScript(data)};</script>
<script>${scriptBody(p.themes)}</script>
${custom ? custom.script : ''}<script>${scriptBody(p.state)}</script>
<script>${scriptBody(p.view)}</script>
${targetScript}${extraScript}${zineScript}${styleScript}${speechScript}<script>${scriptBody(p.runtime)}</script>
${fxScripts}</div></body></html>
`;
  const bytes = Buffer.byteLength(html, 'utf8');
  if (bytes > MAX_HTML_BYTES) {
    const err = new Error(`the page of the chunk is ${Math.round(bytes / 1024)} KB, the limit is ${Math.round(MAX_HTML_BYTES / 1024)} KB`);
    err.code = 'HUD_CHUNK_TOO_LARGE';
    err.data = { kb: Math.round(bytes / 1024), limit: Math.round(MAX_HTML_BYTES / 1024) };
    throw err;
  }
  return html;
}

module.exports = { buildChunkHtml, effectsPlan, chorusPlan, copiesHtml, frameAttr, durationAttr, jsonForScript, FONTS, KUBLE_FONTS, THEME_FONTS, MAX_HTML_BYTES, FPS };
