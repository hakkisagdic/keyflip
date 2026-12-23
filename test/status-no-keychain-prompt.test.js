// Default `keyflip status` and `keyflip failover status` on macOS must never perform a
// prompt-capable Keychain read (`security ... -w/-g` or `kfkc stat/cmp/get`), even when
// an injected `run` runner is supplied as a test seam or browsers are installed.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import { makeCtx } from './helpers.js';
import { main as cliMain } from '../src/cli.js';
import * as browserswitch from '../src/browserswitch.js';
import * as toolswitch from '../src/toolswitch.js';
import * as accountdir from '../src/accountdir.js';
import * as profiles from '../src/profiles.js';
import * as kiro from '../src/kiro.js';
import * as agy from '../src/antigravity.js';
import * as codex from '../src/codex.js';
import * as ledger from '../src/ledger.js';
import { TOOLS } from '../src/mcp.js';

function makeRecordingRunner() {
  const calls = [];
  const run = function (cmd, args) {
    const argv = Array.isArray(args) ? args : [];
    const base = path.basename(String(cmd || ''));
    calls.push({ cmd: String(cmd || ''), base: base, args: argv.slice() });
    if (base === 'security' && (argv.includes('-w') || argv.includes('-g'))) {
      throw new Error('prompt-capable security call on default path: ' + [cmd].concat(argv).join(' '));
    }
    if (base === 'kfkc' && ['stat', 'cmp', 'get'].includes(argv[0])) {
      throw new Error('prompt-capable kfkc read on default path: ' + [cmd].concat(argv).join(' '));
    }
    if (base === 'security') return { code: 44, stdout: '', stderr: 'not found' };
    return { code: 0, stdout: '', stderr: '' };
  };
  return { run, calls };
}

