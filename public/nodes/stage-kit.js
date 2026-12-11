'use strict';

// Shared stage primitives for the image and video editors. UI factories keep the image editor's class names and behaviour;
// geometry and zoom helpers are pure, so pointer edits can be verified independently of a browser. Permissions are always
// evaluated against the live node/workflow, including undo and a gesture that began before a module was locked.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(null, require('./composer-model'));
  else root.OCDNodes.stageKit = factory(root.OCDNodes, root.OCDNodes.composerModel);
})(typeof window !== 'undefined' ? window : this, function (OCD, model) {
  const ZOOMS = [0.1, 0.15, 0.2, 0.25, 0.33, 0.5, 0.67, 0.75, 1, 1.25, 1.5, 2, 3, 4];
  const fmt = (value, digits = 0) => String(Math.round(value * 10 ** digits) / 10 ** digits);
  const fitZoom = (size, width, height, pad = 72) => Math.max(0.05, Math.min(4, Math.max(100, width - pad * 2) / size.width, Math.max(100, height - pad * 2) / size.height));
  function stepZoom(current, direction) {
    return direction > 0 ? ZOOMS.find(value => value > current + 0.001) || ZOOMS[ZOOMS.length - 1]
      : [...ZOOMS].reverse().find(value => value < current - 0.001) || ZOOMS[0];
  }
  function permissions({ getNode, getWorkflow = () => null, notice = () => {} }) {
    const locks = OCD.graph.locks;
    const manage = () => locks.canManage(getWorkflow());
    const readOnly = () => locks.isLockedFor(getNode(), getWorkflow());
    const protectedLayer = layer => readOnly() || (!manage() && Boolean(layer?.locked));
    const allowed = (before, after) => !readOnly() && (manage() || !locks.layersChanged(before.layers, after.layers));
    return { manage, readOnly, protectedLayer, allowed, notice };
  }
  const loadedFaces = new Map();
  function cssFamily(family) {
    return `OCD ${String(family).replace(/["\\]/g, '')}`;
  }
  function addFace(key, family, url, weight, onLoad) {
    if (loadedFaces.has(key) || typeof FontFace !== 'function') return;
    let face;
    try {
      face = new FontFace(cssFamily(family), `url("${url}")`, { weight, style: 'normal' });
    } catch (_) {
      return;
    }
    loadedFaces.set(key, face);
    document.fonts.add(face);
    face.load().then(onLoad, () => {});
  }
  function ensureFonts(brand, onLoad) {
    for (const font of model.FONTS) {
      const files = font.files.slice().sort((a, b) => a.weights[0] - b.weights[0]);
      files.forEach((entry, index) => {
        // static files of one family share the range between them
        const low = index === 0 ? 1 : Math.floor((files[index - 1].weights[files[index - 1].weights.length - 1] + entry.weights[0]) / 2) + 1;
        const high = index === files.length - 1 ? 1000 : Math.floor((entry.weights[entry.weights.length - 1] + files[index + 1].weights[0]) / 2);
        addFace(`app:${entry.file}`, font.family, OCD.api.rel(`api/nodes/composer/fonts/${entry.file}`), `${low} ${high}`, onLoad);
      });
    }
    const byFamily = new Map();
    for (const font of model.brandFonts(brand)) {
      if (!byFamily.has(font.family)) byFamily.set(font.family, []);
      byFamily.get(font.family).push(font);
    }
    for (const [family, list] of byFamily) {
      list.sort((a, b) => a.weight - b.weight);
      list.forEach((font, index) => {
        const low = index === 0 ? 1 : Math.floor((list[index - 1].weight + font.weight) / 2) + 1;
        const high = index === list.length - 1 ? 1000 : Math.floor((font.weight + list[index + 1].weight) / 2);
        const url = OCD.api.rel(`api/brandings/${encodeURIComponent(font.branding)}/assets/${encodeURIComponent(font.file)}`);
        addFace(`brand:${font.branding}:${font.file}`, family, url, `${low} ${high}`, onLoad);
      });
    }
  }

  function placeResized(origin, w, h, hx, hy, fromCentre, keep, cos, sin) {
    const cx = origin.x + origin.w / 2;
    const cy = origin.y + origin.h / 2;
    if (fromCentre) return { x: cx - w / 2, y: cy - h / 2, w, h };
    // the fixed point: the opposite handle; with kept proportions at a side handle the middle of the opposite side
    const ax = -hx * (origin.w / 2);
    const ay = -hy * (origin.h / 2);
    const fixed = { x: cx + ax * cos - ay * sin, y: cy + ax * sin + ay * cos };
    const nx = -hx * (w / 2);
    const ny = -hy * (h / 2);
    const centre = { x: fixed.x - (nx * cos - ny * sin), y: fixed.y - (nx * sin + ny * cos) };
    return { x: centre.x - w / 2, y: centre.y - h / 2, w, h };
  }

  // Pointer movement is resolved in the rotated box axes. Image/video corners preserve aspect, shapes follow Shift, text
  // corners scale the font. The opposite handle (or Alt-centre) remains fixed. Both stage editors use this exact calculation.
  function resizeBox({ origin, layer, start, point, event: moveEvent, hx, hy, targets, threshold }) {
    const MIN_PX = 4, originSize = layer.size;
    const rad = layer.rotation * Math.PI / 180, cos = Math.cos(rad), sin = Math.sin(rad);
    const aspect = origin.w / Math.max(1e-6, origin.h);
    let nextSize = layer.size;
    const dx = point.x - start.x;
    const dy = point.y - start.y;
    // the pointer movement in the axes of the turned box
    const lx = dx * cos + dy * sin;
    const ly = -dx * sin + dy * cos;
    const fromCentre = moveEvent.altKey;
    const factor = fromCentre ? 2 : 1;
    let w = origin.w + hx * lx * factor;
    let h = origin.h + hy * ly * factor;
    const corner = hx !== 0 && hy !== 0;
    const keep = layer.type === 'text' ? corner : ['image', 'video'].includes(layer.type) ? corner !== moveEvent.shiftKey : moveEvent.shiftKey;
    if (keep && layer.type !== 'text') {
      if (corner) {
        if (Math.abs(w / origin.w) > Math.abs(h / origin.h)) h = w / aspect;
        else w = h * aspect;
      } else if (hx) h = w / aspect;
      else w = h * aspect;
    }
    if (layer.type === 'text' && corner) {
      const scale = Math.max(MIN_PX / origin.w, w / origin.w);
      w = origin.w * scale;
      nextSize = model.round(Math.max(0.2, Math.min(100, originSize * scale)));
      h = origin.h * scale;
    }
    w = Math.max(MIN_PX, w);
    h = Math.max(MIN_PX, h);
    let box = placeResized(origin, w, h, hx, hy, fromCentre, keep, cos, sin);
    let shown = [];
    if (!layer.rotation && !(moveEvent.metaKey || moveEvent.ctrlKey) && !(layer.type === 'text' && corner)) {
      const edges = [];
      if (hx < 0 || (fromCentre && hx)) edges.push('left');
      if (hx > 0 || (fromCentre && hx)) edges.push('right');
      if (layer.type !== 'text') {
        if (hy < 0 || (fromCentre && hy)) edges.push('top');
        if (hy > 0 || (fromCentre && hy)) edges.push('bottom');
      }
      const snap = model.snapEdges(box, edges, targets, threshold);
      if (snap.dx && !keep) {
        w = Math.max(MIN_PX, w + (hx > 0 ? snap.dx : -snap.dx) * (fromCentre ? 2 : 1));
      }
      if (snap.dy && !keep) {
        h = Math.max(MIN_PX, h + (hy > 0 ? snap.dy : -snap.dy) * (fromCentre ? 2 : 1));
      }
      if ((snap.dx || snap.dy) && !keep) {
        box = placeResized(origin, w, h, hx, hy, fromCentre, keep, cos, sin);
        shown = snap.guides;
      }
    }

    return { box, guides: shown, size: nextSize };
  }
  function moveBox(origin, rotation, dx, dy, targets, threshold, event) {
    if (event.shiftKey) { if (Math.abs(dx) > Math.abs(dy)) dy = 0; else dx = 0; }
    let box = { ...origin, x: origin.x + dx, y: origin.y + dy }, guides = [];
    if (!(event.metaKey || event.ctrlKey)) {
      const snap = model.snapMove(model.bounds(box, rotation), targets, threshold);
      box = { ...box, x: box.x + (event.shiftKey && dx === 0 ? 0 : snap.dx), y: box.y + (event.shiftKey && dy === 0 ? 0 : snap.dy) };
      guides = snap.guides;
    }
    return { box, guides };
  }
  function rotateValue(origin, delta, shift) {
    let value = origin + delta * 180 / Math.PI;
    if (shift) value = Math.round(value / 15) * 15;
    else { const nearest = Math.round(value / 90) * 90; if (Math.abs(nearest - value) < 3) value = nearest; }
    return value;
  }

  function fields(getBrand = () => null) {
    const { el, icon } = OCD.ui;
    function section(titleText, ...children) {
      return el('section', { class: 'nv-cmp-section' }, el('h3', { text: titleText }), ...children);
    }

    function segmented(options, current, onPick, labelOf) {
      const group = el('div', { class: 'nv-cmp-seg', role: 'radiogroup' });
      for (const option of options) {
        const active = option.value === current;
        const button = el('button', { type: 'button', class: active ? 'is-active' : '', role: 'radio', 'aria-checked': active ? 'true' : 'false', title: option.title || null });
        if (option.icon) button.append(icon(option.icon, 15));
        if (!option.icon || labelOf) button.append(el('span', { text: labelOf ? labelOf(option) : option.label }));
        button.addEventListener('click', () => onPick(option.value));
        group.append(button);
      }
      return group;
    }

    function selectField(labelText, options, current, onPick) {
      const select = el('select', { class: 'nv-input nv-select', 'aria-label': labelText });
      for (const option of options) {
        if (option.group) {
          const group = el('optgroup', { label: option.group });
          for (const item of option.items) group.append(el('option', { value: item.value, text: item.label, selected: item.value === current ? true : null }));
          select.append(group);
        } else select.append(el('option', { value: option.value, text: option.label, selected: option.value === current ? true : null }));
      }
      select.value = current;
      select.addEventListener('change', () => onPick(select.value));
      select.addEventListener('keydown', (event) => event.stopPropagation());
      return el('label', { class: 'nv-cmp-field is-wide' }, el('span', { text: labelText }), select);
    }

    function colorField(labelText, value, onPick) {
      const color = model.splitColor(value);
      const picker = el('input', { type: 'color', class: 'nv-cmp-color', value: color.rgb, 'aria-label': labelText });
      const hex = el('input', { class: 'nv-input nv-cmp-hex', type: 'text', value, maxlength: '9', spellcheck: 'false', 'aria-label': `${labelText} (hex)` });
      picker.addEventListener('input', () => {
        hex.value = picker.value + (value.length === 9 ? value.slice(7) : '');
      });
      picker.addEventListener('change', () => onPick(picker.value + (value.length === 9 ? value.slice(7) : '')));
      hex.addEventListener('change', () => {
        const next = model.hexColor(hex.value);
        if (next) onPick(next);
        else hex.value = value;
      });
      hex.addEventListener('keydown', (event) => event.stopPropagation());
      const row = el('div', { class: 'nv-cmp-colorrow' }, picker, hex);
      const swatches = model.brandColors(getBrand());
      const presets = swatches.length ? swatches : [{ hex: '#ffffff' }, { hex: '#111111' }, { hex: '#d8a25f' }, { hex: '#4f8cff' }, { hex: '#e0685f' }];
      const strip = el('div', { class: 'nv-cmp-swatches' });
      for (const swatch of presets.slice(0, 12)) {
        const button = el('button', { type: 'button', class: 'nv-cmp-swatchbtn', title: swatch.name ? `${swatch.name} ${swatch.hex}` : swatch.hex, 'aria-label': swatch.name || swatch.hex });
        button.style.background = swatch.hex;
        button.addEventListener('click', () => onPick(swatch.hex));
        strip.append(button);
      }
      return el('div', { class: 'nv-cmp-field is-wide' }, el('span', { text: labelText }), row, strip);
    }

    function numberField(labelText, value, onPick, { step = 1, min, max, digits = 0, suffix = '' } = {}) {
      const input = el('input', { class: 'nv-input nv-cmp-num', type: 'number', step: String(step), min: min !== undefined ? String(min) : null, max: max !== undefined ? String(max) : null, value: fmt(value, digits), 'aria-label': labelText });
      input.addEventListener('change', () => {
        const number = Number(input.value);
        if (Number.isFinite(number)) onPick(number);
      });
      input.addEventListener('keydown', (event) => event.stopPropagation());
      return el('label', { class: 'nv-cmp-field' }, el('span', { text: suffix ? `${labelText} (${suffix})` : labelText }), input);
    }

    function toggleField(labelText, value, onPick) {
      const input = el('input', { type: 'checkbox', checked: value ? true : null });
      input.addEventListener('change', () => onPick(input.checked));
      return el('label', { class: 'nv-cmp-toggle' }, input, el('span', { text: labelText }));
    }


    return { section, segmented, selectField, colorField, numberField, toggleField };
  }
  return { ZOOMS, fmt, fitZoom, stepZoom, placeResized, resizeBox, moveBox, rotateValue, ensureFonts, cssFamily, fields, permissions };
});
