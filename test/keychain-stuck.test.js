// FAB-5184: a Keychain that does not answer must not stall `list`, `status`, `quota`, `pools` or the MCP server.
// Every read has a limit, one wait stops further reads for a while, and the answer names what it did not read.
// The CLI runs use test/fixtures/stuck-security.cjs: every `security` call "times out" at once and is logged,
// so a call without a limit (one that would have waited forever) shows up as timeoutMs null.
import './setup.js';
import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import * as kw from '../src/keychainwait.js';
import KeychainStore from '../src/stores/keychain.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(__dirname, '..', 'bin', 'keyflip.js');
const FIXTURE = path.join(__dirname, 'fixtures', 'stuck-security.cjs');
const EXEC = path.join(__dirname, '..', 'src', 'exec.js');
const SKIP = process.platform !== 'darwin' ? 'macOS only: the Keychain is read only on darwin (FAB-5184)' : false;
const NOT_READ_LINE = 'the Keychain did not answer, so these items were not read:';

function makeHome() {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'kc-stuck-'));
  const home = path.join(root, 'home');
  const cfg = path.join(home, '.config', 'keyflip');
  fs.mkdirSync(cfg, { recursive: true });
  const acct = function (name, n) {
    return {
      name: name,
      email: name + '@example.test',
      accountUuid: n + '1111111-1111-4111-8111-111111111111',
      orgUuid: n + '2222222-2222-4222-8222-222222222222',
    };
  };
  const alpha = acct('alpha', 'a');
  fs.writeFileSync(path.join(cfg, 'alpha.json'), JSON.stringify(alpha));
  fs.writeFileSync(path.join(cfg, 'beta.json'), JSON.stringify(acct('beta', 'b')));
  fs.writeFileSync(
    path.join(home, '.claude.json'),
    JSON.stringify({
      oauthAccount: {
        emailAddress: alpha.email,
        accountUuid: alpha.accountUuid,
        organizationUuid: alpha.orgUuid,
      },
      userID: 'alpha-user',
    }),
  );
  const app = path.join(home, 'Library', 'Application Support', 'Claude');
  fs.mkdirSync(app, { recursive: true });
  fs.writeFileSync(
    path.join(app, 'config.json'),
    JSON.stringify({ 'oauth:tokenCache': Buffer.from('v10FAKE-NOT-A-TOKEN').toString('base64') }),
  );
  const chrome = path.join(home, 'Library', 'Application Support', 'Google', 'Chrome', 'Default');
  fs.mkdirSync(chrome, { recursive: true });
  fs.writeFileSync(path.join(chrome, 'Cookies'), '');
  return { root: root, home: home, cfg: cfg, log: path.join(root, 'security.jsonl') };
}

// What the shell that starts the suite may have set: each of these changes which items a run asks for.
const KEYCHAIN_ENV = [
  'KEYFLIP_ALLOW_KEYCHAIN_PROMPT',
  'KEYFLIP_KIRO_KEYCHAIN',
  'KEYFLIP_ANTIGRAVITY_KEYCHAIN',
  'KEYFLIP_COPILOT_KEYCHAIN',
  'KEYFLIP_SAFE_STORAGE_PW',
];

function envFor(h, mode, consent) {
  const env = Object.assign({}, process.env, {
    HOME: h.home,
    KEYFLIP_CONFIG_DIR: h.cfg,
    FAKE_SECURITY_LOG: h.log,
    // A temp keychain path lets the test guard pass the call on, to the fake (never the real `security`).
    KEYFLIP_KEYCHAIN_FILE: path.join(h.root, 'stuck.keychain-db'),
  });
  KEYCHAIN_ENV.forEach(function (k) {
    delete env[k];
  });
  // The owner's consent to reads that can open a macOS dialog (docs/KEYCHAIN.md); here they reach the fake only.
  if (consent) env.KEYFLIP_ALLOW_KEYCHAIN_PROMPT = '1';
  if (mode) env.FAKE_SECURITY_MODE = mode;
  else delete env.FAKE_SECURITY_MODE;
  return env;
}

