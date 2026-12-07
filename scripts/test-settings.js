'use strict';

const assert = require('assert/strict');
const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');

const { SETTING_NAMES, createSettingsStore } = require('../lib/settings');

async function main() {
  const directory = await fsp.mkdtemp(path.join(os.tmpdir(), 'vcd-settings-'));
  const file = path.join(directory, 'settings.json');
  const originalEnvironment = Object.fromEntries(
    SETTING_NAMES.map((name) => [name, Object.prototype.hasOwnProperty.call(process.env, name) ? process.env[name] : undefined])
  );

  try {
    process.env.OPENROUTER_API_KEY = 'env-fallback-value';
    delete process.env.GTS_API_TOKEN;
    delete process.env.GEMINI_API_KEY; // a key in the shell must not become the fallback of this store
    const settings = createSettingsStore({ file, env: process.env });
    settings.loadSettings();

    assert.equal(settings.getSetting('OPENROUTER_API_KEY'), 'env-fallback-value');
    assert.deepEqual(
      settings.listSettingsStatus().find((entry) => entry.name === 'OPENROUTER_API_KEY'),
      { name: 'OPENROUTER_API_KEY', source: 'env', masked: 'env-…alue' }
    );
    assert.throws(() => settings.setSetting('NICHT_ERLAUBT', 'wert'), /nicht erlaubt/);
    assert.throws(() => settings.setSetting('GTS_API_TOKEN', 'x'.repeat(501)), /maximal 500/);

    settings.setSetting('OPENROUTER_API_KEY', '  settings-secret-value  ');
    assert.equal(settings.getSetting('OPENROUTER_API_KEY'), 'settings-secret-value');
    assert.equal(process.env.OPENROUTER_API_KEY, 'settings-secret-value');
    assert.deepEqual(
      settings.listSettingsStatus().find((entry) => entry.name === 'OPENROUTER_API_KEY'),
      { name: 'OPENROUTER_API_KEY', source: 'settings', masked: 'sett…alue' }
    );

    settings.setSetting('GTS_API_TOKEN', 'short-key');
    assert.equal(process.env.GTS_API_TOKEN, 'short-key');
    assert.deepEqual(
      settings.listSettingsStatus().find((entry) => entry.name === 'GTS_API_TOKEN'),
      { name: 'GTS_API_TOKEN', source: 'settings', masked: '…gesetzt' }
    );
    settings.setSetting('GTS_BASE_URL', ' https://knowledge.example.test/api/chatgpt/ ');
    assert.equal(process.env.GTS_BASE_URL, 'https://knowledge.example.test/api/chatgpt/');

    const stored = JSON.parse(await fsp.readFile(file, 'utf8'));
    assert.deepEqual(stored, {
      OPENROUTER_API_KEY: 'settings-secret-value',
      GTS_API_TOKEN: 'short-key',
      GTS_BASE_URL: 'https://knowledge.example.test/api/chatgpt/'
    });
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);

    settings.setSetting('OPENROUTER_API_KEY', '');
    assert.equal(settings.getSetting('OPENROUTER_API_KEY'), 'env-fallback-value');
    assert.equal(process.env.OPENROUTER_API_KEY, 'env-fallback-value');
    assert.equal(
      settings.listSettingsStatus().find((entry) => entry.name === 'OPENROUTER_API_KEY').source,
      'env'
    );

    settings.setSetting('GTS_API_TOKEN', '   ');
    assert.equal(settings.getSetting('GTS_API_TOKEN'), '');
    assert.equal(process.env.GTS_API_TOKEN, undefined);
    settings.setSetting('GTS_BASE_URL', '');
    assert.equal(settings.getSetting('GTS_BASE_URL'), '');
    assert.equal(process.env.GTS_BASE_URL, undefined);
    assert.deepEqual(JSON.parse(await fsp.readFile(file, 'utf8')), {});
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);

    // fal.ai key (node view): whitelisted, mirrored into the environment, masked in the status list
    assert.ok(SETTING_NAMES.includes('FAL_KEY'));
    delete process.env.FAL_KEY;
    settings.loadSettings();
    assert.equal(settings.listSettingsStatus().find((entry) => entry.name === 'FAL_KEY').source, null);
    settings.setSetting('FAL_KEY', ' 00000000-aaaa-bbbb-cccc-000000000000:secretvalue ');
    assert.equal(settings.getSetting('FAL_KEY'), '00000000-aaaa-bbbb-cccc-000000000000:secretvalue');
    assert.equal(process.env.FAL_KEY, '00000000-aaaa-bbbb-cccc-000000000000:secretvalue');
    assert.deepEqual(
      settings.listSettingsStatus().find((entry) => entry.name === 'FAL_KEY'),
      { name: 'FAL_KEY', source: 'settings', masked: '0000…alue' }
    );
    settings.setSetting('FAL_KEY', '');
    assert.equal(process.env.FAL_KEY, undefined);
    assert.deepEqual(JSON.parse(await fsp.readFile(file, 'utf8')), {});

    // Google AI Studio key (lib/gemini-images.js): whitelisted, mirrored into the environment, masked; any form of key (no prefix)
    assert.ok(SETTING_NAMES.includes('GEMINI_API_KEY'));
    assert.equal(settings.listSettingsStatus().find((entry) => entry.name === 'GEMINI_API_KEY').source, null);
    settings.setSetting('GEMINI_API_KEY', ' test-only-gemini-key-not-real ');
    assert.equal(settings.getSetting('GEMINI_API_KEY'), 'test-only-gemini-key-not-real');
    assert.equal(process.env.GEMINI_API_KEY, 'test-only-gemini-key-not-real');
    assert.deepEqual(
      settings.listSettingsStatus().find((entry) => entry.name === 'GEMINI_API_KEY'),
      { name: 'GEMINI_API_KEY', source: 'settings', masked: 'test…real' }
    );
    settings.setSetting('GEMINI_API_KEY', '');
    assert.equal(process.env.GEMINI_API_KEY, undefined);
    assert.deepEqual(JSON.parse(await fsp.readFile(file, 'utf8')), {});

    // Juice key (node design.juice): whitelisted, stored with mode 600, masked, mirrored into the environment that lib/juice.js reads on every request;
    // the value in the settings wins over the server environment, removing it falls back to the environment
    assert.ok(SETTING_NAMES.includes('JUICE_API_KEY'));
    {
      const juiceFile = path.join(directory, 'juice-settings.json');
      const juiceEnv = { JUICE_API_KEY: 'ms_live_env_only_fallback_0000' };
      const juiceStore = createSettingsStore({ file: juiceFile, env: juiceEnv });
      juiceStore.loadSettings();
      const client = require('../lib/juice').createClient({ env: juiceEnv });
      assert.equal(client.hasKey(), true, 'the environment key counts');
      assert.deepEqual(juiceStore.listSettingsStatus().find((entry) => entry.name === 'JUICE_API_KEY'), { name: 'JUICE_API_KEY', source: 'env', masked: 'ms_l…0000' });
      juiceStore.setSetting('JUICE_API_KEY', ' ms_live_from_settings_not_real_1234 ');
      assert.equal(juiceEnv.JUICE_API_KEY, 'ms_live_from_settings_not_real_1234', 'the settings win and are used without a restart');
      const status = juiceStore.listSettingsStatus().find((entry) => entry.name === 'JUICE_API_KEY');
      assert.deepEqual(status, { name: 'JUICE_API_KEY', source: 'settings', masked: 'ms_l…1234' });
      assert.ok(!JSON.stringify(juiceStore.listSettingsStatus()).includes('from_settings_not_real'), 'the status never carries the key');
      assert.equal(fs.statSync(juiceFile).mode & 0o777, 0o600);
      juiceStore.setSetting('JUICE_API_KEY', '');
      assert.equal(juiceEnv.JUICE_API_KEY, 'ms_live_env_only_fallback_0000', 'removing the setting falls back to the environment');
      const bare = {};
      const bareStore = createSettingsStore({ file: path.join(directory, 'juice-bare.json'), env: bare });
      bareStore.loadSettings();
      assert.equal(require('../lib/juice').createClient({ env: bare }).hasKey(), false);
      assert.match(require('../lib/juice').message('key', 'de'), /Einstellungen → Dienste/);
    }

    // Vivix key (node video.vivix): whitelisted, stored with mode 600, masked, mirrored into the environment that lib/vivix.js reads on every request;
    // the value in the settings wins over the server environment, removing it falls back to the environment
    assert.ok(SETTING_NAMES.includes('VIVIX_API_KEY'));
    {
      const vivixFile = path.join(directory, 'vivix-settings.json');
      const vivixEnv = { VIVIX_API_KEY: 'ms_live_env_only_fallback_0000' };
      const vivixStore = createSettingsStore({ file: vivixFile, env: vivixEnv });
      vivixStore.loadSettings();
      const authorizations = [];
      const client = require('../lib/vivix').createClient({ env: vivixEnv, fetchImpl: async (_url, options) => {
        authorizations.push(options.headers.Authorization);
        return new Response(JSON.stringify({ code: 0, data: options.method === 'POST'
          ? { results: [{ job_id: 'job_settings', status: 'queued' }] }
          : { job_id: 'job_settings', status: 'succeeded', video_url: 'https://static.vivi-x.ai/settings.mp4' } }));
      } });
      await client.generate({ model: 'vivix-w1.2', jobs: [{}] });
      assert.equal(client.hasKey(), true, 'the environment key counts');
      assert.deepEqual(vivixStore.listSettingsStatus().find((entry) => entry.name === 'VIVIX_API_KEY'), { name: 'VIVIX_API_KEY', source: 'env', masked: 'ms_l…0000' });
      vivixStore.setSetting('VIVIX_API_KEY', ' ms_live_from_settings_not_real_1234 ');
      assert.equal(vivixEnv.VIVIX_API_KEY, 'ms_live_from_settings_not_real_1234', 'the settings win and are used without a restart');
      await client.generate({ model: 'vivix-w1.2', jobs: [{}] });
      assert.deepEqual(authorizations, ['Bearer ms_live_env_only_fallback_0000', 'Bearer ms_live_env_only_fallback_0000', 'Bearer ms_live_from_settings_not_real_1234', 'Bearer ms_live_from_settings_not_real_1234']);
      const status = vivixStore.listSettingsStatus().find((entry) => entry.name === 'VIVIX_API_KEY');
      assert.deepEqual(status, { name: 'VIVIX_API_KEY', source: 'settings', masked: 'ms_l…1234' });
      assert.ok(!JSON.stringify(vivixStore.listSettingsStatus()).includes('from_settings_not_real'), 'the status never carries the key');
      assert.equal(fs.statSync(vivixFile).mode & 0o777, 0o600);
      vivixStore.setSetting('VIVIX_API_KEY', '');
      assert.equal(vivixEnv.VIVIX_API_KEY, 'ms_live_env_only_fallback_0000', 'removing the setting falls back to the environment');
      const bare = {};
      const bareStore = createSettingsStore({ file: path.join(directory, 'vivix-bare.json'), env: bare });
      bareStore.loadSettings();
      assert.equal(require('../lib/vivix').createClient({ env: bare }).hasKey(), false);
      assert.match(require('../lib/vivix').message('key', 'de'), /Einstellungen → Dienste/);
    }

    // plain on/off switches: a default, a whitelist, stored under "preferences", never in the key list
    assert.equal(settings.getPreference('askVideoModel'), true, 'the video model is asked by default');
    assert.deepEqual(settings.listPreferences(), { askVideoModel: true, higgsfieldUsdPerCredit: null, magnificUsdPerCredit: null });
    assert.throws(() => settings.getPreference('other'), /nicht erlaubt/);
    assert.throws(() => settings.setPreference('other', true), /nicht erlaubt/);
    assert.throws(() => settings.setPreference('askVideoModel', 'no'), /true oder false/);
    assert.deepEqual(settings.setPreference('askVideoModel', false), { askVideoModel: false, higgsfieldUsdPerCredit: null, magnificUsdPerCredit: null });
    assert.deepEqual(JSON.parse(await fsp.readFile(file, 'utf8')), { preferences: { askVideoModel: false } });
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    settings.setSetting('GTS_BASE_URL', 'https://knowledge.example.test/api/');
    assert.equal(JSON.parse(await fsp.readFile(file, 'utf8')).preferences.askVideoModel, false, 'a key change keeps the switches');
    settings.loadSettings();
    assert.equal(settings.getPreference('askVideoModel'), false, 'survives a reload');
    assert.equal(settings.listSettingsStatus().some((entry) => entry.name === 'preferences'), false);
    settings.setSetting('GTS_BASE_URL', '');
    assert.deepEqual(settings.setPreference('askVideoModel', true), { askVideoModel: true, higgsfieldUsdPerCredit: null, magnificUsdPerCredit: null });
    assert.deepEqual(JSON.parse(await fsp.readFile(file, 'utf8')), {}, 'the default is not stored');

    console.log('Settings: Whitelist, Maskierung, Set/Get/Delete, Env-Fallback, Spiegelung und Dateirechte sind korrekt.');
  } finally {
    for (const name of SETTING_NAMES) {
      if (originalEnvironment[name] === undefined) delete process.env[name];
      else process.env[name] = originalEnvironment[name];
    }
    await fsp.rm(directory, { recursive: true, force: true });
  }
  console.log('test-settings.js: ok');
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
