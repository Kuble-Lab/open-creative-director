'use strict';

const express = require('express');
const path = require('path');
const access = require('./access');
const styles = require('./hud-styles');
const preview = require('./hud-style-preview');
const custom = require('./music-video-hud/custom-styles');
function registerHudStyleRoutes(app) {
  const route = (method, url, handler, middleware = []) => app[method](url, ...middleware, async (req, res) => {
    try { await handler(req, res, access.viewerOf(req)); }
    catch (err) {
      const status = { HUD_STYLE_NOT_FOUND: 404, BRANDING_NOT_FOUND: 404, HUD_STYLE_FORBIDDEN: 403, HUD_STYLE_INVALID: 400, HUD_STYLE_LIMIT: 409, HUD_PREVIEW_UNAVAILABLE: 501 }[err.code] || 500;
      res.status(status).json({ code: err.code || 'HUD_STYLE_ERROR', error: status === 500 ? 'HUD-Stil konnte nicht verarbeitet werden.' : err.message, ...(err.data?.errors ? { errors: err.data.errors } : {}) });
    }
  });
  const limits = new Map();
  route('get', '/api/hud-styles', async (_req, res, viewer) => res.json({ builtins: styles.builtins(), styles: await styles.listStyles({ viewer }) }));
  route('post', '/api/hud-styles/from-branding', async (req, res, viewer) => res.json(await styles.styleFromBranding(req.body?.branding, { viewer, base: req.body?.base })));
  route('post', '/api/hud-styles/preview', async (req, res, viewer) => {
    const now = Date.now(), key = viewer.email || req.ip || 'local';
    for (const [id, entry] of limits) if (now - entry.start > 60000) limits.delete(id);
    const entry = limits.get(key) || { start: now, count: 0 }; limits.set(key, entry);
    if (++entry.count > 20) return res.status(429).json({ code: 'HUD_PREVIEW_RATE_LIMIT', error: 'Höchstens 20 Vorschauen pro Minute.' });
    const { style, time = 0, format = 'html' } = req.body || {};
    if (!['html', 'png'].includes(format)) throw styles.invalid('format muss html oder png sein.');
    const html = await preview.htmlPreview(style, { viewer, time });
    res.type(format === 'html' ? 'text/html' : 'image/png').send(format === 'html' ? html : await preview.pngPreview(html));
  });
  route('post', '/api/hud-styles', async (req, res, viewer) => res.status(201).json(await styles.createStyle(req.body, { viewer })));
  route('get', '/api/hud-styles/:id', async (req, res, viewer) => { const style = await styles.readStyle(req.params.id, { viewer }); res.json({ ...style, editable: styles.editableBy(style, viewer) }); });
  route('patch', '/api/hud-styles/:id', async (req, res, viewer) => res.json(await styles.updateStyle(req.params.id, req.body, { viewer })));
  route('delete', '/api/hud-styles/:id', async (req, res, viewer) => { await styles.deleteStyle(req.params.id, { viewer }); res.json({ ok: true }); });
  route('post', '/api/hud-styles/:id/duplicate', async (req, res, viewer) => res.status(201).json(await styles.duplicateStyle(req.params.id, { viewer })));
  const raw = express.raw({ type: () => true, limit: Math.max(custom.LIMITS.logo, custom.LIMITS.font) });
  const body = (req, res, next) => raw(req, res, (err) => err ? res.status(400).json({ code: 'HUD_STYLE_INVALID', errors: ['Asset ist zu gross.'], error: 'Asset ist zu gross.' }) : next());
  route('post', '/api/hud-styles/:id/assets', async (req, res, viewer) => {
    const result = await styles.saveAsset(req.params.id, { buffer: req.body, filename: req.get('X-File-Name'), kind: req.query.kind || req.get('X-Asset-Kind') }, { viewer });
    res.status(201).json({ file: result.file });
  }, [body]);
  route('get', '/api/hud-styles/:id/assets/:file', async (req, res, viewer) => {
    const data = await styles.readAsset(req.params.id, req.params.file, { viewer });
    res.set('Cache-Control', 'private, no-store'); res.set('X-Content-Type-Options', 'nosniff');
    res.type(styles.MIME[path.extname(req.params.file).toLowerCase()]).send(data);
  });
  route('delete', '/api/hud-styles/:id/assets/:file', async (req, res, viewer) => { await styles.deleteAsset(req.params.id, req.params.file, { viewer }); res.json({ ok: true }); });
}
module.exports = { registerHudStyleRoutes };
