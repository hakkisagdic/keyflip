// Steps that only touch the Claude desktop app ask "is the DESKTOP APP running", not "is any claude
// process running": a terminal Claude Code session must not block the login swap, the chat merge or
// the quit wait. KEYFLIP_TEST_CLAUDE=cli is "a CLI is up, the app is not". No real app is touched.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import * as cli from '../src/cli.js';
import * as appctl from '../src/platform.js';
import * as appauth from '../src/appauth.js';
import { tmpdir, slow } from './helpers.js';

function withMode(mode, fn) {
  const prev = process.env.KEYFLIP_TEST_CLAUDE;
  process.env.KEYFLIP_TEST_CLAUDE = mode;
  const restore = function () {
    if (prev === undefined) delete process.env.KEYFLIP_TEST_CLAUDE;
    else process.env.KEYFLIP_TEST_CLAUDE = prev;
  };
  try {
    const r = fn();
    if (r && typeof r.then === 'function') return r.finally(restore);
    restore();
    return r;
  } catch (e) {
    restore();
    throw e;
  }
}

// A darwin ctx with a fake desktop app data dir: one saved app login ('A') the app has since left,
// and two accounts' session pointers for consolidate to merge.
function setup() {
  const home = tmpdir();
  const appDataDir = path.join(home, 'Library', 'Application Support', 'Claude');
  fs.mkdirSync(appDataDir, { recursive: true });
  const cfg = path.join(appDataDir, 'config.json');
  fs.writeFileSync(cfg, JSON.stringify({ 'oauth:tokenCache': 'TOKEN-A-V1', 'oauth:tokenCacheV2': 'TOKEN-A-V2' }));
  fs.writeFileSync(path.join(appDataDir, 'Cookies'), 'sessionKey COOKIES-A');
  const ctx = {
    home: home,
    platform: 'darwin',
    appDataDir: appDataDir,
    configDir: path.join(home, '.config', 'keyflip'),
    now: function () {
      return '2026-01-01T00:00:00.000Z';
    },
  };
  fs.mkdirSync(ctx.configDir, { recursive: true });
  assert.strictEqual(appauth.snapshotToProfile(ctx, 'A').ok, true);
  fs.writeFileSync(cfg, JSON.stringify({ 'oauth:tokenCache': 'TOKEN-B-V1', 'oauth:tokenCacheV2': 'TOKEN-B-V2' }));
  fs.writeFileSync(path.join(appDataDir, 'Cookies'), 'sessionKey COOKIES-B');
  const store = path.join(appDataDir, 'claude-code-sessions');
  const ids = [
    ['aaaaaaaa-0000-4000-8000-000000000001', 'aaaaaaaa-0000-4000-8000-0000000000a1', 'local_1', 'cs1'],
    ['bbbbbbbb-0000-4000-8000-000000000002', 'bbbbbbbb-0000-4000-8000-0000000000b2', 'local_2', 'cs2'],
  ];
  ids.forEach(function (x) {
    fs.mkdirSync(path.join(store, x[0], x[1]), { recursive: true });
    fs.writeFileSync(
      path.join(store, x[0], x[1], x[2] + '.json'),
      JSON.stringify({ sessionId: x[2], cliSessionId: x[3], title: 't-' + x[2] }),
    );
  });
  return { ctx: ctx, cfg: cfg, store: store, ids: ids };
}

test('test mode "cli": a CLI is up, the desktop app is not; existing values keep their meaning', function () {
  withMode('cli', function () {
    assert.strictEqual(appctl.isClaudeRunning('darwin'), true);
    assert.strictEqual(appctl.isDesktopAppRunning('darwin'), false);
  });
  withMode('running', function () {
    assert.strictEqual(appctl.isClaudeRunning('darwin'), true);
    assert.strictEqual(appctl.isDesktopAppRunning('darwin'), true);
  });
  withMode('stopped', function () {
    assert.strictEqual(appctl.isClaudeRunning('darwin'), false);
    assert.strictEqual(appctl.isDesktopAppRunning('darwin'), false);
  });
});

