// `failover release` must not forget a half-done cleanup: when settings.json could not be cleaned,
// the state and txn files stay (with retryNeeded) so the next release, `failover status` and the
// autoswitch tick still know Claude Code points at the gateway. Hermetic: temp HOME and config dir,
// fake gateway fetch, fake spawn. No real settings, key, keychain or app is touched.
import test from 'node:test';
import assert from 'node:assert';
import { EventEmitter } from 'events';
import fs from 'fs';
import path from 'path';
import { makeCtx } from './helpers.js';
import * as config from '../src/config.js';
import * as provider from '../src/provider.js';
import * as failover from '../src/failover.js';
import * as fosurface from '../src/fosurface.js';
import { main as cliMain } from '../src/cli.js';

const FAKE_GW_KEY = 'ks_FAKE_GATEWAY_KEY_FOR_TESTS';
const ALL_MODELS = ['claude-failover', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'];

function setupGateway(ctx) {
  const ksPath = path.join(ctx.home, 'keysmith-config.json');
  fs.writeFileSync(
    ksPath,
    JSON.stringify({
      aliases: { 'claude-failover': ['claude-failover-api/claude-opus-5-5', 'agy/claude-sonnet-5-5-low'] },
      limits: { spend: { 'claude-failover-api': { usd: 25, since: '2026-11-12', until: '2026-12-09' } } },
    }),
  );
  ctx.store.setProfile('provider__keysmith-failover', FAKE_GW_KEY);
  provider.add(ctx, 'keysmith-failover', {
    baseUrl: 'http://127.0.0.1:8787',
    authScheme: 'bearer',
    compat: 'anthropic',
    models: {
      default: 'claude-failover',
      smallFast: 'claude-failover',
      haiku: 'claude-failover',
      sonnet: 'claude-failover',
      opus: 'claude-failover',
    },
  });
  const gwFetch = async function (url) {
    if (/\/v1\/keysmith\/usage/.test(url)) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          spend: [
            {
              kind: 'adapter',
              target: 'claude-failover-api',
              cap: 25,
              spent: 1,
              exceeded: false,
              window: { since: '2026-11-12', until: '2026-12-09' },
              windowStatus: 'open',
            },
          ],
        }),
      };
    }
    return { ok: true, status: 200, json: async () => ({ data: ALL_MODELS.map((id) => ({ id })) }) };
  };
  return { ksPath, gwFetch };
}

function okSpawn() {
  return function () {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    setImmediate(function () {
      child.stdout.emit(
        'data',
        JSON.stringify({ type: 'result', is_error: false, result: 'OK', total_cost_usd: 0.005 }),
      );
      child.emit('close', 0);
    });
    return child;
  };
}

