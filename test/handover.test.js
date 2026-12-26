// `keyflip handover <account>`: a second Claude window on that account, `open -n` on its clone, the main
// app untouched. Everything outside is a fake: no clone is made, no app is opened or quit.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import { makeCtx } from './helpers.js';
import * as appauth from '../src/appauth.js';
import * as hv from '../src/handover.js';

function world(over) {
  over = over || {};
  const calls = [];
  const instance = Object.assign(
    {
      slug: 'beta',
      appPath: '/clones/beta/Claude.app',
      userDataDir: '/clones/beta/User Data',
      configDir: '/clones/beta/Config',
      running: false,
      pid: null,
    },
    over.instance || {},
  );
  const deps = {
    hasLogin: () => over.hasLogin !== false,
    instances: {
      getInstance: () => (over.noInstance ? null : instance),
      createInstance: () => {
        calls.push(['create']);
        if (over.createFails)
          throw new Error('Claude.app not found at /Applications/Claude.app. Please install it first.');
        return instance;
      },
      listInstances: () => over.others || [],
    },
    signedIn: () => over.signedIn !== false,
    applyLogin: (ctx, name, dir) => {
      calls.push(['apply', name, dir]);
      return over.applyResult || { ok: true };
    },
    run: (cmd, args) => {
      calls.push([cmd].concat(args));
      return over.openResult || { code: 0, stdout: '', stderr: '' };
    },
    quit: async (platform, o) => {
      calls.push(['quit', o]);
      return { result: 'closed', message: 'Claude closed.' };
    },
    mainPids: () => over.mainPids || [100],
    detector: { check: () => over.busy || { busy: false, reason: 'idle' } },
    sleep: async () => {},
  };
  return { calls: calls, deps: deps };
}
const darwin = () => makeCtx({ platform: 'darwin' });

test('a signed-in clone is opened with open -n and its own user-data dir; the main app is never quit', async function () {
  const w = world();
  const r = await hv.handover(darwin(), 'beta', {}, w.deps);
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.code, 'opened');
  const open = w.calls.find((c) => c[0] === 'open');
  assert.deepStrictEqual(open.slice(0, 4), ['open', '-n', '-a', '/clones/beta/Claude.app']);
  assert.ok(open.includes('--user-data-dir=/clones/beta/User Data'));
  assert.ok(open.includes('CLAUDE_CONFIG_DIR=/clones/beta/Config'));
  assert.ok(!w.calls.some((c) => c[0] === 'quit'), 'closing the old app is opt-in');
  assert.ok(!w.calls.some((c) => c[0] === 'apply'), 'a signed-in clone needs no login step');
  assert.ok(!w.calls.some((c) => c[0] === 'osascript'), 'no deep link, no UI scripting');
});

test('the report says what moves and what does not, Code sessions and scheduled tasks included', async function () {
  const r = await hv.handover(darwin(), 'beta', {}, world().deps);
  assert.ok(r.moves.length >= 1);
  const stays = r.staysBehind.join(' ');
  assert.match(stays, /Code sessions/);
  assert.match(stays, /Scheduled tasks/);
  assert.ok(
    r.warnings.some((w) => /--close-old/.test(w)),
    'tells how to close the old app',
  );
});

test('an unsigned clone gets the saved desktop login put into ITS data dir before it opens', async function () {
  const w = world({ signedIn: false });
  const r = await hv.handover(darwin(), 'beta', {}, w.deps);
  assert.strictEqual(r.code, 'opened');
  const iApply = w.calls.findIndex((c) => c[0] === 'apply');
  const iOpen = w.calls.findIndex((c) => c[0] === 'open');
  assert.deepStrictEqual(w.calls[iApply], ['apply', 'beta', '/clones/beta/User Data']);
  assert.ok(iApply !== -1 && iApply < iOpen);
  const bad = world({ signedIn: false, applyResult: { ok: false, reason: 'no desktop config.json' } });
  const f = await hv.handover(darwin(), 'beta', {}, bad.deps);
  assert.strictEqual(f.code, 'apply-failed');
  assert.ok(!bad.calls.some((c) => c[0] === 'open'), 'nothing is opened on a failed login restore');
});

test('a missing instance is created first; a missing Claude.app is a clear failure', async function () {
  const w = world({ noInstance: true });
  const r = await hv.handover(darwin(), 'beta', {}, w.deps);
  assert.strictEqual(r.created, true);
  assert.strictEqual(w.calls[0][0], 'create');
  const bad = await hv.handover(darwin(), 'beta', {}, world({ noInstance: true, createFails: true }).deps);
  assert.strictEqual(bad.code, 'no-app');
  assert.match(bad.message, /install it first/);
});

