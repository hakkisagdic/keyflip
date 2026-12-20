import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';
import { fileURLToPath, pathToFileURL } from 'url';
import { makeCtx, assertPrivateMode } from './helpers.js';
import * as rules from '../src/kfagent/rules.js';
import * as replay from '../src/kfagent/replay.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI_BIN = path.join(ROOT, 'bin', 'keyflip.js');
const FIXTURE_DIR = path.join(ROOT, 'test', 'fixtures', 'autoswitch-log');
const SAMPLE_LOG = path.join(FIXTURE_DIR, 'sample.log');

function withTempCtx(fn, overrides) {
  const ctx = makeCtx(overrides);
  return Promise.resolve()
    .then(function () {
      return fn(ctx);
    })
    .finally(function () {
      fs.rmSync(ctx.home, { recursive: true, force: true });
    });
}

function runCli(ctx, args, opts) {
  opts = opts || {};
  const env = Object.assign({}, process.env, {
    HOME: ctx.home,
    KEYFLIP_CONFIG_DIR: ctx.configDir,
    CLAUDE_CONFIG_DIR: ctx.claudeDir,
    KEYFLIP_VCS: 'off',
  });
  if (opts.allowLoopback) {
    delete env.KEYFLIP_TEST_OFFLINE;
  } else {
    env.KEYFLIP_TEST_OFFLINE = '1';
  }
  const nodeArgs = [];
  if (opts.preload) {
    nodeArgs.push('--import', pathToFileURL(opts.preload).href);
  }
  nodeArgs.push(CLI_BIN);
  return spawnSync(process.execPath, nodeArgs.concat(args), {
    cwd: ROOT,
    env: env,
    encoding: 'utf8',
    timeout: 120000, // a kill cap only: a loaded machine must not turn a slow start into a null exit status
  });
}

test('K4 fixture scan: fixtures folder has no emails, tokens, user paths, or real names', function () {
  const files = fs.readdirSync(FIXTURE_DIR);
  assert.ok(files.length > 0);
  const patterns = [
    /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/,
    /\/Users\/[^\s]+/,
    /\/home\/[^\s]+/,
    /[A-Za-z]:\\Users\\[^\s]+/,
    /sk-ant-[A-Za-z0-9_-]{6,}/,
    /\b(?:ghp|gho|github_pat|xox[baprs]|tok)_[A-Za-z0-9_-]{6,}\b/,
  ];
  files.forEach(function (file) {
    const content = fs.readFileSync(path.join(FIXTURE_DIR, file), 'utf8');
    patterns.forEach(function (re) {
      assert.strictEqual(re.test(content), false, 'fixture ' + file + ' matched forbidden pattern ' + re);
    });
  });
});

test('parseLog parses every autoswitch line family and masks account labels', function () {
  const raw = fs.readFileSync(SAMPLE_LOG, 'utf8');
  const parsed = replay.parseLog(raw);

  assert.ok(parsed.stats.lines >= 12);
  assert.strictEqual(parsed.stats.usageUnknown, 1);
  assert.ok(parsed.stats.k1 >= 3, 'expected K1 cases (switch + threshold/weekly + high usage)');
  assert.strictEqual(parsed.stats.k2, 2);
  assert.strictEqual(parsed.stats.k3, 6);

  const k2Cases = parsed.cases.filter((c) => c.point === 'K2');
  assert.strictEqual(k2Cases[0].state.busyCount, 2);
  assert.strictEqual(k2Cases[0].state.blockedByInterval, false);
  assert.strictEqual(k2Cases[1].state.busyCount, 1);

  const k1Zero = parsed.cases.filter((c) => c.point === 'K1' && c.state.candidates.length === 0);
  assert.strictEqual(k1Zero.length, 2);

  // Every masked label in parsed states is acct-N
  parsed.cases.forEach(function (c) {
    if (c.state.account) assert.match(c.state.account, /^acct-\d+$/);
    if (Array.isArray(c.state.candidates)) {
      c.state.candidates.forEach(function (cand) {
        assert.match(cand.name, /^acct-\d+$/);
      });
    }
  });
});

test('generateSyntheticK3Anomalies emits 20 anomaly cases covering pct>100, pct<0, and drops', function () {
  const syn = replay.generateSyntheticK3Anomalies();
  assert.strictEqual(syn.length, 20);
  let gt100 = 0;
  let lt0 = 0;
  let drops = 0;
  syn.forEach(function (item) {
    assert.strictEqual(item.point, 'K3');
    assert.strictEqual(item.synthetic, true);
    assert.strictEqual(rules.ruleFor('K3', item.state), 'anomaly');
    assert.match(item.state.account, /^acct-\d+$/);
    if (item.state.pct > 100) gt100++;
    else if (item.state.pct < 0) lt0++;
    else if (typeof item.state.prevPct === 'number' && item.state.pct < item.state.prevPct && !item.state.resetOccurred)
      drops++;
  });
  assert.ok(gt100 > 0);
  assert.ok(lt0 > 0);
  assert.ok(drops > 0);
  assert.strictEqual(gt100 + lt0 + drops, 20);
});