// Engage on cli-settings so the gateway keys really land in settings.json.
async function engagedOnSettings() {
  const ctx = makeCtx();
  const { ksPath, gwFetch } = setupGateway(ctx);
  config.set(ctx, 'failover.cliTarget', 'settings');
  const eng = await failover.engage(
    ctx,
    { from: 'gmail', manual: true },
    { fetch: gwFetch, keysmithConfig: ksPath, spawn: okSpawn(), nowMs: 1700004000000 },
  );
  assert.strictEqual(eng.ok, true, eng.reason);
  assert.strictEqual(eng.surface, 'cli-settings');
  const env = JSON.parse(fs.readFileSync(ctx.claudeSettingsPath, 'utf8')).env;
  assert.strictEqual(env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:8787', 'gateway keys are in settings.json');
  return { ctx, ksPath, gwFetch };
}

function stateFilesOf(ctx) {
  return {
    state: fs.existsSync(path.join(ctx.configDir, '.failover-state.json')),
    txn: fs.existsSync(fosurface.txnPath(ctx)),
    env: fs.existsSync(fosurface.envPath(ctx)),
    active: fs.existsSync(provider.activePath(ctx)),
  };
}

function lockSettings(ctx) {
  fs.chmodSync(ctx.claudeSettingsPath, 0o444);
}
function unlockSettings(ctx) {
  fs.chmodSync(ctx.claudeSettingsPath, 0o600);
}

async function runCli(argv, ctx) {
  const out = [];
  const origOut = process.stdout.write.bind(process.stdout);
  const prevExit = process.exitCode;
  process.stdout.write = function (c, enc, cb) {
    if (typeof c === 'string') {
      out.push(c);
      if (typeof enc === 'function') enc();
      else if (typeof cb === 'function') cb();
      return true;
    }
    return origOut(c, enc, cb);
  };
  try {
    await cliMain(argv, ctx);
  } finally {
    process.stdout.write = origOut;
    process.exitCode = prevExit;
  }
  return out.join('');
}

test('release: settings.json cannot be cleaned -> state and txn stay, retryNeeded is set, failed names settings.json', async function () {
  const { ctx } = await engagedOnSettings();
  fs.writeFileSync(fosurface.envPath(ctx), JSON.stringify({ baseUrl: 'http://127.0.0.1:8787' }), { mode: 0o600 });
  lockSettings(ctx);
  try {
    const r = await failover.release(ctx, { by: 'cli', reason: 'turned off by hand' });
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.retryNeeded, true);
    assert.ok(
      r.failed.some((f) => f.step === 'settings.json'),
      JSON.stringify(r.failed),
    );
    const files = stateFilesOf(ctx);
    assert.strictEqual(files.env, false, '.failover-env.json removed: the launcher must stop using the gateway');
    assert.ok(r.cleaned.indexOf('.failover-env.json') !== -1);
    assert.strictEqual(files.state, true, '.failover-state.json kept');
    assert.strictEqual(files.txn, true, '.failover-txn.json kept');
    assert.strictEqual(files.active, true, 'providers/.active.json kept (its envKeys name what to remove)');
    assert.ok(failover.state(ctx), 'the failover still counts as engaged');
    assert.ok(r.cleaned.indexOf('.failover-state.json') === -1 && r.cleaned.indexOf('.failover-txn.json') === -1);
    // The recorded backup the txn points at is kept as well.
    const txn = fosurface.readTxn(ctx);
    (txn.wrote || []).forEach(function (w) {
      if (w && w.backup) assert.ok(fs.existsSync(w.backup), 'backup kept: ' + w.backup);
    });
  } finally {
    unlockSettings(ctx);
  }
});

test('release: a later release retries settings.json, removes the gateway keys and then the state files', async function () {
  const { ctx } = await engagedOnSettings();
  const userSettings = JSON.parse(fs.readFileSync(ctx.claudeSettingsPath, 'utf8'));
  userSettings.theme = 'dark';
  fs.writeFileSync(ctx.claudeSettingsPath, JSON.stringify(userSettings, null, 2) + '\n', { mode: 0o600 });

  lockSettings(ctx);
  const first = await failover.release(ctx, { by: 'cli' });
  assert.strictEqual(first.retryNeeded, true);
  unlockSettings(ctx);

  const second = await failover.release(ctx, { by: 'cli' });
  assert.strictEqual(second.ok, true, second.reason);
  assert.strictEqual(second.retryNeeded, undefined, 'a clean release carries no retry flag');
  assert.ok(second.cleaned.indexOf('settings.json') !== -1);
  const after = JSON.parse(fs.readFileSync(ctx.claudeSettingsPath, 'utf8'));
  assert.strictEqual(after.env, undefined, 'gateway keys are gone from settings.json');
  assert.strictEqual(after.theme, 'dark', 'user settings are kept');
  const files = stateFilesOf(ctx);
  assert.deepStrictEqual(files, { state: false, txn: false, env: false, active: false });
  assert.strictEqual(failover.state(ctx), null);
  assert.strictEqual(failover.cleanupPending(ctx), null);
});

test('release: the success path is unchanged (same files removed, no retry flag, one notification)', async function () {
  const { ctx } = await engagedOnSettings();
  const notes = [];
  const r = await failover.release(ctx, { by: 'cli' }, { notify: async (ev, msg) => notes.push(ev + ':' + msg) });
  assert.strictEqual(r.ok, true);
  assert.strictEqual('retryNeeded' in r, false);
  assert.deepStrictEqual(r.cleaned, [
    'settings.json',
    '.failover-txn.json',
    '.failover-state.json',
    'providers/.active.json',
  ]);
  assert.strictEqual(notes.length, 1);
  assert.match(notes[0], /API failover is off/);
});

test('release: a failed cleanup does not announce "back on Claude"', async function () {
  const { ctx } = await engagedOnSettings();
  const notes = [];
  lockSettings(ctx);
  try {
    await failover.release(ctx, { by: 'cli' }, { notify: async (ev, msg) => notes.push(msg) });
  } finally {
    unlockSettings(ctx);
  }
  assert.deepStrictEqual(notes, []);
});