// A shell in a sandbox may not run ps. "No list" is not "no process": the app's files would be written while it is open.
test(
  'a ps that is refused or lists nothing never reads as "Claude is closed"',
  { skip: process.platform === 'win32' && 'needs sh' },
  function () {
    const dir = tmpdir();
    const ps = (body) => fs.writeFileSync(path.join(dir, 'ps'), '#!/bin/sh\n' + body + '\n', { mode: 0o755 });
    const prev = [process.env.PATH, process.env.KEYFLIP_TEST_CLAUDE];
    const ask = () => [appctl.isClaudeRunning('darwin'), appctl.isDesktopAppRunning('darwin')];
    process.env.PATH = dir + path.delimiter + prev[0];
    delete process.env.KEYFLIP_TEST_CLAUDE;
    try {
      ps('echo "ps: Operation not permitted" >&2; exit 1');
      assert.deepStrictEqual(ask(), [true, true]);
      ps('exit 0');
      assert.deepStrictEqual(ask(), [true, true]);
      ps('echo /sbin/launchd');
      assert.deepStrictEqual(ask(), [false, false]);
      ps('echo /usr/local/bin/claude --resume');
      assert.deepStrictEqual(ask(), [true, false]);
      ps('echo /Applications/Claude.app/Contents/MacOS/Claude');
      assert.deepStrictEqual(ask(), [true, true]);
    } finally {
      process.env.PATH = prev[0];
      if (prev[1] !== undefined) process.env.KEYFLIP_TEST_CLAUDE = prev[1];
    }
  },
);

test('CLI running, desktop app not: switchDesktopLogin swaps the app login and consolidateAndReport merges', async function () {
  await withMode('cli', async function () {
    const s = setup();
    const sw = await cli.switchDesktopLogin(s.ctx, 'A', {});
    assert.strictEqual(sw.ok, true, 'login swap is not blocked by a CLI session');
    const cfg = JSON.parse(fs.readFileSync(s.cfg, 'utf8'));
    assert.strictEqual(cfg['oauth:tokenCacheV2'], 'TOKEN-A-V2');

    const c = cli.consolidateAndReport(s.ctx);
    assert.strictEqual(c.ok, true);
    assert.strictEqual(c.merged, 2);
    assert.ok(fs.existsSync(path.join(s.store, s.ids[0][0], s.ids[0][1], 'local_2.json')));
  });
});

test('desktop app running: switchDesktopLogin and consolidateAndReport still refuse', async function () {
  await withMode('running', async function () {
    const s = setup();
    assert.deepStrictEqual(await cli.switchDesktopLogin(s.ctx, 'A', {}), { ok: false, reason: 'Claude is open' });
    assert.strictEqual(JSON.parse(fs.readFileSync(s.cfg, 'utf8'))['oauth:tokenCacheV2'], 'TOKEN-B-V2');
    const c = cli.consolidateAndReport(s.ctx);
    assert.strictEqual(c.ok, false);
    assert.strictEqual(c.merged, 0);
    assert.ok(!fs.existsSync(path.join(s.store, s.ids[0][0], s.ids[0][1], 'local_2.json')));
  });
});

test('waitForQuit returns at once while only a CLI runs; it still waits for the desktop app', async function () {
  const ctx = { platform: 'darwin' };
  await withMode('cli', async function () {
    const t0 = Date.now();
    await cli.waitForQuit(ctx); // the default timeout is 20 s
    // slow() (test/helpers.js) is capped at 8, so the bound is at most 16 s and stays below the 20 s default wait
    // that the broken code would take.
    assert.ok(Date.now() - t0 < 2000 * slow(), 'no wait: the desktop app is already gone');
  });
  await withMode('running', async function () {
    const t0 = Date.now();
    await cli.waitForQuit(ctx, 500);
    // a timer may fire a moment early by this clock (499 ms was seen in CI)
    assert.ok(Date.now() - t0 >= 480, 'waits for the app while it runs');
  });
});

test('isDesktopAppUp: the desktop-only question follows the test mode; off macOS it stays the broad check', function () {
  withMode('cli', function () {
    assert.strictEqual(appctl.isDesktopAppUp('darwin'), false);
    assert.strictEqual(appctl.isDesktopAppUp('win32'), false);
  });
  withMode('running', function () {
    assert.strictEqual(appctl.isDesktopAppUp('darwin'), true);
  });
  // No test mode: Windows and Linux cannot tell the app from a CLI, so they must not claim "app down"
  // while the broad check says something is up.
  const prev = process.env.KEYFLIP_TEST_CLAUDE;
  delete process.env.KEYFLIP_TEST_CLAUDE;
  try {
    ['win32', 'linux'].forEach(function (p) {
      assert.strictEqual(appctl.isDesktopAppUp(p), appctl.isClaudeRunning(p));
    });
  } finally {
    if (prev !== undefined) process.env.KEYFLIP_TEST_CLAUDE = prev;
  }
});

test('on win32 a CLI-only test mode never reports the app up, but switchDesktopLogin keeps refusing when the app runs', async function () {
  await withMode('running', async function () {
    const s = setup();
    s.ctx.platform = 'win32';
    assert.deepStrictEqual(await cli.switchDesktopLogin(s.ctx, 'A', {}), { ok: false, reason: 'Claude is open' });
  });
});
