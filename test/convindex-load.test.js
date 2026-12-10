// `conv index --embed` must not pace itself by a constant alone: it backs off while the machine is loaded, gives up
// cleanly when the load stays extreme, and does not start in the first minutes after a boot. Load, uptime, cores,
// the sleep and the clock are all injected here; the embedding endpoint is a stub. Synthetic transcripts only.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import { makeCtx } from './helpers.js';
import * as config from '../src/config.js';
import * as convindex from '../src/convindex.js';
import os from 'os';
import { installModel } from '../src/profanity-model-install.js';

const CORES = 4;
const PAUSE = 20; // the fixed pause between batches, ms (real, so keep it small)

function ctxFor() {
  const ctx = makeCtx();
  ctx.env = {};
  return ctx;
}

// One conversation of `n` user turns of 1000 characters each: one chunk per turn.
function writeConv(ctx, id, n, day) {
  const dir = path.join(ctx.home, '.claude', 'projects', '-work-proj');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, id + '.jsonl');
  const lines = [];
  for (let i = 0; i < n; i++) {
    lines.push({
      type: 'user',
      timestamp: '2026-10-' + (day || '01') + 'T10:0' + i + ':00Z',
      message: { role: 'user', content: id + ' turn ' + i + ' ' + String.fromCharCode(97 + i).repeat(1000) },
    });
  }
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
}

// A deterministic stub endpoint: the vector of a text depends on the text only.
function stub(counters) {
  return async function (url, body) {
    counters.calls = (counters.calls || 0) + 1;
    return {
      model: body.model,
      embeddings: body.input.map((t) => [t.length % 97, t.charCodeAt(t.length - 1) % 89, 1, 0.5]),
    };
  };
}

function vectorFiles(ctx) {
  const dir = path.join(convindex.dirOf(ctx), 'vectors');
  const out = {};
  for (const n of fs.readdirSync(dir).sort()) out[n] = fs.readFileSync(path.join(dir, n)).toString('hex');
  return out;
}

function base(over) {
  return Object.assign(
    { embed: true, embedBatch: 1, embedPauseMs: PAUSE, cores: CORES, uptime: () => 100000, maxLoadFactor: 1.5 },
    over || {},
  );
}

test('high load: a growing back-off sleep before each batch, at least double the fixed pause, same vectors', async function () {
  const calm = ctxFor();
  writeConv(calm, 'conv-a', 3);
  const calmCalls = {};
  const sleepsCalm = [];
  const r0 = await convindex.build(
    calm,
    base({ post: stub(calmCalls), loadavg: () => CORES * 1, sleep: async (ms) => void sleepsCalm.push(ms) }),
  );
  assert.strictEqual(r0.ok, true);
  assert.strictEqual(calmCalls.calls, 3, 'three batches');
  assert.deepStrictEqual(sleepsCalm, [], 'normal load: only the fixed pause, no back-off');

  const busy = ctxFor();
  writeConv(busy, 'conv-a', 3);
  const calls = {};
  const sleeps = [];
  // 3 x cores is over the limit (1.5 x cores) but not over twice the limit: a brake, not a give-up.
  const r1 = await convindex.build(
    busy,
    base({ post: stub(calls), loadavg: () => CORES * 3, sleep: async (ms) => void sleeps.push(ms) }),
  );
  assert.strictEqual(r1.ok, true);
  assert.strictEqual(r1.stopped, undefined);
  assert.strictEqual(calls.calls, 3);
  assert.strictEqual(sleeps.length, 3, 'one back-off sleep before each of the 3 batches: ' + sleeps);
  sleeps.forEach((ms) => assert.ok(ms >= 2 * PAUSE, 'at least double the fixed pause: ' + ms));
  assert.ok(sleeps[1] > sleeps[0] && sleeps[2] > sleeps[1], 'the back-off grows: ' + sleeps);
  assert.deepStrictEqual(vectorFiles(busy), vectorFiles(calm), 'the vectors are identical to a low-load run');
});

test('the back-off is capped by conv.maxBackoffMs and starts over after one calm reading', async function () {
  const ctx = ctxFor();
  const loads = [CORES * 3, CORES * 3, CORES * 3, CORES * 0.5, CORES * 3];
  const sleeps = [];
  const pacer = convindex.makeLoadPacer(
    ctx,
    {
      cores: CORES,
      loadavg: () => loads.shift(),
      maxBackoffMs: 100,
      maxLoadFactor: 1.5,
      sleep: async (ms) => void sleeps.push(ms),
    },
    { assertOk() {} },
    20,
  );
  for (let i = 0; i < 5; i++) await pacer.beforeBatch();
  assert.deepStrictEqual(sleeps, [40, 80, 100, 40], 'doubling, capped at 100; the calm reading restarts it');
});

