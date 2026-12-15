// NOTIFY: event-driven webhook + macOS desktop notifications. All IO is injected
// (opts.fetch / opts.run) so nothing here touches the network or spawns osascript.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import * as notify from '../src/notify.js';
import * as mcp from '../src/mcp.js';
import { makeCtx, assertPrivateMode } from './helpers.js';

// A fetch double that records every call and returns a canned response.
function fetchRecorder(response) {
  const calls = [];
  const fn = async function (url, init) {
    calls.push({ url: url, init: init });
    return response || { ok: true, status: 200 };
  };
  fn.calls = calls;
  return fn;
}
// An exec.run double (matches src/exec.run's { code, stdout, stderr, error } shape).
function runRecorder(result) {
  const calls = [];
  const fn = function (cmd, args, input, opts) {
    calls.push({ cmd: cmd, args: args, input: input, opts: opts });
    return result || { code: 0, stdout: '', stderr: '', error: null };
  };
  fn.calls = calls;
  return fn;
}

// ---- config: defaults, merge, sanitize, persistence ----
test('getConfig returns safe defaults when no file exists', function () {
  const ctx = makeCtx();
  const cfg = notify.getConfig(ctx);
  assert.strictEqual(cfg.webhook, null);
  assert.strictEqual(cfg.desktop, false);
  assert.strictEqual(cfg.command, null);
  assert.deepStrictEqual(cfg.events, notify.KNOWN_EVENTS);
  assert.ok(notify.KNOWN_EVENTS.includes('job-lost'));
});

test('setConfig merges patches without dropping other fields, and persists 0600', function () {
  const ctx = makeCtx();
  notify.setConfig(ctx, { webhook: 'https://hook.example/x' });
  notify.setConfig(ctx, { events: ['quota', 'switch'] });
  const cfg = notify.setConfig(ctx, { desktop: true });
  assert.strictEqual(cfg.webhook, 'https://hook.example/x'); // survived the later patches
  assert.deepStrictEqual(cfg.events, ['quota', 'switch']);
  assert.strictEqual(cfg.desktop, true);
  // round-trips through disk
  assert.deepStrictEqual(notify.getConfig(ctx), cfg);
  assertPrivateMode(notify.notifyPath(ctx));
});

test('setConfig with webhook:null clears the webhook', function () {
  const ctx = makeCtx();
  notify.setConfig(ctx, { webhook: 'https://hook.example/x' });
  const cfg = notify.setConfig(ctx, { webhook: null });
  assert.strictEqual(cfg.webhook, null);
});

test('non-http(s) webhooks are rejected (no file://, data://, javascript:)', function () {
  const ctx = makeCtx();
  ['file:///etc/passwd', 'data:text/plain,hi', 'javascript:alert(1)', 'ftp://x/y', 'not a url', ''].forEach(
    function (bad) {
      const cfg = notify.setConfig(ctx, { webhook: bad });
      assert.strictEqual(cfg.webhook, null, bad);
    },
  );
  assert.strictEqual(notify.setConfig(ctx, { webhook: 'http://ok.example/h' }).webhook, 'http://ok.example/h');
});

test('events are validated + deduped; hostile names dropped', function () {
  const ctx = makeCtx();
  const cfg = notify.setConfig(ctx, {
    events: ['quota', 'quota', '__proto__', '../evil', 'has space', '', 'custom-1', 'a'.repeat(200)],
  });
  assert.deepStrictEqual(cfg.events, ['quota', 'custom-1']);
});

test('getConfig never throws on a corrupt file (returns defaults); setConfig refuses to clobber it', function () {
  const ctx = makeCtx();
  fs.writeFileSync(notify.notifyPath(ctx), '{ this is not json');
  const cfg = notify.getConfig(ctx);
  assert.strictEqual(cfg.webhook, null);
  assert.deepStrictEqual(cfg.events, notify.KNOWN_EVENTS);
  assert.throws(function () {
    notify.setConfig(ctx, { desktop: true });
  }, /not valid JSON|refusing/i);
});

// ---- send: enablement gate ----
test('send does nothing (and never calls fetch) for a disabled event', async function () {
  const ctx = makeCtx();
  notify.setConfig(ctx, { webhook: 'https://hook.example/x', events: ['switch'] });
  const doFetch = fetchRecorder();
  const r = await notify.send(ctx, 'quota', { pct: 95 }, { fetch: doFetch });
  assert.strictEqual(r.sent, false);
  assert.strictEqual(r.reason, 'event-disabled');
  assert.strictEqual(doFetch.calls.length, 0);
});