function runCli(h, args, opts) {
  opts = opts || {};
  fs.writeFileSync(h.log, '');
  const t0 = Date.now();
  const r = spawnSync(process.execPath, ['--require', FIXTURE].concat(opts.node || [BIN]).concat(args), {
    encoding: 'utf8',
    env: envFor(h, opts.mode, opts.consent),
    input: opts.input,
    timeout: 20000,
  });
  const calls = fs
    .readFileSync(h.log, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map(function (l) {
      return JSON.parse(l);
    });
  return { r: r, ms: Date.now() - t0, calls: calls };
}

function assertBounded(label, run) {
  assert.strictEqual(run.r.signal, null, label + ': killed by the test timeout (' + run.r.signal + ')');
  assert.ok(run.ms < 10000, label + ': took ' + run.ms + ' ms');
  assert.ok(run.calls.length > 0, label + ': asked the Keychain at least once');
  run.calls.forEach(function (c) {
    assert.ok(!c.unended, label + ': an async read was never ended: ' + JSON.stringify(c));
    if (!c.async) assert.ok(c.timeoutMs > 0, label + ': a read without a limit: ' + JSON.stringify(c));
  });
  const sum = run.calls.reduce(function (a, c) {
    return a + (c.timeoutMs || 0);
  }, 0);
  assert.ok(sum <= 8000, label + ': the reads may wait ' + sum + ' ms in all');
}

// `list` reads the Safe Storage items, and `quota` reads the Keychain at all, only with the owner's consent.
for (const [args, consent] of [
  [['list', '--json'], true],
  [['status', '--json'], false],
  [['quota', '--json'], true],
  [['pools', '--json'], false],
]) {
  test(
    'stuck Keychain: `' + args.join(' ') + '` ends within 10 s and names what it did not read',
    { skip: SKIP },
    function () {
      const h = makeHome();
      const run = runCli(h, args, { consent: consent });
      assertBounded(args[0], run);
      let out;
      assert.doesNotThrow(function () {
        out = JSON.parse(run.r.stdout);
      }, args[0] + ': stdout is one JSON document');
      assert.ok(out.keychain, args[0] + ': the answer has a keychain field');
      assert.strictEqual(out.keychain.answered, false);
      assert.ok(Array.isArray(out.keychain.unread) && out.keychain.unread.length > 0);
      out.keychain.unread.forEach(function (u) {
        assert.strictEqual(typeof u, 'string');
      });
      if (args[0] === 'list') {
        ['Claude Code-credentials', 'Claude Safe Storage', 'Chrome Safe Storage'].forEach(function (item) {
          assert.ok(out.keychain.unread.indexOf(item) !== -1, 'list names ' + item + ': ' + out.keychain.unread);
        });
      }
      assert.ok(run.r.stderr.indexOf(NOT_READ_LINE) !== -1, args[0] + ': one stderr line says so');
      assert.strictEqual(run.r.status, 0, args[0] + ': the partial answer keeps the exit code');
      // A Keychain that did not answer is not a refusal: no 6-hour "denied" mark for the desktop key.
      let st = {};
      try {
        st = JSON.parse(fs.readFileSync(path.join(h.cfg, 'usage-sources.json'), 'utf8'));
      } catch {
        /* no state file: nothing was remembered */
      }
      assert.ok(!(st._desktopKey && st._desktopKey.deniedAt), args[0] + ': no denied mark after a timeout');
    },
  );
}

test('stuck Keychain without consent: `list` leaves the Safe Storage items alone', { skip: SKIP }, function () {
  const run = runCli(makeHome(), ['list', '--json']);
  assertBounded('list', run);
  assert.strictEqual(run.r.status, 0);
  const unread = JSON.parse(run.r.stdout).keychain.unread;
  assert.ok(unread.indexOf('Claude Code-credentials') !== -1, 'the login it does read is named: ' + unread);
  const asked = run.calls.map(function (c) {
    return c.item;
  });
  assert.deepStrictEqual(
    unread.concat(asked).filter(function (item) {
      return /Safe Storage/.test(item);
    }),
    [],
    'neither asked for nor called unread',
  );
});

test('stuck Keychain without consent: `quota` does not ask it, so nothing is unread', { skip: SKIP }, function () {
  const run = runCli(makeHome(), ['quota', '--json']);
  assert.strictEqual(run.r.signal, null);
  assert.strictEqual(run.r.status, 0);
  assert.deepStrictEqual(run.calls, []);
  assert.strictEqual(JSON.parse(run.r.stdout).keychain, undefined);
  assert.strictEqual(run.r.stderr.indexOf(NOT_READ_LINE), -1);
});

test('healthy Keychain ("not found" at once): no keychain field and no stderr line', { skip: SKIP }, function () {
  const h = makeHome();
  const run = runCli(h, ['list', '--json'], { mode: 'notfound' });
  assert.strictEqual(run.r.signal, null);
  const out = JSON.parse(run.r.stdout);
  assert.strictEqual(out.keychain, undefined, 'not found is an answer, not a stuck Keychain');
  assert.strictEqual(run.r.stderr.indexOf(NOT_READ_LINE), -1);
});

test('stuck Keychain: MCP keyflip_list carries the keychain field and ends within 10 s', { skip: SKIP }, function () {
  const h = makeHome();
  const input =
    [
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } },
      },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'keyflip_list', arguments: {} } },
    ]
      .map(function (m) {
        return JSON.stringify(m);
      })
      .join('\n') + '\n';
  const run = runCli(h, ['mcp'], { input: input });
  assert.strictEqual(run.r.signal, null, 'the MCP server ended when stdin closed');
  assert.ok(run.ms < 10000, 'took ' + run.ms + ' ms');
  const resp = run.r.stdout
    .split('\n')
    .filter(Boolean)
    .map(function (l) {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .find(function (m) {
      return m && m.id === 3;
    });
  assert.ok(resp && resp.result, 'tools/call answered: ' + run.r.stdout.slice(0, 300));
  assert.strictEqual(resp.result.structuredContent.keychain.answered, false);
  assert.ok(resp.result.structuredContent.keychain.unread.length > 0);
});

