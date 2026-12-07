// Loaded only by speech pages, leaving all music page scripts and cache keys unchanged.
(function () {
  'use strict';
  const stateAt = window.HudState.frameState;
  window.HudState.frameState = function (graphics, time, options) {
    const state = stateAt(graphics, time, options);
    // Empty beat arrays otherwise synthesize a 120 BPM clock with 0.5 energy.
    state.kick = 0;
    state.camera.kick = 0;
    state.transition = null;
    if (state.hud) state.hud.title.pulse = 0;
    state.fx = null;
    return state;
  };
  const render = window.HudView.render;
  window.HudView.render = function (state) {
    const out = render(state);
    if (window.__HUD_DATA.graphics.theme === 'news') {
      document.getElementById('news-alert').style.opacity = '1';
      document.getElementById('news-live-dot').style.opacity = '1';
    }
    return out;
  };
})();
