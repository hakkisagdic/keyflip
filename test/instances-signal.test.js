// K9: not compared. The previous `launchInstance` called `pkill -f <pattern>` (and `pgrep -f`), so
// running these very tests against that code would have signalled a real process by name. The tests
// below therefore run only against the ownership-by-directory implementation and never against old code.
import { strict as assert } from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import { describe, it, after } from 'node:test';
import { launchInstance, killInstance, TOOL_ADAPTERS } from '../src/instances.js';
import { makeCtx } from './helpers.js';
import * as runner from '../src/runner.js';
import * as ledger from '../src/ledger.js';
import * as mcp from '../src/mcp.js';
import * as cli from '../src/cli.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(__dirname, '..', 'src');
const BIN = path.join(__dirname, '..', 'bin', 'keyflip.js');
const adapter = TOOL_ADAPTERS.claude;
const temps = [];

after(function () {
  temps.forEach(function (dir) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  });
});

function walk(dir) {
  const out = [];
  for (const name of fs.readdirSync(dir)) {
    const p = path.join(dir, name);
    if (fs.statSync(p).isDirectory()) out.push(...walk(p));
    else if (p.endsWith('.js')) out.push(p);
  }
  return out;
}

function quotedTokens(line) {
  const out = [];
  const re = /(['"`])((?:\\.|(?!\1).)*)\1/g;
  let m;
  while ((m = re.exec(line))) out.push(m[2]);
  return out;
}

function staticViolations() {
  const out = [];
  for (const file of walk(SRC)) {
    fs.readFileSync(file, 'utf8')
      .split('\n')
      .forEach(function (line, i) {
        const toks = quotedTokens(line);
        for (const t of toks) {
          if (t === 'pkill' || t === 'killall') out.push(`${file}:${i + 1}: ${t}`);
        }
        const hasPgrep = toks.some((t) => t === 'pgrep' || t.endsWith('/pgrep'));
        if (hasPgrep && toks.includes('-f')) out.push(`${file}:${i + 1}: pgrep -f`);
      });
  }
  return out;
}

function makeBase(tool, slug) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'keyflip-signal-test-'));
  temps.push(base);
  const dir = path.join(base, tool || 'claude', slug || 'acct');
  fs.mkdirSync(dir, { recursive: true });
  return { base: base, dir: dir };
}

