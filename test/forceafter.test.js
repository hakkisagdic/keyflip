// --force-after: a switch waits for a working agent only so long, asks, and cuts it on a yes or on no answer.
// The whole command (keyflip <account> --force-after) is in forceafter-cli.test.js.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import { createInterface } from 'readline';
import { PassThrough } from 'stream';
import { spawn } from 'child_process';
import { once } from 'events';
import { roomThere, makeCtx } from './helpers.js';
import * as cli from '../src/cli.js';
import { emitNotice } from '../src/desktopnotice.js';
import * as config from '../src/config.js';
import * as desktoprestart from '../src/desktoprestart.js';
import * as fa from '../src/forceafter.js';
import * as desktopflow from '../src/kfagent/desktopflow.js';
import * as journal from '../src/kfagent/journal.js';

const MIN = 60000;
const T = Date.now();
const ID = 'local_11111111-1111-4111-8111-111111111111';

function machine(t) {
  const ctx = makeCtx({ platform: 'darwin', appDataDir: true });
  t.after(() => fs.rmSync(ctx.home, { recursive: true, force: true }));
  fs.mkdirSync(path.join(ctx.home, '.claude', 'sessions'), { recursive: true });
  return ctx;
}
const sessionFile = (ctx, pid) => path.join(ctx.home, '.claude', 'sessions', pid + '.json');
function session(ctx, o) {
  const s = Object.assign(
    { pid: process.pid, entrypoint: 'claude-desktop', status: 'busy', name: 'report', hostSessionId: ID },
    o,
  );
  fs.writeFileSync(sessionFile(ctx, s.pid), JSON.stringify(s));
  return s;
}

// A desktop switch through the agent on a clock of its own; every time is in minutes since the start.
// said: [at, answer] for the question that is up then. working(min) -> the names of the working sessions.
function switching(ctx, o) {
  const log = [];
  let running = true;
  let now = T;
  let askedAt = null;
  let said = null;
  const ended = new Set();
  const min = () => Math.round(((now - T) / MIN) * 100) / 100;
  const names = function () {
    const list = o.working ? o.working(min()) : o.idleAt !== undefined && min() >= o.idleAt ? [] : ['report'];
    return list.filter((n) => !ended.has(n));
  };
  const force = o.force && {
    afterMs: (o.after || 1) * MIN,
    answerMs: MIN,
    asker: {
      by: 'terminal',
      ask: function (text, _ms, _target, answer) {
        const who = / still working: (.*)$/.exec(text)[1].replace(/ \([^)]*\)/g, '');
        askedAt = min();
        said = answer;
        log.push('ask ' + min() + (who === 'report' ? '' : ' ' + who));
        return true;
      },
      close: () => {},
    },
    stop: async function (list) {
      log.push('cut ' + list.map((s) => s.name).join(', '));
      list.forEach((s) => ended.add(s.name));
      return { stopped: list.length, left: 0, cut: list };
    },
  };
  const gate = o.gateUntil !== undefined && {
    tick: () =>
      min() < o.gateUntil
        ? { state: 'wait', reason: 'a job is in a critical section', gate: { startedAt: T } }
        : { state: 'clear', gate: { startedAt: T, owners: [] }, check: { atRisk: [] } },
    recordQuit: () => {},
    mergeOwners: () => [],
    cutOwners: () => [],
    wake: () => {},
  };
  const deps = {
    isRunning: () => running,
    quit: async () => {
      log.push('quit ' + min());
      running = !!(o.quitFails && o.quitFails(min()));
    },
    open: () => void (running = true),
    notify: async function (_e, m) {
      log.push('told ' + m);
      return { sent: !o.mute };
    },
    kinds: { account: async () => ({ ok: true }) },
    detector: {
      check: () =>
        names().length ? { busy: true, reason: 'busy', sessions: [{ hostSessionId: ID }] } : { busy: false },
    },
    sessions: () =>
      names().map((n) =>
        Object.assign(
          { entrypoint: 'claude-desktop', status: 'busy', name: n, hostSessionId: n === 'report' ? ID : 'local_' + n },
          typeof o.session === 'function' ? o.session(min()) : o.session,
        ),
      ),
    gate: gate,
    usageFor: roomThere,
    pollMs: 1,
    waitMs: 1,
    openWaitMs: 1,
    desktopAccount: undefined,
    force: force,
    hand: o.hand,
  };
  return {
    log: log,
    // every: how long the asker sleeps between two rounds. at(min): what happens outside right before a round.
    run: async function (minutes, every, at) {
      const step = every || 1 / 6;
      for (let i = 0; i <= Math.round(minutes / step); i++) {
        now = T + Math.round(i * step * MIN);
        if (at) await at(min());
        if (o.said && said && askedAt <= o.said[0] && min() >= o.said[0]) {
          said(o.said[1]);
          said = null;
        }
        const out = await desktoprestart.processPending(ctx, Object.assign({}, deps, { nowMs: now }));
        if (out.state !== 'deferred' && !(o.retry && out.state === 'quit-failed')) return out;
      }
      return { state: 'deferred' };
    },
  };
}
const byHand = (ctx) =>
  desktoprestart.request(ctx, {
    kind: 'account',
    target: 'work',
    reason: 'manual',
    source: desktoprestart.DESKTOP_MANUAL_SOURCE,
  });
const auto = (ctx) => desktoprestart.request(ctx, { kind: 'account', target: 'work', reason: 'autoswitch' });
const cutDir = (ctx) => path.join(ctx.configDir, 'agent', 'cut');
const inCutDir = (ctx) => (fs.existsSync(cutDir(ctx)) ? fs.readdirSync(cutDir(ctx)) : []);
const told = async () => ({ sent: true });

