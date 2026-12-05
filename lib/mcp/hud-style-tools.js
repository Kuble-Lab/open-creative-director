'use strict';

const styles = require('../hud-styles');
const { defineTool, ToolError } = require('./tools');
function createHudStyleTools() {
  const tool = (name, description, properties, required, handler) => defineTool({ name, description, right: 'read', annotations: { readOnlyHint: true }, inputSchema: { type: 'object', properties, required, additionalProperties: false }, handler: async (args, ctx) => {
    try { return await handler(args, ctx); } catch (err) { if (/^(HUD_STYLE_|BRANDING_)/.test(err.code || '')) throw new ToolError(`${err.code}: ${err.message}`); throw err; }
  } });
  return [
    tool('list_hud_styles', 'List built-in and visible custom HUD styles with their bases, accents and text slots. Use a custom u-… id as the theme of music_video.hud_plan or hud_render.', {}, [], async (_args, { viewer }) => ({ builtins: styles.builtins(), styles: await Promise.all((await styles.listStyles({ viewer })).map(async (summary) => ({ ...summary, slots: (await styles.readStyle(summary.id, { viewer })).slots }))) })),
    tool('get_hud_style', 'Read a visible HUD style without embedded data URLs: assets are filenames. Built-in ids and custom u-… ids are accepted.', { style_id: { type: 'string', minLength: 1, maxLength: 64 } }, ['style_id'], async ({ style_id }, { viewer }) => {
      const builtin = styles.builtins().find((s) => s.id === style_id);
      if (builtin) return builtin;
      const style = await styles.readStyle(style_id, { viewer });
      return { ...style, editable: styles.editableBy(style, viewer) };
    })
  ];
}
module.exports = { createHudStyleTools };
