// Tests for the Kiro adapter (src/kiro.js). The live Keychain, kiro-cli and the
// IDE's files can't be exercised here, so the runner is faked: `security` reads
// from an in-memory map, the helper writes to it (value on stdin), and whoami
// maps the stored access token back to an account.
import './setup.js';
import test from 'node:test';
import assert from 'node:assert';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import * as lock from '../src/lock.js';
import * as savedlogin from '../src/savedlogin.js';
import * as kiro from '../src/kiro.js';
import * as config from '../src/config.js';
import * as toolswitch from '../src/toolswitch.js';
import * as toolusage from '../src/toolusage.js';

function makeCtx() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kf-kiro-'));
  return {
    home: home,
    platform: 'darwin',
    configDir: path.join(home, 'cfg'),
    now: function () {
      return '2026-10-19T12:00:00.000Z';
    },
  };
}

function fixture(email) {
  const hash = crypto.createHash('sha1').update(email).digest('hex');
  return {
    email: email,
    hash: hash,
    cliToken: JSON.stringify({
      access_token: 'AT-' + email,
      expires_at: '2026-11-01T00:00:00.000Z',
      refresh_token: 'RT-' + email,
      region: 'us-east-1',
      start_url: 'https://example.awsapps.com/start',
      oauth_flow: 'device',
      scopes: ['codewhisperer:completions'],
    }),
    cliReg: JSON.stringify({
      client_id: 'CID-' + email,
      client_secret: 'CS-' + email,
      client_secret_expires_at: 0,
      region: 'us-east-1',
    }),
    ideToken: JSON.stringify(
      {
        accessToken: 'IDE-AT-' + email,
        refreshToken: 'IDE-RT-' + email,
        expiresAt: '2026-11-02T00:00:00.000Z',
        clientIdHash: hash,
        authMethod: 'IdC',
        provider: 'Enterprise',
        region: 'us-east-1',
      },
      null,
      2,
    ),
    ideReg: JSON.stringify(
      { clientId: 'IDE-CID-' + email, clientSecret: 'IDE-CS-' + email, expiresAt: '2027-01-01T00:00:00.000Z' },
      null,
      2,
    ),
  };
}

function seedLive(ctx, state, fx) {
  state.kv[kiro.CLI_TOKEN_SVC] = fx.cliToken;
  state.kv[kiro.CLI_REG_SVC] = fx.cliReg;
  state.emailByToken.set(JSON.parse(fx.cliToken).access_token, fx.email);
  const dir = path.dirname(kiro.ideTokenPath(ctx));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(kiro.ideTokenPath(ctx), fx.ideToken, { mode: 0o600 });
  fs.writeFileSync(path.join(dir, fx.hash + '.json'), fx.ideReg, { mode: 0o600 });
}

function fakeState(initial) {
  const kv = Object.assign({}, initial || {});
  const calls = [];
  const emailByToken = new Map();
  let failSet = null;
  const run = function (cmd, args, input) {
    calls.push({ cmd: cmd, args: args, input: input });
    if (cmd === '/usr/bin/security' && args[0] === 'find-generic-password') {
      const svc = args[args.indexOf('-s') + 1];
      if (!(svc in kv)) return { code: 44, stdout: '', stderr: 'not found' };
      if (args.indexOf('-w') === -1)
        return { code: 0, stdout: '    "acct"<blob>="owner"\n    "svce"<blob>="' + svc + '"\n', stderr: '' };
      return { code: 0, stdout: kv[svc] + '\n', stderr: '' };
    }
    if (cmd === '/usr/bin/security' && args[0] === 'delete-generic-password') {
      const svc = args[args.indexOf('-s') + 1];
      if (!(svc in kv)) return { code: 44, stdout: '', stderr: 'not found' };
      delete kv[svc];
      return { code: 0, stdout: '', stderr: '' };
    }
    if (cmd === '/usr/bin/security' && args[0] === '-i') {
      const m = /^add-generic-password -s "([^"]+)" -a "([^"]+)" -w "((?:[^"\\]|\\.)*)"\n$/.exec(input);
      assert.ok(m, 'one add line on stdin');
      assert.strictEqual(m[2], 'owner', 'the item keeps its account name');
      const value = m[3].replace(/\\(.)/g, '$1');
      if (failSet && failSet(m[1], value)) return { code: 1, stdout: '', stderr: 'simulated failure' };
      assert.ok(!(m[1] in kv), 'the old item was deleted first');
      kv[m[1]] = value;
      return { code: 0, stdout: '', stderr: '' };
    }
    if (cmd === '/fake/kiro-cli') {
      const tok = kv[kiro.CLI_TOKEN_SVC] ? JSON.parse(kv[kiro.CLI_TOKEN_SVC]) : null;
      const email = tok && emailByToken.get(tok.access_token);
      if (!email) return { code: 1, stdout: '', stderr: 'not logged in' };
      return { code: 0, stdout: 'Logged in.\nEmail: ' + email + '\n', stderr: '' };
    }
    if (cmd === '/usr/bin/pgrep') return { code: 1, stdout: '', stderr: '' };
    throw new Error('unexpected command: ' + cmd + ' ' + args.join(' '));
  };
  return {
    kv: kv,
    calls: calls,
    emailByToken: emailByToken,
    run: run,
    setFail: function (fn) {
      failSet = fn;
    },
  };
}

function depsFor(state, extra) {
  return Object.assign(
    {
      run: state.run,
      kiroCli: '/fake/kiro-cli',
      helper: '/fake/kfkc',
      running: [],
      now: function () {
        return '2026-10-19T12:00:00.000Z';
      },
    },
    extra || {},
  );
}

test('parseWhoami reads the email line and ignores the rest', function () {
  const out = 'Logged in with IAM Identity Center.\nEmail: You@Example.com\n\nProfile:\nfoo\n';
  assert.strictEqual(kiro.parseWhoami(out), 'you@example.com');
  assert.strictEqual(kiro.parseWhoami('not logged in'), null);
});

test('parseUsageLine reads the usage breakdown out of a nested log line', function () {
  const line =
    '2026-10-19 INFO ' +
    JSON.stringify({
      clientName: 'kiro',
      commandName: 'GetUsageLimits',
      input: { origin: 'AI_EDITOR' },
      output: {
        nextDateReset: '2026-11-01T00:00:00.000Z',
        usageBreakdownList: [
          {
            currentUsageWithPrecision: 12508.72,
            currentOveragesWithPrecision: 2508.72,
            usageLimitWithPrecision: 10000,
            unit: 'INVOCATIONS',
            nextDateReset: '2026-11-01T00:00:00.000Z',
          },
        ],
        subscriptionInfo: { type: 'Q_DEVELOPER_STANDALONE_POWER' },
        userInfo: { userId: 'd-1.abc' },
      },
      metadata: { httpStatusCode: 200 },
    });
  const u = kiro.parseUsageLine(line);
  assert.ok(u);
  assert.strictEqual(u.userId, 'd-1.abc');
  assert.strictEqual(u.current, 12508.72);
  assert.strictEqual(u.limit, 10000);
  assert.strictEqual(u.overage, 2508.72);
  assert.strictEqual(u.unit, 'INVOCATIONS');
  assert.strictEqual(u.resetAt, '2026-11-01T00:00:00.000Z');
  assert.strictEqual(u.subscriptionType, 'Q_DEVELOPER_STANDALONE_POWER');
  assert.strictEqual(kiro.parseUsageLine('no json here'), null);
});

test('capture writes 0600 surface files and a secret-free meta', function () {
  const ctx = makeCtx();
  const state = fakeState();
  const fx = fixture('live@example.com');
  seedLive(ctx, state, fx);

  const res = kiro.captureAccount(ctx, depsFor(state));
  assert.strictEqual(res.slug, 'live');
  assert.deepStrictEqual(res.captured, { cli: true, ide: true });
  // Nothing in an IDE login says whose it is: the first time that is said, afterwards it is known.
  assert.strictEqual(res.ideAssumed, true);
  assert.strictEqual(kiro.captureAccount(ctx, depsFor(state)).ideAssumed, false);
  const dir = kiro.accountDir(ctx, 'live');
  ['cli-token.json', 'cli-registration.json', 'ide-token.json', 'ide-registration.json', 'meta.json'].forEach(
    function (f) {
      // NTFS cannot express POSIX mode bits, so the mode assertion is POSIX-only (the file
      // contents below still prove the capture wrote what it promised).
      if (process.platform === 'win32') return;
      const st = fs.statSync(path.join(dir, f));
      assert.strictEqual(st.mode & 0o777, 0o600, f);
    },
  );
  assert.strictEqual(fs.readFileSync(path.join(dir, 'cli-token.json'), 'utf8'), fx.cliToken);
  assert.strictEqual(fs.readFileSync(path.join(dir, 'ide-token.json'), 'utf8'), fx.ideToken);
  const meta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8'));
  const text = JSON.stringify(meta);
  assert.ok(!text.includes('AT-'), 'meta must not contain an access token');
  assert.ok(!text.includes('RT-'), 'meta must not contain a refresh token');
  assert.ok(!text.includes('CS-'), 'meta must not contain a client secret');
  assert.strictEqual(meta.email, 'live@example.com');
  assert.strictEqual(meta.cli.expiresAt, '2026-11-01T00:00:00.000Z');
  assert.strictEqual(meta.ide.hash, fx.hash);
  assert.ok(meta.cli.registration);
  assert.ok(meta.ide.registration);
});

test('auto names disambiguate two accounts by domain, and an explicit clash is refused', function () {
  const ctx = makeCtx();
  const state = fakeState();
  const a = fixture('jane@gmail.com');
  seedLive(ctx, state, a);
  assert.strictEqual(kiro.captureAccount(ctx, depsFor(state)).slug, 'jane');

  const b = fixture('jane@hotmail.com');
  seedLive(ctx, state, b);
  assert.strictEqual(kiro.captureAccount(ctx, depsFor(state)).slug, 'jane-hotmail');

  const third = fixture('jane@yahoo.com');
  seedLive(ctx, state, third);
  assert.throws(function () {
    kiro.captureAccount(ctx, depsFor(state, { name: 'jane' }));
  }, /already exists for jane@gmail\.com/);
});

test('resolveAccount accepts an index, a name and an email', function () {
  const ctx = makeCtx();
  const state = fakeState();
  seedLive(ctx, state, fixture('one@example.com'));
  kiro.captureAccount(ctx, depsFor(state));
  seedLive(ctx, state, fixture('two@example.com'));
  kiro.captureAccount(ctx, depsFor(state));
  assert.strictEqual(kiro.resolveAccount(ctx, '1'), 'one');
  assert.strictEqual(kiro.resolveAccount(ctx, '2'), 'two');
  assert.strictEqual(kiro.resolveAccount(ctx, 'two'), 'two');
  assert.strictEqual(kiro.resolveAccount(ctx, 'one@example.com'), 'one');
  assert.strictEqual(kiro.resolveAccount(ctx, 'nope'), null);
});

test('switch writes both surfaces via stdin (never argv) and preserves the outgoing account', function () {
  const ctx = makeCtx();
  const state = fakeState();
  const a = fixture('a@example.com');
  const b = fixture('b@example.com');
  seedLive(ctx, state, a);
  kiro.captureAccount(ctx, depsFor(state));
  seedLive(ctx, state, b);
  kiro.captureAccount(ctx, depsFor(state));

  const res = kiro.switchAccount(ctx, 'a', depsFor(state));
  assert.strictEqual(res.target, 'a');
  assert.strictEqual(res.verified, true);
  assert.strictEqual(res.capturedOutgoing, 'b');
  assert.deepStrictEqual(res.wrote, ['cli-token', 'cli-registration', 'ide-token', 'ide-registration']);
  assert.strictEqual(state.kv[kiro.CLI_TOKEN_SVC], a.cliToken);
  assert.strictEqual(state.kv[kiro.CLI_REG_SVC], a.cliReg);
  assert.strictEqual(fs.readFileSync(kiro.ideTokenPath(ctx), 'utf8'), a.ideToken);
  assert.strictEqual(
    fs.readFileSync(path.join(path.dirname(kiro.ideTokenPath(ctx)), a.hash + '.json'), 'utf8'),
    a.ideReg,
  );

  const sets = state.calls.filter(function (c) {
    return c.args[0] === '-i';
  });
  assert.strictEqual(sets.length, 2);
  sets.forEach(function (c) {
    assert.deepStrictEqual(c.args, ['-i'], 'the value must not be an argv element');
  });
  state.calls.forEach(function (c) {
    assert.ok(!/AT-|RT-|CS-/.test(c.args.join(' ')), 'no secret on any command line');
    assert.notStrictEqual(c.cmd, '/fake/kfkc', 'kfkc never writes the Kiro login');
  });

  // The outgoing account was refreshed from the live store before the flip.
  const bTok = fs.readFileSync(path.join(kiro.accountDir(ctx, 'b'), 'cli-token.json'), 'utf8');
  assert.strictEqual(bTok, b.cliToken);
});

test('switch --dry-run writes nothing and does not spawn kiro-cli', function () {
  const ctx = makeCtx();
  const state = fakeState();
  const a = fixture('a@example.com');
  const b = fixture('b@example.com');
  seedLive(ctx, state, a);
  kiro.captureAccount(ctx, depsFor(state));
  seedLive(ctx, state, b);
  kiro.captureAccount(ctx, depsFor(state));

  const beforeCli = state.kv[kiro.CLI_TOKEN_SVC];
  const beforeIde = fs.readFileSync(kiro.ideTokenPath(ctx), 'utf8');
  const beforeCalls = state.calls.length;
  const res = kiro.switchAccount(ctx, 'a', depsFor(state, { dryRun: true }));
  assert.strictEqual(res.dryRun, true);
  const fresh = state.calls.slice(beforeCalls);
  assert.strictEqual(
    fresh.filter(function (c) {
      return c.args[0] === '-i' || c.args[0] === 'delete-generic-password' || c.cmd === '/fake/kiro-cli';
    }).length,
    0,
  );
  assert.strictEqual(state.kv[kiro.CLI_TOKEN_SVC], beforeCli);
  assert.strictEqual(fs.readFileSync(kiro.ideTokenPath(ctx), 'utf8'), beforeIde);
});

test('switch refuses to flip while Kiro is running unless --force', function () {
  const ctx = makeCtx();
  const state = fakeState();
  seedLive(ctx, state, fixture('a@example.com'));
  kiro.captureAccount(ctx, depsFor(state));
  assert.throws(function () {
    kiro.switchAccount(ctx, 'a', depsFor(state, { running: ['Kiro', 'kiro_cli_desktop'] }));
  }, /quit Kiro and kiro_cli_desktop/);
  const res = kiro.switchAccount(ctx, 'a', depsFor(state, { running: ['Kiro'], force: true, noVerify: true }));
  assert.strictEqual(res.target, 'a');
});

test('switch rolls the CLI back when a later write fails', function () {
  const ctx = makeCtx();
  const state = fakeState();
  const a = fixture('a@example.com');
  const b = fixture('b@example.com');
  seedLive(ctx, state, a);
  kiro.captureAccount(ctx, depsFor(state));
  seedLive(ctx, state, b);
  kiro.captureAccount(ctx, depsFor(state));

  state.setFail(function (svc, input) {
    return svc === kiro.CLI_REG_SVC && input.indexOf('CID-a@') !== -1;
  });
  assert.throws(function () {
    kiro.switchAccount(ctx, 'a', depsFor(state));
  }, /rolled back/);
  assert.strictEqual(state.kv[kiro.CLI_TOKEN_SVC], b.cliToken);
  assert.strictEqual(state.kv[kiro.CLI_REG_SVC], b.cliReg);
  assert.strictEqual(fs.readFileSync(kiro.ideTokenPath(ctx), 'utf8'), b.ideToken);
});

// The account as if this login of it had never been saved: neither its files nor its record know one.
function neverSaved(ctx, slug, kind) {
  const dir = kiro.accountDir(ctx, slug);
  for (const f of ['token', 'registration']) fs.rmSync(path.join(dir, kind + '-' + f + '.json'));
  const meta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8'));
  fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(Object.assign(meta, { [kind]: null })));
}