function seedInstalledChrome(home) {
  const cookiesDir = path.join(home, 'Library', 'Application Support', 'Google', 'Chrome', 'Default');
  fs.mkdirSync(cookiesDir, { recursive: true });
  fs.writeFileSync(path.join(cookiesDir, 'Cookies'), '');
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

test('keyflip status --json and failover status on darwin make no security -w or kfkc read calls', async function () {
  const prevPrompt = process.env.KEYFLIP_ALLOW_KEYCHAIN_PROMPT;
  delete process.env.KEYFLIP_ALLOW_KEYCHAIN_PROMPT;
  try {
    const rec = makeRecordingRunner();
    const ctx = makeCtx({ platform: 'darwin', appDataDir: true, run: rec.run });
    ctx.store.setLive(JSON.stringify({ claudeAiOauth: { accessToken: 'tok-x' } }));
    fs.mkdirSync(ctx.appDataDir, { recursive: true });
    seedInstalledChrome(ctx.home);

    const statusOut = await runCli(['status', '--json'], ctx);
    const statusJson = JSON.parse(statusOut);
    assert.strictEqual(statusJson.browser.signedIn, null);
    assert.strictEqual(statusJson.browser.keychainSkipped, true);

    const foJsonOut = await runCli(['failover', 'status', '--json'], ctx);
    const foJson = JSON.parse(foJsonOut);
    assert.match(foJson.failover.surfaces.chrome, /unknown \(keychain skipped\)/);

    const foHumanOut = await runCli(['failover', 'status'], ctx);
    assert.match(foHumanOut, /unknown \(keychain skipped\)/);

    const badCalls = rec.calls.filter(
      (c) =>
        (c.base === 'security' && (c.args.includes('-w') || c.args.includes('-g'))) ||
        (c.base === 'kfkc' && ['stat', 'cmp', 'get'].includes(c.args[0])),
    );
    assert.deepStrictEqual(badCalls, []);
  } finally {
    if (prevPrompt === undefined) delete process.env.KEYFLIP_ALLOW_KEYCHAIN_PROMPT;
    else process.env.KEYFLIP_ALLOW_KEYCHAIN_PROMPT = prevPrompt;
  }
});

test('browserswitch.status treats injected run as a test seam, requiring explicit readKeychain consent on darwin', function () {
  const prevPrompt = process.env.KEYFLIP_ALLOW_KEYCHAIN_PROMPT;
  delete process.env.KEYFLIP_ALLOW_KEYCHAIN_PROMPT;
  try {
    const ctx = makeCtx({ platform: 'darwin' });
    seedInstalledChrome(ctx.home);

    const deniedRec = makeRecordingRunner();
    const skippedSt = browserswitch.status(ctx, { run: deniedRec.run });
    assert.strictEqual(skippedSt.chrome.signedIn, null);
    assert.strictEqual(skippedSt.chrome.keychainSkipped, true);
    assert.strictEqual(skippedSt.chrome.label, 'unknown (keychain skipped)');

    const seen = [];
    const allowRec = function (cmd, args) {
      seen.push({ base: path.basename(String(cmd || '')), args: args || [] });
      return { code: 44, stdout: '', stderr: '' };
    };
    browserswitch.status(ctx, { run: allowRec, readKeychain: true });
    assert.ok(
      seen.some((c) => c.base === 'security' && c.args.includes('-w')),
      'readKeychain: true must invoke security -w through the injected runner',
    );
  } finally {
    if (prevPrompt === undefined) delete process.env.KEYFLIP_ALLOW_KEYCHAIN_PROMPT;
    else process.env.KEYFLIP_ALLOW_KEYCHAIN_PROMPT = prevPrompt;
  }
});

test('MCP keyflip_chat on darwin requires read_keychain=true or KEYFLIP_ALLOW_KEYCHAIN_PROMPT=1', async function () {
  const prevPrompt = process.env.KEYFLIP_ALLOW_KEYCHAIN_PROMPT;
  delete process.env.KEYFLIP_ALLOW_KEYCHAIN_PROMPT;
  try {
    const rec = makeRecordingRunner();
    const ctx = makeCtx({ platform: 'darwin', appDataDir: true, run: rec.run });
    const tool = TOOLS.find((t) => t.name === 'keyflip_chat');
    assert.ok(tool, 'keyflip_chat tool exists');
    await assert.rejects(() => tool.run(ctx, {}), /read_keychain=true/);
    assert.deepStrictEqual(rec.calls, []);
  } finally {
    if (prevPrompt === undefined) delete process.env.KEYFLIP_ALLOW_KEYCHAIN_PROMPT;
    else process.env.KEYFLIP_ALLOW_KEYCHAIN_PROMPT = prevPrompt;
  }
});

function agyTokenBlob(email) {
  return (
    'go-keyring-base64:' +
    Buffer.from(
      JSON.stringify({
        token: { access_token: 'AT-' + email, refresh_token: 'RT-' + email },
        id_token_email: email,
      }),
    ).toString('base64')
  );
}

function agyUsageStdout() {
  return JSON.stringify({
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Gemini Models',
            buckets: [
              {
                id: 'gemini-weekly',
                name: 'Weekly Limit Remaining',
                window: 'weekly',
                remaining_fraction: 0.5,
                reset_time: '2027-01-01T00:00:00.000Z',
              },
            ],
          },
        ],
      },
    },
  });
}

function seedKiroAndAgy(ctx, nowMs) {
  const k1Tok = JSON.stringify({
    access_token: 'k1-at',
    refresh_token: 'k1-rt',
    expires_at: new Date(nowMs + 3600e3).toISOString(),
  });
  const k2Tok = JSON.stringify({
    access_token: 'k2-at',
    refresh_token: 'k2-rt',
    expires_at: new Date(nowMs + 3600e3).toISOString(),
  });
  const reg = JSON.stringify({ client_id: 'cid-test', client_secret: 'csec-test' });
  kiro.captureAccount(ctx, {
    name: 'k1',
    email: 'k1@example.test',
    cli: { present: true, token: k1Tok, registration: reg },
    cliAccounts: { token: 'k1', registration: 'k1' },
    surfaces: ['cli'],
  });
  kiro.captureAccount(ctx, {
    name: 'k2',
    email: 'k2@example.test',
    cli: { present: true, token: k2Tok, registration: reg },
    cliAccounts: { token: 'k2', registration: 'k2' },
    surfaces: ['cli'],
  });

  const kcDir = path.join(ctx.configDir, 'surfaces', 'antigravity');
  for (const [slug, email] of [
    ['a', 'a@example.test'],
    ['b', 'b@example.test'],
  ]) {
    const dir = path.join(kcDir, slug);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      path.join(dir, 'meta.json'),
      JSON.stringify({ tool: 'antigravity', slug: slug, email: email, surfaces: ['cli'] }),
    );
    fs.writeFileSync(path.join(dir, 'token.json'), agyTokenBlob(email), { mode: 0o600 });
  }
  fs.writeFileSync(
    path.join(kcDir, 'active.json'),
    JSON.stringify({ activeSlug: 'a', activeAt: '2026-12-01T00:00:00Z' }),
  );
  return { k1Tok, k2Tok, reg };
}

