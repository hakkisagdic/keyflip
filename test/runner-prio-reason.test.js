import { test } from 'node:test';
import assert from 'node:assert';
import { EventEmitter } from 'events';
import fs from 'fs';
import path from 'path';
import { makeCtx, slow } from './helpers.js';
import * as runner from '../src/runner.js';
import * as runnercli from '../src/runnercli.js';
import * as ledger from '../src/ledger.js';
import * as mcp from '../src/mcp.js';
import * as config from '../src/config.js';

function makeFakeSpawn() {
  let nextPid = 62000;
  const byPid = new Map();
  const spawnFn = function (cmd, args, opts) {
    const c = new EventEmitter();
    c.pid = ++nextPid;
    c.cmd = [cmd].concat(args || []);
    c.opts = opts;
    c.unref = function () {
      /* ignore */
    };
    byPid.set(c.pid, c);
    return c;
  };
  return {
    spawn: spawnFn,
    exitPid: function (pid, code, signal) {
      const c = byPid.get(pid);
      if (c) c.emit('exit', code === undefined ? 0 : code, signal || null);
    },
  };
}

function runIo() {
  const out = { printed: [], failed: null };
  return {
    out: out,
    io: {
      JSON_MODE: false,
      print: (l) => out.printed.push(l),
      jsonOut: () => {},
      fail: (m) => {
        out.failed = m;
      },
    },
  };
}

function runJsonIo() {
  const out = { printed: [], json: null, failed: null };
  return {
    out: out,
    io: {
      JSON_MODE: true,
      print: (l) => out.printed.push(l),
      jsonOut: (obj) => {
        out.json = obj;
      },
      fail: (m) => {
        out.failed = m;
      },
    },
  };
}

function listDirOrEmpty(dir) {
  return fs.existsSync(dir) ? fs.readdirSync(dir) : [];
}

test(
  'FAB-3819: start with --priority high and no reason is refused, leaving no job record or ledger event',
  async function () {
  const ctx = makeCtx();
  const fake = makeFakeSpawn();
  const ac = new AbortController();
  const srv = runner.serve(ctx, { pollMs: 25, handleSignals: false, signal: ac.signal, spawn: fake.spawn });
  try {
    const jobsDir = path.join(runner.runnerDir(ctx), 'jobs');
    const queueDir = path.join(runner.runnerDir(ctx), 'queue');

    // Plain CLI form without --reason.
    const plainErr = runIo();
    await runnercli.runCli(
      ctx,
      ['--owner', 'script:no-why-plain', '--priority', 'high', '--cwd', ctx.home, '--', 'sleep', '10'],
      plainErr.io,
    );
    assert.match(plainErr.out.failed, /reason is required for high/i);
    assert.match(plainErr.out.failed, /usage: keyflip run/);
    assert.deepStrictEqual(plainErr.out.printed, []);

    // Explicit `run start` form without --reason.
    const startErr = runIo();
    await runnercli.runCli(
      ctx,
      ['start', '--owner', 'script:no-why-start', '--priority', 'high', '--cwd', ctx.home, '--', 'sleep', '10'],
      startErr.io,
    );
    assert.match(startErr.out.failed, /reason is required for high/i);
    assert.match(startErr.out.failed, /usage: keyflip run/);

    // Whitespace-only --reason is also refused.
    const blankErr = runIo();
    await runnercli.runCli(
      ctx,
      [
        '--owner',
        'script:blank-why',
        '--priority',
        'high',
        '--reason',
        '  \n\t  ',
        '--cwd',
        ctx.home,
        '--',
        'sleep',
        '10',
      ],
      blankErr.io,
    );
    assert.match(blankErr.out.failed, /reason is required for high/i);

    // Direct runner.submit() with priority high and no reason is refused.
    await assert.rejects(
      runner.submit(ctx, { owner: 'script:direct-no-why', cmd: ['sleep', '10'], cwd: ctx.home, priority: 'high' }),
      /reason is required for high/i,
    );

    // MCP keyflip_run_start with priority high and no reason returns an error.
    const mcpErr = await mcp.handle(ctx, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'keyflip_run_start',
        arguments: {
          owner: 'script:mcp-no-why',
          command: ['sleep', '10'],
          cwd: ctx.home,
          priority: 'high',
          confirm: true,
        },
      },
    });
    assert.strictEqual(mcpErr.result.isError, true);
    assert.match(mcpErr.result.content[0].text, /reason is required for high/i);

    assert.deepStrictEqual(listDirOrEmpty(jobsDir), []);
    assert.deepStrictEqual(listDirOrEmpty(queueDir), []);
    assert.deepStrictEqual(ledger.query(ctx, { kind: 'run.priority' }), []);
  } finally {
    ac.abort();
    await srv;
  }
});

