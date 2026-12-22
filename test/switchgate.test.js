// The switch gate (switchgate.js): every keyflip switch that quits an app waits for that tool's jobs in a
// critical section, records what the quit cuts, and wakes the owners after the reopen. Per tool, with
// fakes only: no app is quit or opened, no account is switched, no real process is scanned.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import { makeCtx } from './helpers.js';
import * as runner from '../src/runner.js';
import * as ledger from '../src/ledger.js';
import * as kfstate from '../src/kfstate.js';
import * as journal from '../src/kfagent/journal.js';
import * as desktopflow from '../src/kfagent/desktopflow.js';
import * as switchgate from '../src/switchgate.js';
import * as mcp from '../src/mcp.js';

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'keyflip.js');

// A process table with every app keyflip switches, each with one child that would die with it.
const PS = [
  '    1     0     1 10-00:00:00 /sbin/launchd',
  '  100     1   100    02:00:00 /Applications/Claude.app/Contents/MacOS/Claude',
  '  200   100   200       30:00 /bin/zsh -c make release',
  '  400     1   400    03:00:00 /Applications/Kiro.app/Contents/MacOS/Electron',
  '  401   400   401       10:00 node build.js',
  '  500     1   500    03:00:00 /Applications/Cursor.app/Contents/MacOS/Cursor',
  '  501   500   501       10:00 npm test',
  '  600     1   600    03:00:00 /Applications/ChatGPT.app/Contents/MacOS/ChatGPT',
  '  601   600   601       10:00 python train.py',
].join('\n');
const PROC = { ps: () => PS, alive: () => true, cwdOf: (pid) => '/work/' + pid };

let seq = 0;
function fakeJob(ctx, fields) {
  const id =
    'j-20261201-130000-' +
    String(100000 + seq++)
      .slice(-6)
      .replace(/\d/g, (d) => 'abcdef0123'[d]);
  const rec = Object.assign(
    {
      version: 1,
      id: id,
      owner: 'script:fake',
      tool: 'script',
      ownerName: 'fake',
      label: null,
      cmd: ['sleep', '30'],
      cwd: ctx.home,
      critical: false,
      criticalLock: null,
      criticalSelf: false,
      state: 'running',
      startedAt: new Date().toISOString(),
      startedAtMs: Date.now(),
      pid: 9000 + seq,
      pgid: 9000 + seq,
    },
    fields,
  );
  rec.ownerName = rec.owner.slice(rec.owner.indexOf(':') + 1);
  fs.mkdirSync(path.join(runner.runnerDir(ctx), 'jobs'), { recursive: true });
  fs.writeFileSync(path.join(runner.runnerDir(ctx), 'jobs', id + '.json'), JSON.stringify(rec));
  return rec;
}
function leave(ctx, id) {
  runner.critical(ctx, id, false);
}
function kinds(ctx, prefix) {
  return ledger
    .query(ctx, { kind: prefix || 'switch' })
    .map((e) => e.kind + (e.job_id ? '@' + e.job_id : '') + ':' + e.result);
}
function events(ctx, kind) {
  return ledger.query(ctx, { kind: kind });
}

// ---- Claude Desktop: through the journaled desktop flow (desktopflow.runTick) -------------------------

function fakeDesktop(opts) {
  opts = opts || {};
  let running = true;
  let clock = 1800000000000;
  let profile = 'alpha';
  const calls = { quit: 0, apply: 0, open: 0 };
  const deps = {
    target: 'beta',
    now: () => clock,
    isRunning: () => running,
    hasProfile: () => true,
    consolidate: () => ({ ok: true, merged: 0 }),
    sessions: opts.sessions || (() => []),
    quit: function () {
      calls.quit++;
      running = false;
    },
    open: function () {
      calls.open++;
      running = true;
    },
    apply: function (_c, t) {
      calls.apply++;
      profile = t;
      return { ok: true };
    },
    detect: () => ({ org: 'org-' + profile, profile: profile }),
    notify: async function () {},
    resume:
      opts.resume ||
      async function () {
        return { resumed: [], failed: [], unverified: [] };
      },
    decide: async (point, st) => (point === 'K2' && st.busyCount > 0 ? 'wait' : 'now'),
    waitMs: 20,
    pollMs: 5,
    openWaitMs: 20,
    criticalWaitSeconds: 60,
    gateDeps: { proc: PROC },
  };
  return {
    deps: deps,
    calls: calls,
    tick: (ms) => {
      clock += ms;
    },
    profile: () => profile,
  };
}

