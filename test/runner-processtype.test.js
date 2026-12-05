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
  // the runner plist still abandons its process group: jobs outlive a reload of the runner
  assert.match(runner.buildPlist(C, { home: home }), /<key>AbandonProcessGroup<\/key><true\/>/);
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