test('an IDE-only capture switches without judging it against the CLI identity', function () {
  const ctx = makeCtx();
  const state = fakeState();
  const a = fixture('a@example.com');
  const b = fixture('b@example.com');
  seedLive(ctx, state, a);
  kiro.captureAccount(ctx, depsFor(state));
  seedLive(ctx, state, b);
  kiro.captureAccount(ctx, depsFor(state));
  neverSaved(ctx, 'a', 'cli');

  const res = kiro.switchAccount(ctx, 'a', depsFor(state));
  assert.strictEqual(res.verified, false);
  assert.deepStrictEqual(res.wrote, ['ide-token', 'ide-registration']);
  assert.strictEqual(fs.readFileSync(kiro.ideTokenPath(ctx), 'utf8'), a.ideToken);
  // The CLI keeps the outgoing login instead of failing the IDE switch.
  assert.strictEqual(state.kv[kiro.CLI_TOKEN_SVC], b.cliToken);
  assert.strictEqual(state.kv[kiro.CLI_REG_SVC], b.cliReg);
});

// Two saved accounts, b is live with a CLI and an IDE login.
function aSavedBLive() {
  const ctx = makeCtx();
  const state = fakeState();
  const a = fixture('a@example.com');
  const b = fixture('b@example.com');
  seedLive(ctx, state, a);
  kiro.captureAccount(ctx, depsFor(state));
  seedLive(ctx, state, b);
  const idePath = kiro.ideTokenPath(ctx);
  const only = (surface) => neverSaved(ctx, 'a', surface === 'cli' ? 'ide' : 'cli');
  const saved = (slug, file) => fs.readFileSync(path.join(kiro.accountDir(ctx, slug), file), 'utf8');
  const writes = () => state.calls.filter((c) => c.args[0] === '-i' || c.args[0] === 'delete-generic-password');
  return { ctx, state, a, b, idePath, only, saved, writes };
}
const untouched = (e) => /nothing was changed/.test(e.message) && !/rolled back/.test(e.message);

for (const c of [
  { name: 'damaged', value: () => '{"client_id":"CID-only"}' },
  { name: 'not JSON', value: () => 'not-json' },
  { name: 'missing', value: () => undefined },
]) {
  test(
    'switch: a CLI login whose device registration is ' + c.name + ' is not deleted, with a good IDE login next to it',
    function () {
      for (const force of [false, true]) {
        const t = aSavedBLive();
        const reg = c.value();
        if (reg === undefined) delete t.state.kv[kiro.CLI_REG_SVC];
        else t.state.kv[kiro.CLI_REG_SVC] = reg;
        assert.throws(() => kiro.switchAccount(t.ctx, 'a', depsFor(t.state, { force: force })), untouched);
        assert.deepStrictEqual(t.writes(), []);
        assert.strictEqual(t.state.kv[kiro.CLI_TOKEN_SVC], t.b.cliToken);
        assert.strictEqual(fs.readFileSync(t.idePath, 'utf8'), t.b.ideToken);
      }
    },
  );
}

test('switch: an IDE login without a registration file (a Google sign-in) does not stop a CLI switch, and is left alone', function () {
  const t = aSavedBLive();
  t.only('cli');
  const social = JSON.stringify({ accessToken: 'IDE-AT-social', refreshToken: 'IDE-RT-social', provider: 'Google' });
  fs.writeFileSync(t.idePath, social);
  const res = kiro.switchAccount(t.ctx, 'a', depsFor(t.state));
  assert.deepStrictEqual(res.wrote, ['cli-token', 'cli-registration']);
  assert.strictEqual(res.capturedOutgoing, 'b');
  assert.strictEqual(t.saved('b', 'cli-token.json'), t.b.cliToken);
  assert.strictEqual(t.saved('b', 'cli-registration.json'), t.b.cliReg);
  assert.strictEqual(fs.readFileSync(t.idePath, 'utf8'), social);
  // the account that also brings an IDE login would overwrite it: refused, and nothing at all is written
  const u = aSavedBLive();
  fs.writeFileSync(u.idePath, social);
  assert.throws(
    () => kiro.switchAccount(u.ctx, 'a', depsFor(u.state)),
    (e) => untouched(e) && /the IDE login in place could not be saved first/.test(e.message) && !/AT-/.test(e.message),
  );
  assert.deepStrictEqual(u.writes(), []);
  assert.strictEqual(fs.readFileSync(u.idePath, 'utf8'), social);
});

test('switch: an IDE-only one does not ask the Keychain when the IDE login in place is a saved one', function () {
  const t = aSavedBLive();
  kiro.captureAccount(t.ctx, depsFor(t.state, { name: 'b' }));
  t.only('ide');
  const flag = path.join(t.ctx.home, 'hold');
  fs.writeFileSync(flag, '');
  config.set(t.ctx, 'kiro.holdFile', flag);
  const before = t.state.calls.length;
  const res = kiro.switchAccount(t.ctx, 'a', depsFor(t.state));
  assert.deepStrictEqual(res.wrote, ['ide-token', 'ide-registration']);
  assert.deepStrictEqual(
    t.state.calls.slice(before).filter((c) => !/pgrep/.test(c.cmd)),
    [],
  );
  assert.strictEqual(t.saved('b', 'ide-token.json'), t.b.ideToken);
});

test('switch: an IDE-only one gives the IDE login in place to no account when none has it, and keeps it aside', function () {
  const t = aSavedBLive();
  t.only('ide');
  // b is saved, the IDE is on c: the CLI's answer must not put c's login over b's.
  kiro.captureAccount(t.ctx, depsFor(t.state, { name: 'b' }));
  const c = fixture('c@example.com');
  fs.writeFileSync(t.idePath, c.ideToken);
  fs.writeFileSync(path.join(path.dirname(t.idePath), c.hash + '.json'), c.ideReg);
  const names = () => kiro.listAccounts(t.ctx).map((x) => x.name);
  const before = names();
  const res = kiro.switchAccount(t.ctx, 'a', depsFor(t.state));
  assert.deepStrictEqual([res.capturedOutgoing, names()], [null, before]);
  assert.strictEqual(t.saved('b', 'ide-token.json'), t.b.ideToken);
  assert.deepStrictEqual(keptTexts(t.ctx, null, 'kiro-ide'), [c.ideToken, c.ideReg]);
  // When it cannot be kept, it stays where it is.
  fs.writeFileSync(t.idePath, renewed(c.ideToken, { refreshToken: 'IDE-RT-c2' }));
  fs.rmSync(path.join(t.ctx.configDir, savedlogin.ROOT), { recursive: true });
  fs.writeFileSync(path.join(t.ctx.configDir, savedlogin.ROOT), 'a file in the way');
  assert.throws(
    () => kiro.switchAccount(t.ctx, 'a', depsFor(t.state)),
    (e) => untouched(e) && /kiro capture <name> --ide-only/.test(e.message),
  );
  assert.match(fs.readFileSync(t.idePath, 'utf8'), /IDE-RT-c2/);
});

// The texts of all that savedlogin.js keeps of an account, the token before the registration of each. null: nobody's.
const keptTexts = (ctx, slug, kind) =>
  savedlogin.list(ctx, slug, kind).flatMap((k) =>
    Object.keys(k.note.sums)
      .sort()
      .reverse()
      .map((n) => fs.readFileSync(path.join(k.dir, n), 'utf8')),
  );
const renewed = (text, over) => JSON.stringify(Object.assign(JSON.parse(text), over));

test('switch: an IDE login renewed since it was saved is still that account, by its refresh token', function () {
  const t = aSavedBLive();
  kiro.captureAccount(t.ctx, depsFor(t.state, { name: 'b' }));
  t.only('ide');
  const now = renewed(t.b.ideToken, { accessToken: 'IDE-AT-renewed' });
  fs.writeFileSync(t.idePath, now);
  const res = kiro.switchAccount(t.ctx, 'a', depsFor(t.state));
  assert.strictEqual(res.capturedOutgoing, 'b');
  assert.strictEqual(t.saved('b', 'ide-token.json'), now);
});

test('switch: with the CLI and the IDE on two saved accounts each login goes to its own', function () {
  const t = aSavedBLive();
  kiro.captureAccount(t.ctx, depsFor(t.state, { name: 'b' }));
  const c = fixture('c@example.com');
  seedLive(t.ctx, t.state, c);
  kiro.captureAccount(t.ctx, depsFor(t.state, { name: 'c' }));
  // the CLI is on b again, the IDE still on c with a renewed token
  t.state.kv[kiro.CLI_TOKEN_SVC] = t.b.cliToken;
  t.state.kv[kiro.CLI_REG_SVC] = t.b.cliReg;
  const now = renewed(c.ideToken, { accessToken: 'IDE-AT-renewed' });
  fs.writeFileSync(t.idePath, now);
  const res = kiro.switchAccount(t.ctx, 'a', depsFor(t.state));
  assert.deepStrictEqual(res.wrote, ['cli-token', 'cli-registration', 'ide-token', 'ide-registration']);
  assert.strictEqual(t.saved('b', 'ide-token.json'), t.b.ideToken);
  assert.strictEqual(t.saved('c', 'ide-token.json'), now);
  assert.strictEqual(t.saved('c', 'cli-token.json'), c.cliToken);
});

test('switch: an IDE login nobody knows does not go with the CLI account: the IDE can be on another one', function () {
  // a is saved with both logins, b with its IDE login only. The CLI stays on a, Kiro is on b and renews its login.
  const t = aSavedBLive();
  kiro.captureAccount(t.ctx, depsFor(t.state, { name: 'b', surfaces: ['ide'] }));
  seedLive(t.ctx, t.state, t.a);
  const aIde = t.saved('a', 'ide-token.json');
  assert.deepStrictEqual(kiro.switchAccount(t.ctx, 'b', depsFor(t.state)).wrote, ['ide-token', 'ide-registration']);
  const now = renewed(t.b.ideToken, { accessToken: 'IDE-AT-new', refreshToken: 'IDE-RT-new' });
  fs.writeFileSync(t.idePath, now);
  const res = kiro.switchAccount(t.ctx, 'a', depsFor(t.state));
  assert.strictEqual(res.target, 'a');
  assert.strictEqual(fs.readFileSync(t.idePath, 'utf8'), aIde, 'the IDE is on a now');
  assert.strictEqual(t.saved('a', 'ide-token.json'), aIde);
  assert.strictEqual(t.saved('b', 'ide-token.json'), t.b.ideToken);
  assert.deepStrictEqual(keptTexts(t.ctx, null, 'kiro-ide'), [now, t.b.ideReg]);
  // A person who knows whose it is brings it back from there, also when the login in place is another one by now.
  assert.throws(() => kiro.captureAccount(t.ctx, depsFor(t.state, { from: res.ideAside })), { code: 'KIRO_USAGE' });
  const r = kiro.captureAccount(t.ctx, depsFor(t.state, { name: 'b', from: res.ideAside }));
  assert.deepStrictEqual(r.captured, { cli: false, ide: true });
  assert.strictEqual(t.saved('b', 'ide-token.json'), now);
  assert.deepStrictEqual(keptTexts(t.ctx, 'b', 'kiro-ide'), [t.b.ideToken, t.b.ideReg]);
  assert.strictEqual(kiro.listAccounts(t.ctx).find((x) => x.name === 'b').email, '', 'nobody said one');
});

test('FAB-3513: a capture without a name writes no IDE login that may be of another account', function () {
  const t = aSavedBLive();
  kiro.captureAccount(t.ctx, depsFor(t.state, { name: 'b' }));
  const saved = () => ['a', 'b'].flatMap((n) => ['ide-token.json', 'ide-registration.json'].map((f) => t.saved(n, f)));
  const before = saved();
  // The CLI is on a, Kiro on b: with the login that is saved for b, then with a renewed one.
  seedLive(t.ctx, t.state, t.a);
  for (const [ide, why] of [
    [t.b.ideToken, /it is the login that is saved as b/],
    [renewed(t.b.ideToken, { refreshToken: 'IDE-RT-new' }), /nothing saved says whose it is \(a, b\?\)/],
  ]) {
    fs.writeFileSync(t.idePath, ide);
    fs.writeFileSync(path.join(path.dirname(t.idePath), t.b.hash + '.json'), t.b.ideReg);
    const r = kiro.captureAccount(t.ctx, depsFor(t.state));
    assert.deepStrictEqual([r.slug, r.captured, r.missing], ['a', { cli: true, ide: false }, []]);
    assert.strictEqual(r.ideAssumed, false);
    assert.match(r.ideNotSaved, why);
    assert.deepStrictEqual(saved(), before);
  }
  // The same with a name: it says whose the CLI login is, and the IDE login is known to be of b.
  fs.writeFileSync(t.idePath, t.b.ideToken);
  assert.match(kiro.captureAccount(t.ctx, depsFor(t.state, { name: 'a' })).ideNotSaved, /saved as b/);
  assert.deepStrictEqual(saved(), before);
  // Asked for alone, it is said and nothing is saved.
  fs.writeFileSync(t.idePath, renewed(t.b.ideToken, { refreshToken: 'IDE-RT-new' }));
  assert.throws(() => kiro.captureAccount(t.ctx, depsFor(t.state, { surfaces: ['ide'] })), {
    code: 'KIRO_WHICH_ACCOUNT',
  });
  assert.deepStrictEqual(saved(), before);
});

test('FAB-3513: a capture of the IDE login says nothing about whom the CLI is signed in as', function () {
  // a is saved. The CLI is on b, Kiro on a with a login that is newer than the saved one.
  for (const known of [true, false]) {
    const t = aSavedBLive();
    if (known) kiro.captureAccount(t.ctx, depsFor(t.state, { name: 'b' }));
    const mail = (n) => (kiro.listAccounts(t.ctx).find((x) => x.name === n) || {}).email;
    const bs = [t.b.cliToken, t.b.cliReg];
    const now = renewed(t.a.ideToken, { accessToken: 'IDE-AT-2', refreshToken: 'IDE-RT-2' });
    fs.writeFileSync(t.idePath, now);
    fs.writeFileSync(path.join(path.dirname(t.idePath), t.a.hash + '.json'), t.a.ideReg);
    const r = kiro.captureAccount(t.ctx, depsFor(t.state, { name: 'a', surfaces: ['ide'], require: ['ide'] }));
    assert.deepStrictEqual([r.slug, r.captured, t.saved('a', 'ide-token.json')], ['a', { cli: false, ide: true }, now]);
    assert.strictEqual(mail('a'), 'a@example.com', 'not the e-mail of the CLI');
    // The same without a name goes to the account that has the login.
    assert.strictEqual(kiro.captureAccount(t.ctx, depsFor(t.state, { surfaces: ['ide'] })).slug, 'a');
    assert.strictEqual(mail('a'), 'a@example.com');
    // So the next capture and the next switch still know who is who.
    assert.notStrictEqual(kiro.captureAccount(t.ctx, depsFor(t.state)).slug, 'a');
    assert.strictEqual(t.saved('a', 'cli-token.json'), t.a.cliToken);
    assert.strictEqual(kiro.switchAccount(t.ctx, 'a', depsFor(t.state)).verified, true);
    assert.strictEqual(t.state.kv[kiro.CLI_TOKEN_SVC], t.a.cliToken);
    assert.ok(
      bs.every((x) =>
        ['b'].some((n) => [t.saved(n, 'cli-token.json'), t.saved(n, 'cli-registration.json')].includes(x)),
      ),
    );
  }
});

