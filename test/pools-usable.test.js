// Tests for `keyflip pools usable` and local opening time on blocked rows (FAB-4850, slice 2).
import test from 'node:test';
import assert from 'node:assert';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import * as pools from '../src/pools.js';
import { makeCtx, homeEnv } from './helpers.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, '..', 'bin', 'keyflip.js');

const NOW = Date.parse('2026-12-17T10:00:00.000Z');
const H = 3600 * 1000;
const iso = (ms) => new Date(ms).toISOString();

const FAKE_KEY = 'FAKE-commandcode-secret-key-000000001'; // length 37
const FAKE_EMAIL = 'user@example.invalid';
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function makeRuntimeSecret() {
  for (;;) {
    const s = crypto.randomBytes(28).toString('base64url');
    if (/[A-Z]/.test(s) && /[a-z]/.test(s) && /[0-9]/.test(s)) return s;
  }
}

function ctxFor(t) {
  const ctx = makeCtx({ now: () => iso(NOW) });
  t.after(() => fs.rmSync(ctx.home, { recursive: true, force: true }));
  return ctx;
}

function writeJson(filePath, doc) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  fs.writeFileSync(filePath, JSON.stringify(doc, null, 2) + '\n', { mode: 0o600 });
}

function makeIo(jsonMode) {
  const out = [];
  const errs = [];
  const warns = [];
  let json = null;
  let exitCode = 0;
  return {
    io: {
      JSON_MODE: !!jsonMode,
      print: (s) => out.push(String(s)),
      jsonOut: (obj) => {
        json = obj;
      },
      warn: (msg) => {
        warns.push(String(msg));
      },
      fail: (msg) => {
        errs.push(String(msg));
        exitCode = 1;
      },
      failUsage: (msg) => {
        errs.push(String(msg));
        exitCode = 2;
      },
      setExitCode: (c) => {
        exitCode = c;
      },
    },
    get text() {
      return out.join('\n');
    },
    get errors() {
      return errs.join('\n');
    },
    get warnings() {
      return warns.join('\n');
    },
    get json() {
      return json;
    },
    get exitCode() {
      return exitCode;
    },
  };
}

function throwingDeps(nowMs) {
  const boom = (name) => () => {
    throw new Error('must not call ' + name);
  };
  return {
    nowMs: nowMs !== undefined ? nowMs : NOW,
    fetch: boom('fetch'),
    readers: {
      claude: boom('reader:claude'),
      agy: boom('reader:agy'),
      kiro: boom('reader:kiro'),
      codex: boom('reader:codex'),
      keysmith: boom('reader:keysmith'),
      qoder: boom('reader:qoder'),
      copilot: boom('reader:copilot'),
      kaggle: boom('reader:kaggle'),
      commandcode: boom('reader:commandcode'),
      recorded: boom('reader:recorded'),
    },
  };
}

function fmtExpectedLocal(isoStr) {
  const d = new Date(isoStr);
  const hh = String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
  return d.getDate() + ' ' + MON[d.getMonth()] + ' ' + hh;
}

test('pools usable: reads only saved files and never calls readers or fetch', async (t) => {
  const ctx = ctxFor(t);
  ctx.fetch = () => {
    throw new Error('must not call ctx.fetch');
  };
  const origFetch = globalThis.fetch;
  globalThis.fetch = () => {
    throw new Error('must not call globalThis.fetch');
  };
  t.after(() => {
    globalThis.fetch = origFetch;
  });

  // 1. Saved commandcode-usage.json with usable headroom
  const ccRows = [
    pools.makePool(
      {
        source: 'commandcode',
        account: 'alice',
        pool: 'monthly',
        kind: 'balance',
        unit: 'usd',
        used: 2,
        left: 18,
        total: 20,
        asOf: iso(NOW - H),
        state: 'live',
      },
      NOW,
    ),
    pools.makePool(
      {
        source: 'commandcode',
        account: 'alice',
        pool: 'weekly',
        kind: 'window',
        unit: 'usd',
        used: 3,
        left: 3,
        total: 6,
        resetsAt: iso(NOW + 24 * H),
        asOf: iso(NOW - H),
        state: 'live',
      },
      NOW,
    ),
  ];
  writeJson(path.join(ctx.configDir, 'pools', 'commandcode-usage.json'), {
    version: 1,
    readAt: iso(NOW - H),
    account: 'alice',
    rows: ccRows,
  });

  // 2. Saved parked.json for copilot
  writeJson(path.join(ctx.configDir, 'pools', 'parked.json'), {
    copilot: {
      since: iso(NOW - H),
      until: iso(NOW + 48 * H),
      reason: 'monthly limit hit',
      by: 'test',
    },
  });

  // 3. Saved pools/last/claude.json with exceeded 5h window
  writeJson(path.join(ctx.configDir, 'work.json'), { name: 'work' });
  writeJson(path.join(ctx.configDir, 'pools', 'last', 'claude.json'), {
    at: iso(NOW - 60 * 1000),
    who: '["work"]',
    stamp: '',
    rows: [
      pools.makePool(
        {
          source: 'claude',
          account: 'work',
          pool: '5h',
          unit: 'pct',
          used: 100,
          resetsAt: iso(NOW + 3 * H),
          asOf: iso(NOW - 60 * 1000),
          state: 'live',
        },
        NOW,
      ),
    ],
  });

  // 4. Saved tool-usage.json for codex
  writeJson(path.join(ctx.configDir, 'tool-usage.json'), {
    codex: {
      main: { used: 100, left: 0, resetsAt: iso(NOW + 12 * H), readAt: NOW - H, pool: 'weekly', source: 'codex-api' },
    },
  });

  // 5. Saved pools/qoder-usage.json
  writeJson(path.join(ctx.configDir, 'pools', 'qoder-usage.json'), {
    cached_at: (NOW - H) / 1000,
    result: {
      plan: 'Free',
      credits_used: 500,
      credits_total: 2000,
      credits_left: 1500,
      expires_at: null,
      read_at: iso(NOW - H),
      raw_ok: true,
    },
  });

  // 6. Saved pools/records.json for api
  writeJson(path.join(ctx.configDir, 'pools', 'records.json'), {
    records: [
      {
        source: 'api',
        account: 'org1',
        pool: 'promo',
        unit: 'usd',
        used: 10,
        left: 90,
        total: 100,
        expiresAt: iso(NOW + 72 * H),
        noExpiry: false,
        asOf: iso(NOW - H),
        note: '',
      },
    ],
  });

  const deps = throwingDeps(NOW);

  assert.strictEqual(pools.checkUsable(ctx, 'commandcode', deps).usable, true);
  assert.strictEqual(pools.checkUsable(ctx, 'copilot', deps).usable, false);
  assert.strictEqual(pools.checkUsable(ctx, 'claude:work', deps).usable, false);
  assert.strictEqual(pools.checkUsable(ctx, 'codex', deps).usable, false);
  assert.strictEqual(pools.checkUsable(ctx, 'qoder', deps).usable, true);
  assert.strictEqual(pools.checkUsable(ctx, 'api', deps).usable, true);

  const run = makeIo(true);
  await pools.runCli(ctx, ['usable', 'commandcode', '--json'], run.io, deps);
  assert.strictEqual(run.exitCode, 0);
  assert.strictEqual(run.warnings, '');
  assert.strictEqual(run.json.source, 'commandcode');
  assert.strictEqual(run.json.usable, true);
  assert.strictEqual(run.json.reason, null);
});