test('Claude Desktop: a critical job blocks the quit, and its leave lets the switch run to the end', async function () {
  const ctx = makeCtx();
  const job = fakeJob(ctx, { owner: 'claude-desktop:s1', tool: 'claude-desktop', criticalSelf: true });
  const app = fakeDesktop();

  const r1 = await desktopflow.runTick(ctx, app.deps);
  assert.strictEqual(r1.result, 'deferred');
  assert.strictEqual(r1.step, 'gate');
  assert.match(r1.reason, new RegExp('waiting for ' + job.id + ' \\(critical: self\\)'));
  assert.strictEqual(app.calls.quit, 0, 'never quit while the job is critical');
  assert.strictEqual(app.calls.apply, 0);

  // keyflip state shows the running gate in words.
  const st = await kfstate.state(ctx, {
    accounts: () => ({}),
    pendingSwitch: () => null,
    loginHealth: () => null,
    agent: () => null,
    proc: PROC,
  });
  assert.strictEqual(st.gates.waiting.length, 1);
  assert.match(
    st.gates.waiting[0].text,
    new RegExp('^waiting for ' + job.id + ' \\(critical: self\\) since \\S+, up to \\S+$'),
  );

  // A second tick while still critical: waits, and writes no second switch.wait for the same job.
  app.tick(10000);
  const r2 = await desktopflow.runTick(ctx, app.deps);
  assert.strictEqual(r2.result, 'deferred');
  assert.strictEqual(events(ctx, 'switch.wait').filter((e) => e.result === 'critical').length, 1);

  leave(ctx, job.id);
  app.tick(10000);
  // The gate waited, so the turn edge is checked once more before the quit.
  const recheck = await desktopflow.runTick(ctx, app.deps);
  assert.strictEqual(recheck.result, 'deferred');
  assert.strictEqual(recheck.step, 'turn_edge');
  assert.strictEqual(app.calls.quit, 0);
  const r3 = await desktopflow.runTick(ctx, app.deps);
  assert.strictEqual(r3.result, 'completed');
  assert.strictEqual(app.calls.quit, 1);
  assert.strictEqual(app.profile(), 'beta');
  assert.strictEqual(switchgate.states(ctx).waiting.length, 0, 'the gate file is gone');

  // The ledger: switch.wait names the job, switch.quit carries the at-risk list, switch.verify the wake.
  const wait = events(ctx, 'switch.wait').find((e) => e.result === 'critical');
  assert.strictEqual(wait.job_id, job.id);
  assert.strictEqual(wait.owner, 'claude-desktop:s1');
  assert.match(wait.reason, /critical: self/);
  assert.ok(events(ctx, 'switch.wait').some((e) => e.result === 'released' && e.job_id === job.id));
  const quitAtRisk = events(ctx, 'switch.quit').find((e) => /^at-risk:/.test(e.result));
  assert.strictEqual(quitAtRisk.result, 'at-risk:1');
  assert.match(quitAtRisk.reason, /200:zsh/);
  const cut = fs.readdirSync(path.join(runner.runnerDir(ctx), 'cut'));
  assert.strictEqual(cut.length, 1, 'the full at-risk list is kept beside the ledger');
  assert.strictEqual(
    JSON.parse(fs.readFileSync(path.join(runner.runnerDir(ctx), 'cut', cut[0]))).processes[0].pid,
    200,
  );
  const verify = events(ctx, 'switch.verify').find((e) => e.owner === 'claude-desktop:s1');
  assert.strictEqual(verify.result, 'notice:notice');
  const notice = JSON.parse(
    fs.readFileSync(path.join(runner.runnerDir(ctx), 'notices', 'claude-desktop_s1.json'), 'utf8'),
  );
  assert.strictEqual(notice.message, 'devam');
  assert.deepStrictEqual(notice.jobs, [job.id]);
  // Order: wait before quit before verify.
  const order = kinds(ctx).filter((k) => /switch\.(wait|quit|verify)/.test(k));
  assert.ok(
    order.indexOf(order.find((k) => /^switch\.wait/.test(k))) < order.findIndex((k) => /^switch\.quit/.test(k)),
  );
  assert.ok(order.findIndex((k) => /^switch\.quit/.test(k)) < order.findIndex((k) => /^switch\.verify/.test(k)));
});