function makeInstance(base, tool, slug) {
  const dir = path.join(base, tool, slug);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function writeRecordedPid(dir, pid) {
  fs.writeFileSync(path.join(dir, 'instance.pid'), String(pid));
}

function readRecordedPid(dir) {
  const p = path.join(dir, 'instance.pid');
  return fs.existsSync(p) ? fs.readFileSync(p, 'utf8').trim() : null;
}

function exe(dir) {
  return path.join(dir, adapter.appName, 'Contents', 'MacOS', 'Claude');
}

function helper(dir) {
  return path.join(dir, adapter.appName, 'Contents', 'Frameworks', 'Helper');
}

function mainApp() {
  return '/Applications/Claude.app/Contents/MacOS/Claude';
}

// A live job record in a critical section, for the MCP refusal-before-gate check.
function criticalJob(ctx, tool) {
  const id = 'j-20261214-000000-abcdef';
  const rec = {
    version: 1,
    id: id,
    owner: tool + ':test',
    tool: tool,
    ownerName: 'test',
    label: null,
    cmd: ['sleep', '30'],
    cwd: ctx.home,
    critical: false,
    criticalLock: null,
    criticalSelf: true,
    state: 'running',
    startedAt: new Date().toISOString(),
    startedAtMs: Date.now(),
    pid: process.pid,
    pgid: 0,
  };
  fs.mkdirSync(path.join(runner.runnerDir(ctx), 'jobs'), { recursive: true });
  fs.writeFileSync(path.join(runner.runnerDir(ctx), 'jobs', id + '.json'), JSON.stringify(rec));
  return rec;
}

describe('instance launch/kill signal safety', function () {
  it('K1: src never signals or searches processes by name (no pkill/killall, no pgrep -f)', function () {
    assert.deepEqual(staticViolations(), []);
  });

  it('K2: launch refuses while the tool main app runs and closes nothing', async function () {
    const { base, dir } = makeBase();
    const started = [];
    const signals = [];
    const procs = [{ pid: 100, command: '/Applications/Claude.app/Contents/MacOS/Claude' }];
    const res = await launchInstance('claude', 'acct', {
      base: base,
      listProcesses: () => procs,
      start: () => {
        started.push(1);
        return { code: 0 };
      },
      signal: (pid, sig) => signals.push([pid, sig]),
      focus: () => {},
      sleep: async () => {},
      lookupTimeoutMs: 10,
      pollIntervalMs: 1,
    });
    assert.equal(res.started, false);
    assert.equal(res.code, 'main-app-running');
    assert.equal(res.pid, null);
    assert.deepEqual(started, []);
    assert.deepEqual(signals, []);
    assert.match(res.message, /Claude\.app/);
    assert.match(res.message, /--alongside/);
    assert.equal(readRecordedPid(dir), null);
  });

  it('K3: --alongside starts next to the running main app with no signal', async function () {
    const { base, dir } = makeBase();
    const started = [];
    const signals = [];
    let procs = [{ pid: 100, command: '/Applications/Claude.app/Contents/MacOS/Claude' }];
    const res = await launchInstance('claude', 'acct', {
      base: base,
      alongside: true,
      listProcesses: () => procs,
      signal: (pid, sig) => signals.push([pid, sig]),
      start: () => {
        started.push(1);
        procs = [...procs, { pid: 200, command: exe(dir) }];
        return { code: 0 };
      },
      sleep: async () => {},
      lookupTimeoutMs: 10,
      pollIntervalMs: 1,
    });
    assert.equal(res.started, true);
    assert.equal(res.code, 'alongside-started');
    assert.equal(started.length, 1);
    assert.deepEqual(signals, []);
    assert.equal(res.pid, 200);
  });

  it('K3: an already-running copy is focused, not started or signalled', async function () {
    const { base, dir } = makeBase();
    const started = [];
    const signals = [];
    const focuses = [];
    const procs = [
      { pid: 300, command: exe(dir) },
      { pid: 301, command: helper(dir) },
    ];
    const res = await launchInstance('claude', 'acct', {
      base: base,
      listProcesses: () => procs,
      start: () => {
        started.push(1);
        return { code: 0 };
      },
      signal: (pid, sig) => signals.push([pid, sig]),
      focus: (pid) => focuses.push(pid),
      sleep: async () => {},
      lookupTimeoutMs: 10,
      pollIntervalMs: 1,
    });
    assert.equal(res.code, 'already-running');
    assert.equal(res.started, false);
    assert.deepEqual(focuses, [300]);
    assert.deepEqual(started, []);
    assert.deepEqual(signals, []);
  });

  it('K4: launch closes the other copies pids by ownership, never the main app', async function () {
    const { base, dir } = makeBase();
    const other = makeInstance(base, 'claude', 'other');
    const signals = [];
    const started = [];
    const procs = [
      { pid: 500, command: exe(other) },
      { pid: 501, command: helper(other) },
      { pid: 502, command: '/usr/bin/unrelated' },
    ];
    const res = await launchInstance('claude', 'acct', {
      base: base,
      listProcesses: () => procs,
      signal: (pid, sig) => signals.push([pid, sig]),
      start: () => {
        started.push(1);
        procs.push({ pid: 600, command: exe(dir) });
        return { code: 0 };
      },
      sleep: async () => {},
      lookupTimeoutMs: 10,
      pollIntervalMs: 1,
    });
    assert.equal(res.started, true);
    assert.equal(res.pid, 600);
    assert.deepEqual(signals, [
      [500, 'SIGTERM'],
      [501, 'SIGTERM'],
    ]);
    assert.deepEqual(res.closed, [500, 501]);
    assert.equal(readRecordedPid(dir), '600');
  });

  it('K5: an unreadable process list aborts launch with nothing closed or started', async function () {
    const { base } = makeBase();
    const started = [];
    const signals = [];
    await assert.rejects(
      () =>
        launchInstance('claude', 'acct', {
          base: base,
          listProcesses: () => {
            throw new Error('ps failed');
          },
          start: () => {
            started.push(1);
            return { code: 0 };
          },
          signal: (pid, sig) => signals.push([pid, sig]),
        }),
      /process list/i,
    );
    assert.deepEqual(started, []);
    assert.deepEqual(signals, []);
  });

  it('K5: a failed starter aborts launch without recording a pid', async function () {
    const { base, dir } = makeBase();
    const procs = [{ pid: 502, command: '/usr/bin/unrelated' }];
    await assert.rejects(
      () =>
        launchInstance('claude', 'acct', {
          base: base,
          listProcesses: () => procs,
          start: () => ({ code: 1, stderr: 'boom' }),
          signal: () => {},
          sleep: async () => {},
        }),
      /Failed to launch/,
    );
    assert.equal(readRecordedPid(dir), null);
  });

  it('K8: the recorded pid is the copy main program, not the main app or a helper', async function () {
    const { base, dir } = makeBase();
    const signals = [];
    let procs = [{ pid: 100, command: '/Applications/Claude.app/Contents/MacOS/Claude' }];
    const res = await launchInstance('claude', 'acct', {
      base: base,
      alongside: true,
      listProcesses: () => procs,
      signal: (pid, sig) => signals.push([pid, sig]),
      start: () => {
        procs = [
          { pid: 100, command: '/Applications/Claude.app/Contents/MacOS/Claude' },
          { pid: 701, command: helper(dir) },
          { pid: 700, command: exe(dir) },
        ];
        return { code: 0 };
      },
      sleep: async () => {},
      lookupTimeoutMs: 10,
      pollIntervalMs: 1,
    });
    assert.equal(res.pid, 700);
    assert.equal(readRecordedPid(dir), '700');
    assert.deepEqual(signals, []);
  });

  it('ownership (kill): exact directory boundary and --user-data-dir only, never a later argument', async function () {
    const { base, dir } = makeBase();
    const signals = [];
    const procs = [
      { pid: 801, command: path.join(dir + '2', 'x') },
      { pid: 802, command: '/usr/bin/foo ' + path.join(dir, 'x') },
      { pid: 803, command: '/usr/bin/bar --user-data-dir=' + dir },
    ];
    const res = await killInstance('claude', 'acct', {
      base: base,
      listProcesses: () => procs,
      signal: (pid, sig) => signals.push([pid, sig]),
      sleep: async () => {},
      killDelayMs: 0,
    });
    assert.equal(res.killed, true);
    assert.deepEqual(res.signalled, [803]);
    assert.deepEqual(
      signals.map((s) => s[0]),
      [803, 803],
      'only 803 is ever signalled; 801 (work2) and 802 (a later argument) never are',
    );
  });

  it('R2-1: a helper under /Applications/<App>.app is not the main app, so the launch starts', async function () {
    const { base, dir } = makeBase();
    const started = [];
    const signals = [];
    let procs = [
      { pid: 111, command: '/Applications/Claude.app/Contents/Frameworks/Helper' },
      { pid: 112, command: '/Applications/Claude.app/Contents/Helpers/chrome-native-host' },
    ];
    const res = await launchInstance('claude', 'acct', {
      base: base,
      listProcesses: () => procs,
      signal: (pid, sig) => signals.push([pid, sig]),
      start: () => {
        started.push(1);
        procs = procs.concat([{ pid: 210, command: exe(dir) }]);
        return { code: 0 };
      },
      sleep: async () => {},
      lookupTimeoutMs: 10,
      pollIntervalMs: 1,
    });
    assert.equal(res.started, true);
    assert.equal(res.code, 'started');
    assert.equal(res.pid, 210);
    assert.deepEqual(started, [1]);
    assert.deepEqual(signals, []);
    assert.equal(readRecordedPid(dir), '210');
  });

  it('R2-2: a leftover helper of this copy is not "running", so the copy starts and is recorded', async function () {
    const { base, dir } = makeBase();
    const started = [];
    const signals = [];
    let procs = [{ pid: 301, command: helper(dir) }];
    const res = await launchInstance('claude', 'acct', {
      base: base,
      listProcesses: () => procs,
      signal: (pid, sig) => signals.push([pid, sig]),
      start: () => {
        started.push(1);
        procs = procs.concat([{ pid: 302, command: exe(dir) }]);
        return { code: 0 };
      },
      sleep: async () => {},
      lookupTimeoutMs: 10,
      pollIntervalMs: 1,
    });
    assert.equal(res.started, true);
    assert.equal(res.code, 'started');
    assert.equal(res.pid, 302);
    assert.deepEqual(started, [1]);
    assert.deepEqual(signals, [], 'the leftover helper is not signalled');
    assert.equal(readRecordedPid(dir), '302');
  });

  it('R2-3: main app running refuses at once and never asks the quit gate', async function () {
    const { base, dir } = makeBase();
    const gateCalls = [];
    const started = [];
    const signals = [];
    const procs = [{ pid: 100, command: mainApp() }];
    const res = await launchInstance('claude', 'acct', {
      base: base,
      listProcesses: () => procs,
      gate: async () => {
        gateCalls.push(1);
        return { ok: true };
      },
      start: () => {
        started.push(1);
        return { code: 0 };
      },
      signal: (pid, sig) => signals.push([pid, sig]),
      sleep: async () => {},
      lookupTimeoutMs: 10,
      pollIntervalMs: 1,
    });
    assert.equal(res.started, false);
    assert.equal(res.code, 'main-app-running');
    assert.deepEqual(gateCalls, []);
    assert.deepEqual(started, []);
    assert.deepEqual(signals, []);
    assert.equal(readRecordedPid(dir), null);
  });

  it('R2-3 (MCP): main app running refuses before the switch gate, from a critical job', async function () {
    const ctx = makeCtx({
      listProcesses: () => [{ pid: 100, command: mainApp() }],
    });
    const base = path.join(ctx.home, '.keyflip-instances');
    ctx.instancesBase = base;
    makeInstance(base, 'claude', 'acct');
    const job = criticalJob(ctx, 'claude-desktop');
    const r = await mcp.handle(ctx, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'keyflip_instance_launch', arguments: { tool: 'claude', account: 'acct', confirm: true } },
    });
    assert.equal(r.result.isError, true);
    assert.match(r.result.content[0].text, /Claude\.app is running/);
    assert.doesNotMatch(r.result.content[0].text, /switch gate/);
    assert.deepEqual(
      ledger.query(ctx, { kind: 'switch.fail' }),
      [],
      'no gate was asked, so no switch.fail was recorded for ' + job.id,
    );
  });

  it('R2-4: no other copy means no gate; another copy asks it once, before the first signal', async function () {
    const a = makeBase();
    const noGate = [];
    const noSignals = [];
    let procsA = [{ pid: 1, command: '/sbin/launchd' }];
    const resA = await launchInstance('claude', 'acct', {
      base: a.base,
      listProcesses: () => procsA,
      gate: async () => {
        noGate.push(1);
        return { ok: true };
      },
      signal: (pid, sig) => noSignals.push([pid, sig]),
      start: () => {
        procsA = procsA.concat([{ pid: 201, command: exe(a.dir) }]);
        return { code: 0 };
      },
      sleep: async () => {},
      lookupTimeoutMs: 10,
      pollIntervalMs: 1,
    });
    assert.equal(resA.started, true);
    assert.deepEqual(noGate, []);
    assert.deepEqual(noSignals, []);
    assert.equal(resA.gate, null);

    const b = makeBase();
    const other = makeInstance(b.base, 'claude', 'other');
    const order = [];
    const procsB = [{ pid: 500, command: exe(other) }];
    const resB = await launchInstance('claude', 'acct', {
      base: b.base,
      listProcesses: () => procsB,
      gate: async () => {
        order.push('gate');
        return { ok: true, gate: 'kept' };
      },
      signal: (pid) => order.push('signal:' + pid),
      start: () => {
        procsB.push({ pid: 600, command: exe(b.dir) });
        return { code: 0 };
      },
      sleep: async () => {},
      lookupTimeoutMs: 10,
      pollIntervalMs: 1,
    });
    assert.equal(resB.started, true);
    assert.deepEqual(order, ['gate', 'signal:500']);
    assert.equal(resB.gate && resB.gate.gate, 'kept');
  });

  it('R2-5: instance launch --json with the main app running is one JSON document and exit 1', function () {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'keyflip-json-test-'));
    temps.push(home);
    fs.mkdirSync(path.join(home, '.keyflip-instances', 'claude', 'acct'), { recursive: true });
    const binDir = path.join(home, 'fakebin');
    fs.mkdirSync(binDir);
    const psPath = path.join(binDir, 'ps');
    fs.writeFileSync(psPath, '#!/bin/sh\nprintf "  4242 ' + mainApp() + '\\n"\n');
    fs.chmodSync(psPath, 0o755);
    const env = Object.assign({}, process.env, {
      HOME: home,
      USERPROFILE: home,
      XDG_CONFIG_HOME: path.join(home, '.config'),
      KEYFLIP_CONFIG_DIR: path.join(home, '.config', 'keyflip'),
      PATH: binDir + path.delimiter + (process.env.PATH || ''),
    });
    const r = spawnSync(process.execPath, [BIN, 'instance', 'launch', 'claude', 'acct', '--json'], {
      encoding: 'utf8',
      env: env,
      timeout: 60000,
    });
    const lines = String(r.stdout || '')
      .trim()
      .split('\n')
      .filter(Boolean);
    assert.equal(r.status, 1, 'stderr: ' + r.stderr);
    assert.equal(lines.length, 1, 'stdout must hold exactly one JSON document: ' + r.stdout);
    const doc = JSON.parse(lines[0]);
    assert.equal(doc.schemaVersion, 1);
    assert.equal(doc.error && doc.error.code, 'main-app-running');
    assert.match(doc.error.message, /Claude\.app/);
  });

  it('R3-1: a copy gone during the gate is not signalled; the fresh table decides the start', async function () {
    const { base, dir } = makeBase();
    const other = makeInstance(base, 'claude', 'other');
    const started = [];
    const signals = [];
    let procs = [{ pid: 500, command: exe(other) }];
    const gateCalls = [];
    const res = await launchInstance('claude', 'acct', {
      base: base,
      listProcesses: () => procs,
      gate: async () => {
        gateCalls.push(1);
        // The other copy left while the gate waited; pid 500 is gone (and could be reused).
        procs = [{ pid: 1, command: '/sbin/launchd' }];
        return { ok: true, gate: 'kept' };
      },
      signal: (pid, sig) => signals.push([pid, sig]),
      start: () => {
        started.push(1);
        procs = procs.concat([{ pid: 201, command: exe(dir) }]);
        return { code: 0 };
      },
      sleep: async () => {},
      lookupTimeoutMs: 10,
      pollIntervalMs: 1,
    });
    assert.deepEqual(gateCalls, [1]);
    assert.deepEqual(signals, [], 'the pid read before the gate is stale and must never be signalled');
    assert.deepEqual(started, [1]);
    assert.equal(res.started, true);
    assert.equal(res.pid, 201);
  });

  it('R3-1: the main app appearing during the gate refuses before any signal', async function () {
    const { base, dir } = makeBase();
    const other = makeInstance(base, 'claude', 'other');
    const started = [];
    const signals = [];
    let procs = [{ pid: 500, command: exe(other) }];
    const res = await launchInstance('claude', 'acct', {
      base: base,
      listProcesses: () => procs,
      gate: async () => {
        procs = [{ pid: 100, command: mainApp() }];
        return { ok: true, gate: 'kept' };
      },
      signal: (pid, sig) => signals.push([pid, sig]),
      start: () => {
        started.push(1);
        procs = procs.concat([{ pid: 201, command: exe(dir) }]);
        return { code: 0 };
      },
      sleep: async () => {},
      lookupTimeoutMs: 10,
      pollIntervalMs: 1,
    });
    assert.deepEqual(signals, [], 'the stale pid is never signalled once the main app is up');
    assert.deepEqual(started, [], 'nothing is started once the main app is up');
    assert.equal(res.started, false);
    assert.equal(res.code, 'main-app-running');
    assert.match(res.message, /Claude\.app/);
    assert.ok(res.gate, 'the gate travels with the refusal so the owners can be woken');
    assert.equal(readRecordedPid(dir), null);
  });

  it('R3-1: an unreadable table after the gate aborts with nothing signalled or started', async function () {
    const { base, dir } = makeBase();
    const other = makeInstance(base, 'claude', 'other');
    const started = [];
    const signals = [];
    let broken = false;
    await assert.rejects(
      () =>
        launchInstance('claude', 'acct', {
          base: base,
          listProcesses: () => {
            if (broken) throw new Error('ps failed');
            return [{ pid: 500, command: exe(other) }];
          },
          gate: async () => {
            broken = true;
            return { ok: true, gate: 'kept' };
          },
          signal: (pid, sig) => signals.push([pid, sig]),
          start: () => {
            started.push(1);
            return { code: 0 };
          },
          sleep: async () => {},
          lookupTimeoutMs: 10,
          pollIntervalMs: 1,
        }),
      (e) => {
        assert.match(e.message, /process list/i);
        assert.ok(e.gate, 'the gate travels with the failure so the owners can be woken');
        return true;
      },
    );
    assert.deepEqual(signals, []);
    assert.deepEqual(started, []);
    assert.equal(readRecordedPid(dir), null);
  });

  it('R3-2: the gate stays readable for the caller but is never serialized into JSON', async function () {
    const { base, dir } = makeBase();
    const other = makeInstance(base, 'claude', 'other');
    let procs = [{ pid: 500, command: exe(other) }];
    const res = await launchInstance('claude', 'acct', {
      base: base,
      listProcesses: () => procs,
      gate: async () => ({ ok: true, gate: 'kept' }),
      signal: () => {},
      start: () => {
        procs = procs.concat([{ pid: 201, command: exe(dir) }]);
        return { code: 0 };
      },
      sleep: async () => {},
      lookupTimeoutMs: 10,
      pollIntervalMs: 1,
    });
    assert.equal(res.gate && res.gate.gate, 'kept', 'the caller still gets the gate for wakeAfterReopen');
    assert.equal(Object.prototype.propertyIsEnumerable.call(res, 'gate'), false);
    assert.equal(
      'gate' in JSON.parse(JSON.stringify(res)),
      false,
      'internal switch state must not leak into --json or any structured output',
    );
  });

  it('R3-2 (CLI): the command hands a quit gate only to the tools the switch gate governs', function () {
    const ctx = makeCtx();
    // Every launchable tool is in the switch gate's set, so each gets a gate function.
    Object.keys(TOOL_ADAPTERS).forEach(function (tool) {
      assert.equal(typeof cli.instanceGate(tool, ctx, 'acct'), 'function', tool + ' must get a quit gate');
    });
    // A tool outside the set gets no gate: launchInstance must never ask (or throw from) one.
    // Dropping the INSTANCE_TOOLS guard in instanceGate turns these red because a function would be
    // returned, and gateBeforeQuit would then throw "no switch gate for tool".
    ['codex', 'Claude', 'claude ', '', '__proto__', 'constructor'].forEach(function (tool) {
      assert.equal(
        cli.instanceGate(tool, ctx, 'acct'),
        undefined,
        JSON.stringify(tool) + ' is outside the switch gate and must get no gate at all',
      );
    });
  });

  it('R3-3 (MCP): a refused quit gate is reported as an error, naming the job', async function () {
    const ctx = makeCtx();
    const base = path.join(ctx.home, '.keyflip-instances');
    ctx.instancesBase = base;
    const other = path.join(base, 'kiro', 'other');
    fs.mkdirSync(path.join(base, 'kiro', 'work'), { recursive: true });
    fs.mkdirSync(other, { recursive: true });
    const otherExe = path.join(other, 'Kiro.app', 'Contents', 'MacOS', 'Kiro');
    ctx.listProcesses = () => [{ pid: 7001, command: otherExe }];
    const job = criticalJob(ctx, 'kiro');
    const r = await mcp.handle(ctx, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'keyflip_instance_launch', arguments: { tool: 'kiro', account: 'work', confirm: true } },
    });
    assert.equal(r.result.isError, true);
    assert.match(r.result.content[0].text, /switch gate/);
    assert.match(r.result.content[0].text, new RegExp(job.id));
    assert.equal(
      ledger.query(ctx, { kind: 'switch.fail' })[0].job_id,
      job.id,
      'the refusal is on the ledger so the agent can see why',
    );
  });

  it('K6: kill with no owned process signals nothing and clears the recorded pid', async function () {
    const { base, dir } = makeBase();
    writeRecordedPid(dir, 9001);
    const signals = [];
    const res = await killInstance('claude', 'acct', {
      base: base,
      listProcesses: () => [{ pid: 9999, command: '/usr/bin/other' }],
      signal: (pid, sig) => signals.push([pid, sig]),
      sleep: async () => {},
      killDelayMs: 0,
    });
    assert.equal(res.killed, false);
    assert.equal(res.code, 'gone');
    assert.deepEqual(signals, []);
    assert.equal(readRecordedPid(dir), null);
  });

  it('K7: a recorded pid that now belongs to another program is never signalled', async function () {
    const { base, dir } = makeBase();
    writeRecordedPid(dir, 9100);
    const signals = [];
    const res = await killInstance('claude', 'acct', {
      base: base,
      listProcesses: () => [
        { pid: 9100, command: '/Applications/Other.app/Contents/MacOS/Other' },
        { pid: 9999, command: '/usr/bin/x' },
      ],
      signal: (pid, sig) => signals.push([pid, sig]),
      sleep: async () => {},
      killDelayMs: 0,
    });
    assert.equal(res.code, 'gone');
    assert.deepEqual(signals, []);
    assert.equal(readRecordedPid(dir), null);
  });

  it('K6b: SIGKILL hits only pids still owned after the grace; a changed pid is skipped', async function () {
    const { base, dir } = makeBase();
    let call = 0;
    const signals = [];
    const listProcesses = () => {
      call += 1;
      if (call === 1) {
        return [
          { pid: 9201, command: exe(dir) },
          { pid: 9202, command: helper(dir) },
        ];
      }
      return [
        { pid: 9201, command: '/usr/bin/other' },
        { pid: 9203, command: exe(dir) },
        { pid: 9999, command: '/usr/bin/x' },
      ];
    };
    const res = await killInstance('claude', 'acct', {
      base: base,
      listProcesses: listProcesses,
      signal: (pid, sig) => signals.push([pid, sig]),
      sleep: async () => {},
      killDelayMs: 0,
    });
    assert.equal(res.killed, true);
    assert.deepEqual(signals, [
      [9201, 'SIGTERM'],
      [9202, 'SIGTERM'],
      [9203, 'SIGKILL'],
    ]);
    assert.deepEqual(res.signalled, [9201, 9202]);
    assert.deepEqual(res.forceKilled, [9203]);
  });

  it('kill: an unreadable process list aborts with nothing signalled', async function () {
    const { base } = makeBase();
    const signals = [];
    await assert.rejects(
      () =>
        killInstance('claude', 'acct', {
          base: base,
          listProcesses: () => {
            throw new Error('nope');
          },
          signal: (pid, sig) => signals.push([pid, sig]),
          sleep: async () => {},
          killDelayMs: 0,
        }),
      /process list/i,
    );
    assert.deepEqual(signals, []);
  });
});