test('FAB-3513: kiro-cli is not asked for a capture of the IDE login alone, nor for one without a CLI login', function () {
  const t = aSavedBLive();
  const asked = () => t.state.calls.filter((c) => /kiro-cli/.test(c.cmd)).length;
  const before = asked();
  // A new account that has its IDE login only gets no e-mail: nobody said one.
  const r = kiro.captureAccount(t.ctx, depsFor(t.state, { name: 'new', surfaces: ['ide'] }));
  assert.deepStrictEqual([r.meta.email, asked()], ['', before]);
  // Signed out of the CLI, with Kiro on the login that is saved as `new`: `capture a` is meant for the CLI as well.
  delete t.state.kv[kiro.CLI_TOKEN_SVC];
  const was = t.saved('a', 'ide-token.json');
  assert.throws(
    () => kiro.captureAccount(t.ctx, depsFor(t.state, { name: 'a' })),
    (e) => e.code === 'KIRO_WHICH_ACCOUNT' && /it is the login that is saved as new/.test(e.message),
  );
  assert.strictEqual(t.saved('a', 'ide-token.json'), was);
  // A person who asks for the IDE login alone means it.
  assert.ok(kiro.captureAccount(t.ctx, depsFor(t.state, { name: 'a', surfaces: ['ide'] })).captured.ide);
  assert.strictEqual(asked(), before);
});

test('FAB-3513: a saved Kiro login that another one took the place of stays, however many follow', function () {
  const t = aSavedBLive();
  const [clis, ides] = [[t.saved('a', 'cli-token.json')], [t.saved('a', 'ide-token.json')]];
  seedLive(t.ctx, t.state, t.a);
  for (let i = 0; i < 6; i++) {
    clis.push(renewed(t.a.cliToken, { access_token: 'AT-a@example.com-' + i, refresh_token: 'RT-n' + i }));
    ides.push(renewed(t.a.ideToken, { accessToken: 'IDE-AT-n' + i, refreshToken: 'IDE-RT-n' + i }));
    t.state.kv[kiro.CLI_TOKEN_SVC] = clis[i + 1];
    t.state.kv[kiro.CLI_REG_SVC] = renewed(t.a.cliReg, { client_id: 'CID-n' + i });
    fs.writeFileSync(t.idePath, ides[i + 1]);
    kiro.captureAccount(t.ctx, depsFor(t.state, { name: 'a' }));
  }
  const kept = keptTexts(t.ctx, 'a', 'kiro-cli').concat(keptTexts(t.ctx, 'a', 'kiro-ide'));
  clis
    .slice(0, -1)
    .concat(ides.slice(0, -1))
    .forEach((x) => assert.ok(kept.includes(x), x));
});

test('FAB-3513: a login that an older keyflip kept beside the saved one is not lost', function () {
  const t = aSavedBLive();
  kiro.captureAccount(t.ctx, depsFor(t.state, { name: 'b' }));
  const dir = kiro.accountDir(t.ctx, 'b');
  fs.writeFileSync(path.join(dir, 'ide-token.earlier.json'), 'FAKE-of-an-older-login');
  kiro.captureAccount(t.ctx, depsFor(t.state, { name: 'b' }));
  assert.deepStrictEqual(keptTexts(t.ctx, 'b', 'kiro-ide'), ['FAKE-of-an-older-login']);
  assert.strictEqual(fs.existsSync(path.join(dir, 'ide-token.earlier.json')), false);
  // A person removes the account: its logins go, the one that may be the only copy stays and is named.
  fs.writeFileSync(path.join(dir, 'cli-token.earlier.json'), 'FAKE-of-another-one');
  const r = kiro.removeAccount(t.ctx, 'b', { force: true });
  assert.strictEqual(fs.existsSync(dir), false);
  assert.strictEqual(r.stays.length, 2);
  assert.deepStrictEqual(keptTexts(t.ctx, 'b', 'kiro-cli'), ['FAKE-of-another-one']);
});

test('FAB-3513: a login that is renewed while a switch checks it is saved, also when the switch goes back', function () {
  const t = refusing(null);
  const next = rotated(t.b, 'L2');
  const run = function (cmd, args, input) {
    if (cmd === '/fake/kiro-cli' && String(t.state.kv[kiro.CLI_TOKEN_SVC]).includes('AT-b@')) {
      t.state.kv[kiro.CLI_TOKEN_SVC] = next;
      return { code: 0, stdout: 'Logged in\nEmail: somebody@example.com\n', stderr: '' };
    }
    return t.state.run(cmd, args, input);
  };
  assert.throws(() => kiro.switchAccount(t.ctx, 'b', t.deps({ run: run })), /reports somebody@example.com/);
  assert.strictEqual(t.state.kv[kiro.CLI_TOKEN_SVC], t.a.cliToken);
  assert.strictEqual(savedCli(t.ctx, 'b')[0], next);
});

test('FAB-3513: a login that kiro-cli renewed for a usage reading is saved, whatever the service answers', async function () {
  const t = refusing(null);
  seedLive(t.ctx, t.state, t.b);
  const r = renewing(t, t.b);
  const fetch = async () => ({ ok: false, status: 500, json: async () => ({}), text: async () => '' });
  const deps = { run: r.run, kiroCli: '/fake/kiro-cli', fetch: fetch, readKeychain: true, platform: 'darwin' };
  assert.match((await toolusage.readKiro(t.ctx, deps)).reason, /HTTP 500/);
  assert.strictEqual(savedCli(t.ctx, 'b')[0], r.next);
});

test('FAB-3513: `kiro status` saves the login that kiro-cli renewed to answer it', function () {
  const t = refusing(null);
  seedLive(t.ctx, t.state, t.b);
  const r = renewing(t, t.b);
  assert.strictEqual(kiro.status(t.ctx, t.deps({ run: r.run, readKeychain: true })).live.email, t.b.email);
  assert.strictEqual(savedCli(t.ctx, 'b')[0], r.next);
});

test('switch: a saved login that does not say its e-mail is recognised by the login, no second one is made', function () {
  const t = aSavedBLive();
  kiro.captureAccount(t.ctx, depsFor(t.state));
  const metaPath = path.join(kiro.accountDir(t.ctx, 'b'), 'meta.json');
  const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
  const names = () => kiro.listAccounts(t.ctx).map((x) => x.name);
  const before = names();
  fs.writeFileSync(metaPath, JSON.stringify(Object.assign({}, meta, { email: '' })));
  kiro.switchAccount(t.ctx, 'a', depsFor(t.state));
  assert.deepStrictEqual(names(), before);
});

test('switch: the rollback touches no CLI item that this switch never reached', function () {
  const t = aSavedBLive();
  t.state.setFail((svc, value) => svc === kiro.CLI_TOKEN_SVC && value.includes('a@'));
  assert.throws(() => kiro.switchAccount(t.ctx, 'a', depsFor(t.state)), /rolled back/);
  assert.strictEqual(t.state.kv[kiro.CLI_TOKEN_SVC], t.b.cliToken);
  assert.strictEqual(t.state.kv[kiro.CLI_REG_SVC], t.b.cliReg);
  const touched = t.writes().filter((c) => (c.args.join(' ') + (c.input || '')).includes(kiro.CLI_REG_SVC));
  assert.deepStrictEqual(touched, []);
});

test('a registration read that gave no answer is reported as such, by the read and by the switch', function () {
  const t = aSavedBLive();
  const run = (cmd, args, input) =>
    args.includes('-w') && args.includes(kiro.CLI_REG_SVC)
      ? { code: 1, stdout: '', stderr: '', timedOut: true }
      : t.state.run(cmd, args, input);
  const raw = kiro.readCliRaw(t.ctx, { run: run });
  assert.strictEqual(raw.present, true);
  assert.match(raw.held, /no answer in time/);
  assert.throws(() => kiro.switchAccount(aSavedBLive().ctx, 'a', depsFor(t.state, { run: run })), {
    code: 'KIRO_HELD',
  });
});

test('switch: a copy that did not land on the disk stops it, whatever the capture said', function () {
  const t = aSavedBLive();
  // the folder of the account to be saved is in the way of its own token file
  fs.mkdirSync(path.join(kiro.accountDir(t.ctx, 'b'), 'cli-token.json'), { recursive: true });
  assert.throws(
    () => kiro.switchAccount(t.ctx, 'a', depsFor(t.state)),
    // The IDE login in place was put aside before: the message names that copy, and does not say that nothing happened.
    (e) =>
      e.code === 'KIRO_NOT_SAVED' &&
      /the login in place was not changed: the CLI login/.test(e.message) &&
      !/nothing was changed/i.test(e.message) &&
      fs.existsSync(path.join(e.kept, 'ide-token.json')) &&
      e.message.endsWith('is kept in ' + e.kept),
  );
  assert.deepStrictEqual(t.writes(), []);
  assert.strictEqual(t.state.kv[kiro.CLI_TOKEN_SVC], t.b.cliToken);
});

test('switch: the rollback leaves an IDE login alone that this switch never wrote', function () {
  const t = aSavedBLive();
  t.state.setFail(function (svc, value) {
    if (svc !== kiro.CLI_REG_SVC || !value.includes('CID-a@')) return false;
    fs.writeFileSync(t.idePath, '{"accessToken":"IDE-AT-renewed-by-kiro"}');
    return true;
  });
  assert.throws(() => kiro.switchAccount(t.ctx, 'a', depsFor(t.state)), /rolled back/);
  assert.strictEqual(t.state.kv[kiro.CLI_TOKEN_SVC], t.b.cliToken);
  assert.match(fs.readFileSync(t.idePath, 'utf8'), /renewed-by-kiro/);
});

test('capture: a login without its registration is refused by name and leaves no half capture', function () {
  const t = aSavedBLive();
  delete t.state.kv[kiro.CLI_REG_SVC];
  assert.throws(
    () => kiro.captureAccount(t.ctx, depsFor(t.state, { name: 'x', surfaces: ['cli'], require: ['cli'] })),
    /has no device-registration/,
  );
  assert.ok(!fs.existsSync(kiro.accountDir(t.ctx, 'x')));
});

test('import decodes the legacy hex IDE capture and keeps raw CLI JSON', function () {
  const ctx = makeCtx();
  const fx = fixture('legacy@example.com');
  const legacy = {};
  legacy['keyflip:surface:kiro:legacy:token'] = fx.cliToken;
  legacy['keyflip:surface:kiro:legacy:device-registration'] = fx.cliReg;
  legacy['keyflip:surface:kiro-ide:legacy:token'] = Buffer.from(fx.ideToken, 'utf8').toString('hex');
  legacy['keyflip:surface:kiro-ide:legacy:device-registration'] = Buffer.from(fx.ideReg, 'utf8').toString('hex');
  const state = fakeState(legacy);

  const res = kiro.importLegacy(ctx, ['legacy'], depsFor(state));
  assert.strictEqual(res.imported.length, 1);
  assert.strictEqual(res.imported[0].source, 'legacy-keychain');
  const dir = kiro.accountDir(ctx, 'legacy');
  assert.strictEqual(fs.readFileSync(path.join(dir, 'cli-token.json'), 'utf8'), fx.cliToken);
  assert.strictEqual(fs.readFileSync(path.join(dir, 'ide-token.json'), 'utf8'), fx.ideToken);
  const meta = JSON.parse(fs.readFileSync(path.join(dir, 'meta.json'), 'utf8'));
  assert.strictEqual(meta.email, '');
  assert.strictEqual(meta.ide.hash, fx.hash);

  const again = kiro.importLegacy(ctx, ['legacy'], depsFor(state));
  assert.deepStrictEqual(again.skipped, [{ name: 'legacy', reason: 'already-exists' }]);
});

test('latestUsage reads the newest IDE log and usage() does not guess attribution', function () {
  const ctx = makeCtx();
  const logDir = path.join(
    ctx.home,
    'Library',
    'Application Support',
    'Kiro',
    'logs',
    'session',
    'window1',
    'exthost',
    'kiro.kiroAgent',
  );
  fs.mkdirSync(logDir, { recursive: true });
  const usage = {
    output: {
      usageBreakdownList: [{ currentUsageWithPrecision: 42.5, usageLimitWithPrecision: 100, unit: 'INVOCATIONS' }],
      userInfo: { userId: 'd-1.xyz' },
    },
  };
  fs.writeFileSync(path.join(logDir, 'q-client.log'), 'noise\n' + JSON.stringify(usage) + '\n');

  const state = fakeState();
  seedLive(ctx, state, fixture('live@example.com'));
  kiro.captureAccount(ctx, depsFor(state));

  const u = kiro.latestUsage(ctx, depsFor(state));
  assert.ok(u);
  assert.strictEqual(u.userId, 'd-1.xyz');
  assert.strictEqual(u.current, 42.5);
  const r = kiro.usage(ctx, 'live', depsFor(state));
  assert.strictEqual(r.account.name, 'live');
  assert.strictEqual(r.attributed, false);
});

test('status exposes expiries and never token material', function () {
  const ctx = makeCtx();
  const state = fakeState();
  const fx = fixture('live@example.com');
  seedLive(ctx, state, fx);
  kiro.captureAccount(ctx, depsFor(state));

  const callsBeforeStatus = state.calls.length;
  const stDefault = kiro.status(ctx, depsFor(state, { env: {} }));
  const defaultSecCalls = state.calls
    .slice(callsBeforeStatus)
    .filter((c) => c.cmd === '/usr/bin/security' && Array.isArray(c.args) && c.args.includes('-w'));
  assert.deepStrictEqual(defaultSecCalls, [], 'default status with injected run must not pass -w');
  assert.ok(
    !state.calls.slice(callsBeforeStatus).some((c) => /kiro-cli/.test(c.cmd)),
    'kiro-cli reads the login itself: default status must not start it',
  );
  assert.strictEqual(stDefault.live.email, '');
  assert.strictEqual(stDefault.live.cli.keychainSkipped, true);
  assert.strictEqual(stDefault.live.cli.expiresAt, null);

  const st = kiro.status(ctx, depsFor(state, { readKeychain: true }));
  assert.strictEqual(st.live.email, 'live@example.com');
  assert.strictEqual(st.live.cli.expiresAt, '2026-11-01T00:00:00.000Z');
  assert.strictEqual(st.live.ide.hash, fx.hash);
  assert.strictEqual(st.accounts.length, 1);
  const text = JSON.stringify(st);
  assert.ok(!text.includes('AT-'));
  assert.ok(!text.includes('RT-'));
  assert.ok(!text.includes('CS-'));
});

test('ensureHelper compiles once and skips the compiler while the binary exists', function () {
  const ctx = makeCtx();
  let compiles = 0;
  const run = function (cmd, args) {
    if (cmd === 'xcrun')
      return { code: 0, stdout: '/Library/Developer/CommandLineTools/SDKs/MacOSX27.0.sdk\n', stderr: '' };
    if (cmd === 'codesign') {
      assert.ok(args.includes('com.keyflip.kfkc'), 'fixed signing identifier');
      return { code: 0, stdout: '', stderr: '' };
    }
    assert.strictEqual(cmd, 'cc');
    compiles += 1;
    const bin = args[args.indexOf('-o') + 1];
    fs.writeFileSync(bin, 'binary', { mode: 0o700 });
    return { code: 0, stdout: '', stderr: '' };
  };
  const first = kiro.ensureHelper(ctx, { run: run });
  assert.strictEqual(first.ok, true);
  assert.strictEqual(compiles, 1);
  const src = fs.readFileSync(path.join(kiro.helperDir(ctx), 'kfkc.c'), 'utf8');
  assert.ok(src.indexOf('SecItemUpdate') !== -1);
  const second = kiro.ensureHelper(ctx, { run: run });
  assert.strictEqual(second.ok, true);
  assert.strictEqual(compiles, 1);
});

test('import takes no half capture: a part that could not be read leaves the account out, with the reason', function () {
  const fx = fixture('legacy@example.com');
  const svc = 'keyflip:surface:kiro:legacy:';
  for (const c of [
    { answer: { code: 1, stdout: '', timedOut: true }, reason: /^keychain-held: / },
    { answer: { code: 36, stdout: '' }, reason: /^keychain-unreadable$/ },
  ]) {
    const ctx = makeCtx();
    const state = fakeState({ [svc + 'token']: fx.cliToken, [svc + 'device-registration']: fx.cliReg });
    const run = (cmd, args, input) =>
      args.includes(svc + 'device-registration') ? c.answer : state.run(cmd, args, input);
    const r = kiro.importLegacy(ctx, ['legacy'], depsFor(state, { run: run }));
    assert.deepStrictEqual(r.imported, []);
    assert.match(r.skipped[0].reason, c.reason);
    assert.ok(!fs.existsSync(kiro.accountDir(ctx, 'legacy')));
  }
});