test('toolswitch.tick default on darwin makes no security -w/-i or kfkc read, records one notice, and keeps copilot/codex working', async function () {
  const prevPrompt = process.env.KEYFLIP_ALLOW_KEYCHAIN_PROMPT;
  delete process.env.KEYFLIP_ALLOW_KEYCHAIN_PROMPT;
  try {
    const nowMs = Date.parse('2026-12-11T12:00:00.000Z');
    const ctx = makeCtx({ platform: 'darwin' });
    seedKiroAndAgy(ctx, nowMs);

    // Also seed two Codex captures (non-Keychain file auth) to confirm non-Keychain switches keep working.
    const codexDir = path.join(ctx.home, '.codex');
    fs.mkdirSync(codexDir, { recursive: true });
    const jwt = (email) =>
      'h.' +
      Buffer.from(
        JSON.stringify({ email: email, 'https://api.openai.com/auth': { chatgpt_plan_type: 'plus' } }),
      ).toString('base64url') +
      '.s';
    fs.writeFileSync(
      path.join(codexDir, 'auth.json'),
      JSON.stringify({
        auth_mode: 'chatgpt',
        tokens: { id_token: jwt('c1@example.test'), access_token: jwt('c1@example.test'), refresh_token: 'rt1' },
      }),
    );
    codex.capture(ctx, { name: 'c1' });
    fs.writeFileSync(
      path.join(codexDir, 'auth.json'),
      JSON.stringify({
        auth_mode: 'chatgpt',
        tokens: { id_token: jwt('c2@example.test'), access_token: jwt('c2@example.test'), refresh_token: 'rt2' },
      }),
    );
    codex.capture(ctx, { name: 'c2' });

    const seen = [];
    const strictRun = function (cmd, args) {
      const argv = Array.isArray(args) ? args : [];
      const base = path.basename(String(cmd || ''));
      seen.push({ base: base, args: argv.slice() });
      if (base === 'security' && (argv.includes('-w') || argv.includes('-g') || argv.includes('-i'))) {
        throw new Error('prompt-capable security call in default toolswitch.tick: ' + argv.join(' '));
      }
      if (base === 'kfkc' && ['stat', 'cmp', 'get', 'set', 'put'].includes(argv[0])) {
        throw new Error('kfkc Keychain call in default toolswitch.tick: ' + argv.join(' '));
      }
      if (base === 'kiro-cli') throw new Error('kiro-cli reads the login itself; started without consent');
      if (base === 'pgrep') return { code: 1, stdout: '', stderr: '' };
      if (base === 'security') return { code: 44, stdout: '', stderr: 'not found' };
      return { code: 0, stdout: '', stderr: '' };
    };
    const agyRunner = async function (cmd) {
      if (path.basename(String(cmd || '')) === 'pgrep') return { code: 1, stdout: '', stderr: '' };
      return { code: 0, stdout: agyUsageStdout(), stderr: '' };
    };

    const resetsAt = new Date(nowMs + 3600e3).toISOString();
    const rows = [
      { tool: 'kiro', used: 100, ageSeconds: 30, resetsAt: resetsAt, pool: 'credits', source: 'live' },
      {
        tool: 'antigravity',
        account: 'a',
        pool: 'gemini',
        used: 100,
        ageSeconds: 30,
        resetsAt: resetsAt,
        source: 'live',
      },
      { tool: 'copilot', used: 100, ageSeconds: 30, resetsAt: resetsAt, pool: 'premium', source: 'live' },
      { tool: 'codex', used: 100, ageSeconds: 30, resetsAt: resetsAt, pool: 'weekly', source: 'live' },
    ];

    const out = await toolswitch.tick(ctx, {
      nowMs: nowMs,
      rows: rows,
      tools: ['kiro', 'antigravity', 'copilot', 'codex'],
      run: strictRun,
      agy: { runner: agyRunner },
      // a Codex switch proves the login with a renewal (FAB-5760)
      codex: {
        fetch: async () => ({ ok: true, status: 200, json: async () => ({ access_token: jwt('c1@example.test') }) }),
      },
    });
    const byTool = Object.fromEntries(out.map((r) => [r.tool, r]));
    assert.strictEqual(byTool.kiro.state, 'keychain-skipped');
    assert.strictEqual(byTool.kiro.from, null, 'who is signed in is not asked without consent');
    assert.strictEqual(byTool.kiro.to, null);
    assert.match(byTool.kiro.reason, /which account is active is not known.*Keychain consent required/);
    assert.ok(!seen.some((c) => c.base === 'kiro-cli'));

    assert.strictEqual(byTool.antigravity.state, 'keychain-skipped');
    assert.strictEqual(byTool.antigravity.from, 'a');
    assert.strictEqual(byTool.antigravity.to, 'b');
    assert.match(byTool.antigravity.reason, /Keychain consent required/);

    assert.strictEqual(byTool.copilot.state, 'route-around');
    assert.strictEqual(byTool.codex.state, 'switched');
    assert.strictEqual(byTool.codex.from, 'c2');
    assert.strictEqual(byTool.codex.to, 'c1');

    const bad = seen.filter(
      (c) =>
        (c.base === 'security' && (c.args.includes('-w') || c.args.includes('-g') || c.args.includes('-i'))) ||
        (c.base === 'kfkc' && ['stat', 'cmp', 'get', 'set', 'put'].includes(c.args[0])),
    );
    assert.deepStrictEqual(bad, []);

    const notices1 = ledger.query(ctx, { kind: 'limit.switch' }).filter((e) => e.result === 'keychain-skipped');
    assert.strictEqual(notices1.filter((e) => e.tool === 'kiro').length, 1);
    assert.strictEqual(notices1.filter((e) => e.tool === 'antigravity').length, 1);

    // A dry run says the same and writes nothing.
    const dry = await toolswitch.tick(ctx, {
      nowMs: nowMs + 24 * 3600e3,
      rows: [{ tool: 'kiro', used: 100, ageSeconds: 30, pool: 'credits', source: 'live' }],
      tools: ['kiro'],
      run: strictRun,
      dryRun: true,
    });
    assert.strictEqual(dry[0].state, 'keychain-skipped');
    const afterDry = ledger.query(ctx, { kind: 'limit.switch' }).filter((e) => e.result === 'keychain-skipped');
    assert.strictEqual(afterDry.length, 2);

    // Calling tick a second time in the same window must not duplicate the ledger notices.
    await toolswitch.tick(ctx, {
      nowMs: nowMs + 60e3,
      rows: rows,
      tools: ['kiro', 'antigravity'],
      run: strictRun,
      agy: { runner: agyRunner },
    });
    const notices2 = ledger.query(ctx, { kind: 'limit.switch' }).filter((e) => e.result === 'keychain-skipped');
    assert.strictEqual(notices2.filter((e) => e.tool === 'kiro').length, 1);
    assert.strictEqual(notices2.filter((e) => e.tool === 'antigravity').length, 1);
  } finally {
    if (prevPrompt === undefined) delete process.env.KEYFLIP_ALLOW_KEYCHAIN_PROMPT;
    else process.env.KEYFLIP_ALLOW_KEYCHAIN_PROMPT = prevPrompt;
  }
});

