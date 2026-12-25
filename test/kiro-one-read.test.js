// FAB-3890 round 5: at most one Kiro login read waits on the whole machine, an unanswered one stops the next
// ones, a switch is called rolled back only after the login was read back, and no call out of time leaves a child.
import './setup.js';
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn, spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import * as kiro from '../src/kiro.js';
import * as kirohold from '../src/kirohold.js';
import * as keychainwait from '../src/keychainwait.js';
import * as toolusage from '../src/toolusage.js';
import * as quotatable from '../src/quotatable.js';
import * as config from '../src/config.js';
import { STRATEGIES } from '../src/refresh.js';
import * as spawnguard from '../src/spawnguard.js';
import { run as execRun } from '../src/exec.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const POSIX = process.platform !== 'win32';

function makeCtx() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kf-one-read-'));
  const configDir = path.join(home, 'cfg');
  fs.mkdirSync(configDir, { recursive: true });
  return { home: home, platform: 'darwin', configDir: configDir };
}
const token = (who) => JSON.stringify({ access_token: 'FAKE-AT-' + who, expires_at: '2099-01-01T00:00:00.000Z' });
const reg = (who) => JSON.stringify({ client_id: 'FAKE-CID-' + who, client_secret: 'FAKE-CS-' + who });
const usageBody = { usageBreakdownList: [{ currentUsage: 1, usageLimit: 10 }] };
const fetchOk = async () => ({ ok: true, status: 200, json: async () => usageBody });

// An in-memory Keychain. silent(kind, service) -> true: that call never answers (the time runs out).
function fakeKeychain(who, silent) {
  const kv = { [kiro.CLI_TOKEN_SVC]: token(who), [kiro.CLI_REG_SVC]: reg(who) };
  const calls = [];
  const late = { code: 1, stdout: '', stderr: '', timedOut: true };
  const run = function (cmd, args, input) {
    const base = path.basename(cmd);
    let kind = base;
    let svc = args[args.indexOf('-s') + 1];
    if (base === 'security') {
      kind =
        args[0] === '-i'
          ? 'add'
          : args[0] === 'delete-generic-password'
            ? 'delete'
            : args.includes('-w')
              ? 'read'
              : 'attributes';
      if (kind === 'add') svc = /-s "([^"]+)"/.exec(input)[1];
    }
    calls.push(kind);
    if (silent && silent(kind, svc, calls, input)) return late;
    if (base === 'pgrep') return { code: 1, stdout: '' };
    if (base === 'kiro-cli') return { code: 0, stdout: 'Email: ' + who + '@example.test\n' };
    if (kind === 'add') {
      kv[svc] = /-w "((?:[^"\\]|\\.)*)"/.exec(input)[1].replace(/\\(.)/g, '$1');
      return { code: 0, stdout: '' };
    }
    if (!(svc in kv)) return { code: 44, stdout: '' };
    if (kind === 'delete') delete kv[svc];
    return {
      code: 0,
      stdout: kind === 'read' ? kv[svc] + '\n' : kind === 'attributes' ? '"acct"<blob>="owner"\n' : '',
    };
  };
  return { kv: kv, calls: calls, run: run };
}
const starts = (kc) => kc.calls.filter((k) => k !== 'pgrep').length;

test('quota reader: with the hold file kiro-cli and security are started zero times', async function () {
  const ctx = makeCtx();
  const flag = path.join(ctx.home, 'hold');
  config.set(ctx, 'kiro.holdFile', flag);
  const kc = fakeKeychain('a');
  const deps = { run: kc.run, fetch: fetchOk, readKeychain: true, platform: 'darwin' };
  fs.writeFileSync(flag, '');
  const r = await toolusage.readKiro(ctx, deps);
  assert.strictEqual(r.state, 'unknown');
  assert.match(r.reason, /hold file/);
  assert.ok(!r.reason.includes(flag), 'the reason does not print a path of this machine');
  assert.strictEqual(starts(kc), 0);
  fs.unlinkSync(flag);
  await toolusage.readKiro(ctx, deps);
  assert.ok(starts(kc) > 0, 'reads again once the hold file is gone');
});