test('send returns no-sink when the event is enabled but nothing is configured', async function () {
  const ctx = makeCtx();
  notify.setConfig(ctx, { events: ['quota'] }); // no webhook, desktop off
  const r = await notify.send(ctx, 'quota', { pct: 95 }, { fetch: fetchRecorder() });
  assert.strictEqual(r.sent, false);
  assert.strictEqual(r.reason, 'no-sink');
});

// ---- send: webhook ----
test('send POSTs { event, payload, at } as JSON to the webhook', async function () {
  const ctx = makeCtx();
  notify.setConfig(ctx, { webhook: 'https://hook.example/x', events: ['switch'] });
  const doFetch = fetchRecorder({ ok: true, status: 200 });
  const r = await notify.send(ctx, 'switch', { from: 'work', to: 'home' }, { fetch: doFetch });
  assert.strictEqual(r.sent, true);
  assert.strictEqual(doFetch.calls.length, 1);
  const call = doFetch.calls[0];
  assert.strictEqual(call.url, 'https://hook.example/x');
  assert.strictEqual(call.init.method, 'POST');
  assert.strictEqual(call.init.headers['content-type'], 'application/json');
  const body = JSON.parse(call.init.body);
  assert.strictEqual(body.event, 'switch');
  assert.deepStrictEqual(body.payload, { from: 'work', to: 'home' });
  assert.strictEqual(body.at, ctx.now());
});

test('a non-2xx webhook response counts as a failed delivery', async function () {
  const ctx = makeCtx();
  notify.setConfig(ctx, { webhook: 'https://hook.example/x', events: ['quota'] });
  const doFetch = fetchRecorder({ ok: false, status: 500 });
  const r = await notify.send(ctx, 'quota', { pct: 99 }, { fetch: doFetch });
  assert.strictEqual(r.sent, false);
  assert.strictEqual(r.reason, 'delivery-failed');
  assert.strictEqual(r.channels[0].httpStatus, 500);
});

test('a thrown fetch (network error) is caught, not propagated', async function () {
  const ctx = makeCtx();
  notify.setConfig(ctx, { webhook: 'https://hook.example/x', events: ['quota'] });
  const boom = async function () {
    throw new Error('ECONNREFUSED');
  };
  const r = await notify.send(ctx, 'quota', { pct: 99 }, { fetch: boom });
  assert.strictEqual(r.sent, false);
  assert.strictEqual(r.channels[0].ok, false);
  assert.match(r.channels[0].reason, /ECONNREFUSED/);
});

// ---- send: secret stripping (the whole point) ----
test('secret-looking keys are stripped from the payload before it leaves the machine', async function () {
  const ctx = makeCtx();
  notify.setConfig(ctx, { webhook: 'https://hook.example/x', events: ['switch'] });
  const doFetch = fetchRecorder({ ok: true, status: 200 });
  const payload = {
    account: 'work',
    accessToken: 'sk-super-secret',
    apiKey: 'AK-nope',
    credential: 'c-nope',
    password: 'p-nope',
    refreshToken: 'r-nope',
    nested: { authorization: 'Bearer leak', ok: 'keep-me', deeper: { sessionKey: 'nope', level: 3 } },
  };
  const r = await notify.send(ctx, 'switch', payload, { fetch: doFetch });
  assert.strictEqual(r.sent, true);
  const rawBody = doFetch.calls[0].init.body;
  // Not a single secret VALUE appears anywhere in the serialized request.
  ['sk-super-secret', 'AK-nope', 'c-nope', 'p-nope', 'r-nope', 'Bearer leak', 'nope'].forEach(function (s) {
    assert.strictEqual(rawBody.indexOf(s), -1, 'leaked: ' + s);
  });
  const body = JSON.parse(rawBody);
  assert.strictEqual(body.payload.account, 'work'); // non-secret retained
  assert.strictEqual(body.payload.nested.ok, 'keep-me'); // non-secret retained (nested)
  assert.strictEqual(body.payload.nested.deeper.level, 3);
  assert.strictEqual('accessToken' in body.payload, false);
});

