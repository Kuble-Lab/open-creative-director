'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const rendernode = require('./rendernode');
const ffmpeg = require('./ffmpeg');
const { MAX_HTML_BYTES } = require('./juice');
const FORMATS = Object.freeze({ desktop: [1440, 900], mobile: [390, 844], video: [1920, 1080] });
const escapeAttr = (s) => String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const LINK = /<link\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi;
const IMPORT = /@import\s+(?:url\(\s*(?:"([^"]*)"|'([^']*)'|([^\s)]+))\s*\)|"([^"]*)"|'([^']*)')[^;{}]*;/gi;
const CSS_URL = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^\s)]+))\s*\)/gi;
const FONT_LIMITS = { css: 256 * 1024, font: 2 * 1024 * 1024, total: 8 * 1024 * 1024, requests: 64 };

function staticPage(html) {
  // The sandbox also disables scripting. Unwrap noscript so its static fallback stays visible.
  return html.replace(/<script\b(?:[^>"']|"[^"]*"|'[^']*')*>[\s\S]*?(?:<\/script\s*>|$)/gi, '')
    .replace(/<\/?noscript\b[^>]*>/gi, '');
}

function attributes(tag) {
  const attrs = {};
  for (const match of tag.matchAll(/\s+([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)) {
    const name = match[1].toLowerCase();
    if (!(name in attrs)) attrs[name] = (match[2] ?? match[3] ?? match[4] ?? '').replace(/&amp;/gi, '&');
  }
  return attrs;
}

async function replaceAsync(value, pattern, replace) {
  let result = '';
  let end = 0;
  for (const match of value.matchAll(pattern)) {
    result += value.slice(end, match.index) + await replace(match);
    end = match.index + match[0].length;
  }
  return result + value.slice(end);
}

function fontUrl(value, host) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.hostname !== host || url.username || url.password || url.port) {
    throw new Error('font download host is not allowed');
  }
  return url.href;
}

async function buildComposition(html, photos = [], format = 'desktop', { fetchImpl = (...args) => global.fetch(...args), log = () => {}, signal } = {}) {
  const source = staticPage(html);
  // Validate the page and photo budget before spending time downloading optional fonts.
  const fallback = composition(source, photos, format);
  const cache = new Map();
  const cssCache = new Map();
  let total = 0;
  let requests = 0;
  async function download(value, host, limit) {
    const url = fontUrl(value, host);
    if (cache.has(url)) return cache.get(url);
    const promise = (async () => {
      if (++requests > FONT_LIMITS.requests || total >= FONT_LIMITS.total) throw new Error('font download budget exceeded');
      const timeout = AbortSignal.timeout(10000);
      const res = await fetchImpl(url, {
        redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        // Google returns WOFF2 for a modern browser instead of its legacy TTF response.
        headers: { 'User-Agent': 'Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36' }
      });
      if (!res.ok || res.redirected) {
        await res.body?.cancel();
        throw new Error('font download failed or redirected');
      }
      if (Number(res.headers.get('content-length')) > Math.min(limit, FONT_LIMITS.total - total)) {
        await res.body?.cancel();
        throw new Error('font response exceeds size limit');
      }
      const chunks = [];
      let bytes = 0;
      for await (const chunk of res.body || []) {
        bytes += chunk.length;
        total += chunk.length;
        if (bytes > limit || total > FONT_LIMITS.total) throw new Error('font response exceeds size limit');
        chunks.push(Buffer.from(chunk));
      }
      if (!bytes) throw new Error('empty font response');
      return Buffer.concat(chunks);
    })();
    cache.set(url, promise);
    return promise;
  }
  async function stylesheet(value) {
    try {
      const url = fontUrl(value, 'fonts.googleapis.com');
      if (!cssCache.has(url)) cssCache.set(url, (async () => {
        const css = (await download(url, 'fonts.googleapis.com', FONT_LIMITS.css)).toString('utf8');
        // Only font faces are needed; never inject arbitrary rules or HTML from a remote response.
        const faces = css.match(/@font-face\s*\{[^{}]*\}/gi) || [];
        const ranges = faces.filter((face) => /unicode-range\s*:/i.test(face));
        const selected = ranges.length > 1
          ? faces.filter((face) => /unicode-range\s*:[^;}]*(?:U\+0{1,4}-0*FF)\b/i.test(face))
          : faces;
        if (!selected.length) throw new Error('no usable latin font faces');
        let embedded = '';
        for (const face of selected) {
          if (/[<>]|@import\b|\\/.test(face) || !/url\(/i.test(face)) throw new Error('unsupported font CSS');
          embedded += await replaceAsync(face, CSS_URL, async (match) => {
            const buffer = await download(match[1] ?? match[2] ?? match[3], 'fonts.gstatic.com', FONT_LIMITS.font);
            return `url(data:font/woff2;base64,${buffer.toString('base64')})`;
          });
        }
        return embedded;
      })());
      return await cssCache.get(url);
    } catch (_) {
      signal?.throwIfAborted();
      log('Juice: Webfonts ausgelassen; Schriftquelle nicht erlaubt, nicht verfügbar oder zu gross.');
      return '';
    }
  }
  let page = await replaceAsync(source, LINK, async ([tag]) => {
    const attrs = attributes(tag);
    if (!String(attrs.rel).toLowerCase().split(/\s+/).includes('stylesheet')) return '';
    const css = await stylesheet(attrs.href);
    return css ? `<style>${css}</style>` : '';
  });
  page = await replaceAsync(page, IMPORT, (match) => stylesheet(match[1] ?? match[2] ?? match[3] ?? match[4] ?? match[5]));
  signal?.throwIfAborted();
  try { return composition(page, photos, format); }
  catch (err) {
    if (!/HTML limit/.test(err.message)) throw err;
    log('Juice: Webfonts ausgelassen; eingebettete Seite überschreitet das HTML-Limit (2 MB).');
    return fallback;
  }
}

function composition(html, photos, format = 'desktop') {
  const [width, height] = FORMATS[format] || FORMATS.desktop;
  let page = staticPage(html).replace(LINK, '').replace(IMPORT, '');
  for (const { url, buffer, mime } of photos) {
    const data = `data:${mime};base64,${buffer.toString('base64')}`;
    page = page.split(url).join(data).split(url.replace(/&/g, '&amp;')).join(data);
  }
  // An opaque, scriptless frame. External resources are blocked; photographs are already data URLs.
  // Refuse navigation-bearing elements rather than attempting to sanitise arbitrary HTML with regular expressions.
  const withoutSafeMeta = page.replace(/<meta\s+charset\s*=\s*["']?utf-8["']?\s*\/?>/gi, '')
    .replace(/<meta\s+name\s*=\s*["']viewport["']\s+content\s*=\s*["'][^<>"']*["']\s*\/?>/gi, '');
  if (/<\s*(?:meta|base|iframe|frame|object|embed)\b/i.test(withoutSafeMeta)) {
    throw new Error('page contains navigation or embedded documents');
  }
  page = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src data:; form-action 'none'; base-uri 'none'">${page}`;
  const result = `<!doctype html><html><head><meta charset="utf-8"><script src="https://cdn.jsdelivr.net/npm/gsap@3.14.2/dist/gsap.min.js"></script><style>html,body{margin:0;width:100%;height:100%;overflow:hidden}#juice{width:100%;height:100%;position:relative}iframe{width:100%;height:100%;border:0}</style></head><body><div id="juice" data-composition-id="juice" data-width="${width}" data-height="${height}" data-duration="1" data-start="0"><iframe id="page" class="clip" data-start="0" data-duration="1" data-track-index="0" sandbox="" srcdoc="${escapeAttr(page)}"></iframe></div><script>window.__timelines=window.__timelines||{};window.__timelines.juice=gsap.timeline({paused:true});</script></body></html>`;
  if (Buffer.byteLength(result) > MAX_HTML_BYTES) throw new Error('embedded page exceeds render-node HTML limit (2 MB)');
  return result;
}

function createScreenshot({ render = rendernode, media = ffmpeg, fetchImpl, sleep = (ms, signal) => delay(ms, undefined, { signal }), timeoutMs = 60000 } = {}) {
  return async (ctx, html, photos, format, scratch) => {
    if (!render.enabled()) throw new Error('no render node configured');
    const controller = new AbortController();
    const signal = ctx.signal ? AbortSignal.any([controller.signal, ctx.signal]) : controller.signal;
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      // No resolution preset: HyperFrames uses the exact dimensions on the composition root.
      // A one-second composition at 1 fps produces one frame, which ffmpeg extracts as PNG.
      const page = await buildComposition(html, photos, format, { fetchImpl, log: (text) => ctx.log?.(text), signal });
      const job = await render.submit(page, 'standard', undefined, undefined, 1, {
        owner: ctx.user || 'lokal', label: 'Juice screenshot', signal, ...(ctx.toolCtx?.renderGroup ? { group: ctx.toolCtx.renderGroup } : {})
      });
      const end = Date.now() + timeoutMs;
      while (true) {
        signal.throwIfAborted();
        const info = await render.jobStatus(job.jobId, job.nodeId);
        if (info.status === 'completed') break;
        if (['failed', 'cancelled'].includes(info.status)) throw new Error('render failed');
        // Abort the render through its own signal when the optional screenshot times out.
        if (Date.now() > end) throw new Error('screenshot render timeout');
        await sleep(1000, signal);
      }
      const video = path.join(scratch, 'preview.mp4');
      const png = path.join(scratch, 'preview.png');
      await fs.writeFile(video, await render.download(job.jobId, job.nodeId));
      await media.runProcess(media.binaries().ffmpeg, ['-y', '-i', video, '-frames:v', '1', '-c:v', 'png', '-update', '1', png], { timeoutMs: 30000, signal });
      return png;
    } catch (err) { controller.abort(); throw err; }
    finally { clearTimeout(timer); }
  };
}
module.exports = { FORMATS, composition, buildComposition, createScreenshot };