test('the flag: 60 seconds unless it says otherwise', function () {
  assert.deepStrictEqual(fa.parse(['work', '--restart']), { seconds: null, rest: ['work', '--restart'] });
  assert.deepStrictEqual(fa.parse(['work', '--force-after']), { seconds: 60, rest: ['work'] });
  assert.deepStrictEqual(fa.parse(['work', '--force-after=5', '-y']), { seconds: 5, rest: ['work', '-y'] });
  assert.deepStrictEqual(fa.parse(['work', '--force-after', '90']), { seconds: 90, rest: ['work'] });
  for (const bad of ['--force-after=', '--force-after=soon', '--force-after=-1', '--force-after=999999'])
    assert.match(fa.parse(['work', bad]).error, /takes a number of seconds/);
});

test('without the flag nothing changes: ten minutes at the turn edge, no question', async function (t) {
  const ctx = machine(t);
  byHand(ctx);
  const s = switching(ctx, {});
  assert.strictEqual((await s.run(20)).state, 'restarted');
  assert.deepStrictEqual(s.log, ['quit 10']);
});

test('no answer: asked after a minute, cut after one more, and the session is recorded for the resume', async function (t) {
  const ctx = machine(t);
  byHand(ctx);
  const s = switching(ctx, { force: true });
  assert.strictEqual((await s.run(20)).state, 'restarted');
  assert.deepStrictEqual(s.log, ['ask 1', 'cut report', 'quit 2']);
  assert.deepStrictEqual(desktoprestart.readResume(ctx).record.sessions, [ID]);
  assert.strictEqual(desktoprestart.readResume(ctx).record.to, 'work');
  assert.deepStrictEqual(inCutDir(ctx), []);
});

test('yes: cut at once', async function (t) {
  const ctx = machine(t);
  byHand(ctx);
  const s = switching(ctx, { force: true, said: [1.5, true] });
  assert.strictEqual((await s.run(20)).state, 'restarted');
  assert.deepStrictEqual(s.log, ['ask 1', 'cut report', 'quit 1.5']);
});

test('no: never cut and not asked again; the switch comes when the agent is done, also from another process', async function (t) {
  const ctx = machine(t);
  byHand(ctx);
  const s = switching(ctx, { force: true, said: [1.5, false] });
  assert.strictEqual((await s.run(30)).state, 'deferred');
  assert.deepStrictEqual(s.log, ['ask 1']);
  assert.match(journal.listOpen(ctx)[0].reason, /until the 1 busy session\(s\) are done, as you chose/);
  assert.strictEqual(emitNotice(ctx, { sessionId: 's1' }).reason, 'agents-kept');
  const service = switching(ctx, { idleAt: 45 });
  assert.strictEqual((await service.run(60)).state, 'restarted');
  assert.deepStrictEqual(service.log, ['quit 45']);
});

test('an account at 100%: asked as well, and a no outlasts its short grace', async function (t) {
  for (const no of [false, true]) {
    const ctx = machine(t);
    desktoprestart.request(ctx, {
      kind: 'account',
      target: 'work',
      reason: 'manual',
      source: desktoprestart.DESKTOP_MANUAL_SOURCE,
      exhausted: true,
    });
    const s = switching(ctx, { force: true, said: no ? [1.5, false] : undefined });
    assert.strictEqual((await s.run(10)).state, no ? 'deferred' : 'restarted');
    assert.deepStrictEqual(s.log, no ? ['ask 1'] : ['ask 1', 'cut report', 'quit 2']);
  }
});

test('a no that an earlier switch left behind does not count', async function (t) {
  const ctx = machine(t);
  const force = fa.create(ctx, { seconds: 60, notify: told });
  const sessions = [{ name: 'report', hostSessionId: ID }];
  const one = { id: 'flow-1', target: 'work', startedAt: T };
  assert.strictEqual(await fa.look(ctx, force, one, sessions, T + MIN), 'wait');
  assert.deepStrictEqual(fa.keepAgents(ctx), { kept: ['work'], late: [] });
  assert.deepStrictEqual(fa.keepAgents(ctx), { kept: ['work'], late: [] }, 'said twice');
  assert.strictEqual(await fa.look(ctx, force, one, sessions, T + 9 * MIN), 'keep');
  fa.forget(ctx, 'flow-1');
  // One of a keyflip that is gone was given up with it.
  fs.writeFileSync(path.join(cutDir(ctx), 'run-' + (2 ** 22 + 7) + '-1.no'), JSON.stringify({ target: 'work' }));
  const two = { id: 'flow-2', target: 'work', startedAt: T };
  fa.adopt(ctx, two);
  assert.strictEqual(await fa.look(ctx, force, two, sessions, T + 1), 'wait');
  assert.strictEqual(await fa.look(ctx, force, two, sessions, T + MIN), 'wait');
  assert.strictEqual(await fa.look(ctx, force, two, sessions, T + 2 * MIN + 5000), 'cut');
  fa.forget(ctx, 'flow-2');
  assert.deepStrictEqual(fa.keepAgents(ctx), { kept: [], late: [] }, 'nothing asks any more');
});

test('an agent that finishes while the question is up is not cut', async function (t) {
  const ctx = machine(t);
  byHand(ctx);
  const s = switching(ctx, { force: true, idleAt: 1.5 });
  assert.strictEqual((await s.run(20)).state, 'restarted');
  assert.deepStrictEqual(s.log, ['ask 1', 'quit 1.5']);
});

// ---- the permission belongs to the turns that were asked about ---------------------------------

test('a yes for one session is no yes for one that begins while the gate waits', async function (t) {
  const ctx = machine(t);
  byHand(ctx);
  const working = (m) => (m < 2 ? ['report'] : m >= 5 ? ['b'] : []);
  const s = switching(ctx, { force: true, said: [1.5, true], gateUntil: 12, working: working });
  assert.strictEqual((await s.run(20)).state, 'restarted');
  assert.deepStrictEqual(s.log, ['ask 1', 'ask 12.17 b', 'cut b', 'quit 13.17']);
});

test('an unanswered question that is over gives no minute away to a later session', async function (t) {
  const ctx = machine(t);
  byHand(ctx);
  const working = (m) => (m < 1.5 ? ['report'] : m >= 5 ? ['b'] : []);
  const s = switching(ctx, { force: true, gateUntil: 12, working: working });
  assert.strictEqual((await s.run(20)).state, 'restarted');
  assert.deepStrictEqual(s.log, ['ask 1', 'ask 13 b', 'cut b', 'quit 14']);
});