// ---- FAB-3513: a saved login that kiro-cli refuses after the switch ----

// a and b saved, a in place; `kiro-cli user whoami` answers by `mode` while b's login is in place.
function refusing(mode) {
  const ctx = makeCtx();
  const state = fakeState();
  const a = fixture('a@example.com');
  const b = fixture('b@example.com');
  seedLive(ctx, state, b);
  kiro.captureAccount(ctx, depsFor(state));
  seedLive(ctx, state, a);
  kiro.captureAccount(ctx, depsFor(state));
  const w = { mode: mode };
  const run = function (cmd, args, input) {
    const isB = String(state.kv[kiro.CLI_TOKEN_SVC]).includes('AT-b@');
    if (cmd !== '/fake/kiro-cli' || !isB || !w.mode) return state.run(cmd, args, input);
    return w.mode(state.kv);
  };
  const deps = (extra) => depsFor(state, Object.assign({ run: run }, extra));
  const bToken = () => fs.readFileSync(path.join(kiro.accountDir(ctx, 'b'), 'cli-token.json'), 'utf8');
  return { ctx, state, a, b, w, deps, bToken };
}
// What kiro-cli does with a login the sign-in service turned down: it deletes the item and says the same words that it
// also says when it is offline.
const NOT_IN = { code: 1, stdout: 'Not logged in\n', stderr: '' };
const dropped = (svc) => (kv) => (delete kv[svc], NOT_IN);
const T0 = Date.parse('2026-10-19T12:00:00.000Z');
const HOUR = 3600 * 1000;

test('FAB-3513: a switch to a login kiro-cli refuses puts the previous one back, says so and holds the dead one', function () {
  for (const [name, mode] of [
    ['the token was removed', dropped(kiro.CLI_TOKEN_SVC)],
    ['the registration ran out', dropped(kiro.CLI_REG_SVC)],
    ['the answer names the refusal', () => ({ code: 1, stdout: '', stderr: 'error: InvalidGrantException' })],
  ]) {
    const t = refusing(mode);
    assert.throws(
      () => kiro.switchAccount(t.ctx, 'b', t.deps()),
      function (e) {
        assert.strictEqual(e.code, 'KIRO_LOGIN_REFUSED', name + ': ' + e.message);
        assert.match(
          e.message,
          /^the saved Kiro login of b was refused \(.*new sign-in.*\)\. The previous login \(a\) is back\./,
        );
        assert.match(e.message, /sign in as b@example\.com with `kiro-cli user login`, then `keyflip kiro capture b`/);
        assert.match(e.message, /does not switch to it by itself for 24 hours/);
        assert.ok(!/AT-|RT-|CS-/.test(e.message));
        assert.deepStrictEqual([e.refused, e.rolledBack], [true, true]);
        return true;
      },
      name,
    );
    // the whole login of before is in place again, the IDE's too, and no saved login was lost
    assert.strictEqual(t.state.kv[kiro.CLI_TOKEN_SVC], t.a.cliToken, name);
    assert.strictEqual(t.state.kv[kiro.CLI_REG_SVC], t.a.cliReg, name);
    assert.strictEqual(fs.readFileSync(kiro.ideTokenPath(t.ctx), 'utf8'), t.a.ideToken, name);
    assert.strictEqual(t.bToken(), t.b.cliToken, name);
    assert.strictEqual(kiro.loadBundle(t.ctx, 'a').cli.token, t.a.cliToken, name);

    const lf = kiro.loginFailed(t.ctx, 'b', T0 + HOUR);
    assert.strictEqual(lf.at, '2026-10-19T12:00:00.000Z', name);
    assert.strictEqual(kiro.loginFailed(t.ctx, 'a', T0 + HOUR), null, name);
    assert.strictEqual(kiro.loginFailed(t.ctx, 'b', T0 + 24 * HOUR), null, name + ': the hold ends after a day');
    const hold = fs.readFileSync(path.join(kiro.accountDir(t.ctx, 'b'), 'login-failed.json'), 'utf8');
    assert.ok(!/AT-|RT-|CS-/.test(hold), 'no secret in the hold file');
  }
});

test('FAB-3513: no answer about a Kiro login is no refusal: the switch stays, not verified, and nothing is held', function () {
  for (const [name, mode] of [
    ['"Not logged in" with the login still there (kiro-cli says it offline too)', () => NOT_IN],
    ['out of time', () => ({ code: 1, stdout: '', stderr: '', timedOut: true })],
    ['network fault', () => ({ code: 1, stdout: '', stderr: 'dispatch failure: 401 connection refused' })],
    ['kiro-cli is not there', () => ({ code: 1, stdout: '', stderr: '', error: { code: 'ENOENT' } })],
    ['ended by a signal', (kv) => (delete kv[kiro.CLI_REG_SVC], { code: 137, stdout: '', stderr: 'unauthorized' })],
    ['signed in, no e-mail shown', () => ({ code: 0, stdout: 'Logged in with Builder ID\n', stderr: '' })],
    [
      'renewed, then an error',
      function (kv) {
        kv[kiro.CLI_TOKEN_SVC] = renewed(kv[kiro.CLI_TOKEN_SVC], { access_token: 'AT-new' });
        return { code: 1, stdout: '', stderr: 'unauthorized' };
      },
    ],
  ]) {
    const t = refusing(mode);
    const r = kiro.switchAccount(t.ctx, 'b', t.deps());
    assert.deepStrictEqual([r.target, r.verified], ['b', false], name);
    assert.strictEqual(kiro.loginFailed(t.ctx, 'b', T0 + 1), null, name);
    // renewed on the way: the token of before is spent, so the saved copy is the new one
    assert.strictEqual(t.bToken(), t.state.kv[kiro.CLI_TOKEN_SVC], name);
    assert.strictEqual(t.bToken() === t.b.cliToken, !name.startsWith('renewed'), name);
  }
});

test('FAB-3513: a hold on a Kiro login ends with a capture, a new login or a switch that works; the copy of a switch keeps it', function () {
  const held = function () {
    const t = refusing(dropped(kiro.CLI_TOKEN_SVC));
    assert.throws(() => kiro.switchAccount(t.ctx, 'b', t.deps()), { code: 'KIRO_LOGIN_REFUSED' });
    assert.ok(kiro.loginFailed(t.ctx, 'b', T0 + 1));
    t.w.mode = null;
    return t;
  };
  let t = held();
  seedLive(t.ctx, t.state, t.b);
  kiro.captureAccount(t.ctx, t.deps({ surfaces: ['ide'] }));
  assert.ok(kiro.loginFailed(t.ctx, 'b', T0 + 1), 'an IDE-only capture says nothing about the CLI login');
  kiro.captureAccount(t.ctx, t.deps());
  assert.strictEqual(kiro.loginFailed(t.ctx, 'b', T0 + 1), null, 'a capture, also of the same bytes');

  t = held();
  t.b.cliToken = renewed(t.b.cliToken, { access_token: 'AT-b@example.com-2' });
  seedLive(t.ctx, t.state, t.b);
  kiro.switchAccount(t.ctx, 'a', t.deps());
  assert.strictEqual(t.bToken(), t.b.cliToken, 'the new login was saved on the way out');
  assert.strictEqual(kiro.loginFailed(t.ctx, 'b', T0 + 1), null, 'a new login');

  t = held();
  assert.strictEqual(kiro.switchAccount(t.ctx, 'b', t.deps()).verified, true);
  assert.strictEqual(kiro.loginFailed(t.ctx, 'b', T0 + 1), null, 'it answered');

  t = held();
  kiro.switchAccount(t.ctx, 'b', t.deps({ noVerify: true }));
  kiro.switchAccount(t.ctx, 'a', t.deps());
  assert.ok(kiro.loginFailed(t.ctx, 'b', T0 + 1), 'the unchanged copy of a switch is no new login');
});

test('FAB-3513: a refused Kiro login whose way back fails says so, never "is back", and is held all the same', function () {
  const t = refusing(dropped(kiro.CLI_TOKEN_SVC));
  t.state.setFail((svc, value) => value === t.a.cliToken);
  assert.throws(
    () => kiro.switchAccount(t.ctx, 'b', t.deps()),
    (e) =>
      /was refused .* Rollback was incomplete: CLI: .* The previous login is saved as a\./.test(e.message) &&
      !/is back/.test(e.message) &&
      e.rolledBack === false,
  );
  assert.ok(kiro.loginFailed(t.ctx, 'b', T0 + 1));
  assert.strictEqual(kiro.loadBundle(t.ctx, 'a').cli.token, t.a.cliToken);
});

test('FAB-3513: a dead login in place, which kiro-cli deletes when asked, does not stop the switch and is not lost', function () {
  for (const svc of [kiro.CLI_TOKEN_SVC, kiro.CLI_REG_SVC]) {
    const t = refusing(dropped(svc));
    seedLive(t.ctx, t.state, t.b); // b is in place and dead
    const r = kiro.switchAccount(t.ctx, 'a', t.deps());
    assert.deepStrictEqual([r.target, r.verified], ['a', true], svc);
    assert.strictEqual(t.state.kv[kiro.CLI_TOKEN_SVC], t.a.cliToken, svc);
    assert.strictEqual(t.state.kv[kiro.CLI_REG_SVC], t.a.cliReg, svc);
    assert.strictEqual(t.bToken(), t.b.cliToken, svc + ': the login of before is still saved');
    assert.ok(kiro.loginFailed(t.ctx, 'b', T0 + 1), svc + ': no automatic switch goes back to it');
    assert.strictEqual(kiro.loginFailed(t.ctx, 'a', T0 + 1), null, svc);
  }
  // Both are dead: the switch fails, and what was there is there again.
  const t = refusing((kv) => (delete kv[kiro.CLI_TOKEN_SVC], NOT_IN));
  seedLive(t.ctx, t.state, t.b);
  const all = t.deps({
    run: (cmd, args, input) => (cmd === '/fake/kiro-cli' ? t.w.mode(t.state.kv) : t.state.run(cmd, args, input)),
  });
  assert.throws(() => kiro.switchAccount(t.ctx, 'a', all), { code: 'KIRO_LOGIN_REFUSED' });
  assert.strictEqual(t.state.kv[kiro.CLI_TOKEN_SVC], t.b.cliToken);
});

// `refusing`, with the login in place removed before the switch.
function loggedOut(mode) {
  const t = refusing(mode);
  delete t.state.kv[kiro.CLI_TOKEN_SVC];
  delete t.state.kv[kiro.CLI_REG_SVC];
  const writes = () => t.state.calls.filter((c) => c.args[0] === '-i' || c.args[0] === 'delete-generic-password');
  return Object.assign(t, { writes: writes });
}

test('FAB-3513: a login removed before the switch does not stop it', function () {
  let t = loggedOut(null);
  const r = kiro.switchAccount(t.ctx, 'a', t.deps());
  assert.deepStrictEqual([r.target, r.verified], ['a', true]);
  assert.strictEqual(t.state.kv[kiro.CLI_TOKEN_SVC], t.a.cliToken);
  assert.strictEqual(t.state.kv[kiro.CLI_REG_SVC], t.a.cliReg);

  // The target is refused: there was no login before, so there is none after it.
  const refused = (e) =>
    e.code === 'KIRO_LOGIN_REFUSED' &&
    e.rolledBack === true &&
    /there is none now/.test(e.message) &&
    !/AT-|RT-|CS-/.test(e.message);
  for (const svc of [kiro.CLI_TOKEN_SVC, kiro.CLI_REG_SVC]) {
    t = loggedOut(dropped(svc));
    assert.throws(() => kiro.switchAccount(t.ctx, 'b', t.deps()), refused, svc);
    assert.deepStrictEqual(t.state.kv, {}, svc);
    assert.ok(kiro.loginFailed(t.ctx, 'b', T0 + 1), svc);
    assert.strictEqual(fs.readFileSync(kiro.ideTokenPath(t.ctx), 'utf8'), t.a.ideToken, svc);
  }

  // Only the token was removed, as kiro-cli does it: the registration that stayed is put back.
  t = loggedOut(dropped(kiro.CLI_TOKEN_SVC));
  t.state.kv[kiro.CLI_REG_SVC] = t.a.cliReg;
  assert.throws(() => kiro.switchAccount(t.ctx, 'b', t.deps()), refused);
  assert.deepStrictEqual(t.state.kv, { [kiro.CLI_REG_SVC]: t.a.cliReg });

  // The first write fails: the item that this switch never reached is not touched.
  t = loggedOut(null);
  t.state.setFail((svc) => svc === kiro.CLI_TOKEN_SVC);
  assert.throws(() => kiro.switchAccount(t.ctx, 'b', t.deps()), /rolled back/);
  assert.deepStrictEqual(t.state.kv, {});
  assert.ok(!t.writes().some((c) => c.args.includes(kiro.CLI_REG_SVC)));
});

// Gives a saved account other names for the Keychain items. -> the names it had
function setNames(ctx, slug, names, updatedAt) {
  const file = path.join(kiro.accountDir(ctx, slug), 'meta.json');
  const meta = JSON.parse(fs.readFileSync(file, 'utf8'));
  const over = Object.assign(
    { cliAccounts: names },
    updatedAt ? { updatedAt: updatedAt, cliAccountsAt: undefined } : {},
  );
  fs.writeFileSync(file, JSON.stringify(Object.assign({}, meta, over)));
  return meta.cliAccounts;
}

test('FAB-3513: a login saved without the item names is used too, with the names of the account saved last', function () {
  const NAMES = { token: 'owner', registration: 'owner' }; // the only ones the fake takes
  const OLD = { token: 'old', registration: 'old' };
  const c = fixture('c@example.com');
  const setup = function (mode) {
    const t = loggedOut(null);
    seedLive(t.ctx, t.state, c);
    kiro.captureAccount(t.ctx, t.deps());
    delete t.state.kv[kiro.CLI_TOKEN_SVC]; // as kiro-cli leaves it: the registration stays
    setNames(t.ctx, 'a', OLD, '2026-10-01T00:00:00.000Z');
    setNames(t.ctx, 'b', undefined);
    setNames(t.ctx, 'c', NAMES, '2026-10-02T00:00:00.000Z');
    t.w.mode = mode;
    return t;
  };
  let t = setup(null);
  const r = kiro.switchAccount(t.ctx, 'b', t.deps());
  assert.deepStrictEqual([r.target, r.verified], ['b', true]);
  assert.strictEqual(t.state.kv[kiro.CLI_TOKEN_SVC], t.b.cliToken);
  assert.strictEqual(t.state.kv[kiro.CLI_REG_SVC], t.b.cliReg);

  // The saved login does not work: said so, held, and nothing of it stays in place.
  t = setup(dropped(kiro.CLI_TOKEN_SVC));
  assert.throws(
    () => kiro.switchAccount(t.ctx, 'b', t.deps()),
    (e) => e.code === 'KIRO_LOGIN_REFUSED' && e.rolledBack === true && /there is none now/.test(e.message),
  );
  assert.deepStrictEqual(t.state.kv, { [kiro.CLI_REG_SVC]: c.cliReg });
  assert.ok(kiro.loginFailed(t.ctx, 'b', T0 + 1));

  // Its own names go before those of another account.
  t = setup(null);
  setNames(t.ctx, 'b', NAMES);
  setNames(t.ctx, 'c', OLD);
  assert.strictEqual(kiro.switchAccount(t.ctx, 'b', t.deps()).verified, true);
});