test('stripSecrets does not mutate the caller object and neutralizes __proto__ keys', function () {
  const original = { keep: 1, token: 'x', child: { password: 'y', keep2: 2 } };
  const cleaned = notify.stripSecrets(original);
  assert.strictEqual(original.token, 'x', 'input untouched');
  assert.strictEqual(cleaned.token, undefined);
  assert.strictEqual(cleaned.child.password, undefined);
  assert.strictEqual(cleaned.keep, 1);
  // A JSON.parse'd object can carry an own "__proto__" key — it must not pollute.
  const hostile = JSON.parse('{"__proto__": {"polluted": true}, "safe": 1}');
  const c2 = notify.stripSecrets(hostile);
  assert.strictEqual({}.polluted, undefined, 'Object.prototype not polluted');
  assert.strictEqual(c2.safe, 1);
});

// ---- send: desktop (macOS) ----
test('desktop notification runs Keyflip.app with separate argv flags and no osascript', async function () {
  const ctx = makeCtx({ platform: 'darwin' });
  notify.setConfig(ctx, { desktop: true, events: ['switch'] });
  const run = runRecorder({ code: 0 });
  const r = await notify.send(ctx, 'switch', { message: 'He said "hi"\nthen left \\o/' }, { run: run });
  assert.strictEqual(r.sent, true);
  assert.strictEqual(run.calls.length, 1);
  assert.match(run.calls[0].cmd, /Keyflip\.app\/Contents\/MacOS\/Keyflip$/);
  assert.notStrictEqual(run.calls[0].cmd, '/usr/bin/osascript');
  assert.deepStrictEqual(run.calls[0].args, [
    '--title',
    'Keyflip: switch',
    '--body',
    'He said "hi" then left \\o/',
    '--group',
    'switch',
  ]);
});

test('desktop channel reports app-missing (exit 3) and not-allowed (exit 4) to notify.log without osascript', async function () {
  const ctx = makeCtx({ platform: 'darwin' });
  notify.setConfig(ctx, { desktop: true, events: ['switch'] });

  const missingRun = runRecorder({ code: 0 });
  const rMissing = await notify.send(
    ctx,
    'switch',
    { message: 'desktop missing test' },
    { run: missingRun, checkAppExists: true, appPath: ctx.home + '/NoSuchKeyflip.app' },
  );
  assert.strictEqual(rMissing.sent, false);
  assert.strictEqual(missingRun.calls.length, 0);
  assert.strictEqual(rMissing.channels[0].channel, 'desktop');
  assert.strictEqual(rMissing.channels[0].ok, false);
  assert.strictEqual(rMissing.channels[0].code, 3);
  assert.strictEqual(rMissing.channels[0].reason, 'app-missing');

  const deniedRun = runRecorder({ code: 4 });
  const rDenied = await notify.send(ctx, 'switch', { message: 'desktop denied test' }, { run: deniedRun });
  assert.strictEqual(rDenied.sent, false);
  assert.strictEqual(deniedRun.calls.length, 1);
  assert.strictEqual(rDenied.channels[0].channel, 'desktop');
  assert.strictEqual(rDenied.channels[0].ok, false);
  assert.strictEqual(rDenied.channels[0].code, 4);
  assert.strictEqual(rDenied.channels[0].reason, 'not-allowed');

  const lines = fs.readFileSync(notify.notifyLogPath(ctx), 'utf8').trim().split('\n');
  assert.strictEqual(lines.length, 2);
  assert.match(lines[0], /status=app-missing exit=3/);
  assert.match(lines[1], /status=not-allowed exit=4/);
});

test('desktop is skipped (not sent) off macOS and logs one not-macos line', async function () {
  const ctx = makeCtx({ platform: 'linux' });
  notify.setConfig(ctx, { desktop: true, events: ['switch'] });
  const run = runRecorder({ code: 0 });
  const r = await notify.send(ctx, 'switch', { message: 'hi' }, { run: run });
  assert.strictEqual(r.sent, false);
  assert.strictEqual(run.calls.length, 0);
  assert.strictEqual(r.channels[0].code, 3);
  assert.strictEqual(r.channels[0].reason, 'not-macos');
  const lines = fs.readFileSync(notify.notifyLogPath(ctx), 'utf8').trim().split('\n');
  assert.strictEqual(lines.length, 1);
  assert.match(lines[0], /status=not-macos exit=3 group=switch/);
});

test('with both sinks, a webhook failure still yields sent:true if desktop succeeds', async function () {
  const ctx = makeCtx({ platform: 'darwin' });
  notify.setConfig(ctx, { webhook: 'https://hook.example/x', desktop: true, events: ['quota'] });
  const boom = async function () {
    throw new Error('offline');
  };
  const run = runRecorder({ code: 0 });
  const r = await notify.send(ctx, 'quota', { pct: 100 }, { fetch: boom, run: run });
  assert.strictEqual(r.sent, true);
  assert.strictEqual(r.channels.length, 2);
  assert.ok(
    r.channels.some(function (c) {
      return c.channel === 'desktop' && c.ok;
    }),
  );
});

