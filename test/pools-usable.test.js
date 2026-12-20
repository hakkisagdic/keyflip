// Tests for `keyflip pools usable` and local opening time on blocked rows (FAB-4850, slice 2).
import test from 'node:test';
import assert from 'node:assert';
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
  let json = null;
  let exitCode = 0;
  return {
    io: {
      JSON_MODE: !!jsonMode,
      print: (s) => out.push(String(s)),
      jsonOut: (obj) => {
        json = obj;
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
  assert.strictEqual(run.json.usable, true);
});

test('pools usable: exit codes for usable, blocked, missing reading, and invalid/missing source', async (t) => {
  const ctx = ctxFor(t);
  const deps = throwingDeps(NOW);

  // Missing reading at all -> exit 0 with reason "unknown"
  const missingJson = makeIo(true);
  await pools.runCli(ctx, ['usable', 'commandcode', '--json'], missingJson.io, deps);
  assert.strictEqual(missingJson.exitCode, 0);
  assert.strictEqual(missingJson.json.usable, true);
  assert.strictEqual(missingJson.json.reason, 'unknown');
  assert.strictEqual(missingJson.json.opensAt, null);

  const missingText = makeIo(false);
  await pools.runCli(ctx, ['usable', 'commandcode'], missingText.io, deps);
  assert.strictEqual(missingText.exitCode, 0);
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
  assert.strictEqual(okRun.json.usable, true);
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

test('pools renderText & redaction: blocked row shows local opening time and leaks no key, length, or email', (t) => {
  const ctx = ctxFor(t);
  const opensIso = '2026-12-18T10:24:00.000Z';

  // Write auth.json with FAKE key and email so we prove checkUsable never leaks them
  writeJson(path.join(ctx.home, '.commandcode', 'auth.json'), {
    apiKey: FAKE_KEY,
    userName: FAKE_EMAIL,
    email: FAKE_EMAIL,
    userId: 'usr_1',
  });

  // Also test dirty parked.json reason containing FAKE key and email
  writeJson(path.join(ctx.configDir, 'pools', 'parked.json'), {
    'commandcode:alice': {
      since: iso(NOW - H),
      until: opensIso,
      reason: 'refused key ' + FAKE_KEY + ' for ' + FAKE_EMAIL,
      by: 'test',
    },
  });

  const usableBlocked = pools.checkUsable(ctx, 'commandcode:alice', throwingDeps(NOW));
  assert.strictEqual(usableBlocked.usable, false);
  const checkClean = (label, text) => {
    assert.strictEqual(text.includes(FAKE_KEY), false, label + ' must not contain FAKE key');
    assert.strictEqual(text.includes(String(FAKE_KEY.length)), false, label + ' must not contain key length');
    assert.strictEqual(text.includes(FAKE_EMAIL), false, label + ' must not contain email');
  };
  checkClean('checkUsable JSON', JSON.stringify(usableBlocked));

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
    reason: 'refused ' + FAKE_KEY + ' ' + FAKE_EMAIL,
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