test('Claude Desktop: a session that became busy while the gate waited is never cut', async function () {
  const ctx = makeCtx();
  const job = fakeJob(ctx, { owner: 'claude-desktop:s1', tool: 'claude-desktop', criticalSelf: true });
  let busy = false;
  const app = fakeDesktop({
    sessions: () => [{ entrypoint: 'claude-desktop', status: busy ? 'busy' : 'idle', sessionId: 'local_b' }],
  });
  assert.strictEqual(
    (await desktopflow.runTick(ctx, app.deps)).step,
    'gate',
    'idle at the turn edge, held by the gate',
  );
  busy = true; // a turn starts while the switch waits for the job
  leave(ctx, job.id);
  const r = await desktopflow.runTick(ctx, app.deps);
  assert.strictEqual(r.step, 'turn_edge');
  const r2 = await desktopflow.runTick(ctx, app.deps);
  assert.strictEqual(r2.result, 'deferred');
  assert.match(r2.reason, /1 busy session/);
  assert.strictEqual(app.calls.quit, 0, 'never quit under a busy session');
  busy = false;
  assert.strictEqual((await desktopflow.runTick(ctx, app.deps)).result, 'completed');
  assert.strictEqual(app.calls.quit, 1);
});

test('Claude Desktop: the timeout fails with no state change and names the job (output and keyflip state)', async function () {
  const ctx = makeCtx();
  const lockDir = path.join(ctx.home, 'repo', '.git');
  fs.mkdirSync(lockDir, { recursive: true });
  const job = fakeJob(ctx, {
    owner: 'claude:release',
    tool: 'claude',
    pid: 7001,
    pgid: 7001,
    criticalLock: path.join(lockDir, 'index.lock'),
  });
  fs.writeFileSync(job.criticalLock, JSON.stringify({ pid: 7001 }));
  const app = fakeDesktop();

  const r1 = await desktopflow.runTick(ctx, app.deps);
  assert.strictEqual(r1.result, 'deferred');
  assert.match(r1.reason, /lock ~\/repo\/\.git\/index\.lock/);
  app.tick(61000);
  const r2 = await desktopflow.runTick(ctx, app.deps);
  assert.strictEqual(r2.result, 'critical-timeout');
  assert.match(r2.reason, new RegExp(job.id));
  assert.match(r2.reason, /nothing was changed/);
  assert.strictEqual(app.calls.quit, 0, 'no quit');
  assert.strictEqual(app.calls.apply, 0, 'no swap');
  assert.strictEqual(app.profile(), 'alpha', 'the desktop stays where it was');
  assert.strictEqual(journal.listOpen(ctx).length, 0, 'the flow is closed');
  assert.strictEqual(journal.listAll(ctx)[0].result, 'critical-timeout');

  const fails = events(ctx, 'switch.fail');
  assert.strictEqual(fails.length, 1, 'one switch.fail, the gate one (with the job)');
  assert.strictEqual(fails[0].job_id, job.id);
  assert.strictEqual(fails[0].result, 'critical-timeout');
  const st = switchgate.states(ctx);
  assert.strictEqual(st.waiting.length, 0);
  assert.strictEqual(st.failed[0].job, job.id);
  assert.match(st.failed[0].text, new RegExp('switch failed: job ' + job.id));
});

test('Claude Desktop: non-critical jobs are untouched and never hold the switch', async function () {
  const ctx = makeCtx();
  const calm = fakeJob(ctx, { owner: 'claude-desktop:calm', tool: 'claude-desktop' });
  const other = fakeJob(ctx, { owner: 'kiro:busy', tool: 'kiro', criticalSelf: true }); // another tool's app
  const before = fs.readFileSync(path.join(runner.runnerDir(ctx), 'jobs', calm.id + '.json'), 'utf8');
  const app = fakeDesktop();
  const merges = [];
  app.deps.mergeFields = function (_c, o) {
    merges.push(Object.assign({ running: app.deps.isRunning() }, o));
  };
  const r = await desktopflow.runTick(ctx, app.deps);
  assert.strictEqual(r.result, 'completed');
  assert.deepStrictEqual(
    merges,
    [{ running: false, target: 'beta', fieldMerge: true }],
    'the session field merge runs once, after the swap, with Claude closed',
  );
  assert.strictEqual(app.calls.quit, 1);
  assert.strictEqual(
    events(ctx, 'switch.wait').filter((e) => e.job_id).length,
    0,
    'no gate wait at all (the notice and turn-edge steps of the flow carry no job)',
  );
  assert.strictEqual(
    fs.readFileSync(path.join(runner.runnerDir(ctx), 'jobs', calm.id + '.json'), 'utf8'),
    before,
    'the calm job record is not touched',
  );
  assert.ok(runner.readJob(ctx, other.id).criticalSelf, 'the other tool keeps its critical section');
  assert.ok(!fs.existsSync(path.join(runner.runnerDir(ctx), 'notices')), 'nobody waited, nobody is woken');
});