test(
  'FAB-3819: start with --priority high --reason stores priorityReason, writes why= to ledger, and shows in status',
  async function () {
  const ctx = makeCtx();
  config.set(ctx, 'runner.maxJobs', 1);
  const fake = makeFakeSpawn();
  const ac = new AbortController();
  const srv = runner.serve(ctx, { pollMs: 25, handleSignals: false, signal: ac.signal, spawn: fake.spawn });
  try {
    // Plain start fills the single slot.
    const plainOk = runIo();
    await runnercli.runCli(
      ctx,
      [
        '--owner',
        'script:sec',
        '--priority',
        'high',
        '--reason',
        'security fix',
        '--cwd',
        ctx.home,
        '--',
        'sleep',
        '60',
      ],
      plainOk.io,
    );
    assert.strictEqual(plainOk.out.failed, null);
    const j1Id = plainOk.out.printed[0];
    const j1 = runner.readJob(ctx, j1Id);
    assert.strictEqual(j1.state, 'running');
    assert.strictEqual(j1.priority, 'high');
    assert.strictEqual(j1.priorityReason, 'security fix');

    const j1Evs = ledger.query(ctx, { job: j1Id, kind: 'run.priority' });
    assert.strictEqual(j1Evs.length, 1);
    assert.strictEqual(j1Evs[0].result, 'none->high');
    assert.match(j1Evs[0].reason, /^from=none to=high by=script:sec why=security fix$/);

    // `run start` form waits behind the busy slot and preserves priorityReason.
    const startOk = runIo();
    await runnercli.runCli(
      ctx,
      [
        'start',
        '--owner',
        'script:sec2',
        '--priority',
        'high',
        '--reason',
        'security fix',
        '--cwd',
        ctx.home,
        '--',
        'sleep',
        '60',
      ],
      startOk.io,
    );
    assert.strictEqual(startOk.out.failed, null);
    const j2Id = startOk.out.printed[0];
    const j2 = runner.readJob(ctx, j2Id);
    assert.strictEqual(j2.state, 'waiting');
    assert.strictEqual(j2.priority, 'high');
    assert.strictEqual(j2.priorityReason, 'security fix');

    const j2Evs = ledger.query(ctx, { job: j2Id, kind: 'run.priority' });
    assert.strictEqual(j2Evs.length, 1);
    assert.match(j2Evs[0].reason, /from=none to=high by=script:sec2 why=security fix/);

    // MCP keyflip_run_start with reason also works.
    const mcpOk = await mcp.handle(ctx, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'keyflip_run_start',
        arguments: {
          owner: 'script:mcp-sec',
          command: ['sleep', '60'],
          cwd: ctx.home,
          priority: 'high',
          reason: 'cve hotfix',
          confirm: true,
        },
      },
    });
    assert.strictEqual(mcpOk.result.isError, false);
    assert.strictEqual(mcpOk.result.structuredContent.job.priorityReason, 'cve hotfix');

    // `run status` text, `--json`, and MCP `keyflip_run_status` show `priorityReason`.
    const statusText = runIo();
    await runnercli.runCli(ctx, ['status', j2Id], statusText.io);
    assert.ok(statusText.out.printed.includes('  priority: high'));
    assert.ok(statusText.out.printed.includes('  priority reason: security fix'));

    const statusJson = runJsonIo();
    await runnercli.runCli(ctx, ['status', j2Id, '--json'], statusJson.io);
    assert.strictEqual(statusJson.out.json.job.priorityReason, 'security fix');

    const mcpStatus = await mcp.handle(ctx, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'keyflip_run_status', arguments: { id: j2Id } },
    });
    assert.strictEqual(mcpStatus.result.isError, false);
    assert.strictEqual(mcpStatus.result.structuredContent.job.priorityReason, 'security fix');
  } finally {
    ac.abort();
    await srv;
  }
});