// ---- test() ----
test('test() forces delivery even when "test" is not in the enabled events', async function () {
  const ctx = makeCtx();
  notify.setConfig(ctx, { webhook: 'https://hook.example/x', events: ['quota'] }); // 'test' NOT enabled
  const doFetch = fetchRecorder({ ok: true, status: 200 });
  const r = await notify.test(ctx, { fetch: doFetch });
  assert.strictEqual(r.sent, true);
  assert.strictEqual(doFetch.calls.length, 1);
  assert.strictEqual(JSON.parse(doFetch.calls[0].init.body).event, 'test');
});

test('test() reports no-sink when nothing is configured', async function () {
  const ctx = makeCtx();
  const r = await notify.test(ctx, { fetch: fetchRecorder() });
  assert.strictEqual(r.sent, false);
  assert.strictEqual(r.reason, 'no-sink');
});

// ---- command channel ----
test('command validation accepts 1-8 item absolute-path argv arrays and rejects invalid values', function () {
  const ctx = makeCtx();
  const one = notify.setConfig(ctx, { command: ['/usr/local/bin/my-hook'] });
  assert.deepStrictEqual(one.command, ['/usr/local/bin/my-hook']);
  assertPrivateMode(notify.notifyPath(ctx));

  const eight = ['/usr/local/bin/my-hook', 'a', 'b', 'c', 'd', 'e', 'f', 'g'];
  assert.deepStrictEqual(notify.setConfig(ctx, { command: eight }).command, eight);
  assert.deepStrictEqual(notify.getConfig(ctx).command, eight);

  // Relative paths, empty, >8 items, non-strings, and control chars are rejected (null).
  [
    'not-an-array',
    [],
    ['./hook.sh'],
    ['cat'],
    ['/usr/local/bin/my-hook', '1', '2', '3', '4', '5', '6', '7', '8'],
    ['/usr/local/bin/my-hook', 42],
    ['/usr/local/bin/my-hook\nrm'],
    ['/usr/local/bin/my-hook', 'arg\x00x'],
    ['/usr/local/bin/my-hook', 'arg\x1b[31m'],
  ].forEach(function (bad) {
    assert.strictEqual(notify.setConfig(ctx, { command: bad }).command, null);
  });

  // Clearing with null keeps other fields intact.
  notify.setConfig(ctx, { webhook: 'https://hook.example/x', command: ['/usr/local/bin/my-hook', '--flag'] });
  const cleared = notify.setConfig(ctx, { command: null });
  assert.strictEqual(cleared.command, null);
  assert.strictEqual(cleared.webhook, 'https://hook.example/x');
});

test('send invokes command once with non-secret JSON on stdin when event is enabled', async function () {
  const ctx = makeCtx();
  notify.setConfig(ctx, {
    command: ['/usr/local/bin/my-hook', '--tag', 'runner'],
    events: ['job-lost'],
  });
  const run = runRecorder({ code: 0, stdout: '', stderr: '', error: null });
  const r = await notify.send(
    ctx,
    'job-lost',
    {
      message: 'keyflip: 1 job(s) ended while no runner was up; exit status unknown',
      count: 1,
      token: 'secret-should-drop',
      nested: { apiKey: 'ak-drop', ok: 'keep' },
    },
    { run: run },
  );
  assert.strictEqual(r.sent, true);
  assert.strictEqual(r.channels.length, 1);
  assert.strictEqual(r.channels[0].channel, 'command');
  assert.strictEqual(r.channels[0].ok, true);
  assert.strictEqual(run.calls.length, 1);
  assert.strictEqual(run.calls[0].cmd, '/usr/local/bin/my-hook');
  assert.deepStrictEqual(run.calls[0].args, ['--tag', 'runner']);
  assert.strictEqual(run.calls[0].opts.timeoutMs, 5000);
  const body = JSON.parse(run.calls[0].input);
  assert.strictEqual(body.event, 'job-lost');
  assert.strictEqual(body.at, ctx.now());
  assert.strictEqual(body.payload.count, 1);
  assert.strictEqual(body.payload.nested.ok, 'keep');
  assert.strictEqual('token' in body.payload, false);
  assert.strictEqual('apiKey' in body.payload.nested, false);
  assert.strictEqual(run.calls[0].input.indexOf('secret-should-drop'), -1);
  assert.strictEqual(run.calls[0].input.indexOf('ak-drop'), -1);
});

