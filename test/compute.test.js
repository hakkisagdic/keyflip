// FAB-4834, FAB-5082: the compute group (Kaggle, Colab, this Mac's GPU and Neural Engine) and its idle line.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import * as pools from '../src/pools.js';
import * as compute from '../src/compute.js';
import * as config from '../src/config.js';
import * as ledger from '../src/ledger.js';
import * as keyflipd from '../src/keyflipd.js';
import { makeCtx, assertPrivateMode } from './helpers.js';

const NOW = Date.parse('2026-12-12T10:00:00Z');
const MIN = 60 * 1000;
const H = 60 * MIN;
const iso = (ms) => new Date(ms).toISOString();

function macCtx(t, platform) {
  const ctx = makeCtx({ platform: platform || 'darwin' });
  t.after(() => fs.rmSync(ctx.home, { recursive: true, force: true }));
  return ctx;
}
const file = (ctx, name) => path.join(ctx.configDir, 'compute', name);
const jsonl = (p) =>
  fs
    .readFileSync(p, 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l));
// what ioreg prints for one accelerator, or for the two of a dual-GPU Mac
const ioreg = (...pcts) => ({
  code: 0,
  stdout: pcts
    .map(
      (p) =>
        '+-o AGXAccelerator\n  "PerformanceStatistics" = {"Device Utilization %"=' + p + ',"Alloc system memory"=9}\n',
    )
    .join(''),
});
async function sampleAt(ctx, ms, pct) {
  return compute.sample(ctx, { nowMs: ms, run: () => (pct === null ? { code: 1, stdout: '' } : ioreg(pct)) });
}
/** One sample a minute, the last one at endMs. */
async function sampleRun(ctx, endMs, minutes, pct) {
  for (let i = minutes - 1; i >= 0; i--) await sampleAt(ctx, endMs - i * MIN, pct);
}
function writeAne(ctx, lines) {
  fs.mkdirSync(path.join(ctx.configDir, 'compute'), { recursive: true });
  fs.appendFileSync(
    file(ctx, 'mac-ane.jsonl'),
    lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l)) + '\n').join(''),
  );
}
const ane = (ms, busySec, source) => ({ ts: iso(ms), source: source || 'embed', busySec: busySec });
const idleEvents = (ctx) => ledger.query(ctx, { kind: 'compute.idle', since: 0, nowMs: NOW + 24 * H });

function cli(ctx, args, deps) {
  const out = [];
  const io = {
    JSON_MODE: false,
    print: (s) => out.push(s),
    jsonOut: (o) => out.push(o),
    fail: (m) => out.push('FAIL ' + m),
  };
  return pools.runCli(ctx, args, io, Object.assign({ nowMs: NOW }, deps)).then(() => out);
}

test('sampler: reads ioreg without sudo, keeps minutes, writes one line per finished hour', async (t) => {
  const ctx = macCtx(t);
  const calls = [];
  const run = (cmd, args) => {
    calls.push([cmd].concat(args).join(' '));
    return ioreg(12, 40); // two GPUs: the busier one counts
  };
  const start = NOW - 90 * MIN; // 08:30
  assert.strictEqual((await compute.sample(ctx, { nowMs: start, run: run })).gpuPct, 40);
  assert.deepStrictEqual(calls, ['/usr/sbin/ioreg -r -d 1 -w 0 -c IOAccelerator']);
  await sampleAt(ctx, start + MIN, 20);
  assert.ok(!fs.existsSync(file(ctx, 'mac-gpu.jsonl')), 'the hour is not over');
  await sampleAt(ctx, NOW - 59 * MIN, 5); // 09:01: 08:00-09:00 is over
  await sampleAt(ctx, NOW - 58 * MIN, 5);
  assert.deepStrictEqual(jsonl(file(ctx, 'mac-gpu.jsonl')), [
    { ts: '2026-12-12T08:00:00.000Z', avgPct: 30, maxPct: 40, samples: 2 },
  ]);
  assertPrivateMode(file(ctx, 'mac-gpu.jsonl'));
  assertPrivateMode(file(ctx, 'mac-gpu-minutes.json'));

  // hours later (the Mac slept): the open hour is still written, the old minutes go
  await sampleAt(ctx, NOW + 8 * H, 1);
  assert.deepStrictEqual(
    jsonl(file(ctx, 'mac-gpu.jsonl')).map((l) => l.ts.slice(11, 13)),
    ['08', '09'],
  );
  assert.strictEqual(JSON.parse(fs.readFileSync(file(ctx, 'mac-gpu-minutes.json'), 'utf8')).samples.length, 1);
});