test('quota reader: after one read without an answer no further one starts, in this or another process', async function () {
  const ctx = makeCtx();
  const kc = fakeKeychain('a', (kind) => kind === 'read');
  const deps = { run: kc.run, fetch: fetchOk, readKeychain: true, platform: 'darwin' };
  const first = await toolusage.readKiro(ctx, deps);
  assert.strictEqual(first.state, 'unknown');
  const n = starts(kc);
  assert.strictEqual(kc.calls.filter((k) => k === 'read').length, 1);
  for (let i = 0; i < 3; i++) assert.strictEqual((await toolusage.readKiro(ctx, deps)).state, 'unknown');
  assert.strictEqual(starts(kc), n, 'zero calls after the unanswered one');
  const other = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      "import * as h from './src/kirohold.js'; const r = h.begin({ configDir: process.argv[1] }, 'read'); console.log(r.ok);",
      ctx.configDir,
    ],
    { cwd: ROOT, encoding: 'utf8' },
  );
  assert.strictEqual(other.stdout.trim(), 'false', other.stderr);
});

test('quota reader: a read that was skipped because another item gave no answer leaves no stop of its own', async function () {
  const ctx = makeCtx();
  const kc = fakeKeychain('a');
  // exec.run as it is while the Keychain did not answer (FAB-5184): the read is not started at all
  const run = function (cmd, args, input, opts) {
    const kw = keychainwait.before(cmd, args, opts);
    return kw && kw.skipped ? kw : kc.run(cmd, args, input);
  };
  const deps = { run: run, fetch: fetchOk, readKeychain: true, platform: 'darwin' };
  try {
    keychainwait.after('security', ['find-generic-password', '-s', 'other', '-w'], { timedOut: true }, undefined, 5000);
    assert.strictEqual((await toolusage.readKiro(ctx, deps)).state, 'unknown');
    assert.ok(!kc.calls.includes('read'), 'not started');
    assert.strictEqual(kirohold.blocked(ctx), null, 'nothing waits, so nobody has to run `keyflip kiro check`');
    // a person who asks at the Mac is not told "skipped": the read really starts
    assert.strictEqual(kiro.checkLogin(ctx, { run: run }).readable, true);
  } finally {
    keychainwait._resetForTests();
  }
});

test('quota table: the row says why the login was not read, and keeps an earlier reading with its age', async function () {
  const ctx = makeCtx();
  const flag = path.join(ctx.home, 'hold');
  fs.writeFileSync(flag, '');
  config.set(ctx, 'kiro.holdFile', flag);
  const read = () =>
    toolusage.refreshAll(ctx, { only: ['kiro'], readKeychain: true, platform: 'darwin', fetch: fetchOk, run: noRun });
  const noRun = () => assert.fail('nothing may be started while the hold file exists');
  const row = async () => (await quotatable.buildRows(ctx, {})).filter((r) => r.tool === 'kiro');

  await read();
  const none = await row();
  assert.strictEqual(none.length, 1);
  assert.strictEqual(none[0].used, null);
  assert.match(none[0].reason, /^Kiro login not read: /);

  const file = path.join(ctx.configDir, toolusage.FILE);
  const cache = JSON.parse(fs.readFileSync(file, 'utf8'));
  cache.kiro = { used: 10, left: 90, readAt: Date.now() - 3600000, source: 'kiro-api' };
  fs.writeFileSync(file, JSON.stringify(cache));
  await read();
  const kept = await row();
  assert.strictEqual(kept[0].used, 10);
  assert.ok(kept[0].ageSeconds >= 3600, 'ageSeconds ' + kept[0].ageSeconds);
});