test('send skips command when event is disabled', async function () {
  const ctx = makeCtx();
  notify.setConfig(ctx, { command: ['/usr/local/bin/my-hook'], events: ['switch'] });
  const run = runRecorder({ code: 0 });
  const r = await notify.send(ctx, 'job-lost', { count: 1 }, { run: run });
  assert.strictEqual(r.sent, false);
  assert.strictEqual(r.reason, 'event-disabled');
  assert.strictEqual(run.calls.length, 0);
});

test('command failure records channel error and computes sent from other channels', async function () {
  const ctx = makeCtx();
  notify.setConfig(ctx, { command: ['/usr/local/bin/my-hook'], events: ['job-lost'] });
  const failRun = runRecorder({ code: 2, stderr: 'hook failed', error: null });
  const r1 = await notify.send(ctx, 'job-lost', { count: 1 }, { run: failRun });
  assert.strictEqual(r1.sent, false);
  assert.strictEqual(r1.reason, 'delivery-failed');
  assert.deepStrictEqual(r1.channels, [{ channel: 'command', ok: false, reason: 'hook failed' }]);

  const throwRun = function () {
    throw new Error('ENOENT');
  };
  const r2 = await notify.send(ctx, 'job-lost', { count: 1 }, { run: throwRun });
  assert.strictEqual(r2.sent, false);
  assert.deepStrictEqual(r2.channels, [{ channel: 'command', ok: false, reason: 'ENOENT' }]);

  // With webhook succeeding, sent stays true even when command fails.
  notify.setConfig(ctx, {
    webhook: 'https://hook.example/x',
    command: ['/usr/local/bin/my-hook'],
    events: ['job-lost'],
  });
  const r3 = await notify.send(
    ctx,
    'job-lost',
    { count: 1 },
    { fetch: fetchRecorder({ ok: true, status: 200 }), run: failRun },
  );
  assert.strictEqual(r3.sent, true);
  assert.strictEqual(r3.channels.length, 2);
  assert.ok(r3.channels.some((c) => c.channel === 'webhook' && c.ok));
  assert.ok(r3.channels.some((c) => c.channel === 'command' && !c.ok));
});

test('test() fires through command channel when configured', async function () {
  const ctx = makeCtx();
  notify.setConfig(ctx, { command: ['/usr/local/bin/my-hook'], events: ['job-lost'] });
  const run = runRecorder({ code: 0 });
  const r = await notify.test(ctx, { run: run });
  assert.strictEqual(r.sent, true);
  assert.strictEqual(run.calls.length, 1);
  assert.strictEqual(JSON.parse(run.calls[0].input).event, 'test');
});

test('MCP keyflip_notify_status and keyflip_notify_set expose command field', async function () {
  const ctx = makeCtx();
  const byName = Object.fromEntries(mcp.TOOLS.map((t) => [t.name, t]));
  const setTool = byName.keyflip_notify_set;
  const statusTool = byName.keyflip_notify_status;
  assert.ok(setTool.inputSchema.properties.command, 'command property exists in MCP schema');
  assert.deepStrictEqual(setTool.inputSchema.properties.command.type, ['array', 'null']);

  const setRes = await setTool.run(ctx, { command: ['/usr/local/bin/my-hook', '--once'], confirm: true });
  assert.deepStrictEqual(setRes.notify.command, ['/usr/local/bin/my-hook', '--once']);

  const st1 = await statusTool.run(ctx);
  assert.deepStrictEqual(st1.command, ['/usr/local/bin/my-hook', '--once']);

  await setTool.run(ctx, { command: null, confirm: true });
  const st2 = await statusTool.run(ctx);
  assert.strictEqual(st2.command, null);
});

test('send awaits an async command runner', async function () {
  const ctx = makeCtx();
  notify.setConfig(ctx, { command: ['/usr/local/bin/my-hook'], events: ['job-lost'] });
  let finished = false;
  const asyncRun = async function () {
    await new Promise(function (resolve) {
      setTimeout(resolve, 25);
    });
    finished = true;
    return { code: 0, stdout: '', stderr: '', error: null, timedOut: false };
  };
  const r = await notify.send(ctx, 'job-lost', { count: 1 }, { run: asyncRun });
  assert.strictEqual(finished, true);
  assert.strictEqual(r.sent, true);
  assert.strictEqual(r.channels.length, 1);
  assert.strictEqual(r.channels[0].channel, 'command');
  assert.strictEqual(r.channels[0].ok, true);
});