test('with no fixed pause the back-off still starts from a floor, never a busy loop', async function () {
  const ctx = ctxFor();
  const sleeps = [];
  const pacer = convindex.makeLoadPacer(
    ctx,
    { cores: CORES, loadavg: () => CORES * 3, maxLoadFactor: 1.5, sleep: async (ms) => void sleeps.push(ms) },
    { assertOk() {} },
    0,
  );
  await pacer.beforeBatch();
  assert.ok(sleeps[0] >= 1000, 'sleeps ' + sleeps[0]);
});

test('machine up for 60 s: exits cleanly at once with the backing off line and embeds nothing', async function () {
  const ctx = ctxFor();
  writeConv(ctx, 'conv-a', 3);
  const calls = {};
  const log = [];
  const r = await convindex.build(
    ctx,
    base({ post: stub(calls), uptime: () => 60, loadavg: () => 0.1, log: (l) => log.push(l) }),
  );
  assert.strictEqual(r.stopped.reason, 'load');
  assert.strictEqual(r.stopped.message, 'backing off: load 0.1, uptime 60 s; next interval resumes');
  assert.ok(log.includes(r.stopped.message), 'the line is logged: ' + log.join(' | '));
  assert.strictEqual(calls.calls, undefined, 'the endpoint was never called');
  assert.ok(!r.embedding, 'no embedding phase');
  assert.strictEqual(r.indexed, 0, 'nothing was scanned either');
});

test('uptime past the minimum, or conv.minUptimeMin 0: the run goes ahead', async function () {
  for (const over of [{ uptime: () => 6 * 60 }, { uptime: () => 5, minUptimeMin: 0 }]) {
    const ctx = ctxFor();
    writeConv(ctx, 'conv-a', 1);
    const r = await convindex.build(ctx, base(Object.assign({ post: stub({}), loadavg: () => 0 }, over)));
    assert.strictEqual(r.stopped, undefined);
    assert.strictEqual(r.embedded, 1);
  }
});

test('load stays at 10 x cores past the give-up time (fake clock): progress written, clean stop, logged', async function () {
  const ctx = ctxFor();
  // conv-new is the newest, so it is embedded first; conv-old comes second and meets the extreme load.
  writeConv(ctx, 'conv-old', 3, '01');
  writeConv(ctx, 'conv-new', 2, '02');
  let now = 1_000_000;
  const calls = {};
  const log = [];
  let reads = 0;
  const r = await convindex.build(
    ctx,
    base({
      post: stub(calls),
      // calm while conv-new (2 batches) is embedded, extreme from then on
      loadavg: () => (++reads <= 2 ? 0.1 : CORES * 10),
      clock: () => now,
      sleep: async () => {
        now += 6 * 60000; // every back-off "takes" 6 minutes on the fake clock
      },
      log: (l) => log.push(l),
    }),
  );
  assert.strictEqual(r.stopped.reason, 'load');
  assert.match(r.stopped.message, /^backing off: load 40\.0, uptime \d+ min; next interval resumes$/);
  assert.ok(log.includes(r.stopped.message), 'logged');
  assert.strictEqual(r.embedded, 1, 'the finished conversation keeps its vectors');
  const meta = JSON.parse(fs.readFileSync(convindex.metaPath(ctx), 'utf8'));
  assert.strictEqual(Object.keys(meta.sources).length, 2, 'both conversations are in the index');
  const withVec = Object.values(meta.sources).filter((s) => s.vec && s.vec.count > 0);
  assert.strictEqual(withVec.length, 1, 'only the finished conversation has vectors');
  assert.strictEqual(withVec[0].vec.count, 2);
  // The next run, calm, resumes and finishes the rest.
  const again = await convindex.build(ctx, base({ post: stub({}), loadavg: () => 0.1 }));
  assert.strictEqual(again.stopped, undefined);
  assert.strictEqual(again.embedded, 1);
});