test('percentile computes p50 and p95 accurately', function () {
  assert.strictEqual(replay.percentile([], 50), null);
  assert.strictEqual(replay.percentile([12], 95), 12);
  const vals = Array.from({ length: 20 }, function (_, i) {
    return (i + 1) * 10;
  });
  assert.strictEqual(replay.percentile(vals, 50), 100);
  assert.strictEqual(replay.percentile(vals, 95), 190);
});

test('K3 & K4: runAb reports per-arm metrics, unavailable arm, and masked mismatches file', async function () {
  await withTempCtx(async function (ctx) {
    const aliceEmail = 'alice' + '@example.test';
    const bobEmail = 'bob' + '@example.test';
    const logWithEmails = [
      '[09:00:00] ' + aliceEmail + ': 40% used - ok',
      '[09:05:00] ' + bobEmail + ': 15% used - ok',
      '[09:10:00] ' + aliceEmail + ': 95% used - ok',
      '[09:15:00] desktop: deferred - Desktop Claude Code session(s) working: s1, s2',
      '[09:20:00] switched: ' + aliceEmail + ' -> ' + bobEmail + ' (usage crossed 95%)',
    ].join('\n');

    const mismatchFile = path.join(ctx.configDir, 'agent', 'test-mismatches.jsonl');

    const fakeFetch = async function (url, init) {
      const body = JSON.parse(init.body);
      if (url.endsWith('/v1/chat/completions')) {
        // Arm B: always answers 'normal' for K3 (so mismatches synthetic anomalies) and 'now' for K2
        const enumVals = body.response_format.json_schema.schema.properties.choice.enum;
        const pick = enumVals.indexOf('now') !== -1 ? 'now' : enumVals[0];
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ choices: [{ message: { content: JSON.stringify({ choice: pick }) } }] }),
        };
      }
      if (url.endsWith('/v1/systemone')) {
        if (body.model === 'laya:multilingual') {
          // Arm C: returns off-enum once in a while, otherwise agrees on K3 anomalies
          const qText = body.questions[0].text;
          const opts = body.questions[0].options;
          if (qText.startsWith('K2')) {
            return { ok: true, status: 200, text: async () => JSON.stringify({ answers: ['not-an-option'] }) };
          }
          if (
            qText.startsWith('K3') &&
            (qText.includes('pct=-') || qText.includes('pct=1') || qText.includes('prevPct=65'))
          ) {
            return { ok: true, status: 200, text: async () => JSON.stringify({ choice: 'anomaly' }) };
          }
          return { ok: true, status: 200, text: async () => JSON.stringify({ choice: opts[0] }) };
        }
        // Arm D: unreachable
        const err = new Error('connect ECONNREFUSED');
        err.code = 'ECONNREFUSED';
        throw err;
      }
      return { ok: false, status: 404, text: async () => '{}' };
    };

    const report = await replay.runAb(ctx, {
      logText: logWithEmails,
      arms: ['A', 'B', 'C', 'D'],
      endpoint: 'http://127.0.0.1:8787',
      timeoutMs: 500,
      fetch: fakeFetch,
      mismatchesPath: mismatchFile,
    });

    assert.strictEqual(report.k4Status, 'no K4 data in this log');
    assert.strictEqual(report.syntheticK3Count, 20);
    assert.strictEqual(report.arms.A.status, 'ok');
    assert.strictEqual(report.arms.A.overall.agreementPct, 100);
    assert.strictEqual(report.arms.A.overall.p50Ms, 0);
    assert.strictEqual(report.arms.A.points.K3.k3HitRatePct, 100);
    assert.strictEqual(report.arms.A.points.K4.skipped, true);

    assert.strictEqual(report.arms.B.status, 'ok');
    assert.strictEqual(report.arms.B.points.K3.k3HitRatePct, 0);
    assert.strictEqual(typeof report.arms.B.overall.p50Ms, 'number');
    assert.strictEqual(typeof report.arms.B.overall.p95Ms, 'number');

    assert.strictEqual(report.arms.C.status, 'ok');
    assert.strictEqual(report.arms.C.overall.offEnum, 1);

    assert.strictEqual(report.arms.D.status, 'unavailable');
    assert.strictEqual(report.arms.D.overall, null);

    // K4 mismatch file check: mode 0600, no raw emails, only acct-N labels
    assert.ok(fs.existsSync(mismatchFile));
    assertPrivateMode(mismatchFile);
    const mRaw = fs.readFileSync(mismatchFile, 'utf8');
    assert.strictEqual(mRaw.includes(aliceEmail), false);
    assert.strictEqual(mRaw.includes(bobEmail), false);
    assert.strictEqual(mRaw.includes('@'), false);
    const rows = mRaw
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    assert.ok(rows.length > 0);
    rows.forEach(function (row) {
      if (row.state && row.state.account) assert.match(row.state.account, /^acct-\d+$/);
      if (row.state && Array.isArray(row.state.candidates)) {
        row.state.candidates.forEach((c) => assert.match(c.name, /^acct-\d+$/));
      }
      if (row.point === 'K1') {
        if (row.rule) assert.match(row.rule, /^acct-\d+$/);
        if (row.modelChoice) assert.match(row.modelChoice, /^acct-\d+$/);
      }
    });
  });
});