test('the claim: one at a time, kept after a dead process, cleared by an answer or a restart of the machine', function () {
  const ctx = makeCtx();
  const a = kirohold.begin(ctx, 'read');
  assert.strictEqual(a.ok, true);
  assert.strictEqual(kirohold.begin(ctx, 'read').ok, false);
  kirohold.end(ctx, 'someone-else', true);
  assert.strictEqual(kirohold.begin(ctx, 'read').ok, false, "another call's end does not clear it");
  assert.strictEqual(kirohold.begin(ctx, 'read', { alive: () => false }).ok, false, 'its process died: still no read');
  assert.strictEqual(kirohold.begin(ctx, 'read', { alive: () => true }, { person: true }).ok, false);
  kirohold.end(ctx, a.token, true);
  const b = kirohold.begin(ctx, 'read');
  assert.strictEqual(b.ok, true);
  kirohold.end(ctx, b.token, false);
  assert.match(kirohold.blocked(ctx), /no answer/);
  assert.strictEqual(kirohold.blocked(ctx, { bootMs: Date.now() + 10 * 60 * 1000 }), null);
  fs.writeFileSync(kirohold.filePath(ctx), '');
  assert.match(kirohold.blocked(ctx), /unreadable/, 'a cut file stops reads too');
});

test('the claim: of many processes that start at once after a restart of the Mac exactly one may read', async function () {
  const code =
    "import * as h from './src/kirohold.js'; import fs from 'fs';" +
    "const [dir, go] = process.argv.slice(1); fs.writeFileSync(go + '.' + process.pid, '');" +
    'while (!fs.existsSync(go)) {} ' +
    "console.log(h.begin({ configDir: dir }, 'read').ok);";
  for (let round = 0; round < 5; round++) {
    const ctx = makeCtx();
    // a claim left from before the start of the machine: every process finds it and wants it gone
    fs.writeFileSync(kirohold.filePath(ctx), JSON.stringify({ state: 'held', pid: 1, at: 1000, token: 'old' }) + '\n');
    const go = path.join(ctx.home, 'go');
    const kids = Array.from({ length: 8 }, () =>
      spawn(process.execPath, ['--input-type=module', '-e', code, ctx.configDir, go], { cwd: ROOT }),
    );
    const outs = kids.map(
      (k) =>
        new Promise((done) => {
          let out = '';
          k.stdout.on('data', (d) => (out += d));
          k.on('close', () => done(out.trim()));
        }),
    );
    const ready = () => fs.readdirSync(ctx.home).filter((f) => f.startsWith('go.')).length === kids.length;
    while (!ready()) await new Promise((s) => setTimeout(s, 10));
    fs.writeFileSync(go, '');
    const got = await Promise.all(outs);
    assert.strictEqual(got.filter((o) => o === 'true').length, 1, 'round ' + round + ': ' + got.join(' '));
    assert.strictEqual(got.filter((o) => o === 'false').length, kids.length - 1, got.join(' '));
  }
});

test('the claim: one made between the look and the removal is never taken away', function () {
  const ctx = makeCtx();
  const file = kirohold.filePath(ctx);
  const old = JSON.stringify({ state: 'held', pid: 1, at: 1000, token: 'old' }) + '\n';
  const live = JSON.stringify({ state: 'waiting', pid: process.pid, at: Date.now(), token: 'live' }) + '\n';
  fs.writeFileSync(file, old);
  // bootMs is asked after the file was read: at that moment another process replaces the old claim
  const deps = {};
  Object.defineProperty(deps, 'bootMs', {
    get: function () {
      fs.writeFileSync(file, live);
      return Date.now();
    },
  });
  assert.strictEqual(kirohold.begin(ctx, 'read', deps).ok, false);
  assert.strictEqual(fs.readFileSync(file, 'utf8'), live);
});

test('keyflip kiro check: one read, and only an answer lifts the stop', function () {
  const ctx = makeCtx();
  const late = fakeKeychain('a', () => true);
  assert.strictEqual(kiro.checkLogin(ctx, { run: late.run }).readable, false);
  assert.ok(kirohold.blocked(ctx));
  assert.strictEqual(kiro.checkLogin(ctx, { run: late.run }).readable, false);
  assert.ok(kirohold.blocked(ctx));
  const good = fakeKeychain('a');
  const r = kiro.checkLogin(ctx, { run: good.run });
  assert.deepStrictEqual([r.readable, good.calls], [true, ['read']]);
  assert.ok(!JSON.stringify(r).includes('FAKE'), 'no part of the login in the result');
  assert.strictEqual(kirohold.blocked(ctx), null);
});