test('Claude Desktop: sessions the resume path knows are recorded as switch.verify through it', async function () {
  const ctx = makeCtx();
  const job = fakeJob(ctx, { owner: 'claude-desktop:local_s9', tool: 'claude-desktop', criticalSelf: true });
  const app = fakeDesktop({
    resume: async () => ({ resumed: [{ sessionId: 'local_s9', title: 'build' }], failed: [], unverified: [] }),
  });
  await desktopflow.runTick(ctx, app.deps);
  leave(ctx, job.id);
  await desktopflow.runTick(ctx, app.deps); // the turn-edge re-check after the gate waited
  const r = await desktopflow.runTick(ctx, app.deps);
  assert.strictEqual(r.result, 'completed');
  const v = events(ctx, 'switch.verify').filter((e) => /^resume:/.test(e.result));
  assert.ok(v.some((e) => e.owner === 'claude-desktop:local_s9' && e.result === 'resume:resumed'));
  assert.ok(
    !fs.existsSync(path.join(runner.runnerDir(ctx), 'notices', 'claude-desktop_local_s9.json')),
    'an owner the resume path woke gets no notice file',
  );
});

// ---- Kiro, Cursor, ChatGPT/Codex: the one-shot gate their instance launch/kill uses -------------------

async function oneShotSwitch(ctx, tool, opts) {
  opts = opts || {};
  let clock = 1800000000000;
  const app = { quit: 0, open: 0 };
  let naps = 0;
  const g = await switchgate.beforeQuit(
    ctx,
    { tool: tool, account: 'second' },
    {
      now: () => clock,
      sleep: async function (ms) {
        naps++;
        clock += ms;
        if (opts.onNap) opts.onNap(naps);
      },
      pollMs: 10000,
      limitSeconds: 30,
      deps: { proc: PROC },
    },
  );
  if (!g.ok) return { g: g, app: app };
  app.quit++; // the fake app quits...
  app.open++; // ...and comes back on the other account
  const woke = switchgate.afterReopen(ctx, g, { nowMs: clock });
  return { g: g, app: app, woke: woke };
}

[
  { tool: 'kiro', owner: 'kiro:spec-run', jobTool: 'kiro', risk: '401:node' },
  { tool: 'cursor', owner: 'cursor:agent', jobTool: 'cursor', risk: '501:npm' },
  { tool: 'chatgpt', owner: 'codex:task', jobTool: 'codex', risk: '601:python' },
  { tool: 'codex', owner: 'chatgpt:chat', jobTool: 'chatgpt', risk: null },
].forEach(function (c) {
  test(
    c.tool + ': a critical job blocks the quit, its leave lets the switch finish, the ledger has it all',
    async function () {
      const ctx = makeCtx();
      const job = fakeJob(ctx, { owner: c.owner, tool: c.jobTool, criticalSelf: true });
      const calm = fakeJob(ctx, { owner: c.jobTool + ':calm', tool: c.jobTool });
      const r = await oneShotSwitch(ctx, c.tool, {
        onNap: function (n) {
          if (n === 1) {
            assert.strictEqual(switchgate.states(ctx).waiting[0].job, job.id, 'keyflip state shows the wait');
            leave(ctx, job.id);
          }
        },
      });
      assert.strictEqual(r.g.ok, true);
      assert.strictEqual(r.app.quit, 1);
      const wait = events(ctx, 'switch.wait').find((e) => e.result === 'critical');
      assert.strictEqual(wait.job_id, job.id);
      assert.strictEqual(wait.tool, switchgate.gateTool(c.tool));
      const q = events(ctx, 'switch.quit')[0];
      if (c.risk) {
        assert.strictEqual(q.result, 'at-risk:1');
        assert.match(q.reason, new RegExp(c.risk));
      } else assert.strictEqual(q.result, 'at-risk:0', 'Codex has no app bundle to scan: nothing listed');
      const v = events(ctx, 'switch.verify');
      assert.deepStrictEqual(
        v.map((e) => e.owner + '=' + e.result),
        [c.owner + '=notice:notice'],
      );
      assert.strictEqual(runner.readJob(ctx, calm.id).criticalSelf, false, 'the calm job is untouched');
      assert.ok(!v.some((e) => e.owner === calm.owner), 'a calm job is not woken');
    },
  );

  test(c.tool + ': the timeout fails with nothing quit and names the job', async function () {
    const ctx = makeCtx();
    const job = fakeJob(ctx, { owner: c.owner, tool: c.jobTool, critical: true });
    const r = await oneShotSwitch(ctx, c.tool);
    assert.strictEqual(r.g.ok, false);
    assert.match(r.g.reason, new RegExp(job.id + ' \\(critical: flag\\) owned by ' + c.owner));
    assert.strictEqual(r.app.quit, 0, 'nothing quit');
    const f = events(ctx, 'switch.fail');
    assert.strictEqual(f.length, 1);
    assert.strictEqual(f[0].job_id, job.id);
    assert.strictEqual(events(ctx, 'switch.quit').length, 0, 'no quit was recorded');
    assert.strictEqual(switchgate.states(ctx).failed[0].job, job.id, 'keyflip state names the blocker');
  });
});