test('exec.runAsync: a Keychain read that times out is ended and pauses the next reads', { skip: SKIP }, function () {
  const h = makeHome();
  const script =
    'import(' +
    JSON.stringify('file://' + EXEC) +
    ').then(async function (ex) {' +
    "  const a = await ex.runAsync('/usr/bin/security', ['find-generic-password', '-s', 'one-item', '-w']," +
    '    undefined, { timeoutMs: 3000 });' +
    "  const b = await ex.runAsync('/usr/bin/security', ['find-generic-password', '-s', 'two-item', '-w']);" +
    "  const c = ex.run('/usr/bin/security', ['find-generic-password', '-s', 'three-item', '-w']);" +
    '  process.stdout.write(JSON.stringify({ a: a, b: b, c: c }));' +
    '});';
  const run = runCli(h, [], { node: ['--input-type=module', '-e', script] });
  assert.strictEqual(run.r.signal, null);
  assert.ok(run.ms < 10000, 'took ' + run.ms + ' ms');
  const out = JSON.parse(run.r.stdout);
  assert.strictEqual(out.a.timedOut, true, 'the first read ran into its limit');
  assert.ok(!out.a.skipped);
  assert.strictEqual(out.b.skipped, true, 'the second async read was not asked');
  assert.strictEqual(out.b.code, 1, 'a skipped read is a failure, not "not found"');
  assert.strictEqual(out.c.skipped, true, 'the sync read after it was not asked either');
  assert.deepStrictEqual(
    run.calls.map(function (c) {
      return [c.item, !!c.unended];
    }),
    [['one-item', false]],
    'only the first read reached `security`, and it was ended',
  );
});

test('keychainwait: a timeout pauses other reads for a minute and the report names them', function () {
  kw._resetForTests();
  const sec = '/usr/bin/security';
  const a = ['find-generic-password', '-s', 'item-a', '-w'];
  const b = ['find-generic-password', '-s', 'item-b', '-w'];
  assert.strictEqual(kw.report(0), null);
  assert.deepStrictEqual(kw.before(sec, a, {}, 0), { timeoutMs: 5000 }, 'no limit given: 5000');
  kw.after(sec, a, { code: 1, timedOut: true }, 0, 5000);
  const skipped = kw.before(sec, b, {}, 1000);
  assert.strictEqual(skipped.skipped, true);
  assert.strictEqual(skipped.timedOut, true);
  assert.strictEqual(skipped.code, 1);
  assert.deepStrictEqual(kw.report(0).unread, ['item-a', 'item-b']);
  assert.strictEqual(kw.report(0).answered, false);
  assert.deepStrictEqual(kw.before(sec, b, { keychainRetry: true }, 2000), { timeoutMs: 5000 }, 'a retry passes');
  assert.deepStrictEqual(kw.before(sec, b, { timeoutMs: 10000 }, 61000), { timeoutMs: 10000 }, 'asked again');
  assert.strictEqual(kw.report(kw.mark()), null, 'nothing new since the mark');
  // Writes and other commands are never limited or skipped here.
  kw.after(sec, a, { code: 1, timedOut: true }, 70000, 5000);
  assert.strictEqual(kw.before(sec, ['add-generic-password', '-s', 'x'], {}, 70001), null);
  assert.strictEqual(kw.before('/usr/bin/git', ['status'], {}, 70001), null);
  kw._resetForTests();
});