function twoAccounts(silent) {
  const ctx = makeCtx();
  const a = fakeKeychain('a');
  kiro.captureAccount(ctx, { name: 'a', run: a.run, kiroCli: 'kiro-cli', running: [] });
  const b = fakeKeychain('b', silent);
  return { ctx: ctx, b: b, deps: { run: b.run, kiroCli: 'kiro-cli', running: [] } };
}

test('switch: a login that cannot be read back is never called rolled back, and nothing is retried', function () {
  // the first read (the old login) answers; after the first write no read answers any more
  const t = twoAccounts((kind, _svc, calls) => kind === 'read' && calls.includes('add'));
  assert.throws(
    () => kiro.switchAccount(t.ctx, 'a', t.deps),
    (e) =>
      !/were rolled back/.test(e.message) && /Rollback was incomplete/.test(e.message) && /saved as b/.test(e.message),
  );
  assert.strictEqual(t.b.calls.filter((k) => k === 'read').length, 5, 'token and registration twice, one read-back');
  assert.ok(kirohold.blocked(t.ctx));
  const led = fs
    .readdirSync(t.ctx.configDir, { recursive: true })
    .map((f) => path.join(t.ctx.configDir, String(f)))
    .filter((f) => /ledger/.test(f) && fs.statSync(f).isFile())
    .map((f) => fs.readFileSync(f, 'utf8'))
    .join('');
  assert.strictEqual(led.split('rollback-incomplete').length - 1, 1, 'one ledger event');
  assert.ok(!led.includes('FAKE-'));
});

test('switch: a failed write is undone and said so only after the old login was read back', function () {
  let failed = false;
  const t = twoAccounts();
  const run = function (cmd, args, input) {
    if (!failed && args[0] === '-i' && input.includes('FAKE-CID-a')) {
      failed = true;
      return { code: 1, stdout: '' };
    }
    return t.b.run(cmd, args, input);
  };
  assert.throws(() => kiro.switchAccount(t.ctx, 'a', Object.assign({}, t.deps, { run: run })), /were rolled back/);
  assert.strictEqual(t.b.kv[kiro.CLI_TOKEN_SVC], token('b'));
  assert.strictEqual(t.b.kv[kiro.CLI_REG_SVC], reg('b'));
  assert.deepStrictEqual(t.b.calls.slice(-3), ['add', 'read', 'read'], 'the restored login was read back');
});

test('switch: a restored login that reads back differently is not called rolled back', function () {
  const t = twoAccounts();
  let adds = 0;
  const run = function (cmd, args, input) {
    if (args[0] === '-i' && ++adds === 2) return { code: 1, stdout: '' };
    const r = t.b.run(cmd, args, input);
    return adds > 2 && args.includes('-w') ? { code: 0, stdout: token('other') + '\n' } : r;
  };
  assert.throws(
    () => kiro.switchAccount(t.ctx, 'a', Object.assign({}, t.deps, { run: run })),
    (e) => !/were rolled back/.test(e.message) && /did not read back identically/.test(e.message),
  );
});

test('switch: a restored login that answers but is damaged is not called rolled back, and no stop is left', function () {
  for (const bad of [
    { svc: kiro.CLI_TOKEN_SVC, r: { code: 0, stdout: '{"access_token":\n' } },
    { svc: kiro.CLI_TOKEN_SVC, r: { code: 44, stdout: '' } },
    { svc: kiro.CLI_REG_SVC, r: { code: 0, stdout: '{}\n' } },
  ]) {
    const t = twoAccounts();
    let adds = 0;
    const run = function (cmd, args, input) {
      if (args[0] === '-i' && ++adds === 2) return { code: 1, stdout: '' };
      const r = t.b.run(cmd, args, input);
      return adds > 2 && args.includes('-w') && args.includes(bad.svc) ? bad.r : r;
    };
    assert.throws(
      () => kiro.switchAccount(t.ctx, 'a', Object.assign({}, t.deps, { run: run })),
      (e) => !/were rolled back/.test(e.message) && /did not read back identically/.test(e.message),
    );
    // the old login was put back in the store, and every call had an answer: the next read may start
    assert.strictEqual(t.b.kv[kiro.CLI_TOKEN_SVC], token('b'));
    assert.strictEqual(kirohold.blocked(t.ctx), null);
  }
});

