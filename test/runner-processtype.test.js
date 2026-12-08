// The launchd class of the job that carries the runner (FAB-2665). Every runner job inherits the
// ProcessType of dev.keyflip.daemon (or dev.keyflip.runner on its own) with its whole tree; Standard
// kept jobs at PRI 20 and a loaded machine ran them 24-50 times slower. These tests pin the default
// (Interactive), the config key runner.processType, the fallback for a bad value and the doctor line.
// launchctl is always a fake and HOME a temporary directory: no real launchd job is touched.
import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import { makeCtx } from './helpers.js';
import * as runner from '../src/runner.js';
import * as d from '../src/keyflipd.js';
import * as config from '../src/config.js';
import * as doctor from '../src/doctor.js';
import { daemonCli } from '../src/daemoncli.js';
import { runCli } from '../src/runnercli.js';

const C = { exec: '/usr/local/bin/node', args: ['/opt/keyflip/bin/keyflip.js', 'run', 'serve'] };

function processType(plist) {
  const m = /<key>ProcessType<\/key><string>([^<]*)<\/string>/.exec(plist);
  return m ? m[1] : null;
}

function fakeLaunchctl(calls) {
  const loadedSet = new Set();
  return function (cmd, args) {
    calls.push([cmd].concat(args).join(' '));
    if (cmd === 'launchctl' && args[0] === 'list')
      return loadedSet.has(args[1]) ? { code: 0, stdout: '"Label" = "' + args[1] + '";' } : { code: 113, stdout: '' };
    if (cmd === 'launchctl' && args[0] === 'unload') loadedSet.delete(path.basename(args[args.length - 1], '.plist'));
    if (cmd === 'launchctl' && args[0] === 'load') loadedSet.add(path.basename(args[args.length - 1], '.plist'));
    return { code: 0, stdout: '' };
  };
}

function fakeScript(ctx) {
  const script = path.join(ctx.home, 'keyflip.js');
  fs.writeFileSync(script, '');
  return script;
}

// ---- (a) the generated plist for each value ------------------------------------------------------

test('runner and daemon plists: Interactive by default, each runner.processType value written as launchd spells it', function () {
  const home = makeCtx().home;
  for (const build of [runner.buildPlist, d.buildPlist]) {
    assert.strictEqual(processType(build(C, { home: home })), 'Interactive', 'no value -> Interactive');
    assert.strictEqual(processType(build(C, { home: home, processType: 'interactive' })), 'Interactive');
    assert.strictEqual(processType(build(C, { home: home, processType: 'standard' })), 'Standard');
    assert.strictEqual(processType(build(C, { home: home, processType: 'background' })), 'Background');
  }
  // both plists abandon their process group: jobs outlive a reload of the runner or daemon
  assert.match(runner.buildPlist(C, { home: home }), /<key>AbandonProcessGroup<\/key><true\/>/);
  assert.match(d.buildPlist(C, { home: home }), /<key>AbandonProcessGroup<\/key><true\/>/);
});

test('run install writes the configured class; the default install is Interactive', function () {
  const ctx = makeCtx({ platform: 'darwin' });
  const script = fakeScript(ctx);
  const opts = { run: fakeLaunchctl([]), platform: 'darwin', script: script, execPath: process.execPath };
  let r = runner.install(ctx, opts);
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  assert.strictEqual(processType(fs.readFileSync(runner.plistPath(ctx.home), 'utf8')), 'Interactive');
  config.set(ctx, 'runner.processType', 'standard');
  r = runner.install(ctx, opts);
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  assert.strictEqual(processType(fs.readFileSync(runner.plistPath(ctx.home), 'utf8')), 'Standard', 'the old class');
});