test('FAB-3513: a login in place whose registration was removed before the switch does not stop it when it is saved', function () {
  const setup = function (over) {
    const t = refusing(() => NOT_IN);
    const live = renewed(t.b.cliToken, over || {});
    t.state.kv[kiro.CLI_TOKEN_SVC] = live; // b is in place, its registration ran out
    delete t.state.kv[kiro.CLI_REG_SVC];
    const writes = () => t.state.calls.filter((x) => x.args[0] === '-i' || x.args[0] === 'delete-generic-password');
    return Object.assign(t, { live: live, writes: writes });
  };
  // The token as it was saved, and one renewed since: that one is saved first.
  for (const over of [{}, { access_token: 'AT-b@example.com-2' }]) {
    const t = setup(over);
    assert.strictEqual(kiro.switchAccount(t.ctx, 'a', t.deps({ dryRun: true })).dryRun, true);
    assert.deepStrictEqual(t.writes(), []);
    const r = kiro.switchAccount(t.ctx, 'a', t.deps());
    assert.deepStrictEqual([r.target, r.verified, r.capturedOutgoing], ['a', true, 'b']);
    assert.strictEqual(t.state.kv[kiro.CLI_TOKEN_SVC], t.a.cliToken);
    assert.strictEqual(t.state.kv[kiro.CLI_REG_SVC], t.a.cliReg);
    assert.strictEqual(t.bToken(), t.live);
    assert.strictEqual(kiro.loadBundle(t.ctx, 'b').cli.registration, t.b.cliReg);
    assert.ok(kiro.loginFailed(t.ctx, 'b', T0 + 1), 'no automatic switch goes back to it');
  }
  // The saved login is refused as well: the one of before is back.
  let t = setup();
  const both = (cmd, args, input) =>
    cmd === '/fake/kiro-cli' ? dropped(kiro.CLI_REG_SVC)(t.state.kv) : t.state.run(cmd, args, input);
  assert.throws(
    () => kiro.switchAccount(t.ctx, 'a', t.deps({ run: both })),
    (e) => e.code === 'KIRO_LOGIN_REFUSED' && e.rolledBack === true && /previous login \(b\) is back/.test(e.message),
  );
  assert.strictEqual(t.state.kv[kiro.CLI_TOKEN_SVC], t.live);
  // It still answers: replaced, but not called refused.
  t = setup();
  t.w.mode = null;
  assert.strictEqual(kiro.switchAccount(t.ctx, 'a', t.deps()).verified, true);
  assert.strictEqual(kiro.loginFailed(t.ctx, 'b', T0 + 1), null);
  // Another login of the same account is in no saved copy: it is not replaced.
  t = setup({ access_token: 'AT-b@example.com-3', refresh_token: 'RT-b@example.com-3' });
  for (const dryRun of [true, false])
    assert.throws(() => kiro.switchAccount(t.ctx, 'a', t.deps({ dryRun: dryRun })), untouched);
  assert.deepStrictEqual(t.writes(), []);
  assert.strictEqual(t.state.kv[kiro.CLI_TOKEN_SVC], t.live);
});

test('FAB-3513: no answer about the login in place is no refusal of it, also when its registration was gone before', function () {
  const FAULT = { code: 1, stdout: '', stderr: 'error: dispatch failure: connection refused' };
  const REG = kiro.CLI_REG_SVC;
  for (const [name, mode, held, goneBefore] of [
    ['kiro-cli is not there', () => ({ code: 1, stdout: '', stderr: '', error: { code: 'ENOENT' } }), false, true],
    ['network fault', () => FAULT, false, true],
    ['ended by a signal', () => ({ code: 137, stdout: '', stderr: '' }), false, true],
    ['signed in, no e-mail shown', () => ({ code: 0, stdout: 'Logged in with Builder ID\n', stderr: '' }), false, true],
    ['kiro-cli says there is no login', () => NOT_IN, true, true],
    ['network fault, but the token was removed', (kv) => (delete kv[kiro.CLI_TOKEN_SVC], FAULT), true, true],
    ['network fault, but the registration was removed', (kv) => (delete kv[REG], FAULT), true, false],
  ]) {
    const t = refusing(mode);
    seedLive(t.ctx, t.state, t.b);
    if (goneBefore) delete t.state.kv[REG];
    const r = kiro.switchAccount(t.ctx, 'a', t.deps());
    assert.deepStrictEqual([r.target, r.verified, r.capturedOutgoing], ['a', true, 'b'], name);
    assert.strictEqual(!!kiro.loginFailed(t.ctx, 'b', T0 + 1), held, name);
    assert.strictEqual(t.bToken(), t.b.cliToken, name);
  }
});

test('FAB-3513: a login completed from its saved copy goes back to that copy, not to another account with its e-mail', function () {
  const t = refusing(null);
  const second = Object.assign({}, t.b, {
    cliToken: renewed(t.b.cliToken, { access_token: 'AT-b@example.com-L2', refresh_token: 'RT-b@example.com-L2' }),
    cliReg: renewed(t.b.cliReg, { client_id: 'CID-L2' }),
  });
  seedLive(t.ctx, t.state, second);
  kiro.captureAccount(t.ctx, t.deps({ name: 'work' }));
  delete t.state.kv[kiro.CLI_REG_SVC];
  const r = kiro.switchAccount(t.ctx, 'a', t.deps());
  assert.deepStrictEqual([r.target, r.verified, r.capturedOutgoing], ['a', true, 'work']);
  const saved = function (slug) {
    const cli = kiro.loadBundle(t.ctx, slug).cli;
    return [cli.token, cli.registration];
  };
  assert.deepStrictEqual(saved('b'), [t.b.cliToken, t.b.cliReg], 'the other login is not lost');
  assert.deepStrictEqual(saved('work'), [second.cliToken, second.cliReg]);
});

// The login in place renewed: a new access token and a new refresh token, the old one counts no more.
const rotated = (fx, n) =>
  renewed(fx.cliToken, { access_token: 'AT-' + fx.email + '-' + n, refresh_token: 'RT-' + fx.email + '-' + n });
const savedCli = (ctx, slug) => {
  const cli = kiro.loadBundle(ctx, slug).cli;
  return [cli.token, cli.registration];
};
// b saved as `b` and, with another login of the same e-mail, as `work`; `work` is in place.
function sameMailTwice() {
  const t = refusing(null);
  const work = Object.assign({}, t.b, {
    cliToken: rotated(t.b, 'L2'),
    cliReg: renewed(t.b.cliReg, { client_id: 'CID-L2' }),
  });
  seedLive(t.ctx, t.state, work);
  kiro.captureAccount(t.ctx, t.deps({ name: 'work' }));
  return Object.assign(t, { work: work });
}

test('FAB-3513: of two accounts with one e-mail the login in place is saved to the one that has it', function () {
  const t = sameMailTwice();
  const r = kiro.switchAccount(t.ctx, 'a', t.deps());
  assert.deepStrictEqual([r.target, r.verified, r.capturedOutgoing], ['a', true, 'work']);
  assert.deepStrictEqual(savedCli(t.ctx, 'b'), [t.b.cliToken, t.b.cliReg], 'the other login is not written over');
  assert.deepStrictEqual(savedCli(t.ctx, 'work'), [t.work.cliToken, t.work.cliReg]);
});

test('FAB-3513: a login that kiro-cli renews when a switch asks about it is saved to the account that had it', function () {
  for (const target of ['a', 'work', 'b']) {
    const t = sameMailTwice();
    t.state.kv[kiro.CLI_REG_SVC] = t.b.cliReg; // both signed in through one device registration
    kiro.captureAccount(t.ctx, t.deps({ name: 'work' }));
    const r = renewing(t, t.b);
    const done = kiro.switchAccount(t.ctx, target, t.deps({ run: r.run }));
    assert.deepStrictEqual([done.target, done.capturedOutgoing], [target, 'work']);
    assert.deepStrictEqual(savedCli(t.ctx, 'work'), [r.next, t.b.cliReg], target);
    if (target !== 'b') assert.deepStrictEqual(savedCli(t.ctx, 'b'), [t.b.cliToken, t.b.cliReg], target);
    if (target === 'work') assert.strictEqual(t.state.kv[kiro.CLI_TOKEN_SVC], r.next, 'never the older one');
  }
});

test('FAB-3513: another sign-in made while a switch asks is not taken for the login that was there', function () {
  const t = sameMailTwice();
  t.state.emailByToken.set('AT-b@example.com-new', t.b.email);
  const run = function (cmd, args, input) {
    if (cmd === '/fake/kiro-cli') {
      t.state.kv[kiro.CLI_TOKEN_SVC] = rotated(t.b, 'new');
      t.state.kv[kiro.CLI_REG_SVC] = renewed(t.b.cliReg, { client_id: 'CID-new' });
    }
    return t.state.run(cmd, args, input);
  };
  assert.throws(() => kiro.switchAccount(t.ctx, 'a', t.deps({ run: run })), { code: 'KIRO_NOT_SAVED' });
  assert.deepStrictEqual(savedCli(t.ctx, 'work'), [t.work.cliToken, t.work.cliReg]);
  assert.deepStrictEqual(savedCli(t.ctx, 'b'), [t.b.cliToken, t.b.cliReg]);
});

test('FAB-3513: a login that may be one of two accounts is written to neither, and the switch stops', function () {
  for (const target of ['a', 'b', 'work']) {
    const t = sameMailTwice();
    const live = rotated(t.b, 'L3'); // renewed before the switch: no copy has it
    t.state.kv[kiro.CLI_TOKEN_SVC] = live;
    // kiro-cli signs in through the device registration that is there, so that one says nothing
    if (target !== 'a') t.state.kv[kiro.CLI_REG_SVC] = t.b.cliReg;
    t.state.emailByToken.set('AT-b@example.com-L3', t.b.email);
    const reg = t.state.kv[kiro.CLI_REG_SVC];
    assert.throws(
      () => kiro.switchAccount(t.ctx, target, t.deps()),
      (e) => e.code === 'KIRO_NOT_SAVED' && /b, work/.test(e.message) && /kiro capture <name>/.test(e.message),
    );
    assert.deepStrictEqual(savedCli(t.ctx, 'b'), [t.b.cliToken, t.b.cliReg], target);
    assert.deepStrictEqual(savedCli(t.ctx, 'work'), [t.work.cliToken, t.work.cliReg], target);
    assert.deepStrictEqual([t.state.kv[kiro.CLI_TOKEN_SVC], t.state.kv[kiro.CLI_REG_SVC]], [live, reg]);
    // nor does an account that has only an IDE login make the choice easier
    fs.rmSync(path.join(kiro.accountDir(t.ctx, 'work'), 'cli-token.json'));
    assert.throws(() => kiro.switchAccount(t.ctx, 'a', t.deps()), { code: 'KIRO_NOT_SAVED' });
    // a capture without a name does not choose either; the person does
    assert.throws(() => kiro.captureAccount(t.ctx, t.deps()), { code: 'KIRO_WHICH_ACCOUNT' });
    assert.deepStrictEqual(savedCli(t.ctx, 'b'), [t.b.cliToken, t.b.cliReg], target);
    kiro.captureAccount(t.ctx, t.deps({ name: 'work' }));
    assert.strictEqual(kiro.switchAccount(t.ctx, 'a', t.deps()).capturedOutgoing, 'work');
  }
});

test('FAB-3513: a reading renews no copy with the login of another account that has the same e-mail', function () {
  const t = refusing(null);
  const deps = t.deps({ readKeychain: true });
  // signed in as the same e-mail at another sign-in page (a personal and a company account), not saved yet
  const other = renewed(rotated(t.b, 'org'), { start_url: 'https://other.awsapps.com/start' });
  t.state.kv[kiro.CLI_TOKEN_SVC] = other;
  t.state.kv[kiro.CLI_REG_SVC] = renewed(t.b.cliReg, { client_id: 'CID-org' });
  t.state.emailByToken.set('AT-b@example.com-org', t.b.email);
  assert.strictEqual(kiro.renewCopy(t.ctx, kiro.readCliRaw(t.ctx, deps), t.b.email, deps), null);
  assert.deepStrictEqual(savedCli(t.ctx, 'b'), [t.b.cliToken, t.b.cliReg]);
  // a switch would have to save it: it stops, and so does a capture that names no account
  assert.throws(() => kiro.switchAccount(t.ctx, 'a', deps), { code: 'KIRO_NOT_SAVED' });
  assert.throws(() => kiro.captureAccount(t.ctx, deps), { code: 'KIRO_WHICH_ACCOUNT' });
  assert.deepStrictEqual(savedCli(t.ctx, 'b'), [t.b.cliToken, t.b.cliReg]);
  // no page on one side only says no more than another page
  const noPage = JSON.parse(rotated(t.b, 'none'));
  delete noPage.start_url;
  t.state.emailByToken.set('AT-b@example.com-none', t.b.email);
  t.state.kv[kiro.CLI_TOKEN_SVC] = JSON.stringify(noPage);
  assert.strictEqual(kiro.renewCopy(t.ctx, kiro.readCliRaw(t.ctx, deps), t.b.email, deps), null);
  assert.deepStrictEqual(savedCli(t.ctx, 'b'), [t.b.cliToken, t.b.cliReg]);
  // saved under its own name, each of the two finds its own copy by its page
  t.state.kv[kiro.CLI_TOKEN_SVC] = other;
  kiro.captureAccount(t.ctx, Object.assign({}, deps, { name: 'org' }));
  const next = renewed(other, { access_token: 'AT-org-2', refresh_token: 'RT-org-2' });
  t.state.emailByToken.set('AT-org-2', t.b.email);
  t.state.kv[kiro.CLI_TOKEN_SVC] = next;
  t.state.kv[kiro.CLI_REG_SVC] = renewed(t.b.cliReg, { client_id: 'CID-org-2' });
  assert.strictEqual(kiro.renewCopy(t.ctx, kiro.readCliRaw(t.ctx, deps), t.b.email, deps), 'org');
  assert.deepStrictEqual(savedCli(t.ctx, 'b'), [t.b.cliToken, t.b.cliReg]);
  // the same page: the same account signed in again
  t.state.kv[kiro.CLI_TOKEN_SVC] = rotated(t.a, 'again');
  t.state.kv[kiro.CLI_REG_SVC] = renewed(t.a.cliReg, { client_id: 'CID-again' });
  assert.strictEqual(kiro.renewCopy(t.ctx, kiro.readCliRaw(t.ctx, deps), t.a.email, deps), 'a');
});

test('FAB-3513: a reading adds no CLI login to an account saved with its IDE login only', function () {
  const ctx = makeCtx();
  const state = fakeState();
  const a = fixture('a@example.com');
  seedLive(ctx, state, a);
  const deps = depsFor(state, { readKeychain: true });
  kiro.captureAccount(ctx, Object.assign({}, deps, { name: 'a', email: a.email, surfaces: ['ide'] }));
  assert.strictEqual(kiro.renewCopy(ctx, kiro.readCliRaw(ctx, deps), a.email, deps), null);
  assert.strictEqual(kiro.loadBundle(ctx, 'a').cli, null);
});

test('FAB-3513: saving only the IDE login of an account does not make its old item names the newest', function () {
  const t = loggedOut(null);
  const c = fixture('c@example.com');
  seedLive(t.ctx, t.state, c);
  kiro.captureAccount(t.ctx, t.deps());
  const OLD = { token: 'old', registration: 'old' };
  setNames(t.ctx, 'a', OLD, '2026-10-01T00:00:00.000Z');
  setNames(t.ctx, 'b', undefined);
  setNames(t.ctx, 'c', { token: 'owner', registration: 'owner' }, '2026-10-02T00:00:00.000Z');
  kiro.captureAccount(t.ctx, t.deps({ name: 'a', email: 'a@example.com', surfaces: ['ide'] })); // today
  delete t.state.kv[kiro.CLI_TOKEN_SVC];
  delete t.state.kv[kiro.CLI_REG_SVC];
  // the fake Keychain takes no other name than `owner`
  assert.strictEqual(kiro.switchAccount(t.ctx, 'b', t.deps()).verified, true);
});

// kiro-cli that renews the login in place when it is asked about it.
function renewing(t, fx) {
  const next = rotated(fx, 'new');
  const first = t.state.kv[kiro.CLI_TOKEN_SVC];
  t.state.emailByToken.set('AT-' + fx.email + '-new', fx.email);
  return {
    next: next,
    run: function (cmd, args, input) {
      if (cmd === '/fake/kiro-cli' && t.state.kv[kiro.CLI_TOKEN_SVC] === first) t.state.kv[kiro.CLI_TOKEN_SVC] = next;
      return t.state.run(cmd, args, input);
    },
  };
}

