// The keyflip ledger: canonical fields only, no secret or email ever written, filters, monthly rotation,
// and exactly one event of the right kind for every switch step and capture.
import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import { makeCtx, writeClaude, assertPrivateMode } from './helpers.js';
import * as ledger from '../src/ledger.js';
import * as profiles from '../src/profiles.js';
import * as journal from '../src/kfagent/journal.js';
import * as core from '../src/core.js';
import { randomAlnum, randomJwt, randomOpaque, randomToken } from './fake-secret.js'; // Group A (ledger scrub test): runtime random values

const T0 = Date.UTC(2026, 11, 1, 12, 0, 0); // 2026-12-01T12:00:00Z

function ledgerText(ctx) {
  const dir = ledger.ledgerDir(ctx);
  if (!fs.existsSync(dir)) return '';
  return fs
    .readdirSync(dir)
    .map(function (f) {
      return fs.readFileSync(path.join(dir, f), 'utf8');
    })
    .join('');
}

// Token-like strings and email addresses: none may ever appear in the ledger.
const SECRET_PATTERNS = [
  /sk-ant-[A-Za-z0-9_-]{6,}/,
  /\beyJ[A-Za-z0-9_-]{8,}\./,
  /\bghp_[A-Za-z0-9]{8,}/,
  /Bearer\s+(?!\[REDACTED\])[A-Za-z0-9._-]{8,}/,
  /hunter2/,
  /sessionKey-[A-Za-z0-9]/,
  /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/,
];
function assertNoSecrets(text) {
  SECRET_PATTERNS.forEach(function (re) {
    assert.ok(!re.test(text), 'ledger leaks ' + re + ':\n' + text);
  });
}

test('append writes one canonical line per event to the UTC month file, 0600, unknown keys dropped', function () {
  const ctx = makeCtx();
  const line = ledger.append(
    ctx,
    {
      kind: 'job.start',
      tool: 'kiro',
      owner: 'kiro:test',
      job_id: 'j-1',
      pid: 42,
      result: 'started',
      prompt: 'SECRET PROMPT',
    },
    { nowMs: T0 },
  );
  assert.deepStrictEqual(Object.keys(line), ledger.FIELDS);
  assert.strictEqual(line.ts, '2026-12-01T12:00:00.000Z');
  const file = path.join(ledger.ledgerDir(ctx), '2026-12.jsonl');
  assertPrivateMode(file);
  const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
  assert.strictEqual(lines.length, 1);
  assert.ok(lines[0].indexOf('SECRET PROMPT') === -1, 'a field outside the whitelist never reaches the ledger');
  assert.strictEqual(ledger.append(ctx, { kind: 'no.such.kind' }), null, 'unknown kinds are refused');
  assert.strictEqual(fs.readFileSync(file, 'utf8').trim().split('\n').length, 1);
});

test('privacy: tokens, cookies, passwords and emails never reach the ledger; emails become the account slug', function () {
  // Group A: secret scrubbing (random values per run)
  const oat = randomToken('sk-ant-oat01-', 20);
  const bearer = randomAlnum(20);
  const pwd = randomAlnum(12);
  const sessionKey = 'sessionKey-' + randomAlnum(12);
  const gh = randomToken('ghp_', 36);
  const jwtTok = randomJwt();
  const opaque = randomOpaque(44);
  const ctx = makeCtx();
  profiles.write(ctx.configDir, { name: 'work', email: 'owner@example.com' });
  ledger.append(ctx, {
    kind: 'account.refresh',
    tool: 'claude',
    account: 'owner@example.com',
    owner: 'script:owner@example.com',
    result: 'failed',
    reason:
      'refresh failed for owner@example.com with ' +
      oat +
      ' Bearer ' +
      bearer +
      ' password=' +
      pwd +
      ' ' +
      sessionKey +
      ' ' +
      gh +
      ' stranger@example.com ' +
      jwtTok +
      ' opaque ' +
      opaque,
  });
  const text = ledgerText(ctx);
  assertNoSecrets(text);
  [oat, bearer, pwd, sessionKey, gh, jwtTok, opaque].forEach(function (sec) {
    assert.strictEqual(text.indexOf(sec), -1, 'ledger leaked runtime secret');
  });
  const ev = ledger.query(ctx)[0];
  assert.strictEqual(ev.account, 'work', 'the email became the account slug');
  assert.strictEqual(ev.owner, 'script:work');
  assert.ok(ev.reason.indexOf('[email]') !== -1, 'an email of no saved account is masked');
  assert.ok(ev.reason.length <= 300);
});