test('a session that begins in the last seconds of the question starts it over, with a full minute', async function (t) {
  const ctx = machine(t);
  byHand(ctx);
  const s = switching(ctx, { force: true, working: (m) => (m > 1.8 ? ['report', 'b'] : ['report']) });
  assert.strictEqual((await s.run(20)).state, 'restarted');
  assert.deepStrictEqual(s.log, ['ask 1', 'ask 1.83 report, b', 'cut report, b', 'quit 2.83']);
});

test('a new turn of the same session is not the one that was asked about; a tool call in the turn is', async function (t) {
  const ctx = machine(t);
  byHand(ctx);
  const dir = path.join(ctx.home, '.claude', 'projects', 'made-up');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'made-up-session.jsonl');
  const line = (type, content, more) =>
    fs.appendFileSync(file, JSON.stringify(Object.assign({ type: type, message: { content: content } }, more)) + '\n');
  line('user', 'first');
  const s = switching(ctx, { force: true, session: { sessionId: 'made-up-session' } });
  const out = await s.run(20, undefined, function (m) {
    if (m === 1.33) {
      line('assistant', [{ type: 'tool_use' }]);
      line('user', [{ type: 'tool_result', content: 'x' }]);
      line('user', 'a skill', { isMeta: true });
    }
    if (m === 1.5) line('user', 'second');
  });
  assert.strictEqual(out.state, 'restarted');
  assert.deepStrictEqual(s.log, ['ask 1', 'ask 1.5', 'cut report', 'quit 2.5']);
});

test('a no holds between the rounds of the service, in any minute, and ends with a failed quit: the next try asks', async function (t) {
  const ctx = machine(t);
  config.set(ctx, 'desktop.forceAfterSeconds', '60');
  auto(ctx);
  const s = switching(ctx, {
    working: (m) => (m < 20 ? ['report'] : m >= 40 && m < 70 ? ['b'] : []),
    quitFails: (m) => m < 30,
    retry: true,
  });
  // The question came in the round of minute 5; the answer comes just before the next one.
  const out = await s.run(90, 5, function (m) {
    if (m === 10) assert.deepStrictEqual(fa.keepAgents(ctx), { kept: ['work'], late: [] });
    if (m === 25) assert.deepStrictEqual(inCutDir(ctx), [], 'the switch that failed took its no along');
  });
  assert.strictEqual(out.state, 'restarted');
  assert.deepStrictEqual(
    s.log
      .filter((l) => /^(quit|cut)|still working/.test(l))
      .map((l) => l.replace(/^told.* still working: (\w+).*/, 'told $1')),
    ['told report', 'quit 20', 'told b', 'quit 60'],
  );
  assert.deepStrictEqual(inCutDir(ctx), [], 'the switch is done');
});

test('a no that comes too late is not kept: the quit fails after the cut, and the next try asks again', async function (t) {
  const ctx = machine(t);
  const a = [{ name: 'a', hostSessionId: 'local_a' }];
  const sw = { id: 'flow', target: 'work', startedAt: T };
  const force = fa.create(ctx, { seconds: 0, notify: told });
  force.stop = async function (list) {
    assert.deepStrictEqual(fa.keepAgents(ctx), { kept: [], late: ['work'] });
    return { stopped: 0, left: 1, cut: list };
  };
  await fa.look(ctx, force, sw, a, T);
  await fa.look(ctx, force, sw, a, T + 2 * MIN);
  assert.strictEqual((await fa.cut(ctx, force, sw, () => a)).again, false);
  assert.deepStrictEqual(inCutDir(ctx), ['flow.json']);
  assert.strictEqual(await desktoprestart.keptOpen(ctx, 'work'), null);
});

test('a no whose flow is closed does not stand, whatever closed it', async function (t) {
  const ctx = machine(t);
  const flow = journal.open(ctx, { target: 'work', nowMs: T });
  const no = path.join(cutDir(ctx), flow.id + '.no');
  fs.mkdirSync(cutDir(ctx), { recursive: true });
  fs.writeFileSync(no, JSON.stringify({ target: 'work' }));
  assert.strictEqual(fa.kept(ctx, { target: 'work' }), true);
  journal.close(ctx, flow.id, 'quit-failed', { nowMs: T });
  assert.strictEqual(fs.existsSync(no), false);
  fs.writeFileSync(no, JSON.stringify({ target: 'work' })); // keyflip ended before it was removed
  assert.strictEqual(fa.kept(ctx, { target: 'work' }), false);
});

test('the restart without the agent: a quit that fails ends the no of the request as well', async function (t) {
  const ctx = machine(t);
  config.set(ctx, 'desktop.agent', 'false');
  auto(ctx);
  fs.mkdirSync(cutDir(ctx), { recursive: true });
  fs.writeFileSync(path.join(cutDir(ctx), fa.REQUEST + '.no'), JSON.stringify({ target: 'work' }));
  const out = await desktoprestart.processPending(ctx, {
    isRunning: () => true,
    quit: async () => {},
    notify: told,
    kinds: { account: async () => ({ ok: true }) },
    detector: { check: () => ({ busy: false }) },
    desktopAccount: () => 'home',
    gate: false,
    waitMs: 1,
    pollMs: 1,
  });
  assert.strictEqual(out.state, 'quit-failed');
  assert.strictEqual(journal.listAll(ctx).length, 0, 'no flow');
  assert.deepStrictEqual(inCutDir(ctx), []);
});

