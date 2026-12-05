// The cable-news frame adapts the shared view. Every entrance, pulse and crawl is a function of song time, including reverse seeks and chunks.
(function () {
  'use strict';
  const data = window.__HUD_DATA;
  const g = data.graphics;
  const slots = g.slots;
  const View = window.HudView;
  const drawn = View.render;
  const by = (id) => document.getElementById(id);
  const frame = by('l-news');
  const crawl = by('news-crawl');
  const group = by('news-crawl-a');
  const pad = (n) => String(n).padStart(2, '0');
  const headlines = slots.headlines.length ? slots.headlines : [slots.headline];
  const items = headlines.map((line) => `<span class="crawl-item">${View.esc(line)}</span><span class="crawl-sep">◆</span>`).join('');
  group.innerHTML = items;
  by('news-crawl-b').innerHTML = items;
  const vocal = `<span class="news-vocal"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M1 17h4v6H1zM7 6h4v17H7zM13 12h4v11h-4zM19 3h4v20h-4z"/></svg>${View.esc(slots.vocal)}</span>`;
  const ease = (time, delay, seconds) => 1 - Math.pow(1 - Math.min(1, Math.max(0, (time - delay) / seconds)), 4);
  function enter(id, time, delay, seconds, axis, distance) {
    const p = ease(time, delay, seconds);
    const element = by(id);
    element.style.transform = `translate${axis}(${(1 - p) * distance}px)`;
    element.style.opacity = String(p);
  }
  // The name in the lower third follows the voice: a cut of the guest or a guest line (voice 'choir') names the guest, a duet both, everything else the lead.
  function singerName(t) {
    if (!g.hasGuest || !slots.guest) return slots.lead;
    const cut = (g.cuts || []).find((part) => part.start <= t + 1e-6 && t < part.end);
    if (cut && cut.voice === 'duet') return `${slots.lead} & ${slots.guest}`;
    if (cut && cut.voice === 'guest') return slots.guest;
    const line = (g.lines || []).find((part) => part.start <= t + 1e-6 && t < part.end);
    return line && line.voice === 'choir' ? slots.guest : slots.lead;
  }
  View.render = function (state) {
    const out = drawn(state);
    out.hud = '';
    // Use the style's measured faces and sizes for the shared devices, and keep the existing karaoke state/timing.
    out.dev = View.devicesHtml(state.devices, state.cut ? state.cut.subject : 'center', View.contextOf(g.theme));
    if (out.kar) out.kar = out.kar.replace(/(<div class="band"[^>]*>)/, `$1${vocal}`);
    out.ink = 'light';
    frame.hidden = Boolean(state.endcard);
    const t = state.t;
    const seconds = Math.max(0, Math.floor(t + 1e-6));
    by('news-time').textContent = `${pad(Math.floor(seconds / 60))}:${pad(seconds % 60)}`;
    const chapter = (g.hud.chapters || []).filter((part) => part.start <= t + 1e-6 && t < part.end).pop();
    by('news-meta').textContent = `CUT ${pad(state.cut ? state.cut.index + 1 : 0)} / ${pad(g.cutsTotal)}`;
    by('news-lead').textContent = singerName(t);
    const line = (g.lines || []).filter((part) => part.start <= t + 1e-6).pop();
    const rotating = headlines[Math.floor(t / 6) % headlines.length];
    const headline = !slots.customHeadlines && line ? line.words.map((word) => word.text).join(' ') : rotating;
    by('news-developing').textContent = headline;
    by('news-subheadline').textContent = chapter ? chapter.name : g.hud.title;
    by('news-headline').textContent = rotating;
    // Width is read after the embedded face has loaded by the renderer; fallback supports the DOM-free test harness.
    const width = group.offsetWidth || 1705;
    crawl.style.transform = `translateX(${-((t * width / window.HudThemes.get(g.theme).vars['crawl-seconds']) % width)}px)`;
    const local = Math.max(0, t - (g.start || 0));
    enter('news-breaking', local, 0.26, 0.65, 'X', -760);
    enter('news-lower', local, 0.18, 0.5, 'X', -48);
    enter('news-ticker', local, 0.1, 0.5, 'Y', 96);
    const pulse = (period) => String(0.3 + 0.7 * (0.5 + 0.5 * Math.cos(t * Math.PI * 2 / period)));
    by('news-alert').style.opacity = pulse(1);
    by('news-live-dot').style.opacity = pulse(1.1);
    return out;
  };
})();