test('pools usable: exit codes for usable, blocked, missing reading, and invalid/missing source', async (t) => {
  const ctx = ctxFor(t);
  const deps = throwingDeps(NOW);

  // Missing reading at all -> exit 0 with reason "unknown"
  const missingJson = makeIo(true);
  await pools.runCli(ctx, ['usable', 'commandcode', '--json'], missingJson.io, deps);
  assert.strictEqual(missingJson.exitCode, 0);
  assert.strictEqual(missingJson.warnings, '');
  assert.strictEqual(missingJson.json.source, 'commandcode');
  assert.strictEqual(missingJson.json.usable, true);
  assert.strictEqual(missingJson.json.reason, 'unknown');
  assert.strictEqual(missingJson.json.opensAt, null);

  const missingText = makeIo(false);
  await pools.runCli(ctx, ['usable', 'commandcode'], missingText.io, deps);
  assert.strictEqual(missingText.exitCode, 0);
  assert.strictEqual(missingText.warnings, '');
  assert.match(missingText.text, /unknown/);

  // Blocked: weekly cap full (6.10/6), opens 2026-12-18T10:24Z -> exit 1
  const opensIso = '2026-12-18T10:24:00.000Z';
  writeJson(path.join(ctx.configDir, 'pools', 'commandcode-usage.json'), {
    version: 1,
    readAt: iso(NOW - 60 * 1000),
    account: 'alice',
    rows: [
      pools.makePool(
        {
          source: 'commandcode',
          account: 'alice',
          pool: 'monthly',
          kind: 'balance',
          unit: 'usd',
          used: 6.1,
          left: 13.9,
          total: 20,
          asOf: iso(NOW - 60 * 1000),
          state: 'live',
        },
        NOW,
      ),
      pools.makePool(
        {
          source: 'commandcode',
          account: 'alice',
          pool: 'weekly',
          kind: 'window',
          unit: 'usd',
          used: 6.1,
          left: 0,
          total: 6,
          overage: 0.1,
          resetsAt: opensIso,
          asOf: iso(NOW - 60 * 1000),
          state: 'out',
        },
        NOW,
      ),
    ],
  });

  const blocked = makeIo(true);
  await pools.runCli(ctx, ['usable', 'commandcode', '--json'], blocked.io, deps);
  assert.strictEqual(blocked.exitCode, 1);
  assert.strictEqual(blocked.json.usable, false);
  assert.strictEqual(blocked.json.opensAt, opensIso);
  assert.strictEqual(blocked.json.reason, 'weekly cap full (6.10/6), opens 2026-12-18T10:24Z');

  // Usable with saved reading -> exit 0
  writeJson(path.join(ctx.configDir, 'work.json'), { name: 'work' });
  writeJson(path.join(ctx.configDir, 'pools', 'last', 'claude.json'), {
    at: iso(NOW - 60 * 1000),
    who: '["work"]',
    stamp: '',
    rows: [
      pools.makePool(
        {
          source: 'claude',
          account: 'work',
          pool: 'weekly',
          unit: 'pct',
          used: 40,
          resetsAt: opensIso,
          asOf: iso(NOW - 60 * 1000),
          state: 'live',
        },
        NOW,
      ),
    ],
  });
  const okRun = makeIo(true);
  await pools.runCli(ctx, ['usable', 'claude', '--json'], okRun.io, deps);
  assert.strictEqual(okRun.exitCode, 0);
  assert.strictEqual(okRun.warnings, '');
  assert.strictEqual(okRun.json.source, 'claude');
  assert.strictEqual(okRun.json.usable, true);
  assert.strictEqual(okRun.json.reason, null);
  assert.strictEqual(okRun.json.opensAt, null);

  // Missing, unknown, malformed <source> and extra args -> usage error (exit 2, never exit 1)
  for (const argv of [
    ['usable'],
    ['usable', 'not-a-source'],
    ['usable', 'claude:work:extra-part'],
    ['usable', 'claude', 'extra'],
    ['usable', 'claude', '--bogus'],
  ]) {
    const r = makeIo(false);
    await pools.runCli(ctx, argv, r.io, deps);
    assert.strictEqual(r.exitCode, 2, 'expected exit 2 for ' + JSON.stringify(argv) + ', got ' + r.exitCode);
    assert.ok(r.errors.length > 0, 'usage error message printed for ' + JSON.stringify(argv));
  }

  // Real CLI dispatch returns exit 2 on missing/unknown source and exit 0 on unknown reading
  const env = homeEnv(ctx.home);
  const cliMissing = spawnSync(process.execPath, [CLI, 'pools', 'usable'], { encoding: 'utf8', env: env });
  assert.strictEqual(cliMissing.status, 2, 'CLI missing source must exit 2');
  const cliWrong = spawnSync(process.execPath, [CLI, 'pools', 'usable', 'bogus-source'], {
    encoding: 'utf8',
    env: env,
  });
  assert.strictEqual(cliWrong.status, 2, 'CLI unknown source must exit 2');
  const cliUnknown = spawnSync(process.execPath, [CLI, 'pools', 'usable', 'qoder', '--json'], {
    encoding: 'utf8',
    env: env,
  });
  assert.strictEqual(cliUnknown.status, 0, 'CLI missing reading must exit 0');
  const cliUnknownDoc = JSON.parse(cliUnknown.stdout);
  assert.strictEqual(cliUnknownDoc.usable, true);
  assert.strictEqual(cliUnknownDoc.reason, 'unknown');
});