test('daemon start writes the configured class; the default start is Interactive', function () {
  const ctx = makeCtx({ platform: 'darwin' });
  const script = fakeScript(ctx);
  const opts = { run: fakeLaunchctl([]), platform: 'darwin', script: script, execPath: process.execPath };
  let r = d.start(ctx, opts);
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  assert.strictEqual(processType(fs.readFileSync(d.plistPath(ctx.home), 'utf8')), 'Interactive');
  config.set(ctx, 'runner.processType', 'background');
  r = d.start(ctx, opts);
  assert.strictEqual(r.ok, true, JSON.stringify(r));
  assert.strictEqual(processType(fs.readFileSync(d.plistPath(ctx.home), 'utf8')), 'Background');
});

// ---- (b) an invalid value --------------------------------------------------------------------------

test('an invalid runner.processType falls back to Interactive and is refused by config set', function () {
  const ctx = makeCtx();
  assert.strictEqual(processType(runner.buildPlist(C, { home: ctx.home, processType: 'turbo' })), 'Interactive');
  assert.strictEqual(processType(d.buildPlist(C, { home: ctx.home, processType: '' })), 'Interactive');
  assert.strictEqual(d.plistProcessType(' Standard '), 'Standard', 'case and spaces do not matter');
  assert.throws(() => config.set(ctx, 'runner.processType', 'turbo'), /must be one of/);
  // a hand-edited file with a bad value reads as the default
  fs.writeFileSync(path.join(ctx.configDir, 'config.json'), JSON.stringify({ 'runner.processType': 'turbo' }));
  assert.strictEqual(d.processTypeOf(ctx), 'interactive');
  assert.strictEqual(config.get(ctx, 'runner.processType'), 'interactive');
});

// ---- (c) doctor -------------------------------------------------------------------------------------

function writePlist(home, label, text) {
  const p = path.join(home, 'Library', 'LaunchAgents', label + '.plist');
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text);
  return p;
}

async function priorityCheck(ctx) {
  const r = await doctor.diagnose(ctx, { platform: 'darwin' });
  return r.checks.find((x) => x.name === 'runner priority');
}

test('doctor: an installed daemon plist with Standard is shown against Interactive, with the fix', async function () {
  const ctx = makeCtx({ platform: 'darwin' });
  writePlist(ctx.home, d.LABEL, d.buildPlist(C, { home: ctx.home, processType: 'standard' }));
  let c = await priorityCheck(ctx);
  assert.ok(c, 'doctor has a runner priority line');
  assert.strictEqual(c.ok, 'warn');
  assert.match(c.detail, /dev\.keyflip\.daemon ProcessType is Standard, runner\.processType wants Interactive/);
  assert.match(c.fix, /^keyflip daemon start/);
  assert.deepStrictEqual(
    { installed: c.runnerPriority.installed, expected: c.runnerPriority.expected },
    { installed: 'Standard', expected: 'Interactive' },
  );
  // the same plist matches once the config asks for standard
  config.set(ctx, 'runner.processType', 'standard');
  c = await priorityCheck(ctx);
  assert.strictEqual(c.ok, true);
  assert.match(c.detail, /ProcessType Standard/);
  assert.strictEqual(c.fix, undefined);
});

test('doctor: a runner installed on its own is judged by its plist; a plist without ProcessType is a difference', async function () {
  const ctx = makeCtx({ platform: 'darwin' });
  writePlist(ctx.home, runner.LABEL, '<plist><dict><key>Label</key><string>dev.keyflip.runner</string></dict></plist>');
  let c = await priorityCheck(ctx);
  assert.strictEqual(c.ok, 'warn');
  assert.match(c.detail, /dev\.keyflip\.runner ProcessType is unset/);
  assert.match(c.fix, /^keyflip run install/);
  writePlist(ctx.home, runner.LABEL, runner.buildPlist(C, { home: ctx.home }));
  c = await priorityCheck(ctx);
  assert.strictEqual(c.ok, true);
  assert.match(c.detail, /dev\.keyflip\.runner ProcessType Interactive/);
});

test('doctor: no runner installed, or not macOS -> no runner priority line', async function () {
  const ctx = makeCtx({ platform: 'darwin' });
  assert.strictEqual(await priorityCheck(ctx), undefined);
  const lin = makeCtx();
  writePlist(lin.home, d.LABEL, d.buildPlist(C, { home: lin.home, processType: 'standard' }));
  const r = await doctor.diagnose(lin, { platform: 'linux' });
  assert.strictEqual(
    r.checks.find((x) => x.name === 'runner priority'),
    undefined,
  );
});