test('`keyflip agent abort` takes a no back, also without an open flow; a switch that waits asks again', async function (t) {
  const ctx = machine(t);
  const a = [{ name: 'a', hostSessionId: 'local_a' }];
  const force = fa.create(ctx, { seconds: 0, notify: told });
  const sw = fa.newRun('work');
  const other = fa.newRun('home');
  await fa.look(ctx, force, sw, a, sw.startedAt);
  assert.deepStrictEqual(fa.keepAgents(ctx).kept, ['work']);
  await fa.look(ctx, force, other, a, other.startedAt);
  assert.strictEqual(await fa.look(ctx, force, sw, a, sw.startedAt + 5 * MIN), 'keep');
  assert.match(fa.KEPT, /keyflip agent abort/);
  assert.strictEqual(journal.listOpen(ctx).length, 0);
  const out = [];
  const write = process.stdout.write;
  process.stdout.write = function (c, ...more) {
    return typeof c === 'string' ? out.push(c) > 0 : write.call(process.stdout, c, ...more);
  };
  try {
    await cli.main(['agent', 'abort'], ctx);
  } finally {
    process.stdout.write = write;
  }
  assert.match(out.join(''), /no to cutting the working agents for the switch to work is taken back/);
  assert.deepStrictEqual(inCutDir(ctx), [other.id + '.json'], 'a question that nobody answered stays up');
  // The minute of the old question is long over: it must not count as a yes now.
  assert.strictEqual(await fa.look(ctx, force, sw, a, sw.startedAt + 6 * MIN), 'wait');
  assert.strictEqual((await fa.cut(ctx, force, sw, () => a)).again, true);
});

test('a no is accepted as long as the question stands, not only for two minutes', async function (t) {
  const ctx = machine(t);
  const force = fa.create(ctx, { seconds: 0, notify: told });
  await fa.look(ctx, force, { id: 'flow', target: 'work', startedAt: 0 }, [{ name: 'a' }], T - 4 * MIN);
  assert.deepStrictEqual(fa.keepAgents(ctx), { kept: ['work'], late: [] });
});

test('the service does not shorten the time of a command line, and asks for itself when that terminal is gone', async function (t) {
  const ctx = machine(t);
  config.set(ctx, 'desktop.forceAfterSeconds', '60');
  byHand(ctx);
  await switching(ctx, { force: true, hand: true, after: 10 }).run(0);
  const flow = journal.listOpen(ctx)[0];
  assert.strictEqual(flow.force.owner.pid, process.pid);
  const terminal = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'], { stdio: 'ignore' });
  t.after(() => terminal.kill('SIGKILL'));
  await once(terminal, 'spawn');
  journal.setForce(ctx, flow.id, { owner: { pid: terminal.pid, at: Date.now() } });
  const service = switching(ctx, {});
  assert.strictEqual((await service.run(30)).state, 'deferred');
  assert.deepStrictEqual(service.log, [], 'the other process asks');
  terminal.kill('SIGKILL');
  await once(terminal, 'exit');
  const later = switching(ctx, {});
  assert.strictEqual((await later.run(9.5)).state, 'deferred');
  assert.deepStrictEqual(later.log, []);
  assert.strictEqual((await later.run(20)).state, 'restarted');
  assert.match(later.log[0], /still working: report/);
  assert.match(later.log[1], /^quit 11/);
});

test('the question of the service is not the one of a terminal that joins the flow', async function (t) {
  const ctx = machine(t);
  const sessions = [{ name: 'report', hostSessionId: ID }];
  // The command joins in the last second of the question of the service. Without a terminal both ask by notification.
  for (const by of ['terminal', 'notice']) {
    fa.forget(ctx, 'flow');
    const service = fa.create(ctx, { seconds: 60, notify: told, service: true });
    await fa.look(ctx, service, { id: 'flow', target: 'work', startedAt: T }, sessions, T + MIN);
    let asked = 0;
    const asker = { by: by, close: () => {}, ask: () => ++asked > 0 };
    const command = { afterMs: 60 * MIN, answerMs: MIN, starter: 'hand', asker: asker };
    const sw = { id: 'flow', target: 'work', startedAt: T + 2 * MIN - 1000 };
    assert.strictEqual(await fa.look(ctx, command, sw, sessions, T + 2 * MIN), 'wait', by);
    assert.strictEqual((await fa.cut(ctx, command, sw, () => sessions)).again, true, by);
    assert.strictEqual(await fa.look(ctx, command, sw, sessions, T + 61 * MIN), 'wait', by);
    assert.strictEqual(asked, 0, by);
    assert.strictEqual(await fa.look(ctx, command, sw, sessions, T + 62 * MIN), 'wait', by);
    assert.strictEqual(asked, 1, by);
    // Nor does the service take the question of the command for its own.
    assert.strictEqual((await fa.cut(ctx, service, sw, () => sessions)).again, true, by);
    assert.strictEqual(await fa.look(ctx, command, sw, sessions, T + 63 * MIN + 5000), 'cut', by);
  }
});

test('a command without a terminal joins the switch of the service: its longer time counts', async function (t) {
  const ctx = machine(t);
  config.set(ctx, 'desktop.forceAfterSeconds', '60');
  auto(ctx);
  const service = switching(ctx, {});
  assert.strictEqual((await service.run(1)).state, 'deferred');
  assert.match(service.log[0], /still working: report/);
  const force = fa.create(ctx, { seconds: 3600, notify: told });
  force.stop = () => assert.fail('cut');
  for (const m of [1.9, 2.1, 30]) {
    const out = await desktoprestart.processPending(ctx, {
      isRunning: () => true,
      quit: () => assert.fail('quit'),
      notify: told,
      sessions: () => [{ entrypoint: 'claude-desktop', status: 'busy', name: 'report', hostSessionId: ID }],
      gate: false,
      detect: () => null,
      hasDesktopLogin: () => true,
      force: force,
      hand: true,
      nowMs: T + m * MIN,
    });
    assert.strictEqual(out.state, 'deferred');
  }
});

test('the setting is not for a switch by hand without the flag, whoever goes on with it', async function (t) {
  const ctx = machine(t);
  config.set(ctx, 'desktop.forceAfterSeconds', '60');
  byHand(ctx);
  await switching(ctx, { hand: true }).run(0);
  const service = switching(ctx, {});
  assert.strictEqual((await service.run(20)).state, 'restarted');
  assert.deepStrictEqual(service.log, ['quit 10']);
});

