'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const themes = require('../lib/music-video-hud/themes');
const graphicsLib = require('../lib/music-video-hud/graphics');
const composition = require('../lib/music-video-hud/composition');
const plan = require('../lib/music-video-hud/plan');
const post = require('../lib/music-video-hud/postpass');
const pageSandbox = require('./support/hud-page-sandbox');
const hash = (text) => crypto.createHash('sha256').update(text).digest('hex');
const page = (graphics, start = 0, options = {}) => composition.buildChunkHtml({ graphics, chunk: { start, duration: 12, clipSeconds: 12 }, options });
const theme = themes.get('news');
assert.deepEqual(themes.NAMES, ['hud', 'kuble', 'camcorder', 'zine', 'news']);
assert.equal(theme.post.glitch, 'rgb');
for (const field of ['css', 'frameHtml', 'fontList', 'script', 'vars', 'slots']) assert.ok(theme[field]);
assert.match(plan.systemPrompt({ theme: 'news' }), /cable-TV news broadcast/);
assert.match(plan.briefSystemPrompt({ theme: 'news' }), /Keep the singing face/);
assert.ok(!/theme\.id\s*===?\s*['"]news['"]/.test(fs.readFileSync(path.join(__dirname, '../lib/music-video-hud/composition.js'), 'utf8')));
const css = fs.readFileSync(path.join(__dirname, '../lib/music-video-hud/styles.news.css'), 'utf8');
assert.ok(!/#[0-9a-f]{3,8}\b|rgba?\(\s*\d/i.test(css), 'colours are read from style tokens');
assert.ok(!/animation\s*:|@keyframes/.test(css), 'no wall-clock CSS motion');
assert.ok(Object.keys(theme.vars).length <= 60, 'the style has a compact token vocabulary');
assert.ok(Object.keys(theme.vars).every((name) => !/^(tone|size)-\d+$/.test(name)), 'tokens describe their purpose');
assert.ok(!/--st-(tone|size)-\d+/.test(css));
const tokenValues = Object.values(theme.vars).map((value) => String(value).replace(/\s+/g, '').toLowerCase());
assert.equal(new Set(tokenValues).size, tokenValues.length, 'duplicate values share a token');
for (const source of [css, ...Object.values(theme.vars).map(String)]) {
  for (const match of source.matchAll(/var\(--st-([\w-]+)\)/g)) assert.ok(match[1] in theme.vars, `defined token ${match[1]}`);
}
assert.match(css, /\.breaking-banner-wrap\{[^}]*overflow:\s*hidden;[^}]*clip-path:\s*inset\(0\)/, 'the moving banner is clipped inside its wrapper');

// Captured from the clean origin/main checkout before adding News, using this same demo, chunk and options.
const pinned = {
  "hud.off": "87b5c532b88e9fed459d9c1f6bfc5d14f63c4af1423dfd6115138bc0d94fad36",
  "hud.strong": "baabdb2069db8edca86cc43236adfe8db391ebb3171754664620ec5da718e321",
  "kuble.off": "1b1744f703b4f8ae0c643a296602448243f11045c093583d7de47d4c6132703f",
  "kuble.strong": "ad5aaecd1e69f274a97b399494ec64a4cb0955391f6ef53c6b57506d4d41accb",
  "camcorder.off": "6111d39a7f1d1048c82fb4f86358af25779b1f27ee1fe0d3d847ee0b21fca626",
  "camcorder.strong": "f472a1aa62f5fb83e28757a74c48776ae6c848f1bc1c83a10a1c6873937d57c5",
  "zine.off": "f2b988677503529ac00c97f22859fcdf56ec41bec86edd70811644c8add16d9d",
  "zine.strong": "5bc7e46aff67e098427814742098ae49bda381a8e78bcab9c2fef2f56a920186"
};
for (const name of ['hud', 'kuble', 'camcorder', 'zine']) for (const effects of ['off', 'strong']) {
  const input = graphicsLib.demoGraphics({ duration: 64 });
  const graphics = graphicsLib.prepareGraphics(input, { theme: name, slots: { show: 'IGNORED' } }).graphics;
  assert.equal(graphics.slots, undefined);
  const html = page(graphics, 24, { effects, karaoke: true });
  assert.equal(hash(html), pinned[`${name}.${effects}`], `${name}/${effects}: legacy page bytes`);
  assert.ok(!html.includes('BEGIN NEWS') && !html.includes('l-news'));
}
const input = graphicsLib.demoGraphics({ duration: 64 });
const standard = graphicsLib.prepareGraphics(input, { theme: 'news', accent: graphicsLib.DEFAULT_ACCENT }).graphics;
assert.equal(standard.accent, theme.accent);
assert.equal(standard.slots.show, standard.hud.title);
assert.equal(standard.slots.channel, standard.hud.title);
assert.equal(standard.slots.lead, standard.hud.figure);
assert.equal(theme.slots.category, 'TOP STORY');
assert.equal(theme.slots.wire, 'NEWS WIRE');
assert.equal(standard.slots.category, 'TOP STORY');
assert.equal(standard.slots.wire, 'NEWS WIRE');
assert.match(page(standard), /class="ticker-cat-label">TOP STORY<\/div>/);
assert.match(page(standard), /class="crawl-cap">NEWS WIRE<\/div>/);
assert.equal(standard.slots.headlines[0], standard.lines[0].words.map((word) => word.text).join(' '));
assert.ok(!page(standard).includes('id="news-guest"'), 'the style has no empty picture-in-picture frame');
const escaped = graphicsLib.prepareGraphics(input, { theme: 'news', accent: '#119988', slots: {
  show: 'A & "B" <tag>\u0001', channel: 'S & Co', lead: 'GU · ANCHOR', guest: 'GUEST', headlines: 'First & "line"\nSecond line'
} }).graphics;
assert.equal(escaped.slots.show, 'A & "B" tag');
assert.equal(escaped.slots.headlines.length, 2);
const escapedHtml = page(escaped);
assert.ok(escapedHtml.includes('A &amp; &quot;B&quot; tag'));
assert.ok(escapedHtml.includes('--st-accent-rgb:17,153,136'));
assert.ok(!escapedHtml.includes('fonts.googleapis.com'));
assert.ok(escapedHtml.includes("font-family:'Inter Tight'"));
assert.ok(!escapedHtml.includes('REMOTE FEED PLACEHOLDER'));
const limited = graphicsLib.prepareGraphics(input, { theme: 'news', slots: { show: 'x'.repeat(100), lead: 'x'.repeat(100), headlines: Array(40).fill('x'.repeat(300)) } }).graphics.slots;
assert.equal(limited.show.length, 48);
assert.equal(limited.lead.length, 64);
assert.equal(limited.headlines.length, 32);
assert.equal(limited.headlines[0].length, 180);
for (const effects of ['off', 'subtle', 'strong', 'wild']) for (const chorus_words of ['off', 'on']) {
  const html = page(standard, 0, { karaoke: true, effects, chorus_words });
  assert.equal(html, page(standard, 0, { karaoke: true, effects, chorus_words }));
  assert.ok(Buffer.byteLength(html) < composition.MAX_HTML_BYTES);
  const runtime = pageSandbox(html);
  runtime.draw(3);
  assert.equal(runtime.elements['news-time'].textContent, '00:03');
  assert.equal(runtime.elements['l-hud'].innerHTML, '');
  if (chorus_words === 'off') assert.match(runtime.elements['l-kar'].innerHTML, /news-vocal/);
  const line = standard.lines.filter((line) => line.start <= 3).pop();
  assert.equal(runtime.elements['news-developing'].textContent, line.words.map((word) => word.text).join(' '));
  assert.equal(runtime.elements['news-subheadline'].textContent, standard.hud.chapters[0].name);
  assert.equal(runtime.elements['news-meta'].textContent, `CUT ${String(standard.cuts.findIndex((cut) => cut.start <= 3 && 3 < cut.end) + 1).padStart(2, '0')} / ${String(standard.cuts.length).padStart(2, '0')}`);
  const at3 = runtime.elements['news-crawl'].style.transform;
  runtime.draw(8);
  assert.notEqual(runtime.elements['news-crawl'].style.transform, at3);
  runtime.draw(3);
  assert.equal(runtime.elements['news-crawl'].style.transform, at3, 'reverse seeks reproduce the frame');
  runtime.draw(0);
  assert.equal(runtime.elements['news-breaking'].style.opacity, '0');
  runtime.draw(2);
  assert.equal(runtime.elements['news-breaking'].style.opacity, '1');
}
const off = pageSandbox(page(standard, 0, { karaoke: false }));
off.draw(3);
assert.equal(off.elements['l-kar'].innerHTML, '', 'the karaoke switch is preserved');
const whole = pageSandbox(composition.buildChunkHtml({ graphics: standard, chunk: { start: 0, duration: 48, clipSeconds: 48 } }));
const chunked = pageSandbox(page(standard, 24));
whole.draw(26); chunked.draw(2);
for (const id of ['news-time', 'news-meta', 'news-headline', 'news-developing', 'news-subheadline']) assert.equal(chunked.elements[id].textContent, whole.elements[id].textContent, `chunk-independent ${id}`);
assert.equal(chunked.sandbox.__HUD_DATA.graphics.cutsTotal, standard.cuts.length);
assert.ok(chunked.sandbox.__HUD_DATA.graphics.cuts.length < standard.cuts.length, 'counter total is not the chunk cut count');
assert.equal(chunked.elements['news-meta'].textContent, `CUT ${String(standard.cuts.findIndex((cut) => cut.start <= 26 && 26 < cut.end) + 1).padStart(2, '0')} / ${String(standard.cuts.length).padStart(2, '0')}`, 'current cut keeps its whole-film index');
const sliced = graphicsLib.sliceGraphics(standard, 20, 40);
assert.equal(graphicsLib.sliceGraphics(sliced, 24, 36).cutsTotal, standard.cuts.length, 'repeated slices retain the film total');
const noChapter = pageSandbox(page({ ...standard, hud: { ...standard.hud, chapters: [] } }));
noChapter.draw(3);
assert.equal(noChapter.elements['news-subheadline'].textContent, standard.hud.title, 'song title without chapters');
const chapterGap = pageSandbox(page({ ...standard, hud: { ...standard.hud, chapters: [{ start: 2, end: 4, name: 'CHORUS' }] } }));
for (const [t, expected] of [[0, standard.hud.title], [2, 'CHORUS'], [3, 'CHORUS'], [4, standard.hud.title], [3, 'CHORUS']]) {
  chapterGap.draw(t);
  assert.equal(chapterGap.elements['news-subheadline'].textContent, expected, `chapter at ${t}, including reverse seeks`);
}
assert.equal(chunked.elements['news-crawl'].style.transform, whole.elements['news-crawl'].style.transform);
// Silent lyric gaps at chunk starts retain the same developing story as a whole-film page.
const tail = require('../lib/music-video-hud/state').KARAOKE_TAIL_S;
const gap = standard.lines.find((line, index) => standard.lines[index + 1] && standard.lines[index + 1].start - line.end > tail + 0.2);
assert.ok(gap, 'the demo contains a silent gap');
if (gap) {
  const t = gap.end + tail + 0.1;
  const prior = pageSandbox(page(standard));
  const next = pageSandbox(page(standard, t));
  prior.draw(t); next.draw(0);
  assert.equal(next.elements['news-developing'].textContent, prior.elements['news-developing'].textContent);
}
const guests = graphicsLib.prepareGraphics({ ...input, cast: { lead: 'GU', guest: 'CLAUDIA' }, cuts: [
  { start: 0, end: 4, kind: 'performance', voice: 'lead' },
  { start: 4, end: 8, kind: 'performance', voice: 'guest' },
  { start: 8, end: 64, kind: 'performance', voice: 'duet' }
] }, { theme: 'news' }).graphics;
assert.equal(guests.slots.guest, 'CLAUDIA');
assert.equal(guests.slots.lead, 'GU');
assert.equal(guests.hasGuest, true);
assert.ok(!page(guests).includes('id="news-guest"'), 'no empty guest frame covers the picture on guest and duet cuts');
assert.ok(!page(guests).includes('orbit-box'));
const guest = pageSandbox(page(guests));
guest.draw(2); assert.equal(guest.elements['news-lead'].textContent, 'GU');
guest.draw(5); assert.equal(guest.elements['news-lead'].textContent, 'CLAUDIA', 'a solo of the guest names the guest');
guest.draw(9); assert.equal(guest.elements['news-lead'].textContent, 'GU & CLAUDIA', 'a duet names both');
guest.draw(2); assert.equal(guest.elements['news-lead'].textContent, 'GU', 'reverse seek returns to the lead');
const end = pageSandbox(page(guests, 60));
end.draw(5); assert.equal(end.elements['l-news'].hidden, true);
// a guest line over a story clip (no guest cut): the voice of the line names the singer
const sung = input.lines.find((line) => line.start >= 0.5 && line.end <= 3.9) || input.lines[0];
const choir = graphicsLib.prepareGraphics({ ...input, cast: { lead: 'GU', guest: 'CLAUDIA' },
  lines: input.lines.map((line) => line === sung ? { ...line, voice: 'choir' } : line),
  cuts: [{ start: 0, end: 64, kind: 'story' }] }, { theme: 'news' }).graphics;
assert.equal(choir.lines.find((line) => line.start === sung.start).voice, 'choir');
assert.equal(choir.hasGuest, true);
const story = pageSandbox(page(choir));
story.draw(sung.start + 0.05); assert.equal(story.elements['news-lead'].textContent, 'CLAUDIA', 'a guest line names the guest');
const after = choir.lines.find((line) => line.start >= sung.end && !line.voice);
if (after) { story.draw(after.start + 0.05); assert.equal(story.elements['news-lead'].textContent, 'GU'); }
// other styles keep their line data unchanged
const plain = graphicsLib.prepareGraphics({ ...input, lines: input.lines.map((line) => line === sung ? { ...line, voice: 'choir' } : line) }, { theme: 'kuble' }).graphics;
assert.ok(plain.lines.every((line) => !('voice' in line)));
// without a guest name the lead stays
const noName = graphicsLib.prepareGraphics({ ...input, lines: input.lines.map((line) => line === sung ? { ...line, voice: 'choir' } : line) }, { theme: 'news' }).graphics;
assert.equal(noName.hasGuest, false);
const built = post.buildPostArgs({ listFile: 'l', songFile: 's', outFile: 'o', graphics: guests, params: { grain: 0.35 } });
assert.match(built.filter, /colorspace=bt709/);
console.log('test-music-video-hud-news.js: ok');