test('a calm reading in between breaks the stretch: no give-up', async function () {
  const ctx = ctxFor();
  let now = 0;
  const loads = [CORES * 10, CORES * 10, CORES * 0.5, CORES * 10, CORES * 10];
  const pacer = convindex.makeLoadPacer(
    ctx,
    {
      cores: CORES,
      loadavg: () => loads.shift(),
      maxLoadFactor: 1.5,
      clock: () => now,
      sleep: async () => {
        now += 6 * 60000;
      },
    },
    { assertOk() {} },
    20,
  );
  for (let i = 0; i < 5; i++) await pacer.beforeBatch(); // 6 min + 6 min apart, but broken by the calm one
  // And the unbroken stretch does give up (10 min default).
  const ctx2 = ctxFor();
  now = 0;
  const pacer2 = convindex.makeLoadPacer(
    ctx2,
    {
      cores: CORES,
      loadavg: () => CORES * 10,
      maxLoadFactor: 1.5,
      clock: () => now,
      sleep: async () => {
        now += 6 * 60000;
      },
    },
    { assertOk() {} },
    20,
  );
  await pacer2.beforeBatch();
  await pacer2.beforeBatch();
  await assert.rejects(
    () => pacer2.beforeBatch(),
    (e) => e.name === 'GuardStop' && e.stop.reason === 'load',
  );
});

test('the progress line carries the load and the pause in use', async function () {
  const ctx = ctxFor();
  writeConv(ctx, 'conv-a', 3);
  let now = 0;
  const log = [];
  await convindex.build(
    ctx,
    base({
      post: stub({}),
      loadavg: () => CORES * 3,
      clock: () => now,
      progressEveryMs: 1000,
      sleep: async (ms) => {
        now += 5000 + ms;
      },
      log: (l) => log.push(l),
    }),
  );
  const line = log.find((l) => /^progress embed /.test(l) && /load 12\.0 \(limit 6\.0\) · pause \d+ ms/.test(l));
  assert.ok(line, 'a progress line with load and pause: ' + log.join(' | '));
});

test('the brake is configurable and defaults to off (0)', async function () {
  const ctx = ctxFor();
  assert.strictEqual(config.get(ctx, 'conv.maxLoadFactor'), 0);
  assert.strictEqual(config.get(ctx, 'conv.maxBackoffMs'), 60000);
  assert.strictEqual(config.get(ctx, 'conv.loadGiveUpMin'), 10);
  assert.strictEqual(config.get(ctx, 'conv.minUptimeMin'), 5);

  writeConv(ctx, 'conv-high-load', 2);
  const sleepsOff = [];
  const noBrake = await convindex.build(ctx, {
    embed: true,
    embedBatch: 1,
    embedPauseMs: PAUSE,
    cores: CORES,
    uptime: () => 100000,
    post: stub({}),
    loadavg: () => CORES * 100,
    sleep: async (ms) => void sleepsOff.push(ms),
  });
  assert.strictEqual(noBrake.stopped, undefined);
  assert.strictEqual(noBrake.embedded, 1);
  assert.deepStrictEqual(sleepsOff, [], 'default maxLoadFactor 0 does not brake even under extreme load');

  assert.strictEqual(config.set(ctx, 'conv.maxLoadFactor', '1.5'), 1.5);
  const sleepsOn = [];
  const pacer = convindex.makeLoadPacer(
    ctx,
    { cores: CORES, loadavg: () => CORES * 3, sleep: async (ms) => void sleepsOn.push(ms) },
    { assertOk() {} },
    20,
  );
  await pacer.beforeBatch();
  assert.strictEqual(sleepsOn.length, 1, 'explicit maxLoadFactor brakes as before');

  assert.strictEqual(config.set(ctx, 'conv.maxLoadFactor', '0'), 0);
  const sleepsReset = [];
  const pacerOff = convindex.makeLoadPacer(
    ctx,
    { cores: CORES, loadavg: () => 1000, sleep: async (ms) => void sleepsReset.push(ms) },
    { assertOk() {} },
    20,
  );
  await pacerOff.beforeBatch();
  assert.deepStrictEqual(sleepsReset, [], 'factor 0 switches the brake off');
});

test('a test process that injects nothing never reads the real load or uptime', async function () {
  const ctx = ctxFor();
  writeConv(ctx, 'conv-a', 2);
  const sleeps = [];
  const reads = [];
  const realLoad = os.loadavg;
  const realUp = os.uptime;
  os.loadavg = () => (reads.push('loadavg'), [1e6, 1e6, 1e6]);
  os.uptime = () => (reads.push('uptime'), 1);
  try {
    const r = await convindex.build(ctx, {
      embed: true,
      embedBatch: 1,
      post: stub({}),
      sleep: async (ms) => void sleeps.push(ms),
    });
    assert.strictEqual(r.stopped, undefined);
  } finally {
    os.loadavg = realLoad;
    os.uptime = realUp;
  }
  assert.deepStrictEqual(reads, [], 'os.loadavg and os.uptime were not touched');
  assert.deepStrictEqual(sleeps, []);
});