test(
  'FAB-3819: run prio high requires reason, low allows omitting reason, and MCP keyflip_run_prio enforces the rule',
  async function () {
  const ctx = makeCtx();
  config.set(ctx, 'runner.maxJobs', 1);
  const fake = makeFakeSpawn();
  const ac = new AbortController();
  const srv = runner.serve(ctx, { pollMs: 25, handleSignals: false, signal: ac.signal, spawn: fake.spawn });
  const deadline = 10000 * slow();
  try {
    const t0 = Date.now();
    await runner.submit(ctx, { owner: 'script:holder', cmd: ['sleep', '60'], cwd: ctx.home, env: {} }, { nowMs: t0 });
    const waiter = await runner.submit(
      ctx,
      { owner: 'script:waiter', cmd: ['sleep', '60'], cwd: ctx.home, env: {} },
      { nowMs: t0 + 10 },
    );
    assert.strictEqual(waiter.state, 'waiting');
    assert.strictEqual(waiter.priority, 'normal');
    assert.strictEqual(waiter.priorityReason, null);

    // CLI `run prio <id> high` without reason is refused and leaves record + ledger unchanged.
    const cliNoReason = runIo();
    await runnercli.runCli(ctx, ['prio', waiter.id, 'high'], cliNoReason.io);
    assert.match(cliNoReason.out.failed, /reason is required for high/i);
    assert.match(cliNoReason.out.failed, /usage: keyflip run prio/);
    assert.strictEqual(runner.readJob(ctx, waiter.id).priority, 'normal');
    assert.strictEqual(runner.readJob(ctx, waiter.id).priorityReason, null);
    assert.strictEqual(ledger.query(ctx, { job: waiter.id, kind: 'run.priority' }).length, 0);

    // MCP `keyflip_run_prio` high without reason returns an error and changes nothing.
    const mcpNoReason = await mcp.handle(ctx, {
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: { name: 'keyflip_run_prio', arguments: { id: waiter.id, priority: 'high', confirm: true } },
    });
    assert.strictEqual(mcpNoReason.result.isError, true);
    assert.match(mcpNoReason.result.content[0].text, /reason is required for high/i);
    assert.strictEqual(runner.readJob(ctx, waiter.id).priority, 'normal');
    assert.strictEqual(runner.readJob(ctx, waiter.id).priorityReason, null);
    assert.strictEqual(ledger.query(ctx, { job: waiter.id, kind: 'run.priority' }).length, 0);

    // CLI `run prio <id> high --reason ...` succeeds and records priorityReason + ledger why=.
    const cliWithReason = runIo();
    await runnercli.runCli(
      ctx,
      ['prio', waiter.id, 'high', '--by', 'claude:triage', '--reason', 'unblock deploy'],
      cliWithReason.io,
    );
    assert.strictEqual(cliWithReason.out.failed, null);
    const afterHigh = runner.readJob(ctx, waiter.id);
    assert.strictEqual(afterHigh.priority, 'high');
    assert.strictEqual(afterHigh.priorityReason, 'unblock deploy');

    const evsHigh = ledger.query(ctx, { job: waiter.id, kind: 'run.priority' });
    assert.strictEqual(evsHigh.length, 1);
    assert.strictEqual(evsHigh[0].reason, 'from=normal to=high by=claude:triage why=unblock deploy');

    // `run prio <id> low` without reason is allowed and clears stale high priorityReason.
    const cliLow = runIo();
    await runnercli.runCli(ctx, ['prio', waiter.id, 'low', '--by', 'claude:triage'], cliLow.io);
    assert.strictEqual(cliLow.out.failed, null);
    const afterLow = runner.readJob(ctx, waiter.id);
    assert.strictEqual(afterLow.priority, 'low');
    assert.strictEqual(afterLow.priorityReason, null);

    const evsLow = ledger.query(ctx, { job: waiter.id, kind: 'run.priority' });
    assert.strictEqual(evsLow.length, 2);
    assert.strictEqual(evsLow[1].reason, 'from=high to=low by=claude:triage why=-');

    // `run prio <id> normal --reason` stores optional reason when provided.
    const cliNorm = runIo();
    await runnercli.runCli(ctx, ['prio', waiter.id, 'normal', '--reason', 'back to queue'], cliNorm.io);
    assert.strictEqual(cliNorm.out.failed, null);
    assert.strictEqual(runner.readJob(ctx, waiter.id).priorityReason, 'back to queue');
    assert.ok(deadline > 0);
  } finally {
    ac.abort();
    await srv;
  }
});