test('query filters by tool, kind (exact and family), owner (whole, tool or name part), account and time', function () {
  const ctx = makeCtx();
  const H = 3600e3;
  ledger.append(ctx, { kind: 'job.start', tool: 'kiro', owner: 'kiro:a', job_id: 'j1' }, { nowMs: T0 - 5 * H });
  ledger.append(ctx, { kind: 'job.exit', tool: 'kiro', owner: 'kiro:a', job_id: 'j1' }, { nowMs: T0 - 4 * H });
  ledger.append(ctx, { kind: 'job.start', tool: 'codex', owner: 'codex:b', job_id: 'j2' }, { nowMs: T0 - 1 * H });
  ledger.append(ctx, { kind: 'switch.swap', tool: 'claude', account: 'work', surface: 'cli' }, { nowMs: T0 - 0.5 * H });
  ledger.append(ctx, { kind: 'job.critical.enter', tool: 'codex', owner: 'codex:b', job_id: 'j2' }, { nowMs: T0 });
  const kinds = function (q) {
    return ledger.query(ctx, Object.assign({ nowMs: T0 }, q)).map(function (e) {
      return e.kind;
    });
  };
  assert.deepStrictEqual(kinds({ tool: 'kiro' }), ['job.start', 'job.exit']);
  assert.deepStrictEqual(kinds({ kind: 'job.start' }), ['job.start', 'job.start']);
  assert.deepStrictEqual(kinds({ kind: 'job' }), ['job.start', 'job.exit', 'job.start', 'job.critical.enter']);
  assert.deepStrictEqual(kinds({ kind: 'switch.*' }), ['switch.swap']);
  assert.deepStrictEqual(kinds({ owner: 'codex:b' }), ['job.start', 'job.critical.enter']);
  assert.deepStrictEqual(kinds({ owner: 'kiro' }), ['job.start', 'job.exit'], 'the tool part of an owner');
  assert.deepStrictEqual(kinds({ owner: 'b' }), ['job.start', 'job.critical.enter'], 'the name part of an owner');
  assert.deepStrictEqual(kinds({ account: 'work' }), ['switch.swap']);
  assert.deepStrictEqual(kinds({ since: '2h' }), ['job.start', 'switch.swap', 'job.critical.enter']);
  assert.deepStrictEqual(kinds({ since: '2h', tool: 'codex', kind: 'job.start' }), ['job.start']);
  assert.deepStrictEqual(kinds({ until: new Date(T0 - 4 * H).toISOString() }), ['job.start', 'job.exit']);
  assert.deepStrictEqual(kinds({ limit: 2 }), ['switch.swap', 'job.critical.enter'], 'limit keeps the newest');
  assert.throws(function () {
    ledger.query(ctx, { since: 'yesterday-ish' });
  }, /cannot read --since/);
});

test('rotation: one file per month, the newest 12 months are kept', function () {
  const ctx = makeCtx();
  const dir = ledger.ledgerDir(ctx);
  fs.mkdirSync(dir, { recursive: true });
  // 2025-09 .. 2026-11 (15 months) already there.
  for (let i = 0; i < 15; i++) {
    const d = new Date(Date.UTC(2025, 8 + i, 15));
    fs.writeFileSync(path.join(dir, ledger.monthOf(d.getTime()) + '.jsonl'), '');
  }
  ledger.append(ctx, { kind: 'autoswitch.tick', tool: 'claude' }, { nowMs: T0 }); // starts 2026-12
  const files = fs.readdirSync(dir).sort();
  assert.strictEqual(files.length, 12);
  assert.strictEqual(files[0], '2026-01.jsonl');
  assert.strictEqual(files[files.length - 1], '2026-12.jsonl');
});

test('every desktop switch step writes exactly one ledger event of the right kind', function () {
  const ctx = makeCtx();
  profiles.write(ctx.configDir, { name: 'work', email: 'owner@example.com' });
  const rec = journal.open(ctx, { target: 'work', trigger: 'autoswitch', nowMs: T0 });
  const steps = [
    ['prepare', 'done', null],
    ['notice', 'done', 'switch.wait'],
    ['turn_edge', 'waiting', 'switch.wait'],
    ['turn_edge', 'done', 'switch.wait'],
    ['quit', 'done', 'switch.quit'],
    ['swap', 'done', 'switch.swap'],
    ['open', 'done', 'switch.open'],
    ['verify', 'done', 'switch.verify'],
    ['resume', 'done', null],
    ['close', 'done', null],
  ];
  const expected = ['switch.request'];
  steps.forEach(function (s) {
    journal.advance(ctx, rec.id, s[0], {
      status: s[1],
      reason: s[0] === 'turn_edge' ? 'a turn is running for owner@example.com' : undefined,
    });
    if (s[2]) expected.push(s[2]);
  });
  journal.close(ctx, rec.id, 'completed');
  let evs = ledger.query(ctx);
  assert.deepStrictEqual(
    evs.map(function (e) {
      return e.kind;
    }),
    expected,
  );
  evs.forEach(function (e) {
    assert.strictEqual(e.tool, 'claude-desktop');
    assert.strictEqual(e.surface, 'desktop');
    assert.strictEqual(e.account, 'work');
    assert.strictEqual(e.owner, 'keyflip:autoswitch');
  });
  const waiting = evs.filter(function (e) {
    return e.kind === 'switch.wait' && e.result === 'waiting';
  });
  assert.strictEqual(waiting.length, 1);
  assert.ok(/a turn is running/.test(waiting[0].reason), 'the reason it waits is recorded');

  // A flow that ends without completing is one switch.fail.
  const rec2 = journal.open(ctx, { target: 'work' });
  journal.advance(ctx, rec2.id, 'quit', { status: 'failed', reason: 'Claude Desktop did not quit' });
  journal.close(ctx, rec2.id, 'quit-failed', { reason: 'Claude Desktop did not quit' });
  evs = ledger.query(ctx).slice(expected.length);
  assert.deepStrictEqual(
    evs.map(function (e) {
      return e.kind + ':' + e.result;
    }),
    ['switch.request:open', 'switch.quit:failed', 'switch.fail:quit-failed'],
  );
  assertNoSecrets(ledgerText(ctx));
});

