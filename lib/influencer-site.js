'use strict';

// The page of an influencer (stage 2): a static site made from the saved influencer and the pieces the owner put on it. Pure: no file
// access, no network. The caller hands over the texts and the names of the media files; this module returns the text files of the site
// (index.html, assets/styles.css, assets/app.js, favicon.svg, canon.json) and says where each media file belongs.
//
//   buildSite({ influencer, images, items, lang, about, usage })
//     influencer  the saved influencer (lib/influencers.js)
//     images      the reference images as they are on the site: [{ path: 'assets/looks/1.jpg' }] (the first one is the portrait)
//     items       the pieces on the page, newest first: [{ id, kind: 'video' | 'image' | 'youtube' | 'spotify', title, description, src, poster, date, facts }]
//                 embedded players carry `youtube` (the video id) or `spotify` ({ type, id }) instead of `src`
//                 `src` and `poster` are paths on the site (assets/work/…) or https URLs; `facts` is [{ label, value }]
//     lang        'de' | 'en' | 'es' (the language of the fixed words; the texts of the influencer are shown as written)
//     about       a few sentences about the figure for people (optional; the tagline stands in)
//     usage       'open' (others may use the figure with the credit) or 'closed' (default: all rights with the owner)
//   returns { files: [{ path, content }], slugSuggestion }
//
// Every text of a person is escaped; nothing of the app (ids of workflows, e-mail addresses, costs unless given as a fact) reaches the page.

const WORDS = {
  de: {
    creator: 'KI-Creator', music: 'Musik', hearAlbum: 'Album hören', viewWork: 'Arbeiten ansehen', featured: 'Im Fokus', more: 'Mehr', less: 'Weniger',
    listen: 'Auf Spotify hören', spotify: { album: 'Album', track: 'Track', playlist: 'Playlist', artist: 'Künstler:in', episode: 'Folge', show: 'Podcast' },
    skip: 'Zum Inhalt', aiShort: 'KI-generiert', about: 'Über', work: 'Arbeiten', looks: 'Looks', agents: 'Für Agenten', play: 'Abspielen', close: 'Schliessen',
    empty: 'Hier erscheinen bald die ersten Arbeiten.', ai: 'Diese Figur und alle Inhalte auf dieser Seite sind KI-generiert. Sie zeigt keine reale Person.',
    made: 'Erstellt mit dem Creative Director', canon: 'So beschreibst du die Figur, damit sie sich gleich bleibt:', copy: 'Text kopieren', copied: 'Kopiert',
    canonFile: 'Alles als JSON', never: 'Nie', looksText: 'Garderobe', face: 'Ausdruck', voice: 'Stimme', style: 'Bildstil',
    open: 'Offene Figur: Du darfst sie für alles verwenden, was legal ist. Nenn dabei bitte den Credit.', closed: 'Alle Rechte an dieser Figur liegen bei ihren Urheber:innen. Bitte frag, bevor du sie verwendest.',
    pieces: (n) => (n === 1 ? '1 Arbeit' : `${n} Arbeiten`), looksCount: (n) => (n === 1 ? '1 Look' : `${n} Looks`)
  },
  en: {
    creator: 'AI creator', music: 'Music', hearAlbum: 'Listen to album', viewWork: 'View work', featured: 'Featured', more: 'More', less: 'Less',
    listen: 'Listen on Spotify', spotify: { album: 'Album', track: 'Track', playlist: 'Playlist', artist: 'Artist', episode: 'Episode', show: 'Show' },
    skip: 'Skip to content', aiShort: 'AI-generated', about: 'About', work: 'Work', looks: 'Looks', agents: 'For agents', play: 'Play', close: 'Close',
    empty: 'The first pieces will appear here soon.', ai: 'This character and everything on this page is AI-generated. It shows no real person.',
    made: 'Made with the Creative Director', canon: 'Describe the character like this to keep it consistent:', copy: 'Copy text', copied: 'Copied',
    canonFile: 'Everything as JSON', never: 'Never', looksText: 'Wardrobe', face: 'Expression', voice: 'Voice', style: 'Image style',
    open: 'An open character: you may use it for anything that is legal. Please give the credit.', closed: 'All rights to this character stay with its makers. Please ask before you use it.',
    pieces: (n) => (n === 1 ? '1 piece' : `${n} pieces`), looksCount: (n) => (n === 1 ? '1 look' : `${n} looks`)
  },
  es: {
    creator: 'Creador con IA', music: 'Música', hearAlbum: 'Escuchar álbum', viewWork: 'Ver trabajos', featured: 'Destacado', more: 'Más', less: 'Menos',
    listen: 'Escuchar en Spotify', spotify: { album: 'Álbum', track: 'Canción', playlist: 'Lista de reproducción', artist: 'Artista', episode: 'Episodio', show: 'Programa' },
    skip: 'Ir al contenido', aiShort: 'Generado con IA', about: 'Sobre', work: 'Trabajos', looks: 'Looks', agents: 'Para agentes', play: 'Reproducir', close: 'Cerrar',
    empty: 'Aquí aparecerán pronto los primeros trabajos.', ai: 'Este personaje y todo el contenido de esta página están generados con IA. No muestra a ninguna persona real.',
    made: 'Hecho con el Creative Director', canon: 'Describe al personaje así para que se mantenga igual:', copy: 'Copiar texto', copied: 'Copiado',
    canonFile: 'Todo como JSON', never: 'Nunca', looksText: 'Vestuario', face: 'Expresión', voice: 'Voz', style: 'Estilo de imagen',
    open: 'Un personaje abierto: puedes usarlo para todo lo que sea legal. Indica el crédito, por favor.', closed: 'Todos los derechos de este personaje son de sus autores. Pregunta antes de usarlo.',
    pieces: (n) => (n === 1 ? '1 trabajo' : `${n} trabajos`), looksCount: (n) => (n === 1 ? '1 look' : `${n} looks`)
  }
};