// ---- (d) reload refusal while runner jobs are running -----------------------------------------------

function writeRunningJob(ctx, overrides) {
  const rec = Object.assign(
    {
      version: 1,
      id: 'j-20261205-100000-abcdef',
      owner: 'script:gate',
      tool: 'script',
      ownerName: 'gate',
      label: 'build',
      cmd: ['node', '-e', 'setTimeout(() => {}, 60000)'],
      cwd: ctx.home,
      log: path.join(ctx.configDir, 'runner', 'logs', 'j-20261205-100000-abcdef.log'),
      state: 'running',
      pid: process.pid,
      pgid: process.pid,
      requestedAt: '2026-12-05T10:00:00.000Z',
      startedAt: '2026-12-05T10:00:00.000Z',
      startedAtMs: Date.now(),
    },
    overrides || {},
  );
  const jobsDir = path.join(ctx.configDir, 'runner', 'jobs');
  fs.mkdirSync(jobsDir, { recursive: true });
  fs.writeFileSync(path.join(jobsDir, rec.id + '.json'), JSON.stringify(rec, null, 2) + '\n');
  return rec;
}

function fakeIo() {
  const printed = [];
  const failed = [];
  return {
    JSON_MODE: false,
    printed,
    failed,
    print(s) {
      printed.push(String(s));
    },
    fail(s) {
      failed.push(String(s));
    },
    jsonOut(o) {
      printed.push(JSON.stringify(o));
    },
  };
}

function launchctlCalls(calls) {
  return calls.filter((c) => /^launchctl\b/.test(c));
}

test('run install refuses when a runner job is running, lists it, and proceeds with --force', function () {
  const ctx = makeCtx({ platform: 'darwin' });
  const script = fakeScript(ctx);
  const oldPlist = runner.buildPlist(C, { home: ctx.home, processType: 'standard' });
  writePlist(ctx.home, runner.LABEL, oldPlist);
  const job = writeRunningJob(ctx);
  const calls = [];
  const opts = { run: fakeLaunchctl(calls), platform: 'darwin', script: script, execPath: process.execPath };

  const blocked = runner.install(ctx, opts);
  assert.strictEqual(blocked.ok, false);
  assert.strictEqual(blocked.reason, 'running-jobs');
  assert.strictEqual(blocked.jobs.length, 1);
  assert.strictEqual(blocked.jobs[0].id, job.id);
  assert.strictEqual(blocked.jobs[0].owner, job.owner);
  assert.strictEqual(blocked.jobs[0].label, job.label);
  assert.strictEqual(blocked.jobs[0].pid, job.pid);
  assert.match(blocked.detail, new RegExp(job.id));
  assert.match(blocked.detail, /script:gate/);
  assert.match(blocked.detail, /\[build\]/);
  assert.match(blocked.detail, new RegExp('pid=' + job.pid));
  assert.match(blocked.detail, /--force/);
  assert.strictEqual(launchctlCalls(calls).length, 0, 'launchctl must not be called when refused');
  assert.strictEqual(fs.readFileSync(runner.plistPath(ctx.home), 'utf8'), oldPlist, 'existing plist stays untouched');

  const forced = runner.install(ctx, Object.assign({}, opts, { force: true }));
  assert.strictEqual(forced.ok, true, JSON.stringify(forced));
  assert.ok(launchctlCalls(calls).length > 0, 'launchctl runs with --force');
  assert.strictEqual(processType(fs.readFileSync(runner.plistPath(ctx.home), 'utf8')), 'Interactive');
});

