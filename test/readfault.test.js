// "There is none" and "it could not be read" are two answers (FAB-5260): every record a person or a tool can ask
// for ends with an error that names the file when it is there and cannot be read. Plus the call counts and the
// spelled-out switch.
import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import { makeCtx, tmpdir } from './helpers.js';
import * as ledger from '../src/ledger.js';
import * as auditview from '../src/auditview.js';
import * as backup from '../src/backup.js';
import * as clisurfaces from '../src/clisurfaces.js';
import * as codex from '../src/codex.js';
import * as commandcode from '../src/commandcode.js';
import * as callcount from '../src/callcount.js';
import * as kfstate from '../src/kfstate.js';
import * as loginhealth from '../src/loginhealth.js';
import * as mcp from '../src/mcp.js';
import * as pools from '../src/pools.js';
import * as runner from '../src/runner.js';
import * as switchgate from '../src/switchgate.js';
import * as vcs from '../src/vcs.js';

// The test runner switches counting off (test/run.js); this file checks it.
delete process.env.KEYFLIP_CALLCOUNT;
const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'keyflip.js');
// Permission bits do not stop root, and Windows has none.
const noModes = process.platform === 'win32' || (process.getuid && process.getuid() === 0);
const locked = { skip: noModes ? 'needs a user that file modes hold for' : false };
const NOT_READ = /could not be read \(EACCES\)/;

function closed(file, fn) {
  const mode = fs.statSync(file).mode & 0o777;
  fs.chmodSync(file, 0);
  const back = () => fs.chmodSync(file, mode);
  let out;
  try {
    out = fn();
  } catch (e) {
    back();
    throw e;
  }
  if (out && typeof out.then === 'function') return out.finally(back);
  back();
  return out;
}

const call = (ctx, name, args) =>
  mcp
    .handle(ctx, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: name, arguments: args || {} } })
    .then((r) => r.result);