test('pools usable: future vs past reset and active vs expired park', (t) => {
  const ctx = ctxFor(t);

  // Exceeded five-hour window at NOW + 2h, weekly window at NOW + 30h
  const reset5h = iso(NOW + 2 * H);
  const resetWk = iso(NOW + 30 * H);
  writeJson(path.join(ctx.configDir, 'pools', 'commandcode-usage.json'), {
    version: 1,
    readAt: iso(NOW - 60 * 1000),
    account: 'alice',
    rows: [
      pools.makePool(
        {
          source: 'commandcode',
          account: 'alice',
          pool: 'five-hour',
          kind: 'window',
          unit: 'usd',
          used: 5,
          left: 0,
          total: 5,
          resetsAt: reset5h,
          asOf: iso(NOW - 60 * 1000),
          state: 'out',
        },
        NOW,
      ),
      pools.makePool(
        {
          source: 'commandcode',
          account: 'alice',
          pool: 'weekly',
          kind: 'window',
          unit: 'usd',
          used: 6,
          left: 0,
          total: 6,
          resetsAt: resetWk,
          asOf: iso(NOW - 60 * 1000),
          state: 'out',
        },
        NOW,
      ),
    ],
  });

  // Both exceeded: single account cannot open until the LATER blocker resets
  const bothBlocked = pools.checkUsable(ctx, 'commandcode:alice', throwingDeps(NOW));
  assert.strictEqual(bothBlocked.usable, false);
  assert.strictEqual(bothBlocked.opensAt, resetWk);

  // After 5h resets (NOW + 3h), weekly still blocks
  const stillWeekly = pools.checkUsable(ctx, 'commandcode:alice', throwingDeps(NOW + 3 * H));
  assert.strictEqual(stillWeekly.usable, false);
  assert.strictEqual(stillWeekly.opensAt, resetWk);

  // After weekly resets (NOW + 31h), usable again without manual unpark
  const afterReset = pools.checkUsable(ctx, 'commandcode:alice', throwingDeps(NOW + 31 * H));
  assert.strictEqual(afterReset.usable, true);
  assert.strictEqual(afterReset.opensAt, null);

  // Exactly at reset time -> usable again
  const atReset = pools.checkUsable(ctx, 'commandcode:alice', throwingDeps(Date.parse(resetWk)));
  assert.strictEqual(atReset.usable, true);

  // Active park vs expired park
  const parkUntil = iso(NOW + 10 * H);
  writeJson(path.join(ctx.configDir, 'pools', 'parked.json'), {
    copilot: {
      since: iso(NOW - H),
      until: parkUntil,
      reason: 'monthly limit hit',
      by: 'test',
    },
  });
  const parkedNow = pools.checkUsable(ctx, 'copilot', throwingDeps(NOW));
  assert.strictEqual(parkedNow.usable, false);
  assert.strictEqual(parkedNow.opensAt, parkUntil);
  assert.match(parkedNow.reason, /parked/i);

  const parkExpired = pools.checkUsable(ctx, 'copilot', throwingDeps(NOW + 11 * H));
  assert.strictEqual(parkExpired.usable, true);
  assert.strictEqual(parkExpired.opensAt, null);
});

test('pools usable: multi-account source vs source:account', (t) => {
  const ctx = ctxFor(t);
  const tEarly = '2026-12-18T08:00:00.000Z';
  const tLate = '2026-12-19T12:00:00.000Z';

  // Case 1: alice blocked, bob usable -> bare source is usable; source:alice blocked; source:bob usable
  writeJson(path.join(ctx.configDir, 'alice.json'), { name: 'alice' });
  writeJson(path.join(ctx.configDir, 'bob.json'), { name: 'bob' });
  writeJson(path.join(ctx.configDir, 'pools', 'last', 'claude.json'), {
    at: iso(NOW - 60 * 1000),
    who: '["alice","bob"]',
    stamp: '',
    rows: [
      pools.makePool(
        {
          source: 'claude',
          account: 'alice',
          pool: 'weekly',
          unit: 'pct',
          used: 100,
          resetsAt: tLate,
          asOf: iso(NOW - 60 * 1000),
          state: 'live',
        },
        NOW,
      ),
      pools.makePool(
        {
          source: 'claude',
          account: 'bob',
          pool: 'weekly',
          unit: 'pct',
          used: 25,
          resetsAt: tEarly,
          asOf: iso(NOW - 60 * 1000),
          state: 'live',
        },
        NOW,
      ),
    ],
  });

  const deps = throwingDeps(NOW);
  assert.strictEqual(pools.checkUsable(ctx, 'claude', deps).usable, true);
  assert.strictEqual(pools.checkUsable(ctx, 'claude:bob', deps).usable, true);
  const aliceRes = pools.checkUsable(ctx, 'claude:alice', deps);
  assert.strictEqual(aliceRes.usable, false);
  assert.strictEqual(aliceRes.opensAt, tLate);

  // Case 2: now bob is also blocked (parked until tEarly < tLate) -> bare source blocked with earliest opensAt (tEarly)
  writeJson(path.join(ctx.configDir, 'pools', 'parked.json'), {
    'claude:bob': {
      since: iso(NOW - H),
      until: tEarly,
      reason: 'rate limited',
      by: 'test',
    },
  });

  const allBlocked = pools.checkUsable(ctx, 'claude', deps);
  assert.strictEqual(allBlocked.usable, false);
  assert.strictEqual(allBlocked.opensAt, tEarly);

  // Only bob counts for claude:bob, only alice counts for claude:alice
  assert.strictEqual(pools.checkUsable(ctx, 'claude:bob', deps).opensAt, tEarly);
  assert.strictEqual(pools.checkUsable(ctx, 'claude:alice', deps).opensAt, tLate);

  // Case 3: a model-specific park never blocks the whole account
  writeJson(path.join(ctx.configDir, 'pools', 'parked.json'), {
    'claude:bob:claude-opus-4-6': {
      since: iso(NOW - H),
      until: tEarly,
      reason: 'model cap',
      by: 'test',
    },
  });
  assert.strictEqual(pools.checkUsable(ctx, 'claude:bob', deps).usable, true);
});

