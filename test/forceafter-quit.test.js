// Nothing closes Claude without passing forceafter.cut() first, and nothing but forceafter.inTurn() decides whether a
// session is in a turn. The lists are read from the source: a new place fails here until it is looked at.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { spawn } from 'child_process';
import { once } from 'events';
import { makeCtx } from './helpers.js';
import * as cli from '../src/cli.js';
import * as desktoprestart from '../src/desktoprestart.js';
import * as fa from '../src/forceafter.js';

const SRC = fileURLToPath(new URL('../src/', import.meta.url));
const comment = (line) => /^\s*(\/\/|\/?\*)/.test(line);

// Every line of the source that matches. -> [{ at: 'file function', line, before: the function up to that line }]
function places(pattern) {
  const out = [];
  fs.readdirSync(SRC, { recursive: true })
    .map(String)
    .filter((f) => f.endsWith('.js'))
    .sort()
    .forEach(function (f) {
      const lines = fs.readFileSync(path.join(SRC, f), 'utf8').split('\n');
      lines.forEach(function (line, i) {
        if (comment(line) || /^\s*(export )?(async )?function \w/.test(line) || !pattern.test(line)) return;
        const indentOf = (l) => /^ */.exec(l)[0].length;
        let indent = indentOf(line);
        let from = i;
        let name = null;
        while (from > 0 && !name) {
          const up = lines[--from];
          if (!up.trim() || indentOf(up) >= indent) continue; // a function that has ended already does not count
          indent = indentOf(up);
          const m = /^ *(?:export )?(?:async )?function (\w+)\(/.exec(up);
          if (m) name = m[1];
        }
        const before = lines.slice(from, i).filter((l) => !comment(l));
        out.push({ at: f.split(path.sep).join('/') + ' ' + name, line: line.trim(), before: before });
      });
    });
  return out;
}

test('every place that closes Claude passes cut() first', function () {
  const all = places(/(?<![\w.])(?:_?(?:claudequit|appctl)\.)?(?:quitClaude|quitClaudeApp|quit)\(/);
  const isDoor = (p) => /^(return|const r = await) _(claudequit|appctl)\./.test(p.line);
  // What only stands between the callers below and the app.
  const doors = all.filter(isDoor).map((p) => p.at);
  assert.deepStrictEqual(doors, [
    'claudequit.js quitClaude',
    'cli.js quitClaudeApp',
    'desktoprestart.js processPendingAgent',
    'desktoprestart.js processPending',
    'handover.js closeOldWhenIdle',
    'kfagent/rehearse.js rehearse',
    'kfagent/rehearse.js abort',
  ]);
  const callers = all.filter((p) => !isDoor(p));
  const names = callers.map((p) => p.at);
  assert.deepStrictEqual(names, [
    'cli.js rollbackToPrevious',
    'cli.js switchAppOnly',
    'cli.js cmdSwitch',
    'cli.js withFlush',
    'cli.js repairCookieCapture',
    'cli.js cmdConsolidate',
    'cli.js logoutSurfaces',
    'desktoprestart.js processPending',
    'handover.js closeOldWhenIdle',
    'kfagent/desktopflow.js runTick',
    'kfagent/desktopflow.js runTick',
    'kfagent/desktopflow.js rollbackToPrevious',
    'menu.js switchInteractive',
    'menu.js keysSwitch',
  ]);
  callers.forEach(function (p) {
    const near = p.before.slice(-40).join('\n');
    assert.match(near, /await (_forceafter\.cut|cutAgents|_?desktoprestart\.keptOpen|keptOpen)\(/, p.at);
  });
});

test('only one function tests the status of a session', function () {
  assert.deepStrictEqual(
    places(/tatus\s*[!=]==?\s*'(busy|idle|waiting)'/).map((p) => p.at),
    [
      'cli.js describeResult', // of a token refresh
      'forceafter.js null', // inTurn
      'kfagent/rehearse.js status', // of a step
      'kfstate.js pendingSwitch', // of a step
      'oauth.js maybeRefreshProfile', // of a token refresh
    ],
  );
});

const posix = { skip: process.platform === 'win32' };

// Claude is up, a session of it works, and the person said no to the switch to 'work' that asked about it.
async function kept(t) {
  const ctx = makeCtx({ platform: 'darwin', appDataDir: true });
  t.after(() => fs.rmSync(ctx.home, { recursive: true, force: true }));
  process.env.KEYFLIP_TEST_CLAUDE = 'running';
  t.after(function () {
    delete process.env.KEYFLIP_TEST_CLAUDE;
    process.exitCode = 0;
  });
  const p = spawn(process.execPath, ['-e', "setInterval(() => {}, 1000); console.log('up')"], {
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  t.after(() => p.kill('SIGKILL'));
  await once(p.stdout, 'data');
  const dir = path.join(ctx.home, '.claude', 'sessions');
  fs.mkdirSync(dir, { recursive: true });
  const set = (status) =>
    fs.writeFileSync(
      path.join(dir, p.pid + '.json'),
      JSON.stringify({ pid: p.pid, entrypoint: 'claude-desktop', status: status, name: 'report' }),
    );
  set('waiting');
  const sw = fa.newRun('work');
  const force = fa.create(ctx, { seconds: 0, notify: async () => ({ sent: true }) });
  await fa.look(ctx, force, sw, desktoprestart.workingSessions(ctx), Date.now());
  assert.deepStrictEqual(fa.keepAgents(ctx).kept, ['work']);
  return { ctx: ctx, sw: sw, force: force, set: set };
}

test('a no keeps Claude open for the ways that ask nothing about the agents', posix, async function (t) {
  const { ctx, sw, set } = await kept(t);
  assert.strictEqual(await desktoprestart.keptOpen(ctx, 'work'), fa.KEPT);
  assert.strictEqual(await desktoprestart.keptOpen(ctx, null), fa.KEPT, 'closed for something else than a switch');
  assert.strictEqual(await desktoprestart.keptOpen(ctx, 'home'), null, 'the no was for another account');
  set('idle');
  assert.strictEqual(await desktoprestart.keptOpen(ctx, 'work'), null, 'nothing works any more');
  set('busy');
  fa.forget(ctx, sw.id);
  assert.strictEqual(await desktoprestart.keptOpen(ctx, 'work'), null, 'that switch is over');
});

test('a no holds against the restart after the CLI, also for a spent account', posix, async function (t) {
  const { ctx } = await kept(t);
  desktoprestart.request(ctx, { kind: 'account', target: 'work', reason: 'autoswitch', exhausted: true });
  const out = await desktoprestart.processPending(ctx, {
    isRunning: () => true,
    quit: () => assert.fail('quit'),
    notify: async () => ({ sent: true }),
    kinds: { account: async () => ({ ok: true }) },
    detector: { check: () => ({ busy: true, reason: 'busy' }) },
    desktopAccount: () => 'home',
    exhaustedGraceMinutes: 0,
    gate: false,
  });
  assert.strictEqual(out.state, 'deferred');
  assert.strictEqual(out.reason, fa.KEPT);
});

test('--rollback-on-fail leaves the app where it is when a session works there', posix, async function (t) {
  const { ctx, sw, force } = await kept(t);
  const back = await cli.rollbackToPrevious(ctx, { cli: null, app: 'home' }, 'work', 0, { force: force, sw: sw });
  assert.strictEqual(back.app, null);
  assert.match(back.notes.join(), /still on 'work': a Claude session works there and was not cut/);
  assert.match(back.notes.join(), /keyflip home --restart/);
});