const MAX_ITEMS = 60;
const SAFE_PATH = /^assets\/[A-Za-z0-9][A-Za-z0-9._/-]{0,180}$/;

const esc = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
const squash = (value) => String(value ?? '').replace(/\s+/g, ' ').trim();

// A source the page may show: a file of the site (assets/…, no "..") or an https URL. Anything else is dropped.
function safeSource(value) {
  const text = String(value ?? '').trim();
  if (SAFE_PATH.test(text) && !text.includes('..')) return text;
  try {
    const url = new URL(text);
    return url.protocol === 'https:' && !url.username && !url.password ? url.href : '';
  } catch (_) {
    return '';
  }
}

// The subdomain a name suggests: lower case, a to z, digits and hyphens, 3 to 40 characters.
function slugOf(name) {
  const slug = String(name ?? '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/ß/g, 'ss')
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '');
  return slug.length >= 3 ? slug : '';
}

// One accent colour per figure, stable for a name: a hue from the name, always light enough on the dark page.
function accentOf(name) {
  let sum = 0;
  for (const char of String(name ?? '')) sum = (sum * 31 + char.codePointAt(0)) % 360;
  return `hsl(${sum} 78% 66%)`;
}
// The second colour of the page: the neighbour of the accent, for glows and gradients.
function secondOf(name) {
  const hue = Number(/hsl\((\d+)/.exec(accentOf(name))[1]);
  return `hsl(${(hue + 70) % 360} 82% 64%)`;
}

// The id of a film on YouTube, from a link people copy (youtu.be/…, watch?v=…, /shorts/…, /embed/…, /live/…) or the bare id; '' for anything else.
function youtubeId(value) {
  const text = String(value ?? '').trim();
  if (/^[A-Za-z0-9_-]{11}$/.test(text)) return text;
  let url;
  try { url = new URL(text); } catch (_) { return ''; }
  if (url.protocol !== 'https:' || url.username || url.password) return '';
  const host = url.hostname.replace(/^(www|m|music)\./, '');
  const id = host === 'youtu.be' ? url.pathname.slice(1).split('/')[0]
    : host === 'youtube.com' || host === 'youtube-nocookie.com'
      ? (url.pathname === '/watch' ? url.searchParams.get('v') : (/^\/(?:shorts|embed|live)\/([^/]+)/.exec(url.pathname) || [])[1])
      : '';
  return /^[A-Za-z0-9_-]{11}$/.test(id || '') ? id : '';
}

function spotifyParts(type, id) {
  if (!['album', 'track', 'playlist', 'artist', 'episode', 'show'].includes(type)) return null;
  return typeof id === 'string' && /^[A-Za-z0-9]{22}$/.test(id) ? { type, id } : null;
}

// Keep only the two components needed to build a player on the fixed Spotify origin.
function spotifyRef(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  const uri = /^spotify:([^:]+):([^:]+)$/.exec(text);
  if (uri) return spotifyParts(uri[1], uri[2]);
  const match = /^https:\/\/open\.spotify\.com\/(?:intl-[a-z]{2}\/)?([a-z]+)\/([a-z0-9]+)\/?(?:[?#][^\s\\]*)?$/i.exec(text);
  return match ? spotifyParts(match[1], match[2]) : null;
}

function cleanItems(items) {
  const out = [];
  for (const raw of Array.isArray(items) ? items : []) {
    if (!raw || typeof raw !== 'object') continue;
    const kind = ['video', 'image', 'youtube', 'spotify'].includes(raw.kind) ? raw.kind : '';
    const youtube = kind === 'youtube' && /^[A-Za-z0-9_-]{11}$/.test(String(raw.youtube ?? '')) ? raw.youtube : '';
    const spotify = kind === 'spotify' && spotifyParts(raw.spotify?.type, raw.spotify?.id);
    const src = kind === 'image' || kind === 'video' ? safeSource(raw.src) : '';
    if (!(src || youtube || spotify)) continue;
    const facts = (Array.isArray(raw.facts) ? raw.facts : [])
      .map((fact) => ({ label: squash(fact?.label).slice(0, 40), value: squash(fact?.value).slice(0, 200) }))
      .filter((fact) => fact.label && fact.value).slice(0, 8);
    out.push({
      id: squash(raw.id).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 40) || `p${out.length + 1}`,
      kind, src, youtube, spotify, poster: safeSource(raw.poster),
      title: squash(raw.title).slice(0, 120), description: String(raw.description ?? '').trim().slice(0, 1200),
      date: /^\d{4}-\d{2}-\d{2}/.test(String(raw.date ?? '')) ? String(raw.date).slice(0, 10) : '', facts
    });
    if (out.length >= MAX_ITEMS) break;
  }
  return out;
}

function canonOf(influencer, { usage, url }) {
  const pick = (value) => (typeof value === 'string' && value.trim() ? value.trim() : undefined);
  return {
    name: influencer.name,
    ...(url ? { url } : {}),
    identity: { full: pick(influencer.full), short: pick(influencer.short), looks: pick(influencer.looks), face: pick(influencer.face), never: pick(influencer.never) },
    style: pick(influencer.style),
    voice: pick(influencer.voice?.description),
    credit: pick(influencer.credit),
    usage: usage === 'open' ? 'open-with-credit' : 'all-rights-reserved',
    ai_generated: true
  };
}

function paragraphs(text) {
  return String(text ?? '').split(/\n{2,}/).map((part) => part.trim()).filter(Boolean).map((part) => `<p>${esc(part).replace(/\n/g, '<br>')}</p>`).join('\n        ');
}

// Keep quotes and sentence punctuation outside the link.
function webLink(word) {
  const match = /^([("'«„“‘\[]*)(https?:\/\/.+)$/i.exec(word);
  if (!match) return null;
  let address = match[2].replace(/[.,;:!?…»”’"'“]+$/, '');
  for (const [open, close] of [['(', ')'], ['[', ']']]) {
    if (address.endsWith(close) && address.split(close).length > address.split(open).length) address = address.slice(0, -1);
  }
  let url;
  try { url = new URL(address); } catch (_) { return null; }
  if (!['http:', 'https:'].includes(url.protocol)) return null;
  return { url, before: match[1], after: match[2].slice(address.length) };
}

function summary(text) {
  return squash(text).split(' ').map((word) => {
    const link = webLink(word);
    return link ? link.before + link.url.hostname + link.after : word;
  }).join(' ');
}

function linkedWord(word, words) {
  const link = webLink(word);
  if (!link || link.url.username || link.url.password) return esc(word);
  const { url, before, after } = link;
  const path = url.pathname === '/' ? '' : url.pathname;
  const label = url.hostname === 'open.spotify.com' ? words.listen
    : url.hostname + (path.length > 22 ? path.slice(0, 21) + '…' : path);
  return `${esc(before)}<a class="link-chip" href="${esc(url.href)}" rel="noopener noreferrer" target="_blank">${esc(label)}</a>${esc(after)}`;
}

// Display short link labels in the biography, preserving the original address.
function linkedParagraphs(text, words) {
  return String(text ?? '').split(/\n{2,}/).map((part) => part.trim()).filter(Boolean)
    .map((part) => `<p>${part.split(/\s+/).map((word) => linkedWord(word, words)).join(' ')}</p>`).join('\n        ');
}

function spotifyPlayer(item, words) {
  const { type, id } = item.spotify;
  const src = `https://open.spotify.com/embed/${type}/${id}?utm_source=generator&theme=0`;
  return `<div class="frame embed-spotify embed-spotify-${esc(type)}"><iframe src="${esc(src)}" title="${esc(item.title || words.listen)}" loading="lazy" allow="autoplay; clipboard-write; encrypted-media; fullscreen; picture-in-picture" referrerpolicy="strict-origin-when-cross-origin"></iframe></div>`;
}

// The icons share the current text colour and need no external resources.
const ICONS = {
  play: 'M6 4v16l14-8Z',
  music: 'M9 17V6l11-3v12M9 17a3 3 0 1 1-3-3h3m11 1a3 3 0 1 1-3-3h3',
  sparkle: 'M10 3Q10 12 2 13Q10 14 10 22Q11 14 19 13Q11 12 10 3ZM19 2v6m-3-3h6',
  gallery: 'M3 4h18v16H3ZM3 17l6-6 5 5 3-3 4 4M16 8h.1',
  grid: 'M3 3h7v7H3ZM14 3h7v7h-7ZM3 14h7v7H3ZM14 14h7v7h-7Z',
  arrow: 'M5 19 19 5M6 5h13v13',
  copy: 'M9 9h12v12H9ZM15 6V3H3v12h3',
  expand: 'M4 10V4h6m4 0h6v6m0 4v6h-6m-4 0H4v-6',
  audio: 'M3 10v4m4-8v12m5-16v20m5-15v10m4-8v6'
};

function icon(key) {
  return `<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="${ICONS[key]}"/></svg>`;
}

function factsHtml(facts) {
  return facts.length
    ? `<dl class="facts">${facts.map((fact) => `<div><dt>${esc(fact.label)}</dt><dd>${esc(fact.value)}</dd></div>`).join('')}</dl>`
    : '';
}

function dateHtml(date) {
  return date ? `<time datetime="${esc(date)}">${esc(date)}</time>` : '';
}

function musicHtml(item, words) {
  const { type, id } = item.spotify;
  return `<article class="release" id="${esc(item.id)}">
          <div class="release-text">
            <div class="meta">${icon('audio')}<span class="spotify-type">${esc(words.spotify[type])}</span>${dateHtml(item.date)}</div>
            ${item.title ? `<h3>${esc(item.title)}</h3>` : ''}
            ${paragraphs(item.description)}${factsHtml(item.facts)}
            <a class="listen" href="https://open.spotify.com/${esc(type)}/${esc(id)}" rel="noopener noreferrer" target="_blank">${esc(words.listen)}${icon('arrow')}</a>
          </div>
          ${spotifyPlayer(item, words)}
        </article>`;
}

function descriptionHtml(text, words) {
  if (!text) return '';
  const full = paragraphs(text);
  if (text.length < 64 && !text.includes('\n')) return full;
  return `<div class="description">
              <div class="excerpt">${esc(text)}</div>
              <details><summary><span>${esc(words.more)}</span><span>${esc(words.less)}</span></summary>${full}</details>
            </div>`;
}

function itemHtml(item, words, at) {
  const title = item.title ? `<h3 title="${esc(item.title)}">${esc(item.title)}</h3>` : '';
  // YouTube needs the embedding origin to allow playback.
  const media = item.kind === 'youtube'
    ? `<div class="frame embed"><iframe src="https://www.youtube-nocookie.com/embed/${esc(item.youtube)}?rel=0" title="${esc(item.title || words.play)}" loading="lazy" allowfullscreen allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share" referrerpolicy="strict-origin-when-cross-origin"></iframe></div>`
    : item.kind === 'video'
    ? `<div class="frame"><video controls preload="none" playsinline${item.poster ? ` poster="${esc(item.poster)}"` : ''} src="${esc(item.src)}" aria-label="${esc(item.title || words.play)}"></video></div>`
    : `<a class="frame zoom" href="${esc(item.src)}" aria-label="${esc(item.title || words.looks)}"><img loading="lazy" decoding="async" src="${esc(item.src)}" alt="${esc(item.title)}">${icon('expand')}</a>`;
  return `<article class="piece piece-${item.kind}${at === 0 ? ' piece-lead' : ''}" id="${esc(item.id)}">
          ${media}
          <div class="piece-text">
            <div class="meta">${at === 0 ? `<span>${esc(words.featured)}</span>` : ''}${dateHtml(item.date)}</div>
            ${title}${descriptionHtml(item.description, words)}${factsHtml(item.facts)}
          </div>
        </article>`;
}

function indexHtml({ influencer, images, items, words, lang, about, usage, accent, accent2, url }) {
  const name = squash(influencer.name);
  const tagline = summary(influencer.tagline);
  const portrait = images[0] ? images[0].path : '';
  const aboutText = String(about ?? '').trim() || squash(influencer.tagline);
  const canonRows = [[words.looksText, influencer.looks], [words.face, influencer.face], [words.never, influencer.never], [words.style, influencer.style], [words.voice, influencer.voice?.description]]
    .filter(([, value]) => typeof value === 'string' && value.trim());
  const description = (tagline || summary(aboutText) || name).slice(0, 200);
  // share previews (LinkedIn, Slack, X) only follow absolute addresses: the portrait is resolved against the published address
  const home = /^https:/.test(url || '') ? (url.endsWith('/') ? url : `${url}/`) : '';
  let share = /^https:/.test(portrait) ? portrait : '';
  if (!share && portrait && home) { try { share = new URL(portrait, home).href; } catch (_) { share = ''; } }
  const releases = items.filter((item) => item.kind === 'spotify');
  const pieces = items.filter((item) => item.kind !== 'spotify');
  const stats = [
    [icon('gallery'), images.length, words.looks, words.looksCount(images.length)],
    [icon('grid'), items.length, words.work, words.pieces(items.length)],
    [icon('sparkle'), '100%', words.aiShort, `100% ${words.aiShort}`]
  ].map(([symbol, count, label, description]) => `<li aria-label="${esc(description)}">${symbol}<b>${count}</b><span>${esc(label)}</span></li>`).join('');
  const links = [['about', words.about], ...(releases.length ? [['music', words.music]] : []), ['work', words.work],
    ...(images.length ? [['looks', words.looks]] : []), ['agents', words.agents]];
  const music = releases.length ? `
      <section id="music" class="block">
        <h2>${esc(words.music)}</h2>
        ${releases.map((item) => musicHtml(item, words)).join('\n        ')}
      </section>` : '';
  const looks = images.length ? `
      <section id="looks" class="block">
        <h2>${esc(words.looks)}</h2>
        <div class="looks">
          ${images.map((image, at) => `<a class="zoom look" href="${esc(image.path)}"><img loading="lazy" decoding="async" src="${esc(image.path)}" alt="${esc(`${name}, ${words.looks} ${at + 1}`)}">${icon('expand')}</a>`).join('\n          ')}
        </div>
      </section>` : '';
  return `<!DOCTYPE html>
<html lang="${esc(lang)}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${esc(name)}</title>
  <meta name="description" content="${esc(description)}">
  <meta name="theme-color" content="#08080a">
  <meta property="og:title" content="${esc(name)}">
  <meta property="og:description" content="${esc(description)}">
  <meta property="og:type" content="profile">${home ? `\n  <meta property="og:url" content="${esc(home)}">` : ''}${share ? `\n  <meta property="og:image" content="${esc(share)}">\n  <meta property="og:image:alt" content="${esc(name)}">` : ''}
  <meta name="twitter:card" content="${share ? 'summary_large_image' : 'summary'}">
  <meta name="twitter:title" content="${esc(name)}">
  <meta name="twitter:description" content="${esc(description)}">${share ? `\n  <meta name="twitter:image" content="${esc(share)}">` : ''}
  <link rel="icon" href="favicon.svg" type="image/svg+xml">
  <link rel="alternate" type="application/json" href="canon.json" title="canon">
  <link rel="stylesheet" href="assets/styles.css">
  <style>:root { --accent: ${accent}; --accent2: ${accent2}; }</style>
</head>
<body>
  <a class="skip" href="#main">${esc(words.skip)}</a>
  <header class="top">
    <div class="wrap">
      <a class="mark" href="#main">${portrait ? `<img src="${esc(portrait)}" alt="">` : icon('sparkle')}<span>${esc(name)}</span></a>
      <nav aria-label="${esc(name)}">
        ${links.map(([id, label]) => `<a href="#${id}">${esc(label)}</a>`).join('\n        ')}
      </nav>
    </div>
  </header>
  <main id="main">
    <section class="hero${portrait ? '' : ' hero-plain'}">
      ${portrait ? `<img class="hero-image" src="${esc(portrait)}" alt="" fetchpriority="high">` : ''}
      <div class="wrap">
        <div class="hero-text">
          <p class="eyebrow">${icon('sparkle')}${esc(words.creator)}</p>
          <h1>${esc(name)}</h1>
          ${tagline ? `<p class="tagline">${esc(tagline)}</p>` : ''}
          <div class="actions">
            <a class="button" href="#work">${icon('play')}${esc(words.viewWork)}</a>${releases.length ? `
            <a class="button ghost" href="#music">${icon('music')}${esc(words.hearAlbum)}</a>` : ''}
          </div>
        </div>
      </div>
    </section>
    <div class="wrap">
      <ul class="stats">${stats}</ul>
      <section id="about" class="block about">
        <h2>${esc(words.about)} ${esc(name)}</h2>
        <div class="prose">
          ${linkedParagraphs(aboutText, words) || `<p>${esc(name)}</p>`}
        </div>
      </section>${music}
      <section id="work" class="block">
        <h2>${esc(words.work)}</h2>
        ${pieces.length ? `<div class="pieces">
          ${pieces.map((item, at) => itemHtml(item, words, at)).join('\n          ')}
        </div>` : `<p class="quiet">${esc(words.empty)}</p>`}
      </section>${looks}
      <section id="agents" class="block">
        <h2>${esc(words.agents)}</h2>
        <div class="agent-box">
          <p>${esc(words.canon)}</p>
          <pre id="canonText" tabindex="0">${esc(influencer.full)}</pre>
          <div class="actions">
            <button id="copyCanon" class="button" type="button" hidden>${icon('copy')}<span aria-live="polite" data-done="${esc(words.copied)}">${esc(words.copy)}</span></button>
            <a class="button ghost" href="canon.json">${esc(words.canonFile)}${icon('arrow')}</a>
          </div>
          ${canonRows.length ? `<dl class="canon">${canonRows.map(([label, value]) => `<div><dt>${esc(label)}</dt><dd>${esc(value.trim())}</dd></div>`).join('')}</dl>` : ''}
          <p class="quiet">${esc(usage === 'open' ? words.open : words.closed)}</p>
        </div>
      </section>
    </div>
  </main>
  <footer class="foot wrap">
    <p>${esc(words.ai)}</p>
    <p>${influencer.credit && influencer.credit.trim() ? `${esc(influencer.credit.trim())} · ` : ''}${esc(words.made)}</p>
  </footer>
  <dialog id="lightbox" aria-label="${esc(name)}"><button class="lightbox-close" type="button" aria-label="${esc(words.close)}">×</button><img alt=""></dialog>
  <script src="assets/app.js" defer></script>
</body>
</html>
`;
}

// The preview allows local assets and one hashed style block for the artist's colours.
const STYLES = `:root {
  color-scheme: dark;
  --bg: #08080a; --panel: #141416; --line: #ffffff20; --text: #fafafa; --quiet: #b5b5be;
  --ink: color-mix(in srgb, var(--accent) 64%, white);
  --gutter: clamp(16px, 6vw, 96px); --gap: clamp(16px, 2vw, 32px);
  --pad: clamp(16px, 2.5vw, 40px); --radius: 24px; --header: 72px;
}
* { box-sizing: border-box; min-width: 0; }
html { scroll-padding-top: calc(var(--header) + 16px); }
body { margin: 0; background: var(--bg); color: var(--text); font: 16px/1.55 system-ui, -apple-system, "Segoe UI", sans-serif; overflow-wrap: anywhere; -webkit-font-smoothing: antialiased; }
h1, h2, h3, p, dl, dd, ul, pre { margin: 0; }
h1, h2, h3 { text-wrap: balance; line-height: 1.1; letter-spacing: -.04em; }
h2 { font-size: clamp(32px, 4vw, 56px); margin-bottom: 32px; }
h3 { font-size: clamp(21px, 2vw, 28px); line-height: 1.2; }
img, video, iframe { display: block; width: 100%; height: 100%; object-fit: cover; border: 0; }
video { object-fit: contain; }
svg { width: 1.25em; height: 1.25em; flex: none; }
a, button { color: inherit; text-decoration: none; }
button { cursor: pointer; font: inherit; border: 0; padding: 0; }
:focus-visible { outline: 3px solid var(--ink); outline-offset: 4px; box-shadow: 0 0 0 4px #08080a; }
::selection { background: var(--ink); color: var(--bg); }
.wrap { width: min(1280px, 100% - 2 * var(--gutter)); margin-inline: auto; }
.block { padding-block: clamp(48px, 6vw, 96px); border-bottom: 1px solid var(--line); }
.quiet, .foot, time, dt { color: var(--quiet); }

.skip { position: fixed; top: 8px; left: 8px; z-index: 20; padding: 12px; background: var(--bg); transform: translateY(-160%); }
.skip:focus { transform: none; }
.top { position: sticky; top: 0; z-index: 10; background: #08080ad9; backdrop-filter: blur(24px); -webkit-backdrop-filter: blur(24px); box-shadow: 0 1px var(--line); }
.top .wrap, .mark, nav { display: flex; align-items: center; }
.top .wrap { height: var(--header); justify-content: space-between; gap: 24px; }
.mark { gap: 12px; font-weight: 750; font-size: 20px; letter-spacing: -.03em; }
.mark img { flex: none; width: 36px; height: 36px; border-radius: 50%; object-position: 50% 32%; }
.mark span { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
nav { flex: none; gap: clamp(16px, 2.5vw, 40px); }
nav a { position: relative; padding-block: 12px; color: #c7c7cf; font-size: 14px; font-weight: 550; white-space: nowrap; }
nav a:hover, nav a[aria-current] { color: white; }
nav a[aria-current]::after { content: ""; position: absolute; inset: auto 0 2px; height: 2px; background: var(--ink); }

.hero { position: relative; isolation: isolate; background: radial-gradient(ellipse at 78% 32%, color-mix(in srgb, var(--accent2) 22%, transparent), transparent 68%); }
.hero-image { position: absolute; z-index: -2; right: 0; top: 0; width: 64%; object-position: 50% 30%; mask-image: linear-gradient(90deg, transparent, black 42%); }
.hero::before { content: ""; position: absolute; z-index: -1; inset: 0; background: linear-gradient(90deg, #08080af5, #08080aca 46%, transparent 70%), linear-gradient(0deg, var(--bg), transparent 40%); }
.hero .wrap { display: flex; align-items: center; min-height: clamp(520px, 45vw, 720px); padding-block: 80px; }
.hero-text { min-width: 0; overflow-wrap: anywhere; width: 50%; }
.hero-plain .hero-text { width: 100%; }
.eyebrow, .meta, .listen { display: flex; align-items: center; gap: 8px; color: var(--ink); font-weight: 650; }
.eyebrow, .meta { font-size: 13px; letter-spacing: .12em; text-transform: uppercase; }
.eyebrow svg { width: 20px; height: 20px; }
h1 { min-width: 0; overflow-wrap: anywhere; font-size: clamp(64px, 9vw, 144px); line-height: 1.04; letter-spacing: -.065em; margin: 16px 0 24px; }
.tagline { min-width: 0; overflow-wrap: anywhere; max-width: 44ch; font-size: clamp(18px, 1.65vw, 26px); line-height: 1.45; letter-spacing: -.015em; color: #e1e1e8; }
.tagline, .piece h3, .excerpt { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 3; overflow: hidden; }
.actions { display: flex; gap: 12px; flex-wrap: wrap; margin-top: 32px; }
.button { display: inline-flex; align-items: center; justify-content: center; gap: 8px; min-height: 48px; padding: 12px 24px; background: var(--ink); color: #08080a; border-radius: 32px; font-size: 15px; font-weight: 650; }
.button[hidden] { display: none; }
.button.ghost { color: var(--text); background: #ffffff0d; box-shadow: inset 0 0 0 1px #ffffff45; }
.button:hover { background: white; color: var(--bg); }
.hero .button:first-child svg { fill: currentColor; }
.stats { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); padding: 32px 0; list-style: none; border-block: 1px solid var(--line); }
.stats li { display: flex; align-items: center; justify-content: center; gap: 12px; color: var(--quiet); font-size: 15px; }
.stats li + li { border-left: 1px solid var(--line); }
.stats svg { width: 22px; height: 22px; color: var(--ink); }
.stats b { color: var(--text); font-size: 26px; letter-spacing: -.04em; }
.about { min-width: 0; overflow-wrap: anywhere; display: grid; grid-template-columns: 1fr 2.2fr; gap: var(--gap); }
.prose { min-width: 0; overflow-wrap: anywhere; max-width: 62ch; font-size: clamp(20px, 1.8vw, 26px); line-height: 1.55; letter-spacing: -.015em; color: #dcdce2; }
.prose p + p { margin-top: 1em; }
.link-chip { display: inline-block; max-width: 100%; font-size: .77em; padding: 4px 12px; border-radius: 24px; color: var(--ink); background: color-mix(in srgb, var(--accent) 10%, var(--bg)); border: 1px solid color-mix(in srgb, var(--accent) 28%, transparent); }
.link-chip:hover, .listen:hover, summary:hover { text-decoration: underline; text-underline-offset: 3px; }

.release, .piece, .agent-box { background: var(--panel); border: 1px solid var(--line); border-radius: var(--radius); }
.release { display: grid; grid-template-columns: 4fr 5fr; gap: var(--pad); align-items: center; padding: var(--pad); background: radial-gradient(ellipse at 12% 0, color-mix(in srgb, var(--accent) 15%, transparent), transparent 62%), linear-gradient(125deg, var(--panel) 40%, color-mix(in srgb, var(--accent2) 12%, var(--panel))); box-shadow: 0 12px 64px -24px color-mix(in srgb, var(--accent) 25%, transparent); }
.release + .release { margin-top: var(--gap); }
.release-text, .piece-text { display: grid; align-content: center; gap: 12px; }
.release h3, .piece-lead h3 { font-size: clamp(28px, 3.2vw, 48px); line-height: 1.1; }
.release p, .piece p, .excerpt { color: #cccdd5; }
.release p { max-width: 48ch; font-size: 18px; }
.listen { margin-top: 12px; width: fit-content; }
.meta { flex-wrap: wrap; font-size: 12px; }
.meta:empty { display: none; }
time { font-variant-numeric: tabular-nums; font-size: 13px; letter-spacing: .02em; font-weight: 500; }
.meta span + time::before { content: "·"; margin-right: 8px; }
.frame { display: block; aspect-ratio: 16/9; width: 100%; background: #050506; overflow: hidden; border-radius: inherit; }
.embed-spotify { aspect-ratio: auto; height: 352px; border-radius: 12px; }
.embed-spotify-track, .embed-spotify-episode { height: 152px; }
.pieces { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--gap); }
.piece { display: flex; flex-direction: column; }
.piece .frame { border-radius: var(--radius) var(--radius) 0 0; }
.piece-text { min-width: 0; overflow-wrap: anywhere; padding: 24px; }
.piece h3 { -webkit-line-clamp: 2; }
.frame:focus-within { outline: 3px solid var(--ink); outline-offset: 3px; }
.piece p + p { margin-top: 8px; }
.excerpt { white-space: pre-line; }
summary { cursor: pointer; list-style: none; width: fit-content; color: var(--ink); font-size: 14px; font-weight: 600; padding: 8px 0; }
summary::-webkit-details-marker, details:not([open]) summary span + span, details[open] summary span:first-child, .description:has(details[open]) .excerpt { display: none; }
.facts { display: flex; flex-wrap: wrap; gap: 12px 24px; padding-top: 16px; border-top: 1px solid var(--line); font-size: 14px; }
.facts dt { font-size: 12px; }
@media (min-width: 900px) {
  .pieces { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .piece-lead { grid-column: 1 / -1; display: grid; grid-template-columns: 3fr 2fr; align-items: center; }
  .piece-lead .frame { border-radius: var(--radius); }
  .piece-lead .piece-text { padding: var(--pad); }
}
@media (min-width: 1400px) {
  .pieces { grid-template-columns: repeat(3, minmax(0, 1fr)); }
}

.looks { display: grid; grid-template-columns: repeat(3, 1fr); gap: 16px; }
.look { aspect-ratio: 2/3; border-radius: var(--radius); overflow: hidden; background: var(--panel); }
.look img { object-position: 50% 32%; }
.zoom { position: relative; cursor: zoom-in; }
.zoom svg { position: absolute; bottom: 12px; right: 12px; width: 32px; height: 32px; padding: 8px; background: #08080acc; border-radius: 50%; }
dialog { padding: 0; border: none; max-width: 96vw; max-height: 94dvh; border-radius: 16px; background: var(--bg); }
dialog::backdrop { background: #040406ed; }
dialog img { width: auto; height: auto; max-width: 96vw; max-height: 94dvh; object-fit: contain; }
.lightbox-close { position: absolute; top: 12px; right: 12px; width: 44px; height: 44px; background: #08080add; border-radius: 50%; font-size: 24px; }
.agent-box { padding: var(--pad); }
pre { white-space: pre-wrap; overflow-wrap: anywhere; background: var(--bg); color: #d2d2db; padding: 16px; border-radius: 12px; margin-top: 16px; font: 14px/1.65 ui-monospace, "SFMono-Regular", Consolas, monospace; }
.agent-box .actions { margin: 16px 0 24px; }
.canon > div { display: grid; grid-template-columns: 1fr 4fr; gap: 16px; border-top: 1px solid var(--line); padding-block: 16px; }
.agent-box .quiet { padding-top: 16px; border-top: 1px solid var(--line); font-size: 14px; }
.foot { display: flex; justify-content: space-between; gap: 16px; padding-block: 32px; font-size: 13px; }
.foot p { max-width: 62ch; }
@media (max-width: 899px) {
  .release, .about { grid-template-columns: minmax(0, 1fr); }
  .about { gap: 0; }
  .hero-text { width: 52%; }
  .hero .button { padding-inline: 14px; font-size: 14px; }
  .stats li { flex-direction: column; gap: 0; }
  .stats svg { display: none; }
}
@media (max-width: 719px) {
  :root { --header: 88px; --gutter: 16px; --radius: 16px; }
  .top .wrap { flex-direction: column; gap: 0; align-items: stretch; }
  .mark { height: 44px; font-size: 17px; gap: 8px; }
  .mark img { width: 28px; height: 28px; }
  nav { overflow-x: auto; scrollbar-width: thin; gap: 16px; justify-content: space-between; }
  nav a { flex: none; font-size: 13px; padding-block: 10px; }
  nav a:focus-visible { outline-offset: -2px; }
  .hero .wrap { min-height: 0; padding-block: min(68vw, 400px) 40px; }
  .hero-plain .wrap { padding-top: 64px; }
  .hero-image { width: 100%; height: min(112vw, 650px); object-position: 50% 24%; mask-image: linear-gradient(black 40%, transparent 100%); }
  .hero::before { background: linear-gradient(transparent min(40vw, 240px), #08080abd min(68vw, 400px), var(--bg) min(110vw, 640px)); }
  .hero-text { width: 100%; }
  h1 { margin: 8px 0 16px; font-size: clamp(56px, 16vw, 88px); }
  .eyebrow { font-size: 11px; }
  .actions { margin-top: 24px; gap: 8px; }
  .button, .hero .button { padding: 12px 16px; font-size: 14px; min-height: 44px; }
  .stats { padding-block: 16px; }
  .stats li { font-size: 12px; text-align: center; }
  .stats b { font-size: 22px; }
  h2 { margin-bottom: 24px; }
  .piece-text { padding: 16px; gap: 8px; }
  .looks { grid-template-columns: repeat(2, 1fr); gap: 8px; }
  .canon > div { grid-template-columns: minmax(0, 1fr); gap: 4px; }
  .foot { flex-direction: column; }
}
@media (max-width: 375px) {
  .actions .button { flex: 1 1 100%; }
}
@media (prefers-reduced-motion: no-preference) {
  html { scroll-behavior: smooth; }
  .button, nav a { transition: background-color .2s, color .2s; }
  .zoom img { transition: transform .4s ease; }
  .zoom:hover img { transform: scale(1.035); }
}
`;

const SCRIPT = `'use strict';
(function () {
  const top = document.querySelector('.top');
  const links = [...top.querySelectorAll('nav a')];
  const sections = links.map((link) => document.querySelector(link.hash));
  let pending = false;
  function updateNav() {
    pending = false;
    const edge = top.offsetHeight + 48;
    let active = -1;
    sections.forEach((section, index) => {
      if (section.getBoundingClientRect().top <= edge) active = index;
    });
    if (window.scrollY + innerHeight >= document.documentElement.scrollHeight - 2) active = links.length - 1;
    links.forEach((link, index) => {
      if (index === active) {
        if (!link.hasAttribute('aria-current')) {
          link.setAttribute('aria-current', 'location');
          const nav = link.parentElement;
          if (nav.scrollWidth > nav.clientWidth) nav.scrollLeft = link.offsetLeft - nav.offsetLeft - 16;
        }
      } else link.removeAttribute('aria-current');
    });
  }
  function schedule() {
    if (!pending) requestAnimationFrame(updateNav);
    pending = true;
  }
  window.addEventListener('scroll', schedule, { passive: true });
  window.addEventListener('resize', schedule);
  document.addEventListener('toggle', schedule, true);
  updateNav();

  // Native disclosures also work without this refinement.
  if ('ResizeObserver' in window) {
    const observer = new ResizeObserver((entries) => {
      for (const { target } of entries) {
        const details = target.nextElementSibling;
        if (!details.open) details.hidden = target.scrollHeight <= target.clientHeight + 1;
      }
      schedule();
    });
    document.querySelectorAll('.excerpt').forEach((node) => observer.observe(node));
  }

  const box = document.getElementById('lightbox');
  const image = box.querySelector('img');
  const pictures = [...document.querySelectorAll('.zoom')];
  let current = 0;
  function show(index) {
    current = (index + pictures.length) % pictures.length;
    image.src = pictures[current].href;
    image.alt = pictures[current].querySelector('img').alt;
  }
  pictures.forEach((link, index) => link.addEventListener('click', (event) => {
    if (!box.showModal || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    show(index);
    box.showModal();
  }));
  box.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowLeft') show(current - 1);
    if (event.key === 'ArrowRight') show(current + 1);
  });
  box.addEventListener('click', (event) => {
    if (event.target !== image) box.close();
  });
  document.addEventListener('play', (event) => {
    document.querySelectorAll('video').forEach((video) => {
      if (video !== event.target) video.pause();
    });
  }, true);

  const copy = document.getElementById('copyCanon');
  const text = document.getElementById('canonText');
  const label = copy.querySelector('span');
  const original = label.textContent;
  let reset;
  copy.hidden = !text.textContent;
  copy.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(text.textContent);
      label.textContent = label.dataset.done;
      clearTimeout(reset);
      reset = setTimeout(() => { label.textContent = original; }, 1600);
    } catch (_) {
      const range = document.createRange();
      range.selectNodeContents(text);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
    }
  });
})();
`;

function faviconSvg(name, accent) {
  const letter = esc(([...squash(name)][0] || '•').toUpperCase());
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="12" fill="#0d0d0f"/><text x="32" y="45" text-anchor="middle" font-family="system-ui, sans-serif" font-size="40" font-weight="800" fill="${accent}">${letter}</text></svg>\n`;
}

function buildSite({ influencer, images = [], items = [], lang = 'de', about = '', usage = 'closed', url = '' } = {}) {
  if (!influencer || typeof influencer !== 'object' || !squash(influencer.name)) throw new TypeError('buildSite: an influencer with a name is needed');
  const language = WORDS[lang] ? lang : 'de';
  const words = WORDS[language];
  const shown = (Array.isArray(images) ? images : []).map((image) => ({ path: safeSource(image?.path) })).filter((image) => image.path).slice(0, 12);
  const pieces = cleanItems(items);
  const accent = accentOf(influencer.name);
  const accent2 = secondOf(influencer.name);
  const mode = usage === 'open' ? 'open' : 'closed';
  return {
    slugSuggestion: slugOf(influencer.name),
    files: [
      { path: 'index.html', content: indexHtml({ influencer, images: shown, items: pieces, words, lang: language, about, usage: mode, accent, accent2, url: safeSource(url) }) },
      { path: 'assets/styles.css', content: STYLES },
      { path: 'assets/app.js', content: SCRIPT },
      { path: 'favicon.svg', content: faviconSvg(influencer.name, accent) },
      { path: 'canon.json', content: `${JSON.stringify(canonOf(influencer, { usage: mode, url: safeSource(url) }), null, 2)}\n` }
    ]
  };
}

module.exports = { buildSite, slugOf, safeSource, accentOf, youtubeId, spotifyRef, MAX_ITEMS };