test('sampler: only macOS; a failed ioreg is a row with a reason, never a zero', async (t) => {
  const linux = macCtx(t, 'linux');
  assert.match((await sampleAt(linux, NOW, 5)).skipped, /macOS only/);
  assert.ok(!fs.existsSync(path.join(linux.configDir, 'compute')));

  const ctx = macCtx(t);
  await sampleRun(ctx, NOW, 15, null);
  const [row] = compute.gpuRows(ctx, {});
  assert.deepStrictEqual([row.state, row.used], ['unknown', undefined]);
  assert.match(row.reason, /ioreg gave no/);
  assert.deepStrictEqual(idleEvents(ctx), [], 'no figure is not an idle GPU');
});

test('mac-gpu row: the average of the last hour, stale once the sampler stopped', async (t) => {
  const ctx = macCtx(t);
  await sampleAt(ctx, NOW - 70 * MIN, 100); // outside the hour
  await sampleAt(ctx, NOW - 30 * MIN, 30);
  await sampleAt(ctx, NOW, 60);
  const at = async (ms) =>
    (await pools.readPools(ctx, { nowMs: ms, skip: ['claude', 'copilot', 'agy', 'qoder'] })).pools.find(
      (p) => p.source === 'mac-gpu',
    );
  const live = await at(NOW + MIN);
  assert.deepStrictEqual(
    [live.group, live.state, live.used, live.left, live.unit, live.asOf],
    ['compute', 'live', 45, 55, 'pct', iso(NOW)],
  );
  assert.strictEqual((await at(NOW + 11 * MIN)).state, 'stale');
});

test('mac-ane: lines of one minute add up to at most 60 s, bad lines are skipped, no file is no row', async (t) => {
  const ctx = macCtx(t);
  assert.deepStrictEqual(compute.aneRows(ctx, NOW, {}), []);
  writeAne(ctx, [
    ane(NOW - 10 * MIN, 30, 'embed'),
    ane(NOW - 10 * MIN + 5000, 24, 'speech'), // same minute, another program: 54 s
    ane(NOW - 9 * MIN, 50, 'embed'),
    ane(NOW - 9 * MIN, 50, 'speech'), // a minute has 60 s
    ane(NOW - 5 * MIN, 61),
    ane(NOW - 5 * MIN, -1),
    ane(NOW + 5 * MIN, 60),
    ane(NOW - 2 * H, 60), // before the hour
    { ts: 'yesterday', busySec: 5 },
    '{"ts":"2026-12-12T09:5', // cut
  ]);
  const [row] = compute.aneRows(ctx, NOW, {});
  assert.strictEqual(row.used, Math.round(((54 + 60) / 3600) * 1000) / 10);
  assert.match(row.note, /^2 busy minutes/);
});