test('a switch by hand whose command ended before it had a flow keeps its time as well', async function (t) {
  for (const after of [undefined, 10]) {
    const ctx = machine(t);
    config.set(ctx, 'desktop.forceAfterSeconds', '60');
    // A clone of Claude runs, so the command ends at once and the request stays.
    const out = await desktoprestart.switchViaAgent(ctx, 'work', {
      isRunning: () => true,
      runningInstances: () => [4242],
      detect: () => null,
      hasDesktopLogin: () => true,
      force: after && fa.create(ctx, { seconds: after * 60, notify: told }),
    });
    assert.match(out.reason, /a keyflip Claude instance is running/);
    assert.strictEqual(journal.listOpen(ctx).length, 0);
    const service = switching(ctx, {});
    assert.strictEqual((await service.run(9.5)).state, 'deferred');
    assert.deepStrictEqual(service.log, [], 'the setting of 60 seconds is not for this one');
    assert.strictEqual(journal.listOpen(ctx)[0].force.owner, null, 'no process waits for it');
    assert.strictEqual((await service.run(20)).state, 'restarted');
    if (after) assert.match(service.log[0], /still working: report/);
    assert.match(service.log[after ? 1 : 0], after ? /^quit 11/ : /^quit 10/);
  }
});

test('a notification that reached nobody is no question: nothing is cut', async function (t) {
  const ctx = machine(t);
  config.set(ctx, 'desktop.forceAfterSeconds', '60');
  auto(ctx);
  const s = switching(ctx, { mute: true });
  assert.strictEqual((await s.run(15)).state, 'deferred');
  assert.ok(!s.log.some((l) => /^quit/.test(l)));
  assert.strictEqual(journal.listOpen(ctx)[0].reason, fa.UNASKED);
  assert.deepStrictEqual(inCutDir(ctx), []);
});

test('a quit that fails after the cut says so, and the resume record does not name the new account', async function (t) {
  const ctx = machine(t);
  byHand(ctx);
  const out = await switching(ctx, { force: true, quitFails: () => true }).run(20);
  assert.strictEqual(out.state, 'quit-failed');
  assert.strictEqual(out.cutSessions, 1);
  const rec = desktoprestart.readResume(ctx).record;
  assert.deepStrictEqual(rec.sessions, [ID]);
  assert.notStrictEqual(rec.to, 'work');
});

test('right before the signals: a no, another session or a later one stops the cut', async function (t) {
  const ctx = machine(t);
  const a = { name: 'a', hostSessionId: 'local_a' };
  const b = { name: 'b', hostSessionId: 'local_b' };
  const sw = { id: 'flow', target: 'work', startedAt: T };
  const stopped = [];
  const force = fa.create(ctx, { seconds: 0, notify: told });
  force.stop = async function (list) {
    stopped.push(list.map((s) => s.name).join());
    assert.deepStrictEqual(fa.keepAgents(ctx), { kept: [], late: ['work'] }, 'too late for a no');
    return { stopped: 1, left: 0, cut: list };
  };
  const allow = async function () {
    fa.forget(ctx, 'flow');
    await fa.look(ctx, force, sw, [a], T);
    assert.strictEqual(await fa.look(ctx, force, sw, [a], T + 2 * MIN), 'cut');
  };
  assert.strictEqual((await fa.cut(ctx, force, sw, () => [a])).again, true, 'never asked');
  await allow();
  assert.strictEqual((await fa.cut(ctx, force, sw, () => [a, b])).again, true, 'b was not in the question');
  fa.keepAgents(ctx);
  assert.strictEqual((await fa.cut(ctx, force, sw, () => [a])).again, true, 'a no after the yes');
  assert.deepStrictEqual(stopped, []);
  await allow();
  let reads = 0;
  const r = await fa.cut(ctx, force, sw, () => (reads++ ? [b] : [a]));
  assert.deepStrictEqual([stopped, r.again], [['a'], true], 'b began while a was stopped');
  await allow();
  assert.strictEqual((await fa.cut(ctx, force, sw, () => [])).again, false, 'nothing works any more');
});

test('a question whose terminal is gone was not answered: it is asked again', async function (t) {
  const ctx = machine(t);
  const sessions = [{ name: 'report', hostSessionId: ID }];
  const sw = { id: 'flow', target: 'work', startedAt: T };
  const file = path.join(cutDir(ctx), 'flow.json');
  const as = async function (change, service) {
    const force = fa.create(ctx, { seconds: 60, notify: told, service: service });
    fa.dropQuestion(ctx, 'flow');
    await fa.look(ctx, force, sw, sessions, T + MIN);
    fs.writeFileSync(file, JSON.stringify(Object.assign(JSON.parse(fs.readFileSync(file, 'utf8')), change)));
    return fa.look(ctx, force, sw, sessions, T + 5 * MIN);
  };
  assert.strictEqual(await as({ by: 'terminal', asker: 2 ** 22 + 7 }), 'wait');
  assert.strictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).asker, process.pid);
  assert.strictEqual(await as({ asker: 2 ** 22 + 7 }), 'wait', 'a command line without a terminal');
  assert.strictEqual(await as({ asker: 2 ** 22 + 7 }, true), 'cut', 'the service is a new process at every round');
  assert.strictEqual(await as({ shown: false }), 'wait', 'keyflip ended before it was shown');
});

test('the background service never hangs: a notification, a minute, then the cut; `keyflip agent wait` keeps the agent', async function (t) {
  for (const keep of [false, true]) {
    const ctx = machine(t);
    config.set(ctx, 'desktop.forceAfterSeconds', '60');
    // The restart that follows a CLI switch: without the setting it waits for a busy agent for ever.
    auto(ctx);
    const s = switching(ctx, {});
    assert.strictEqual((await s.run(1)).state, 'deferred');
    assert.strictEqual(s.log.length, 1);
    assert.match(
      s.log[0],
      /^told 1 Claude session is still working: report\. Claude is closed in 60 s to switch to work/,
    );
    assert.match(s.log[0], /keyflip agent wait/);
    if (keep) await cli.main(['agent', 'wait'], ctx);
    const later = await s.run(8);
    assert.strictEqual(later.state, keep ? 'deferred' : 'restarted');
    assert.strictEqual(s.log.filter((l) => /^quit/.test(l)).length, keep ? 0 : 1);
  }
});