test('release: useOfficial that throws is also a settings.json failure that keeps the state', async function () {
  const { ctx } = await engagedOnSettings();
  const r = await failover.release(
    ctx,
    { by: 'cli' },
    {
      useOfficial: function () {
        throw new Error('EACCES: permission denied');
      },
    },
  );
  assert.strictEqual(r.retryNeeded, true);
  assert.strictEqual(stateFilesOf(ctx).state, true);
  assert.strictEqual(stateFilesOf(ctx).txn, true);
});

test('failover status --json shows the pending cleanup between the failed and the retried release', async function () {
  const { ctx, ksPath, gwFetch } = await engagedOnSettings();
  const cliCtx = Object.assign({}, ctx, {
    fetch: gwFetch,
    keysmithConfig: ksPath,
    nowMs: 1700004001000,
    run: () => ({ code: 0, stdout: '', stderr: '' }),
    listProcesses: () => [],
  });

  const before = JSON.parse(await runCli(['failover', 'status', '--json'], cliCtx));
  assert.strictEqual(before.failover.cleanupPending, null);

  lockSettings(ctx);
  try {
    await failover.release(ctx, { by: 'cli' });
  } finally {
    unlockSettings(ctx);
  }

  const mid = JSON.parse(await runCli(['failover', 'status', '--json'], cliCtx));
  assert.strictEqual(mid.failover.engaged, true);
  assert.strictEqual(mid.failover.cleanupPending.step, 'settings.json');
  assert.match(mid.failover.cleanupPending.message, /cleanup pending: settings\.json still holds gateway keys/);
  const human = await runCli(['failover', 'status'], cliCtx);
  assert.match(human, /cleanup pending: settings\.json still holds gateway keys/);

  const rel = await failover.release(ctx, { by: 'cli' });
  assert.strictEqual(rel.ok, true, rel.reason);
  const after = JSON.parse(await runCli(['failover', 'status', '--json'], cliCtx));
  assert.strictEqual(after.failover.cleanupPending, null);
  assert.strictEqual(after.failover.engaged, false);
});

test('the desktop-leak guard leaves a pending cleanup alone (no new launcher transaction)', async function () {
  const { ctx } = await engagedOnSettings();
  lockSettings(ctx);
  try {
    const r = await failover.release(ctx, { by: 'cli' });
    assert.strictEqual(r.retryNeeded, true);
  } finally {
    unlockSettings(ctx);
  }
  const surfaceBefore = fosurface.readTxn(ctx).surface;
  let listed = 0;
  const leak = await fosurface.checkDesktopLeak(ctx, {
    nowMs: 1700004002000,
    listProcesses: async function () {
      listed++;
      return [
        {
          pid: 4242,
          startedAt: 1700004001500,
          env: { CLAUDE_CODE_ENTRYPOINT: 'claude-desktop', ANTHROPIC_MODEL: 'claude-failover' },
        },
      ];
    },
    spawn: okSpawn(),
    run: () => ({ code: 0, stdout: '', stderr: '' }),
  });
  assert.strictEqual(leak.leaked, false);
  assert.strictEqual(leak.cleanupPending, true);
  assert.strictEqual(listed, 0, 'no process listing while a cleanup is pending');
  assert.strictEqual(fs.existsSync(fosurface.envPath(ctx)), false, 'no launcher env file written');
  assert.strictEqual(fosurface.readTxn(ctx).surface, surfaceBefore, 'the kept transaction is unchanged');
});

test('cleanupPending is reported when only the txn file carries retryNeeded', async function () {
  const { ctx } = await engagedOnSettings();
  lockSettings(ctx);
  try {
    await failover.release(ctx, { by: 'cli' });
  } finally {
    unlockSettings(ctx);
  }
  const sp = path.join(ctx.configDir, '.failover-state.json');
  const st = JSON.parse(fs.readFileSync(sp, 'utf8'));
  delete st.retryNeeded;
  delete st.retryReason;
  fs.writeFileSync(sp, JSON.stringify(st, null, 2) + '\n', { mode: 0o600 });
  assert.strictEqual(fosurface.readTxn(ctx).retryNeeded, true);
  const pending = failover.cleanupPending(ctx);
  assert.ok(pending, 'pending from the txn file alone');
  assert.strictEqual(pending.step, 'settings.json');
});