test('daemon start refuses when a runner job is running, lists it, and proceeds with --force', function () {
  const ctx = makeCtx({ platform: 'darwin' });
  const script = fakeScript(ctx);
  const oldPlist = d.buildPlist(C, { home: ctx.home, processType: 'standard' });
  writePlist(ctx.home, d.LABEL, oldPlist);
  const job = writeRunningJob(ctx, { id: 'j-20261205-100001-123456', label: 'gate-run' });
  const calls = [];
  const opts = { run: fakeLaunchctl(calls), platform: 'darwin', script: script, execPath: process.execPath };

  const blocked = d.start(ctx, opts);
  assert.strictEqual(blocked.ok, false);
  assert.strictEqual(blocked.reason, 'running-jobs');
  assert.strictEqual(blocked.jobs.length, 1);
  assert.strictEqual(blocked.jobs[0].id, job.id);
  assert.match(blocked.detail, new RegExp(job.id));
  assert.match(blocked.detail, /script:gate/);
  assert.match(blocked.detail, /\[gate-run\]/);
  assert.match(blocked.detail, /--force/);
  assert.strictEqual(launchctlCalls(calls).length, 0, 'launchctl must not be called when refused');
  assert.strictEqual(processType(fs.readFileSync(d.plistPath(ctx.home), 'utf8')), 'Standard');

  const forced = d.start(ctx, Object.assign({}, opts, { force: true }));
  assert.strictEqual(forced.ok, true, JSON.stringify(forced));
  assert.ok(launchctlCalls(calls).length > 0, 'launchctl runs with --force');
  const nextPlist = fs.readFileSync(d.plistPath(ctx.home), 'utf8');
  assert.strictEqual(processType(nextPlist), 'Interactive');
  assert.match(nextPlist, /<key>AbandonProcessGroup<\/key><true\/>/);
});

test('stale or exited runner jobs do not block run install or daemon start', function () {
  const ctx = makeCtx({ platform: 'darwin' });
  const script = fakeScript(ctx);
  writeRunningJob(ctx, { id: 'j-20261205-100002-aaaaaa', state: 'exited', pid: 999998, pgid: null });
  writeRunningJob(ctx, { id: 'j-20261205-100003-bbbbbb', state: 'running', pid: 999999, pgid: null });
  const opts = {
    run: fakeLaunchctl([]),
    platform: 'darwin',
    script: script,
    execPath: process.execPath,
    alive: () => false,
  };
  assert.strictEqual(runner.install(ctx, opts).ok, true);
  assert.strictEqual(d.start(ctx, opts).ok, true);
});

test('CLI wiring: daemon start and run install refuse while jobs run and accept --force', async function () {
  const ctx = makeCtx({ platform: 'darwin' });
  const script = fakeScript(ctx);
  const job = writeRunningJob(ctx);
  const calls = [];
  const launchd = { run: fakeLaunchctl(calls), platform: 'darwin', script: script, execPath: process.execPath };

  const io1 = fakeIo();
  await daemonCli(ctx, ['start'], io1, { launchd });
  assert.strictEqual(io1.failed.length, 1);
  assert.match(io1.failed[0], new RegExp(job.id));
  assert.match(io1.failed[0], /--force/);
  assert.strictEqual(launchctlCalls(calls).length, 0);

  const io2 = fakeIo();
  await daemonCli(ctx, ['start', '--force'], io2, { launchd });
  assert.strictEqual(io2.failed.length, 0);
  assert.ok(launchctlCalls(calls).length > 0);

  calls.length = 0;
  const prevExit = process.exitCode;
  try {
    const io3 = fakeIo();
    process.exitCode = 0;
    await runCli(ctx, ['install'], io3, { launchd });
    assert.strictEqual(process.exitCode, 1);
    assert.ok(io3.printed.some((line) => line.includes(job.id) && line.includes('--force')));
    assert.strictEqual(launchctlCalls(calls).length, 0);

    const io4 = fakeIo();
    process.exitCode = 0;
    await runCli(ctx, ['install', '--force'], io4, { launchd });
    assert.strictEqual(process.exitCode, 0);
    assert.ok(launchctlCalls(calls).length > 0);
  } finally {
    process.exitCode = prevExit;
  }
});