test('toolswitch.tick asks nobody who is signed in when only the call says it is a Mac', async function () {
  const prevPrompt = process.env.KEYFLIP_ALLOW_KEYCHAIN_PROMPT;
  delete process.env.KEYFLIP_ALLOW_KEYCHAIN_PROMPT;
  try {
    const nowMs = Date.parse('2026-12-11T12:00:00.000Z');
    const ctx = makeCtx({ platform: 'darwin' });
    seedKiroAndAgy(ctx, nowMs);
    delete ctx.platform;
    const started = [];
    const run = function (cmd) {
      started.push(path.basename(cmd));
      return { code: 1, stdout: '', stderr: '' };
    };
    const rows = [{ tool: 'kiro', used: 100, ageSeconds: 30, pool: 'credits', source: 'live' }];
    const out = await toolswitch.tick(ctx, { nowMs, rows, tools: ['kiro'], run, platform: 'darwin' });
    assert.strictEqual(out[0].state, 'keychain-skipped');
    assert.deepStrictEqual(
      started.filter((c) => c !== 'pgrep'),
      [],
    );
  } finally {
    if (prevPrompt !== undefined) process.env.KEYFLIP_ALLOW_KEYCHAIN_PROMPT = prevPrompt;
  }
});

test('toolswitch.tick on darwin WITH explicit consent performs kiro and antigravity switches', async function () {
  const prevPrompt = process.env.KEYFLIP_ALLOW_KEYCHAIN_PROMPT;
  delete process.env.KEYFLIP_ALLOW_KEYCHAIN_PROMPT;
  try {
    for (const mode of ['ctx', 'env']) {
      const nowMs = Date.parse('2026-12-11T12:00:00.000Z');
      const ctx = makeCtx({ platform: 'darwin' });
      if (mode === 'ctx') ctx.allowKeychainPrompt = true;
      else process.env.KEYFLIP_ALLOW_KEYCHAIN_PROMPT = '1';
      const { k1Tok, k2Tok, reg } = seedKiroAndAgy(ctx, nowMs);

      const kcState = {
        'kirocli:odic:token': k1Tok,
        'kirocli:odic:device-registration': reg,
        gemini: agyTokenBlob('a@example.test'),
      };
      const fakeRun = function (cmd, args, input) {
        const argv = Array.isArray(args) ? args : [];
        const base = path.basename(String(cmd || ''));
        if (base === 'pgrep') return { code: 1, stdout: '', stderr: '' };
        if (base === 'kiro-cli' && argv[0] === 'user' && argv[1] === 'whoami') {
          const email = kcState['kirocli:odic:token'] === k2Tok ? 'k2@example.test' : 'k1@example.test';
          return { code: 0, stdout: 'Email: ' + email + '\n', stderr: '' };
        }
        if (base === 'security' && argv[0] === 'find-generic-password' && argv.includes('-w')) {
          const svc = argv[argv.indexOf('-s') + 1];
          return svc in kcState
            ? { code: 0, stdout: kcState[svc] + '\n', stderr: '' }
            : { code: 44, stdout: '', stderr: '' };
        }
        if (base === 'security' && argv[0] === 'find-generic-password') {
          return { code: 0, stdout: '    "acct"<blob>="owner"\n', stderr: '' };
        }
        if (base === 'security' && argv[0] === '-i') {
          const k = /-s "(kirocli:[^"]+)" -a "owner" -w "((?:[^"\\]|\\.)*)"/.exec(String(input || ''));
          if (k) kcState[k[1]] = k[2].replace(/\\(.)/g, '$1');
          const m = /-w '([^']+)'/.exec(String(input || ''));
          if (m && !k) kcState.gemini = m[1];
          return { code: 0, stdout: '', stderr: '' };
        }
        return { code: 0, stdout: '', stderr: '' };
      };
      const agyRunner = async function (cmd) {
        if (path.basename(String(cmd || '')) === 'pgrep') return { code: 1, stdout: '', stderr: '' };
        return { code: 0, stdout: agyUsageStdout(), stderr: '' };
      };

      const resetsAt = new Date(nowMs + 3600e3).toISOString();
      const rows = [
        { tool: 'kiro', used: 100, ageSeconds: 30, resetsAt: resetsAt, pool: 'credits', source: 'live' },
        {
          tool: 'antigravity',
          account: 'a',
          pool: 'gemini',
          used: 100,
          ageSeconds: 30,
          resetsAt: resetsAt,
          source: 'live',
        },
      ];
      const out = await toolswitch.tick(ctx, {
        nowMs: nowMs,
        rows: rows,
        tools: ['kiro', 'antigravity'],
        run: fakeRun,
        kiro: { helper: '/fake/kfkc', running: [] },
        agy: { runner: agyRunner },
      });
      assert.deepStrictEqual(
        out.map((r) => [r.tool, r.state, r.from, r.to]),
        [
          ['kiro', 'switched', 'k1', 'k2'],
          ['antigravity', 'switched', 'a', 'b'],
        ],
      );
      assert.strictEqual(kcState['kirocli:odic:token'], k2Tok);
      assert.strictEqual(agy.decodeBlob(kcState.gemini).email, 'b@example.test');
      delete process.env.KEYFLIP_ALLOW_KEYCHAIN_PROMPT;
    }
  } finally {
    if (prevPrompt === undefined) delete process.env.KEYFLIP_ALLOW_KEYCHAIN_PROMPT;
    else process.env.KEYFLIP_ALLOW_KEYCHAIN_PROMPT = prevPrompt;
  }
});