test('a run stopped right after boot does not load the local profanity model', async function () {
  const ctx = ctxFor();
  await installModel(ctx, 'multilingual-toxicity-small', {
    installRuntimeFn: async ({ dir: rt }) => {
      fs.mkdirSync(path.join(rt, 'node_modules', '@huggingface', 'transformers'), { recursive: true });
      fs.writeFileSync(path.join(rt, 'package.json'), '{"name":"rt"}\n');
      fs.writeFileSync(path.join(rt, 'node_modules', '@huggingface', 'transformers', 'package.json'), '{"name":"x"}\n');
    },
    downloadModelFn: async ({ weightsRoot, entry }) => {
      const mDir = path.join(weightsRoot, ...entry.id.split('/'), entry.subfolder);
      fs.mkdirSync(mDir, { recursive: true });
      fs.writeFileSync(path.join(mDir, entry.modelFile), 'fake-onnx-data');
    },
  });
  config.set(ctx, 'conv.profanityModel', 'multilingual-toxicity-small');
  writeConv(ctx, 'conv-a', 2);
  const loadFailed = (r) => r.warnings.some((w) => /failed to load local profanity model/.test(w.error));
  // Control: a normal start tries to load the (fake, unloadable) model and says so.
  const normal = await convindex.build(ctx, base({ post: stub({}), loadavg: () => 0.1 }));
  assert.ok(loadFailed(normal), 'control: the model load was attempted: ' + JSON.stringify(normal.warnings));
  // 60 s after boot: stopped before the model is touched.
  const ctx2 = ctxFor();
  fs.cpSync(path.join(ctx.configDir), path.join(ctx2.configDir), { recursive: true });
  const early = await convindex.build(ctx2, base({ post: stub({}), uptime: () => 60, loadavg: () => 0.1 }));
  assert.strictEqual(early.stopped.reason, 'load');
  assert.ok(!loadFailed(early), 'no model load on an early stop: ' + JSON.stringify(early.warnings));
});

test('embed gate: exit 0 goes straight on with no waits, warnings, or gate logs', async function () {
  const ctx = ctxFor();
  config.set(ctx, 'conv.embedGateCmd', 'check-swap');
  writeConv(ctx, 'conv-a', 2);
  const calls = {};
  const sleeps = [];
  const log = [];
  let gateCalls = 0;
  const r = await convindex.build(ctx, {
    embed: true,
    embedBatch: 1,
    embedPauseMs: 0,
    uptime: () => 100000,
    post: stub(calls),
    sleep: async (ms) => void sleeps.push(ms),
    log: (l) => log.push(l),
    gateRun: async (cmd) => {
      gateCalls++;
      assert.strictEqual(cmd, 'check-swap');
      return { code: 0, stderr: '' };
    },
  });
  assert.strictEqual(r.stopped, undefined);
  assert.strictEqual(r.embedded, 1);
  assert.strictEqual(calls.calls, 2);
  assert.strictEqual(gateCalls, 1);
  assert.deepStrictEqual(sleeps, []);
  assert.deepStrictEqual(r.warnings, []);
  assert.ok(!log.some((l) => /embedding waits|embedding resumes|embedding gate/.test(l)), log.join(' | '));
});