test('the setting off: the restart that follows a CLI switch waits as before', async function (t) {
  const ctx = machine(t);
  auto(ctx);
  const s = switching(ctx, {});
  assert.strictEqual((await s.run(60)).state, 'deferred');
  assert.ok(!s.log.some((l) => /^quit|still working/.test(l)));
  assert.strictEqual(journal.listOpen(ctx).length, 0);
});

const typing = () => new Promise((r) => setTimeout(r, 20));
function terminal(ctx, seconds) {
  const io = { input: new PassThrough(), output: new PassThrough(), createInterface: createInterface };
  return Object.assign(io, { force: fa.create(ctx, { seconds: seconds, terminal: io }) });
}

test('the question on a terminal: a letter answers it, an empty line does not', async function (t) {
  const ctx = machine(t);
  for (const [typed, want] of [
    ['y\n', [true]],
    ['evet\n', [true]],
    ['\n', []],
    ['\n\ny\n', [true]],
    ['n\n', [false]],
    ['HAYIR\n', [false]],
    ['x\nhayır\n', [false]],
    ['', []],
  ]) {
    const { input, output, force } = terminal(ctx, 60);
    const said = [];
    await force.asker.ask('1 Claude session is still working: report', 60000, 'work', (yes) => said.push(yes));
    assert.deepStrictEqual(said, []);
    input.write(typed);
    await typing();
    assert.deepStrictEqual(said, want, JSON.stringify(typed));
    assert.match(
      String(output.read()),
      /still working: report\.\nCut it and switch\? Type y or n \(no answer in 60 s means yes\)\.\n\[y\/n\] /,
    );
    force.asker.close();
  }
});

test('a key pressed before the question is on the screen answers nothing, nor does one for the question before', async function (t) {
  const ctx = machine(t);
  for (const early of ['\n', 'y\n', 'n\n', 'y']) {
    const { input, output, force } = terminal(ctx, 60);
    // Like a terminal: what was typed stays there until somebody reads it.
    const modes = [];
    input.isTTY = true;
    input.setRawMode = (on) => void modes.push(on);
    const said = [];
    input.write(early);
    await force.asker.ask('the first question', 60000, 'work', (yes) => said.push(['first', yes]));
    await typing();
    input.pause();
    input.write(early); // for the first question, and nobody has read it when the second one comes
    await force.asker.ask('the second question', 60000, 'work', (yes) => said.push(['second', yes]));
    await typing();
    assert.deepStrictEqual(said, [], JSON.stringify(early));
    assert.strictEqual(modes[0], true, 'raw, or a line without its Enter would stay in the terminal');
    input.write('n\n');
    await typing();
    assert.deepStrictEqual(said, [['second', false]], JSON.stringify(early));
    assert.match(String(output.read()), /the second question/);
    force.asker.close();
  }
});

// ---- the answer is on disk, for every switch to that account -----------------------------------

test('a no is on disk in the step that reads it: the agent that finishes right after it does not take it away', async function (t) {
  const ctx = machine(t);
  const sw = fa.newRun('work');
  const { input, force } = terminal(ctx, 0);
  const a = [{ name: 'a', hostSessionId: 'local_a' }];
  const b = [{ name: 'b', hostSessionId: 'local_b' }];
  assert.strictEqual(await fa.look(ctx, force, sw, a, sw.startedAt), 'wait');
  input.write('n\n');
  await typing();
  assert.deepStrictEqual(inCutDir(ctx).sort(), [sw.id + '.json', sw.id + '.no'], 'before anybody looks again');
  await fa.hold(ctx, force, sw, { sessions: () => [] });
  assert.strictEqual(await fa.look(ctx, force, sw, b, sw.startedAt + 9 * MIN), 'keep');
  assert.strictEqual((await fa.cut(ctx, force, sw, () => b)).again, true);
});

test('a yes is on disk as well, and belongs to its question', async function (t) {
  const ctx = machine(t);
  const sw = fa.newRun('work');
  const { input, force } = terminal(ctx, 0);
  const a = [{ name: 'a', hostSessionId: 'local_a' }];
  await fa.look(ctx, force, sw, a, sw.startedAt);
  input.write('y\n');
  await typing();
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(cutDir(ctx), sw.id + '.json'), 'utf8')).answer, true);
  assert.strictEqual(await fa.look(ctx, force, sw, a, sw.startedAt + 1000), 'cut');
});

test('a no typed in the switch of the app is not lost when the agent is done or the terminal closed before the next look', async function (t) {
  const ctx = machine(t);
  byHand(ctx);
  const working = (m) => (m < 1.4 ? ['report'] : m >= 1.8 && m < 30 ? ['b'] : []);
  const s = switching(ctx, { force: true, gateUntil: 2, said: [1.4, false], working: working });
  assert.strictEqual((await s.run(60)).state, 'restarted');
  assert.deepStrictEqual(s.log, ['ask 1', 'quit 30']);
});

test('a no said in the switch of all surfaces holds in the desktop switch that goes on with it', async function (t) {
  const ctx = machine(t);
  const run = fa.newRun('work');
  const force = fa.create(ctx, { seconds: 0, notify: told });
  await fa.look(ctx, force, run, [{ name: 'a' }], run.startedAt);
  assert.deepStrictEqual(fa.keepAgents(ctx).kept, ['work']);
  assert.strictEqual(fa.kept(ctx, { id: 'other', target: 'home' }), false, 'only for its account');
  byHand(ctx);
  const s = switching(ctx, { force: true, hand: true, idleAt: 30 });
  assert.strictEqual((await s.run(5)).state, 'deferred');
  // The first switch is over; the flow has the no from now on.
  fa.forget(ctx, run.id);
  assert.strictEqual((await s.run(40)).state, 'restarted');
  assert.deepStrictEqual(s.log, ['quit 30']);
  assert.deepStrictEqual(inCutDir(ctx), []);
});