test('switch: a write that was read back leaves no stop, so the next read of the login may start', async function () {
  const t = twoAccounts();
  kiro.switchAccount(t.ctx, 'a', Object.assign({ noVerify: true }, t.deps));
  assert.strictEqual(t.b.kv[kiro.CLI_TOKEN_SVC], token('a'));
  assert.ok(!fs.existsSync(kirohold.filePath(t.ctx)), 'the claim of the last read is gone');
  const deps = { run: t.b.run, fetch: fetchOk, readKeychain: true, platform: 'darwin', env: {} };
  const reads = () => t.b.calls.filter((k) => k === 'read').length;
  const before = reads();
  await toolusage.readKiro(t.ctx, deps);
  assert.ok(reads() > before, 'the next read of the login really started');
});

test('switch: a line of exactly 3,900 bytes is written, one of 3,901 is refused before anything is deleted', function () {
  const line = (value) =>
    Buffer.byteLength(
      'add-generic-password -s "' +
        kiro.CLI_REG_SVC +
        '" -a "owner" -w "' +
        value.replace(/\\/g, '\\\\').replace(/"/g, '\\"') +
        '"\n',
    );
  const filled = (n) => JSON.stringify({ client_id: 'FAKE-CID-a', client_secret: 'FAKE-' + 'x'.repeat(n) });
  const exact = 3900 - line(filled(0));
  for (const over of [0, 1]) {
    const t = twoAccounts();
    const secret = filled(exact + over);
    assert.strictEqual(line(secret), 3900 + over);
    fs.writeFileSync(path.join(kiro.accountDir(t.ctx, 'a'), 'cli-registration.json'), secret);
    if (!over) {
      kiro.switchAccount(t.ctx, 'a', Object.assign({ noVerify: true }, t.deps));
      assert.strictEqual(t.b.kv[kiro.CLI_REG_SVC], secret);
      continue;
    }
    assert.throws(
      () => kiro.switchAccount(t.ctx, 'a', t.deps),
      (e) => /too long/.test(e.message) && /nothing was changed/.test(e.message) && !/FAKE|xxx|\d{3}/.test(e.message),
      'neither the value nor its size is in the message',
    );
    assert.ok(!t.b.calls.includes('delete') && !t.b.calls.includes('add'));
  }
});

// Each of these leaves the old login where it is: what is not in hand cannot be saved or put back.
const REFUSED = { code: 51, stdout: '', stderr: 'User interaction is not allowed.' };
for (const c of [
  { name: 'the token read is refused', bad: (svc) => svc === kiro.CLI_TOKEN_SVC && REFUSED },
  { name: 'the registration read is refused', bad: (svc) => svc === kiro.CLI_REG_SVC && REFUSED },
  {
    name: 'the registration read gets no answer',
    bad: (svc) => svc === kiro.CLI_REG_SVC && { code: 1, stdout: '', timedOut: true },
  },
  { name: 'the token cannot be understood', bad: (svc) => svc === kiro.CLI_TOKEN_SVC && { code: 0, stdout: '{"x":' } },
]) {
  test('switch: nothing is deleted when ' + c.name, function () {
    const t = twoAccounts();
    const run = function (cmd, args, input) {
      const r = args.includes('-w') ? c.bad(args[args.indexOf('-s') + 1]) : null;
      return r || t.b.run(cmd, args, input);
    };
    const deps = Object.assign({}, t.deps, { run: run });
    for (const opts of [deps, Object.assign({ force: true }, deps)])
      assert.throws(
        () => kiro.switchAccount(t.ctx, 'a', opts),
        (e) => /nothing was changed/.test(e.message) && !/rolled back/.test(e.message) && !/FAKE/.test(e.message),
      );
    assert.ok(!t.b.calls.includes('delete') && !t.b.calls.includes('add'), t.b.calls.join(' '));
    assert.strictEqual(t.b.kv[kiro.CLI_TOKEN_SVC], token('b'));
    assert.strictEqual(t.b.kv[kiro.CLI_REG_SVC], reg('b'));
  });
}

test('switch: a login in place that cannot be saved first is not deleted', function () {
  const t = twoAccounts();
  const noName = function (cmd, args, input) {
    return path.basename(cmd) === 'kiro-cli' ? { code: 1, stdout: '' } : t.b.run(cmd, args, input);
  };
  const deps = Object.assign({}, t.deps, { run: noName });
  // the copy of the old login runs through the caller's programs (a lost runner started the real kiro-cli here)
  const before = spawnguard.refusedCount();
  assert.throws(() => kiro.switchAccount(t.ctx, 'a', deps), /nothing was changed.*could not be saved first/);
  assert.strictEqual(spawnguard.refusedCount(), before);
  assert.ok(!t.b.calls.includes('delete'));
  // saved under a name once, the same login is known by its value: the switch goes on
  kiro.captureAccount(t.ctx, { name: 'b', run: noName, kiroCli: 'kiro-cli', running: [] });
  const r = kiro.switchAccount(t.ctx, 'a', deps);
  assert.strictEqual(r.capturedOutgoing, 'b');
  assert.strictEqual(t.b.kv[kiro.CLI_TOKEN_SVC], token('a'));
});

test('switch: the account name of the item counts for the length of the line', function () {
  const t = twoAccounts();
  const run = function (cmd, args, input) {
    const r = t.b.run(cmd, args, input);
    const attributes = args[0] === 'find-generic-password' && !args.includes('-w');
    return attributes ? { code: 0, stdout: '"acct"<blob>="' + 'o'.repeat(3850) + '"\n' } : r;
  };
  assert.throws(() => kiro.switchAccount(t.ctx, 'a', Object.assign({}, t.deps, { run: run })), /too long/);
  assert.ok(!t.b.calls.includes('delete'));
});

test('renewal check: its Kiro read stands under the hold file and the one-read rule', function () {
  const before = process.env.KEYFLIP_ALLOW_KEYCHAIN_PROMPT;
  process.env.KEYFLIP_ALLOW_KEYCHAIN_PROMPT = '1';
  try {
    const ctx = makeCtx();
    let reads = 0;
    let answer = { code: 0, stdout: JSON.stringify({ refresh_token: 'FAKE-RT' }) + '\n' };
    ctx.run = function () {
      reads++;
      return answer;
    };
    const cred = { slug: 'a', keychainService: 'fake:item' };
    assert.ok(STRATEGIES.kiro.checkFn(ctx, cred).refresh_token_hash);
    const flag = path.join(ctx.home, 'hold');
    fs.writeFileSync(flag, '');
    config.set(ctx, 'kiro.holdFile', flag);
    assert.strictEqual(STRATEGIES.kiro.checkFn(ctx, cred), null);
    assert.strictEqual(reads, 1, 'no read while the hold file exists');
    fs.unlinkSync(flag);
    answer = { code: 1, stdout: '', timedOut: true };
    STRATEGIES.kiro.checkFn(ctx, cred);
    STRATEGIES.kiro.checkFn(ctx, cred);
    assert.strictEqual(reads, 2, 'no read after one without an answer');
  } finally {
    if (before === undefined) delete process.env.KEYFLIP_ALLOW_KEYCHAIN_PROMPT;
    else process.env.KEYFLIP_ALLOW_KEYCHAIN_PROMPT = before;
  }
});

test('switch: while a stop stands, or with a login too long for stdin, nothing is deleted', function () {
  const t = twoAccounts();
  kirohold.end(t.ctx, kirohold.begin(t.ctx, 'read').token, false);
  assert.throws(() => kiro.switchAccount(t.ctx, 'a', t.deps), /nothing was changed/);
  assert.strictEqual(starts(t.b), 0);
  const u = twoAccounts();
  u.b.kv[kiro.CLI_REG_SVC] = JSON.stringify({ client_id: 'FAKE', client_secret: 'FAKE-' + 'x'.repeat(4200) });
  assert.throws(() => kiro.switchAccount(u.ctx, 'a', u.deps), /too long/);
  assert.ok(!u.b.calls.includes('delete'));
});

test('a kiro-cli call out of time leaves no waiting child', { skip: !POSIX }, async function () {
  const ctx = makeCtx();
  const pidFile = path.join(ctx.home, 'child.pid');
  const fake = path.join(ctx.home, 'kiro-cli');
  fs.writeFileSync(fake, '#!/bin/sh\n/bin/sleep 60 &\necho $! > "' + pidFile + '"\nwait\n', { mode: 0o755 });
  const seen = [];
  const run = function (cmd, args, input, opts) {
    if (cmd === '/usr/bin/pgrep') return { code: 1, stdout: '' };
    if (cmd === '/usr/bin/security') return seen.push('security') && { code: 44, stdout: '' };
    seen.push(opts);
    // through /bin/sh: macOS may hold a program file it has never seen for seconds at its first start
    return execRun('/bin/sh', [cmd].concat(args), input, Object.assign({}, opts, { timeoutMs: 1500 }));
  };
  const deps = { run: run, kiroCli: fake, fetch: fetchOk, readKeychain: true, platform: 'darwin' };
  const r = await toolusage.readKiro(ctx, deps);
  assert.strictEqual(seen.length, 2, 'security is not asked after kiro-cli gave no answer');
  assert.strictEqual(seen.shift(), 'security');
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  const gone = () => {
    try {
      process.kill(pid, 0);
      return false;
    } catch {
      return true;
    }
  };
  for (let i = 0; i < 40 && !gone(); i++) await new Promise((s) => setTimeout(s, 50));
  const ok = gone();
  if (!ok) process.kill(pid, 'SIGKILL');
  assert.ok(ok, 'the child of the timed-out call is gone');
  assert.strictEqual(r.state, 'unknown');
});

test('FAB-3513: quota reader: a login that answered is saved again; a working kiro-cli is not raced', async function () {
  const ctx = makeCtx();
  const kc = fakeKeychain('a');
  let busy = false;
  const run = (cmd, args, input) =>
    cmd === '/usr/bin/pgrep' && busy ? { code: 0, stdout: '1\n' } : kc.run(cmd, args, input);
  const body = { usageBreakdownList: [{ currentUsageWithPrecision: 1, usageLimitWithPrecision: 10 }] };
  const fetch = async () => ({ ok: true, status: 200, json: async () => body });
  const deps = { run: run, fetch: fetch, readKeychain: true, platform: 'darwin' };
  const put = (n, ends) =>
    (kc.kv[kiro.CLI_TOKEN_SVC] = JSON.stringify({
      access_token: 'FAKE-AT-' + n,
      refresh_token: 'FAKE-RT-' + n,
      expires_at: new Date(Date.now() + ends * 60 * 1000).toISOString(),
    }));
  const saved = () => kiro.loadBundle(ctx, 'a').cli.token;
  const asked = () => kc.calls.filter((k) => k === 'kiro-cli').length;
  const first = put(1, 60);
  kiro.captureAccount(ctx, { run: run, kiroCli: 'kiro-cli', running: [] });

  // refused by the service: the copy stays
  let live = put(2, 60);
  await toolusage.readKiro(ctx, Object.assign({}, deps, { fetch: async () => ({ ok: false, status: 403 }) }));
  assert.strictEqual(saved(), first);
  assert.strictEqual((await toolusage.readKiro(ctx, deps)).used, 10);
  assert.strictEqual(saved(), live);

  // a kiro-cli works: it renews the login itself. Read as it is, not at all while it runs out.
  busy = true;
  const n = asked();
  assert.strictEqual((await toolusage.readKiro(ctx, deps)).used, 10);
  live = put(3, -1);
  const r = await toolusage.readKiro(ctx, deps);
  assert.deepStrictEqual([r.state, asked()], ['unknown', n]);
  assert.match(r.reason, /kiro-cli is running and renews it now/);
  // run out long ago: the one that works does not use it
  put(4, -30);
  await toolusage.readKiro(ctx, deps);
  assert.strictEqual(asked(), n + 1);
});

test('FAB-3513: quota reader: a login that is renewed when it is asked about goes to the account that had it', async function () {
  const ctx = makeCtx();
  const kc = fakeKeychain('a');
  const put = (n) =>
    JSON.stringify({ access_token: 'FAKE-AT-' + n, refresh_token: 'FAKE-RT-' + n, expires_at: '2099-01-01T00:00:00Z' });
  const save = (name) =>
    kiro.captureAccount(ctx, { name: name, run: kc.run, kiroCli: 'kiro-cli', running: [], helper: '/fake/kfkc' });
  const saved = (name) => kiro.loadBundle(ctx, name).cli.token;
  // two accounts with one e-mail, signed in through one device registration
  for (const name of ['a', 'work']) {
    kc.kv[kiro.CLI_TOKEN_SVC] = put(name);
    save(name);
  }
  const run = function (cmd, args, input) {
    if (path.basename(cmd) === 'kiro-cli') kc.kv[kiro.CLI_TOKEN_SVC] = put('work-2');
    return kc.run(cmd, args, input);
  };
  const body = { usageBreakdownList: [{ currentUsageWithPrecision: 1, usageLimitWithPrecision: 10 }] };
  const fetch = async () => ({ ok: true, status: 200, json: async () => body });
  const r = await toolusage.readKiro(ctx, { run: run, fetch: fetch, readKeychain: true, platform: 'darwin' });
  assert.strictEqual(r.used, 10);
  assert.deepStrictEqual([saved('a'), saved('work')], [put('a'), put('work-2')]);
});

test('FAB-3513: quota reader: a login that left its place during the usage call is not saved over the newer copy', async function () {
  const ctx = makeCtx();
  const kc = fakeKeychain('a');
  const put = (who, n) =>
    (kc.kv[kiro.CLI_TOKEN_SVC] = JSON.stringify({
      access_token: 'FAKE-AT-' + who + n,
      refresh_token: 'FAKE-RT-' + who + n,
      expires_at: '2099-01-01T00:00:00.000Z',
    }));
  const deps = { run: kc.run, readKeychain: true, platform: 'darwin' };
  put('a', 1);
  kiro.captureAccount(ctx, { run: kc.run, kiroCli: 'kiro-cli', running: [] });
  put('a', 2);
  let newest;
  // meanwhile another keyflip has the login renewed, saves it and switches to another account
  const fetch = async () => {
    newest = put('a', 3);
    kiro.captureAccount(ctx, { name: 'a', email: null, run: kc.run, running: [] });
    put('b', 1);
    return fetchOk();
  };
  await toolusage.readKiro(ctx, Object.assign({ fetch: fetch }, deps));
  assert.ok(newest, 'the usage call was made');
  assert.strictEqual(kiro.loadBundle(ctx, 'a').cli.token, newest);
});

test('quota reader: a refused read is not told as "signed out"', async function () {
  const ctx = makeCtx();
  const kc = fakeKeychain('a');
  const refuse = function (cmd, args, input) {
    return args.includes('-w') ? REFUSED : kc.run(cmd, args, input);
  };
  const deps = { readKeychain: true, fetchImpl: fetchOk, fetch: fetchOk, env: {}, platform: 'darwin' };
  const r = await toolusage.readKiro(ctx, Object.assign({ run: refuse }, deps));
  assert.strictEqual(r.state, 'unknown');
  assert.match(r.reason, /refused, or the Keychain is locked/);
  const none = fakeKeychain('a');
  delete none.kv[kiro.CLI_TOKEN_SVC];
  const s = await toolusage.readKiro(ctx, Object.assign({ run: none.run }, deps));
  assert.match(s.reason, /no Kiro CLI login/);
});