test('FAB-3819: reason collapses newlines, trims, caps at 200 chars, and masks secrets', async function () {
  const ctx = makeCtx();
  config.set(ctx, 'runner.maxJobs', 1);
  const fake = makeFakeSpawn();
  const ac = new AbortController();
  const srv = runner.serve(ctx, { pollMs: 25, handleSignals: false, signal: ac.signal, spawn: fake.spawn });
  try {
    const t0 = Date.now();
    await runner.submit(ctx, { owner: 'script:holder', cmd: ['sleep', '60'], cwd: ctx.home, env: {} }, { nowMs: t0 });

    const longMultiline = '  first line\nsecond line\r\n' + 'x'.repeat(300) + '  ';
    const longJob = await runner.submit(
      ctx,
      {
        owner: 'script:long',
        cmd: ['sleep', '60'],
        cwd: ctx.home,
        priority: 'high',
        reason: longMultiline,
        env: {},
      },
      { nowMs: t0 + 10 },
    );
    assert.ok(longJob.priorityReason, 'priorityReason is stored');
    assert.strictEqual(/[\r\n]/.test(longJob.priorityReason), false, 'newlines collapsed to spaces');
    assert.ok(longJob.priorityReason.startsWith('first line second line '), 'trimmed and newlines collapsed');
    assert.ok(longJob.priorityReason.length <= 200, 'capped at 200 chars (got ' + longJob.priorityReason.length + ')');

    const longEv = ledger.query(ctx, { job: longJob.id, kind: 'run.priority' })[0];
    assert.strictEqual(/[\r\n]/.test(longEv.reason), false);
    const whyPart = longEv.reason.split('why=')[1];
    assert.strictEqual(whyPart, longJob.priorityReason);
    assert.ok(whyPart.length <= 200);

    // Secrets in reason are masked on both the job record and the ledger event.
    const secretJob = await runner.submit(
      ctx,
      {
        owner: 'script:sec-mask',
        cmd: ['sleep', '60'],
        cwd: ctx.home,
        priority: 'high',
        reason: 'rotate token=supersecretvalue123456 and ghp_abcdefghijklmnopqrstuvwxyz123456',
        env: {},
      },
      { nowMs: t0 + 20 },
    );
    assert.strictEqual(secretJob.priorityReason.indexOf('supersecretvalue123456'), -1);
    assert.strictEqual(secretJob.priorityReason.indexOf('ghp_abcdefghijklmnopqrstuvwxyz123456'), -1);
    assert.match(secretJob.priorityReason, /\[REDACTED\]/);

    const secEv = ledger.query(ctx, { job: secretJob.id, kind: 'run.priority' })[0];
    assert.strictEqual(secEv.reason.indexOf('supersecretvalue123456'), -1);
    assert.strictEqual(secEv.reason.indexOf('ghp_abcdefghijklmnopqrstuvwxyz123456'), -1);
    assert.match(secEv.reason, /why=.*\[REDACTED\]/);
  } finally {
    ac.abort();
    await srv;
  }
});

test('FAB-3819: keyflip run --help documents --reason on start and prio lines', async function () {
  const ctx = makeCtx();
  const helpIo = runIo();
  await runnercli.runCli(ctx, ['--help'], helpIo.io);
  const usage = helpIo.out.printed[0];
  assert.match(usage, /--priority high\|normal\|low[^\n]*--reason <text>/);
  assert.match(usage, /keyflip run prio <id> <high\|normal\|low>[^\n]*--reason <text>/);
});
