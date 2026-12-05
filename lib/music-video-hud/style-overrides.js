'use strict';

// Pure table overlay shared by Node and the browser. Validation belongs to custom-styles.js.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.HudStyleOverrides = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  const DEFAULT_BLOOM = { opacity: 0.22, sigma: 9, threshold: 196 };
  // Channel triples are also needed by legacy CSS and ffmpeg when an override is rgb() or a token reference.
  function rgb(value, theme, seen = []) {
    const text = String(value).trim();
    if (/^#[a-f0-9]{3}$/i.test(text)) return [...text.slice(1)].map((v) => parseInt(v + v, 16)).join(',');
    if (/^#[a-f0-9]{6}(?:[a-f0-9]{2})?$/i.test(text)) return [1, 3, 5].map((at) => parseInt(text.slice(at, at + 2), 16)).join(',');
    const fn = /^rgba?\(([^()]*)\)$/i.exec(text);
    if (fn) {
      const values = fn[1].split(/[\s,/]+/).filter(Boolean).slice(0, 3).map((v) => v.endsWith('%') ? Number(v.slice(0, -1)) * 2.55 : Number(v));
      if (values.length === 3 && values.every(Number.isFinite)) return values.map((v) => Math.round(Math.min(255, Math.max(0, v)))).join(',');
    }
    const ref = /^var\(--(st-[\w-]+|acc)\)$/.exec(text);
    if (theme && ref && !seen.includes(ref[1])) {
      const name = ref[1].replace(/^st-/, '');
      const next = name === 'acc' ? theme.accent : (theme.vars || {})[name] ?? (theme.styleVars || {})[name] ?? (theme.colors || {})[name];
      if (next !== undefined) return rgb(next, theme, [...seen, ref[1]]);
    }
    return '0,0,0';
  }
  // '#2E5CFF', 0.32 -> the colour mixed with white (the same rule as themes.lighten)
  function lighten(value, amount) {
    const parts = rgb(value).split(',').map(Number);
    return `#${parts.map((v) => Math.round(v * (1 - amount) + 255 * amount).toString(16).padStart(2, '0')).join('').toUpperCase()}`;
  }
  function hex(value, theme) {
    return '#' + rgb(value, theme).split(',').map((v) => Number(v).toString(16).padStart(2, '0')).join('').toUpperCase();
  }
  function mergeTheme(base, style) {
    if (!style) return base;
    const vars = { ...(base.vars || {}) };
    const colors = { ...(base.colors || {}) };
    if (style.post && style.post.glitch === 'prism') {
      if (!colors.blue) colors.blue = style.accent;
      if (!colors.amber) colors.amber = '#F7901F';
    }
    // A new accent carries the tokens the base derived from its own accent (News: the light form and the rgb numbers), unless the style sets them.
    if (style.accent && base.accent && String(style.accent).toUpperCase() !== String(base.accent).toUpperCase()) {
      const own = style.vars || {};
      if ('accent-light' in vars && !('accent-light' in own)) vars['accent-light'] = lighten(style.accent, 0.32);
      if ('accent-rgb' in vars && !('accent-rgb' in own)) vars['accent-rgb'] = rgb(style.accent);
    }
    for (const [name, value] of Object.entries(style.vars || {})) {
      if (Object.prototype.hasOwnProperty.call(colors, name) && !base.vars) colors[name] = value;
      else vars[name] = value;
    }
    const post = { ...base.post, ...style.post };
    post.vignette = typeof post.vignette === 'boolean' ? (post.vignette ? base.post.vignette || 'PI/7' : null) : post.vignette;
    post.bloom = typeof post.bloom === 'boolean' ? (post.bloom ? { ...(base.post.bloom || DEFAULT_BLOOM) } : null) : post.bloom;
    return { ...base, customStyle: true, accent: style.accent, ...(base.vars ? { vars } : { styleVars: vars }),
      ...(Object.keys(colors).length ? { colors } : {}), slots: { ...base.slots, ...style.slots }, post,
      frameHtml: style.frameHtml === null || style.frameHtml === undefined ? base.frameHtml : style.frameHtml };
  }
  return { mergeTheme, rgb, hex };
});
