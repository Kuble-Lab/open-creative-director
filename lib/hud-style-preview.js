'use strict';

// Preview-only HTML and free Chromium screenshots; never used for render-node pages.
const fs = require('fs/promises');
const path = require('path');
const os = require('os');
const { execFile } = require('child_process');
const styles = require('./hud-styles');
const custom = require('./music-video-hud/custom-styles');
const graphicsLib = require('./music-video-hud/graphics');
const composition = require('./music-video-hud/composition');
const { GSAP_URL } = require('./explainer-scene');
const MAX_PAGE_BYTES = 5 * 1024 * 1024;
function unavailable() { return Object.assign(new Error('Chromium ist für die HUD-Vorschau nicht verfügbar.'), { code: 'HUD_PREVIEW_UNAVAILABLE' }); }
function timeOf(value = 0) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 8) throw styles.invalid('time muss zwischen 0 und 8 Sekunden liegen.');
  return value;
}
async function htmlPreview(input, { viewer, time = 0 } = {}) {
  timeOf(time);
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw styles.invalid('style muss ein Objekt sein.');
  // An id with stored file references must be accessible; embedded snapshots remain portable.
  if (input.id && ([...Object.values(input.fonts || {}), input.logo].some((ref) => ref && ref.file && !ref.branding))) await styles.readStyle(input.id, { viewer });
  const style = custom.snapshot(await styles.hydrate({ ...input, id: input.id || 'u-preview-0000' }, { viewer }));
  const { graphics } = graphicsLib.prepareGraphics(graphicsLib.demoGraphics({ duration: 8 }), { style, karaoke: false });
  let html = composition.buildChunkHtml({ graphics, chunk: { start: 0, end: 8, startFrame: 0, endFrame: 192, duration: 8, clipSeconds: 8 }, options: { effects: 'off' } });
  html = html.replace(/<video\b[^>]*><\/video>/g, '<div style="position:absolute;inset:0;background:radial-gradient(ellipse at 65% 35%,#607780 0%,#283640 40%,#101820 80%);width:100%;height:100%"></div>');
  let gsap = null;
  const paths = [path.join(__dirname, '..', 'node_modules', 'gsap', 'dist', 'gsap.min.js'), path.join(__dirname, '..', 'render-node', 'node_modules', 'gsap', 'dist', 'gsap.min.js')];
  for (const file of paths) { try { gsap = await fs.readFile(file, 'utf8'); break; } catch (_) { /* optional offline dependency */ } }
  if (gsap) html = html.replace(`<script src="${GSAP_URL}"></script>`, () => `<script>${gsap.replace(/<\/script/gi, '<\\/script')}</script>`);
  // No media requests, filesystem reads, arbitrary network or nested frames in previews.
  html = html.replace(/<meta http-equiv="Content-Security-Policy"[^>]*>/i, `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline' ${gsap ? '' : GSAP_URL}; style-src 'unsafe-inline'; img-src data:; font-src data:; connect-src 'none'; media-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'">`);
  const seek = `<script>(function(){function seek(t){t=Number(t);if(!Number.isFinite(t))return;t=Math.max(0,Math.min(8,t));Object.values(window.__timelines||{}).forEach(function(tl){tl.pause();tl.seek(t,false);});if(window.__hudRenderAt)window.__hudRenderAt(t);document.documentElement.dataset.previewReady='true';}window.addEventListener('message',function(e){if(e.source!==window.parent)return;var d=e.data;if(d&&typeof d==='object'&&(d.type==='seek'||d.type==='hud-preview-seek'))seek(d.time==null?d.t:d.time);});seek(new URLSearchParams(location.search).has('t')?Number(new URLSearchParams(location.search).get('t')):${JSON.stringify(time)});})();</script>`;
  html = html.replace('</body>', `${seek}</body>`);
  if (Buffer.byteLength(html) > MAX_PAGE_BYTES) throw styles.invalid('Vorschauseite ist zu gross.');
  return html;
}
async function chromePath() {
  const usable = async (file) => { try { await fs.access(file, require('fs').constants.X_OK); return file; } catch (_) { return null; } };
  // An explicit empty/nonexistent override disables discovery (also useful in tests).
  if (Object.prototype.hasOwnProperty.call(process.env, 'HUD_PREVIEW_CHROME')) return usable(process.env.HUD_PREVIEW_CHROME);
  for (const file of ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome']) { if (await usable(file)) return file; }
  for (const root of [path.join(os.homedir(), '.cache', 'ms-playwright'), path.join(os.homedir(), 'Library', 'Caches', 'ms-playwright')]) {
    let entries = []; try { entries = await fs.readdir(root); } catch (_) { continue; }
    for (const entry of entries.filter((n) => /^chromium(?:_headless_shell)?-/.test(n)).sort().reverse()) {
      const base = path.join(root, entry);
      let children = []; try { children = await fs.readdir(base); } catch (_) { continue; }
      for (const child of children) for (const relative of ['chrome', 'chrome-headless-shell', 'Chromium.app/Contents/MacOS/Chromium', 'Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing']) {
        const file = path.join(base, child, relative); if (await usable(file)) return file;
      }
    }
  }
  for (const root of (process.env.PATH || '').split(path.delimiter).filter(Boolean)) for (const name of ['chromium', 'google-chrome']) { const file = path.join(root, name); if (await usable(file)) return file; }
  return null;
}
async function pngPreview(html) {
  const chrome = await chromePath();
  if (!chrome) throw unavailable();
  if (typeof html !== 'string' || Buffer.byteLength(html) > MAX_PAGE_BYTES) throw styles.invalid('Vorschauseite ist zu gross.');
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'hud-preview-'));
  try {
    const page = path.join(temp, 'preview.html'), screenshot = path.join(temp, 'preview.png');
    await fs.writeFile(page, html);
    await new Promise((resolve, reject) => execFile(chrome, ['--headless', ...(typeof process.getuid === 'function' && process.getuid() === 0 ? ['--no-sandbox'] : []), '--disable-gpu', '--no-first-run', '--disable-background-networking', '--disable-component-update', '--hide-scrollbars', `--user-data-dir=${path.join(temp, 'profile')}`, '--window-size=1920,1080', '--force-device-scale-factor=1', '--virtual-time-budget=5000', `--screenshot=${screenshot}`, require('url').pathToFileURL(page).href], { timeout: 20000, maxBuffer: 256 * 1024 }, (err) => err ? reject(unavailable()) : resolve()));
    const stat = await fs.stat(screenshot);
    if (stat.size > 12 * 1024 * 1024) throw styles.invalid('PNG-Vorschau ist zu gross.');
    return await fs.readFile(screenshot);
  } finally { await fs.rm(temp, { recursive: true, force: true }); }
}
module.exports = { htmlPreview, pngPreview, chromePath, timeOf, MAX_PAGE_BYTES };