test('FAB-3513: a capture saves the login as it is after kiro-cli was asked, not the spent one of before', function () {
  const ctx = makeCtx();
  const state = fakeState();
  const a = fixture('a@example.com');
  seedLive(ctx, state, a);
  const r = renewing({ state: state }, a);
  kiro.captureAccount(ctx, depsFor(state, { run: r.run }));
  assert.deepStrictEqual(savedCli(ctx, 'a'), [r.next, a.cliReg]);
});

test('FAB-3513: a login saved under two names is renewed in both when a switch saves it', function () {
  const t = refusing(null); // a is in place and saved as `a`
  kiro.captureAccount(t.ctx, t.deps({ name: 'again' }));
  const r = renewing(t, t.a);
  kiro.switchAccount(
    t.ctx,
    'b',
    t.deps({ run: (c, a, i) => (t.state.kv[kiro.CLI_TOKEN_SVC] === t.a.cliToken ? r.run : t.state.run)(c, a, i) }),
  );
  assert.strictEqual(savedCli(t.ctx, 'a')[0], r.next);
  assert.strictEqual(savedCli(t.ctx, 'again')[0], r.next);
  assert.strictEqual(savedCli(t.ctx, 'b')[0], t.b.cliToken);
  // Of two accounts with one e-mail none has the login in place: neither gets it, nor does a second name.
  const v = sameMailTwice();
  const second = path.join(kiro.accountDir(v.ctx, 'c'));
  fs.cpSync(kiro.accountDir(v.ctx, 'b'), second, { recursive: true });
  v.state.kv[kiro.CLI_TOKEN_SVC] = rotated(v.b, 'L3');
  v.state.emailByToken.set('AT-b@example.com-L3', v.b.email);
  assert.throws(() => kiro.switchAccount(v.ctx, 'a', v.deps()), { code: 'KIRO_NOT_SAVED' });
  assert.deepStrictEqual([savedCli(v.ctx, 'b')[0], savedCli(v.ctx, 'c')[0]], [v.b.cliToken, v.b.cliToken]);
  // A person's capture of another login of the same account is that one name's alone.
  const u = refusing(null);
  kiro.captureAccount(u.ctx, u.deps({ name: 'again' }));
  u.state.kv[kiro.CLI_TOKEN_SVC] = rotated(u.a, 'other');
  u.state.emailByToken.set('AT-a@example.com-other', u.a.email);
  kiro.captureAccount(u.ctx, u.deps({ name: 'again' }));
  assert.strictEqual(savedCli(u.ctx, 'a')[0], u.a.cliToken);
});

test('FAB-3513: while a kiro-cli works, no second one is asked about its login', function () {
  const asked = (t) => t.state.calls.filter((c) => c.cmd === '/fake/kiro-cli').length;
  for (const name of ['kiro-cli', 'kiro-cli-chat']) {
    const t = refusing(null);
    const busy = (extra) =>
      t.deps(
        Object.assign(
          {
            running: undefined,
            run: (cmd, args, input) =>
              cmd === '/usr/bin/pgrep' && args[1] === name
                ? { code: 0, stdout: '1\n', stderr: '' }
                : t.state.run(cmd, args, input),
          },
          extra,
        ),
      );
    const n = asked(t);
    assert.throws(() => kiro.switchAccount(t.ctx, 'b', busy()), { code: 'KIRO_RUNNING' }, name);
    assert.strictEqual(kiro.status(t.ctx, busy({ readKeychain: true })).live.email, 'a@example.com', name);
    assert.strictEqual(asked(t), n, name);
    // Ten minutes past its end nobody has renewed it: the one that runs does not use it.
    const late = busy({ readKeychain: true, now: () => '2026-11-01T00:10:00.000Z' });
    assert.strictEqual(kiro.status(t.ctx, late).live.email, 'a@example.com', name);
    assert.strictEqual(asked(t), n + 1, name);
  }
});

test('FAB-3513: a refused login in place that is in no saved copy does not stop the switch to a good one', function () {
  const t = refusing(dropped(kiro.CLI_TOKEN_SVC));
  t.state.kv[kiro.CLI_TOKEN_SVC] = rotated(t.b, 'L9'); // renewed since it was saved, then refused
  t.state.kv[kiro.CLI_REG_SVC] = t.b.cliReg;
  const r = kiro.switchAccount(t.ctx, 'a', t.deps());
  assert.deepStrictEqual([r.target, r.verified], ['a', true]);
  assert.strictEqual(t.state.kv[kiro.CLI_TOKEN_SVC], t.a.cliToken);
  assert.strictEqual(t.bToken(), t.b.cliToken);
});

test('FAB-3513: with no login in place the switch still stops without usable saved names, or when a login appears', function () {
  for (const names of [undefined, null, { token: 'owner' }, { token: 'owner\nx', registration: 'owner' }]) {
    const t = loggedOut(null);
    for (const slug of ['a', 'b'])
      assert.deepStrictEqual(setNames(t.ctx, slug, names), { token: 'owner', registration: 'owner' });
    for (const dryRun of [true, false])
      assert.throws(
        () => kiro.switchAccount(t.ctx, 'b', t.deps({ dryRun: dryRun })),
        /no Keychain item kirocli:odic:token to replace/,
        'dry run: ' + dryRun,
      );
    assert.deepStrictEqual(t.writes(), []);
  }
  // A person signs in after the switch looked: that login is in no saved copy, so it is not replaced.
  const t = loggedOut(null);
  const c = fixture('c@example.com');
  const run = function (cmd, args, input) {
    if (args[0] === 'find-generic-password' && !args.includes('-w')) t.state.kv[kiro.CLI_TOKEN_SVC] = c.cliToken;
    return t.state.run(cmd, args, input);
  };
  assert.throws(() => kiro.switchAccount(t.ctx, 'b', t.deps({ run: run })), /a Kiro login appeared/);
  assert.deepStrictEqual(t.writes(), []);
  assert.strictEqual(t.state.kv[kiro.CLI_TOKEN_SVC], c.cliToken);
});

test('switch: a failed look for the login in place is not "none there": one that appeared is not overwritten', function () {
  for (const [answer, code] of [
    [{ code: 36, stdout: '', stderr: 'User interaction is not allowed.' }, 'KIRO_UNREADABLE'],
    [{ code: 1, stdout: '', stderr: '', error: { code: 'EAGAIN' } }, 'KIRO_UNREADABLE'],
    [{ code: 1, stdout: '', stderr: '', timedOut: true }, 'KIRO_HELD'],
  ]) {
    const t = loggedOut(null);
    const c = fixture('c@example.com');
    let looks = 0;
    const run = function (cmd, args, input) {
      const look = args[0] === 'find-generic-password' && !args.includes('-w') && args.includes(kiro.CLI_TOKEN_SVC);
      if (!look) return t.state.run(cmd, args, input);
      looks++;
      t.state.kv[kiro.CLI_TOKEN_SVC] = c.cliToken;
      return answer;
    };
    assert.throws(
      () => kiro.switchAccount(t.ctx, 'b', t.deps({ run: run })),
      function (e) {
        assert.strictEqual(e.code, code);
        // the IDE login was put aside before this look: the error says so and names the copy
        assert.match(e.message, /the login in place was not changed/);
        assert.ok(e.message.endsWith(' is kept in ' + e.kept), e.message);
        assert.ok(fs.existsSync(path.join(e.kept, 'ide-token.json')));
        return true;
      },
    );
    assert.strictEqual(looks, 1);
    assert.deepStrictEqual(t.writes(), []);
    assert.strictEqual(t.state.kv[kiro.CLI_TOKEN_SVC], c.cliToken);
  }
});

test('switch: with no login before, a registration that is not as it was is not called rolled back', function () {
  const REG = kiro.CLI_REG_SVC;
  const OK = { code: 0, stdout: '', stderr: '' };
  const REFUSED = { code: 36, stdout: '', stderr: '' };
  for (const [name, left, fault] of [
    ['none before, still there', false, (_t, args) => args[0] === 'delete-generic-password' && OK],
    ['one before, not put back', true, (_t, args, input) => args[0] === '-i' && input.includes('CID-a@') && OK],
    [
      'one before, the read-back is refused',
      true,
      (t, args) => args.includes('-w') && t.state.kv[REG] === t.a.cliReg && REFUSED,
    ],
  ]) {
    const t = loggedOut(dropped(kiro.CLI_TOKEN_SVC));
    if (left) t.state.kv[REG] = t.a.cliReg;
    const real = t.deps().run;
    let written = false; // the fault starts once the registration of b is in place
    const run = function (cmd, args, input) {
      const bad = written && (args.includes(REG) || args[0] === '-i') && fault(t, args, input);
      if (bad) return bad;
      const r = real(cmd, args, input);
      if (t.state.kv[REG] === t.b.cliReg) written = true;
      return r;
    };
    assert.throws(
      () => kiro.switchAccount(t.ctx, 'b', t.deps({ run: run })),
      (e) =>
        e.rolledBack === false &&
        /Rollback was incomplete: CLI: the device registration is not as it was/.test(e.message) &&
        !/there is none now/.test(e.message),
      name,
    );
  }
});

test('switch: a registration left without its token goes back under its own account name', function () {
  const REG = kiro.CLI_REG_SVC;
  const setup = function (own) {
    const t = loggedOut(dropped(kiro.CLI_TOKEN_SVC));
    t.state.kv[REG] = t.a.cliReg;
    const real = t.deps().run;
    const names = []; // the account name of every registration written
    const run = function (cmd, args, input) {
      if (args[0] === 'find-generic-password' && !args.includes('-w') && args.includes(REG) && REG in t.state.kv)
        return { code: 0, stdout: '    "acct"<blob>="' + own + '"\n', stderr: '' };
      if (args[0] !== '-i' || !input.includes(REG)) return real(cmd, args, input);
      names.push(/ -a "([^"]+)"/.exec(input)[1]);
      return real(cmd, args, input.replace(/ -a "[^"]+"/, ' -a "owner"')); // the only name the fake takes
    };
    return Object.assign(t, { names: names, go: () => kiro.switchAccount(t.ctx, 'b', t.deps({ run: run })) });
  };
  let t = setup('left-owner');
  assert.throws(t.go, (e) => e.code === 'KIRO_LOGIN_REFUSED' && e.rolledBack === true);
  assert.deepStrictEqual(t.names, ['owner', 'left-owner']);
  assert.deepStrictEqual(t.state.kv, { [REG]: t.a.cliReg });
  // Its own name counts for the length of the line, before anything is deleted.
  t = setup('o'.repeat(3850));
  assert.throws(t.go, { code: 'KIRO_TOO_LONG' });
  assert.deepStrictEqual(t.writes(), []);
});

test('FAB-3513: the automatic switch leaves a refused Kiro login alone and takes the next account', async function () {
  const t = refusing(dropped(kiro.CLI_TOKEN_SVC));
  const c = fixture('c@example.com');
  seedLive(t.ctx, t.state, c);
  kiro.captureAccount(t.ctx, t.deps());
  seedLive(t.ctx, t.state, t.a);
  const pass = function (nowMs) {
    const deps = t.deps();
    delete deps.now; // the hold goes by the clock of the pass
    const rows = [
      { tool: 'kiro', pool: 'monthly', used: 100, ageSeconds: 60, resetsAt: new Date(nowMs + 48 * HOUR).toISOString() },
    ];
    return toolswitch.tick(t.ctx, { tools: ['kiro'], nowMs, rows, allowKeychainPrompt: true, kiro: deps });
  };
  const [r1] = await pass(T0);
  assert.strictEqual(r1.state, 'error', r1.reason);
  assert.match(r1.reason, /^the saved Kiro login of b was refused .* The previous login \(a\) is back\./);
  assert.strictEqual(t.state.kv[kiro.CLI_TOKEN_SVC], t.a.cliToken);
  assert.ok(kiro.loginFailed(t.ctx, 'b', T0 + 1));
  const [r2] = await pass(T0 + 10 * 60 * 1000);
  assert.deepStrictEqual([r2.state, r2.from, r2.to], ['switched', 'a', 'c'], r2.reason);
  assert.strictEqual(t.state.calls.filter((x) => x.args[0] === '-i' && x.input.includes('AT-b@')).length, 1);
});

// ---- a login takes the place of a saved one only when it is known whose it is ----

const fileOf = (ctx, slug, name) => path.join(kiro.accountDir(ctx, slug), name);
const textOf = (ctx, slug, name) => {
  try {
    return fs.readFileSync(fileOf(ctx, slug, name), 'utf8');
  } catch {
    return null;
  }
};
const cliFiles = (ctx, slug) => ['cli-token.json', 'cli-registration.json'].map((n) => textOf(ctx, slug, n));

test('FAB-3513: an account whose record cannot be read may be the one: no other gets the login', function () {
  const broken = {
    'half of it': (f) => fs.writeFileSync(f, fs.readFileSync(f, 'utf8').slice(0, 40)),
    'it is gone': (f) => fs.rmSync(f),
    'it has no name': (f) => fs.writeFileSync(f, '{}'),
  };
  for (const how of Object.keys(broken)) {
    // The login in place has been renewed: no copy has it.
    const t = sameMailTwice();
    broken[how](fileOf(t.ctx, 'work', 'meta.json'));
    t.state.kv[kiro.CLI_TOKEN_SVC] = rotated(t.b, 'L3');
    t.state.emailByToken.set('AT-b@example.com-L3', t.b.email);
    const same = () => {
      assert.deepStrictEqual(cliFiles(t.ctx, 'b'), [t.b.cliToken, t.b.cliReg], how);
      assert.deepStrictEqual(cliFiles(t.ctx, 'work'), [t.work.cliToken, t.work.cliReg], how);
    };
    const said = (code) => (e) => e.code === code && e.message.includes(fileOf(t.ctx, 'work', 'meta.json'));
    assert.throws(() => kiro.switchAccount(t.ctx, 'a', t.deps()), said('KIRO_NOT_SAVED'), how);
    assert.throws(() => kiro.captureAccount(t.ctx, t.deps()), said('KIRO_WHICH_ACCOUNT'), how);
    assert.throws(() => kiro.captureAccount(t.ctx, t.deps({ name: 'work' })), said('KIRO_UNREADABLE'), how);
    const deps = t.deps({ readKeychain: true });
    assert.strictEqual(kiro.renewCopy(t.ctx, kiro.readCliRaw(t.ctx, deps), t.b.email, deps), null, how);
    same();
    // Another name is the way out, and the switch then knows the login.
    kiro.captureAccount(t.ctx, t.deps({ name: 'work2' }));
    assert.strictEqual(kiro.switchAccount(t.ctx, 'a', t.deps()).capturedOutgoing, 'work2');
    same();

    // The login in place is the one in that folder: it is known, and saving it makes the record again.
    const u = sameMailTwice();
    broken[how](fileOf(u.ctx, 'work', 'meta.json'));
    assert.strictEqual(kiro.switchAccount(u.ctx, 'a', u.deps()).capturedOutgoing, 'work', how);
    assert.deepStrictEqual(savedCli(u.ctx, 'work'), [u.work.cliToken, u.work.cliReg], how);
    assert.deepStrictEqual(savedCli(u.ctx, 'b'), [u.b.cliToken, u.b.cliReg], how);
    assert.strictEqual(kiro.listAccounts(u.ctx).find((x) => x.name === 'work').email, u.b.email);
  }
});