test('refusals: other OS, no saved desktop login, window already open, open fails', async function () {
  const linux = await hv.handover(makeCtx({ platform: 'linux' }), 'beta', {}, world().deps);
  assert.strictEqual(linux.code, 'unsupported');
  const noLogin = await hv.handover(darwin(), 'beta', {}, world({ hasLogin: false }).deps);
  assert.strictEqual(noLogin.code, 'no-login');
  assert.match(noLogin.message, /keyflip add beta --app/);
  const w = world({ instance: { running: true, pid: 777 } });
  const again = await hv.handover(darwin(), 'beta', {}, w.deps);
  assert.strictEqual(again.code, 'already-open');
  assert.ok(!w.calls.some((c) => c[0] === 'open'), 'a second -n launch of an open window is not made');
  const failed = await hv.handover(
    darwin(),
    'beta',
    {},
    world({ openResult: { code: 1, stdout: '', stderr: 'LSOpen error' } }).deps,
  );
  assert.strictEqual(failed.code, 'open-failed');
});

test('another keyflip window being open adds the deep-link warning', async function () {
  const w = world({ others: [{ slug: 'gamma', running: true }] });
  const r = await hv.handover(darwin(), 'beta', {}, w.deps);
  assert.ok(r.warnings.some((x) => /gamma/.test(x) && /claude:\/\//.test(x)));
});

test('--close-old closes the main app only when idle, by bundle path and its own pids', async function () {
  const w = world();
  const r = await hv.handover(darwin(), 'beta', { closeOld: true, waitSeconds: 0 }, w.deps);
  assert.strictEqual(r.closeOld.closed, true);
  const q = w.calls.find((c) => c[0] === 'quit');
  assert.deepStrictEqual(q[1].pids, [100]);
  assert.strictEqual(q[1].appPath, '/Applications/Claude.app');
  assert.ok(w.calls.findIndex((c) => c[0] === 'open') < w.calls.findIndex((c) => c[0] === 'quit'), 'new window first');
});

test('--close-old with a busy main app waits a bounded time and then leaves it open', async function () {
  let clock = 0;
  const w = world({ busy: { busy: true, reason: 'a session is working' } });
  Object.assign(w.deps, {
    nowFn: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
    pollMs: 1000,
  });
  const r = await hv.handover(darwin(), 'beta', { closeOld: true, waitSeconds: 5 }, w.deps);
  assert.strictEqual(r.ok, true, 'the new window is open either way');
  assert.strictEqual(r.closeOld.closed, false);
  assert.match(r.closeOld.reason, /still busy/);
  assert.ok(clock >= 5000 && clock <= 7000, 'bounded wait: ' + clock);
  assert.ok(!w.calls.some((c) => c[0] === 'quit'));
});

test('a login that the clone still holds is copied aside before another one is put there', async function (t) {
  const ctx = darwin();
  t.after(() => fs.rmSync(ctx.home, { recursive: true, force: true }));
  ctx.run = () => ({ code: 1, stdout: '', stderr: '' });
  fs.mkdirSync(path.join(ctx.configDir, 'app'), { recursive: true });
  fs.writeFileSync(appauth.profilePath(ctx, 'beta'), JSON.stringify({ 'oauth:tokenCacheV2': 'EXAMPLE-BETA' }));
  fs.writeFileSync(appauth.profileCookiesPath(ctx, 'beta'), 'sessionKey EXAMPLE-BETA');
  const clone = path.join(ctx.home, 'clone');
  fs.mkdirSync(clone);
  fs.writeFileSync(path.join(clone, 'config.json'), '{}');
  fs.writeFileSync(path.join(clone, 'Cookies'), 'sessionKey EXAMPLE-CLONE');
  // It counted as signed out for a moment: another program held its cookie file.
  const w = world({ signedIn: false, instance: { userDataDir: clone } });
  delete w.deps.applyLogin;
  // The command prints only the message of an answer that failed.
  const failed = await hv.handover(ctx, 'beta', {}, Object.assign({}, w.deps, { run: () => ({ code: 1 }) }));
  assert.strictEqual(failed.code, 'open-failed');
  assert.match(failed.message, /open failed\. .*A copy of it is in \S*\.unknown/);

  fs.writeFileSync(path.join(clone, 'Cookies'), 'sessionKey EXAMPLE-CLONE');
  const r = await hv.handover(ctx, 'beta', {}, w.deps);
  assert.strictEqual(r.ok, true, r.message);
  assert.strictEqual(fs.readFileSync(path.join(clone, 'Cookies'), 'utf8'), 'sessionKey EXAMPLE-BETA');
  const told = /A copy of it is in (\S*\.unknown\S*)\./.exec(r.warnings.join('\n'));
  assert.ok(told, r.warnings.join('\n'));
  assert.strictEqual(fs.readFileSync(path.join(told[1], 'cookies'), 'utf8'), 'sessionKey EXAMPLE-CLONE');
});

test('a main app that cannot be closed does not hide that the new window is open', async function () {
  const w = world();
  w.deps.detector.check = function () {
    throw new Error('made up');
  };
  const r = await hv.handover(darwin(), 'beta', { closeOld: true }, w.deps);
  assert.deepStrictEqual([r.ok, r.closeOld.closed], [true, false]);
  assert.match(r.closeOld.reason, /could not be closed: made up/);
});
