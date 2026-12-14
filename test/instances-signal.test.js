// K9: not compared. The previous `launchInstance` called `pkill -f <pattern>` (and `pgrep -f`), so
// running these very tests against that code would have signalled a real process by name. The tests
// below therefore run only against the ownership-by-directory implementation and never against old code.
import { strict as assert } from 'assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { describe, it, after } from 'node:test';
import { launchInstance, killInstance, TOOL_ADAPTERS } from '../src/instances.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.join(__dirname, '..', 'src');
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

  it('ownership: exact directory boundary and --user-data-dir only, never a later argument', async function () {
    const { base, dir } = makeBase();
    const focuses = [];
    const started = [];
    const procs = [
      { pid: 801, command: path.join(dir + '2', 'x') },
      { pid: 802, command: '/usr/bin/foo ' + path.join(dir, 'x') },
      { pid: 803, command: '/usr/bin/bar --user-data-dir=' + dir },
    ];
    const res = await launchInstance('claude', 'acct', {
      base: base,
      listProcesses: () => procs,
      start: () => {
        started.push(1);
        return { code: 0 };
      },
      signal: () => {},
      focus: (pid) => focuses.push(pid),
      sleep: async () => {},
      lookupTimeoutMs: 10,
      pollIntervalMs: 1,
    });
    assert.equal(res.code, 'already-running');
    assert.deepEqual(focuses, [803]);
    assert.deepEqual(started, []);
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