test('FAB-3513: a saved login that cannot be read says nothing of its sign-in page', function () {
  const t = refusing(null);
  fs.writeFileSync(fileOf(t.ctx, 'b', 'cli-token.json'), t.b.cliToken.slice(0, 60));
  const other = renewed(rotated(t.b, 'org'), { start_url: 'https://other.awsapps.com/start' });
  t.state.kv[kiro.CLI_TOKEN_SVC] = other;
  t.state.kv[kiro.CLI_REG_SVC] = renewed(t.b.cliReg, { client_id: 'CID-org' });
  t.state.emailByToken.set('AT-b@example.com-org', t.b.email);
  const before = cliFiles(t.ctx, 'b');
  const deps = t.deps({ readKeychain: true });
  assert.throws(() => kiro.switchAccount(t.ctx, 'a', deps), { code: 'KIRO_NOT_SAVED' });
  assert.throws(() => kiro.captureAccount(t.ctx, deps), { code: 'KIRO_WHICH_ACCOUNT' });
  assert.strictEqual(kiro.renewCopy(t.ctx, kiro.readCliRaw(t.ctx, deps), t.b.email, deps), null);
  assert.deepStrictEqual(cliFiles(t.ctx, 'b'), before);
  // The person says that it is this one: it is saved, and what was there stays next to it.
  kiro.captureAccount(t.ctx, Object.assign({}, deps, { name: 'b' }));
  assert.strictEqual(savedCli(t.ctx, 'b')[0], other);
  assert.deepStrictEqual(keptTexts(t.ctx, 'b', 'kiro-cli'), before);
});

test('FAB-3513: a folder whose record cannot be read is no free name for somebody else', function () {
  const ctx = makeCtx();
  const state = fakeState();
  const gmail = fixture('jane@gmail.com');
  seedLive(ctx, state, gmail);
  kiro.captureAccount(ctx, depsFor(state));
  fs.writeFileSync(fileOf(ctx, 'jane', 'meta.json'), '{"name": "ja');
  seedLive(ctx, state, fixture('jane@hotmail.com'));
  assert.throws(() => kiro.captureAccount(ctx, depsFor(state)), { code: 'KIRO_WHICH_ACCOUNT' });
  assert.throws(() => kiro.captureAccount(ctx, depsFor(state, { surfaces: ['ide'] })), { code: 'KIRO_WHICH_ACCOUNT' });
  for (const surfaces of [['cli', 'ide'], ['cli'], ['ide']])
    assert.throws(() => kiro.captureAccount(ctx, depsFor(state, { name: 'jane', surfaces: surfaces })), {
      code: 'KIRO_UNREADABLE',
    });
  assert.deepStrictEqual(cliFiles(ctx, 'jane'), [gmail.cliToken, gmail.cliReg]);
  assert.strictEqual(textOf(ctx, 'jane', 'ide-token.json'), gmail.ideToken);
  // a folder without a login holds nothing to lose
  ['cli', 'ide'].forEach((kind) => fs.rmSync(fileOf(ctx, 'jane', kind + '-token.json')));
  assert.strictEqual(kiro.captureAccount(ctx, depsFor(state)).slug, 'jane');
});

test('FAB-3513: a login that kiro-cli removes when it is asked about it is not saved over the copy', function () {
  const t = refusing((kv) => {
    delete kv[kiro.CLI_TOKEN_SVC];
    return NOT_IN;
  });
  t.state.kv[kiro.CLI_TOKEN_SVC] = rotated(t.b, 'dead');
  assert.throws(
    () => kiro.captureAccount(t.ctx, t.deps({ name: 'b' })),
    (e) => e.code === 'KIRO_NO_CLI' && /removed it/.test(e.message),
  );
  assert.deepStrictEqual(savedCli(t.ctx, 'b'), [t.b.cliToken, t.b.cliReg]);
});

test('FAB-3513: what a login takes the place of is kept', function () {
  const t = refusing(null);
  const kept = (part) => keptTexts(t.ctx, 'b', 'kiro-' + part).filter((x) => /cess_?token/i.test(x));
  // the same one, renewed while it was asked about
  seedLive(t.ctx, t.state, t.b);
  const r = renewing(t, t.b);
  kiro.captureAccount(t.ctx, t.deps({ name: 'b', run: r.run }));
  assert.deepStrictEqual([savedCli(t.ctx, 'b')[0], kept('cli'), kept('ide')], [r.next, [t.b.cliToken], []]);
  // the same person signed in again, or somebody else with that name: nobody can tell
  t.state.kv[kiro.CLI_TOKEN_SVC] = rotated(t.b, 'again');
  t.state.emailByToken.set('AT-b@example.com-again', t.b.email);
  t.state.kv[kiro.CLI_REG_SVC] = renewed(t.b.cliReg, { client_id: 'CID-again' });
  kiro.captureAccount(t.ctx, t.deps({ name: 'b' }));
  assert.deepStrictEqual([savedCli(t.ctx, 'b')[0], kept('cli')], [rotated(t.b, 'again'), [t.b.cliToken, r.next]]);
  // another IDE login beside it
  fs.writeFileSync(kiro.ideTokenPath(t.ctx), renewed(t.b.ideToken, { refreshToken: 'IDE-RT-again' }));
  kiro.captureAccount(t.ctx, t.deps({ name: 'b' }));
  assert.deepStrictEqual(kept('ide'), [t.b.ideToken]);
  // an old capture brought over it by hand
  t.state.kv['keyflip:surface:kiro:b:token'] = rotated(t.b, 'legacy');
  t.state.kv['keyflip:surface:kiro:b:device-registration'] = t.b.cliReg;
  const r2 = kiro.importLegacy(t.ctx, ['b'], t.deps({ force: true }));
  assert.deepStrictEqual(r2.skipped, []);
  assert.deepStrictEqual(
    [savedCli(t.ctx, 'b')[0], kept('cli').includes(rotated(t.b, 'again'))],
    [rotated(t.b, 'legacy'), true],
  );
  // and the answer says where
  assert.deepStrictEqual(
    r2.imported[0].kept.map((d) => fs.readFileSync(path.join(d, 'cli-token.json'), 'utf8')),
    [rotated(t.b, 'again')],
  );
});

test('FAB-3513: an IDE login saved alone goes to the account that has it, and to none when that is not clear', function () {
  const t = sameMailTwice(); // `b` and `work` have one e-mail and one IDE login
  const ide = renewed(t.b.ideToken, { accessToken: 'IDE-AT-L2', refreshToken: 'IDE-RT-L2' });
  fs.writeFileSync(fileOf(t.ctx, 'work', 'ide-token.json'), ide);
  fs.writeFileSync(kiro.ideTokenPath(t.ctx), ide);
  assert.strictEqual(kiro.captureAccount(t.ctx, t.deps({ surfaces: ['ide'] })).slug, 'work');
  fs.writeFileSync(kiro.ideTokenPath(t.ctx), renewed(ide, { refreshToken: 'IDE-RT-L3' }));
  assert.throws(() => kiro.captureAccount(t.ctx, t.deps({ surfaces: ['ide'] })), { code: 'KIRO_WHICH_ACCOUNT' });
  assert.deepStrictEqual(
    ['b', 'work'].map((n) => textOf(t.ctx, n, 'ide-token.json')),
    [t.b.ideToken, ide],
  );
});

test('FAB-3513: a sign-in made while a switch checks itself is not saved as the account it switched to', function () {
  const t = refusing(null);
  t.state.emailByToken.set('AT-b@example.com-new', t.b.email);
  const run = function (cmd, args, input) {
    const isB = String(t.state.kv[kiro.CLI_TOKEN_SVC]).includes('AT-b@');
    if (cmd === '/fake/kiro-cli' && isB) {
      t.state.kv[kiro.CLI_TOKEN_SVC] = rotated(t.b, 'new');
      t.state.kv[kiro.CLI_REG_SVC] = renewed(t.b.cliReg, { client_id: 'CID-new' });
    }
    return t.state.run(cmd, args, input);
  };
  const r = kiro.switchAccount(t.ctx, 'b', t.deps({ run: run }));
  assert.deepStrictEqual([r.target, r.refreshed], ['b', false]);
  assert.deepStrictEqual(savedCli(t.ctx, 'b'), [t.b.cliToken, t.b.cliReg]);
});

// Every file that a save goes by, in each state in which it says nothing: it is gone, it is damaged, nobody may read it.
// `denied`: a file, or a folder with all that is in it.
function denying(denied, fn) {
  const names = ['readFileSync', 'readdirSync'];
  const real = names.map((n) => fs[n]);
  names.forEach(function (n, i) {
    fs[n] = function (p, ...rest) {
      if (denied && (String(p) + path.sep).startsWith(denied + path.sep))
        throw Object.assign(new Error('no'), { code: 'EACCES' });
      return real[i](p, ...rest);
    };
  });
  try {
    return fn();
  } finally {
    names.forEach((n, i) => (fs[n] = real[i]));
  }
}
const STATES = {
  gone: (f) => fs.rmSync(f, { recursive: true }),
  empty: (f) => fs.writeFileSync(f, ''),
  half: (f) => fs.writeFileSync(f, fs.readFileSync(f, 'utf8').slice(0, 40)),
  denied: (f) => f,
};
// Is this text still in a file of that account, under any name?
const keeps = (ctx, slug, text) =>
  fs.readdirSync(kiro.accountDir(ctx, slug)).some((n) => fs.readFileSync(fileOf(ctx, slug, n), 'utf8') === text) ||
  ['kiro-cli', 'kiro-ide'].some((kind) => keptTexts(ctx, slug, kind).includes(text));

test('FAB-3513: no file that is gone, damaged or not to be read costs an account its saved login', function () {
  const files = ['meta.json', 'cli-token.json', 'cli-registration.json', 'ide-token.json', 'ide-registration.json'];
  // What is in place: the login of `b` renewed, another one of the same person, somebody else's; the IDE login likewise.
  const page = { start_url: 'https://other.awsapps.com/start' };
  const inPlace = {
    renewed: (t) => [rotated(t.b, 'L3'), t.b.cliReg, t.b.ideToken],
    'another page': (t) => [
      renewed(rotated(t.b, 'org'), page),
      renewed(t.b.cliReg, { client_id: 'CID-org' }),
      renewed(t.b.ideToken, { accessToken: 'IDE-AT-org', refreshToken: 'IDE-RT-org' }),
    ],
  };
  const legacy = 'keyflip:surface:kiro:b:';
  const doing = {
    switch: (t, deps) => kiro.switchAccount(t.ctx, 'a', deps()),
    'capture without a name': (t, deps) => kiro.captureAccount(t.ctx, deps()),
    'capture of the CLI login': (t, deps) => kiro.captureAccount(t.ctx, deps({ surfaces: ['cli'] })),
    'capture of the IDE login': (t, deps) => kiro.captureAccount(t.ctx, deps({ surfaces: ['ide'] })),
    'capture as b': (t, deps) => kiro.captureAccount(t.ctx, deps({ name: 'b' })),
    'capture as b, IDE': (t, deps) => kiro.captureAccount(t.ctx, deps({ name: 'b', surfaces: ['ide'] })),
    'read of the quota': (t, deps) =>
      kiro.renewCopy(t.ctx, kiro.readCliRaw(t.ctx, deps()), t.b.email, deps({ readKeychain: true })),
    import: function (t, deps) {
      t.state.kv[legacy + 'token'] = rotated(t.b, 'legacy');
      t.state.kv[legacy + 'device-registration'] = t.b.cliReg;
      t.state.kv['keyflip:surface:kiro-ide:b:token'] = renewed(t.b.ideToken, { refreshToken: 'IDE-RT-legacy' });
      t.state.kv['keyflip:surface:kiro-ide:b:device-registration'] = t.b.ideReg;
      kiro.importLegacy(t.ctx, ['b'], deps({ force: true }));
    },
  };
  let tried = 0;
  for (const [l, live] of Object.entries(inPlace))
    for (const [d, act] of Object.entries(doing))
      for (const slug of ['b', 'work'])
        for (const f of files.concat('.'))
          for (const [s, make] of Object.entries(STATES)) {
            if (f === '.' && s !== 'denied') continue;
            const t = sameMailTwice();
            // `work` has a login of its own, next to that of `b`, for the IDE too.
            fs.writeFileSync(fileOf(t.ctx, 'work', 'ide-token.json'), renewed(t.b.ideToken, { refreshToken: 'IDE-W' }));
            fs.writeFileSync(fileOf(t.ctx, 'work', 'ide-registration.json'), t.b.ideReg);
            const had = ['b', 'work'].flatMap((n) =>
              ['cli-token.json', 'ide-token.json'].map((x) => [n, x, textOf(t.ctx, n, x)]),
            );
            const [token, reg, ide] = live(t);
            t.state.kv[kiro.CLI_TOKEN_SVC] = token;
            t.state.kv[kiro.CLI_REG_SVC] = reg;
            t.state.emailByToken.set(JSON.parse(token).access_token, t.b.email);
            fs.writeFileSync(kiro.ideTokenPath(t.ctx), ide);
            const file = path.join(kiro.accountDir(t.ctx, slug), f);
            if (s !== 'denied') make(file);
            try {
              denying(s === 'denied' ? path.resolve(file) : null, () => act(t, t.deps));
            } catch (e) {
              assert.match(String(e.code), /^KIRO_/, e.stack);
            }
            const what = [slug + '/' + f, s, l, d].join(', ');
            tried++;
            for (const [n, x, text] of had) {
              if (n === slug && x === f && s !== 'denied') continue; // the state itself took it away
              const same = n === 'b' && l === 'renewed' && x === 'cli-token.json';
              // The same login, renewed: only the newest counts.
              const newer = same && [textOf(t.ctx, n, x)].some((v) => v === rotated(t.b, 'L3'));
              assert.ok(keeps(t.ctx, n, text) || newer, what + ': ' + n + '/' + x);
            }
          }
  assert.ok(tried > 600, String(tried));
});

test('FAB-3513: a saved login that may not be read is never written over, and the message names it', function () {
  const other = (t) => {
    t.state.kv[kiro.CLI_TOKEN_SVC] = rotated(t.b, 'again');
    t.state.kv[kiro.CLI_REG_SVC] = renewed(t.b.cliReg, { client_id: 'CID-again' });
    t.state.emailByToken.set('AT-b@example.com-again', t.b.email);
    fs.writeFileSync(kiro.ideTokenPath(t.ctx), renewed(t.b.ideToken, { refreshToken: 'IDE-RT-again' }));
  };
  const all = ['cli-token.json', 'cli-registration.json', 'ide-token.json', 'ide-registration.json'];
  for (const f of all) {
    const t = refusing(null);
    other(t);
    const before = all.concat('meta.json').map((n) => textOf(t.ctx, 'b', n));
    const file = fileOf(t.ctx, 'b', f);
    denying(file, function () {
      assert.throws(
        () => kiro.captureAccount(t.ctx, t.deps({ name: 'b' })),
        (e) => e.code === 'KIRO_UNREADABLE' && e.message.includes(file + ' is there and cannot be read (EACCES)'),
        f,
      );
      const kind = f.startsWith('ide') ? 'kiro-ide' : 'kiro';
      const svc = 'keyflip:surface:' + kind + ':b:';
      t.state.kv[svc + 'token'] = kind === 'kiro' ? rotated(t.b, 'old') : renewed(t.a.ideToken, { refreshToken: 'L' });
      t.state.kv[svc + 'device-registration'] = kind === 'kiro' ? t.b.cliReg : t.a.ideReg;
      const r = kiro.importLegacy(t.ctx, ['b'], t.deps({ force: true }));
      assert.ok(r.skipped[0].reason.includes(file + ' is there and cannot be read (EACCES)'), f);
    });
    assert.deepStrictEqual(
      all.concat('meta.json').map((n) => textOf(t.ctx, 'b', n)),
      before,
      f + ': nothing was written, the other login included',
    );
    assert.deepStrictEqual(keptTexts(t.ctx, 'b', f.startsWith('ide') ? 'kiro-ide' : 'kiro-cli'), [], f);
  }
});