test('the no goes on with a recorded switch that has no flow yet, and ends when the switch is given up', async function (t) {
  const ctx = machine(t);
  const run = fa.newRun('work');
  await fa.look(ctx, fa.create(ctx, { seconds: 0, notify: told }), run, [{ name: 'a' }], run.startedAt);
  fa.keepAgents(ctx);
  const out = await desktoprestart.switchViaAgent(ctx, 'work', {
    isRunning: () => true,
    quit: () => assert.fail('quit'),
    notify: told,
    detect: () => null,
    runningInstances: () => [1],
  });
  assert.strictEqual(out.state, 'deferred');
  assert.strictEqual(journal.listOpen(ctx).length, 0);
  fa.forget(ctx, run.id);
  assert.strictEqual(fa.kept(ctx, { id: 'later', target: 'work' }), true);
  desktoprestart.clearPending(ctx);
  assert.deepStrictEqual(inCutDir(ctx), []);
});

test('`keyflip agent wait` in the moment in which the agents are done still counts for those that begin later', async function (t) {
  const ctx = machine(t);
  const sw = { id: 'flow', target: 'work', startedAt: 0 };
  const force = fa.create(ctx, { seconds: 0, notify: told });
  await fa.look(ctx, force, sw, [{ name: 'a' }], T);
  // The question goes away right after the no is written.
  const rename = fs.renameSync;
  fs.renameSync = function (from, to) {
    rename(from, to);
    if (String(to).endsWith('.no')) fa.dropQuestion(ctx, 'flow');
  };
  try {
    assert.deepStrictEqual(fa.keepAgents(ctx), { kept: ['work'], late: [] });
  } finally {
    fs.renameSync = rename;
  }
  assert.strictEqual(await fa.look(ctx, force, sw, [{ name: 'b' }], T + MIN), 'keep');
});

// ---- a session that asks its person something is in a turn --------------------------------------

test('in a turn: busy and waiting, not idle and not unknown', function () {
  assert.deepStrictEqual(
    ['busy', 'waiting', 'idle', '', undefined, null].map((status) => fa.inTurn({ status: status })),
    [true, true, false, false, false, false],
  );
  assert.strictEqual(fa.inTurn(null), false);
});

test('a session that waits for its person is asked about, and recorded for the resume', async function (t) {
  const ctx = machine(t);
  byHand(ctx);
  const s = switching(ctx, { force: true, session: { status: 'waiting' } });
  assert.strictEqual((await s.run(20)).state, 'restarted');
  assert.deepStrictEqual(s.log, ['ask 1', 'cut report', 'quit 2']);
  assert.deepStrictEqual(desktoprestart.readResume(ctx).record.sessions, [ID]);
});

test('after a no the turn that asks for a permission is still the one to keep', async function (t) {
  const ctx = machine(t);
  byHand(ctx);
  const status = (m) => ({ status: m < 2 ? 'busy' : 'waiting' });
  const s = switching(ctx, { force: true, said: [1.5, false], session: status, idleAt: 20 });
  assert.strictEqual((await s.run(30)).state, 'restarted');
  assert.deepStrictEqual(s.log, ['ask 1', 'quit 20']);
});

test('with the setting on, the restart that follows the CLI does not close Claude over a waiting session', async function (t) {
  const ctx = machine(t);
  config.set(ctx, 'desktop.forceAfterSeconds', '60');
  auto(ctx);
  const s = switching(ctx, { session: { status: 'waiting' } });
  assert.strictEqual((await s.run(1.5)).state, 'deferred');
  assert.match(s.log.join(), /still working: report/);
  assert.doesNotMatch(s.log.join(), /quit/);
});

// ---- the minute, and the way back ---------------------------------------------------------------

test('a slow start of the round takes nothing from the minute', async function (t) {
  const ctx = machine(t);
  byHand(ctx);
  let asked = null;
  const asker = { by: 'terminal', close: () => {}, ask: () => ((asked = Date.now()), true) };
  await desktoprestart.processPending(ctx, {
    isRunning: () => true,
    quit: () => assert.fail('quit'),
    notify: told,
    notice: () => new Promise((r) => setTimeout(r, 400)),
    sessions: () => [{ entrypoint: 'claude-desktop', status: 'busy', name: 'report', hostSessionId: ID }],
    gate: false,
    detect: () => null,
    hasDesktopLogin: () => true,
    force: { afterMs: 0, answerMs: MIN, starter: 'hand', asker: asker },
    hand: true,
  });
  const q = inCutDir(ctx).find((f) => f.endsWith('.json'));
  const at = JSON.parse(fs.readFileSync(path.join(cutDir(ctx), q), 'utf8')).at;
  assert.ok(asked - at < 200, 'counted from ' + (asked - at) + ' ms before it was shown');
});

test('the way back to the account before does not cut a session that began after Claude was opened again', async function (t) {
  const ctx = machine(t);
  const quits = [];
  let running = true;
  const deps = {
    isRunning: () => running,
    quit: async () => void quits.push((running = false)),
    open: () => void (running = true),
    apply: async () => ({ ok: true }),
    detect: () => ({ profile: 'home' }),
    working: async () => [{ entrypoint: 'claude-desktop', status: 'waiting', name: 'b' }],
    pollMs: 1,
    waitMs: 1,
    openWaitMs: 1,
  };
  const rec = { id: 'flow', target: 'work', previous: 'home' };
  const back = (more) => desktopflow.rollbackToPrevious(ctx, rec, Object.assign({}, deps, more));
  const force = fa.create(ctx, { seconds: 0, notify: told });
  const asked = await back({ force: force });
  assert.strictEqual(asked.code, 'agents-working');
  assert.match(asked.reason, /not rolled back to home, because a Claude session is working/);
  await fa.look(ctx, force, rec, [{ name: 'a' }], T);
  fa.keepAgents(ctx);
  assert.strictEqual((await back()).code, 'agents-working', 'a no, and nobody who asks');
  assert.deepStrictEqual(quits, []);
  assert.strictEqual((await back({ working: async () => [] })).ok, true, 'nothing works');
  fa.forget(ctx, 'flow');
  assert.strictEqual((await back()).ok, true, 'a switch without --force-after goes back as before');
  assert.strictEqual(quits.length, 2);
});