test('keychainwait: a refused call, a failed start and a budget-cut read set no pause', function () {
  kw._resetForTests();
  const sec = 'security';
  const a = ['find-generic-password', '-s', 'item-a'];
  kw.after(sec, a, { code: 1, timedOut: false, refused: true }, 0, 5000);
  kw.after(sec, a, { code: 1, timedOut: false, error: new Error('ENOENT') }, 0, 5000);
  kw.after(sec, a, { code: 1, timedOut: true }, 0, 1);
  assert.deepStrictEqual(kw.before(sec, a, {}, 1), { timeoutMs: 5000 });
  assert.strictEqual(kw.report(0), null);
  kw._resetForTests();
});

test('keychainwait: a second ask that answers ends the pause and the item counts as read', function () {
  kw._resetForTests();
  const sec = 'security';
  const a = ['find-generic-password', '-s', 'item-a', '-w'];
  const b = ['find-generic-password', '-s', 'item-b', '-w'];
  kw.after(sec, a, { code: 1, timedOut: true }, 0, 5000);
  kw.after(sec, a, { code: 0, timedOut: false, stdout: 'v' }, 10, 3000);
  assert.strictEqual(kw.report(0), null, 'item-a was read after all');
  assert.deepStrictEqual(kw.before(sec, b, {}, 20), { timeoutMs: 5000 }, 'no pause after an answer');
  // A timeout of one item followed by an answer for another keeps the first one in the report.
  kw.after(sec, a, { code: 1, timedOut: true }, 30, 5000);
  kw.after(sec, b, { code: 44, timedOut: false }, 40, 5000);
  assert.deepStrictEqual(kw.report(0).unread, ['item-a']);
  kw._resetForTests();
});

test('keychainwait: a long-lived process keeps one record per skipped item', function () {
  kw._resetForTests();
  const sec = 'security';
  kw.after(sec, ['find-generic-password', '-s', 'item-a'], { code: 1, timedOut: true }, 0, 5000);
  const m = kw.mark();
  for (let i = 0; i < 1000; i++) kw.before(sec, ['find-generic-password', '-s', 'item-b'], {}, 1 + i);
  assert.deepStrictEqual(kw.report(m).unread, ['item-b'], 'a record moved to the end still counts after a mark');
  assert.deepStrictEqual(kw.report(0).unread, ['item-a', 'item-b']);
  assert.strictEqual(kw.itemOf(['find-generic-password', '-a', '-s', '-w']), 'Keychain', '-a takes a value');
  kw._resetForTests();
});

test('KeychainStore: a skipped read is asked once, not twice', function () {
  const calls = [];
  const s = new KeychainStore({
    account: 'me',
    runner: function (cmd, args, input, opts) {
      calls.push(opts);
      return { code: 1, stdout: '', stderr: '', timedOut: true, skipped: true };
    },
  });
  assert.throws(
    function () {
      s.getLive();
    },
    function (e) {
      return e.code === 'EKEYCHAIN';
    },
  );
  assert.strictEqual(calls.length, 1);
});

test('KeychainStore: the second ask is shorter and marked as a retry', function () {
  const calls = [];
  const s = new KeychainStore({
    account: 'me',
    runner: function (cmd, args, input, opts) {
      calls.push(opts);
      return { code: 1, stdout: '', stderr: '', timedOut: true };
    },
  });
  assert.throws(function () {
    s.getLive();
  }, /timed out/);
  assert.deepStrictEqual(calls, [{ timeoutMs: 5000 }, { timeoutMs: 3000, keychainRetry: true }]);
});