test('embed gate: exit 1 twice then 0 on --embed-only waits, logs waits and resume, then embeds', async function () {
  const ctx = ctxFor();
  writeConv(ctx, 'conv-a', 2);
  const lex = await convindex.build(ctx, { embed: false });
  assert.strictEqual(lex.indexed, 1);

  config.set(ctx, 'conv.embedGateCmd', 'check-swap');
  config.set(ctx, 'conv.embedGateEveryS', '30');

  let now = 1_000_000;
  const sleeps = [];
  const log = [];
  const calls = {};
  const responses = [
    { code: 1, stderr: 'swap 45 GB and growing\nextra line\n' },
    { code: 1, stderr: 'swap 45 GB and growing\nanother line\n' },
    { code: 0, stderr: '' },
  ];
  const r = await convindex.build(ctx, {
    embedOnly: true,
    embedBatch: 1,
    embedPauseMs: PAUSE,
    uptime: () => 100000,
    clock: () => now,
    sleep: async (ms) => {
      sleeps.push(ms);
      now += ms;
    },
    post: stub(calls),
    log: (l) => log.push(l),
    gateRun: async () => responses.shift() || { code: 0, stderr: '' },
  });
  assert.strictEqual(r.stopped, undefined);
  assert.strictEqual(r.embedded, 1);
  assert.strictEqual(calls.calls, 2);
  assert.deepStrictEqual(sleeps, [30000, 30000]);
  assert.deepStrictEqual(r.warnings, []);
  const waitLines = log.filter((l) => /^embedding waits: /.test(l));
  assert.deepStrictEqual(waitLines, ['embedding waits: swap 45 GB and growing']);
  const resumeLines = log.filter((l) => /^embedding resumes after /.test(l));
  assert.deepStrictEqual(resumeLines, ['embedding resumes after 60 s']);

  // A changed wait reason during a wait logs the new reason once.
  const ctx2 = ctxFor();
  config.set(ctx2, 'conv.embedGateCmd', 'check-swap');
  config.set(ctx2, 'conv.embedGateEveryS', '15');
  const log2 = [];
  let now2 = 0;
  const seq = [
    { code: 1, stderr: 'swap growing' },
    { code: 1, stderr: 'swap growing' },
    { code: 1, stderr: 'disk space low' },
    { code: 0, stderr: '' },
  ];
  const pacer = convindex.makeLoadPacer(
    ctx2,
    {
      clock: () => now2,
      sleep: async (ms) => {
        now2 += ms;
      },
      gateRun: async () => seq.shift(),
    },
    { assertOk() {}, log: (l) => log2.push(l) },
    0,
  );
  await pacer.beforeBatch();
  assert.deepStrictEqual(log2, [
    'embedding waits: swap growing',
    'embedding waits: disk space low',
    'embedding resumes after 45 s',
  ]);
});

test('embed gate: exit 2, timeout, or spawn error goes on with one warning per run', async function () {
  const ctx = ctxFor();
  config.set(ctx, 'conv.embedGateCmd', 'check-swap');
  config.set(ctx, 'conv.embedGateEveryS', '10');
  writeConv(ctx, 'conv-a', 3);

  let now = 1000;
  const sleeps = [];
  const log = [];
  let gateCalls = 0;
  const r = await convindex.build(ctx, {
    embed: true,
    embedBatch: 1,
    embedPauseMs: 0,
    uptime: () => 100000,
    clock: () => now,
    sleep: async (ms) => void sleeps.push(ms),
    log: (l) => log.push(l),
    post: async (url, body) => {
      now += 15000;
      return stub({})(url, body);
    },
    gateRun: async () => {
      gateCalls++;
      return { code: 2, stderr: 'bad flag\nmore\n' };
    },
  });
  assert.strictEqual(r.stopped, undefined);
  assert.strictEqual(r.embedded, 1);
  assert.strictEqual(gateCalls, 3);
  assert.deepStrictEqual(sleeps, []);
  assert.strictEqual(r.warnings.length, 1);
  assert.strictEqual(r.warnings[0].error, 'embedding gate command failed (exit 2: bad flag); not waiting');

  // Timeout and spawn error via makeLoadPacer each warn once and do not wait.
  for (const runner of [
    async () => ({ code: null, timedOut: true, stderr: '' }),
    async () => {
      throw new Error('ENOENT: missing gate');
    },
  ]) {
    const pCtx = ctxFor();
    config.set(pCtx, 'conv.embedGateCmd', 'check-swap');
    config.set(pCtx, 'conv.embedGateEveryS', '10');
    let pNow = 0;
    const pSleeps = [];
    const warns = [];
    const pacer = convindex.makeLoadPacer(
      pCtx,
      {
        clock: () => pNow,
        sleep: async (ms) => void pSleeps.push(ms),
        gateRun: runner,
      },
      { assertOk() {}, warn: (m) => warns.push(m) },
      0,
    );
    await pacer.beforeBatch();
    pNow += 20000;
    await pacer.beforeBatch();
    assert.deepStrictEqual(pSleeps, []);
    assert.strictEqual(warns.length, 1);
    assert.match(warns[0], /^embedding gate command failed \(.+\); not waiting$/);
  }
});