// One read of the records that fails once, at any place in the command: whoever is asked again answers, so the first
// answer must not have settled whose the login is.
test('FAB-3513: a single failed read never gives an account the login or the e-mail of another', function () {
  const asOther = { name: 'other' };
  const doing = {
    capture: (ctx, deps) => kiro.captureAccount(ctx, deps()),
    'capture of the CLI login': (ctx, deps) => kiro.captureAccount(ctx, deps({ surfaces: ['cli'] })),
    'capture of the IDE login': (ctx, deps) => kiro.captureAccount(ctx, deps({ surfaces: ['ide'] })),
    'capture as other': (ctx, deps) => kiro.captureAccount(ctx, deps(asOther)),
    switch: (ctx, deps) => kiro.switchAccount(ctx, 'other', deps()),
    'read of the quota': (ctx, deps) =>
      kiro.renewCopy(ctx, kiro.readCliRaw(ctx, deps()), 'live@two.example', deps({ readKeychain: true })),
  };
  const real = {};
  const reads = ['readFileSync', 'readdirSync', 'lstatSync', 'statSync'];
  reads.forEach((m) => (real[m] = fs[m]));
  let tried = 0;
  // In place: the CLI login of live@two.example, saved nowhere, and the IDE login of live@one.example, saved as `live`.
  for (const [d, act] of Object.entries(doing))
    for (let at = 1, hit = true; hit; at++) {
      const ctx = makeCtx();
      const state = fakeState();
      const [one, two, other] = ['live@one.example', 'live@two.example', 'other@one.example'].map((m) => fixture(m));
      for (const [name, fx] of [
        ['other', other],
        ['live', one],
      ]) {
        seedLive(ctx, state, fx);
        kiro.captureAccount(ctx, depsFor(state, { name: name, surfaces: ['cli'] }));
        kiro.captureAccount(ctx, depsFor(state, { name: name, surfaces: ['ide'] }));
      }
      state.kv[kiro.CLI_TOKEN_SVC] = two.cliToken;
      state.kv[kiro.CLI_REG_SVC] = two.cliReg;
      state.emailByToken.set(JSON.parse(two.cliToken).access_token, two.email);
      const root = path.dirname(kiro.accountDir(ctx, 'live'));
      let n = 0;
      hit = false;
      reads.forEach(function (m) {
        fs[m] = function (p, ...rest) {
          if (String(p).startsWith(root) && ++n === at) {
            hit = true;
            throw Object.assign(new Error('EMFILE: too many open files'), { code: 'EMFILE' });
          }
          return real[m].call(fs, p, ...rest);
        };
      });
      try {
        act(ctx, (extra) => depsFor(state, extra));
      } catch (e) {
        assert.match(String(e.code), /^(KIRO_|EMFILE)/, e.stack);
      } finally {
        reads.forEach((m) => (fs[m] = real[m]));
      }
      const what = d + ', read ' + at;
      tried++;
      const saved = (name, f) => fs.readFileSync(path.join(root, name, f), 'utf8');
      assert.strictEqual(saved('live', 'cli-token.json'), one.cliToken, what);
      assert.strictEqual(saved('live', 'ide-token.json'), one.ideToken, what);
      assert.strictEqual(saved('other', 'ide-token.json'), other.ideToken, what);
      assert.strictEqual(saved('other', 'cli-token.json'), other.cliToken, what);
      kiro.listAccounts(ctx).forEach(function (a) {
        const mail = { live: one.email, other: other.email }[a.name] || two.email;
        assert.strictEqual(a.email, mail, what);
        if (mail === two.email) assert.strictEqual(a.ide, null, what);
      });
      fs.rmSync(ctx.home, { recursive: true, force: true });
    }
  assert.ok(tried > 60, String(tried));
});

test('FAB-3513: a live IDE login that cannot be read is not taken for none', function () {
  const t = refusing(null);
  const file = kiro.ideTokenPath(t.ctx);
  const there = fs.readFileSync(file, 'utf8');
  denying(file, function () {
    assert.throws(
      () => kiro.switchAccount(t.ctx, 'b', t.deps()),
      (e) => e.code === 'KIRO_NOT_SAVED' && e.message.includes(file + ' cannot be read (EACCES)'),
    );
    assert.throws(() => kiro.captureAccount(t.ctx, t.deps({ surfaces: ['ide'], require: ['ide'] })), {
      code: 'KIRO_NO_IDE',
    });
  });
  assert.strictEqual(fs.readFileSync(file, 'utf8'), there);
  // Neither is the registration that the switch would write over: it could not be put back.
  const reg = path.join(path.dirname(file), t.b.hash + '.json');
  fs.writeFileSync(reg, t.b.ideReg);
  denying(reg, () => assert.throws(() => kiro.switchAccount(t.ctx, 'b', t.deps()), { code: 'KIRO_UNREADABLE' }));
  assert.strictEqual(fs.readFileSync(file, 'utf8'), there);
});

test('FAB-3513: an old IDE capture brought over a saved login by hand leaves that one next to it', function () {
  const t = refusing(null);
  t.state.kv['keyflip:surface:kiro-ide:b:token'] = renewed(t.b.ideToken, { refreshToken: 'IDE-RT-legacy' });
  t.state.kv['keyflip:surface:kiro-ide:b:device-registration'] = t.b.ideReg;
  assert.deepStrictEqual(kiro.importLegacy(t.ctx, ['b'], t.deps({ force: true })).skipped, []);
  assert.deepStrictEqual(keptTexts(t.ctx, 'b', 'kiro-ide'), [t.b.ideToken, t.b.ideReg]);
});

test('FAB-3513: a folder that cannot be listed, or whose record names a login that is not there, may be the owner', function () {
  const t = sameMailTwice();
  t.state.kv[kiro.CLI_TOKEN_SVC] = rotated(t.b, 'L3');
  t.state.emailByToken.set('AT-b@example.com-L3', t.b.email);
  const which = { code: 'KIRO_WHICH_ACCOUNT' };
  denying(kiro.accountDir(t.ctx, 'work'), () => assert.throws(() => kiro.captureAccount(t.ctx, t.deps()), which));
  denying(kiro.surfaceRoot(t.ctx), () => assert.throws(() => kiro.captureAccount(t.ctx, t.deps())));
  assert.deepStrictEqual(cliFiles(t.ctx, 'b'), [t.b.cliToken, t.b.cliReg]);
  const u = refusing(null);
  u.state.kv[kiro.CLI_TOKEN_SVC] = rotated(u.b, 'L3');
  u.state.emailByToken.set('AT-b@example.com-L3', u.b.email);
  fs.rmSync(fileOf(u.ctx, 'b', 'cli-token.json'));
  assert.throws(() => kiro.captureAccount(u.ctx, u.deps()), which);
});

// ---- a removed account stays removed ----

// Every file below keyflip's folder that holds this text.
function filesWith(ctx, text) {
  const out = [];
  const walk = (dir) =>
    fs.readdirSync(dir, { withFileTypes: true }).forEach(function (e) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (fs.readFileSync(p, 'utf8').includes(text)) out.push(p);
    });
  walk(ctx.configDir);
  return out.sort();
}

test('FAB-3513: removing a Kiro account leaves no copy of its login behind without a word', function () {
  const t = refusing(null);
  const put = function (p, text) {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, text);
    return p;
  };
  const halves = (pid) => [
    put(
      path.join(savedlogin.keptDir(t.ctx, 'b', 'kiro-cli'), '.unfinished-' + pid + '-ab', 'cli-token.json'),
      t.b.cliToken,
    ),
    put(fileOf(t.ctx, 'b', 'ide-token.json.tmp-' + pid + '-1'), t.b.ideToken),
  ];
  // Put aside by a switch as nobody's, then brought to b by a person.
  const now = renewed(t.b.ideToken, { accessToken: 'IDE-AT-b@example.com-2' });
  const parts = { 'ide-token.json': now, 'ide-registration.json': t.b.ideReg };
  const aside = savedlogin.keep(t.ctx, null, 'kiro-ide', parts);
  kiro.captureAccount(t.ctx, t.deps({ name: 'b', from: aside.kept }));
  assert.strictEqual(textOf(t.ctx, 'b', 'ide-token.json'), now);
  halves(999999999); // no process has this number
  const alive = halves(process.pid);
  const r = kiro.removeAccount(t.ctx, 'b', { force: true });
  assert.deepStrictEqual(r.stays.map((s) => s.path).sort(), [path.dirname(alive[0]), alive[1]].sort());
  assert.deepStrictEqual(filesWith(t.ctx, 'b@example.com'), alive.slice().sort());
});

test('FAB-3513: a removal that ends while a reading waits for the Keychain is not undone by it', function () {
  let tried = 0;
  for (let at = 1, hit = true; hit; at++) {
    const t = refusing(null);
    t.state.kv[kiro.CLI_TOKEN_SVC] = rotated(t.b, 'new');
    t.state.kv[kiro.CLI_REG_SVC] = t.b.cliReg;
    const raw = kiro.readCliRaw(t.ctx, t.deps({ readKeychain: true }));
    let n = 0;
    hit = false;
    const run = function (cmd, args, input) {
      assert.ok(!fs.existsSync(path.join(t.ctx.configDir, '.lock')), 'nothing is asked under the lock');
      if (++n === at) {
        hit = true;
        kiro.removeAccount(t.ctx, 'b', { force: true });
      }
      return t.state.run(cmd, args, input);
    };
    const got = kiro.renewCopy(t.ctx, raw, t.b.email, t.deps({ run: run, readKeychain: true }));
    assert.strictEqual(got, hit ? null : 'b', 'call ' + at);
    if (hit) assert.deepStrictEqual(filesWith(t.ctx, 'b@example.com'), [], 'call ' + at);
    else assert.strictEqual(savedCli(t.ctx, 'b')[0], rotated(t.b, 'new'));
    tried++;
  }
  assert.ok(tried > 2, String(tried));
});

test('FAB-3513: a removal at any moment of the automatic switch is not undone by it', async function () {
  const rows = [{ tool: 'kiro', pool: 'monthly', used: 100, ageSeconds: 60 }];
  // Its CLI login. The IDE login in place is of no saved account here: a switch keeps that aside and says where.
  for (const name of ['a', 'b']) {
    const login = '"AT-' + name + '@example.com';
    const seen = { removed: 0, waited: 0 };
    for (let at = 1, hit = true; hit; at++) {
      const t = refusing(null);
      let n = 0;
      let gone = false;
      hit = false;
      const remove = function () {
        // The command: under the lock, or not at all.
        const held = lock.tryAcquire(t.ctx.configDir);
        if (!held) return false;
        kiro.removeAccount(t.ctx, name, { force: true });
        held.release();
        return true;
      };
      const run = function (cmd, args, input) {
        if (++n === at) {
          hit = true;
          gone = remove();
          seen[gone ? 'removed' : 'waited']++;
        }
        return t.state.run(cmd, args, input);
      };
      const opts = { tools: ['kiro'], nowMs: T0, rows, allowKeychainPrompt: true, kiro: t.deps({ run: run }) };
      const [r] = await toolswitch.tick(t.ctx, opts);
      const what = name + ', call ' + at + ': ' + r.state + ', ' + r.reason;
      if (gone) assert.notStrictEqual(r.state, 'switched', what);
      else assert.strictEqual(r.state, 'switched', what);
      if (!gone) assert.ok(remove(), what);
      assert.deepStrictEqual(filesWith(t.ctx, login), [], what);
      assert.ok(!kiro.listAccounts(t.ctx).some((x) => x.name === name), what);
    }
    assert.ok(seen.removed > 1 && seen.waited > 5, name + ' ' + JSON.stringify(seen));
  }
});

test('FAB-3513: a reading beside a keyflip that holds the lock answers, and leaves the copy for the next one', function () {
  const t = refusing(null);
  seedLive(t.ctx, t.state, t.b);
  const r = renewing(t, t.b);
  const lockFile = path.join(t.ctx.configDir, '.lock');
  fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, at: Date.now(), token: 'x' }));
  const deps = t.deps({ run: r.run, readKeychain: true });
  assert.strictEqual(kiro.status(t.ctx, deps).live.email, t.b.email);
  assert.strictEqual(savedCli(t.ctx, 'b')[0], t.b.cliToken);
  fs.rmSync(lockFile);
  assert.strictEqual(kiro.status(t.ctx, deps).live.email, t.b.email);
  assert.strictEqual(savedCli(t.ctx, 'b')[0], r.next);
});

test('FAB-3513: after a removal that was cut, a switch moves both logins or none', function () {
  // Cut while the files had their other name: the account is whole, only under those names.
  const t = aSavedBLive();
  for (const f of ['cli-token.json', 'cli-registration.json'])
    fs.renameSync(fileOf(t.ctx, 'a', f), fileOf(t.ctx, 'a', f + '.old'));
  const r = kiro.switchAccount(t.ctx, 'a', depsFor(t.state));
  assert.deepStrictEqual(r.wrote, ['cli-token', 'cli-registration', 'ide-token', 'ide-registration']);
  assert.strictEqual(t.state.kv[kiro.CLI_TOKEN_SVC], t.a.cliToken);
  // Cut when the first file was gone.
  const u = aSavedBLive();
  fs.rmSync(fileOf(u.ctx, 'a', 'cli-token.json'));
  for (const f of ['cli-registration.json', 'ide-token.json', 'ide-registration.json'])
    fs.renameSync(fileOf(u.ctx, 'a', f), fileOf(u.ctx, 'a', f + '.old'));
  assert.throws(
    () => kiro.switchAccount(u.ctx, 'a', depsFor(u.state)),
    /is gone: .*cli-token\.json\. Nothing was changed\. .*`keyflip kiro remove a --force`/,
  );
  assert.deepStrictEqual(u.writes(), []);
  assert.strictEqual(fs.readFileSync(u.idePath, 'utf8'), u.b.ideToken);
  assert.deepStrictEqual(kiro.removeAccount(u.ctx, 'a', { force: true }).stays, []);
  assert.deepStrictEqual(filesWith(u.ctx, 'a@example.com'), []);
});

test('FAB-3513: a saved login that is damaged stops the switch, and the message names the program to sign in to', function () {
  for (const kind of ['ide', 'cli']) {
    const t = aSavedBLive();
    const file = fileOf(t.ctx, 'a', kind + '-token.json');
    fs.writeFileSync(file, 'cut in the mid');
    assert.throws(
      () => kiro.switchAccount(t.ctx, 'a', depsFor(t.state)),
      (e) =>
        e.code === 'KIRO_INCOMPLETE' &&
        e.message.includes(file) &&
        e.message.includes('in to that account in ' + (kind === 'ide' ? 'the Kiro IDE and' : 'kiro-cli and')) &&
        e.message.includes('`keyflip kiro capture a --' + kind + '-only`'),
      kind,
    );
    assert.deepStrictEqual(t.writes(), [], kind);
    assert.strictEqual(fs.readFileSync(t.idePath, 'utf8'), t.b.ideToken, kind);
    // What the message says to do mends it, with b still signed in to the other program.
    const other = Object.assign({}, t.state.kv);
    const otherIde = fs.readFileSync(t.idePath, 'utf8');
    seedLive(t.ctx, t.state, t.a);
    if (kind === 'ide') Object.assign(t.state.kv, other);
    else fs.writeFileSync(t.idePath, otherIde);
    kiro.captureAccount(t.ctx, depsFor(t.state, { name: 'a', surfaces: [kind], require: [kind] }));
    seedLive(t.ctx, t.state, t.b);
    kiro.switchAccount(t.ctx, 'a', depsFor(t.state));
    assert.strictEqual(t.state.kv[kiro.CLI_TOKEN_SVC], t.a.cliToken, kind);
    assert.strictEqual(fs.readFileSync(t.idePath, 'utf8'), t.a.ideToken, kind);
  }
});

test('FAB-3513: a switch that fails after it put the IDE login aside says where that one is', function () {
  const t = aSavedBLive();
  t.state.setFail((svc, value) => svc === kiro.CLI_REG_SVC && value.includes('CID-a@'));
  assert.throws(
    () => kiro.switchAccount(t.ctx, 'a', depsFor(t.state)),
    function (e) {
      assert.deepStrictEqual(keptTexts(t.ctx, null, 'kiro-ide'), [t.b.ideToken, t.b.ideReg]);
      assert.strictEqual(e.kept, savedlogin.list(t.ctx, null, 'kiro-ide')[0].dir);
      assert.match(e.message, /Changes were rolled back\. The login that was in place is kept in /);
      assert.ok(e.message.includes(e.kept));
      return true;
    },
  );
});
