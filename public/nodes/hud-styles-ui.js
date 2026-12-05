'use strict';

// Editor of the HUD styles of the music video (music_video.hud_plan / music_video.hud_render): the dialog behind the
// "Styles…" button next to the parameter "Style" in the inspector. Three columns: the list (built-in styles and the
// person's own), the form of one style, and a free preview (a PNG of the server, or the page of the style in an iframe
// without any rights when the server has no Chromium).
// Server: /api/hud-styles (lib/hud-style-routes.js). Everything is built node by node with ui.el; texts of a style
// are data and only ever reach the page as text or as a value.
(function (global) {
  const OCD = (global.OCDNodes = global.OCDNodes || {});

  const NODE_TYPES = ['music_video.hud_plan', 'music_video.hud_render'];
  const OPTIONS_SOURCE = 'hud-styles';
  const FONT_ROLES = ['display', 'text'];
  const POSITIONS = ['tl', 'tr', 'bl', 'br'];
  const EXTRA_SLOTS = ['show', 'channel', 'lead', 'guest'];
  const HEX = /^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i;
  const FONT_FILE = /\.(ttf|otf)$/i;
  const LOGO_FILE = /\.(png|jpe?g|webp)$/i;
  const VISIBLE_COLORS = 12;
  const PREVIEW_SECONDS = 8;
  const PREVIEW_DELAY = 600;
  const FRAME_WIDTH = 1920;
  const FRAME_HEIGHT = 1080;
  const BRIEF_MIN = 10;
  const BRIEF_MAX = 2000;
  const IMAGE_MAX_BYTES = 8 * 1024 * 1024;
  const IMAGE_MIME = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp' };
  const enc = encodeURIComponent;

  // 'png' until the server answers 501 (no Chromium) once; from then on the iframe, for the rest of the page's life.
  let previewMode = 'png';
  let active = null;

  const rel = (path) => (OCD.api && OCD.api.rel ? OCD.api.rel(path) : String(path).replace(/^\/+/, ''));

  /* ---------- server ---------- */

  async function failure(res) {
    let payload = null;
    try {
      payload = await res.json();
    } catch (_) {
      /* not JSON */
    }
    const error = new Error((payload && payload.error) || `HTTP ${res.status}`);
    error.status = res.status;
    error.code = payload ? payload.code : undefined;
    error.errors = payload && Array.isArray(payload.errors) ? payload.errors.map(String) : [];
    // what a paid request adds: the estimate to approve (409), what was spent before it failed, the budget, the wait (429)
    if (payload && payload.estimate && typeof payload.estimate === 'object') error.estimate = payload.estimate;
    for (const name of ['costUsd', 'estimateUsd', 'remainingUsd']) if (payload && typeof payload[name] === 'number' && Number.isFinite(payload[name])) error[name] = payload[name];
    const wait = res.headers && typeof res.headers.get === 'function' ? Number(res.headers.get('Retry-After')) : NaN;
    if (Number.isFinite(wait) && wait > 0) error.retryAfter = Math.ceil(wait);
    return error;
  }

  // as: 'json' | 'text' | 'blob'. Errors carry status, code and errors (the messages of a refused style).
  // extra: { signal (an AbortSignal), headers }.
  async function call(method, path, body, as = 'json', extra = {}) {
    const init = { method, headers: { ...(extra.headers || {}) } };
    if (extra.signal) init.signal = extra.signal;
    if (body !== undefined) {
      init.headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    const res = await global.fetch(rel(path), init);
    if (!res.ok) throw await failure(res);
    if (res.status === 204) return null;
    return as === 'blob' ? res.blob() : as === 'text' ? res.text() : res.json();
  }

  // A file name the server accepts as it is (letters, digits, dot, dash, underscore), with the extension of the file.
  function safeFileName(name) {
    const text = String(name || 'upload').normalize('NFKD').replace(/[̀-ͯ]/g, '');
    const dot = text.lastIndexOf('.');
    const ext = dot > 0 ? text.slice(dot + 1).toLowerCase().replace(/[^a-z0-9]/g, '') : '';
    const stem = (dot > 0 ? text.slice(0, dot) : text).replace(/[^a-zA-Z0-9_-]+/g, '-').replace(/^[-_]+|[-_]+$/g, '').slice(0, 80) || 'upload';
    return ext ? `${stem}.${ext}` : stem;
  }

  // The file itself is the body; its name and kind travel beside it. Resolves { file }.
  async function uploadAsset(id, file, kind) {
    const res = await global.fetch(rel(`/api/hud-styles/${enc(id)}/assets?kind=${enc(kind)}`), {
      method: 'POST',
      headers: { 'Content-Type': file.type || 'application/octet-stream', 'X-File-Name': safeFileName(file.name), 'X-Asset-Kind': kind },
      body: file
    });
    if (!res.ok) throw await failure(res);
    return res.json();
  }

  /* ---------- the style as data ---------- */

  function normalizePost(post, fallback) {
    const source = post && typeof post === 'object' ? post : {};
    const base = fallback || { glitch: 'rgb', grain: 1, vignette: false, bloom: false };
    const grain = Number(source.grain);
    return {
      glitch: typeof source.glitch === 'string' && source.glitch ? source.glitch : base.glitch,
      grain: Number.isFinite(grain) ? Math.min(2, Math.max(0, grain)) : base.grain,
      vignette: source.vignette === undefined ? base.vignette : Boolean(source.vignette),
      bloom: source.bloom === undefined ? base.bloom : Boolean(source.bloom)
    };
  }

  // A built-in style of GET /api/hud-styles. Its tokens come as [{ name, value }], or as a list of names with the values
  // beside them (colors): both are read.
  function normalizeBuiltin(raw) {
    const item = raw && typeof raw === 'object' ? raw : {};
    const names = [];
    const values = {};
    for (const entry of Array.isArray(item.vars) ? item.vars : []) {
      const name = entry && typeof entry === 'object' ? String(entry.name) : String(entry);
      if (!names.includes(name)) names.push(name);
      if (entry && typeof entry === 'object' && entry.value !== undefined && entry.value !== null) values[name] = entry.value;
    }
    for (const [name, value] of Object.entries(item.colors && typeof item.colors === 'object' ? item.colors : {})) {
      if (!names.includes(name)) names.push(name);
      if (values[name] === undefined) values[name] = value;
    }
    return {
      id: String(item.id),
      label: String(item.label || item.id),
      accent: HEX.test(String(item.accent)) ? String(item.accent) : '#3B82F6',
      hasFrame: Boolean(item.hasFrame),
      tokens: names.map((name) => ({ name, value: values[name] })),
      slots: { ...(item.slots && typeof item.slots === 'object' ? item.slots : {}) },
      post: normalizePost(item.post),
      glitches: Array.isArray(item.glitches) ? item.glitches.map(String) : []
    };
  }

  // briefing: the server can write a style from a briefing for this person; juice: with a draft of Juice before it;
  // models: the language models the person may choose, defaultModel: the one chosen first.
  function normalizeCatalog(payload) {
    const data = payload && typeof payload === 'object' ? payload : {};
    const briefing = data.briefing && typeof data.briefing === 'object' ? data.briefing : {};
    const models = (Array.isArray(briefing.models) ? briefing.models : []).filter((model) => typeof model === 'string' && model);
    return {
      builtins: (Array.isArray(data.builtins) ? data.builtins : []).map(normalizeBuiltin),
      styles: (Array.isArray(data.styles) ? data.styles : []).filter((style) => style && style.id),
      briefing: Boolean(briefing.available),
      juice: Boolean(briefing.available && briefing.juice),
      models,
      defaultModel: models.includes(briefing.defaultModel) ? briefing.defaultModel : models[0] || ''
    };
  }

  // An amount in USD as text: two digits, up to four where they say something (an estimate is rounded up to 0.0001).
  function formatUsd(value) {
    const amount = Number(value);
    if (!Number.isFinite(amount) || amount < 0) return '?';
    if (amount > 0 && amount < 0.0001) return '<0.0001';
    return amount.toFixed(4).replace(/0{1,2}$/, '');
  }

  // POST /api/hud-styles/briefing/estimate, or the estimate of a 409: { usd, juice, brain } or null when it cannot be read.
  function normalizeEstimate(raw) {
    const usd = raw && typeof raw === 'object' ? raw.usd : NaN;
    if (typeof usd !== 'number' || !Number.isFinite(usd) || usd < 0) return null;
    const part = (kind) => {
      const entry = (Array.isArray(raw.parts) ? raw.parts : []).find((item) => item && item.kind === kind);
      return entry && typeof entry.usd === 'number' && Number.isFinite(entry.usd) && entry.usd > 0 ? entry.usd : 0;
    };
    return { usd, juice: part('juice'), brain: part('brain') };
  }

  // The reference picture of a briefing as the server takes it: a data URL of PNG, JPEG or WebP. The kind comes from the
  // file (its type, else its extension), never from what the reader guesses.
  function imageMime(file) {
    const type = String((file && file.type) || '').toLowerCase();
    if (Object.values(IMAGE_MIME).includes(type)) return type;
    const ext = /\.([a-z0-9]+)$/i.exec(String((file && file.name) || ''));
    return type ? null : (ext && IMAGE_MIME[ext[1].toLowerCase()]) || null;
  }

  function readDataUrl(file, mime) {
    return new Promise((resolve, reject) => {
      if (typeof global.FileReader !== 'function') {
        reject(new Error('FileReader'));
        return;
      }
      const reader = new global.FileReader();
      reader.onload = () => {
        const text = String(reader.result || '');
        const comma = text.indexOf(',');
        if (!text.startsWith('data:') || comma < 0 || comma === text.length - 1) reject(new Error('empty'));
        else resolve(`data:${mime};base64,${text.slice(comma + 1)}`);
      };
      reader.onerror = () => reject(reader.error || new Error('read'));
      reader.readAsDataURL(file);
    });
  }

  const assetRef = (ref) => ({
    ...(ref.branding ? { branding: String(ref.branding) } : {}),
    file: String(ref.file),
    ...(ref.family ? { family: String(ref.family) } : {})
  });

  function draftFromBase(builtin, label) {
    return { id: null, label, base: builtin.id, accent: builtin.accent, vars: {}, slots: {}, fonts: {}, logo: null, post: { ...builtin.post }, extraCss: '', frameHtml: '', source: 'manual' };
  }

  // The form works on this copy: only what a style changes against its base (vars, slots), the headlines as lines of text.
  function draftFromStyle(style, builtin) {
    const slots = {};
    for (const [name, value] of Object.entries(style.slots && typeof style.slots === 'object' ? style.slots : {})) {
      slots[name] = Array.isArray(value) ? value.join('\n') : String(value ?? '');
    }
    const fonts = {};
    for (const role of FONT_ROLES) {
      const ref = style.fonts && style.fonts[role];
      if (ref && ref.file) fonts[role] = assetRef(ref);
    }
    const logo = style.logo && style.logo.file ? { ...assetRef(style.logo), position: POSITIONS.includes(style.logo.position) ? style.logo.position : 'tr' } : null;
    return {
      id: style.id || null,
      label: String(style.label || ''),
      base: builtin.id,
      accent: typeof style.accent === 'string' && style.accent ? style.accent : builtin.accent,
      vars: { ...(style.vars && typeof style.vars === 'object' ? style.vars : {}) },
      slots,
      fonts,
      logo,
      post: normalizePost(style.post, builtin.post),
      extraCss: String(style.extraCss || ''),
      frameHtml: String(style.frameHtml || ''),
      source: typeof style.source === 'string' && style.source ? style.source : 'manual'
    };
  }

  // The body of POST / PATCH /api/hud-styles: no id, empty texts left out (the base decides), a number stays a number.
  function payloadOf(draft, builtin) {
    const vars = {};
    for (const [name, value] of Object.entries(draft.vars)) {
      if (value === '' || value === null || value === undefined) continue;
      const token = builtin.tokens.find((entry) => entry.name === name);
      vars[name] = token && typeof token.value === 'number' && String(value).trim() !== '' && Number.isFinite(Number(value)) ? Number(value) : value;
    }
    const slots = {};
    for (const [name, value] of Object.entries(draft.slots)) {
      if (name === 'headlines') {
        const lines = String(value).split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
        if (lines.length) slots.headlines = lines;
      } else if (String(value).trim()) slots[name] = String(value).trim();
    }
    const fonts = {};
    for (const role of FONT_ROLES) if (draft.fonts[role]) fonts[role] = assetRef(draft.fonts[role]);
    return {
      label: draft.label.trim(),
      base: draft.base,
      accent: draft.accent.trim(),
      vars,
      slots,
      fonts,
      logo: draft.logo ? { ...assetRef(draft.logo), position: draft.logo.position } : null,
      post: { glitch: draft.post.glitch, grain: draft.post.grain, vignette: Boolean(draft.post.vignette), bloom: Boolean(draft.post.bloom) },
      extraCss: draft.extraCss,
      frameHtml: builtin.hasFrame && draft.frameHtml.trim() ? draft.frameHtml : null,
      source: draft.source || 'manual'
    };
  }

  // Which field a message of a refused style belongs to (the server names the field in its message); null: no single field.
  function fieldOfMessage(message) {
    const text = String(message);
    let match = /(?:unknown variable|variable value for)\s+([\w-]+)/i.exec(text);
    if (match) return `var:${match[1]}`;
    match = /^(logo-(?:size|inset))\b/i.exec(text);
    if (match) return `var:${match[1]}`;
    match = /unknown slot\s+([\w-]+)/i.exec(text);
    if (match) return `slot:${match[1]}`;
    if (/headlines/i.test(text)) return 'slot:headlines';
    if (/frameHtml|HTML/.test(text)) return 'frameHtml';
    if (/extraCss|CSS/.test(text)) return 'extraCss';
    if (/\bfonts?\b|Schrift/i.test(text)) return 'fonts';
    if (/\blogo\b/i.test(text)) return 'logo';
    match = /post option\s+(\w+)/i.exec(text);
    if (match) return `post:${match[1]}`;
    if (/\baccent\b|Akzent/i.test(text)) return 'accent';
    if (/\blabel\b/i.test(text)) return 'label';
    match = /^([\w-]+) must be text/.exec(text);
    if (match) return `slot:${match[1]}`;
    return null;
  }

  const cleanMessage = (message) => String(message).replace(/^Invalid HUD style:\s*/i, '');
  const expandHex = (value) => (value.length === 4 ? `#${[...value.slice(1)].map((ch) => ch + ch).join('')}` : value);
  const baseName = (file) => String(file || '').split(/[\\/]/).pop();

  /* ---------- the dialog ---------- */

  // options: { selected (id of the style the node uses), onUse(id) (the node takes a style) }. Resolves when it closes.
  function open(options = {}) {
    if (active) return active;
    const ui = OCD.ui;
    const { el, T } = ui;

    const previous = document.activeElement;
    let catalog = { builtins: [], styles: [], briefing: false, juice: false, models: [], defaultModel: '' };
    let draft = null; // the style in the form
    let builtin = null; // its base
    let savedJson = ''; // payload of the stored state
    let editable = false;
    let viewsBuiltin = false; // a built-in style is shown (read only)
    let touched = false;
    let notices = []; // { text, warn } above the form: what a proposal of the server says about itself
    let saving = false;
    let briefingAbort = null; // while a briefing is being drafted: stops it (Escape stops the draft before it closes anything)
    let closed = false;
    let nested = 0; // dialogs of ui.dialog above this one: they own Escape
    let fieldSeq = 0;
    let fields = new Map(); // key -> { wrap, input, error, details }
    const openDetails = new Set();
    let previewTime = 2;
    let previewTimer = null;
    let previewSeq = 0;
    let previewUrl = null;
    let frame = null;
    let resizeObserver = null;
    let finish = null;

    const clear = (node) => {
      node.textContent = '';
    };
    const modal = async (run) => {
      nested += 1;
      try {
        return await run();
      } finally {
        nested -= 1;
      }
    };
    const errorText = (error, name) => {
      const key = error && error.code ? `nodes.issue.${error.code}` : '';
      if (key && T(key) !== key) return T(key, { name: name || (draft && (draft.label || draft.id)) || '', branding: name || '' });
      return cleanMessage((error && error.message) || '');
    };
    const builtinOf = (id) => catalog.builtins.find((item) => item.id === id) || null;

    /* --- frame of the dialog --- */

    const titleId = 'nv-hs-title';
    const backdrop = el('div', { class: 'nv-dialog-backdrop nv-hs-backdrop' });
    const panel = el('div', { class: 'nv-dialog is-hud', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': titleId });
    const closeBtn = el('button', { type: 'button', class: 'nv-icon-btn', title: T('nodes.common.close'), 'aria-label': T('nodes.common.close') }, ui.icon('x', 16));
    const head = el('header', { class: 'nv-hs-head' }, el('div', { class: 'nv-hs-head-text' }, el('h2', { class: 'nv-dialog-title', id: titleId, text: T('nodes.hudStyles.title') }), el('p', { class: 'nv-hs-sub', text: T('nodes.hudStyles.subtitle') })), closeBtn);

    const newBaseBtn = el('button', { type: 'button', class: 'nv-btn nv-btn-sm' }, ui.icon('plus', 13), el('span', { text: T('nodes.hudStyles.newFromBase') }));
    const newBrandingBtn = el('button', { type: 'button', class: 'nv-btn nv-btn-sm' }, el('span', { text: T('nodes.hudStyles.newFromBranding') }));
    const newBriefingBtn = el('button', { type: 'button', class: 'nv-btn nv-btn-sm' }, ui.icon('sparkle', 13), el('span', { text: T('nodes.hudStyles.newFromBriefing') }));
    newBriefingBtn.hidden = true; // until the server offers it (briefing.available)
    const items = el('div', { class: 'nv-hs-items' });
    const listCol = el('nav', { class: 'nv-hs-list', 'aria-label': T('nodes.hudStyles.list') }, el('div', { class: 'nv-hs-new' }, newBaseBtn, newBrandingBtn, newBriefingBtn), items);

    const formCol = el('section', { class: 'nv-hs-form', 'aria-label': T('nodes.hudStyles.form') });

    const stage = el('div', { class: 'nv-hs-stage' });
    const timeId = 'nv-hs-time';
    const timeInput = el('input', { type: 'range', class: 'nv-range', id: timeId, min: '0', max: String(PREVIEW_SECONDS), step: '0.1' });
    timeInput.value = String(previewTime);
    const timeValue = el('span', { class: 'nv-slider-value' });
    const refreshBtn = el('button', { type: 'button', class: 'nv-btn nv-btn-sm' }, ui.icon('refresh', 13), el('span', { text: T('nodes.hudStyles.preview.refresh') }));
    const previewStatus = el('div', { class: 'nv-hs-preview-status', role: 'status', 'aria-live': 'polite' });
    const previewCol = el(
      'section',
      { class: 'nv-hs-preview', 'aria-label': T('nodes.hudStyles.preview.title') },
      el('div', { class: 'nv-hs-preview-head' }, el('h3', { class: 'nv-hs-section-title', text: T('nodes.hudStyles.preview.title') }), el('span', { class: 'nv-hs-free', text: T('nodes.hudStyles.preview.free') })),
      stage,
      el('div', { class: 'nv-hs-time' }, el('label', { class: 'nv-field-label', for: timeId, text: T('nodes.hudStyles.preview.time') }), el('div', { class: 'nv-slider' }, timeInput, timeValue)),
      el('div', { class: 'nv-hs-preview-actions' }, refreshBtn, previewStatus),
      el('p', { class: 'nv-field-hint', text: T('nodes.hudStyles.preview.hint') })
    );

    const footStatus = el('div', { class: 'nv-hs-foot-status', role: 'status', 'aria-live': 'polite' });
    const cancelBtn = el('button', { type: 'button', class: 'nv-btn', text: T('nodes.common.close') });
    const saveBtn = el('button', { type: 'button', class: 'nv-btn nv-btn-primary', text: T('nodes.common.save') });
    const useBtn = el('button', { type: 'button', class: 'nv-btn', text: T('nodes.hudStyles.use') });
    useBtn.hidden = typeof options.onUse !== 'function';
    const foot = el('footer', { class: 'nv-hs-foot' }, footStatus, cancelBtn, useBtn, saveBtn);

    panel.append(head, el('div', { class: 'nv-hs-body' }, listCol, formCol, previewCol), foot);
    backdrop.append(panel);

    /* --- state --- */

    const currentPayload = () => payloadOf(draft, builtin);
    const isDirty = () => Boolean(draft && editable && (draft.id ? JSON.stringify(currentPayload()) !== savedJson : touched));

    function updateFoot() {
      const dirty = isDirty();
      saveBtn.disabled = saving || !draft || !editable || (!dirty && Boolean(draft.id));
      useBtn.disabled = saving || !draft;
      footStatus.textContent = !draft ? '' : saving ? T('nodes.hudStyles.status.saving') : !editable ? T(viewsBuiltin ? 'nodes.hudStyles.status.builtin' : 'nodes.hudStyles.status.readonly') : dirty ? T('nodes.hudStyles.status.dirty') : draft.id ? T('nodes.hudStyles.status.saved') : T('nodes.hudStyles.status.new');
    }

    // Every change of the form ends here: the buttons follow and the preview is drawn again a moment later.
    function changed() {
      touched = true;
      updateFoot();
      schedulePreview();
    }

    function show(next) {
      draft = next.draft;
      builtin = next.builtin;
      editable = Boolean(next.editable);
      viewsBuiltin = Boolean(next.viewsBuiltin);
      touched = Boolean(next.touched);
      notices = next.notices || [];
      savedJson = draft.id ? JSON.stringify(currentPayload()) : '';
      renderList();
      renderForm();
      updateFoot();
      refreshPreview();
    }

    /* --- list --- */

    function listItem(entry, { own }) {
      const isActive = Boolean(draft) && (own ? draft.id === entry.id : viewsBuiltin && builtin && builtin.id === entry.id);
      const swatch = el('span', { class: 'nv-hs-swatch', 'aria-hidden': 'true' });
      if (HEX.test(String(entry.accent))) swatch.style.background = entry.accent;
      const base = own ? builtinOf(entry.base) : null;
      let sub = own ? (base ? base.label : String(entry.base || '')) : T('nodes.hudStyles.builtinOne');
      if (own && !entry.owner) sub = T('nodes.hudStyles.shared', { base: sub });
      else if (own && entry.editable === false) sub = T('nodes.hudStyles.ownedBy', { owner: entry.owner, base: sub });
      const button = el(
        'button',
        { type: 'button', class: `nv-hs-item${isActive ? ' is-active' : ''}`, 'aria-current': isActive ? 'true' : null, dataset: { style: entry.id } },
        swatch,
        el('span', { class: 'nv-hs-item-text' }, el('span', { class: 'nv-hs-item-name', text: entry.label || entry.id }), el('span', { class: 'nv-hs-item-sub', text: sub })),
        own && entry.editable === false ? el('span', { class: 'nv-hs-item-lock', title: T('nodes.hudStyles.status.readonly') }, ui.icon('eye', 13)) : null
      );
      button.addEventListener('click', () => (own ? selectStyle(entry.id) : selectBuiltin(entry.id)));
      return button;
    }

    function renderList() {
      clear(items);
      items.append(el('div', { class: 'nv-hs-group', text: T('nodes.hudStyles.own') }));
      if (draft && !draft.id && !viewsBuiltin) {
        const fresh = el('button', { type: 'button', class: 'nv-hs-item is-active is-new', 'aria-current': 'true' }, el('span', { class: 'nv-hs-swatch', 'aria-hidden': 'true' }), el('span', { class: 'nv-hs-item-text' }, el('span', { class: 'nv-hs-item-name', text: draft.label || T('nodes.hudStyles.unnamed') }), el('span', { class: 'nv-hs-item-sub', text: T('nodes.hudStyles.status.new') })));
        items.append(fresh);
      }
      if (catalog.styles.length) for (const style of catalog.styles) items.append(listItem(style, { own: true }));
      else if (!draft || draft.id || viewsBuiltin) items.append(el('p', { class: 'nv-hs-empty', text: T('nodes.hudStyles.ownEmpty') }));
      items.append(el('div', { class: 'nv-hs-group', text: T('nodes.hudStyles.builtin') }));
      for (const item of catalog.builtins) items.append(listItem(item, { own: false }));
      newBriefingBtn.hidden = !catalog.briefing;
    }

    /* --- form helpers --- */

    function section(title, ...children) {
      return el('section', { class: 'nv-hs-section' }, el('h3', { class: 'nv-hs-section-title', text: title }), ...children);
    }

    function details(key, title, ...children) {
      const node = el('details', { class: 'nv-hs-details' }, el('summary', { class: 'nv-hs-summary', text: title }), el('div', { class: 'nv-hs-details-body' }, ...children));
      node.open = openDetails.has(key);
      node.addEventListener('toggle', () => (node.open ? openDetails.add(key) : openDetails.delete(key)));
      node.dataset.key = key;
      return node;
    }

    // A labelled field with a place for the message of the server. `input`: the control the label names (given: an input,
    // a select, a textarea or a button; left out: a group of controls, named through aria-labelledby).
    function field(key, label, control, { input, hint, tools, inline, wide } = {}) {
      const id = `nv-hs-f${(fieldSeq += 1)}`;
      const labelEl = input ? el('label', { class: 'nv-field-label', for: id, text: label }) : el('span', { class: 'nv-field-label', id: `${id}-label`, text: label });
      if (input) input.id = id;
      else {
        control.setAttribute('role', 'group');
        control.setAttribute('aria-labelledby', `${id}-label`);
      }
      const error = el('div', { class: 'nv-field-error', id: `${id}-error`, role: 'alert' });
      error.hidden = true;
      const wrap = el('div', { class: `nv-field nv-hs-field${inline ? ' is-inline' : ''}${wide ? ' is-wide' : ''}` }, tools ? el('div', { class: 'nv-field-head' }, labelEl, tools) : labelEl, control, hint ? el('div', { class: 'nv-field-hint', text: hint }) : null, error);
      fields.set(key, { wrap, input: input || null, error, errorId: `${id}-error` });
      return wrap;
    }

    function setError(key, message) {
      const entry = fields.get(key);
      if (!entry) return false;
      entry.error.textContent = message;
      entry.error.hidden = false;
      entry.wrap.classList.add('has-error');
      if (entry.input) {
        entry.input.setAttribute('aria-invalid', 'true');
        entry.input.setAttribute('aria-describedby', entry.errorId);
      }
      if (entry.details) {
        entry.details.open = true;
        openDetails.add(entry.details.dataset.key);
      }
      return true;
    }

    function clearError(key) {
      const entry = fields.get(key);
      if (!entry || entry.error.hidden) return;
      entry.error.textContent = '';
      entry.error.hidden = true;
      entry.wrap.classList.remove('has-error');
      if (entry.input) {
        entry.input.removeAttribute('aria-invalid');
        entry.input.removeAttribute('aria-describedby');
      }
    }

    let banner = null;
    function setBanner(message) {
      if (!banner) return;
      banner.textContent = message || '';
      banner.hidden = !message;
    }

    function clearErrors() {
      for (const key of fields.keys()) clearError(key);
      setBanner('');
    }

    // The messages of a refused style go to their fields; what names no field stands above the form.
    function showServerError(error, fallbackKey) {
      const messages = error && error.status === 400 && error.errors && error.errors.length ? error.errors.map(cleanMessage) : [];
      const rest = [];
      let first = null;
      for (const message of messages) {
        const key = fieldOfMessage(message) || fallbackKey;
        if (key && setError(key, message)) first = first || key;
        else rest.push(message);
      }
      if (!messages.length) {
        const text = errorText(error);
        if (!(fallbackKey && setError(fallbackKey, text))) rest.push(text);
        else first = fallbackKey;
      }
      setBanner(rest.join(' '));
      const target = first && fields.get(first);
      if (target && target.input) target.input.focus();
      else if (rest.length && banner) banner.focus();
    }

    function textInput(value, onInput, attrs = {}) {
      const input = el('input', { type: 'text', class: 'nv-input', ...attrs });
      input.value = value;
      input.addEventListener('input', () => onInput(input.value));
      return input;
    }

    function colorControl(value, onInput, pickerLabel) {
      const picker = el('input', { type: 'color', class: 'nv-color-picker', 'aria-label': pickerLabel });
      const hex = el('input', { type: 'text', class: 'nv-input nv-color-hex', maxlength: '7', spellcheck: 'false', autocomplete: 'off' });
      const paint = (color) => {
        hex.value = color;
        picker.value = HEX.test(color) ? expandHex(color) : '#000000';
      };
      paint(String(value || ''));
      picker.addEventListener('input', () => {
        hex.value = picker.value.toUpperCase();
        onInput(hex.value);
      });
      hex.addEventListener('input', () => {
        const text = hex.value.trim();
        if (HEX.test(text)) picker.value = expandHex(text);
        onInput(text);
      });
      return { el: el('div', { class: 'nv-color' }, picker, hex), hex, set: paint };
    }

    function switchControl(value, onChange) {
      const button = el('button', { type: 'button', class: `nv-switch${value ? ' is-on' : ''}`, role: 'switch', 'aria-checked': value ? 'true' : 'false' }, el('span', { class: 'nv-switch-knob' }));
      button.addEventListener('click', () => {
        const next = button.getAttribute('aria-checked') !== 'true';
        button.setAttribute('aria-checked', next ? 'true' : 'false');
        button.classList.toggle('is-on', next);
        onChange(next);
      });
      return button;
    }

    function selectControl(entries, value, onChange) {
      const select = el('select', { class: 'nv-input nv-select' });
      for (const [optionValue, label] of entries) {
        const option = el('option', { value: optionValue, text: label });
        if (String(optionValue) === String(value)) option.selected = true;
        select.append(option);
      }
      select.value = String(value);
      if (onChange) select.addEventListener('change', () => onChange(select.value));
      return select;
    }

    // One token of the base: its value, or what this style puts in its place. "Reset" goes back to the base.
    function tokenField(token, asColor) {
      const key = `var:${token.name}`;
      const standard = token.value === undefined || token.value === null ? '' : String(token.value);
      const reset = el('button', { type: 'button', class: 'nv-field-action', title: T('nodes.hudStyles.resetTitle', { name: token.name }), 'aria-label': T('nodes.hudStyles.resetTitle', { name: token.name }) }, el('span', { text: T('nodes.hudStyles.reset') }));
      let control = null;
      const apply = (text) => {
        const value = String(text).trim();
        if (!value || value === standard) delete draft.vars[token.name];
        else draft.vars[token.name] = value;
        reset.hidden = !(token.name in draft.vars);
        clearError(key);
        changed();
      };
      const current = token.name in draft.vars ? String(draft.vars[token.name]) : standard;
      let input;
      if (asColor) {
        control = colorControl(current, apply, T('nodes.hudStyles.colorPicker', { name: token.name }));
        input = control.hex;
      } else {
        input = textInput(current, apply, { spellcheck: 'false', autocomplete: 'off', placeholder: standard });
        input.classList.add('nv-hs-mono');
      }
      reset.hidden = !(token.name in draft.vars);
      reset.addEventListener('click', () => {
        delete draft.vars[token.name];
        if (control) control.set(standard);
        else input.value = standard;
        reset.hidden = true;
        clearError(key);
        changed();
        input.focus();
      });
      return field(key, token.name, control ? control.el : input, { input, tools: reset });
    }

    const assetUrl = (ref) => rel(ref.branding ? `/api/brandings/${enc(ref.branding)}/assets/${enc(ref.file)}` : `/api/hud-styles/${enc(draft.id)}/assets/${enc(ref.file)}`);

    // A file of the style (a font, the logo): upload, take one of a branding, or remove it.
    function assetRow({ key, kind, ref, accept, emptyText, onSet, onRemove }) {
      const file = el('input', { type: 'file', class: 'nv-hs-file', accept, tabindex: '-1', 'aria-hidden': 'true' });
      file.hidden = true;
      const info = el('div', { class: 'nv-hs-asset-info' });
      if (ref && kind === 'logo' && (ref.branding || draft.id)) info.append(el('img', { class: 'nv-hs-logo-thumb', src: assetUrl(ref), alt: '' }));
      info.append(el('span', { class: `nv-hs-asset-name${ref ? '' : ' is-empty'}`, text: ref ? ref.family || ref.file : emptyText }));
      if (ref && ref.branding) info.append(el('span', { class: 'nv-hs-asset-origin', text: T('nodes.hudStyles.fromBranding', { name: ref.branding }) }));
      const upload = el('button', { type: 'button', class: 'nv-btn nv-btn-sm' }, ui.icon('upload', 13), el('span', { text: T('nodes.hudStyles.upload') }));
      const branding = el('button', { type: 'button', class: 'nv-btn nv-btn-sm', text: T('nodes.hudStyles.pickBranding') });
      const remove = el('button', { type: 'button', class: 'nv-btn nv-btn-sm nv-btn-danger-ghost', text: T('nodes.hudStyles.remove') });
      remove.hidden = !ref;
      upload.addEventListener('click', () => file.click());
      file.addEventListener('change', async () => {
        const chosen = file.files && file.files[0];
        file.value = '';
        if (!chosen) return;
        clearError(key);
        if (!(kind === 'font' ? FONT_FILE : LOGO_FILE).test(chosen.name || '')) {
          setError(key, T(kind === 'font' ? 'nodes.hudStyles.error.fontType' : 'nodes.hudStyles.error.logoType'));
          return;
        }
        try {
          // a new style is stored first: a file belongs to a stored style
          if (!draft.id && !(await save())) return;
          const answer = await uploadAsset(draft.id, chosen, kind);
          onSet({ file: answer.file });
          changed();
          renderForm();
        } catch (error) {
          showServerError(error, key);
        }
      });
      branding.addEventListener('click', async () => {
        const picked = await pickFromBranding(kind);
        if (!picked) return;
        onSet(picked);
        changed();
        renderForm();
      });
      remove.addEventListener('click', () => {
        onRemove();
        changed();
        renderForm();
      });
      return el('div', { class: 'nv-hs-asset' }, info, el('div', { class: 'nv-hs-asset-actions' }, upload, branding, remove, file));
    }

    /* --- form --- */

    function renderForm() {
      const scroll = formCol.scrollTop;
      fields = new Map();
      banner = null;
      clear(formCol);
      if (!draft) {
        formCol.append(el('p', { class: 'nv-hs-empty', text: T('nodes.hudStyles.loading') }));
        return;
      }

      // head: name of the style and what can be done with it as a whole
      const duplicateBtn = el('button', { type: 'button', class: 'nv-btn nv-btn-sm' }, ui.icon('duplicate', 13), el('span', { text: T(viewsBuiltin ? 'nodes.hudStyles.newFromThis' : 'nodes.action.duplicate') }));
      duplicateBtn.hidden = !viewsBuiltin && !draft.id;
      duplicateBtn.addEventListener('click', () => (viewsBuiltin ? newFromBase(builtin.id) : duplicateStyle()));
      const deleteBtn = el('button', { type: 'button', class: 'nv-btn nv-btn-sm nv-btn-danger-ghost' }, ui.icon('trash', 13), el('span', { text: T('nodes.action.delete') }));
      deleteBtn.hidden = !editable || !draft.id;
      deleteBtn.addEventListener('click', deleteStyle);
      const heading = el('h3', { class: 'nv-hs-form-title', text: draft.label || T('nodes.hudStyles.unnamed') });
      formCol.append(el('div', { class: 'nv-hs-form-head' }, heading, el('div', { class: 'nv-hs-form-tools' }, duplicateBtn, deleteBtn)));

      if (!editable) formCol.append(el('p', { class: 'nv-hs-notice', text: T(viewsBuiltin ? 'nodes.hudStyles.builtinNote' : 'nodes.hudStyles.readonlyNote') }));
      for (const notice of notices) formCol.append(el('p', { class: `nv-hs-notice${notice.warn ? ' is-warn' : ''}`, text: notice.text }));
      banner = el('div', { class: 'nv-hs-banner', role: 'alert', tabindex: '-1' });
      banner.hidden = true;
      formCol.append(banner);

      const body = el('fieldset', { class: 'nv-hs-fieldset' });
      body.disabled = !editable;

      // basics
      const nameInput = textInput(draft.label, (value) => {
        draft.label = value;
        heading.textContent = value || T('nodes.hudStyles.unnamed');
        clearError('label');
        changed();
      }, { maxlength: '48', autocomplete: 'off' });
      const baseSelect = selectControl(catalog.builtins.map((item) => [item.id, item.label]), draft.base, null);
      baseSelect.disabled = true; // the base is chosen when the style is made
      const accent = colorControl(draft.accent, (value) => {
        draft.accent = value;
        clearError('accent');
        changed();
      }, T('nodes.hudStyles.colorPicker', { name: T('nodes.hudStyles.accent') }));
      body.append(
        section(
          T('nodes.hudStyles.basics'),
          el(
            'div',
            { class: 'nv-hs-grid' },
            field('label', T('nodes.hudStyles.name'), nameInput, { input: nameInput }),
            field('base', T('nodes.hudStyles.base'), baseSelect, { input: baseSelect, hint: T('nodes.hudStyles.baseHint') }),
            field('accent', T('nodes.hudStyles.accent'), accent.el, { input: accent.hex })
          )
        )
      );

      // colours: the hex tokens of the base as pickers, everything else below "all tokens"
      const hexTokens = builtin.tokens.filter((token) => typeof token.value === 'string' && HEX.test(token.value));
      const shown = hexTokens.slice(0, VISIBLE_COLORS);
      const others = builtin.tokens.filter((token) => !shown.includes(token));
      const colours = section(T('nodes.hudStyles.colors'));
      if (shown.length) colours.append(el('div', { class: 'nv-hs-grid' }, ...shown.map((token) => tokenField(token, true))));
      else colours.append(el('p', { class: 'nv-field-hint', text: T('nodes.hudStyles.colorsNone') }));
      if (others.length) {
        const all = details('tokens', T('nodes.hudStyles.allTokens', { count: others.length }), el('p', { class: 'nv-field-hint', text: T('nodes.hudStyles.allTokensHint') }), el('div', { class: 'nv-hs-grid' }, ...others.map((token) => tokenField(token, typeof token.value === 'string' && HEX.test(token.value)))));
        for (const token of others) fields.get(`var:${token.name}`).details = all;
        colours.append(all);
      }
      body.append(colours);

      // fonts
      const fontSection = section(T('nodes.hudStyles.fonts'), el('p', { class: 'nv-field-hint', text: T('nodes.hudStyles.fontsHint') }));
      for (const role of FONT_ROLES) {
        const key = `font:${role}`;
        fontSection.append(
          field(
            key,
            T(role === 'display' ? 'nodes.hudStyles.fontDisplay' : 'nodes.hudStyles.fontText'),
            assetRow({
              key,
              kind: 'font',
              ref: draft.fonts[role],
              accept: '.ttf,.otf',
              emptyText: T('nodes.hudStyles.fontDefault'),
              onSet: (ref) => {
                draft.fonts[role] = ref;
              },
              onRemove: () => {
                delete draft.fonts[role];
              }
            })
          )
        );
      }
      const fontError = el('div', { class: 'nv-field-error', role: 'alert' });
      fontError.hidden = true;
      fontSection.append(fontError);
      fields.set('fonts', { wrap: fontSection, input: null, error: fontError });
      body.append(fontSection);

      // logo
      const corners = el('div', { class: 'nv-hs-corners', role: 'radiogroup', 'aria-label': T('nodes.hudStyles.logoPosition') });
      const cornerButtons = POSITIONS.map((position) => {
        const button = el('button', { type: 'button', class: `nv-hs-corner is-${position}`, role: 'radio', title: T(`nodes.hudStyles.position.${position}`), 'aria-label': T(`nodes.hudStyles.position.${position}`) }, el('span', { class: 'nv-hs-corner-dot', 'aria-hidden': 'true' }));
        button.addEventListener('click', () => {
          if (!draft.logo) return;
          draft.logo.position = position;
          paintCorners();
          changed();
        });
        corners.append(button);
        return [position, button];
      });
      function paintCorners() {
        for (const [position, button] of cornerButtons) {
          const on = Boolean(draft.logo) && draft.logo.position === position;
          button.setAttribute('aria-checked', on ? 'true' : 'false');
          button.classList.toggle('is-on', on);
          button.disabled = !draft.logo;
        }
      }
      paintCorners();
      body.append(
        section(
          T('nodes.hudStyles.logo'),
          field(
            'logo',
            T('nodes.hudStyles.logoFile'),
            assetRow({
              key: 'logo',
              kind: 'logo',
              ref: draft.logo,
              accept: '.png,.jpg,.jpeg,.webp',
              emptyText: T('nodes.hudStyles.logoNone'),
              onSet: (ref) => {
                draft.logo = { ...ref, position: (draft.logo && draft.logo.position) || 'tr' };
              },
              onRemove: () => {
                draft.logo = null;
              }
            }),
            { hint: T('nodes.hudStyles.logoHint') }
          ),
          field('logo:position', T('nodes.hudStyles.logoPosition'), corners)
        )
      );

      // film look
      const glitches = builtin.glitches.includes(draft.post.glitch) ? builtin.glitches : [draft.post.glitch, ...builtin.glitches];
      const glitchSelect = selectControl(glitches.map((name) => [name, T(`nodes.hudStyles.glitch.${name}`) === `nodes.hudStyles.glitch.${name}` ? name : T(`nodes.hudStyles.glitch.${name}`)]), draft.post.glitch, (value) => {
        draft.post.glitch = value;
        clearError('post:glitch');
        changed();
      });
      const grainValue = el('span', { class: 'nv-slider-value', text: draft.post.grain.toFixed(2) });
      const grainInput = el('input', { type: 'range', class: 'nv-range', min: '0', max: '2', step: '0.05' });
      grainInput.value = String(draft.post.grain);
      grainInput.addEventListener('input', () => {
        draft.post.grain = Math.min(2, Math.max(0, Number(grainInput.value) || 0));
        grainValue.textContent = draft.post.grain.toFixed(2);
        clearError('post:grain');
        changed();
      });
      const vignette = switchControl(draft.post.vignette, (value) => {
        draft.post.vignette = value;
        changed();
      });
      const bloom = switchControl(draft.post.bloom, (value) => {
        draft.post.bloom = value;
        changed();
      });
      body.append(
        section(
          T('nodes.hudStyles.look'),
          el(
            'div',
            { class: 'nv-hs-grid' },
            field('post:glitch', T('nodes.hudStyles.glitch'), glitchSelect, { input: glitchSelect }),
            field('post:grain', T('nodes.hudStyles.grain'), el('div', { class: 'nv-slider' }, grainInput, grainValue), { input: grainInput }),
            field('post:vignette', T('nodes.hudStyles.vignette'), vignette, { input: vignette, inline: true }),
            field('post:bloom', T('nodes.hudStyles.bloom'), bloom, { input: bloom, inline: true })
          )
        )
      );

      // texts: the slots of the base and the ones every style has
      const slotNames = [...Object.keys(builtin.slots), ...EXTRA_SLOTS.filter((name) => !(name in builtin.slots))];
      const slotField = (name) => {
        const key = `slot:${name}`;
        const standard = name in builtin.slots ? String(builtin.slots[name]) : '';
        const labelKey = `nodes.hudStyles.slot.${name}`;
        const input = textInput(draft.slots[name] || '', (value) => {
          if (value.trim()) draft.slots[name] = value;
          else delete draft.slots[name];
          clearError(key);
          changed();
        }, { maxlength: '64', placeholder: standard || T('nodes.hudStyles.slotAuto') });
        return field(key, T(labelKey) === labelKey ? name : T(labelKey), input, { input });
      };
      const headlines = el('textarea', { class: 'nv-input nv-textarea', rows: '3', placeholder: T('nodes.hudStyles.headlinesPlaceholder') });
      headlines.value = draft.slots.headlines || '';
      headlines.addEventListener('input', () => {
        if (headlines.value.trim()) draft.slots.headlines = headlines.value;
        else delete draft.slots.headlines;
        clearError('slot:headlines');
        changed();
      });
      body.append(
        section(
          T('nodes.hudStyles.texts'),
          el('p', { class: 'nv-field-hint', text: T('nodes.hudStyles.textsHint') }),
          el('div', { class: 'nv-hs-grid' }, ...slotNames.map(slotField)),
          field('slot:headlines', T('nodes.hudStyles.slot.headlines'), headlines, { input: headlines, hint: T('nodes.hudStyles.headlinesHint') })
        )
      );

      // advanced: code
      const css = el('textarea', { class: 'nv-input nv-textarea is-code nv-hs-code', rows: '8', spellcheck: 'false', autocomplete: 'off' });
      css.value = draft.extraCss;
      css.addEventListener('input', () => {
        draft.extraCss = css.value;
        clearError('extraCss');
        changed();
      });
      const advanced = details('advanced', T('nodes.hudStyles.advanced'), el('p', { class: 'nv-hs-notice', text: T('nodes.hudStyles.advancedRules') }), field('extraCss', T('nodes.hudStyles.extraCss'), css, { input: css, hint: T('nodes.hudStyles.extraCssHint') }));
      fields.get('extraCss').details = advanced;
      if (builtin.hasFrame) {
        const html = el('textarea', { class: 'nv-input nv-textarea is-code nv-hs-code', rows: '8', spellcheck: 'false', autocomplete: 'off' });
        html.value = draft.frameHtml;
        html.addEventListener('input', () => {
          draft.frameHtml = html.value;
          clearError('frameHtml');
          changed();
        });
        advanced.querySelector('.nv-hs-details-body').append(field('frameHtml', T('nodes.hudStyles.frameHtml'), html, { input: html, hint: T('nodes.hudStyles.frameHtmlHint') }));
        fields.get('frameHtml').details = advanced;
      }
      body.append(advanced);

      formCol.append(body);
      formCol.scrollTop = scroll;
    }

    /* --- choosing in small dialogs --- */

    async function chooseBase(title, message) {
      const select = selectControl(catalog.builtins.map((item) => [item.id, item.label]), (builtin && builtin.id) || (catalog.builtins[0] && catalog.builtins[0].id) || '');
      select.setAttribute('aria-label', T('nodes.hudStyles.base'));
      const ok = await modal(() =>
        ui.dialog({
          title,
          message,
          body: el('div', { class: 'nv-dialog-field' }, el('label', { class: 'nv-field-label', text: T('nodes.hudStyles.base') }), select),
          buttons: [
            { label: T('nodes.common.cancel'), value: false, cancel: true },
            { label: T('nodes.hudStyles.create'), value: true, primary: true }
          ]
        })
      );
      return ok ? select.value : null;
    }

    // A font (TTF/OTF) or a logo (PNG/JPEG/WebP) of a branding: { branding, file, family? } or null.
    async function pickFromBranding(kind) {
      let list;
      try {
        list = (await call('GET', '/api/brandings')).brandings || [];
      } catch (error) {
        ui.toast(errorText(error), { kind: 'error' });
        return null;
      }
      if (!list.length) {
        ui.toast(T('nodes.hudStyles.noBrandings'), { kind: 'warn' });
        return null;
      }
      const brandSelect = selectControl(list.map((item) => [item.id, item.name || item.id]), list[0].id);
      brandSelect.setAttribute('aria-label', T('nodes.hudStyles.branding'));
      const fileSelect = el('select', { class: 'nv-input nv-select', 'aria-label': T(kind === 'font' ? 'nodes.hudStyles.brandingFont' : 'nodes.hudStyles.brandingLogo') });
      const note = el('div', { class: 'nv-field-hint' });
      let found = [];
      let fillSeq = 0;
      const fill = async () => {
        const token = (fillSeq += 1);
        const item = list.find((entry) => entry.id === brandSelect.value);
        let next = [];
        if (kind === 'font') {
          next = ((item && item.fonts) || []).filter((font) => FONT_FILE.test(font.file || '')).map((font) => ({ file: baseName(font.file), family: font.family || '', label: font.family ? `${font.family} (${baseName(font.file)})` : baseName(font.file) }));
        } else {
          try {
            const full = await call('GET', `/api/brandings/${enc(brandSelect.value)}`);
            next = (full.logos || []).filter((logo) => LOGO_FILE.test(logo.file || '')).map((logo) => ({ file: baseName(logo.file), label: logo.variant ? `${logo.variant} (${baseName(logo.file)})` : baseName(logo.file) }));
          } catch (_) {
            next = [];
          }
        }
        if (token !== fillSeq) return;
        found = next;
        clear(fileSelect);
        for (const entry of found) fileSelect.append(el('option', { value: entry.file, text: entry.label }));
        fileSelect.value = found.length ? found[0].file : '';
        fileSelect.disabled = !found.length;
        note.textContent = found.length ? '' : T(kind === 'font' ? 'nodes.hudStyles.noBrandingFonts' : 'nodes.hudStyles.noBrandingLogos');
      };
      brandSelect.addEventListener('change', fill);
      fill();
      const ok = await modal(() =>
        ui.dialog({
          title: T(kind === 'font' ? 'nodes.hudStyles.brandingFont' : 'nodes.hudStyles.brandingLogo'),
          body: el('div', { class: 'nv-hs-pick' }, el('div', { class: 'nv-dialog-field' }, el('label', { class: 'nv-field-label', text: T('nodes.hudStyles.branding') }), brandSelect), el('div', { class: 'nv-dialog-field' }, el('label', { class: 'nv-field-label', text: T('nodes.hudStyles.file') }), fileSelect, note)),
          buttons: [
            { label: T('nodes.common.cancel'), value: false, cancel: true },
            { label: T('nodes.hudStyles.apply'), value: true, primary: true, onClick: () => Boolean(fileSelect.value) }
          ]
        })
      );
      const entry = ok ? found.find((item) => item.file === fileSelect.value) : null;
      return entry ? { branding: brandSelect.value, file: entry.file, ...(entry.family ? { family: entry.family } : {}) } : null;
    }

    /* --- actions --- */

    // Leaving the style in the form: with changes the person decides (keep editing, discard, save). true: go on.
    async function leaveOk() {
      if (!isDirty()) return true;
      const choice = await modal(() =>
        ui.dialog({
          title: T('nodes.hudStyles.unsaved.title'),
          message: T('nodes.hudStyles.unsaved.message', { name: draft.label || T('nodes.hudStyles.unnamed') }),
          buttons: [
            { label: T('nodes.hudStyles.unsaved.keep'), value: 'keep', cancel: true },
            { label: T('nodes.hudStyles.unsaved.discard'), value: 'discard', danger: true },
            { label: T('nodes.common.save'), value: 'save', primary: true }
          ]
        })
      );
      if (choice === 'save') return Boolean(await save());
      return choice === 'discard';
    }

    async function loadCatalog() {
      catalog = normalizeCatalog(await call('GET', '/api/hud-styles'));
    }

    // The lists of the nodes ("Style" of the planner and of the renderer) read the styles again.
    function refreshNodeOptions() {
      if (!ui.refreshOptions || !ui.optionsFor) return;
      ui.refreshOptions(OPTIONS_SOURCE);
      ui.optionsFor({ optionsSource: OPTIONS_SOURCE });
    }

    function selectBuiltin(id, { ask = true } = {}) {
      const item = builtinOf(id);
      if (!item) return Promise.resolve(false);
      return (ask ? leaveOk() : Promise.resolve(true)).then((ok) => {
        if (!ok || closed) return false;
        show({ draft: draftFromBase(item, item.label), builtin: item, editable: false, viewsBuiltin: true });
        return true;
      });
    }

    async function selectStyle(id, { ask = true } = {}) {
      if (ask && !(await leaveOk())) return false;
      try {
        const answer = await call('GET', `/api/hud-styles/${enc(id)}`);
        const style = answer && answer.style ? answer.style : answer;
        const item = builtinOf(style.base);
        if (!item) throw new Error(T('nodes.hudStyles.error.base', { base: String(style.base) }));
        const listed = catalog.styles.find((entry) => entry.id === id);
        const canEdit = answer.editable !== undefined ? answer.editable : style.editable !== undefined ? style.editable : listed ? listed.editable : true;
        if (closed) return false;
        show({ draft: draftFromStyle({ ...style, id }, item), builtin: item, editable: Boolean(canEdit) });
        return true;
      } catch (error) {
        ui.toast(errorText(error, id), { kind: 'error' });
        return false;
      }
    }

    async function newFromBase(preset) {
      if (!(await leaveOk())) return;
      const id = preset || (await chooseBase(T('nodes.hudStyles.newFromBase'), T('nodes.hudStyles.newFromBaseHint')));
      const item = id ? builtinOf(id) : null;
      if (!item || closed) return;
      show({ draft: draftFromBase(item, T('nodes.hudStyles.newName', { base: item.label })), builtin: item, editable: true });
      const name = fields.get('label');
      if (name && name.input) {
        name.input.focus();
        if (name.input.select) name.input.select();
      }
    }

    // A row of a small dialog: a label that names its control, the control, a hint the control is described by.
    function dialogRow(label, control, { input, hint, extra } = {}) {
      const id = `nv-hs-d${(fieldSeq += 1)}`;
      const target = input || control;
      target.id = id;
      const hintEl = hint ? el('div', { class: 'nv-field-hint', id: `${id}-hint`, text: hint }) : null;
      if (hintEl) target.setAttribute('aria-describedby', `${id}-hint`);
      return el('div', { class: 'nv-dialog-field' }, el('label', { class: 'nv-field-label', for: id, text: label }), control, hintEl, extra || null);
    }

    function focusName() {
      const name = fields.get('label');
      if (!name || !name.input) return;
      name.input.focus();
      if (name.input.select) name.input.select();
    }

    // Colours, fonts and the logo of a branding as a proposal on a base. The server stores nothing; what it left out
    // (SVG, WOFF, a file that is too large) stands above the form as a warning.
    async function newFromBranding() {
      if (!(await leaveOk())) return;
      let list;
      try {
        list = (await call('GET', '/api/brandings')).brandings || [];
      } catch (error) {
        ui.toast(errorText(error), { kind: 'error' });
        return;
      }
      if (closed) return;
      if (!list.length) {
        ui.toast(T('nodes.hudStyles.noBrandings'), { kind: 'warn' });
        return;
      }
      const brandSelect = selectControl(list.map((item) => [item.id, item.name || item.id]), list[0].id);
      const baseSelect = selectControl(catalog.builtins.map((item) => [item.id, item.label]), builtinOf('news') ? 'news' : (catalog.builtins[0] && catalog.builtins[0].id) || '');
      const ok = await modal(() =>
        ui.dialog({
          title: T('nodes.hudStyles.newFromBranding'),
          message: T('nodes.hudStyles.newFromBrandingHint'),
          body: el('div', { class: 'nv-hs-pick' }, dialogRow(T('nodes.hudStyles.branding'), brandSelect), dialogRow(T('nodes.hudStyles.base'), baseSelect, { hint: T('nodes.hudStyles.baseHint') })),
          buttons: [
            { label: T('nodes.common.cancel'), value: false, cancel: true },
            { label: T('nodes.hudStyles.create'), value: true, primary: true }
          ]
        })
      );
      if (!ok || closed) return;
      const chosen = list.find((item) => item.id === brandSelect.value);
      try {
        footStatus.textContent = T('nodes.hudStyles.brandingWorking');
        const answer = await call('POST', '/api/hud-styles/from-branding', { branding: brandSelect.value, base: baseSelect.value });
        if (closed) return;
        if (!adoptGenerated(answer, baseSelect.value)) throw new Error(T('nodes.hudStyles.error.base', { base: String((answer && (answer.style || answer).base) || baseSelect.value) }));
        focusName();
      } catch (error) {
        if (closed) return;
        updateFoot();
        ui.toast(errorText(error, (chosen && chosen.name) || brandSelect.value), { kind: 'error' });
      }
    }

    // What the server says when a briefing cannot be estimated or drafted, in the language of the page.
    function briefingError(error) {
      const code = (error && error.code) || '';
      const status = error && error.status;
      const money = (value) => `${formatUsd(value)} USD`;
      if (code === 'HUD_STYLE_INVALID') return error.errors && error.errors.length ? error.errors.map(cleanMessage).join(' ') : cleanMessage(error.message || '');
      if (code === 'HUD_STYLE_BRIEFING_RATE_LIMIT' || status === 429) return T('nodes.hudStyles.briefing.error.rateLimit', { seconds: error.retryAfter || 60 });
      if (code === 'BUDGET_EXHAUSTED' || code === 'BUDGET_EXCEEDED') return T('nodes.run.budget.exhausted');
      if (code === 'BUDGET_INSUFFICIENT' && typeof error.estimateUsd === 'number' && typeof error.remainingUsd === 'number') return T('nodes.hudStyles.briefing.error.budgetInsufficient', { estimate: money(error.estimateUsd), remaining: money(error.remainingUsd) });
      if (code.startsWith('BUDGET_') || status === 402) return T('nodes.hudStyles.briefing.error.budget');
      if (code === 'HUD_STYLE_BRIEFING_UNAVAILABLE' || status === 503) return T('nodes.hudStyles.briefing.error.unavailable');
      if (code === 'HUD_STYLE_FORBIDDEN' || status === 403) return T('nodes.hudStyles.briefing.error.forbidden');
      if (code === 'LOGIN_UNCONFIRMED' || status === 401) return T('nodes.hudStyles.briefing.error.login');
      if (status === 413) return T('nodes.hudStyles.briefing.error.imageSize');
      if (!status) return T('nodes.hudStyles.briefing.error.network');
      return T('nodes.hudStyles.briefing.error.failed', { error: status === 500 ? `HTTP ${status}` : cleanMessage((error && error.message) || `HTTP ${status}`) });
    }

    // "From briefing": a language model (with a draft of Juice before it, where the person has it) writes a style from a
    // text and an optional reference picture. It costs money, so the order is fixed: estimate, read the amount, then
    // "Draft (about X USD)" sends exactly that amount as maxUsd. Whatever changes the amount (length of the text, model,
    // Juice) throws the estimate away. The request can be stopped; the result is a style in the form, not stored yet.
    async function newFromBriefing() {
      if (!catalog.briefing || !(await leaveOk()) || closed) return;
      const lengthOf = (value) => Array.from(String(value || '').trim()).length;
      let estimate = null; // { usd, juice, brain, key }
      let stale = false; // an estimate was thrown away by a change
      let image = null; // { name, dataUrl }
      let imageSeq = 0;
      let busy = ''; // '' | 'estimate' | 'draft'
      let controller = null;
      let ticker = null;
      let startedAt = 0;
      let gone = false; // the dialog is closed
      let result = null;
      let finishDialog = null;
      let useJuice = catalog.juice;

      const text = el('textarea', { class: 'nv-input nv-textarea', rows: '6', placeholder: T('nodes.hudStyles.briefing.placeholder') });
      const counter = el('div', { class: 'nv-field-hint nv-hs-count' });
      const textError = el('div', { class: 'nv-field-error', role: 'alert' });
      textError.hidden = true;

      const file = el('input', { type: 'file', class: 'nv-hs-file', accept: 'image/png,image/jpeg,image/webp,.png,.jpg,.jpeg,.webp', tabindex: '-1', 'aria-hidden': 'true' });
      file.hidden = true;
      const pick = el('button', { type: 'button', class: 'nv-btn nv-btn-sm' }, ui.icon('upload', 13), el('span', { text: T('nodes.hudStyles.briefing.imagePick') }));
      const imageName = el('span', { class: 'nv-hs-asset-name is-empty', text: T('nodes.hudStyles.briefing.imageNone') });
      const dropImage_ = el('button', { type: 'button', class: 'nv-btn nv-btn-sm nv-btn-danger-ghost', text: T('nodes.hudStyles.remove') });
      dropImage_.hidden = true;
      const imageError = el('div', { class: 'nv-field-error', role: 'alert' });
      imageError.hidden = true;

      const baseSelect = selectControl([['auto', T('nodes.hudStyles.briefing.baseAuto')], ...catalog.builtins.map((item) => [item.id, item.label])], 'auto');
      const modelSelect = selectControl(catalog.models.map((model) => [model, model]), catalog.defaultModel, () => costChanged());
      const juice = switchControl(useJuice, (value) => {
        useJuice = value;
        costChanged();
      });
      juice.disabled = !catalog.juice;

      const cost = el('p', { class: 'nv-hs-cost', role: 'status', 'aria-live': 'polite' });
      const progressText = el('span');
      const progressTime = el('span', { class: 'nv-hs-progress-time', 'aria-hidden': 'true' });
      const progress = el('div', { class: 'nv-hs-progress', role: 'status', 'aria-live': 'polite' }, el('span', { class: 'nv-hs-spin', 'aria-hidden': 'true' }), progressText, progressTime);
      progress.hidden = true;
      const alert = el('div', { class: 'nv-hs-banner', role: 'alert', tabindex: '-1' });
      alert.hidden = true;

      const inputs = el(
        'fieldset',
        { class: 'nv-hs-fieldset nv-hs-brief' },
        dialogRow(T('nodes.hudStyles.briefing.text'), text, { extra: el('div', { class: 'nv-hs-brief-below' }, counter, textError) }),
        dialogRow(T('nodes.hudStyles.briefing.image'), el('div', { class: 'nv-hs-asset' }, el('div', { class: 'nv-hs-asset-info' }, imageName), el('div', { class: 'nv-hs-asset-actions' }, pick, dropImage_, file)), { input: pick, hint: T('nodes.hudStyles.briefing.imageHint'), extra: imageError }),
        el('div', { class: 'nv-hs-brief-grid' }, dialogRow(T('nodes.hudStyles.base'), baseSelect), dialogRow(T('nodes.hudStyles.briefing.model'), modelSelect)),
        dialogRow(T('nodes.hudStyles.briefing.juice'), el('div', { class: 'nv-hs-brief-switch' }, juice), { input: juice, hint: T(catalog.juice ? 'nodes.hudStyles.briefing.juiceHint' : 'nodes.hudStyles.briefing.juiceOff') })
      );
      // the counter describes the text field as well as its hint would
      counter.id = `${text.id}-count`;
      text.setAttribute('aria-describedby', counter.id);
      const body = el('div', { class: 'nv-hs-pick' }, inputs, el('div', { class: 'nv-hs-cost-box' }, cost, el('p', { class: 'nv-field-hint', text: T('nodes.hudStyles.briefing.estimateNote') })), progress, alert);

      let cancelBtn_ = null;
      let estimateBtn = null;
      let draftBtn = null;

      const costKey = () => `${lengthOf(text.value)}|${modelSelect.value}|${useJuice ? 1 : 0}`;
      const textValid = () => {
        const length = lengthOf(text.value);
        return length >= BRIEF_MIN && length <= BRIEF_MAX;
      };
      const setAlert = (message, focus) => {
        alert.textContent = message || '';
        alert.hidden = !message;
        if (message && focus) alert.focus();
      };
      const setFieldError = (node, control, message) => {
        node.textContent = message || '';
        node.hidden = !message;
        if (message) control.setAttribute('aria-invalid', 'true');
        else control.removeAttribute('aria-invalid');
      };

      function paintProgress() {
        const seconds = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
        progressTime.textContent = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
      }

      function setProgress(message, timed) {
        clearTimeout(ticker);
        ticker = null;
        progressText.textContent = message || '';
        progressTime.textContent = '';
        progress.hidden = !message;
        if (!message || !timed) return;
        startedAt = Date.now();
        const tick = () => {
          paintProgress();
          ticker = setTimeout(tick, 1000);
        };
        tick();
      }

      function paint() {
        const length = lengthOf(text.value);
        counter.textContent = T('nodes.hudStyles.briefing.count', { count: length, max: BRIEF_MAX });
        counter.classList.toggle('is-over', length > BRIEF_MAX);
        inputs.disabled = busy === 'draft';
        cost.textContent = estimate
          ? estimate.juice > 0
            ? T('nodes.hudStyles.briefing.estimate', { usd: formatUsd(estimate.usd), juice: formatUsd(estimate.juice), brain: formatUsd(estimate.brain) })
            : T('nodes.hudStyles.briefing.estimateBrain', { usd: formatUsd(estimate.usd) })
          : T(stale ? 'nodes.hudStyles.briefing.estimateStale' : 'nodes.hudStyles.briefing.estimateNone');
        cost.classList.toggle('is-set', Boolean(estimate));
        if (!draftBtn) return;
        cancelBtn_.textContent = T(busy === 'draft' ? 'nodes.hudStyles.briefing.abort' : 'nodes.common.cancel');
        estimateBtn.disabled = busy !== '';
        draftBtn.disabled = busy !== '' || !estimate;
        draftBtn.textContent = estimate ? T('nodes.hudStyles.briefing.draftFor', { usd: formatUsd(estimate.usd) }) : T('nodes.hudStyles.briefing.draft');
      }

      // An input that moves the amount: the estimate no longer counts.
      function costChanged() {
        if (estimate && estimate.key !== costKey()) {
          estimate = null;
          stale = true;
        }
        paint();
      }

      function checkText() {
        if (textValid()) return true;
        setFieldError(textError, text, T('nodes.hudStyles.briefing.error.text', { min: BRIEF_MIN, max: BRIEF_MAX }));
        text.focus();
        return false;
      }

      async function runEstimate() {
        if (busy || gone || !checkText()) return;
        const key = costKey();
        busy = 'estimate';
        setAlert('');
        setProgress(T('nodes.hudStyles.briefing.estimating'));
        paint();
        try {
          const answer = normalizeEstimate(await call('POST', '/api/hud-styles/briefing/estimate', { model: modelSelect.value, useJuice, textLength: lengthOf(text.value) }));
          if (gone) return;
          if (!answer) throw Object.assign(new Error('estimate'), { status: 500 });
          // an answer for inputs that changed meanwhile is not an estimate of what would be sent
          estimate = key === costKey() ? { ...answer, key } : null;
          stale = !estimate;
        } catch (error) {
          if (!gone) setAlert(briefingError(error), true);
        } finally {
          busy = '';
          if (!gone) {
            setProgress('');
            paint();
            if (estimate && draftBtn) draftBtn.focus();
          }
        }
      }

      async function runDraft() {
        if (busy || gone || !estimate || !checkText()) return;
        if (estimate.key !== costKey()) {
          costChanged();
          return;
        }
        const language = typeof global.getLang === 'function' ? global.getLang() : '';
        const request = { text: text.value.trim(), base: baseSelect.value, model: modelSelect.value, useJuice, maxUsd: estimate.usd, ...(image ? { image: image.dataUrl } : {}) };
        const mine = typeof global.AbortController === 'function' ? new global.AbortController() : null;
        let stopped = false;
        controller = mine;
        briefingAbort = () => {
          stopped = true;
          if (mine) mine.abort();
        };
        busy = 'draft';
        setAlert('');
        setProgress(T(useJuice ? 'nodes.hudStyles.briefing.workingJuice' : 'nodes.hudStyles.briefing.workingBrain'), true);
        paint();
        try {
          const answer = await call('POST', '/api/hud-styles/from-briefing', request, 'json', { signal: mine ? mine.signal : undefined, headers: ['de', 'en', 'es'].includes(language) ? { 'X-UI-Language': language } : {} });
          if (gone) return;
          result = answer; // paid for: taken even when it arrives just after a stop
        } catch (error) {
          if (gone) return;
          const spent = error && error.costUsd > 0 ? ` ${T('nodes.hudStyles.briefing.costSoFar', { usd: formatUsd(error.costUsd) })}` : '';
          const fresh = error && error.code === 'COST_APPROVAL_REQUIRED' ? normalizeEstimate(error.estimate) : null;
          if (stopped || (error && error.name === 'AbortError')) setAlert(T('nodes.hudStyles.briefing.aborted'), true);
          else if (fresh) {
            // the amount moved since the estimate: the new one is shown and has to be confirmed again
            estimate = { ...fresh, key: costKey() };
            stale = false;
            setAlert(T('nodes.hudStyles.briefing.costChanged', { usd: formatUsd(fresh.usd) }) + spent);
          } else {
            if (error && error.code === 'COST_APPROVAL_REQUIRED') {
              estimate = null;
              stale = true;
            }
            setAlert(briefingError(error) + spent, true);
          }
        } finally {
          controller = null;
          briefingAbort = null;
          busy = '';
          if (!gone) {
            setProgress('');
            paint();
            if (result) finishDialog(true);
            else if (estimate && !alert.hidden && draftBtn && global.document.activeElement !== alert) draftBtn.focus();
          }
        }
      }

      text.addEventListener('input', () => {
        if (!textError.hidden && textValid()) setFieldError(textError, text, '');
        costChanged();
      });
      pick.addEventListener('click', () => file.click());
      file.addEventListener('change', async () => {
        const chosen = file.files && file.files[0];
        file.value = '';
        if (!chosen) return;
        const token = (imageSeq += 1);
        const mime = imageMime(chosen);
        setFieldError(imageError, pick, '');
        if (!mime) {
          setFieldError(imageError, pick, T('nodes.hudStyles.error.logoType'));
          return;
        }
        if (chosen.size > IMAGE_MAX_BYTES) {
          setFieldError(imageError, pick, T('nodes.hudStyles.briefing.error.imageSize'));
          return;
        }
        try {
          const dataUrl = await readDataUrl(chosen, mime);
          if (gone || token !== imageSeq) return;
          image = { name: String(chosen.name || mime), dataUrl };
          imageName.textContent = image.name;
          imageName.classList.remove('is-empty');
          dropImage_.hidden = false;
        } catch (_) {
          if (!gone && token === imageSeq) setFieldError(imageError, pick, T('nodes.hudStyles.briefing.error.imageRead'));
        }
      });
      dropImage_.addEventListener('click', () => {
        imageSeq += 1;
        image = null;
        imageName.textContent = T('nodes.hudStyles.briefing.imageNone');
        imageName.classList.add('is-empty');
        dropImage_.hidden = true;
        setFieldError(imageError, pick, '');
        pick.focus();
      });

      paint();
      const ok = await modal(() =>
        ui.dialog({
          title: T('nodes.hudStyles.newFromBriefing'),
          message: T('nodes.hudStyles.briefing.hint'),
          width: 560,
          body,
          buttons: [
            {
              label: T('nodes.common.cancel'),
              value: false,
              cancel: true,
              // while a draft runs this button stops it; the dialog stays, with what was typed
              onClick: () => {
                if (busy !== 'draft' || !briefingAbort) return true;
                briefingAbort();
                return false;
              }
            },
            {
              label: T('nodes.hudStyles.briefing.estimateBtn'),
              value: null,
              onClick: () => {
                runEstimate();
                return false;
              }
            },
            {
              label: T('nodes.hudStyles.briefing.draft'),
              value: true,
              primary: true,
              enter: false, // paid: never started by the Enter key in a field
              onClick: (finish) => {
                finishDialog = finish;
                runDraft();
                return false;
              }
            }
          ],
          onOpen: (dialogPanel) => {
            const actions = dialogPanel.querySelector('.nv-dialog-actions');
            [cancelBtn_, estimateBtn, draftBtn] = actions ? [...actions.children] : [];
            // a click beside the dialog does not throw away a draft that is being paid for
            const shade = dialogPanel.parentNode;
            if (shade && shade.addEventListener) {
              shade.addEventListener('pointerdown', (event) => {
                if (busy === 'draft' && event.target === shade && event.stopImmediatePropagation) event.stopImmediatePropagation();
              }, true);
            }
            paint();
          }
        })
      );
      // closed in any way: nothing of it goes on (a request that still runs is stopped)
      gone = true;
      clearTimeout(ticker);
      if (briefingAbort) briefingAbort();
      briefingAbort = null;
      if (controller) controller.abort();
      if (!ok || !result || closed) return;
      const extra = typeof result.costUsd === 'number' && Number.isFinite(result.costUsd) ? [{ text: T('nodes.hudStyles.briefing.cost', { usd: formatUsd(result.costUsd) }), warn: false }] : [];
      if (!adoptGenerated(result, baseSelect.value === 'auto' ? '' : baseSelect.value, extra)) {
        ui.toast(T('nodes.hudStyles.error.base', { base: String((result.style && result.style.base) || '') }), { kind: 'error' });
        return;
      }
      if (extra.length) ui.toast(extra[0].text);
      focusName();
    }

    // A style the server proposes (from a branding or a briefing): it is in the form, not stored yet. Its warnings stand
    // above the form, after `extra` (what the proposal cost). false: its base does not exist here.
    function adoptGenerated(answer, fallbackBase, extra = []) {
      const style = answer && answer.style ? answer.style : answer || {};
      const item = builtinOf(style.base) || builtinOf(fallbackBase);
      if (!item) return false;
      const warnings = (answer && Array.isArray(answer.warnings) && answer.warnings) || (Array.isArray(style.warnings) && style.warnings) || [];
      show({
        draft: draftFromStyle({ ...style, id: null }, item),
        builtin: item,
        editable: true,
        touched: true,
        notices: [{ text: T('nodes.hudStyles.generatedNote'), warn: false }, ...extra, ...warnings.map((warning) => ({ text: String(warning), warn: true }))]
      });
      return true;
    }

    // Stores the style in the form. Resolves the draft, or null when the server refused it (the messages are at the fields).
    async function save() {
      if (!draft || !editable || saving) return null;
      clearErrors();
      if (!draft.label.trim()) {
        setError('label', T('nodes.hudStyles.error.name'));
        const name = fields.get('label');
        if (name && name.input) name.input.focus();
        return null;
      }
      if (!HEX.test(draft.accent.trim())) {
        setError('accent', T('nodes.hudStyles.error.accent'));
        const accent = fields.get('accent');
        if (accent && accent.input) accent.input.focus();
        return null;
      }
      saving = true;
      updateFoot();
      try {
        const body = currentPayload();
        const answer = draft.id ? await call('PATCH', `/api/hud-styles/${enc(draft.id)}`, body) : await call('POST', '/api/hud-styles', body);
        const style = answer && answer.style ? answer.style : answer || {};
        const item = builtinOf(style.base) || builtin;
        draft = draftFromStyle({ ...body, ...style, id: style.id || draft.id }, item);
        builtin = item;
        touched = false;
        notices = [];
        savedJson = JSON.stringify(currentPayload());
        try {
          await loadCatalog();
        } catch (_) {
          /* the list keeps its last state */
        }
        refreshNodeOptions();
        saving = false;
        if (!closed) {
          renderList();
          renderForm();
          updateFoot();
        }
        return draft;
      } catch (error) {
        saving = false;
        updateFoot();
        if (error.status === 409 || error.code === 'HUD_STYLE_LIMIT') setBanner(errorText(error));
        else showServerError(error);
        return null;
      }
    }

    async function duplicateStyle() {
      if (!draft || !draft.id || !(await leaveOk())) return;
      try {
        const answer = await call('POST', `/api/hud-styles/${enc(draft.id)}/duplicate`, {});
        const style = answer && answer.style ? answer.style : answer;
        await loadCatalog();
        refreshNodeOptions();
        if (!(await selectStyle(style.id, { ask: false }))) renderList();
      } catch (error) {
        ui.toast(errorText(error), { kind: 'error' });
      }
    }

    async function deleteStyle() {
      if (!draft || !draft.id || !editable) return;
      const id = draft.id;
      const ok = await modal(() => ui.confirmDialog({ title: T('nodes.hudStyles.delete.title'), message: T('nodes.hudStyles.delete.message', { name: draft.label || id }), confirmLabel: T('nodes.action.delete'), danger: true, focus: 'cancel' }));
      if (!ok || closed) return;
      try {
        await call('DELETE', `/api/hud-styles/${enc(id)}`);
        await loadCatalog();
        refreshNodeOptions();
        const next = catalog.styles[0];
        if (!next || !(await selectStyle(next.id, { ask: false }))) await selectBuiltin(builtin.id, { ask: false });
      } catch (error) {
        ui.toast(errorText(error), { kind: 'error' });
      }
    }

    // "Use for this node": a changed or new style is stored first, then the node takes its id.
    async function useForNode() {
      if (!draft || typeof options.onUse !== 'function') return;
      if (!viewsBuiltin && editable && (!draft.id || isDirty()) && !(await save())) return;
      const id = viewsBuiltin ? builtin.id : draft.id;
      if (!id) return;
      options.onUse(id);
      close(true);
    }

    /* --- preview --- */

    function setPreviewStatus(text, isError) {
      previewStatus.textContent = text || '';
      previewStatus.classList.toggle('is-error', Boolean(isError));
    }

    function paintTime() {
      timeValue.textContent = `${previewTime.toFixed(1)} s`;
    }

    function dropImage() {
      if (previewUrl && global.URL && global.URL.revokeObjectURL) global.URL.revokeObjectURL(previewUrl);
      previewUrl = null;
    }

    function fitFrame() {
      if (!frame) return;
      const width = stage.clientWidth;
      if (width) frame.style.transform = `scale(${width / FRAME_WIDTH})`;
    }

    function showImage(blob) {
      dropImage();
      frame = null;
      previewUrl = global.URL.createObjectURL(blob);
      clear(stage);
      stage.append(el('img', { class: 'nv-hs-shot', src: previewUrl, alt: T('nodes.hudStyles.preview.alt') }));
    }

    // The page of the style runs without any rights of this app: scripts only, no same origin, nothing else.
    function showFrame(html) {
      dropImage();
      frame = el('iframe', { class: 'nv-hs-frame', sandbox: 'allow-scripts', title: T('nodes.hudStyles.preview.alt'), referrerpolicy: 'no-referrer', width: String(FRAME_WIDTH), height: String(FRAME_HEIGHT) });
      frame.srcdoc = html;
      clear(stage);
      stage.append(frame);
      fitFrame();
    }

    function schedulePreview() {
      clearTimeout(previewTimer);
      previewTimer = setTimeout(refreshPreview, PREVIEW_DELAY);
    }

    async function refreshPreview() {
      clearTimeout(previewTimer);
      if (!draft || closed) return;
      const token = (previewSeq += 1);
      const body = currentPayload();
      const style = { ...(draft.id ? { id: draft.id } : {}), ...body, label: body.label || 'Preview' };
      setPreviewStatus(T('nodes.hudStyles.preview.loading'));
      try {
        if (previewMode === 'png') {
          let blob = null;
          try {
            blob = await call('POST', '/api/hud-styles/preview', { style, time: previewTime, format: 'png' }, 'blob');
          } catch (error) {
            if (error.status !== 501 && error.code !== 'HUD_PREVIEW_UNAVAILABLE') throw error;
            previewMode = 'iframe';
          }
          if (blob) {
            if (token !== previewSeq || closed) return;
            showImage(blob);
            setPreviewStatus('');
            return;
          }
        }
        const html = await call('POST', '/api/hud-styles/preview', { style, time: previewTime, format: 'html' }, 'text');
        if (token !== previewSeq || closed) return;
        showFrame(html);
        setPreviewStatus('');
      } catch (error) {
        if (token !== previewSeq || closed) return;
        const text = error.status === 429 ? T('nodes.hudStyles.preview.busy') : error.status === 400 && error.errors && error.errors.length ? error.errors.map(cleanMessage).join(' ') : errorText(error);
        setPreviewStatus(T('nodes.hudStyles.preview.failed', { error: text }), true);
      }
    }

    // In the iframe the page seeks by itself; a picture has to be asked for again.
    function seekPreview(commit) {
      paintTime();
      if (previewMode === 'iframe' && frame) {
        if (frame.contentWindow) frame.contentWindow.postMessage({ type: 'hud-preview-seek', time: previewTime }, '*');
      } else if (commit) refreshPreview();
    }

    /* --- opening and closing --- */

    function finishClose() {
      closed = true;
      clearTimeout(previewTimer);
      dropImage();
      if (resizeObserver) resizeObserver.disconnect();
      document.removeEventListener('keydown', onKey, true);
      backdrop.remove();
      active = null;
      if (previous && typeof previous.focus === 'function') previous.focus({ preventScroll: true });
      finish();
      return true;
    }

    // force: without the question about unsaved changes (the style was just stored, or nothing could be loaded)
    function close(force) {
      if (closed) return Promise.resolve(true);
      if (force) return Promise.resolve(finishClose());
      return leaveOk().then((ok) => (ok && !closed ? finishClose() : false));
    }

    function focusables() {
      return [...panel.querySelectorAll('button, input, select, textarea, summary, iframe')].filter((node) => !node.disabled && !node.hidden && node.getAttribute('tabindex') !== '-1' && (node.offsetParent !== null || node === document.activeElement));
    }

    function onKey(event) {
      // a draft that is running: Escape stops it and leaves the dialog of the briefing open (this listener comes first)
      if (briefingAbort && event.key === 'Escape' && !closed) {
        event.preventDefault();
        event.stopPropagation();
        if (event.stopImmediatePropagation) event.stopImmediatePropagation();
        briefingAbort();
        return;
      }
      if (nested > 0 || closed) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        close();
      } else if (event.key === 'Tab') {
        // the focus stays in the dialog
        const list = focusables();
        if (!list.length) return;
        const first = list[0];
        const last = list[list.length - 1];
        const current = document.activeElement;
        if (!panel.contains(current)) {
          event.preventDefault();
          first.focus();
        } else if (event.shiftKey && current === first) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && current === last) {
          event.preventDefault();
          first.focus();
        }
      }
    }

    closeBtn.addEventListener('click', () => close());
    cancelBtn.addEventListener('click', () => close());
    saveBtn.addEventListener('click', () => save());
    useBtn.addEventListener('click', useForNode);
    newBaseBtn.addEventListener('click', () => newFromBase());
    newBrandingBtn.addEventListener('click', newFromBranding);
    newBriefingBtn.addEventListener('click', newFromBriefing);
    refreshBtn.addEventListener('click', refreshPreview);
    timeInput.addEventListener('input', () => {
      previewTime = Math.min(PREVIEW_SECONDS, Math.max(0, Number(timeInput.value) || 0));
      seekPreview(false);
    });
    timeInput.addEventListener('change', () => seekPreview(true));
    backdrop.addEventListener('pointerdown', (event) => {
      if (event.target === backdrop) close();
    });
    document.addEventListener('keydown', onKey, true);
    if (typeof global.ResizeObserver === 'function') {
      resizeObserver = new global.ResizeObserver(fitFrame);
      resizeObserver.observe(stage);
    }

    paintTime();
    renderForm();
    updateFoot();
    ui.root().append(backdrop);
    closeBtn.focus({ preventScroll: true });

    const ready = (async () => {
      try {
        await loadCatalog();
      } catch (error) {
        clear(formCol);
        const retry = el('button', { type: 'button', class: 'nv-btn nv-btn-sm', text: T('nodes.common.retry') });
        retry.addEventListener('click', () => {
          close(true);
          open(options);
        });
        formCol.append(el('p', { class: 'nv-hs-notice is-warn', text: T('nodes.hudStyles.loadFailed', { error: errorText(error) }) }), retry);
        return;
      }
      if (closed) return;
      renderList();
      const wanted = options.selected ? String(options.selected) : '';
      if (wanted && catalog.styles.some((style) => style.id === wanted) && (await selectStyle(wanted, { ask: false }))) return;
      if (wanted && builtinOf(wanted)) {
        await selectBuiltin(wanted, { ask: false });
        return;
      }
      if (catalog.styles.length && (await selectStyle(catalog.styles[0].id, { ask: false }))) return;
      if (catalog.builtins.length) await selectBuiltin(catalog.builtins[0].id, { ask: false });
    })();

    active = new Promise((resolve) => {
      finish = resolve;
    });
    active.ready = ready;
    active.close = close;
    return active;
  }

  // The "Styles…" button of the inspector: fieldOptions.action for the parameter "theme" of the two HUD nodes, else null.
  function fieldAction(node, param, { value, onUse } = {}) {
    if (!node || !param || param.id !== 'theme' || !NODE_TYPES.includes(node.type)) return null;
    const ui = OCD.ui;
    return {
      icon: 'edit',
      label: ui.T('nodes.hudStyles.open'),
      title: ui.T('nodes.hudStyles.openTitle'),
      dataset: { hudStyles: '1' },
      onClick: () => open({ selected: value, onUse })
    };
  }

  OCD.hudStyles = { open, fieldAction, NODE_TYPES, OPTIONS_SOURCE, normalizeCatalog, normalizeEstimate, formatUsd, payloadOf, draftFromBase, draftFromStyle, fieldOfMessage, safeFileName };
})(window);
