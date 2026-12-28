import './setup.js'; // first: every temp folder below lands in this process's own root
import assert from 'node:assert';
import os from 'os';
import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';
import { MemoryStore } from '../src/stores/index.js';

function tmpdir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'keyflip-test-'));
}

// A hermetic context: temp home, in-memory credential store, fixed clock.
function makeCtx(overrides) {
  overrides = overrides || {};
  const home = overrides.home || tmpdir();
  const configDir = overrides.configDir || path.join(home, '.config', 'keyflip');
  const claudeDir = overrides.claudeDir || path.join(home, '.claude');
  const claudeConfigPath = path.join(home, '.claude.json');
  const claudeSettingsPath = overrides.claudeSettingsPath || path.join(claudeDir, 'settings.json');
  const credsFilePath = path.join(claudeDir, '.credentials.json');
  fs.mkdirSync(configDir, { recursive: true });
  const ctx = {
    home: home,
    platform: overrides.platform || 'linux',
    configDir: configDir,
    claudeDir: claudeDir,
    claudeConfigPath: claudeConfigPath,
    claudeSettingsPath: claudeSettingsPath,
    credsFilePath: credsFilePath,
    account: 'tester',
    store: overrides.store || new MemoryStore(),
    now:
      overrides.now ||
      function () {
        return '2026-01-01T00:00:00.000Z';
      },
  };
  if (overrides.appDataDir) {
    ctx.appDataDir =
      overrides.appDataDir === true
        ? path.join(home, 'Library', 'Application Support', 'Claude')
        : overrides.appDataDir;
  }
  ['fetch', 'spawn', 'run', 'listProcesses', 'lsof', 'notify', 'nowMs', 'keysmithConfig'].forEach(function (k) {
    if (overrides[k] !== undefined) ctx[k] = overrides[k];
  });
  return ctx;
}

function writeClaude(ctx, obj) {
  fs.writeFileSync(ctx.claudeConfigPath, JSON.stringify(obj, null, 2));
}

function assertPrivateMode(file, message) {
  const st = fs.statSync(file);
  const label = message || file;
  if (process.platform === 'win32') {
    assert.ok(st.isFile(), label + ' — expected a regular file');
    fs.accessSync(file, fs.constants.R_OK | fs.constants.W_OK);
    return;
  }
  const mode = st.mode & 0o777;
  assert.strictEqual(mode, 0o600, label + ' — expected 0600, got 0' + mode.toString(8));
}

// The environment for a CLI a test spawns: every home-relative path points into `home`, so the child never reads or
// writes the real HOME (its config dir, lock files, Claude files) and does not depend on what the machine has.
function homeEnv(home) {
  return Object.assign({}, process.env, {
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: path.join(home, '.config'),
    KEYFLIP_CONFIG_DIR: path.join(home, '.config', 'keyflip'),
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    KEYFLIP_TEST_CLAUDE: 'stopped',
    KEYFLIP_APP_BUNDLE: path.join(home, 'no-such-Claude.app'),
  });
}

// True when this run has a throwaway keychain file (test/setup.js made one). Where it does not (the kit gate
// sandbox cannot run `security`), a test that needs the Keychain is skipped, and a test that only needs "no
// login" asks for the file backend instead (see fileBackendFor).
function hasKeychain() {
  return process.platform !== 'darwin' || !!process.env.KEYFLIP_KEYCHAIN_FILE;
}

// An empty credentials file under `home`: the store then uses the file backend and reads "no login", the same
// answer an empty throwaway keychain gives, but without a Keychain. Only written when the run has no throwaway
// keychain, so with one the test still exercises the Keychain path.
function fileBackendWithoutKeychain(home) {
  if (hasKeychain()) return;
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', '.credentials.json'), '');
}

// `false` where `ps` runs (every normal shell), else the reason to skip a test that needs it. The kit gate sandbox
// denies executing `ps` altogether, so a runner cannot verify its pid and a fake that reads its own tty sees nothing.
function psSkipReason() {
  if (process.platform === 'win32') return 'ps is not available on Windows';
  const r = spawnSync('ps', ['-o', 'pid=', '-p', String(process.pid)], { encoding: 'utf8' });
  const ok = r.status === 0 && new RegExp('\\b' + process.pid + '\\b').test(r.stdout || '');
  return ok ? false : 'ps cannot be executed here (kit gate sandbox)';
}

// Multiplier for short fixed test deadlines on a loaded machine, 1..8. KEYFLIP_TEST_SLOW (integer >= 1) decides first,
// then FAB_TIMEOUT_SCALE (number >= 1, rounded up), else the 1-minute load average per cpu, rounded up.
function slow() {
  const clamp = (n) => Math.min(8, Math.max(1, n));
  const own = process.env.KEYFLIP_TEST_SLOW;
  if (own !== undefined && own.trim() !== '') {
    const n = Number(own);
    if (Number.isInteger(n) && n >= 1) return clamp(n);
  }
  const scale = process.env.FAB_TIMEOUT_SCALE;
  if (scale !== undefined && scale.trim() !== '') {
    const n = Number(scale);
    if (Number.isFinite(n) && n >= 1) return clamp(Math.ceil(n));
  }
  return clamp(Math.ceil(os.loadavg()[0] / (os.cpus().length || 1)));
}

// Run fn, a switch of the desktop app, while config.json cannot be written and the cookies only once: they are replaced,
// and cannot be put back. The token of one account is then beside the cookies of the other.
function withHalfSwitch(ctx, fn) {
  const own = { writeFileSync: fs.writeFileSync, renameSync: fs.renameSync };
  const config = path.join(ctx.appDataDir, 'config.json');
  const cookies = path.join(ctx.appDataDir, 'Cookies');
  let left = 1;
  const guarded = (name, at) =>
    function () {
      const file = arguments[at];
      if (file === config || (file === cookies && left-- <= 0))
        throw Object.assign(new Error('made up'), { code: 'EBUSY' });
      return own[name].apply(fs, arguments);
    };
  fs.writeFileSync = guarded('writeFileSync', 0);
  fs.renameSync = guarded('renameSync', 1);
  try {
    return fn();
  } finally {
    Object.assign(fs, own);
  }
}

// A quota reading for a switch of the desktop app (desktopneed.js asks for the target first): the target has room, the
// account that the app is on is spent.
const roomThere = async (_ctx, names) =>
  Object.fromEntries(names.map((n, i) => [n, { status: 'ok', headroom: i ? 0 : 99, usage: {} }]));

export {
  roomThere,
  tmpdir,
  withHalfSwitch,
  makeCtx,
  writeClaude,
  assertPrivateMode,
  homeEnv,
  hasKeychain,
  fileBackendWithoutKeychain,
  psSkipReason,
  slow,
};