test('month change: both files are renamed once, a late line is not lost, a finished month is never overwritten', async (t) => {
  const ctx = macCtx(t);
  const jan = Date.parse('2027-01-01T00:20:00Z');
  writeAne(ctx, [ane(Date.parse('2026-12-31T23:50:00Z'), 60)]);
  const open = fs.openSync(file(ctx, 'mac-ane.jsonl'), 'a'); // a program that opened the file before the rename
  await sampleAt(ctx, jan - 30 * MIN, 5);
  assert.ok(fs.existsSync(file(ctx, 'mac-ane.jsonl')), 'December is not over');
  await sampleAt(ctx, jan, 5);
  const old = file(ctx, 'mac-ane.jsonl') + '.2026-12';
  assert.ok(fs.existsSync(old) && !fs.existsSync(file(ctx, 'mac-ane.jsonl')));
  fs.writeSync(open, JSON.stringify(ane(jan - 2 * MIN, 60)) + '\n');
  fs.closeSync(open);
  writeAne(ctx, [ane(jan - MIN, 60)]);
  assert.match(compute.aneRows(ctx, jan, {})[0].note, /^3 busy minutes/, 'the last hour spans both files');

  // a December file that turns up again must not replace the finished one
  const kept = fs.readFileSync(old, 'utf8');
  fs.writeFileSync(file(ctx, 'mac-ane.jsonl'), JSON.stringify(ane(Date.parse('2026-12-31T23:59:00Z'), 1)) + '\n');
  assert.strictEqual(compute.rotateMonth(file(ctx, 'mac-ane.jsonl'), jan), null);
  assert.strictEqual(fs.readFileSync(old, 'utf8'), kept);
  assert.ok(fs.existsSync(file(ctx, 'mac-ane.jsonl')));

  // a rotation that died between its two steps is finished by the next one
  fs.unlinkSync(file(ctx, 'mac-ane.jsonl'));
  fs.linkSync(old, file(ctx, 'mac-ane.jsonl'));
  assert.strictEqual(compute.rotateMonth(file(ctx, 'mac-ane.jsonl'), jan), old);
  assert.ok(!fs.existsSync(file(ctx, 'mac-ane.jsonl')));
});

test('idle: 15 minutes below 10 % is one ledger event per streak; work ends it, sleep does not (FAB-5082)', async (t) => {
  const ctx = macCtx(t);
  writeAne(ctx, [ane(NOW - 5 * H, 60)]); // the Neural Engine is in use on this Mac, just not now
  const start = NOW - 60 * MIN;
  await sampleRun(ctx, start, 9, 3);
  assert.strictEqual(idleEvents(ctx).length, 0, 'nine minutes are too few to judge fifteen');
  await sampleRun(ctx, start + 15 * MIN, 15, 3);
  assert.deepStrictEqual(
    idleEvents(ctx)
      .map((e) => e.tool)
      .sort(),
    ['mac-ane', 'mac-gpu'],
  );
  assert.match(idleEvents(ctx)[0].reason, /avgPct=\d.* minutes=15 belowPct=10/);

  // three hours of sleep, then idle again: still the same streak
  const wake = start + 200 * MIN;
  await sampleRun(ctx, wake, 16, 3);
  assert.strictEqual(idleEvents(ctx).length, 2);

  // the GPU works, then rests again: a second streak for the GPU alone
  await sampleRun(ctx, wake + 16 * MIN, 16, 80);
  assert.deepStrictEqual(
    compute.idleNow(ctx, wake + 16 * MIN, {}).map((v) => v.source),
    ['mac-ane'],
  );
  await sampleRun(ctx, wake + 40 * MIN, 24, 2);
  assert.deepStrictEqual(idleEvents(ctx).filter((e) => e.tool === 'mac-gpu').length, 2);
  assert.deepStrictEqual(idleEvents(ctx).filter((e) => e.tool === 'mac-ane').length, 1);
});

test('idle: the threshold and the window come from the config', async (t) => {
  const ctx = macCtx(t);
  config.set(ctx, 'pools.localIdlePct', 2);
  config.set(ctx, 'pools.localIdleMinutes', 30);
  await sampleRun(ctx, NOW, 30, 3);
  assert.deepStrictEqual(compute.idleNow(ctx, NOW, {}), []);
  config.set(ctx, 'pools.localIdlePct', 5);
  const [v] = compute.idleNow(ctx, NOW, {});
  assert.deepStrictEqual([v.source, v.avgPct, v.minutes, v.belowPct], ['mac-gpu', 3, 30, 5]);
  assert.throws(() => config.set(ctx, 'pools.localIdleMinutes', 500));
});

const kaggleOut = JSON.stringify({
  gpu: { usedHours: 5.8, totalHours: 30 },
  tpu: { usedHours: 0.1, totalHours: 20 },
  quotaRefreshTime: '2026-12-13T00:00:00Z',
});