test('embed gate: guard stop during a wait saves progress and ends cleanly; pause file stops wait', async function () {
  const ctx = ctxFor();
  config.set(ctx, 'conv.embedGateCmd', 'check-swap');
  config.set(ctx, 'conv.embedGateEveryS', '60');
  writeConv(ctx, 'conv-old', 1, '01');
  writeConv(ctx, 'conv-new', 1, '02');

  let now = 1_000_000;
  let gateCalls = 0;
  const r = await convindex.build(ctx, {
    embed: true,
    embedBatch: 1,
    embedPauseMs: 0,
    maxRunMinutes: 2,
    uptime: () => 100000,
    clock: () => now,
    sleep: async (ms) => {
      now += ms;
    },
    post: async (url, body) => {
      now += 70000;
      return stub({})(url, body);
    },
    gateRun: async () => {
      gateCalls++;
      return gateCalls === 1 ? { code: 0, stderr: '' } : { code: 1, stderr: 'swap high' };
    },
  });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.stopped && r.stopped.reason, 'time');
  assert.strictEqual(r.embedded, 1, 'conv-new keeps its vectors');
  const meta = JSON.parse(fs.readFileSync(convindex.metaPath(ctx), 'utf8'));
  const withVec = Object.values(meta.sources).filter((s) => s.vec && s.vec.count > 0);
  assert.strictEqual(withVec.length, 1);

  // Pause file written during a gate wait stops embedding cleanly without sending batches.
  const pCtx = ctxFor();
  config.set(pCtx, 'conv.embedGateCmd', 'check-swap');
  config.set(pCtx, 'conv.embedGateEveryS', '60');
  writeConv(pCtx, 'conv-a', 1);
  const calls = {};
  let pGateCalls = 0;
  const pausedRun = await convindex.build(pCtx, {
    embed: true,
    embedBatch: 1,
    embedPauseMs: 0,
    uptime: () => 100000,
    post: stub(calls),
    sleep: async () => {
      convindex.embedPause(pCtx, true);
    },
    gateRun: async () => {
      pGateCalls++;
      return { code: 1, stderr: 'swap high' };
    },
  });
  assert.strictEqual(pGateCalls, 1);
  assert.strictEqual(calls.calls, undefined);
  assert.strictEqual(pausedRun.stopped, undefined);
  assert.strictEqual(pausedRun.embedding && pausedRun.embedding.paused, true);
});

test('embed gate: asked at most once per interval between batches (including clock starting at 0)', async function () {
  const ctx = ctxFor();
  config.set(ctx, 'conv.embedGateCmd', 'check-swap');
  config.set(ctx, 'conv.embedGateEveryS', '60');
  writeConv(ctx, 'conv-a', 4);

  let now = 0;
  let gateCalls = 0;
  const calls = {};
  const r = await convindex.build(ctx, {
    embed: true,
    embedBatch: 1,
    embedPauseMs: 0,
    uptime: () => 100000,
    clock: () => now,
    post: async (url, body) => {
      const res = await stub(calls)(url, body);
      now += 25000;
      return res;
    },
    gateRun: async () => {
      gateCalls++;
      return { code: 0, stderr: '' };
    },
  });
  assert.strictEqual(r.stopped, undefined);
  assert.strictEqual(calls.calls, 4);
  assert.strictEqual(gateCalls, 2, 'asked at t=0 and t=75000 ms, skipped at t=25000 and t=50000');
});

test('embed gate: empty command never calls gateRun; test process without gateRun never spawns', async function () {
  for (const cmd of ['', '   ']) {
    const ctx = ctxFor();
    if (cmd) config.set(ctx, 'conv.embedGateCmd', cmd);
    writeConv(ctx, 'conv-a', 2);
    const r = await convindex.build(ctx, {
      embed: true,
      embedBatch: 1,
      embedPauseMs: 0,
      uptime: () => 100000,
      post: stub({}),
      gateRun: async () => {
        throw new Error('empty gate command must never call gateRun');
      },
    });
    assert.strictEqual(r.stopped, undefined);
    assert.strictEqual(r.embedded, 1);
  }

  const ctx2 = ctxFor();
  config.set(ctx2, 'conv.embedGateCmd', 'exit 1');
  writeConv(ctx2, 'conv-a', 2);
  const sleeps = [];
  const r2 = await convindex.build(ctx2, {
    embed: true,
    embedBatch: 1,
    embedPauseMs: 0,
    uptime: () => 100000,
    post: stub({}),
    sleep: async (ms) => void sleeps.push(ms),
  });
  assert.strictEqual(r2.stopped, undefined);
  assert.strictEqual(r2.embedded, 1);
  assert.deepStrictEqual(sleeps, []);
  assert.deepStrictEqual(r2.warnings, []);
});