test('accountdir.prepare and syncBack/syncBackAll on darwin make no -w read without consent, and read with consent', function () {
  const prevPrompt = process.env.KEYFLIP_ALLOW_KEYCHAIN_PROMPT;
  delete process.env.KEYFLIP_ALLOW_KEYCHAIN_PROMPT;
  try {
    const nowMs = Date.parse('2026-12-11T12:00:00.000Z');
    const mkBlob = (tok, exp) => JSON.stringify({ claudeAiOauth: { accessToken: tok, expiresAt: exp } });
    const ctx = makeCtx({ platform: 'darwin' });
    profiles.write(ctx.configDir, {
      name: 'a',
      oauthAccount: { accountUuid: 'uuid-a', emailAddress: 'a@example.test' },
    });
    const oldBlob = mkBlob('tok-old', nowMs + 3600e3);
    const newerKcBlob = mkBlob('tok-kc-new', nowMs + 7200e3);
    ctx.store.setProfile('a', oldBlob);

    const calls = [];
    const strictRun = function (_cmd, args) {
      const argv = Array.isArray(args) ? args : [];
      calls.push(argv.slice());
      if (argv.includes('-w') || argv.includes('-g')) {
        throw new Error('unexpected security -w/-g call without consent: ' + argv.join(' '));
      }
      if (argv[0] === 'find-generic-password') return { code: 0, stdout: 'attributes\n', stderr: '' };
      return { code: 0, stdout: '', stderr: '' };
    };

    const prep1 = accountdir.prepare(ctx, 'a', { run: strictRun });
    assert.strictEqual(prep1.wrote, true);
    assert.deepStrictEqual(accountdir.dirCopies(ctx, prep1.dir, { run: strictRun }), {
      file: oldBlob,
      keychain: null,
      keychainKnown: false,
    });
    assert.strictEqual(accountdir.syncBack(ctx, 'a', { run: strictRun }).result, 'same');
    assert.deepStrictEqual(accountdir.syncBackAll(ctx, { run: strictRun }), [{ account: 'a', result: 'same' }]);
    assert.ok(
      calls.every((argv) => !argv.includes('-w') && !argv.includes('-g')),
      'no -w/-g security calls without consent',
    );

    // With explicit consent (allowKeychainPrompt: true and KEYFLIP_ALLOW_KEYCHAIN_PROMPT=1): reads Keychain copy.
    const consentRun = function (_cmd, args) {
      const argv = Array.isArray(args) ? args : [];
      if (argv[0] === 'find-generic-password' && argv.includes('-w')) {
        return { code: 0, stdout: newerKcBlob + '\n', stderr: '' };
      }
      if (argv[0] === 'find-generic-password') return { code: 0, stdout: 'attributes\n', stderr: '' };
      return { code: 0, stdout: '', stderr: '' };
    };
    assert.deepStrictEqual(accountdir.dirCopies(ctx, prep1.dir, { run: consentRun, allowKeychainPrompt: true }), {
      file: oldBlob,
      keychain: newerKcBlob,
      keychainKnown: true,
    });
    assert.strictEqual(accountdir.syncBack(ctx, 'a', { run: consentRun, allowKeychainPrompt: true }).result, 'saved');
    assert.strictEqual(ctx.store.getProfile('a'), newerKcBlob);

    const evenNewerKc = mkBlob('tok-kc-env', nowMs + 10800e3);
    const envConsentRun = function (_cmd, args) {
      const argv = Array.isArray(args) ? args : [];
      if (argv[0] === 'find-generic-password' && argv.includes('-w')) {
        return { code: 0, stdout: evenNewerKc + '\n', stderr: '' };
      }
      if (argv[0] === 'find-generic-password') return { code: 0, stdout: 'attributes\n', stderr: '' };
      return { code: 0, stdout: '', stderr: '' };
    };
    process.env.KEYFLIP_ALLOW_KEYCHAIN_PROMPT = '1';
    assert.strictEqual(accountdir.syncBack(ctx, 'a', { run: envConsentRun }).result, 'saved');
    assert.strictEqual(ctx.store.getProfile('a'), evenNewerKc);
  } finally {
    if (prevPrompt === undefined) delete process.env.KEYFLIP_ALLOW_KEYCHAIN_PROMPT;
    else process.env.KEYFLIP_ALLOW_KEYCHAIN_PROMPT = prevPrompt;
  }
});