test('pools --compute: the whole group and nothing else, one idle line, no notification; --line is one line', async (t) => {
  const ctx = macCtx(t);
  config.set(ctx, 'pools.kaggleCommand', ['FAKE-kaggle']);
  pools.recordPool(
    ctx,
    { source: 'colab', account: 'credit', pool: 'units', unit: 'credits', used: 0, left: 142.8 },
    { nowMs: NOW },
  );
  pools.recordPool(ctx, { source: 'api', account: 'acct-a', pool: 'promo', left: 5 }, { nowMs: NOW });
  await sampleRun(ctx, NOW, 15, 4);
  const told = [];
  const deps = {
    kaggleRun: async () => ({ code: 0, out: kaggleOut }),
    notify: async (...a) => told.push(a),
    readers: {
      claude: async () => assert.fail('--compute reads no account'),
      agy: async () => assert.fail('--compute starts no agy'),
    },
  };
  const [text] = await cli(ctx, ['--compute'], deps);
  assert.match(text, /kaggle +default +gpu weekly +5\.8 used, 24\.2 left of 30/);
  assert.match(text, /colab +credit +units +0 used, 142\.8 left/);
  assert.match(text, /mac-gpu +local +busy, 1 h average +4% used, 96% left/);
  assert.match(text, /mac-ane: no program has written its busy time yet/);
  assert.doesNotMatch(text, /acct-a/);
  assert.strictEqual(text.match(/is idle/g).length, 1);
  assert.match(text, /mac-gpu is idle: 4% busy on average over the last 15 min \(below 10%\), since 12 Dec 09:46 UTC/);

  const [line] = await cli(ctx, ['--compute', '--line'], deps);
  assert.strictEqual(line.split('\n').length, 1);
  assert.match(
    line,
    /^Compute: kaggle gpu weekly 5\.8 used, 24\.2 left of 30 .*, resets 13 Dec 00:00 UTC \(will expire unused\); /,
  );
  assert.match(
    line,
    /; colab credit 0 used, 142\.8 left.*; mac-gpu 4% busy \(1 h\); mac-gpu is idle: .*; mac-ane not set up$/,
  );

  const [json] = await cli(ctx, ['--compute', '--json'], deps);
  assert.deepStrictEqual(Array.from(new Set(json.pools.map((p) => p.group))), ['compute']);
  assert.deepStrictEqual(
    json.idle.map((v) => v.source),
    ['mac-gpu'],
  );
  assert.deepStrictEqual(
    json.notSetUp.map((n) => n.source),
    ['mac-ane'],
  );
  assert.strictEqual(json.line, line);

  assert.deepStrictEqual(told, []);
  assert.strictEqual(idleEvents(ctx).length, 1, 'the sampler and three reports are one streak');
});

test('pools: the full table keeps the compute rows together at its end, with the idle line', async (t) => {
  const ctx = macCtx(t);
  await sampleRun(ctx, NOW, 15, 4);
  const none = {};
  ['claude', 'agy', 'qoder', 'copilot', 'kiro', 'codex', 'keysmith', 'commandcode'].forEach(
    (n) => (none[n] = async () => []),
  );
  const row = pools.makePool({ source: 'zed', account: 'a', pool: 'weekly', used: 1, asOf: iso(NOW) }, NOW);
  const snap = await pools.readPools(ctx, { nowMs: NOW, readers: Object.assign(none, { zed: async () => [row] }) });
  const lines = pools.renderText(snap, ctx).split('\n');
  const head = lines.indexOf('Compute:');
  assert.ok(lines.findIndex((l) => l.startsWith('zed')) < head);
  assert.match(lines[head + 1], /^mac-gpu/);
  assert.match(lines[head + 2], /mac-gpu is idle/);
  assert.strictEqual(row.group, undefined);
});