test('a wrong account after the switch: the flow stops and says so instead of cutting', async function (t) {
  const ctx = machine(t);
  byHand(ctx);
  const s = switching(ctx, { force: true, working: (m) => (m < 1.5 ? ['report'] : []) });
  let opened = false;
  let quits = 0;
  const out = await desktoprestart.processPending(ctx, {
    isRunning: () => quits === 0 || opened,
    quit: async () => void quits++,
    open: () => void (opened = true),
    notify: async (_e, m) => (s.log.push(m), { sent: true }),
    kinds: { account: async () => ({ ok: true }) },
    detect: () => ({ profile: 'home' }),
    sessions: () => (opened ? [{ entrypoint: 'claude-desktop', status: 'busy', name: 'b' }] : []),
    gate: false,
    pollMs: 1,
    waitMs: 1,
    openWaitMs: 1,
    force: fa.create(ctx, { seconds: 60, notify: told }),
    hand: true,
    nowMs: T,
  });
  assert.strictEqual(quits, 1);
  assert.match(out.reason, /wrong account after open; not rolled back to home/);
  assert.match(s.log.join('\n'), /landed on wrong account; not rolled back to home/);
});

// ---- the signals -------------------------------------------------------------------------------

// A process that looks like a Claude session of the app.
async function agent(t, ctx, name, code) {
  const file = path.join(ctx.home, name + '.mjs');
  // It ends by itself after two minutes, should this process be killed before its t.after() runs.
  fs.writeFileSync(file, code + "\nsetTimeout(() => {}, 120000);\nconsole.log('up');\n");
  const p = spawn(process.execPath, [file], { stdio: ['ignore', 'pipe', 'ignore'] });
  t.after(() => p.kill('SIGKILL'));
  await once(p.stdout, 'data');
  return p;
}
const posix = { skip: process.platform === 'win32' };
const stop = (ctx, list, deps) =>
  fa.stopSessions(
    ctx,
    list,
    list.map((s) => fa.identify(ctx, s)),
    deps,
  );

test(
  'cutting: an interrupt first, a kill only for one that ignores it, and never a process that took over the pid',
  posix,
  async function (t) {
    const ctx = machine(t);
    const said = path.join(ctx.home, 'said');
    const nice = await agent(
      t,
      ctx,
      'nice',
      `import fs from 'fs'; process.on('SIGINT', () => { fs.writeFileSync(${JSON.stringify(said)}, 'transcript saved'); process.exit(0); });`,
    );
    const stuck = await agent(t, ctx, 'stuck', "process.on('SIGINT', () => {}); process.on('SIGTERM', () => {});");
    // Its command line names Claude, but the session file is older than the process: the session crashed.
    const other = await agent(t, ctx, 'claude-script', '');
    const list = [nice, stuck, other].map((p) => session(ctx, { pid: p.pid }));
    const before = new Date(Date.now() - 10 * MIN);
    fs.utimesSync(sessionFile(ctx, other.pid), before, before);
    list.push(session(ctx, { pid: process.pid }));
    const ends = Promise.all([once(nice, 'exit'), once(stuck, 'exit')]);
    const r = await stop(ctx, list, {
      steps: [
        ['SIGINT', 1000],
        ['SIGTERM', 300],
        ['SIGKILL', 2000],
      ],
    });
    const [[code], [, signal]] = await ends;
    assert.deepStrictEqual([r.stopped, r.left], [2, 2]);
    assert.deepStrictEqual(r.cut, list.slice(0, 2));
    assert.strictEqual(code, 0);
    assert.strictEqual(fs.readFileSync(said, 'utf8'), 'transcript saved');
    assert.strictEqual(signal, 'SIGKILL');
    assert.strictEqual(other.exitCode, null);
    assert.strictEqual(other.signalCode, null);
  },
);

test('a process that started at another time than the one in the question gets no signal', posix, async function (t) {
  const ctx = machine(t);
  const p = await agent(t, ctx, 'claude-later', '');
  const s = session(ctx, { pid: p.pid });
  const was = fa.identify(ctx, s);
  assert.ok(Math.abs(was.start - Date.now()) < MIN);
  const r = await fa.stopSessions(ctx, [s], [Object.assign({}, was, { start: was.start - MIN })]);
  assert.deepStrictEqual(r, { stopped: 0, left: 1, cut: [] });
  assert.strictEqual(p.exitCode, null);
  assert.strictEqual(p.signalCode, null);
});

test('a session that ends its turn on the interrupt is left running', posix, async function (t) {
  const ctx = machine(t);
  const p = await agent(
    t,
    ctx,
    'claude-turn',
    `import fs from 'fs'; process.on('SIGINT', () => fs.writeFileSync(${JSON.stringify(
      path.join(ctx.home, '.claude', 'sessions'),
    )} + '/' + process.pid + '.json', JSON.stringify({ status: 'idle' })));`,
  );
  const r = await stop(ctx, [session(ctx, { pid: p.pid })]);
  assert.deepStrictEqual([r.stopped, r.left], [1, 0]);
  assert.strictEqual(p.exitCode, null);
});

test('a session that begins a new turn after the interrupt gets no second signal', posix, async function (t) {
  const ctx = machine(t);
  const dir = path.join(ctx.home, '.claude', 'projects', 'made-up');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'made-up-session.jsonl');
  fs.writeFileSync(file, '');
  const next = JSON.stringify({ type: 'user', message: { content: 'the next one' } }) + '\n';
  const p = await agent(
    t,
    ctx,
    'claude-next',
    `import fs from 'fs'; process.on('SIGINT', () => fs.appendFileSync(${JSON.stringify(file)}, ${JSON.stringify(next)}));`,
  );
  const s = session(ctx, { pid: p.pid, sessionId: 'made-up-session' });
  const was = [fa.identify(ctx, s)];
  const r = await fa.stopSessions(ctx, [s], was);
  assert.deepStrictEqual([r.stopped, r.left], [1, 0]);
  assert.strictEqual(p.exitCode, null);
  assert.strictEqual(p.signalCode, null);
});
