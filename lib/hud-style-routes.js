'use strict';

const express = require('express');
const path = require('path');
const access = require('./access');
const styles = require('./hud-styles');
const preview = require('./hud-style-preview');
const custom = require('./music-video-hud/custom-styles');
const defaultBriefing = require('./hud-style-briefing');
function registerHudStyleRoutes(app, { briefing = defaultBriefing } = {}) {
  const route = (method, url, handler, middleware = []) => app[method](url, ...middleware, async (req, res) => {
    try { await handler(req, res, access.viewerOf(req)); }
    catch (err) {
      if (res.destroyed || res.writableEnded) return;
      const status = { HUD_STYLE_NOT_FOUND: 404, BRANDING_NOT_FOUND: 404, HUD_STYLE_FORBIDDEN: 403, HUD_STYLE_INVALID: 400, HUD_STYLE_LIMIT: 409, HUD_PREVIEW_UNAVAILABLE: 501,
        HUD_STYLE_BRIEFING_UNAVAILABLE: 503, COST_APPROVAL_REQUIRED: 409, LOGIN_UNCONFIRMED: 401,
        BUDGET_EXCEEDED: 402, BUDGET_INSUFFICIENT: 402 }[err.code] || (err.name === 'BudgetError' ? err.status : null) || 500;
      res.status(status).json({ code: err.code || 'HUD_STYLE_ERROR', error: status === 500 ? 'HUD-Stil konnte nicht verarbeitet werden.' : err.messageDe || err.message,
        ...(err.data?.errors ? { errors: err.data.errors } : {}), ...(err.data?.estimate ? { estimate: err.data.estimate } : {}),
        ...(err.budget ? { budget: err.budget, estimateUsd: err.estimateUsd, remainingUsd: err.remainingUsd } : {}),
        ...(Number.isFinite(err.costUsd) ? { costUsd: err.costUsd } : {}) });
    }
  });
  const limits = new Map();
  const briefingLimits = new Map();
  route('get', '/api/hud-styles', async (_req, res, viewer) => res.json({ builtins: styles.builtins(), styles: await styles.listStyles({ viewer }), briefing: briefing.capabilities(viewer) }));
  route('post', '/api/hud-styles/briefing/estimate', async (req, res, viewer) => res.json(await briefing.estimateBriefing(req.body, { viewer })));
  route('post', '/api/hud-styles/from-briefing', async (req, res, viewer) => {
    const now = Date.now(), key = viewer.email || req.ip || 'local';
    for (const [id, entry] of briefingLimits) if (now - entry.start >= 60000) briefingLimits.delete(id);
    const entry = briefingLimits.get(key) || { start: now, count: 0 }; briefingLimits.set(key, entry);
    if (++entry.count > 5) { res.set('Retry-After', String(Math.max(1, Math.ceil((entry.start + 60000 - now) / 1000)))); return res.status(429).json({ code: 'HUD_STYLE_BRIEFING_RATE_LIMIT', error: 'Höchstens 5 Briefing-Anfragen pro Minute.' }); }
    const controller = new AbortController();
    const abort = () => controller.abort();
    const close = () => { if (!res.writableEnded) abort(); };
    req.once('aborted', abort); res.once('close', close);
    if (req.aborted || res.destroyed) abort();
    try { res.json(await briefing.fromBriefing(req.body, { viewer, signal: controller.signal, lang: req.get('X-UI-Language') || 'de' })); }
    finally { req.off('aborted', abort); res.off('close', close); }
  });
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