test('a non-critical job whose process the quit cuts is woken afterwards (why: cut)', async function () {
  const ctx = makeCtx();
  const cut = fakeJob(ctx, { owner: 'script:nightly', tool: 'script', pid: 401, pgid: 401 });
  const r = await oneShotSwitch(ctx, 'kiro');
  assert.strictEqual(r.g.ok, true);
  assert.strictEqual(events(ctx, 'switch.wait').length, 0, 'not critical: no wait');
  const n = JSON.parse(fs.readFileSync(path.join(runner.runnerDir(ctx), 'notices', 'script_nightly.json'), 'utf8'));
  assert.strictEqual(n.why, 'cut');
  assert.deepStrictEqual(n.jobs, [cut.id]);
});

test('a critical job of another tool, listed by orphans-at-risk for this app, blocks it too', async function () {
  const ctx = makeCtx();
  const job = fakeJob(ctx, { owner: 'script:deploy', tool: 'script', pid: 501, pgid: 501, criticalSelf: true });
  const c = switchgate.check(ctx, 'cursor', { proc: PROC });
  assert.strictEqual(c.decision, 'wait');
  assert.strictEqual(c.blocking[0].id, job.id);
  assert.strictEqual(c.blocking[0].atRisk, true);
  assert.strictEqual(switchgate.check(ctx, 'kiro', { proc: PROC }).decision, 'go', 'not in Kiro: Kiro is free');
});

test('an unreadable process table blocks every critical job, whatever its tool, and says why', function () {
  const ctx = makeCtx();
  const other = fakeJob(ctx, { owner: 'script:deploy', tool: 'script', pid: 7001, pgid: 7001, criticalSelf: true });
  const relaxed = fakeJob(ctx, { owner: 'script:idle', tool: 'script', pid: 7002, pgid: 7002, criticalSelf: false });
  const blind = {
    ps: () => {
      throw new Error('ps failed');
    },
    alive: () => true,
    cwdOf: () => null,
  };
  const c = switchgate.check(ctx, 'cursor', { proc: blind });
  assert.strictEqual(c.decision, 'wait');
  assert.deepStrictEqual(
    c.blocking.map((b) => b.id),
    [other.id],
    'a non-critical job never blocks',
  );
  assert.deepStrictEqual(c.blocking[0].reasons, ['self', 'at-risk-unknown']);
  assert.strictEqual(c.blocking[0].atRisk, false);
  assert.strictEqual(relaxed.state, 'running');
  // A different tool is held too: with the table unknown nobody can prove the quit is safe.
  assert.strictEqual(switchgate.check(ctx, 'kiro', { proc: blind }).decision, 'wait');
});

test('an unreadable job list waits with an explicit unknown blocker instead of reporting go', function () {
  const ctx = makeCtx();
  fakeJob(ctx, { criticalSelf: true });
  const c = switchgate.check(ctx, 'cursor', {
    atRisk: () => [],
    jobs: () => {
      throw new Error('unreadable jobs dir');
    },
  });
  assert.strictEqual(c.decision, 'wait');
  assert.strictEqual(c.blocking.length, 1);
  assert.strictEqual(c.blocking[0].id, 'unknown');
  assert.deepStrictEqual(c.blocking[0].reasons, ['jobs-unknown']);
});