test('pools renderText & redaction: blocked row shows local opening time and leaks no key, length, or email', async (t) => {
  const ctx = ctxFor(t);
  const opensIso = '2026-12-18T10:24:00.000Z';
  const runtimeSecret = makeRuntimeSecret();

  // Write auth.json with FAKE key and email so we prove checkUsable never leaks them
  writeJson(path.join(ctx.home, '.commandcode', 'auth.json'), {
    apiKey: FAKE_KEY,
    userName: FAKE_EMAIL,
    email: FAKE_EMAIL,
    userId: 'usr_1',
  });

  // Also test dirty parked.json reason containing a runtime secret recognised by ledger.scrub and an email
  writeJson(path.join(ctx.configDir, 'pools', 'parked.json'), {
    'commandcode:alice': {
      since: iso(NOW - H),
      until: opensIso,
      reason: 'refused key ' + runtimeSecret + ' for ' + FAKE_EMAIL,
      by: 'test',
    },
  });

  const deps = throwingDeps(NOW);
  const usableBlocked = pools.checkUsable(ctx, 'commandcode:alice', deps);
  assert.strictEqual(usableBlocked.usable, false);
  const checkClean = (label, text) => {
    assert.strictEqual(text.includes(FAKE_KEY), false, label + ' must not contain FAKE key');
    assert.strictEqual(text.includes(String(FAKE_KEY.length)), false, label + ' must not contain key length');
    assert.strictEqual(text.includes(runtimeSecret), false, label + ' must not contain runtime secret');
    assert.strictEqual(text.includes(FAKE_EMAIL), false, label + ' must not contain email');
  };
  checkClean('checkUsable JSON', JSON.stringify(usableBlocked));

  const cliJson = makeIo(true);
  await pools.runCli(ctx, ['usable', 'commandcode:alice', '--json'], cliJson.io, deps);
  assert.strictEqual(cliJson.exitCode, 1);
  checkClean('runCli usable JSON', JSON.stringify(cliJson.json));

  const cliText = makeIo(false);
  await pools.runCli(ctx, ['usable', 'commandcode:alice'], cliText.io, deps);
  assert.strictEqual(cliText.exitCode, 1);
  checkClean('runCli usable text', cliText.text);

  // Production code must not know the FAKE- test marker: a short non-secret label survives intact
  writeJson(path.join(ctx.configDir, 'pools', 'parked.json'), {
    'commandcode:alice': {
      since: iso(NOW - H),
      until: opensIso,
      reason: 'note FAKE-marker-1 kept',
      by: 'test',
    },
  });
  const markerRes = pools.checkUsable(ctx, 'commandcode:alice', deps);
  assert.strictEqual(markerRes.usable, false);
  assert.ok(
    markerRes.reason.includes('FAKE-marker-1'),
    'production code must not strip short FAKE- test marker: ' + markerRes.reason,
  );

  // renderText on blocked weekly row, non-blocked row, and parked row
  const blockedWeekly = pools.makePool(
    {
      source: 'commandcode',
      account: 'alice',
      pool: 'weekly',
      kind: 'window',
      unit: 'usd',
      used: 6.1,
      left: 0,
      total: 6,
      overage: 0.1,
      resetsAt: opensIso,
      asOf: iso(NOW),
      state: 'out',
    },
    NOW,
  );
  const openWeekly = pools.makePool(
    {
      source: 'claude',
      account: 'bob',
      pool: 'weekly',
      kind: 'window',
      unit: 'pct',
      used: 45,
      resetsAt: opensIso,
      asOf: iso(NOW),
      state: 'live',
    },
    NOW,
  );
  const parkedRow = pools.makePool(
    {
      source: 'copilot',
      account: 'dev',
      pool: 'monthly premium requests',
      kind: 'window',
      unit: 'req',
      used: 300,
      left: 0,
      total: 300,
      resetsAt: opensIso,
      asOf: iso(NOW),
      state: 'parked',
    },
    NOW,
  );
  parkedRow.state = 'parked';
  parkedRow.parked = {
    since: iso(NOW - H),
    until: opensIso,
    reason: 'refused ' + runtimeSecret + ' ' + FAKE_EMAIL,
  };

  const rendered = pools.renderText({
    readAt: iso(NOW),
    pools: [blockedWeekly, openWeekly, parkedRow],
    willExpireUnused: [],
  });
  const expectedLocal = fmtExpectedLocal(opensIso);
  assert.ok(
    rendered.includes('weekly cap full, opens ' + expectedLocal),
    'blocked row must show local opening time: ' + rendered,
  );
  // Open row must not get "cap full"
  const bobLine = rendered.split('\n').find((l) => l.includes('bob'));
  assert.ok(bobLine, 'bob row rendered');
  assert.doesNotMatch(bobLine, /\bfull\b/i);
  // Parked row keeps [parked until ...] and shows local opening time
  const copilotLine = rendered.split('\n').find((l) => l.includes('copilot'));
  assert.ok(copilotLine, 'copilot row rendered');
  assert.match(copilotLine, /\[parked until /);
  assert.ok(copilotLine.includes('opens ' + expectedLocal), 'parked row shows local opening time: ' + copilotLine);
  checkClean('renderText', rendered);

  // Short FAKE- marker also survives in renderText
  const markerRow = Object.assign({}, parkedRow, {
    parked: { since: iso(NOW - H), until: opensIso, reason: 'note FAKE-marker-1 kept' },
  });
  const markerRendered = pools.renderText({ readAt: iso(NOW), pools: [markerRow], willExpireUnused: [] });
  assert.ok(
    markerRendered.includes('FAKE-marker-1'),
    'renderText must not strip short FAKE- test marker: ' + markerRendered,
  );

  // Long park reason (> 200 chars): cleaned of secret/email/home, NOT truncated at 160 chars
  const longReason =
    'prefix ' + 'x'.repeat(185) + ' ' + runtimeSecret + ' ' + FAKE_EMAIL + ' ' + ctx.home + '/cfg tail-kept-in-full';
  const longRow = Object.assign({}, parkedRow, {
    parked: { since: iso(NOW - H), until: opensIso, reason: longReason },
  });
  const longRendered = pools.renderText({ readAt: iso(NOW), pools: [longRow], willExpireUnused: [] }, ctx);
  checkClean('renderText long reason', longRendered);
  assert.strictEqual(longRendered.includes(ctx.home), false, 'renderText long reason must not contain ctx.home');
  assert.ok(
    longRendered.includes('tail-kept-in-full'),
    'renderText must print full cleaned park reason without truncating at 160 chars: ' + longRendered,
  );

  // Verify fixed UTC+3 timezone renders exact "weekly cap full, opens 18 Dec 13:24"
  const prevTz = process.env.TZ;
  process.env.TZ = 'Etc/GMT-3';
  t.after(() => {
    if (prevTz === undefined) delete process.env.TZ;
    else process.env.TZ = prevTz;
  });
  const renderedUtcPlus3 = pools.renderText({
    readAt: iso(NOW),
    pools: [blockedWeekly],
    willExpireUnused: [],
  });
  assert.ok(
    renderedUtcPlus3.includes('weekly cap full, opens 18 Dec 13:24'),
    'UTC+3 local opening time must match 18 Dec 13:24: ' + renderedUtcPlus3,
  );
});

test('pools usable: sources without a reader (active/ended/model park, saved reading, unknown source)', async (t) => {
  const ctx = ctxFor(t);
  const opensIso = iso(NOW + 4 * H);

  writeJson(path.join(ctx.configDir, 'pools', 'parked.json'), {
    'deepseek:tokenrouter-2': {
      since: iso(NOW - H),
      until: opensIso,
      reason: 'limit: 429 too many requests',
      by: 'test',
    },
  });

  // Active park for a source without a reader -> exit 1 with opensAt
  const activeJson = makeIo(true);
  await pools.runCli(ctx, ['usable', 'deepseek:tokenrouter-2', '--json'], activeJson.io, throwingDeps(NOW));
  assert.strictEqual(activeJson.exitCode, 1);
  assert.strictEqual(activeJson.json.usable, false);
  assert.strictEqual(activeJson.json.source, 'deepseek');
  assert.strictEqual(activeJson.json.account, 'tokenrouter-2');
  assert.strictEqual(activeJson.json.opensAt, opensIso);

  const activeText = makeIo(false);
  await pools.runCli(ctx, ['usable', 'deepseek:tokenrouter-2'], activeText.io, throwingDeps(NOW));
  assert.strictEqual(activeText.exitCode, 1);
  assert.ok(activeText.text.startsWith('deepseek:tokenrouter-2: not usable'), activeText.text);

  // Ended park for that same source -> exit 0, reason "unknown"
  const endedJson = makeIo(true);
  await pools.runCli(ctx, ['usable', 'deepseek:tokenrouter-2', '--json'], endedJson.io, throwingDeps(NOW + 5 * H));
  assert.strictEqual(endedJson.exitCode, 0);
  assert.strictEqual(endedJson.json.usable, true);
  assert.strictEqual(endedJson.json.reason, 'unknown');
  assert.strictEqual(endedJson.json.opensAt, null);

  const endedText = makeIo(false);
  await pools.runCli(ctx, ['usable', 'deepseek:tokenrouter-2'], endedText.io, throwingDeps(NOW + 5 * H));
  assert.strictEqual(endedText.exitCode, 0);
  assert.strictEqual(endedText.text, 'deepseek:tokenrouter-2: usable (unknown)');

  // Model-specific park makes the source known, does not block the whole account, and direct model target stays exit 2
  writeJson(path.join(ctx.configDir, 'pools', 'parked.json'), {
    'deepseek:tokenrouter-2:deepseek/deepseek-chat': {
      since: iso(NOW - H),
      until: opensIso,
      reason: 'model rate limit',
      by: 'test',
    },
  });
  const modelAcct = makeIo(true);
  await pools.runCli(ctx, ['usable', 'deepseek:tokenrouter-2', '--json'], modelAcct.io, throwingDeps(NOW));
  assert.strictEqual(modelAcct.exitCode, 0);
  assert.strictEqual(modelAcct.json.usable, true);
  assert.strictEqual(modelAcct.json.reason, 'unknown');

  const modelBare = makeIo(true);
  await pools.runCli(ctx, ['usable', 'deepseek', '--json'], modelBare.io, throwingDeps(NOW));
  assert.strictEqual(modelBare.exitCode, 0);
  assert.strictEqual(modelBare.json.usable, true);
  assert.strictEqual(modelBare.json.reason, 'unknown');

  const modelTarget = makeIo(true);
  await pools.runCli(
    ctx,
    ['usable', 'deepseek:tokenrouter-2:deepseek/deepseek-chat', '--json'],
    modelTarget.io,
    throwingDeps(NOW),
  );
  assert.strictEqual(modelTarget.exitCode, 2);

  // Saved readings make a source without a reader known
  writeJson(path.join(ctx.configDir, 'pools', 'records.json'), {
    records: [
      {
        source: 'custompool',
        account: 'main',
        pool: 'credits',
        unit: 'usd',
        used: 1,
        left: 9,
        total: 10,
        expiresAt: null,
        noExpiry: true,
        asOf: iso(NOW - H),
        note: '',
      },
    ],
  });
  writeJson(path.join(ctx.configDir, 'pools', 'last', 'customlast.json'), {
    at: iso(NOW - H),
    who: '["main"]',
    stamp: '',
    rows: [
      pools.makePool(
        {
          source: 'customlast',
          account: 'main',
          pool: 'weekly',
          unit: 'pct',
          used: 20,
          resetsAt: opensIso,
          asOf: iso(NOW - H),
          state: 'live',
        },
        NOW,
      ),
    ],
  });
  const recRes = pools.checkUsable(ctx, 'custompool', throwingDeps(NOW));
  assert.strictEqual(recRes.usable, true);
  assert.strictEqual(recRes.reason, null);

  // Stray pools/last/<source>.json for a source without a recordMark owner is ignored (stays unknown source)
  const strayLast = makeIo(true);
  await pools.runCli(ctx, ['usable', 'customlast', '--json'], strayLast.io, throwingDeps(NOW));
  assert.strictEqual(
    strayLast.exitCode,
    2,
    'stray pools/last/customlast.json without owner must not make source known',
  );

  // Unknown sources (never parked, no saved reading) stay usage errors (exit 2)
  for (const bad of ['never-seen-source', 'deepsek:tokenrouter-2']) {
    const r = makeIo(true);
    await pools.runCli(ctx, ['usable', bad, '--json'], r.io, throwingDeps(NOW));
    assert.strictEqual(r.exitCode, 2, 'expected exit 2 for unknown source ' + bad);
  }
});

test('pools usable: unexpected trouble inside checkUsable exits 0 with unknown and scrubbed warning', async (t) => {
  const ctx = ctxFor(t);
  const runtimeSecret = makeRuntimeSecret();
  const fsBoomDeps = Object.assign(throwingDeps(NOW), {
    fs: {
      readFileSync() {
        throw new Error(
          'EIO reading ' + ctx.home + '/file with ' + runtimeSecret + ' for ' + FAKE_EMAIL + '\nsecond line',
        );
      },
    },
  });

  const checkWarnClean = (label, warnText) => {
    assert.ok(warnText.length > 0, label + ' must emit warning');
    assert.strictEqual(warnText.includes('\n'), false, label + ' warning must be single-line');
    assert.strictEqual(warnText.includes(runtimeSecret), false, label + ' warning must not contain runtime secret');
    assert.strictEqual(warnText.includes(FAKE_EMAIL), false, label + ' warning must not contain email');
    assert.strictEqual(warnText.includes(ctx.home), false, label + ' warning must not contain ctx.home');
  };

  // fs error -> JSON mode exits 0 with exact unknown shape and scrubbed warning
  const fsJson = makeIo(true);
  await pools.runCli(ctx, ['usable', 'claude', '--json'], fsJson.io, fsBoomDeps);
  assert.strictEqual(fsJson.exitCode, 0);
  assert.strictEqual(fsJson.errors, '');
  assert.deepStrictEqual(fsJson.json, {
    target: 'claude',
    source: null,
    account: null,
    usable: true,
    reason: 'unknown',
    opensAt: null,
  });
  checkWarnClean('fs JSON', fsJson.warnings);

  // fs error -> text mode exits 0 with "<target>: usable (unknown)" and scrubbed warning
  const fsText = makeIo(false);
  await pools.runCli(ctx, ['usable', 'deepseek:tokenrouter-2'], fsText.io, fsBoomDeps);
  assert.strictEqual(fsText.exitCode, 0);
  assert.strictEqual(fsText.errors, '');
  assert.strictEqual(fsText.text, 'deepseek:tokenrouter-2: usable (unknown)');
  checkWarnClean('fs text', fsText.warnings);

  // now() error -> JSON and text modes both exit 0 with unknown shape and scrubbed warning
  const nowBoomDeps = Object.assign(throwingDeps(NOW), {
    now() {
      throw new Error('clock boom ' + runtimeSecret);
    },
  });
  const nowJson = makeIo(true);
  await pools.runCli(ctx, ['usable', 'claude', '--json'], nowJson.io, nowBoomDeps);
  assert.strictEqual(nowJson.exitCode, 0);
  assert.strictEqual(nowJson.errors, '');
  assert.deepStrictEqual(nowJson.json, {
    target: 'claude',
    source: null,
    account: null,
    usable: true,
    reason: 'unknown',
    opensAt: null,
  });
  assert.ok(nowJson.warnings.length > 0);
  assert.strictEqual(nowJson.warnings.includes(runtimeSecret), false);

  const nowText = makeIo(false);
  await pools.runCli(ctx, ['usable', 'claude'], nowText.io, nowBoomDeps);
  assert.strictEqual(nowText.exitCode, 0);
  assert.strictEqual(nowText.errors, '');
  assert.strictEqual(nowText.text, 'claude: usable (unknown)');
  assert.ok(nowText.warnings.length > 0);
  assert.strictEqual(nowText.warnings.includes(runtimeSecret), false);

  // Usage errors STILL exit 2 even when deps.fs throws
  for (const argv of [['usable'], ['usable', 'claude:a:b'], ['usable', 'BAD SOURCE']]) {
    const r = makeIo(false);
    await pools.runCli(ctx, argv, r.io, fsBoomDeps);
    assert.strictEqual(r.exitCode, 2, 'expected exit 2 for usage error ' + JSON.stringify(argv));
  }

  // Other subcommands STILL fail with exit 1 on unexpected errors
  const parkRun = makeIo(false);
  await pools.runCli(ctx, ['park', 'copilot', '--by', 'test'], parkRun.io, nowBoomDeps);
  assert.strictEqual(parkRun.exitCode, 1);
  assert.ok(parkRun.errors.length > 0);

  // Real CLI end-to-end: directory at pools/parked.json causes EISDIR in fs.readFileSync
  const eisCtx = ctxFor(t);
  fs.mkdirSync(path.join(eisCtx.configDir, 'pools', 'parked.json'), { recursive: true, mode: 0o700 });
  const env = homeEnv(eisCtx.home);
  const cliJson = spawnSync(process.execPath, [CLI, 'pools', 'usable', 'claude', '--json'], {
    encoding: 'utf8',
    env: env,
  });
  assert.strictEqual(cliJson.status, 0, 'CLI EISDIR JSON must exit 0: ' + cliJson.stderr);
  assert.deepStrictEqual(JSON.parse(cliJson.stdout), {
    schemaVersion: 1,
    target: 'claude',
    source: null,
    account: null,
    usable: true,
    reason: 'unknown',
    opensAt: null,
  });
  assert.ok(cliJson.stderr.trim().length > 0, 'CLI EISDIR JSON must warn on stderr');
  assert.strictEqual(cliJson.stderr.trim().includes('\n'), false, 'CLI EISDIR JSON warning must be single-line');

  const cliText = spawnSync(process.execPath, [CLI, 'pools', 'usable', 'claude'], {
    encoding: 'utf8',
    env: env,
  });
  assert.strictEqual(cliText.status, 0, 'CLI EISDIR text must exit 0: ' + cliText.stderr);
  assert.strictEqual(cliText.stdout, 'claude: usable (unknown)\n');
  assert.ok(cliText.stderr.trim().length > 0, 'CLI EISDIR text must warn on stderr');
  assert.strictEqual(cliText.stderr.trim().includes('\n'), false, 'CLI EISDIR text warning must be single-line');
});

test('pools usable: pools/last/<source>.json respects readLast wholeness and recordMark login', async (t) => {
  const deps = throwingDeps(NOW);
  const opensIso = iso(NOW + 3 * H);
  const otherLoginReason = 'unknown: saved reading belongs to another login';
  const makeAgyRow = (account, used, state) =>
    pools.makePool(
      {
        source: 'agy',
        account: account,
        pool: 'five-hour',
        kind: 'window',
        unit: 'pct',
        used: used,
        resetsAt: opensIso,
        asOf: iso(NOW - 60 * 1000),
        state: state,
      },
      NOW,
    );

  // 1. Login A -> Login B (agy via surfaces/antigravity/active.json)
  {
    const ctx = ctxFor(t);
    const activePath = path.join(ctx.configDir, 'surfaces', 'antigravity', 'active.json');
    writeJson(activePath, { activeSlug: 'login-a' });
    writeJson(path.join(ctx.configDir, 'pools', 'last', 'agy.json'), {
      at: iso(NOW - 60 * 1000),
      who: 'login-a',
      stamp: '',
      rows: [makeAgyRow('login-a', 100, 'out')],
    });

    // Same login: blocked as before
    const sameRes = pools.checkUsable(ctx, 'agy', deps);
    assert.strictEqual(sameRes.usable, false);
    assert.strictEqual(sameRes.opensAt, opensIso);
    const sameCli = makeIo(true);
    await pools.runCli(ctx, ['usable', 'agy', '--json'], sameCli.io, deps);
    assert.strictEqual(sameCli.exitCode, 1);
    assert.strictEqual(sameCli.warnings, '');
    assert.strictEqual(sameCli.json.source, 'agy');

    // Switch active login to login-b: not blocked, reason says saved reading belongs to another login
    writeJson(activePath, { activeSlug: 'login-b' });
    for (const target of ['agy', 'agy:login-b', 'agy:login-a']) {
      const switched = pools.checkUsable(ctx, target, deps);
      assert.strictEqual(switched.usable, true, target + ' must not be blocked after login switch');
      assert.strictEqual(switched.opensAt, null, target + ' opensAt must be null');
      assert.strictEqual(switched.reason, otherLoginReason, target + ' reason must mention another login');
    }
    const switchedJson = makeIo(true);
    await pools.runCli(ctx, ['usable', 'agy', '--json'], switchedJson.io, deps);
    assert.strictEqual(switchedJson.exitCode, 0);
    assert.strictEqual(switchedJson.warnings, '');
    assert.strictEqual(switchedJson.json.source, 'agy');
    assert.strictEqual(switchedJson.json.usable, true);
    assert.strictEqual(switchedJson.json.reason, otherLoginReason);
    assert.strictEqual(switchedJson.json.opensAt, null);

    const switchedText = makeIo(false);
    await pools.runCli(ctx, ['usable', 'agy'], switchedText.io, deps);
    assert.strictEqual(switchedText.exitCode, 0);
    assert.strictEqual(switchedText.warnings, '');
    assert.strictEqual(switchedText.text, 'agy: usable (' + otherLoginReason + ')');

    // Active source park still blocks even when pools/last belongs to another login
    const parkUntil = iso(NOW + 6 * H);
    writeJson(path.join(ctx.configDir, 'pools', 'parked.json'), {
      agy: { since: iso(NOW - H), until: parkUntil, reason: 'rate limited', by: 'test' },
    });
    const parkedRes = pools.checkUsable(ctx, 'agy', deps);
    assert.strictEqual(parkedRes.usable, false);
    assert.strictEqual(parkedRes.opensAt, parkUntil);
  }

  // 2. Non-blocking row saved under login A, then login B signed in
  {
    const ctx = ctxFor(t);
    writeJson(path.join(ctx.configDir, 'surfaces', 'antigravity', 'active.json'), { activeSlug: 'login-b' });
    writeJson(path.join(ctx.configDir, 'pools', 'last', 'agy.json'), {
      at: iso(NOW - 60 * 1000),
      who: 'login-a',
      stamp: '',
      rows: [makeAgyRow('login-a', 20, 'live')],
    });
    const res = pools.checkUsable(ctx, 'agy', deps);
    assert.strictEqual(res.usable, true);
    assert.strictEqual(res.reason, otherLoginReason);
  }

  // 3. Record without `who` (and with who: null / who: '') is no evidence
  for (const variant of [{ name: 'omitted' }, { name: 'null', who: null }, { name: 'empty', who: '' }]) {
    const ctx = ctxFor(t);
    writeJson(path.join(ctx.configDir, 'surfaces', 'antigravity', 'active.json'), { activeSlug: 'login-a' });
    const doc = {
      at: iso(NOW - 60 * 1000),
      stamp: '',
      rows: [makeAgyRow('login-a', 100, 'out')],
    };
    if (variant.name !== 'omitted') doc.who = variant.who;
    writeJson(path.join(ctx.configDir, 'pools', 'last', 'agy.json'), doc);
    const res = pools.checkUsable(ctx, 'agy', deps);
    assert.strictEqual(res.usable, true, variant.name + ' who must not block');
    assert.strictEqual(res.opensAt, null);
    assert.strictEqual(res.reason, otherLoginReason, variant.name + ' who reason');
  }

  // 4. recordMark(ctx, source).who === null never matches (including null === null)
  {
    const ctx = ctxFor(t);
    writeJson(path.join(ctx.configDir, 'pools', 'last', 'agy.json'), {
      at: iso(NOW - 60 * 1000),
      who: null,
      stamp: '',
      rows: [makeAgyRow('login-a', 100, 'out')],
    });
    const agyRes = pools.checkUsable(ctx, 'agy', deps);
    assert.strictEqual(agyRes.usable, true);
    assert.strictEqual(agyRes.opensAt, null);
    assert.strictEqual(agyRes.reason, otherLoginReason);

    const prevGhToken = process.env.GH_TOKEN;
    process.env.GH_TOKEN = 'FAKE-copilot-env-token';
    t.after(() => {
      if (prevGhToken === undefined) delete process.env.GH_TOKEN;
      else process.env.GH_TOKEN = prevGhToken;
    });
    writeJson(path.join(ctx.configDir, 'pools', 'last', 'copilot.json'), {
      at: iso(NOW - 60 * 1000),
      who: '-',
      stamp: '',
      rows: [
        pools.makePool(
          {
            source: 'copilot',
            account: 'dev',
            pool: 'weekly',
            kind: 'window',
            unit: 'pct',
            used: 100,
            resetsAt: opensIso,
            asOf: iso(NOW - 60 * 1000),
            state: 'out',
          },
          NOW,
        ),
      ],
    });
    const cpRes = pools.checkUsable(ctx, 'copilot', deps);
    assert.strictEqual(cpRes.usable, true);
    assert.strictEqual(cpRes.opensAt, null);
    assert.strictEqual(cpRes.reason, otherLoginReason);
  }

  // 5. Non-whole pools/last/<source>.json (same wholeness test as readLast)
  {
    const ctx = ctxFor(t);
    writeJson(path.join(ctx.configDir, 'surfaces', 'antigravity', 'active.json'), { activeSlug: 'login-a' });
    writeJson(path.join(ctx.configDir, 'pools', 'last', 'agy.json'), {
      at: 'not-a-date',
      who: 'login-a',
      stamp: '',
      rows: [makeAgyRow('login-a', 100, 'out')],
    });
    const badAt = pools.checkUsable(ctx, 'agy', deps);
    assert.strictEqual(badAt.usable, true);
    assert.strictEqual(badAt.reason, 'unknown');
    assert.strictEqual(badAt.opensAt, null);

    writeJson(path.join(ctx.configDir, 'pools', 'last', 'agy.json'), {
      at: iso(NOW - 60 * 1000),
      who: 'login-a',
      stamp: '',
      rows: [makeAgyRow('login-a', 100, 'out'), { source: 'agy', account: 'login-a' }],
    });
    const badRow = pools.checkUsable(ctx, 'agy', deps);
    assert.strictEqual(badRow.usable, true);
    assert.strictEqual(badRow.reason, 'unknown');
    assert.strictEqual(badRow.opensAt, null);
  }

  // 6. Claude profile change + coexistence with .usage-cache.json
  {
    const ctxSame = ctxFor(t);
    writeJson(path.join(ctxSame.configDir, 'alice.json'), { name: 'alice' });
    writeJson(path.join(ctxSame.configDir, 'pools', 'last', 'claude.json'), {
      at: iso(NOW - 60 * 1000),
      who: '["alice"]',
      stamp: '',
      rows: [
        pools.makePool(
          {
            source: 'claude',
            account: 'alice',
            pool: '5h',
            unit: 'pct',
            used: 100,
            resetsAt: opensIso,
            asOf: iso(NOW - 60 * 1000),
            state: 'out',
          },
          NOW,
        ),
      ],
    });
    assert.strictEqual(pools.checkUsable(ctxSame, 'claude', deps).usable, false);

    const ctxOther = ctxFor(t);
    writeJson(path.join(ctxOther.configDir, 'bob.json'), { name: 'bob' });
    writeJson(path.join(ctxOther.configDir, 'pools', 'last', 'claude.json'), {
      at: iso(NOW - 60 * 1000),
      who: '["alice"]',
      stamp: '',
      rows: [
        pools.makePool(
          {
            source: 'claude',
            account: 'alice',
            pool: '5h',
            unit: 'pct',
            used: 100,
            resetsAt: opensIso,
            asOf: iso(NOW - 60 * 1000),
            state: 'out',
          },
          NOW,
        ),
      ],
    });
    const afterProfileChange = pools.checkUsable(ctxOther, 'claude', deps);
    assert.strictEqual(afterProfileChange.usable, true);
    assert.strictEqual(afterProfileChange.reason, otherLoginReason);

    writeJson(path.join(ctxOther.configDir, '.usage-cache.json'), {
      bob: {
        at: iso(NOW - 60 * 1000),
        usage: { fiveHour: { pct: 15, resetsAt: opensIso } },
      },
    });
    const bobRes = pools.checkUsable(ctxOther, 'claude:bob', deps);
    assert.strictEqual(bobRes.usable, true);
    assert.strictEqual(bobRes.reason, null);
    const aliceRes = pools.checkUsable(ctxOther, 'claude:alice', deps);
    assert.strictEqual(aliceRes.usable, true);
    assert.strictEqual(aliceRes.reason, otherLoginReason);
  }

  // 7. Dependency failure on pools/last/<source>.json (EISDIR when parked.json is absent)
  {
    const ctx = ctxFor(t);
    fs.mkdirSync(path.join(ctx.configDir, 'pools', 'last', 'agy.json'), { recursive: true, mode: 0o700 });
    const eisJson = makeIo(true);
    await pools.runCli(ctx, ['usable', 'agy', '--json'], eisJson.io, deps);
    assert.strictEqual(eisJson.exitCode, 0);
    assert.strictEqual(eisJson.errors, '');
    assert.deepStrictEqual(eisJson.json, {
      target: 'agy',
      source: null,
      account: null,
      usable: true,
      reason: 'unknown',
      opensAt: null,
    });
    assert.ok(eisJson.warnings.length > 0, 'EISDIR on pools/last/agy.json must warn');
    assert.strictEqual(eisJson.warnings.includes('\n'), false, 'warning must be single-line');
    assert.strictEqual(eisJson.warnings.includes(ctx.home), false, 'warning must scrub ctx.home');
  }
});

// FAB-4850: an account with nothing left to pay with cannot take a job, whatever its windows allow.
function emptyRow(over) {
  return pools.makePool(
    Object.assign(
      { source: 'commandcode', account: 'alice', pool: 'monthly', kind: 'balance', unit: 'usd', used: 10, left: 0 },
      { expiresAt: iso(NOW + 9 * 24 * H), asOf: iso(NOW) },
      over,
    ),
    NOW,
  );
}
function saveCommandCode(ctx, rows) {
  writeJson(path.join(ctx.configDir, 'pools', 'commandcode-usage.json'), { version: 1, readAt: iso(NOW), rows: rows });
}

test('pools usable: a used-up balance blocks the account; another live balance, an old or an over one does not', async (t) => {
  const ctx = ctxFor(t);
  const ask = (target, at) => pools.checkUsable(ctx, target, throwingDeps(at));
  const open = {
    pool: 'weekly',
    kind: 'window',
    used: 1,
    left: 5,
    total: 6,
    resetsAt: iso(NOW + 30 * H),
    expiresAt: null,
  };
  saveCommandCode(ctx, [emptyRow(), emptyRow(open)]);
  const r = ask('commandcode');
  assert.deepStrictEqual([r.usable, r.opensAt], [false, iso(NOW + 9 * 24 * H)]);
  assert.match(r.reason, /^monthly balance used up, opens /);
  const cap = makeIo(false);
  await pools.runCli(ctx, ['usable', 'commandcode'], cap.io, throwingDeps(NOW));
  assert.strictEqual(cap.exitCode, 1);

  // the reading grows old, or its period ends: it says nothing any more
  assert.strictEqual(ask('commandcode', NOW + H).usable, false);
  assert.strictEqual(ask('commandcode', NOW + 3 * H).usable, true);
  saveCommandCode(ctx, [emptyRow({ expiresAt: iso(NOW + H) })]);
  assert.strictEqual(ask('commandcode', NOW + 1.5 * H).usable, true);
  for (const state of ['stale', 'ended', 'unknown']) {
    saveCommandCode(ctx, [Object.assign(emptyRow(), { state: state })]);
    assert.strictEqual(ask('commandcode').usable, true, state);
  }
  // money left in another live balance of the same account, but not in another account's
  saveCommandCode(ctx, [emptyRow(), emptyRow({ pool: 'extra', used: 0, left: 2 })]);
  assert.strictEqual(ask('commandcode:alice').usable, true);
  saveCommandCode(ctx, [emptyRow(), emptyRow({ account: 'bob', left: 2 })]);
  assert.strictEqual(ask('commandcode:alice').usable, false);
  assert.strictEqual(ask('commandcode').usable, true);
});

test('pools usable: an empty balance without a renewal date has no opening time; Kiro may run past its limit', (t) => {
  const ctx = ctxFor(t);
  const ask = (target) => pools.checkUsable(ctx, target, throwingDeps(NOW));
  writeJson(path.join(ctx.configDir, 'pools', 'qoder-usage.json'), {
    result: { raw_ok: true, plan: 'Free', credits_used: 700, credits_total: 700, credits_left: 0, read_at: iso(NOW) },
  });
  const q = ask('qoder');
  assert.deepStrictEqual([q.usable, q.opensAt], [false, null]);
  assert.match(q.reason, /opens when credit is added/);
  pools.recordPool(ctx, { source: 'router', account: 'a', pool: 'credit', left: 0, noExpiry: true }, { nowMs: NOW });
  assert.strictEqual(ask('router:a').usable, false);
  pools.recordPool(ctx, { source: 'kiro', account: 'spare', pool: 'monthly', left: 0, noExpiry: true }, { nowMs: NOW });
  assert.strictEqual(ask('kiro:spare').usable, true);
});