test('K3 & K6 CLI: agent ab --json and human output with fake fetch and offline Arm A', async function () {
  await withTempCtx(async function (ctx) {
    const preloadPath = path.join(ctx.home, 'fake-fetch.mjs');
    fs.writeFileSync(
      preloadPath,
      [
        'globalThis.fetch = async function (url, init) {',
        '  const parsed = init && init.body ? JSON.parse(init.body) : {};',
        '  if (String(url).endsWith("/v1/chat/completions")) {',
        '    const enumVals = parsed.response_format.json_schema.schema.properties.choice.enum;',
        '    const choice = enumVals.indexOf("wait") !== -1 ? "wait" : enumVals[0];',
        '    return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content: JSON.stringify({ choice }) } }] }) };',
        '  }',
        '  if (String(url).endsWith("/v1/systemone")) {',
        '    if (parsed.model === "laya:multilingual") {',
        '      const opts = parsed.questions[0].options;',
        '      return { ok: true, status: 200, text: async () => JSON.stringify({ answers: [opts[0]] }) };',
        '    }',
        '    return { ok: false, status: 503, text: async () => JSON.stringify({ error: "model unavailable" }) };',
        '  }',
        '  return { ok: false, status: 404, text: async () => "{}" };',
        '};',
      ].join('\n'),
    );

    const mismatchOut = path.join(ctx.configDir, 'agent', 'cli-mismatches.jsonl');
    const resJson = runCli(
      ctx,
      [
        'agent',
        'ab',
        '--log',
        SAMPLE_LOG,
        '--arms',
        'A,B,C,D',
        '--endpoint',
        'http://127.0.0.1:8787',
        '--mismatches',
        mismatchOut,
        '--json',
      ],
      { allowLoopback: true, preload: preloadPath },
    );
    assert.strictEqual(resJson.status, 0, resJson.stderr);
    const data = JSON.parse(resJson.stdout);
    assert.strictEqual(data.arms.A.status, 'ok');
    assert.strictEqual(data.arms.B.status, 'ok');
    assert.strictEqual(data.arms.C.status, 'ok');
    assert.strictEqual(data.arms.D.status, 'unavailable');
    assert.strictEqual(data.arms.A.points.K3.k3HitRatePct, 100);
    assert.strictEqual(data.k4Status, 'no K4 data in this log');
    assert.strictEqual(data.winner.leavesShadow, false);
    assert.ok(data.winner.summaryLine.includes('no arm leaves shadow'));

    // K6: human-readable output (offline Arm A)
    const resHuman = runCli(ctx, ['agent', 'ab', '--log', SAMPLE_LOG, '--arms', 'A']);
    assert.strictEqual(resHuman.status, 0, resHuman.stderr);
    const outLines = resHuman.stdout.trim().split('\n');
    const lastLine = outLines[outLines.length - 1];
    assert.ok(resHuman.stdout.includes('no K4 data in this log'));
    assert.ok(lastLine.includes('no arm leaves shadow: owner labels missing'), 'unexpected last line: ' + lastLine);
  });
});

test('optional --k4 file enables K4 evaluation without inventing log data', async function () {
  await withTempCtx(async function (ctx) {
    const k4File = path.join(ctx.home, 'k4-cases.json');
    fs.writeFileSync(
      k4File,
      JSON.stringify([
        { context: 'quit', buttons: ['Quit', 'Cancel'] },
        { context: 'quit', hasPasswordField: true, buttons: ['Quit'] },
      ]),
    );
    const report = await replay.runAb(ctx, {
      logPath: SAMPLE_LOG,
      arms: ['A'],
      k4Path: k4File,
      writeMismatches: false,
    });
    assert.strictEqual(report.k4Status, 'loaded from --k4');
    assert.strictEqual(report.arms.A.points.K4.total, 2);
    assert.strictEqual(report.arms.A.points.K4.skipped, false);
    assert.strictEqual(report.arms.A.points.K4.agreementPct, 100);
  });
});

test('parseLog accepts both ISO 8601 local timestamps and legacy [HH:MM:SS] prefixes', function () {
  const isoLog = [
    '[2026-12-16T02:30:05+03:00] acctOne: 96% used — ok',
    '[2026-12-16T02:35:05+03:00] ⇄ switched: acctOne → acctTwo (usage crossed 95%)',
    '[02:40:05] desktop: deferred — waiting (1 busy session)',
  ].join('\n');
  const parsed = replay.parseLog(isoLog);
  assert.strictEqual(parsed.stats.lines, 3);
  assert.strictEqual(parsed.stats.k3, 1);
  assert.strictEqual(parsed.stats.k1, 1);
  assert.strictEqual(parsed.stats.k2, 1);
  assert.strictEqual(parsed.cases[0].time, '2026-12-16T02:30:05+03:00');
  assert.strictEqual(parsed.cases[1].time, '2026-12-16T02:35:05+03:00');
  assert.strictEqual(parsed.cases[2].time, '02:40:05');
});