// Group B helper: takes whole FAKE literals without split-literal assembly.
function blob(accessToken, refreshToken) {
  return JSON.stringify({
    claudeAiOauth: {
      accessToken: accessToken,
      refreshToken: refreshToken,
      expiresAt: Date.UTC(2030, 0, 1),
      scopes: ['user:inference', 'user:profile'],
    },
  });
}

test('a CLI capture is one account.capture and a CLI switch one switch.swap, with no token or email', function () {
  // Group B: whole FAKE literals
  const ctx = makeCtx();
  ctx.store.setLive(blob('sk-ant-FAKE-a1', 'sk-ant-FAKE-r1'));
  writeClaude(ctx, { oauthAccount: { emailAddress: 'a@example.com', accountUuid: 'u-a' }, userID: 'x' });
  core.saveAs(ctx, 'alpha');
  ctx.store.setLive(blob('sk-ant-FAKE-a2', 'sk-ant-FAKE-r2'));
  writeClaude(ctx, { oauthAccount: { emailAddress: 'b@example.com', accountUuid: 'u-b' }, userID: 'y' });
  core.saveAs(ctx, 'beta');
  core.performSwitch(ctx, 'alpha');
  const evs = ledger.query(ctx);
  assert.deepStrictEqual(
    evs.map(function (e) {
      return e.kind + ':' + e.account + ':' + e.surface;
    }),
    ['account.capture:alpha:cli', 'account.capture:beta:cli', 'switch.swap:alpha:cli'],
  );
  assertNoSecrets(ledgerText(ctx));
});

test('pool.parked and pool.reset are valid ledger kinds and append cleanly', function () {
  const ctx = makeCtx();
  assert.ok(ledger.KINDS.indexOf('pool.parked') !== -1, 'pool.parked in KINDS');
  assert.ok(ledger.KINDS.indexOf('pool.reset') !== -1, 'pool.reset in KINDS');
  const parked = ledger.append(
    ctx,
    {
      kind: 'pool.parked',
      tool: 'copilot',
      account: null,
      owner: 'script:worker',
      result: 'parked',
      reason: 'until=2027-01-01T00:00:00.000Z cause=pattern 0',
    },
    { nowMs: T0 },
  );
  const reset = ledger.append(
    ctx,
    {
      kind: 'pool.reset',
      tool: 'copilot',
      account: null,
      owner: 'script:worker',
      result: 'expired',
      reason: 'until=2027-01-01T00:00:00.000Z cause=expired',
    },
    { nowMs: T0 + 1000 },
  );
  assert.ok(parked && reset);
  const evs = ledger.query(ctx, { kind: 'pool' });
  assert.deepStrictEqual(
    evs.map(function (e) {
      return e.kind + ':' + e.result;
    }),
    ['pool.parked:parked', 'pool.reset:expired'],
  );
});

test('job.light and job.unlight are valid ledger kinds and append cleanly', function () {
  const ctx = makeCtx();
  assert.ok(ledger.KINDS.indexOf('job.light') !== -1, 'job.light in KINDS');
  assert.ok(ledger.KINDS.indexOf('job.unlight') !== -1, 'job.unlight in KINDS');
  const childId = 'j-20261211-120000-000001';
  const lit = ledger.append(
    ctx,
    {
      kind: 'job.light',
      tool: 'script',
      account: null,
      surface: 'runner',
      owner: 'script:parent',
      job_id: 'j-20261211-120000-000000',
      pid: 41001,
      result: 'light',
      reason: 'by=child child=' + childId,
    },
    { nowMs: T0 },
  );
  const unlit = ledger.append(
    ctx,
    {
      kind: 'job.unlight',
      tool: 'script',
      account: null,
      surface: 'runner',
      owner: 'script:parent',
      job_id: 'j-20261211-120000-000000',
      pid: 41001,
      result: 'counted',
      reason: 'by=child child=' + childId,
    },
    { nowMs: T0 + 1000 },
  );
  assert.ok(lit && unlit);
  const evs = ledger.query(ctx, { kind: 'job' });
  assert.deepStrictEqual(
    evs.map(function (e) {
      return [e.kind, e.result, e.reason, e.surface, e.job_id, e.pid];
    }),
    [
      ['job.light', 'light', 'by=child child=' + childId, 'runner', 'j-20261211-120000-000000', 41001],
      ['job.unlight', 'counted', 'by=child child=' + childId, 'runner', 'j-20261211-120000-000000', 41001],
    ],
  );
});