test('colab command: a row per account; a sign-in, a wrong account and a stated limit are reasons, not numbers', async (t) => {
  const ctx = macCtx(t, 'linux');
  config.set(ctx, 'pools.colabCommand', ['FAKE-colab']);
  const seen = [];
  const out = [
    { account: 'credit', unitsLeft: 142.8, unitsUsed: 7.2, expiresAt: '2027-03-10T00:00:00Z' },
    { account: 'free', limit: 'usage limits vary' },
    { account: 'third', error: 'wrong-account' },
    { account: 'fourth', error: 'needs-login', needsSignIn: true },
  ];
  const snap = await pools.readPools(ctx, {
    nowMs: NOW,
    skip: ['claude', 'agy', 'qoder', 'copilot'],
    colabRun: async (argv) => {
      seen.push(argv);
      return { code: 0, out: out.map((o) => JSON.stringify(o)).join('\n') + '\n' };
    },
  });
  assert.deepStrictEqual(seen, [['FAKE-colab']]);
  const rows = snap.pools.filter((p) => p.source === 'colab');
  assert.deepStrictEqual(
    rows.map((p) => [p.account, p.group, p.state, p.left, p.total]),
    [
      ['credit', 'compute', 'live', 142.8, 150],
      ['free', 'compute', 'unknown', null, null],
      ['third', 'compute', 'unknown', null, null],
      ['fourth', 'compute', 'auth-error', null, null],
    ],
  );
  assert.match(rows[1].reason, /Colab states: usage limits vary/);
  assert.strictEqual(rows[2].reason, 'wrong-account');
});

test('colab command: an address as the account name or a broken output is refused with a reason', async (t) => {
  const ctx = macCtx(t, 'linux');
  config.set(ctx, 'pools.colabCommand', ['FAKE-colab']);
  const read = async (res) => (await pools.readColab(ctx, NOW, { colabRun: async () => res }))[0];
  const address = await read({ code: 0, out: JSON.stringify({ account: 'who@example.com', unitsLeft: 1 }) });
  assert.match(address.reason, /short label/);
  assert.doesNotMatch(JSON.stringify(address), /example\.com/);
  assert.match((await read({ code: 0, out: 'hello' })).reason, /not one JSON line/);
  assert.match((await read({ code: 0, out: '' })).reason, /printed nothing/);
  assert.match((await read({ code: 3, out: '' })).reason, /colab command failed \(exit 3\)/);
  assert.match((await read({ code: null, out: '', timedOut: true })).reason, /timed out/);
});

test('colab: a hand record and the command are one row; a failed reading keeps the hand figure and says why', async (t) => {
  const ctx = macCtx(t, 'linux');
  config.set(ctx, 'pools.colabCommand', ['FAKE-colab']);
  const rec = { source: 'colab', account: 'credit', pool: 'units', unit: 'credits', used: 0, left: 142.8 };
  pools.recordPool(ctx, rec, { nowMs: NOW - H });
  const read = async (doc) => {
    const snap = await pools.readPools(ctx, {
      nowMs: NOW,
      fresh: true,
      skip: ['claude', 'agy', 'qoder', 'copilot'],
      colabRun: async () => ({ code: 0, out: JSON.stringify(doc) }),
    });
    return snap.pools.filter((p) => p.source === 'colab');
  };
  const newer = await read({ account: 'credit', unitsLeft: 100, unitsUsed: 42.8 });
  assert.deepStrictEqual(
    newer.map((p) => p.left),
    [100],
  );
  const failed = await read({ account: 'credit', error: 'panel-closed' });
  assert.deepStrictEqual(
    failed.map((p) => [p.left, p.reason]),
    [[142.8, 'the last reading failed: panel-closed']],
  );
});

test('keyflipd: the compute part samples every minute, on macOS only', (t) => {
  const mac = macCtx(t);
  assert.ok(keyflipd.partNames(mac).indexOf('compute') !== -1);
  assert.strictEqual(keyflipd.partNames(macCtx(t, 'linux')).indexOf('compute'), -1);
  const part = keyflipd.PARTS.compute;
  assert.deepStrictEqual([part.kind, part.every(mac), part.args], ['periodic', 1, ['pools', 'sample']]);
});

test('pools sample: prints what it read', async (t) => {
  const ctx = macCtx(t);
  const [out] = await cli(ctx, ['sample'], { run: () => ioreg(7) });
  assert.strictEqual(out, 'mac-gpu 7% busy');
  assert.match((await cli(macCtx(t, 'linux'), ['sample'], {}))[0], /macOS only/);
});
