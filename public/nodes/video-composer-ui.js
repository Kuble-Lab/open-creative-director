'use strict';

// The video stage edits the same percent boxes as Image Composer, with one frame-exact clock for stage, media and timeline.
// frameState owns all visual transitions; this module only paints its results. Media elements survive repainting so a drag,
// selection or property change never restarts a clip. A finished gesture is one history entry and one graph commit.
// No rendering or provider calls happen here. Input media and node-owned assets use the existing authenticated asset URLs.
(function (global) {
  const OCD = global.OCDNodes;
  const { el, icon, T } = OCD.ui;
  const model = OCD.videoComposerModel;
  const kit = OCD.stageKit;
  const tl = OCD.vcTimeline;
  const clone = value => JSON.parse(JSON.stringify(value));
  const C = key => T(`nodes.composer.${key}`);
  const V = key => T(`nodes.vcomposer.${key}`);
  const isText = layer => layer.type === 'text' || layer.type === 'subtitles';
  const PORTS = { video: 'videos', image: 'images', audio: 'audios' };
  let openEditor = null;

  function open(options) {
    OCD.composer?.current()?.close();
    openEditor?.close();
    openEditor = createEditor(options);
    return openEditor;
  }
  function createEditor({ nodeId, getNode, getWorkflow = () => null, sources: getSources, commit, label }) {
    if (!getNode()) return null;
    const params = getNode().params || {};
    let doc = { layers: model.normalizeComposition(params.layers).layers,
      format: Object.hasOwn(model.FORMATS, params.format) ? params.format : model.DEFAULT_FORMAT,
      duration: params.duration === undefined ? 'auto' : params.duration,
      background: model.hexColor(params.background) || '#000000', assets: Array.isArray(params.assets) ? clone(params.assets) : [] };
    const notice = () => OCD.ui.toast(T('nodes.lock.blocked'), { kind: 'warn' });
    const { manage, readOnly, protectedLayer, allowed } = kit.permissions({ getNode, getWorkflow, notice });
    let selectedKey = null;
    let sources = readSources(), selected = null, time = 0, playing = false, closed = false;
    let clock = null, clockAt = 0, clockTime = 0, gesture = null, zoom = 1, fitMode = true, pxPerSecond = 60;
    const past = [], future = [], visuals = new Map(), media = new Map(), waveData = new Map();
    const { section, segmented, selectField, colorField, numberField, toggleField } = kit.fields(() => sources.brand);
    const size = () => model.canvasSize(doc);
    const duration = () => model.docDuration(doc, doc.duration);
    const byId = id => doc.layers.find(layer => layer.id === id);
    const nameOf = layer => layer.name || (['video', 'audio', 'subtitles'].includes(layer.type) ? V(layer.type) : C(layer.type));
    const ordered = () => [...doc.layers].reverse();
    const snapshot = () => clone(doc);
    const root = el('div', { class: 'nv-cmp nv-vcmp', role: 'dialog', 'aria-modal': 'true', 'aria-label': V('title'), tabindex: '-1' });
    const previousFocus = document.activeElement;
    const button = (text, action, glyph) => {
      const node = el('button', { type: 'button', class: 'nv-btn nv-btn-sm', title: text, 'aria-label': text }, ...(glyph ? [icon(glyph, 14)] : []), el('span', { text }));
      node.addEventListener('click', action);
      return node;
    };
    const undo = button(C('undo'), () => history(-1), 'undo');
    const redo = button(C('redo'), () => history(1), 'redo');
    const zoomLabel = button(C('zoomFit'), () => fit());
    const top = el('header', { class: 'nv-cmp-top nv-vcmp-top' }, el('strong', { class: 'nv-vcmp-title', text: label || V('title') }),
      el('div', { class: 'nv-cmp-spacer' }), undo, redo,
      button(C('zoomOut'), () => setZoom(kit.stepZoom(zoom, -1)), 'minus'), zoomLabel,
      button(C('zoomIn'), () => setZoom(kit.stepZoom(zoom, 1)), 'plus'), button(C('done'), () => close(), 'check'));
    const left = el('aside', { class: 'nv-cmp-panel nv-cmp-left nv-vcmp-layers', 'aria-label': C('layers') });
    const props = el('aside', { class: 'nv-cmp-panel nv-cmp-right nv-vcmp-props', 'aria-label': C('look') });
    const viewport = el('div', { class: 'nv-cmp-viewport nv-vcmp-viewport' });
    const sizer = el('div', { class: 'nv-cmp-sizer' });
    const stage = el('div', { class: 'nv-cmp-stage nv-vcmp-stage' });
    const guides = el('div', { class: 'nv-vcmp-guides', 'aria-hidden': 'true' });
    sizer.append(stage, guides); viewport.append(sizer);
    const hint = el('div', { class: 'nv-cmp-hint', text: V('hint') });
    const body = el('div', { class: 'nv-cmp-body nv-vcmp-body' }, left, el('main', { class: 'nv-cmp-centre' }, viewport, hint), props);
    const play = button(V('play'), () => togglePlay(), 'play'); play.classList.add('nv-vcmp-play');
    const display = el('output', { class: 'nv-vcmp-time', text: tl.timecode(0), 'aria-label': V('time') });
    const timelineZoom = selectField(V('timelineZoom'), [15, 30, 60, 120, 240].map(value => ({ value: String(value), label: `${value} px/s` })), '60', value => {
      pxPerSecond = Number(value); paintTimeline();
    });
    const transport = el('div', { class: 'nv-vcmp-transport' }, play, display, el('span', { text: V('timeline') }), timelineZoom);
    const scroller = el('div', { class: 'nv-vcmp-scroll', tabindex: '0', 'aria-label': V('timeline') });
    const timeline = el('div', { class: 'nv-vcmp-timeline' }); scroller.append(timeline);
    const head = el('div', { class: 'nv-vcmp-playhead', role: 'slider', tabindex: '0', 'aria-label': V('time'), 'aria-valuemin': '0' });
    const sounds = el('div', { class: 'nv-vcmp-sounds', 'aria-hidden': 'true' });
    root.append(top, body, el('footer', { class: 'nv-vcmp-footer' }, transport, scroller), sounds);
    OCD.ui.root().append(root);
    document.documentElement.classList.add('nv-cmp-open');

    function readSources() {
      const raw = getSources?.() || {};
      return { ...Object.fromEntries(['videos', 'images', 'audios', 'texts'].map(key => [key, Array.isArray(raw[key]) ? raw[key] : []])),
        brand: raw.brand || null, parsedSubtitles: (Array.isArray(raw.texts) ? raw.texts : []).map(entry => model.parseSubtitles(entry.text)) };
    }
    function source(layer) {
      const entry = layer.asset !== null && layer.asset !== undefined ? doc.assets[layer.asset] : sources[PORTS[layer.type]]?.[layer.input]?.value;
      return entry?.url ? { ...entry, url: OCD.api.rel(entry.url) } : null;
    }
    function save(before) {
      if (!allowed(before, doc)) { doc = before; notice(); return false; }
      if (JSON.stringify(before) === JSON.stringify(doc)) return false;
      const patch = {};
      if (JSON.stringify(before.layers) !== JSON.stringify(doc.layers)) patch.layers = { layers: clone(doc.layers) };
      for (const key of ['format', 'duration', 'background']) if (before[key] !== doc[key]) patch[key] = doc[key];
      if (Object.keys(patch).length) commit(patch);
      return true;
    }
    function change(mutate) {
      if (readOnly()) return notice();
      pause();
      const before = snapshot(); mutate();
      doc.layers = model.normalizeComposition(doc).layers;
      if (save(before)) { past.push(before); if (past.length > 100) past.shift(); future.length = 0; }
      render();
    }
    function update(id, patch) {
      if (!byId(id) || protectedLayer(byId(id))) return notice();
      change(() => {
        const layer = byId(id), animated = layer.keys?.length && Object.keys(patch).some(key => model.KEY_FIELDS.includes(key));
        if (animated) {
          const keyPatch = Object.fromEntries(Object.entries(patch).filter(([key]) => model.KEY_FIELDS.includes(key)));
          Object.assign(layer, model.setKey(layer, time - layer.start, keyPatch), Object.fromEntries(Object.entries(patch).filter(([key]) => !model.KEY_FIELDS.includes(key))));
        } else Object.assign(layer, patch);
      });
    }
    function history(direction) {
      const from = direction < 0 ? past : future, to = direction < 0 ? future : past;
      if (!from.length) return;
      const next = clone(from[from.length - 1]);
      if (!allowed(doc, next)) return notice();
      pause(); const before = snapshot(); doc = next;
      if (save(before)) { from.pop(); to.push(before); }
      render();
    }
    function add(type, patch = {}) {
      if (doc.layers.length >= model.LIMITS.layers || (PORTS[type] && doc.layers.filter(layer => layer.type === type).length >= model.LIMITS[PORTS[type]])) {
        return OCD.ui.toast(V('limit'), { kind: 'warn' });
      }
      const brandFont = model.brandFonts(sources.brand)[0]?.family;
      const color = model.brandColors(sources.brand)[0]?.hex;
      change(() => {
        const layer = model.newLayer(type, doc.layers, { start: time, duration: Math.min(5, 180 - time),
          ...(type === 'subtitles' ? { x: 8, y: 80, w: 84, h: 12, size: 5, color: '#ffffff', font: brandFont || model.DEFAULT_FONT } : {}),
          ...(type === 'text' ? { text: C('text'), font: brandFont || model.DEFAULT_FONT, color: color || '#ffffff' } : {}),
          ...(type === 'shape' ? { fill: color || '#4f8cff' } : {}), ...patch });
        doc.layers.push(layer); selected = layer.id;
      });
    }
    function remove() {
      if (selectedKey && selectedKey.id === selected) {
        const layer = byId(selectedKey.id); if (!layer || protectedLayer(layer)) return;
        const at = selectedKey.at; selectedKey = null; update(layer.id, tl.deleteKey(layer, at)); return;
      }
      if (!selected || protectedLayer(byId(selected))) return;
      change(() => { doc.layers = doc.layers.filter(layer => layer.id !== selected); selected = null; });
    }
    function reorder(id, delta) {
      if (protectedLayer(byId(id))) return notice();
      change(() => {
        const index = doc.layers.findIndex(layer => layer.id === id), next = model.clamp(index + delta, 0, doc.layers.length - 1);
        doc.layers.splice(next, 0, doc.layers.splice(index, 1)[0]);
      });
    }

    /* Stage painting keeps model coordinates unscaled; CSS zoom also scales typography and masks exactly once. */
    function fit() { fitMode = true; zoom = kit.fitZoom(size(), viewport.clientWidth, viewport.clientHeight); layout(); }
    function setZoom(value) { fitMode = false; zoom = model.clamp(value, 0.05, 4); layout(); }
    function layout() {
      const canvas = size(), width = canvas.width * zoom, height = canvas.height * zoom;
      const outerW = Math.max(viewport.clientWidth, width + 144), outerH = Math.max(viewport.clientHeight, height + 144);
      Object.assign(sizer.style, { width: `${outerW}px`, height: `${outerH}px` });
      Object.assign(stage.style, { left: `${(outerW - width) / 2}px`, top: `${(outerH - height) / 2}px`, width: `${canvas.width}px`, height: `${canvas.height}px`, transform: `scale(${zoom})`, background: doc.background });
      zoomLabel.querySelector('span').textContent = `${Math.round(zoom * 100)}%`;
    }
    function stagePoint(event) {
      const rect = stage.getBoundingClientRect();
      return { x: (event.clientX - rect.left) / zoom, y: (event.clientY - rect.top) / zoom };
    }
    function buildVisual(layer) {
      const box = el('div', { class: `nv-cmp-layer nv-vcmp-layer is-${layer.type}`, dataset: { id: layer.id } });
      box.addEventListener('pointerdown', event => {
        if (event.button !== 0) return;
        selected = layer.id; selectedKey = null; pause(); root.focus({ preventScroll: true }); paintLayers(); paintProps(); paintFrame();
        startStageDrag(event, layer.id, 'move');
      });
      stage.append(box); visuals.set(layer.id, box);
      return box;
    }
    function drawLayer(layer) {
      const box = visuals.get(layer.id) || buildVisual(layer), rect = model.boxPx(layer, size());
      box.className = `nv-cmp-layer nv-vcmp-layer is-${layer.type}`;
      Object.assign(box.style, { left: `${rect.x}px`, top: `${rect.y}px`, width: `${rect.w}px`, height: `${rect.h}px` });
      let content = box.querySelector('.nv-vcmp-content');
      const tag = layer.type === 'image' ? 'img' : layer.type === 'video' ? 'video' : 'div';
      if (!content || content.tagName.toLowerCase() !== tag) {
        box.replaceChildren(); content = el(tag, { class: 'nv-vcmp-content' }); box.append(content);
      }
      if (layer.type === 'image' || layer.type === 'video') {
        const asset = source(layer);
        if (asset && content.getAttribute('src') !== asset.url) { content.src = asset.url; failedPlay.delete(content); }
        if (!asset) content.removeAttribute('src');
        box.classList.toggle('is-missing', !asset);
        content.style.objectFit = layer.fit;
        content.style.borderRadius = `${layer.radius / 100 * Math.min(rect.w, rect.h)}px`;
        content.style.transform = layer.type === 'image' ? `scale(${layer.flip_x ? -1 : 1},${layer.flip_y ? -1 : 1})` : '';
        if (layer.type === 'video') {
          content.playsInline = true; content.preload = 'auto'; content.muted = true;
          registerMedia(layer, content);
        } else { content.alt = ''; content.draggable = false; }
      } else if (layer.type === 'shape') {
        content.style.background = layer.gradient ? model.gradientCss(layer.gradient) : layer.fill;
        content.style.borderRadius = layer.shape === 'ellipse' ? '50%' : `${layer.radius / 100 * Math.min(rect.w, rect.h)}px`;
      } else {
        const px = model.fontPx(layer, size());
        if (layer.type === 'subtitles') {
          let line = content.firstElementChild;
          if (!line) { line = el('span', { class: 'nv-vcmp-subtitle-line' }, el('span')); content.replaceChildren(line); }
          line.style.backgroundColor = model.subtitleBackground(layer);
          Object.assign(line.firstElementChild.style, { color: layer.gradient ? 'transparent' : layer.color,
            backgroundImage: layer.gradient ? model.gradientCss(layer.gradient) : '', backgroundClip: 'text', WebkitBackgroundClip: 'text' });
        } else content.textContent = model.layerText(layer, sources.texts.map(entry => entry.text));
        Object.assign(content.style, { fontFamily: `"${kit.cssFamily(layer.font)}", "${kit.cssFamily(model.DEFAULT_FONT)}", sans-serif`,
          fontWeight: String(layer.weight), fontSize: `${px}px`, lineHeight: String(layer.line_height), letterSpacing: `${layer.letter_spacing}em`,
          textAlign: layer.align, color: layer.type !== 'subtitles' && layer.gradient ? 'transparent' : layer.color, backgroundImage: layer.type !== 'subtitles' && layer.gradient ? model.gradientCss(layer.gradient) : '',
          fontVariationSettings: `"opsz" ${Math.round(px)}`, fontFeatureSettings: layer.letter_spacing ? '"liga" 0, "clig" 0, "dlig" 0, "calt" 0' : '',
          textShadow: layer.shadow && !layer.gradient ? `0 ${0.04 * px}px ${0.12 * px}px rgba(0,0,0,.45)` : '',
          filter: layer.shadow && layer.gradient ? `drop-shadow(0 ${0.04 * px}px ${0.06 * px}px rgba(0,0,0,.45))` : '' });
        if (layer.type === 'subtitles') Object.assign(content.style, { fontVariationSettings: 'normal', fontFeatureSettings: 'normal',
          textShadow: layer.shadow ? '0 2px 8px #00000080' : '', filter: '' });
        content.classList.toggle('is-gradient', layer.type !== 'subtitles' && Boolean(layer.gradient));
        // Text height follows the actual font/wrapping, as on the image stage and render page.
        if (!layer.keys?.length) box.style.height = 'auto';
      }
      box.classList.toggle('is-selected', selected === layer.id);
      box.querySelectorAll('.nv-vcmp-handle, .nv-vcmp-rotate').forEach(handle => handle.remove());
      if (selected === layer.id && !protectedLayer(layer)) {
        for (const [hx, hy] of [[-1,-1],[0,-1],[1,-1],[1,0],[1,1],[0,1],[-1,1],[-1,0]]) {
          const handle = el('button', { type: 'button', class: 'nv-vcmp-handle', 'aria-label': V('resize') });
          Object.assign(handle.style, { left: `${(hx + 1) * 50}%`, top: `${(hy + 1) * 50}%`, width: `${9 / zoom}px`, height: `${9 / zoom}px` });
          handle.addEventListener('pointerdown', event => startStageDrag(event, layer.id, 'resize', hx, hy)); box.append(handle);
        }
        const rotate = el('button', { type: 'button', class: 'nv-vcmp-rotate', title: C('rotateHint'), 'aria-label': C('rotateHint') });
        Object.assign(rotate.style, { top: `${-26 / zoom}px`, width: `${12 / zoom}px`, height: `${12 / zoom}px` });
        rotate.addEventListener('pointerdown', event => startStageDrag(event, layer.id, 'rotate')); box.append(rotate);
      }
    }
    function paintStage() {
      for (const [id, node] of media) {
        const layer = byId(id), tag = layer?.type === 'video' ? 'VIDEO' : layer?.type === 'audio' ? 'AUDIO' : null;
        if (node.tagName !== tag) {
          node.pause(); node.removeAttribute('src'); node.load(); node.remove();
          gains.get(node)?.disconnect(); media.delete(id); failedPlay.delete(node);
        }
      }
      for (const [id, node] of visuals) if (!byId(id) || byId(id).type === 'audio') { node.remove(); visuals.delete(id); }
      for (const layer of doc.layers) {
        if (layer.type === 'audio') {
          let audio = media.get(layer.id);
          if (!audio) { audio = el('audio', { preload: 'metadata' }); sounds.append(audio); registerMedia(layer, audio); }
          const asset = source(layer);
          if (asset && audio.getAttribute('src') !== asset.url) { audio.src = asset.url; failedPlay.delete(audio); }
          if (!asset) audio.removeAttribute('src');
        } else { drawLayer(layer); stage.append(visuals.get(layer.id)); }
      }
      layout(); paintFrame();
    }
    function durationOf(layer) { const value = media.get(layer.id)?.duration; return Number.isFinite(value) ? value : source(layer)?.duration; }
    function paintFrame() {
      const states = new Map(model.frameState(doc, time, { durationOf, texts: sources.texts.map(entry => entry.text), parsedSubtitles: sources.parsedSubtitles }).map(state => [state.id, state]));
      const canvas = size();
      for (const [id, node] of visuals) {
        const state = states.get(id); node.style.display = state ? '' : 'none';
        if (!state) continue;
        const layer = byId(id);
        Object.assign(node.style, model.frameCss(state, canvas));
        if (isText(layer) && !layer.keys?.length) node.style.height = 'auto';
        const content = node.querySelector('.nv-vcmp-content');
        if (layer.type === 'subtitles') content.firstElementChild.firstElementChild.textContent = state.text;
        if (['image', 'video', 'shape'].includes(layer.type)) content.style.borderRadius = layer.type === 'shape' && layer.shape === 'ellipse' ? '50%' : `${Math.min(state.w * canvas.width, state.h * canvas.height) / 100 * layer.radius / 100}px`;
      }
      syncMedia(states);
      head.style.left = `${time * pxPerSecond}px`;
      head.setAttribute('aria-valuemax', String(duration())); head.setAttribute('aria-valuenow', String(time)); head.setAttribute('aria-valuetext', tl.timecode(time));
      display.textContent = `${tl.timecode(time)} / ${tl.timecode(duration())}`;
      root.dataset.time = String(time);
    }

    /* The clock only runs during playback. Scrubbing always pauses/mutes every player. The gain graph supports volume above 1,
       which HTMLMediaElement.volume cannot express, and the same fades used by the render-side sound mix. */
    let audioContext = null;
    const gains = new Map(), pendingPlay = new WeakSet(), failedPlay = new Set();
    function registerMedia(layer, node) {
      if (media.get(layer.id) === node) return;
      media.set(layer.id, node);
      node.addEventListener('loadedmetadata', () => { if (!closed) { paintFrame(); paintTimeline(); } });
      node.addEventListener('error', () => { if (!closed) hint.textContent = V('mediaError'); });
    }
    function enableSound() {
      const Context = global.AudioContext || global.webkitAudioContext;
      if (!Context) return;
      try {
        audioContext = audioContext || new Context();
        audioContext.resume().catch(() => {});
        for (const node of media.values()) if (!gains.has(node)) {
          const gain = audioContext.createGain(), input = audioContext.createMediaElementSource(node);
          input.connect(gain).connect(audioContext.destination); gains.set(node, gain);
        }
      } catch (_) { hint.textContent = V('soundUnavailable'); }
    }
    function syncMedia(states) {
      for (const [id, node] of media) {
        const layer = byId(id); if (!layer) continue;
        const active = !layer.hidden && time >= layer.start && time < model.layerEnd(layer);
        let target = layer.type === 'video' ? states.get(id)?.mediaTime : layer.trim_in + time - layer.start;
        if (active && layer.loop && durationOf(layer) > 0) target %= durationOf(layer);
        const maximum = Number.isFinite(node.duration) ? node.duration : Infinity;
        if (active && Number.isFinite(target)) {
          const wanted = model.clamp(target, 0, Math.max(0, maximum - 0.001));
          if (!playing || Math.abs(node.currentTime - wanted) > 0.12) { try { node.currentTime = wanted; } catch (_) { /* metadata pending */ } }
        }
        let gain = layer.volume;
        const elapsed = time - layer.start, remaining = model.layerEnd(layer) - time;
        const fadeIn = layer.type === 'audio' ? layer.fade_in : layer.enter.type === 'fade' ? layer.enter.duration : 0;
        const fadeOut = layer.type === 'audio' ? layer.fade_out : layer.exit.type === 'fade' ? layer.exit.duration : 0;
        if (fadeIn) gain *= model.clamp(elapsed / fadeIn, 0, 1);
        if (fadeOut) gain *= model.clamp(remaining / fadeOut, 0, 1);
        node.loop = layer.loop;
        node.muted = !playing || !active || layer.muted;
        const amplifier = gains.get(node);
        if (amplifier) { node.volume = 1; amplifier.gain.value = gain; }
        else node.volume = Math.min(1, gain);
        const exhausted = !layer.loop && Number.isFinite(target) && target >= maximum;
        if (playing && active && !exhausted && node.getAttribute('src')) {
          if (node.paused && !pendingPlay.has(node) && !failedPlay.has(node)) {
            pendingPlay.add(node);
            node.play().catch(error => {
              if (error.name !== 'AbortError') { failedPlay.add(node); if (!closed && playing) hint.textContent = V('mediaError'); }
            }).finally(() => pendingPlay.delete(node));
          }
        } else node.pause();
      }
    }
    function pause() {
      playing = false; if (clock !== null) cancelAnimationFrame(clock); clock = null;
      for (const node of media.values()) { node.pause(); node.muted = true; }
      play.querySelector('span').textContent = V('play'); play.setAttribute('aria-pressed', 'false'); play.setAttribute('aria-label', V('play')); play.title = V('play');
    }
    function togglePlay() {
      if (playing) return pause();
      if (time >= duration()) time = 0;
      failedPlay.clear(); playing = true; clockAt = performance.now(); clockTime = time; enableSound();
      play.querySelector('span').textContent = V('pause'); play.setAttribute('aria-pressed', 'true'); play.setAttribute('aria-label', V('pause')); play.title = V('pause');
      paintFrame(); clock = requestAnimationFrame(tick);
    }
    function tick(now) {
      if (!playing || closed) return;
      time = Math.min(duration(), model.frame(clockTime + (now - clockAt) / 1000));
      paintFrame();
      if (time >= duration()) pause(); else clock = requestAnimationFrame(tick);
    }
    function seek(value) { pause(); time = model.frame(model.clamp(value, 0, duration())); paintFrame(); paintProps(); }

    /* Pointer capture lives on the overlay, not on disposable bars or handles. Cancel restores the entire gesture. */
    function beginGesture(event, updateGesture, mutates = true) {
      if (event.button !== 0 || gesture) return;
      event.preventDefault(); event.stopPropagation(); pause();
      gesture = { pointer: event.pointerId, before: snapshot(), update: updateGesture, mutates };
      root.setPointerCapture?.(event.pointerId);
    }
    function onMove(event) {
      if (!gesture || gesture.pointer !== event.pointerId) return;
      if (gesture.mutates && !allowed(gesture.before, doc)) return finishGesture(event, true);
      gesture.update(event); paintFrame();
    }
    function finishGesture(event, cancelled = false) {
      if (!gesture || gesture.pointer !== event.pointerId) return;
      const { before, mutates } = gesture; gesture = null; guides.replaceChildren();
      if (root.hasPointerCapture?.(event.pointerId)) root.releasePointerCapture(event.pointerId);
      if (cancelled || event.type === 'pointercancel') doc = before;
      else if (mutates) {
        doc.layers = model.normalizeComposition(doc).layers;
        if (save(before)) { past.push(before); if (past.length > 100) past.shift(); future.length = 0; }
      }
      render();
    }
    root.addEventListener('pointermove', onMove);
    root.addEventListener('pointerup', finishGesture);
    root.addEventListener('pointercancel', finishGesture);
    function showGuides(lines) {
      guides.replaceChildren(); const origin = stage.getBoundingClientRect(), bounds = sizer.getBoundingClientRect();
      for (const line of lines) {
        const node = el('div', { class: `nv-vcmp-guide is-${line.axis}` });
        const position = line.pos;
        if (line.axis === 'x') Object.assign(node.style, { left: `${origin.left - bounds.left + position * zoom}px`, top: `${origin.top - bounds.top}px`, height: `${size().height * zoom}px` });
        else Object.assign(node.style, { top: `${origin.top - bounds.top + position * zoom}px`, left: `${origin.left - bounds.left}px`, width: `${size().width * zoom}px` });
        guides.append(node);
      }
    }
    function startStageDrag(event, id, mode, hx = 0, hy = 0) {
      const layer = byId(id); if (!layer || protectedLayer(layer) || event.button !== 0) return;
      root.focus({ preventScroll: true });
      const values = model.keyValues(layer, time - layer.start);
      const original = { ...clone(layer), ...values };
      const start = stagePoint(event), origin = model.boxPx(original, size(), isText(layer) && !layer.keys?.length ? visuals.get(id).offsetHeight : undefined);
      const animated = model.frameState({ layers: [layer] }, time)[0];
      const centre = { x: origin.x + origin.w / 2 + (animated?.dx || 0) / 100 * size().width, y: origin.y + origin.h / 2 + (animated?.dy || 0) / 100 * size().height };
      const angle = Math.atan2(start.y - centre.y, start.x - centre.x);
      const targets = model.snapTargets(size(), doc.layers.filter(other => other.id !== id && !other.hidden && other.type !== 'audio').map(other => model.bounds(model.boxPx(other, size()), other.rotation)));
      beginGesture(event, move => {
        const current = byId(id), point = stagePoint(move), dx = point.x - start.x, dy = point.y - start.y;
        if (protectedLayer(current)) return;
        let box = { ...origin }, lines = [];
        if (mode === 'rotate') {
          const value = kit.rotateValue(original.rotation, Math.atan2(point.y - centre.y, point.x - centre.x) - angle, move.shiftKey);
          applyStagePatch(current, { rotation: value });
        } else {
          if (mode === 'move') {
            const moved = kit.moveBox(origin, original.rotation, dx, dy, targets, 6 / zoom, move);
            box = moved.box; lines = moved.guides;
          } else {
            const resized = kit.resizeBox({ origin, layer: isText(layer) ? { ...original, type: layer.keys?.length ? 'shape' : 'text' } : original, start, point, event: move, hx, hy, targets, threshold: 6 / zoom });
            box = resized.box; lines = resized.guides;
            if (isText(current) && !current.keys?.length) current.size = resized.size;
          }
          applyStagePatch(current, model.fromPx(box, size()));
        }
        drawLayer(current); showGuides(lines);
      });
    }

    function applyStagePatch(layer, patch) {
      Object.assign(layer, layer.keys?.length ? model.setKey(layer, time - layer.start, patch) : model.normalizeLayer({ ...layer, ...patch }));
    }

    /* A row per layer, ordered exactly like the layer list. Timeline dimensions are frozen for a gesture so auto duration
       cannot change the coordinate system while the last clip is being moved. */
    function paintTimeline() {
      timeline.replaceChildren(); timeline.style.width = `${Math.max(duration() + 2, 10) * pxPerSecond}px`;
      const ruler = el('div', { class: 'nv-vcmp-ruler' });
      const step = pxPerSecond < 30 ? 5 : 1;
      for (let second = 0; second <= Math.max(duration() + 2, 10); second += step) {
        const label = el('span', { text: `${second}s` }); label.style.left = `${second * pxPerSecond}px`; ruler.append(label);
      }
      ruler.addEventListener('pointerdown', event => startScrub(event)); timeline.append(ruler);
      for (const layer of ordered()) {
        const row = el('div', { class: 'nv-vcmp-track', dataset: { id: layer.id } });
        const bar = el('div', { class: `nv-vcmp-bar is-${layer.type}${selected === layer.id ? ' is-selected' : ''}${layer.hidden ? ' is-hidden' : ''}${protectedLayer(layer) ? ' is-locked' : ''}`, dataset: { id: layer.id }, tabindex: '0', role: 'group', 'aria-label': nameOf(layer) });
        placeBar(bar, layer);
        const label = el('span', { class: 'nv-vcmp-bar-name', text: nameOf(layer) });
        bar.append(label);
        for (const cue of layer.type === 'subtitles' ? model.subtitleCues(layer, sources.texts.map(entry => entry.text), sources.parsedSubtitles) : []) {
          const segment = el('span', { class: 'nv-vcmp-cue', title: cue.text, 'aria-hidden': 'true' });
          Object.assign(segment.style, { left: `${cue.start / layer.duration * 100}%`, width: `${Math.max(0, Math.min(layer.duration, cue.end) - cue.start) / layer.duration * 100}%` });
          if (cue.start < layer.duration) bar.append(segment);
        }
        for (const key of layer.keys || []) {
          const marker = el('button', { type: 'button', class: `nv-vcmp-key${selectedKey?.id === layer.id && selectedKey.at === key.at ? ' is-selected' : ''}`,
            'aria-label': `${V('keyframe')} ${tl.timecode(key.at)}`, title: tl.timecode(key.at), dataset: { at: String(key.at) } });
          marker.style.left = `${key.at / layer.duration * 100}%`;
          marker.addEventListener('pointerdown', event => startKeyDrag(event, layer.id, key.at, marker));
          marker.addEventListener('focus', () => { selected = layer.id; selectedKey = { id: layer.id, at: key.at }; });
          marker.addEventListener('keydown', event => {
            if (['Delete', 'Backspace'].includes(event.key)) { event.preventDefault(); event.stopPropagation(); selected = layer.id; selectedKey = { id: layer.id, at: key.at }; remove(); }
            else if (['ArrowLeft', 'ArrowRight'].includes(event.key)) {
              event.preventDefault(); event.stopPropagation();
              const delta = (event.key === 'ArrowRight' ? 1 : -1) / model.FPS;
              selectedKey = { id: layer.id, at: model.frame(model.clamp(key.at + delta, 0, layer.duration)) };
              update(layer.id, tl.moveKey(byId(layer.id), key.at, delta));
            }
          });
          bar.append(marker);
        }
        for (const edge of ['left', 'right']) {
          const handle = el('button', { type: 'button', class: `nv-vcmp-trim is-${edge}`, 'aria-label': V(edge === 'left' ? 'trimStart' : 'trimEnd') });
          handle.disabled = protectedLayer(layer);
          handle.addEventListener('pointerdown', event => startTimeDrag(event, layer.id, edge)); bar.append(handle);
        }
        bar.addEventListener('pointerdown', event => startTimeDrag(event, layer.id, 'move'));
        bar.addEventListener('focus', () => {
          if (selected === layer.id) return;
          selected = layer.id; selectedKey = null; paintLayers(); paintProps(); paintStage();
          timeline.querySelectorAll('.nv-vcmp-bar').forEach(node => node.classList.toggle('is-selected', node.dataset.id === selected));
        });
        bar.addEventListener('keydown', event => {
          if (!['ArrowLeft', 'ArrowRight'].includes(event.key) || protectedLayer(byId(layer.id))) return;
          event.preventDefault(); event.stopPropagation();
          update(layer.id, tl.edit(byId(layer.id), (event.key === 'ArrowRight' ? 1 : -1) * (event.shiftKey ? 1 : 1 / model.FPS), 'move', { snapping: false }));
        });
        row.addEventListener('pointerdown', event => { if (event.target === row) startScrub(event); });
        row.append(bar); timeline.append(row);
        if (layer.type === 'audio') paintWave(bar, layer);
      }
      timeline.append(head); paintFrame();
    }
    function startKeyDrag(event, id, at, marker) {
      if (event.button !== 0) return;
      event.stopPropagation(); selected = id; selectedKey = { id, at };
      root.focus({ preventScroll: true }); seek(byId(id).start + at); paintLayers(); paintStage();
      const original = clone(byId(id)), x = event.clientX, scroll = scroller.scrollLeft;
      if (protectedLayer(original)) return;
      beginGesture(event, move => {
        if (protectedLayer(byId(id))) return;
        const delta = (move.clientX - x + scroller.scrollLeft - scroll) / pxPerSecond;
        const next = model.frame(model.clamp(at + delta, 0, original.duration));
        Object.assign(byId(id), tl.moveKey(original, at, delta)); selectedKey = { id, at: next };
        marker.style.left = `${next / original.duration * 100}%`; marker.dataset.at = String(next);
        time = model.frame(original.start + next);
      });
    }
    function placeBar(bar, layer) {
      bar.style.left = `${layer.start * pxPerSecond}px`; bar.style.width = `${Math.max(1, layer.duration * pxPerSecond)}px`;
      bar.dataset.start = String(layer.start); bar.dataset.duration = String(layer.duration);
    }
    function paintWave(bar, layer) {
      const asset = source(layer); if (!asset) return;
      if (!waveData.has(asset.url)) {
        waveData.set(asset.url, null);
        OCD.waveform.peaksOf(asset).then(peaks => { waveData.set(asset.url, peaks); if (!closed && !gesture) paintTimeline(); });
        return;
      }
      const peaks = waveData.get(asset.url); if (!peaks) return;
      const canvas = el('canvas', { class: 'nv-vcmp-wave', 'aria-hidden': 'true' });
      const width = Math.max(1, Math.min(8192, Math.round(layer.duration * pxPerSecond))), height = 30;
      canvas.width = width; canvas.height = height; bar.prepend(canvas);
      const ctx = canvas.getContext('2d'); if (!ctx) return;
      ctx.fillStyle = getComputedStyle(canvas).color;
      const real = durationOf(layer) || asset.duration || layer.duration + layer.trim_in;
      for (let x = 0; x < width; x++) {
        const sample = OCD.waveform.sample(peaks, layer.trim_in + x / width * layer.duration, real, layer.loop);
        const h = Math.max(1, sample * (height - 2)); ctx.fillRect(x, (height - h) / 2, 1, h);
      }
    }
    function startTimeDrag(event, id, edge) {
      if (event.button !== 0) return;
      // Stop at a trim handle even when it is protected; never reinterpret it as a bar move.
      event.stopPropagation();
      selected = id; selectedKey = null; pause(); root.focus({ preventScroll: true }); paintLayers(); paintProps(); paintStage();
      timeline.querySelectorAll('.nv-vcmp-bar').forEach(bar => bar.classList.toggle('is-selected', bar.dataset.id === id));
      const layer = byId(id); if (protectedLayer(layer)) return;
      const original = clone(layer), pointerX = event.clientX, scrollX = scroller.scrollLeft;
      const points = tl.targets(doc.layers, id, time), bar = timeline.querySelector(`.nv-vcmp-bar[data-id="${id}"]`);
      beginGesture(event, move => {
        if (protectedLayer(byId(id))) return;
        const delta = (move.clientX - pointerX + scroller.scrollLeft - scrollX) / pxPerSecond;
        const patch = tl.edit(original, delta, edge, { points, threshold: 6 / pxPerSecond, snapping: !move.metaKey && !move.ctrlKey });
        Object.assign(byId(id), model.normalizeLayer({ ...original, ...patch })); placeBar(bar, byId(id));
      });
    }
    function startScrub(event) {
      root.focus({ preventScroll: true });
      const position = move => (move.clientX - timeline.getBoundingClientRect().left) / pxPerSecond;
      seek(position(event)); beginGesture(event, move => seek(position(move)), false);
    }
    head.addEventListener('pointerdown', startScrub);
    head.addEventListener('keydown', event => {
      if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        event.preventDefault(); event.stopPropagation(); seek(time + (event.key === 'ArrowRight' ? 1 : -1) / model.FPS);
      }
    });

    /* Inputs and properties use the image stage's field factories, including branding swatches and font catalogue. */
    function select(id) { selected = id; selectedKey = null; paintLayers(); paintProps(); paintStage(); paintTimeline(); }
    function paintLayers() {
      left.replaceChildren(el('h3', { text: C('layers') }));
      const addBar = el('div', { class: 'nv-cmp-add nv-vcmp-add' }, button(C('addText'), () => add('text'), 'text'), button(C('addShape'), () => add('shape'), 'shape'), button(V('subtitles'), () => add('subtitles')));
      const blocks = el('details', { class: 'nv-vcmp-blocks' }, el('summary', { text: V('blocks') }));
      for (const name of model.BLOCKS) blocks.append(button(V(`block.${name}`), () => addBlock(name)));
      left.append(addBar, blocks);
      for (const type of ['video', 'image', 'audio']) {
        const entries = sources[PORTS[type]];
        if (!entries.length) continue;
        const choices = el('div', { class: 'nv-vcmp-inputs' }, el('h4', { text: type === 'image' ? C('image') : V(type) }));
        entries.forEach((entry, index) => choices.append(button(`${index + 1} · ${entry.label || (type === 'image' ? C('image') : V(type))}`, () => add(type, { input: index }))));
        left.append(choices);
      }
      if (sources.texts.length) {
        const choices = el('div', { class: 'nv-vcmp-inputs' }, el('h4', { text: C('text') }));
        sources.texts.forEach((entry, index) => choices.append(button(`${index + 1} · ${entry.label || C('text')}`, () => add('text', { text_input: index })))); left.append(choices);
      }
      const list = el('div', { class: 'nv-cmp-list' });
      for (const layer of ordered()) {
        const row = el('div', { class: `nv-cmp-row nv-vcmp-row${selected === layer.id ? ' is-selected' : ''}${layer.hidden ? ' is-hidden' : ''}`, dataset: { id: layer.id } });
        const selectBtn = button(nameOf(layer), () => select(layer.id)); selectBtn.classList.add('nv-vcmp-name');
        const visible = button(V('visibility'), () => update(layer.id, { hidden: !layer.hidden }), layer.hidden ? 'eye-off' : 'eye');
        visible.setAttribute('aria-pressed', String(!layer.hidden)); visible.disabled = protectedLayer(layer);
        const lock = button(V('lock'), () => {
          if (!manage() || readOnly()) return notice();
          change(() => { byId(layer.id).locked = !byId(layer.id).locked; });
        }, layer.locked ? 'lock' : 'unlock'); lock.disabled = !manage() || readOnly(); lock.setAttribute('aria-pressed', String(layer.locked));
        const up = button(V('up'), () => reorder(layer.id, 1), 'chevron-up'); up.disabled = protectedLayer(layer) || doc.layers.indexOf(layer) === doc.layers.length - 1;
        const down = button(V('down'), () => reorder(layer.id, -1), 'chevron-down'); down.disabled = protectedLayer(layer) || doc.layers.indexOf(layer) === 0;
        row.append(selectBtn, visible, lock, up, down); list.append(row);
      }
      if (!doc.layers.length) list.append(el('p', { class: 'nv-hint', text: V('empty') }));
      const stageButton = button(C('stage'), () => select(null));
      left.append(list, stageButton);
      if (readOnly()) {
        OCD.ui.readOnlyControls(left, { observe: false });
        left.querySelectorAll('.nv-vcmp-name').forEach(node => { node.disabled = false; });
        stageButton.disabled = false;
      }
    }
    const options = values => values.map(value => ({ value, label: String(value) }));
    const grid = (...children) => el('div', { class: 'nv-cmp-grid' }, ...children);
    function numeric(layer, key, labelText, constraints = {}) {
      const value = layer.keys?.length && model.KEY_FIELDS.includes(key) ? model.keyValues(layer, time - layer.start)[key] : layer[key];
      return numberField(labelText, value, value => update(layer.id, { [key]: value }), { digits: 2, ...constraints });
    }
    function timeField(layer, key, labelText) { return numeric(layer, key, labelText, { min: key === 'duration' ? 1 / model.FPS : 0, max: 180, step: 1 / model.FPS, digits: 3, suffix: 's' }); }
    function textField(labelText, value, onChange, multiline = false) {
      const input = el(multiline ? 'textarea' : 'input', { class: 'nv-input', 'aria-label': labelText }); input.value = value;
      input.addEventListener('change', () => onChange(input.value));
      return el('label', { class: 'nv-cmp-field is-wide' }, el('span', { text: labelText }), input);
    }
    function paintProps() {
      props.replaceChildren(); const layer = byId(selected);
      if (!layer) {
        props.append(section(C('stage'), selectField(T('nodes.param.format'), options(Object.keys(model.FORMATS)), doc.format, value => change(() => { doc.format = value; if (fitMode) fit(); })),
          selectField(V('durationMode'), [{ value: 'auto', label: V('auto') }, { value: 'fixed', label: V('fixed') }], doc.duration === 'auto' ? 'auto' : 'fixed', value => change(() => { doc.duration = value === 'auto' ? 'auto' : duration(); })),
          ...(doc.duration === 'auto' ? [] : [numberField(V('duration'), Number(doc.duration), value => change(() => { doc.duration = model.frame(model.clamp(value, 1, 180)); }), { min: 1, max: 180, step: 1 / model.FPS, digits: 3, suffix: 's' })]),
          colorField(T('nodes.param.background'), doc.background, value => change(() => { doc.background = value.slice(0, 7); }))));
        if (readOnly()) OCD.ui.readOnlyControls(props, { observe: false }); return;
      }
      props.append(section(nameOf(layer), textField(V('name'), layer.name, value => update(layer.id, { name: value })), grid(timeField(layer, 'start', V('start')), timeField(layer, 'duration', V('duration')))));
      for (const key of ['enter', 'exit']) {
        props.append(section(V(key), selectField(V('animation'), model.ANIMATIONS.map(value => ({ value, label: V(`animation.${value}`) })), layer[key].type, value => update(layer.id, { [key]: { type: value, duration: value === 'none' ? 0 : layer[key].duration || Math.min(0.5, layer.duration / 2) } })),
          numberField(V('duration'), layer[key].duration, value => update(layer.id, { [key]: { ...layer[key], duration: model.frame(value) } }), { min: 0, max: layer.duration / 2, step: 1 / model.FPS, digits: 3, suffix: 's' })));
      }
      if (layer.type !== 'audio') {
        props.append(section(C('position'), grid(...['x','y','w','h'].map(key => numeric(layer, key, key.toUpperCase(), { step: 0.1, suffix: '%' })), numeric(layer, 'rotation', C('rotation')), numeric(layer, 'scale', V('scale'), { min: 0.05, max: 10, step: 0.05 }), numeric(layer, 'opacity', C('opacity'), { min: 0, max: 1, step: 0.05 }))));
      }
      if (layer.type !== 'audio') paintKeys(layer);
      if (PORTS[layer.type]) {
        const entries = sources[PORTS[layer.type]], choices = entries.map((entry, index) => ({ value: `input:${index}`, label: `${index + 1} · ${entry.label || V('source')}` }));
        doc.assets.forEach((asset, index) => { if (asset?.type === layer.type) choices.push({ value: `asset:${index}`, label: T('nodes.composer.storedFile', { n: index + 1 }) }); });
        const current = layer.asset !== null && layer.asset !== undefined ? `asset:${layer.asset}` : `input:${layer.input}`;
        if (!choices.some(choice => choice.value === current)) choices.push({ value: current, label: V('missing') });
        props.append(section(C('source'), selectField(C('source'), choices, current, value => {
          const [kind, index] = value.split(':'); update(layer.id, kind === 'asset' ? { asset: Number(index) } : { input: Number(index), asset: null });
        })));
      }
      if (layer.type === 'image' || layer.type === 'video') {
        props.append(button(V('crossfade'), () => change(() => { doc.layers = model.crossfadeWithPrevious(doc.layers, layer.id, 0.5); })));
        props.append(section(C('look'), selectField(C('fit'), model.FITS.map(value => ({ value, label: C(`fit.${value}`) })), layer.fit, value => update(layer.id, { fit: value })), numeric(layer, 'radius', C('radius'), { min: 0, max: 50 }),
          ...(layer.type === 'image' ? [toggleField(C('flipH'), layer.flip_x, value => update(layer.id, { flip_x: value })), toggleField(C('flipV'), layer.flip_y, value => update(layer.id, { flip_y: value }))] : [])));
      }
      if (layer.type === 'video' || layer.type === 'audio') {
        props.append(section(V('sound'), timeField(layer, 'trim_in', V('trimIn')), numeric(layer, 'volume', V('volume'), { min: 0, max: 2, step: 0.05 }),
          toggleField(V('muted'), layer.muted, value => update(layer.id, { muted: value })), toggleField(V('loop'), layer.loop, value => update(layer.id, { loop: value })),
          ...(layer.type === 'audio' ? [timeField(layer, 'fade_in', V('fadeIn')), timeField(layer, 'fade_out', V('fadeOut'))] : [])));
      }
      if (isText(layer)) {
        const fonts = [...new Set([...model.brandFonts(sources.brand).map(font => font.family), ...model.FONTS.map(font => font.family), layer.font])];
        props.append(section(C('text'), selectField(C('textSource'), [{ value: '', label: layer.type === 'subtitles' ? V('ownCues') : C('ownText') }, ...sources.texts.map((entry, index) => ({ value: String(index), label: entry.label || `${index + 1}` }))], layer.text_input === null ? '' : String(layer.text_input), value => update(layer.id, { text_input: value === '' ? null : Number(value) })),
          ...(layer.text_input === null && layer.type === 'text' ? [textField(C('text'), layer.text, value => update(layer.id, { text: value }), true)] : []),
          selectField(C('font'), options(fonts), layer.font, value => update(layer.id, { font: value })),
          numeric(layer, 'weight', C('weight'), { min: 100, max: 1000, step: 100 }),
          numeric(layer, 'size', C('size'), { min: 0.2, max: 100, step: 0.1, suffix: '%' }),
          numeric(layer, 'line_height', C('lineHeight'), { min: 0.5, max: 4, step: 0.05 }),
          numeric(layer, 'letter_spacing', C('letterSpacing'), { min: -0.2, max: 1, step: 0.01 }),
          selectField(C('alignText'), model.ALIGNS.map(value => ({ value, label: C(`textAlign.${value}`) })), layer.align, value => update(layer.id, { align: value })),
          toggleField(C('uppercase'), layer.uppercase, value => update(layer.id, { uppercase: value })), toggleField(C('shadow'), layer.shadow, value => update(layer.id, { shadow: value }))));
        paintFill(layer, 'color');
        if (layer.type === 'subtitles') paintSubtitles(layer);
      }
      if (layer.type === 'shape') {
        props.append(section(C('shape'), segmented(model.SHAPES.map(value => ({ value, label: C(value === 'rect' ? 'rect' : 'ellipse') })), layer.shape, value => update(layer.id, { shape: value })), numeric(layer, 'radius', C('radius'), { min: 0, max: 50 })));
        paintFill(layer, 'fill');
      }
      props.append(button(C('duplicate'), () => {
        if (protectedLayer(byId(layer.id))) return notice();
        add(layer.type, { ...clone(byId(layer.id)), x: (layer.x || 0) + 2, y: (layer.y || 0) + 2 });
      }, 'copy'), button(C('delete'), () => { selectedKey = null; remove(); }, 'trash'));
      if (protectedLayer(layer)) OCD.ui.readOnlyControls(props, { observe: false });
    }
    function addBlock(name) {
      const whole = name === 'progress-bar';
      try {
        const layers = model.blockLayers(name, { start: whole ? 0 : time,
          duration: whole ? duration() : Math.min(name === 'end-card' ? 3 : 4, 180 - time),
          canvas: size(), brand: sources.brand, layers: doc.layers,
          labels: Object.fromEntries(['name', 'role', 'title', 'subtitle', 'cta', 'button'].map(key => [key, V(`label.${key}`)])) });
        change(() => { doc.layers.push(...layers); selected = layers[layers.length - 1]?.id || selected; selectedKey = null; });
      } catch (error) {
        if (error.code !== 'VIDEO_COMPOSER_LIMIT') throw error;
        OCD.ui.toast(V('limit'), { kind: 'warn' });
      }
    }
    function paintKeys(layer) {
      const keys = section(V('keys'), button(V('setKey'), () => {
        if (layer.keys.length >= model.LIMITS.keys && !layer.keys.some(key => key.at === model.frame(model.clamp(time - layer.start, 0, layer.duration)))) return OCD.ui.toast(V('keyLimit'), { kind: 'warn' });
        update(layer.id, { keys: model.setKey(layer, time - layer.start, model.keyValues(layer, time - layer.start)).keys });
      }));
      for (const key of layer.keys) {
        const pick = button(tl.timecode(key.at), () => { selectedKey = { id: layer.id, at: key.at }; seek(layer.start + key.at); paintTimeline(); });
        keys.append(el('div', { class: 'nv-vcmp-key-row' }, pick,
          selectField(V('ease'), model.EASES.map(value => ({ value, label: V(`ease.${value}`) })), key.ease,
            ease => update(layer.id, { keys: layer.keys.map(entry => entry.at === key.at ? { ...entry, ease } : entry) })),
          button(V('removeKey'), () => update(layer.id, tl.deleteKey(layer, key.at)), 'trash')));
      }
      props.append(keys);
    }
    function paintSubtitles(layer) {
      const own = layer.text_input === null;
      const lines = section(V('subtitles'),
        toggleField(V('box'), layer.box_color !== null, value => update(layer.id, { box_color: value ? '#000000' : null })),
        ...(layer.box_color ? [colorField(V('boxColor'), layer.box_color, value => update(layer.id, { box_color: value.slice(0, 7) }))] : []),
        numeric(layer, 'box_opacity', V('boxOpacity'), { min: 0, max: 1, step: 0.05 }));
      const file = el('input', { type: 'file', accept: '.srt,.vtt,text/vtt,text/plain', hidden: true, 'aria-label': V('importSubtitles') });
      file.addEventListener('change', () => {
        if (!file.files?.[0]) return;
        const reader = new FileReader();
        reader.onload = () => { if (!closed && byId(layer.id)) update(layer.id, { cues: model.parseSubtitles(String(reader.result)), text_input: null }); };
        reader.onerror = () => OCD.ui.toast(V('subtitleReadError'), { kind: 'warn' });
        reader.readAsText(file.files[0]);
      });
      lines.append(file, button(V('importSubtitles'), () => file.click()));
      if (own) {
        const addCue = at => {
          if (layer.cues.length >= model.LIMITS.cues) return OCD.ui.toast(V('cueLimit'), { kind: 'warn' });
          const start = model.frame(model.clamp(at, 0, layer.duration - 1 / model.FPS));
          update(layer.id, { cues: [...layer.cues, { start, end: Math.min(layer.duration, model.frame(start + 2)), text: V('newCue') }] });
        };
        lines.append(button(V('cueHere'), () => addCue(time - layer.start)), button(V('addCue'), () => addCue(layer.cues[layer.cues.length - 1]?.end || 0)));
        layer.cues.forEach((cue, index) => {
          const patch = value => update(layer.id, { cues: layer.cues.map((entry, n) => n === index ? { ...entry, ...value } : entry) });
          lines.append(el('div', { class: 'nv-vcmp-cue-row' }, grid(
            numberField(V('start'), cue.start, start => patch({ start }), { min: 0, max: layer.duration, step: 1 / model.FPS, digits: 3 }),
            numberField(V('end'), cue.end, end => patch({ end }), { min: 0, max: layer.duration, step: 1 / model.FPS, digits: 3 })),
            textField(V('cueText'), cue.text, text => patch({ text }), true),
            button(V('removeCue'), () => update(layer.id, { cues: layer.cues.filter((_, n) => n !== index) }), 'trash')));
        });
      }
      props.append(lines);
    }
    function paintFill(layer, key) {
      const gradient = layer.gradient;
      const fields = section(C(key), colorField(C(key), layer[key], value => update(layer.id, { [key]: value })),
        toggleField(C('paint.gradient'), Boolean(gradient), value => update(layer.id, { gradient: value ? model.gradientFrom(layer[key]) : null })));
      if (gradient) {
        fields.append(selectField(C('paint.gradient'), model.GRADIENTS.map(value => ({ value, label: C(`gradient.${value}`) })), gradient.type, value => update(layer.id, { gradient: { ...gradient, type: value } })),
          numberField(C('gradient.angle'), gradient.angle, value => update(layer.id, { gradient: { ...gradient, angle: value } }), { min: 0, max: 360 }));
        gradient.stops.forEach((stop, index) => {
          const patch = value => update(layer.id, { gradient: { ...gradient, stops: gradient.stops.map((entry, n) => n === index ? { ...entry, ...value } : entry) } });
          fields.append(colorField(T('nodes.composer.gradient.stop', { n: index + 1 }), stop.color, value => patch({ color: value })),
            numberField(C('gradient.position'), stop.at, value => patch({ at: value }), { min: 0, max: 100 }));
          if (gradient.stops.length > 2) fields.append(button(C('gradient.removeStop'), () => update(layer.id, { gradient: { ...gradient, stops: gradient.stops.filter((_, n) => n !== index) } }), 'minus'));
        });
        if (gradient.stops.length < 6) fields.append(button(C('gradient.addStop'), () => update(layer.id, { gradient: { ...gradient, stops: [...gradient.stops, { at: 50, color: layer[key] }] } }), 'plus'));
        fields.append(button(C('gradient.reverse'), () => update(layer.id, { gradient: { ...gradient, stops: gradient.stops.map(stop => ({ ...stop, at: 100 - stop.at })).reverse() } })));
      }
      props.append(fields);
    }
    function render() {
      if (closed) return;
      if (selected && !byId(selected)) selected = null;
      time = model.frame(Math.min(time, duration()));
      undo.disabled = !past.length || !allowed(doc, past[past.length - 1]); redo.disabled = !future.length || !allowed(doc, future[future.length - 1]);
      paintLayers(); paintProps(); paintStage(); paintTimeline();
      if (fitMode) fit();
      hint.textContent = readOnly() ? T('nodes.lock.notice') : V('hint');
    }
    function onKey(event) {
      if (closed) return;
      // Keep node-view shortcuts out of this dialog, including edits typed into property inputs.
      event.stopPropagation();
      if (event.key === 'Tab') {
        const focusable = [...root.querySelectorAll('button, input, select, textarea, [tabindex="0"]')].filter(node => !node.disabled && node.getClientRects().length);
        const first = focusable[0], last = focusable[focusable.length - 1];
        if (event.shiftKey && (document.activeElement === first || document.activeElement === root)) { event.preventDefault(); last?.focus(); }
        else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
        return;
      }
      if (event.key === 'Escape') { event.preventDefault(); if (gesture) finishGesture({ pointerId: gesture.pointer }, true); else close(); return; }
      if (event.target.closest('input,textarea,select,[contenteditable="true"]')) return;
      const mod = event.metaKey || event.ctrlKey;
      if (event.code === 'Space') { event.preventDefault(); togglePlay(); }
      else if (mod && event.key.toLowerCase() === 'z') { event.preventDefault(); history(event.shiftKey ? 1 : -1); }
      else if (mod && event.key.toLowerCase() === 'y') { event.preventDefault(); history(1); }
      else if (mod && event.key === '0') { event.preventDefault(); fit(); }
      else if (event.key === 'Delete' || event.key === 'Backspace') { event.preventDefault(); remove(); }
      else if (event.key === 'Home') { event.preventDefault(); seek(0); }
      else if (event.key === 'End') { event.preventDefault(); seek(duration()); }
    }
    function onResize() { if (fitMode) fit(); else layout(); }
    function refreshSources() {
      if (closed) return;
      if (gesture) finishGesture({ pointerId: gesture.pointer }, true);
      const node = getNode(); if (!node) return close();
      sources = readSources();
      doc.assets = Array.isArray(node.params?.assets) ? clone(node.params.assets) : [];
      // Graph events may be our own commits. Adopt only authoritative node state; never write it back while refreshing.
      if (node.params?.layers !== undefined) doc.layers = model.normalizeComposition(node.params.layers).layers;
      for (const key of ['format', 'duration', 'background']) if (node.params?.[key] !== undefined) doc[key] = node.params[key];
      kit.ensureFonts(sources.brand, () => { if (!closed) paintStage(); }); render();
    }
    function close() {
      if (closed) return;
      if (root.contains(document.activeElement)) document.activeElement.blur();
      if (gesture) finishGesture({ pointerId: gesture.pointer }, true);
      pause(); closed = true; root.removeEventListener('keydown', onKey); global.removeEventListener('resize', onResize);
      for (const node of media.values()) { node.removeAttribute('src'); node.load(); }
      audioContext?.close().catch(() => {});
      root.remove(); document.documentElement.classList.remove('nv-cmp-open'); previousFocus?.focus();
      if (openEditor === api) openEditor = null;
    }
    stage.addEventListener('pointerdown', event => { if (event.target === stage) select(null); });
    viewport.addEventListener('wheel', event => {
      if (event.ctrlKey || event.metaKey) { event.preventDefault(); setZoom(zoom * Math.exp(-event.deltaY * 0.0025)); }
    }, { passive: false });
    root.addEventListener('keydown', onKey); global.addEventListener('resize', onResize);
    const api = { close, refreshSources, nodeId, seek, get layers() { return clone(doc.layers); }, get time() { return time; } };
    kit.ensureFonts(sources.brand, () => { if (!closed) paintStage(); });
    render(); root.focus(); requestAnimationFrame(() => { if (!closed) fit(); });
    return api;
  }
  OCD.videoComposer = { open, current: () => openEditor };
})(window);