test('the MCP instance launch refuses at once, naming the job, while a Kiro job is critical', async function () {
  const ctx = makeCtx();
  // Another Kiro copy runs, so the launch will close it and must ask the gate first. The target and
  // other copies are plain directories: no app is launched and no pid is signalled.
  const base = path.join(ctx.home, '.keyflip-instances');
  ctx.instancesBase = base;
  const other = path.join(base, 'kiro', 'other');
  fs.mkdirSync(path.join(base, 'kiro', 'work'), { recursive: true });
  fs.mkdirSync(other, { recursive: true });
  const otherExe = path.join(other, 'Kiro.app', 'Contents', 'MacOS', 'Kiro');
  ctx.listProcesses = () => [{ pid: 7001, command: otherExe }];
  // A live pid (this test process) so the record counts as running without any process seam.
  const job = fakeJob(ctx, { owner: 'kiro:spec', tool: 'kiro', pid: process.pid, pgid: 0, criticalSelf: true });
  const r = await mcp.handle(ctx, {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'keyflip_instance_launch', arguments: { tool: 'kiro', account: 'work', confirm: true } },
  });
  assert.strictEqual(r.result.isError, true);
  assert.match(r.result.content[0].text, /switch gate/);
  assert.match(r.result.content[0].text, new RegExp(job.id));
  assert.strictEqual(events(ctx, 'switch.fail')[0].job_id, job.id);
});

test('desktop.criticalWaitSeconds is a config key with the 1800 s default', function () {
  const ctx = makeCtx();
  assert.strictEqual(switchgate.waitSecondsOf(ctx), 1800);
  assert.strictEqual(switchgate.waitSecondsOf(ctx, { limitSeconds: 5 }), 5);
});

// ---- dry run ------------------------------------------------------------------------------------------

// Everything under HOME, byte for byte, as test/switch-dryrun.test.js does it: the state repo's own .git
// objects and the activity log are left out (keyflip logs every command, a dry run included, and versions
// its metadata repo; neither is a switch write). The ledger, the runner's files and every login are in.
function snapshot(dir) {
  const out = {};
  (function walk(d) {
    let entries;
    try {
      entries = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    entries.forEach(function (e) {
      const p = path.join(d, e.name);
      if (p.indexOf(path.sep + '.git' + path.sep) !== -1 || e.name === '.git' || /\.log$/i.test(p)) return;
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) {
        const st = fs.statSync(p);
        out[path.relative(dir, p)] = st.size + ':' + st.mtimeMs + ':' + fs.readFileSync(p, 'utf8');
      }
    });
  })(dir);
  return out;
}

test('keyflip <acct> --only app --dry-run reports the gate decision and writes nothing', function () {
  const ctx = makeCtx();
  const home = ctx.home;
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', '.credentials.json'), '{"live":"TOKEN-1"}');
  fs.writeFileSync(
    path.join(home, '.claude.json'),
    JSON.stringify({ oauthAccount: { emailAddress: 'alice@example.com' }, userID: 'u1' }),
  );
  const env = Object.assign({}, process.env, {
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: path.join(home, '.config'),
    KEYFLIP_CONFIG_DIR: ctx.configDir,
    KEYFLIP_TEST_CLAUDE: 'stopped',
    KEYFLIP_APP_BUNDLE: path.join(home, 'no-such-Claude.app'),
  });
  const add = spawnSync(process.execPath, [BIN, 'add'], { env: env, encoding: 'utf8' });
  assert.strictEqual(add.status, 0, add.stderr);
  // A live pid, so the job counts as running in the spawned CLI too.
  const job = fakeJob(ctx, {
    owner: 'claude-desktop:s1',
    tool: 'claude-desktop',
    pid: process.pid,
    pgid: 0,
    criticalSelf: true,
  });
  const before = snapshot(home);
  const r = spawnSync(process.execPath, [BIN, 'alice', '--only', 'app', '--dry-run'], { env: env, encoding: 'utf8' });
  const after = snapshot(home);
  assert.match(r.stdout, /dry run/);
  assert.match(
    r.stdout,
    new RegExp('gate:\\s+would wait up to 1800s for ' + job.id + ' \\(critical: self\\) owned by claude-desktop:s1'),
  );
  assert.deepStrictEqual(Object.keys(after).sort(), Object.keys(before).sort(), 'no file appeared or vanished');
  Object.keys(before).forEach(function (k) {
    assert.strictEqual(after[k], before[k], k + ' is unchanged');
  });

  leave(ctx, job.id);
  const free = spawnSync(process.execPath, [BIN, 'alice', '--only', 'app', '--dry-run', '--json'], {
    env: env,
    encoding: 'utf8',
  });
  const j = JSON.parse(free.stdout);
  assert.strictEqual(j.gate.decision, 'go');
});
