'use strict';

// The styles of the HUD of the music video (WP44). A style is a table: its colours, the faces that the layout measures, the sizes of the devices
// that differ from the base ones (view.js SIZES), the variant of the frame of the HUD, the effects that lie over the film, and what the post-pass
// does to the film itself (grain, vignette, glitch, bloom). There is one engine (state.js, view.js, graphics.js, postpass.js): a style changes the
// numbers it reads and, in a few places, the shape of what is drawn (the variants of the view).
//   hud     HUD Blue, the first style and the default: today's look, nothing in this row changes what it draws
//   kuble   Kuble v2 (dark first): Night Ink, Kuble Blue as the signal, Amber as the one warm counterpoint (one element of a picture at most),
//           Montserrat for the big words, cards for the devices, a loud but clean set of effects
// The name of a style travels in the data as `theme` (graphics v1: absent or "hud" is the first style; the node has a parameter that wins).
// UMD: runs in Node (the layout, the page builder, the post-pass, the tests) and in the browser (inlined in the page of a chunk).

(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.HudThemes = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  const DEFAULT = 'hud';

  /* ---------- HUD Blue (as it was before there was a second style) ---------- */

  const HUD = {
    id: 'hud',
    label: 'HUD Blue',
    // the colour of the accent when the node's parameter has its default
    accent: '#3B82F6',
    // the faces the layout measures (lib/music-video-hud/metrics.js): the big words, the numbers, the sentences of bubbles and notifications
    faces: { display: 'anton', number: 'anton', sans: 'sans' },
    // differences to the base sizes of view.js: none
    sizes: {},
    // devices that stand on a card (with a padding that is part of their size): none
    cards: [],
    frame: 'hud',
    fx: null,
    post: {
      glitch: 'rgb',
      // the share of the grain slider that is drawn (1: the slider says how much)
      grain: 1,
      // the lens angle of the vignette of ffmpeg: smaller is lighter
      vignette: 'PI/7',
      bloom: null
    }
  };

  /* ---------- Kuble ---------- */

  const KUBLE = {
    id: 'kuble',
    label: 'Kuble',
    // Kuble Blue: the colour that fills (an accent card, the box of a big word, the blue word of the karaoke line is its lighter text form)
    accent: '#2E5CFF',
    colors: {
      night: '#05070C', // Night Ink: the stage, the cards (72 %), the vignette
      night2: '#0A0E17',
      night3: '#10141F',
      ink: '#F2F4F8',
      ink2: '#B4BCCC',
      ink3: '#8892A6',
      blue: '#2E5CFF',
      // blue as writing and as glow
      blueText: '#4E7BFF',
      // the warm counterpoint: one element of a picture at most, under 15 % of its area
      amber: '#F7901F'
    },
    faces: { display: 'mont9', number: 'mont9', sans: 'mont6' },
    // The sizes of the devices: Montserrat Black is about 1.6 times as wide as Anton, so the numbers and the words are smaller than in HUD Blue;
    // the big words still take the width that is free (the layout shrinks a row that does not fit), and a short word gets up to 300 px.
    sizes: {
      display: { xl: 260, l: 188, m: 108, serifXl: 150, serifL: 118, serifM: 84, line: 0.98, serifLine: 1.08, boxPad: 0.14, min: 64, serifMin: 60, tracking: -0.02 },
      counter: { label: 24, gap: 4, int: 118, percent: 126, money: 74, clock: 78, fraction: 96, multiplier: 138, multPadX: 28, multPadY: 4, line: 1.0 },
      tag: { h: 36, padX: 14, font: 14, tracking: 0.14 },
      stamp: { font: 40, tracking: 0.16, padX: 20, padY: 8, border: 4, gap: 18 },
      strike: { font: 84, line: 1.0 },
      spec: { w: 470, title: 38, row: 46, pad: 6 },
      terminal: { w: 560, bar: 38, line: 27, pad: 16 },
      chat: { h: 58, gap: 14, font: 28, padX: 24, padY: 14, maxW: 580 },
      notification: { w: 500, h: 112 },
      clock: { dial: 210, gap: 26, font: 108, label: 28 },
      stopwatch: { label: 28, font: 72, line: 1.0 },
      toggle: { label: 28, trackW: 124, trackH: 62, gap: 24, font: 54 },
      progress: { w: 500, label: 28, bar: 14, font: 62, rowH: 62 },
      voice: { w: 580, h: 114 },
      // the karaoke line: Montserrat is wider than Inter Tight, so the letters are a little smaller
      karaoke: { big: 46, mid: 41, small: 36 },
      // the card: the padding is part of the size of the device, the radius is Kuble's 14 px
      card: { pad: 16, radius: 14 }
    },
    cards: ['counter', 'spec', 'list', 'voice', 'clock', 'stopwatch', 'toggle', 'progress', 'blueprint'],
    frame: 'kuble',
    // the brightness of the picture (0 to 1) from which the big words and the numbers turn from Ink to Night Ink (the first style: 0.58)
    inkThreshold: 0.5,
    // the faint eyebrow line, the beat bar and the typed status line of the frame
    frameSizes: { beatCell: 12, beatGap: 5, statusSeconds: 4 },
    fx: {
      // a flash of Kuble Blue over the whole picture on a hit: 3 frames, the strength of the hit (from `from` to 1) gives 0.15 to 0.35 of opacity
      pulse: { from: 0.5, frames: 3, min: 0.15, max: 0.35 },
      // a diagonal band of light (blue to white) over the picture at a change of chapter and at a wipe
      sweep: { frames: 10 },
      // sparks (24 to 40 small amber dots, 0.6 s) on the strongest hits and on a drop
      sparks: { from: 0.9, seconds: 0.6, min: 24, max: 40 },
      // a word of a block enters on the sixteenths, with an overshoot and a blue glow that fades
      kinetic: { glowSeconds: 0.35 }
    },
    post: {
      glitch: 'prism',
      // the grain of Kuble is 0.2 where HUD Blue has 0.35 (the slider of the node has its default at 0.35)
      grain: 0.2 / 0.35,
      vignette: 'PI/6',
      // a light bloom on the highlights: drawn small and scaled up, so it costs little
      bloom: { opacity: 0.22, sigma: 9, threshold: 196 }
    }
  };

  // BEGIN CAMCORDER: omitted from legacy chunk scripts to preserve their bytes.
  const CAMCORDER = {
    id: 'camcorder',
    label: 'Camcorder',
    accent: '#E5484D',
    colors: { ink: '#FFFFFF', dim: '#D8D8D8' },
    faces: { display: 'mono', number: 'mono', sans: 'sans' },
    sizes: {
      display: { xl: 200, l: 150, m: 96, min: 64 },
      counter: { int: 118, percent: 132, money: 78, clock: 82, fraction: 100, multiplier: 150 },
      clock: { font: 126 },
      stopwatch: { font: 82 }
    },
    cards: [],
    frame: 'camcorder',
    fx: null,
    post: { glitch: 'vhs', grain: 1.6, vignette: 'PI/7', bloom: null }
  };
  // END CAMCORDER

  // BEGIN ZINE: omitted from the chunk scripts of the other styles to preserve their bytes.
  const ZINE = {
    id: 'zine',
    label: 'Zine',
    // riso fluorescent pink: the one loud colour; riso blue is the second print colour (the misregistered shadow, the stamp, the halftone)
    accent: '#FF48B0',
    colors: { paper: '#F2EDE0', ink: '#1A1A1A', blue: '#0078BF' },
    faces: { display: 'anton', number: 'anton', sans: 'sans' },
    sizes: {},
    cards: [],
    frame: 'zine',
    fx: null,
    post: { glitch: 'riso', grain: 1.8, vignette: 'PI/8', bloom: null }
  };
  // END ZINE

  // BEGIN NEWS: omitted from other chunk scripts to preserve their bytes.
  // Colours: shared inks/accent and complete surface gradients; fonts: one bundled face and type scale.
  // Measures: frame, guest, lower third, ticker and karaoke geometry; motion: song-time crawl period.
  // Slots: editable content plus fixed broadcast labels, all resolved and escaped by the shared builder.
  const NEWS = {
  "id": "news",
  "label": "News",
  "accent": "#B026FF",
  "faces": {
    "display": "sans",
    "number": "sans",
    "sans": "sans"
  },
  "sizes": {
    "karaoke": {
      "big": 28.416,
      "mid": 28.416,
      "small": 28.416
    }
  },
  "cards": [],
  "frame": "news",
  "css": [
    "styles.news.css"
  ],
  "fontList": [
    {
      "family": "Inter Tight",
      "file": "inter-tight/InterTight-latin-variable.woff2",
      "weight": "100 900",
      "style": "normal",
      "mime": "font/woff2",
      "format": "woff2"
    }
  ],
  "script": "presentation.news.browser.js",
  "frameHtml": "<div id=\"l-news\" class=\"layer\">\n<div class=\"scanlines layer\"></div>\n<header class=\"top-left-cluster\"><div class=\"channel-bug\"><div class=\"bug-emblem\">{{initial}}</div><div class=\"bug-text\"><span class=\"bug-network\">{{channel}}</span><span class=\"bug-channel\">{{hd}}</span></div></div><div class=\"breaking-banner-wrap\"><div id=\"news-breaking\" class=\"breaking-banner\"><div class=\"breaking-banner-accent\"></div><div class=\"breaking-banner-inner\"><span id=\"news-alert\" class=\"breaking-alert-dot\"></span><span class=\"breaking-banner-title\">{{breaking}}</span></div><div class=\"breaking-banner-sub\">{{special}}</div></div></div></header>\n<div class=\"network-corner-bug\"><div class=\"live-clock-bar\"><div class=\"live-pill\"><span id=\"news-live-dot\" class=\"live-dot\"></span><span class=\"live-text\">{{live}}</span></div><div class=\"clock-readout\"><span id=\"news-time\" class=\"clock-digits\"></span></div></div><div id=\"news-meta\" class=\"corner-meta-strip\"></div></div>\n{{#hasGuest}}<div id=\"news-guest\" class=\"orbit-box\" hidden><div class=\"orbit-header\"><div class=\"orbit-header-left\"><span class=\"orbit-status-dot\"></span>{{guest}}</div><div class=\"orbit-header-right\">{{live}}</div></div><div class=\"orbit-video-placeholder\"><div class=\"claudia-lt\"><div class=\"claudia-lt-accent\"></div><div class=\"claudia-lt-body\"><div><div class=\"claudia-name\">{{guest}}</div><div class=\"claudia-role\">{{channel}}</div></div><div class=\"signal-bars\"><span></span><span></span><span></span><span></span></div></div></div></div></div>{{/hasGuest}}\n<div id=\"news-lower\" class=\"lower-third-stack\"><div class=\"developing-strip\"><div class=\"developing-tag\"><i class=\"violet-pip\"></i>{{developing}}</div><div id=\"news-developing\" class=\"developing-headline\">{{headline}}</div></div><div class=\"lt-main-box\"><div class=\"lt-show-logo\"><div class=\"lt-logo-mark\">{{initial}}</div><div class=\"lt-show-title-wrap\"><div class=\"lt-show-title\">{{show}}</div><div class=\"lt-show-sub\">{{hd}}</div></div></div><div class=\"lt-info-panel\"><div class=\"lt-primary-row\"><div id=\"news-lead\" class=\"lt-anchor-name\">{{lead}}</div><div class=\"lt-desk-tag\">{{special}}</div></div><div class=\"lt-secondary-row\"><div id=\"news-subheadline\" class=\"lt-sub-headline\">{{headline}}</div><div class=\"lt-edition-tag\">{{live}}</div></div></div></div></div>\n<div id=\"news-ticker\" class=\"ticker-dock\"><div class=\"ticker-line-top\"><div class=\"ticker-cat-label\">{{category}}</div><div class=\"ticker-top-story\"><span id=\"news-headline\" class=\"ticker-top-text\">{{headline}}</span><span class=\"ticker-top-time\">{{updating}}</span></div></div><div class=\"ticker-line-crawl\"><div class=\"crawl-cap\">{{wire}}</div><div class=\"crawl-viewport\"><div id=\"news-crawl\" class=\"crawl-track\"><div id=\"news-crawl-a\" class=\"crawl-group\"></div><div id=\"news-crawl-b\" class=\"crawl-group\"></div></div></div></div></div>\n</div>",
  "vars": {
    "bg-page": "#000000",
    "ink-white": "#ffffff",
    "ink-light": "#e9ecf2",
    "ink-dark": "#070709",
    "red-main": "#d90404",
    "neon-violet": "var(--acc)",
    "neon-violet-bright": "var(--st-accent-light)",
    "neon-violet-glow": "rgba(var(--st-accent-rgb),0.55)",
    "accent-light": "#CC66FF",
    "accent-rgb": "176,38,255",
    "font-sans": "'Inter Tight', sans-serif",
    "white-rgb": "255,255,255",
    "emblem-size": "1.55cqw",
    "logo-size": "2.35cqw",
    "karaoke-bottom": "13.4cqw",
    "karaoke-padding": ".56cqw 1.35cqw .56cqw .9cqw",
    "karaoke-border": ".42cqw",
    "headline-size": "1.48cqw",
    "karaoke-bg": "linear-gradient(180deg, rgba(28, 30, 38, 0.94) 0%, rgba(10, 11, 15, 0.96) 55%, rgba(4, 5, 7, 0.98) 100%)",
    "karaoke-shadow": "inset 0 1px 0 rgba(255,255,255,.28),0 .65cqw 2cqw rgba(0,0,0,.85),0 0 1.2cqw rgba(var(--st-accent-rgb),.2)",
    "crawl-seconds": 46,
    "black-rgb": "0,0,0",
    "type-unit": "1cqw",
    "frame-top": "1.8cqw",
    "frame-inset": "2cqw",
    "guest-top": "7.4cqw",
    "guest-width": "28.2cqw",
    "lower-bottom": "5.5cqw",
    "lower-width": "64cqw",
    "ticker-story-height": "2.25cqw",
    "ticker-cat-width": "11.2cqw",
    "ticker-crawl-height": "2.55cqw",
    "lower-name-size": "1.52cqw",
    "bug-name-size": "1.02cqw",
    "lower-show-size": "1.42cqw",
    "crawl-font": "0.98cqw",
    "bug-bg": "linear-gradient(180deg, #262930 0%, #101216 52%, #050608 100%)",
    "bug-red": "linear-gradient(180deg, #ff1717 0%, #d90404 55%, #850000 100%)",
    "banner-red": "linear-gradient(180deg, #ff2a2a 0%, #d80000 48%, #9e0000 52%, #750000 100%)",
    "banner-sub-bg": "linear-gradient(180deg, #1b1d23 0%, #07080a 100%)",
    "live-red": "linear-gradient(180deg, #ff2424 0%, #d40000 50%, #8f0000 100%)",
    "clock-bg": "linear-gradient(180deg, #1e2128 0%, #0d0f13 55%, #060709 100%)",
    "meta-bg": "rgba(8, 9, 12, 0.88)",
    "guest-bg": "linear-gradient(180deg, #1d2028 0%, #0a0b0e 100%)",
    "guest-header-bg": "linear-gradient(180deg, #272b34 0%, #111318 52%, #08090c 100%)",
    "guest-matte-bg": "radial-gradient(ellipse 75% 65% at 50% 42%, #13161e 0%, #08090d 70%, #040507 100%)",
    "guest-lower-red": "linear-gradient(180deg, #ff1f1f 0%, #d10000 50%, #960000 100%)",
    "developing-bg": "linear-gradient(180deg, #252831 0%, #101217 55%, #07080b 100%)",
    "developing-red": "linear-gradient(180deg, #ff2424 0%, #cf0000 52%, #8c0000 100%)",
    "lower-bg": "linear-gradient(180deg, #ffffff 0%, #eceff4 48%, #d4d8df 100%)",
    "lower-logo-bg": "linear-gradient(180deg, #272a33 0%, #101217 48%, #040507 100%)",
    "lower-name-bg": "linear-gradient(180deg, #ffffff 0%, #e7ebf0 100%)",
    "lower-desk-bg": "rgba(var(--st-black-rgb),0.08)",
    "lower-chapter-red": "linear-gradient(180deg, #e00404 0%, #b30000 55%, #820000 100%)",
    "ticker-story-bg": "linear-gradient(180deg, #22252d 0%, #101217 55%, #07080b 100%)",
    "ticker-category-red": "linear-gradient(180deg, #ff2121 0%, #cc0000 52%, #8c0000 100%)",
    "crawl-bg": "linear-gradient(180deg, #0e1014 0%, #040507 100%)",
    "crawl-label-bg": "linear-gradient(180deg, #ffffff 0%, #d7dce4 100%)"
  },
  "slots": {
    "hd": "HD NEWS",
    "breaking": "BREAKING NEWS",
    "special": "SPECIAL REPORT",
    "live": "LIVE",
    "developing": "DEVELOPING STORY",
    "updating": "UPDATING LIVE",
    "vocal": "VOCAL",
    "category": "TOP STORY",
    "wire": "NEWS WIRE"
  },
  "fx": null,
  "post": {
    "glitch": "rgb",
    "grain": 1,
    "vignette": "PI/7",
    "bloom": null
  }
};
  // END NEWS

  const THEMES = Object.freeze({ hud: Object.freeze(HUD), kuble: Object.freeze(KUBLE)/* CAMCORDER ENTRY */, camcorder: Object.freeze(CAMCORDER)/* END CAMCORDER ENTRY *//* ZINE ENTRY */, zine: Object.freeze(ZINE)/* END ZINE ENTRY *//* NEWS ENTRY */, news: Object.freeze(NEWS)/* END NEWS ENTRY */ });
  const NAMES = Object.freeze(Object.keys(THEMES));

  // a name of a style (and not a key that every object has: 'constructor', '__proto__')
  const isStyle = (name) => typeof name === 'string' && Object.prototype.hasOwnProperty.call(THEMES, name);

  // the table of a style by its name (the first style for anything that is not one)
  function get(name) {
    return isStyle(name) ? THEMES[name] : THEMES[DEFAULT];
  }

  // the name of a style: `value` when it is one, else `fallback`, else the first style
  function resolve(value, fallback) {
    const name = typeof value === 'string' ? value.trim().toLowerCase() : '';
    if (isStyle(name)) return name;
    const other = typeof fallback === 'string' ? fallback.trim().toLowerCase() : '';
    return isStyle(other) ? other : DEFAULT;
  }

  const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

  // '#2E5CFF' -> '46,92,255' (the colour as the three numbers of a CSS rgba())
  function rgb(hex) {
    const value = String(hex).replace('#', '');
    return [0, 2, 4].map((at) => parseInt(value.slice(at, at + 2), 16)).join(',');
  }

  // The colour mixed with white: amount 0 is the colour, 1 is white ('#2E5CFF', 0.16 -> a lighter blue for writing and glow)
  function lighten(hex, amount) {
    const value = String(hex).replace('#', '');
    const mixed = [0, 2, 4].map((at) => Math.round(parseInt(value.slice(at, at + 2), 16) * (1 - amount) + 255 * amount));
    return `#${mixed.map((part) => part.toString(16).padStart(2, '0')).join('').toUpperCase()}`;
  }

  // the base sizes with what a style changes (group by group; a group a style does not name stays as it is)
  function mergeSizes(base, changes) {
    const out = {};
    for (const key of Object.keys(base)) out[key] = isObject(base[key]) ? { ...base[key], ...(changes && isObject(changes[key]) ? changes[key] : {}) } : base[key];
    for (const key of Object.keys(changes || {})) if (!(key in out) && isObject(changes[key])) out[key] = { ...changes[key] };
    return out;
  }

  return { DEFAULT, NAMES, THEMES, get, resolve, mergeSizes, rgb, lighten };
});
