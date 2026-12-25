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
import * as mcp from '../src/mcp.js';
import * as appctl from '../src/platform.js';

const SRC = fileURLToPath(new URL('../src/', import.meta.url));
const comment = (line) => /^\s*(\/\/|\/?\*)/.test(line);

// Every line of the source that matches.
// -> [{ at: 'file function', line, before: the function up to that line, after: the line and what it goes on with }]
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
        const after = lines.slice(i, i + 4);
        out.push({ at: f.split(path.sep).join('/') + ' ' + name, line: line.trim(), before: before, after: after });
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
    'desktoprestart.js processPendingFollow',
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
    'desktoprestart.js processPendingFollow',
    'handover.js closeOldWhenIdle',
    'kfagent/desktopflow.js runSteps',
    'kfagent/desktopflow.js runSteps',
    'kfagent/desktopflow.js rollbackToPrevious',
    'menu.js switchLocked', // of both menus
  ]);
  callers.forEach(function (p) {
    const near = p.before.slice(-40).join('\n');
    assert.match(near, /await (_forceafter\.cut|cutAgents|_?desktoprestart\.keptOpen|keptOpen)\(/, p.at);
  });
});

// Every way to end a process: a signal, a helper that sends one, a script or command that quits an app. A signal 0 only
// asks whether the process lives.
const ENDS =
  /(?<!\w)(?:kill\w*|signalPid|launchInstance)\(|\.kill(?:\(|\.bind)|\w\('taskkill'|tell application .* to quit/;
// Those that never reach a Claude session of the person.
const OTHERS = {
  'agyusage.js defaultRunner': 'the command it started',
  'agyusage.js killGroup': 'the same',
  'appauth.js signalsLater': 'this keyflip (a Ctrl+C that waited)',
  'autoswitch.js killChildTree': 'the tick it started',
  'autoswitch.js onSigInt': 'the same',
  'autoswitch.js onSigTerm': 'the same',
  'autoswitch.js superviseTickProcess': 'the same',
  'browser.js quit': 'a browser',
  'convindex.js spawnGateCmd': 'the command it started',
  'exec.js killGroup': 'the command it started',
  'exec.js run': 'the same',
  'exec.js runAsync': 'the same',
  'forceafter.js terminalAsker': 'this keyflip (Ctrl+C)',
  'fosurface.js runSpawnWithTimeout': 'the probe it started',
  'keyflipd.js launch': 'a part of keyflipd',
  'keyflipd.js stop': 'the same',
  'kiroexec.js execWithKey': 'the command it started',
  'mcp.js killActiveChildren': 'the calls it started',
  'mcp.js serve': 'the server itself',
  'mcpstale.js delegateCall': 'the call it started',
  'mcpstale.js killChildPid': 'the same',
  'pools.js endChild': 'the command it started',
  'provusage.js defaultRunner': 'the usage command it started',
  'proxy.js stop': 'the proxy of keyflip',
  'proxyroutes.js finish': 'the hook it started',
  'runner.js fastAlive': 'signal 0',
  'runner.js stop': 'a job of keyflip run, which the person names',
  'runnercli.js runAttached': 'the command it started',
};
// Those that can, and what each passes right before it. null: only the others here, or cut() itself, call it.
const KEPT_OPEN = /await _desktoprestart\.keptOpen\(/;
const INSTANCE = /await (gate|instanceGate)\(|opts\.gate = |gate: instanceGate\(/;
const GATED = {
  'cli.js cmdInstance': INSTANCE,
  'cli.js logoutSurfaces': KEPT_OPEN,
  'forceafter.js stopSessions': null,
  'instances.js killInstance': null,
  'instances.js launchInstance': /await opts\.gate\(/,
  'instances.js signalPid': null,
  'mcp.js null': INSTANCE,
  'platform.js null': null, // the quit: its callers are in the test above
  'platform.js quitClaude': null,
};
const at = (pattern) => places(pattern).map((p) => p.at);

test('every place that ends a process is known, and what can end a Claude session passes cut() first', function () {
  const all = places(ENDS).filter((p) => !/, 0\)/.test(p.line));
  const names = Array.from(new Set(all.map((p) => p.at))).sort();
  const known = Array.from(new Set(Object.keys(OTHERS).concat(Object.keys(GATED)))).sort();
  assert.deepStrictEqual(names, known);
  all.forEach(function (p) {
    const gate = GATED[p.at];
    if (gate) assert.match(p.before.slice(-60).concat(p.after).join('\n'), gate, p.at + ': ' + p.line);
  });
  assert.deepStrictEqual(at(/(?<!\w)stopSessions\(|force\.stop\(/), ['forceafter.js create', 'forceafter.js cut']);
  assert.deepStrictEqual(at(/(?<!\w)instanceClose\(/), ['cli.js instanceGate', 'mcp.js mayClose']);
  // The list of all sessions with their pids: only logoutSurfaces signals them, the others count them.
  assert.deepStrictEqual(at(/claudeInstances\(/), [
    'cli.js cmdRefresh',
    'cli.js logoutSurfaces',
    'core.js removalBlocker',
  ]);
  // Who closes every app: logoutSurfaces reads the no itself, and the factory reset before it deletes the no.
  assert.deepStrictEqual(at(/closeApps: /), ['cli.js cmdLogout', 'cli.js cmdReset']); // one for both kinds of reset
  places(/wipeKeyflipData\(/)
    .filter((p) => p.at === 'cli.js cmdReset')
    .forEach((p) => assert.match(p.before.slice(-20).join('\n'), KEPT_OPEN));
});

test('only one function tests the status of a session', function () {
  assert.deepStrictEqual(
    places(/tatus\s*[!=]==?\s*'(busy|idle|waiting)'/).map((p) => p.at),
    [
      'cli.js describeResult', // of a token refresh
      'forceafter.js null', // inTurn
      'kfagent/journal.js advance', // of a step, three times: is this wait in the log already?
      'kfagent/journal.js advance',
      'kfagent/journal.js advance',
      'kfagent/rehearse.js status', // of a step
      'kfstate.js pendingSwitch', // of a step
      'oauth.js maybeRefreshProfile', // of a token refresh
    ],
  );
});

const posix = { skip: process.platform === 'win32' };

// A session of the person: a process, and its file. set(status) is what Claude writes. The process ends by itself after
// two minutes, should this one be killed before its t.after() runs.
async function session(t, ctx, entrypoint) {
  const p = spawn(process.execPath, ['-e', "setTimeout(() => {}, 120000); console.log('up')"], {
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  t.after(() => p.kill('SIGKILL'));
  await once(p.stdout, 'data');
  const dir = path.join(ctx.home, '.claude', 'sessions');
  fs.mkdirSync(dir, { recursive: true });
  const set = (status) =>
    fs.writeFileSync(
      path.join(dir, p.pid + '.json'),
      JSON.stringify({ pid: p.pid, entrypoint: entrypoint, status: status, name: 'report' }),
    );
  return { process: p, set: set };
}

// Claude is up, a session of it works, and the person said no to the switch to 'work' that asked about it.
async function kept(t) {
  const ctx = makeCtx({ platform: 'darwin', appDataDir: true });
  t.after(() => fs.rmSync(ctx.home, { recursive: true, force: true }));
  process.env.KEYFLIP_TEST_CLAUDE = 'running';
  appctl.openClaude('darwin'); // a test before this one can have closed it
  t.after(function () {
    delete process.env.KEYFLIP_TEST_CLAUDE;
    process.exitCode = 0;
  });
  const { process: p, set } = await session(t, ctx, 'claude-desktop');
  set('waiting');
  const sw = fa.newRun('work');
  const force = fa.create(ctx, { seconds: 0, notify: async () => ({ sent: true }) });
  await fa.look(ctx, force, sw, desktoprestart.workingSessions(ctx), Date.now());
  assert.deepStrictEqual(fa.keepAgents(ctx).kept, ['work']);
  return { ctx: ctx, sw: sw, force: force, set: set, process: p };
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

// ---- the ways that end a session by a signal ----------------------------------------------------

// Runs the command. -> what it prints
async function command(ctx, args) {
  const out = [];
  const streams = [process.stdout, process.stderr].map((s) => [s, s.write]);
  streams.forEach(function ([s, write]) {
    s.write = (c, ...more) => (typeof c === 'string' ? out.push(c) > 0 : write.call(s, c, ...more));
  });
  try {
    await cli.main(args, ctx);
  } finally {
    streams.forEach(([s, write]) => void (s.write = write));
  }
  return out.join('');
}
// A signal needs a moment to arrive.
async function lives(p) {
  await new Promise((r) => setTimeout(r, 300));
  return p.exitCode === null && p.signalCode === null;
}

for (const args of [
  ['logout', '--close', '-y'],
  ['logout', '--desktop', '--close', '-y'],
  ['reset', '--soft', '--logout', '--force'],
  ['reset', '--logout', '--force'],
  ['reset', '--logout', '--no-desktop', '--force'],
]) {
  test('a no holds against `keyflip ' + args.join(' ') + '`', posix, async function (t) {
    const { ctx, sw, process: p } = await kept(t);
    const text = await command(ctx, args);
    assert.ok(await lives(p), text);
    assert.match(text, /Nothing was closed: a Claude session is still working|nothing was reset: a Claude session/);
    assert.match(text, /keyflip agent abort/, 'the way out');
    assert.doesNotMatch(text, /Claude Code process|closed and signed out/);
    assert.strictEqual(fa.kept(ctx, sw), true, 'the no still stands');
    // Taken back, the same command closes everything it names: the sessions of the desktop app go only with the app
    // (test/desktop-guard.test.js: "... and none of the desktop app").
    await command(ctx, ['agent', 'abort']);
    const app = args.includes('--desktop') || (args[0] === 'reset' && !args.includes('--no-desktop'));
    let own = p;
    if (!app) {
      const other = await session(t, ctx, 'cli');
      other.set('idle');
      own = other.process;
    }
    assert.match(await command(ctx, args), /closed 1 running Claude Code process/);
    assert.ok(!(await lives(own)));
    if (!app) assert.ok(await lives(p), 'the desktop app was not asked for');
  });
}

test('a no holds against closing an instance of Claude, from the command line and from MCP', posix, async function (t) {
  const { ctx, process: p, set } = await kept(t);
  const text = await command(ctx, ['instance', 'kill', 'claude', 'made-up-copy']);
  assert.match(text, /not killed: a Claude session is still working/);
  // The session runs in another copy, which the launch would close.
  ctx.instancesBase = path.join(ctx.home, '.keyflip-instances');
  const dirs = ['made-up-copy', 'other'].map((n) => path.join(ctx.instancesBase, 'claude', n));
  dirs.forEach((d) => fs.mkdirSync(d, { recursive: true }));
  ctx.listProcesses = () => [{ pid: p.pid, command: path.join(dirs[1], 'Claude.app/Contents/MacOS/Claude') }];
  for (const name of ['keyflip_instance_launch', 'keyflip_instance_kill']) {
    const r = await mcp.handle(ctx, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: name, arguments: { tool: 'claude', account: 'made-up-copy', confirm: true } },
    });
    assert.strictEqual(r.result.isError, true);
    assert.match(r.result.content[0].text, /nothing was closed: a Claude session is still working/, name);
  }
  assert.ok(await lives(p));
  const ok = { ok: true };
  assert.strictEqual(await desktoprestart.instanceClose(ctx, 'kiro', async () => ok), ok, 'no Claude is in there');
  set('idle');
  assert.strictEqual(await desktoprestart.instanceClose(ctx, 'claude', async () => ok), ok);
  // A session that begins its turn while the switch gate waits.
  const late = await desktoprestart.instanceClose(ctx, 'claude', async () => (set('busy'), ok));
  assert.deepStrictEqual(late, { ok: false, reason: fa.KEPT });
});