function cli(home, args, env) {
  const r = spawnSync(process.execPath, [BIN].concat(args), {
    encoding: 'utf8',
    env: Object.assign({}, process.env, { HOME: home, XDG_CONFIG_HOME: '', KEYFLIP_TEST_OFFLINE: '1' }, env),
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

test('ledger: no folder is an empty answer; a folder or a month that cannot be read is an error', locked, async () => {
  const ctx = makeCtx();
  assert.deepStrictEqual(ledger.query(ctx, {}), []);
  ledger.append(ctx, { kind: 'job.start', tool: 'claude' });
  const dir = ledger.ledgerDir(ctx);
  const month = path.join(dir, fs.readdirSync(dir)[0]);
  closed(dir, () => assert.throws(() => ledger.query(ctx, {}), NOT_READ));
  closed(month, () => assert.throws(() => ledger.query(ctx, {}), NOT_READ));
  const r = await closed(dir, () => call(ctx, 'keyflip_ledger_query'));
  assert.strictEqual(r.isError, true);
  assert.match(r.content[0].text, NOT_READ);
  assert.strictEqual(ledger.query(ctx, {}).length, 1);
});

test('log: a log that cannot be read is an error, in the CLI and in the MCP tool', locked, async () => {
  const home = tmpdir();
  const ctx = makeCtx({ home: home });
  const file = auditview.path(ctx);
  assert.deepStrictEqual(auditview.view(ctx, {}), { entries: [], truncated: false });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '2026-01-01T00:00:00Z switch -> work\n');
  const r = await closed(file, () => call(ctx, 'keyflip_audit_log'));
  assert.strictEqual(r.isError, true);
  assert.match(r.content[0].text, NOT_READ);
  const c = closed(file, () => cli(home, ['log', '--json']));
  assert.strictEqual(c.code, 1);
  assert.match(JSON.parse(c.out).error.message, NOT_READ);
});

test('log: the deeper part is read when the tail does not settle the question, and truncated says what is left', () => {
  const ctx = makeCtx();
  const file = auditview.path(ctx);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const at = (i) => new Date(Date.UTC(2026, 0, 1) + i * 60000).toISOString();
  const line = (i, m) => at(i) + ' ' + m + ' ' + 'x'.repeat(80) + '\n';
  const n = 6000; // about 640 KB: more than the tail, less than the deep read
  let text = line(0, 'needle');
  for (let i = 1; i < n; i++) text += line(i, 'other');
  fs.writeFileSync(file, text);
  assert.ok(text.length > auditview.MAX_BYTES * 2);
  assert.strictEqual(auditview.tail(ctx, { grep: 'needle' }).length, 0, 'the tail alone misses it');
  assert.deepStrictEqual(
    auditview.view(ctx, { grep: 'needle' }).entries.map((e) => e.ts),
    [at(0)],
  );
  assert.strictEqual(auditview.view(ctx, { grep: 'needle' }).truncated, false);
  const since = auditview.view(ctx, { since: at(10), limit: 100000 });
  assert.strictEqual(since.entries.length, n - 10);
  assert.strictEqual(since.truncated, false);
  // Longer than the deep read: older matches may exist, and that is said.
  const big = line(0, 'needle') + ('y'.repeat(1000) + '\n').repeat(9000);
  fs.writeFileSync(file, big);
  assert.deepStrictEqual(auditview.view(ctx, { grep: 'needle' }), { entries: [], truncated: true });
});

test('history: a change history that cannot be read is an error; none, or none yet, is empty', locked, async (t) => {
  if (!vcs.gitAvailable()) return t.skip('no git');
  const ctx = makeCtx();
  assert.deepStrictEqual(vcs.readLog(ctx, 5), []);
  spawnSync('git', ['-C', ctx.configDir, 'init', '-q']);
  assert.deepStrictEqual(vcs.readLog(ctx, 5), [], 'a repository without a commit');
  fs.writeFileSync(path.join(ctx.configDir, 'a.json'), '{}');
  // Also for a user who signs every commit with a key that is not at hand.
  spawnSync('git', ['-C', ctx.configDir, 'config', 'commit.gpgsign', 'true']);
  spawnSync('git', ['-C', ctx.configDir, 'config', 'gpg.program', '/nonexistent/gpg']);
  assert.strictEqual(
    withVcs(() => vcs.commit(ctx, 'one')),
    true,
  );
  assert.strictEqual(vcs.readLog(ctx, 5).length, 1);
  const dir = path.join(ctx.configDir, '.git');
  const r = await closed(dir, () => call(ctx, 'keyflip_history'));
  assert.strictEqual(r.isError, true);
  assert.match(r.content[0].text, NOT_READ);
  assert.match(
    closed(path.join(dir, 'refs'), () => String(assertThrown(() => vcs.readLog(ctx, 5)))),
    /could not be read/,
  );
});

// The test runner switches versioning off for every test (KEYFLIP_VCS=off).
function withVcs(fn) {
  const was = process.env.KEYFLIP_VCS;
  delete process.env.KEYFLIP_VCS;
  try {
    return fn();
  } finally {
    if (was !== undefined) process.env.KEYFLIP_VCS = was;
  }
}

function assertThrown(fn) {
  try {
    fn();
  } catch (e) {
    return e;
  }
  assert.fail('did not throw');
}

test(
  'runner: job records that cannot be read are an error, and an unreadable runner file is "not known"',
  locked,
  async () => {
    const ctx = makeCtx();
    assert.deepStrictEqual(runner.list(ctx, {}), []);
    const jobs = path.join(runner.runnerDir(ctx), 'jobs');
    fs.mkdirSync(jobs, { recursive: true });
    const rf = path.join(runner.runnerDir(ctx), 'runner.json');
    fs.writeFileSync(rf, JSON.stringify({ pid: 999999, startedAt: 'x', startedAtMs: 1 }));
    assert.strictEqual(runner.runnerState(ctx, { fast: true }).alive, false);
    closed(rf, () => assert.strictEqual(runner.runnerState(ctx, { fast: true }).alive, null));
    closed(jobs, () => assert.throws(() => runner.list(ctx, {}), NOT_READ));
    const r = await closed(jobs, () => call(ctx, 'keyflip_run_list'));
    assert.strictEqual(r.isError, true);
    assert.match(r.content[0].text, NOT_READ);
    // The switch gate takes it as unknown, not as "nothing runs".
    const gate = closed(jobs, () => switchgate.check(ctx, 'claude', { atRisk: () => [] }));
    assert.notDeepStrictEqual(gate, switchgate.check(ctx, 'claude', { atRisk: () => [] }));
  },
);

test(
  'runner: one record that cannot be read is named beside the others, and stops who must know them all',
  locked,
  async () => {
    const home = tmpdir();
    const ctx = makeCtx({ home: home });
    const jobs = path.join(runner.runnerDir(ctx), 'jobs');
    fs.mkdirSync(jobs, { recursive: true });
    const ids = ['j-20260101-000001-aaaaaa', 'j-20260101-000002-bbbbbb'];
    const made = ids.filter(function (id) {
      fs.writeFileSync(
        path.join(jobs, id + '.json'),
        JSON.stringify({ id: id, tool: 'claude', state: 'done', cmd: [] }),
      );
      return runner.list(ctx, {}).some((j) => j.id === id);
    });
    assert.deepStrictEqual(made, ids, 'both are job records');
    const bad = path.join(jobs, ids[1] + '.json');
    closed(bad, () => assert.throws(() => runner.list(ctx, {}), NOT_READ));
    const r = await closed(bad, () => call(ctx, 'keyflip_run_list'));
    assert.ok(!r.isError);
    const j = JSON.parse(r.content[0].text);
    assert.deepStrictEqual(
      j.jobs.map((x) => x.id),
      [ids[0]],
    );
    assert.match(j.unreadable[0], NOT_READ);
    const c = closed(bad, () => cli(home, ['run', 'list', '--json']));
    assert.strictEqual(c.code, 1);
    assert.match(JSON.parse(c.out).unreadable[0], NOT_READ);
    const st = await closed(bad, () => kfstate.state(ctx));
    assert.match(st.unreadable[0], NOT_READ);
  },
);

test('login backups: none is an empty list, a folder that cannot be read is an error', locked, () => {
  const ctx = makeCtx();
  const kinds = [
    [() => codex.listBackups(ctx), path.join(ctx.configDir, 'backups')],
    [() => commandcode.listBackups(ctx), path.join(commandcode.surfaceRoot(ctx), '.backups')],
    [() => clisurfaces.listBackups(ctx, 'grok'), clisurfaces.backupsDir(ctx, 'grok')],
  ];
  kinds.forEach(function ([list, dir]) {
    assert.deepStrictEqual(list(), []);
    fs.mkdirSync(dir, { recursive: true });
    assert.deepStrictEqual(list(), []);
    closed(dir, () => assert.throws(list, NOT_READ));
  });
});

test('state: the parts that cannot be read are named and the command ends with 1', locked, async () => {
  const home = tmpdir();
  const ctx = makeCtx({ home: home });
  assert.deepStrictEqual((await kfstate.state(ctx)).unreadable, []);
  const snap = loginhealth.healthPath(ctx);
  fs.mkdirSync(path.dirname(snap), { recursive: true });
  fs.writeFileSync(snap, '{"at":"2026-01-01T00:00:00Z"}');
  const c = closed(snap, () => cli(home, ['state', '--json']));
  assert.strictEqual(c.code, 1);
  const j = JSON.parse(c.out);
  assert.match(j.note, NOT_READ);
  assert.strictEqual(j.unreadable.length, 1);
  const text = closed(snap, () => cli(home, ['state'])).out;
  assert.strictEqual(text.split('could not be read').length - 1, 1, 'said once');
  fs.writeFileSync(snap, '{"at":');
  assert.match((await kfstate.state(ctx)).unreadable[0], /damaged/);
});

test(
  'pools: a keysmith usage log that cannot be read is an unknown spend with the reason, never $0',
  locked,
  async () => {
    const ctx = makeCtx();
    const ks = path.join(ctx.home, 'ks');
    fs.mkdirSync(ks);
    const now = Date.parse('2026-12-10T12:00:00Z');
    const row = JSON.stringify({ ts: '2026-12-09T12:00:00Z', adapter: 'deepseek', cost: { usd: 2 } }) + '\n';
    fs.writeFileSync(path.join(ks, 'usage.jsonl'), row);
    fs.writeFileSync(path.join(ks, 'usage.jsonl.2026-12'), row);
    const cfg = path.join(ctx.home, 'keysmith.json');
    fs.writeFileSync(cfg, JSON.stringify({ limits: { spend: { adapters: { deepseek: 10 } } } }));
    const none = Object.fromEntries(
      ['claude', 'agy', 'kiro', 'codex', 'qoder', 'copilot', 'recorded'].map((n) => [n, async () => []]),
    );
    const read = async () => {
      const snap = await pools.readPools(ctx, { nowMs: now, keysmithDir: ks, keysmithConfig: cfg, readers: none });
      return snap.pools.filter((p) => p.source === 'keysmith' && p.pool === 'spend cap')[0];
    };
    assert.strictEqual((await read()).used, 4);
    const part = await closed(path.join(ks, 'usage.jsonl'), read);
    assert.strictEqual(part.used, null);
    assert.match(part.reason, NOT_READ);
    const all = await closed(ks, read);
    assert.strictEqual(all.used, null);
    assert.match(all.reason, NOT_READ);
  },
);

test('backup restore: read-only files do not stop it, and the change history that is there stays', () => {
  const ctx = makeCtx();
  const f = path.join(ctx.configDir, 'config.json');
  const obj = path.join(ctx.configDir, '.git', 'objects', 'ab');
  const head = path.join(ctx.configDir, '.git', 'HEAD');
  fs.mkdirSync(obj, { recursive: true });
  fs.writeFileSync(path.join(obj, 'cd'), 'object');
  fs.chmodSync(path.join(obj, 'cd'), 0o444);
  fs.writeFileSync(head, 'old');
  fs.writeFileSync(f, '{"v":1}');
  backup.create(ctx);
  fs.writeFileSync(f, '{"v":2}');
  fs.chmodSync(f, 0o400);
  fs.writeFileSync(head, 'new');
  backup.restore(ctx, '1');
  assert.strictEqual(fs.readFileSync(f, 'utf8'), '{"v":1}');
  if (process.platform !== 'win32') assert.strictEqual(fs.statSync(f).mode & 0o777, 0o400);
  assert.strictEqual(fs.readFileSync(head, 'utf8'), 'new');
  // No history left: the one in the backup comes back.
  fs.rmSync(path.join(ctx.configDir, '.git'), { recursive: true, force: true });
  const first = backup.list(ctx).filter((b) => !/pre-restore/.test(b.name))[0];
  backup.restore(ctx, first.name);
  assert.strictEqual(fs.readFileSync(head, 'utf8'), 'old');
});

test('call counts: names and days only, failures apart, old days go', async () => {
  const ctx = makeCtx();
  const day = 86400000;
  const now = Date.UTC(2026, 11, 22, 12);
  assert.deepStrictEqual(callcount.totals(ctx, { nowMs: now }).calls, []);
  callcount.called(ctx, 'cli', 'list', now - 100 * day);
  callcount.called(ctx, 'cli', 'list', now - 40 * day);
  callcount.called(ctx, 'cli', 'status', now);
  callcount.called(ctx, 'cli', 'status', now - day);
  callcount.failed(ctx, 'cli', 'status', now);
  assert.strictEqual(callcount.called(ctx, 'cli', '../x', now), false);
  const t = callcount.totals(ctx, { nowMs: now, days: 30 });
  assert.deepStrictEqual(t.calls, [{ via: 'cli', name: 'status', calls: 2, failed: 1, last: '2026-12-22' }]);
  assert.strictEqual(t.countingSince, '2026-11-12', 'the day older than the limit is gone');
  await call(ctx, 'keyflip_run_status', { id: 'nope' });
  const m = callcount.totals(ctx, {}).calls.filter((c) => c.via === 'mcp');
  assert.deepStrictEqual([m[0].name, m[0].calls, m[0].failed], ['keyflip_run_status', 1, 1]);
  const none = makeCtx();
  fs.rmSync(none.configDir, { recursive: true });
  callcount.called(none, 'cli', 'list');
  assert.strictEqual(fs.existsSync(none.configDir), false, 'counting never creates the config folder');
});

test('the CLI counts a command by its catalog name, and `keyflip switch` takes only an account', () => {
  const home = tmpdir();
  fs.mkdirSync(path.join(home, '.config', 'keyflip'), { recursive: true });
  cli(home, ['list']);
  cli(home, ['no-such-person']);
  const s = cli(home, ['switch', 'reset']);
  assert.strictEqual(s.code, 1);
  assert.match(s.err, /no such account: 'reset'/);
  assert.match(cli(home, ['switch']).err, /usage: keyflip switch <account>/);
  const r = JSON.parse(cli(home, ['ledger', 'calls', '--json']).out);
  const by = Object.fromEntries(r.calls.map((c) => [c.name, [c.calls, c.failed]]));
  assert.deepStrictEqual(by.list, [1, 0]);
  assert.deepStrictEqual(by.switch, [2, 2]);
  assert.strictEqual(JSON.stringify(r).indexOf('no-such-person'), -1);
  assert.strictEqual(cli(home, ['ledger', 'calls', '--days', '0']).code, 1);
  cli(home, ['clean', '--dry-run']);
  cli(home, ['list'], { KEYFLIP_CALLCOUNT: 'off' });
  const after = JSON.parse(cli(home, ['ledger', 'calls', '--json']).out).calls;
  assert.strictEqual(after.filter((c) => c.name === 'list')[0].calls, 1, 'off counts nothing');
  assert.strictEqual(after.filter((c) => c.name === 'clean').length, 0, 'a dry run writes nothing');
});
