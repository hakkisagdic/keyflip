// Stale-code delegation for `keyflip mcp` via `keyflip mcp call` (FAB-3847).
import test from 'node:test';
import assert from 'node:assert';
import { EventEmitter } from 'events';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { PassThrough } from 'stream';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import * as _mcp from '../src/mcp.js';
import * as _mcpstale from '../src/mcpstale.js';
import * as _config from '../src/config.js';
import * as _ledger from '../src/ledger.js';
import { makeCtx, homeEnv, fileBackendWithoutKeychain, slow } from './helpers.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const BIN = path.join(__dirname, '..', 'bin', 'keyflip.js');

function makeFakePackageTree(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'keyflip-mcp-del-tree-'));
  t.after(function () {
    fs.rmSync(root, { recursive: true, force: true });
  });
  fs.mkdirSync(path.join(root, 'src', 'cmd'), { recursive: true });
  fs.mkdirSync(path.join(root, 'bin'), { recursive: true });
  const files = {
    mcp: path.join(root, 'src', 'mcp.js'),
    cfg: path.join(root, 'src', 'config.js'),
    bin: path.join(root, 'bin', 'keyflip.js'),
  };
  fs.writeFileSync(files.mcp, '// mcp\n', 'utf8');
  fs.writeFileSync(files.cfg, '// cfg\n', 'utf8');
  fs.writeFileSync(files.bin, '// bin\n', 'utf8');
  return { root: root, files: files };
}

function makeFakeSpawn(responder) {
  const calls = [];
  function spawn(cmd, argv, opts) {
    const child = new EventEmitter();
    child.pid = 42000 + calls.length;
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    child.stdin = stdin;
    child.stdout = stdout;
    child.stderr = stderr;
    const killedSignals = [];
    child.kill = function (sig) {
      killedSignals.push(sig || 'SIGTERM');
      return true;
    };

    let stdinBuf = '';
    stdin.on('data', function (chunk) {
      stdinBuf += chunk.toString('utf8');
    });
    const rec = {
      cmd: cmd,
      argv: argv.slice(),
      env: opts && opts.env ? Object.assign({}, opts.env) : {},
      pid: child.pid,
      stdinText: '',
      killedSignals: killedSignals,
    };
    calls.push(rec);

    stdin.on('finish', function () {
      rec.stdinText = stdinBuf;
      responder(rec, child, stdout, stderr);
    });

    return child;
  }
  return { spawn: spawn, calls: calls };
}

function toolCall(id, name, args) {
  return { jsonrpc: '2.0', id: id, method: 'tools/call', params: { name: name, arguments: args || {} } };
}

function makeStaleTracker(t, tree, startMs) {
  let now = startMs;
  const tracker = _mcpstale.createTracker({
    rootDir: tree.root,
    nowMs: function () {
      return now;
    },
    intervalMs: 30000,
  });
  const st = fs.statSync(tree.files.mcp);
  fs.utimesSync(tree.files.mcp, st.mtimeMs / 1000 + 5, st.mtimeMs / 1000 + 5);
  now += 31000;
  return {
    tracker: tracker,
    nowMs: function () {
      return now;
    },
    advance: function (ms) {
      now += ms;
    },
  };
}

function spyToolRun(t, toolName) {
  const tool = _mcp.TOOLS.find(function (x) {
    return x.name === toolName;
  });
  assert.ok(tool, 'expected tool ' + toolName);
  const origRun = tool.run;
  let count = 0;
  tool.run = async function () {
    count += 1;
    return origRun.apply(this, arguments);
  };
  t.after(function () {
    tool.run = origRun;
  });
  return {
    count: function () {
      return count;
    },
  };
}

function seedTokenConvFixture(ctx, secretToken) {
  const projDir = path.join(ctx.claudeDir, 'projects', '-work-del');
  fs.mkdirSync(projDir, { recursive: true });
  const lines = [
    JSON.stringify({
      type: 'user',
      timestamp: '2026-01-01T10:00:00.000Z',
      cwd: '/work/del',
      message: {
        role: 'user',
        content: 'Check delegated search masking for marker delegation-token-probe ' + secretToken,
      },
    }),
    JSON.stringify({
      type: 'assistant',
      timestamp: '2026-01-01T10:01:00.000Z',
      cwd: '/work/del',
      message: {
        role: 'assistant',
        content: 'Delegation probe indexed safely.',
      },
    }),
  ];
  fs.writeFileSync(path.join(projDir, 'sess-del-1.jsonl'), lines.join('\n') + '\n', 'utf8');
}

function ledgerRawText(ctx) {
  const dir = _ledger.ledgerDir(ctx);
  if (!fs.existsSync(dir)) return '';
  return fs
    .readdirSync(dir)
    .map(function (f) {
      return fs.readFileSync(path.join(dir, f), 'utf8');
    })
    .join('');
}

test('fresh server under default delegate mode: zero spawn calls and results unchanged', async function (t) {
  const tree = makeFakePackageTree(t);
  const ctx = makeCtx();
  t.after(function () {
    fs.rmSync(ctx.home, { recursive: true, force: true });
  });
  assert.strictEqual(_config.get(ctx, 'mcp.staleCode'), 'delegate');

  const now = Date.UTC(2026, 11, 11, 8, 0, 0);
  const tracker = _mcpstale.createTracker({
    rootDir: tree.root,
    nowMs: function () {
      return now;
    },
    intervalMs: 30000,
  });
  const fake = makeFakeSpawn(function () {
    assert.fail('spawn must not be called while fresh');
  });

  const listRes = await _mcp.handle(ctx, toolCall(1, 'keyflip_list'), {
    staleTracker: tracker,
    spawn: fake.spawn,
  });
  assert.strictEqual(listRes.result.isError, false);
  assert.strictEqual(listRes.result.content.length, 1);

  const statusRes = await _mcp.handle(ctx, toolCall(2, 'keyflip_status'), {
    staleTracker: tracker,
    spawn: fake.spawn,
  });
  assert.strictEqual(statusRes.result.isError, false);
  assert.deepStrictEqual(statusRes.result.structuredContent.mcpServer, {
    startedAt: '2026-12-11T08:00:00.000Z',
    stale: false,
    staleSince: null,
  });
  assert.strictEqual(fake.calls.length, 0);
});

test('stale + success: delegates with safe argv, stdin JSON, verbatim result, and clean ledger event', async function (t) {
  const tree = makeFakePackageTree(t);
  const ctx = makeCtx();
  t.after(function () {
    fs.rmSync(ctx.home, { recursive: true, force: true });
  });

  const st = makeStaleTracker(t, tree, Date.UTC(2026, 11, 11, 9, 0, 0));
  const queryText = 'unique-delegated-query-payload-xyz';
  const childPayload = {
    query: queryText,
    count: 1,
    hits: [{ id: 's-1', snippet: 'sensitive child snippet text that must not hit ledger' }],
  };
  const fake = makeFakeSpawn(function (_rec, child, stdout) {
    st.advance(25);
    stdout.end(
      JSON.stringify({
        ok: true,
        content: [{ type: 'text', text: JSON.stringify(childPayload, null, 2) }],
        structuredContent: childPayload,
        isError: false,
      }) + '\n',
    );
    child.emit('close', 0);
  });

  const res = await _mcp.handle(
    ctx,
    toolCall(1, 'keyflip_conv_search', { query: queryText, mode: 'lexical' }),
    {
      staleTracker: st.tracker,
      spawn: fake.spawn,
      nowMs: st.nowMs,
      env: { PATH: process.env.PATH, CUSTOM_FLAG: 'keep-me' },
    },
  );

  assert.strictEqual(fake.calls.length, 1);
  const call = fake.calls[0];
  assert.strictEqual(call.cmd, process.execPath);
  assert.deepStrictEqual(call.argv, [path.join(tree.root, 'bin', 'keyflip.js'), 'mcp', 'call']);
  assert.strictEqual(call.argv.join(' ').indexOf(queryText), -1, 'query argument must never appear in argv');
  assert.strictEqual(call.argv.join(' ').indexOf('keyflip_conv_search'), -1, 'tool name must never appear in argv');
  assert.strictEqual(call.env.KEYFLIP_MCP_CHILD, '1');
  assert.strictEqual(call.env.CUSTOM_FLAG, 'keep-me');
  assert.deepStrictEqual(JSON.parse(call.stdinText), {
    tool: 'keyflip_conv_search',
    arguments: { query: queryText, mode: 'lexical' },
  });

  assert.strictEqual(res.result.isError, false);
  assert.deepStrictEqual(res.result.content, [{ type: 'text', text: JSON.stringify(childPayload, null, 2) }]);
  assert.deepStrictEqual(res.result.structuredContent, childPayload);

  const events = _ledger.query(ctx, { kind: 'mcp.staleDelegate', nowMs: st.nowMs() });
  assert.strictEqual(events.length, 1);
  assert.strictEqual(events[0].kind, 'mcp.staleDelegate');
  assert.strictEqual(events[0].tool, 'keyflip_conv_search');
  assert.strictEqual(events[0].surface, 'mcp');
  assert.strictEqual(events[0].result, 'ok');
  assert.strictEqual(events[0].reason, 'durationMs=25');
  const raw = ledgerRawText(ctx);
  assert.strictEqual(raw.indexOf(queryText), -1, 'ledger must not contain argument text');
  assert.strictEqual(raw.indexOf('sensitive child snippet'), -1, 'ledger must not contain result text');
});

test('stale + broken code: exit 1, invalid JSON, and timeout never fall back to old tool and record ledger', async function (t) {
  const tree = makeFakePackageTree(t);
  const ctx = makeCtx();
  t.after(function () {
    fs.rmSync(ctx.home, { recursive: true, force: true });
  });

  const st = makeStaleTracker(t, tree, Date.UTC(2026, 11, 11, 10, 0, 0));
  const spy = spyToolRun(t, 'keyflip_list');

  // 1) Child exits 1 (syntax/import error on stderr)
  const exitFail = makeFakeSpawn(function (_rec, child, _stdout, stderr) {
    st.advance(12);
    stderr.write('SyntaxError: broken module on disk\n');
    child.emit('close', 1);
  });
  const res1 = await _mcp.handle(ctx, toolCall(1, 'keyflip_list', {}), {
    staleTracker: st.tracker,
    spawn: exitFail.spawn,
    nowMs: st.nowMs,
  });
  assert.strictEqual(res1.result.isError, true);
  assert.deepStrictEqual(res1.result.content, [{ type: 'text', text: _mcpstale.DELEGATE_ERROR_MSG }]);
  assert.strictEqual(spy.count(), 0, 'old in-process tool must not run on exit 1');

  // 2) Child prints non-JSON and exits 0
  const badJson = makeFakeSpawn(function (_rec, child, stdout) {
    st.advance(9);
    stdout.end('not valid json at all\n');
    child.emit('close', 0);
  });
  const res2 = await _mcp.handle(ctx, toolCall(2, 'keyflip_list', {}), {
    staleTracker: st.tracker,
    spawn: badJson.spawn,
    nowMs: st.nowMs,
  });
  assert.strictEqual(res2.result.isError, true);
  assert.deepStrictEqual(res2.result.content, [{ type: 'text', text: _mcpstale.DELEGATE_ERROR_MSG }]);
  assert.strictEqual(spy.count(), 0, 'old in-process tool must not run on invalid JSON');

  // 3) Child never answers (timeout) -> kills recorded pid and returns timeout error
  const killCalls = [];
  const hang = makeFakeSpawn(function () {
    /* intentionally never emits close or stdout */
  });
  const res3 = await _mcp.handle(ctx, toolCall(3, 'keyflip_list', {}), {
    staleTracker: st.tracker,
    spawn: hang.spawn,
    delegateTimeoutMs: 40 * slow(),
    graceKillMs: 20 * slow(),
    nowMs: st.nowMs,
    kill: function (pid, sig) {
      killCalls.push({ pid: pid, sig: sig });
    },
  });
  assert.strictEqual(res3.result.isError, true);
  assert.deepStrictEqual(res3.result.content, [{ type: 'text', text: _mcpstale.DELEGATE_TIMEOUT_MSG }]);
  assert.strictEqual(spy.count(), 0, 'old in-process tool must not run on timeout');
  assert.strictEqual(killCalls.length >= 1, true);
  assert.strictEqual(killCalls[0].pid, hang.calls[0].pid);
  assert.strictEqual(killCalls[0].sig, 'SIGTERM');

  const events = _ledger.query(ctx, { kind: 'mcp.staleDelegate', nowMs: st.nowMs() });
  assert.deepStrictEqual(
    events.map(function (e) {
      return e.result;
    }),
    ['error', 'error', 'timeout'],
  );
});

test('serve() shutdown aborts and kills in-flight delegated child pid', async function (t) {
  const tree = makeFakePackageTree(t);
  const ctx = makeCtx();
  t.after(function () {
    fs.rmSync(ctx.home, { recursive: true, force: true });
  });

  const st = makeStaleTracker(t, tree, Date.UTC(2026, 11, 11, 10, 30, 0));
  const input = new PassThrough();
  const output = new PassThrough();
  const ac = new AbortController();
  const killed = [];
  let spawnedPid = null;

  const hang = makeFakeSpawn(function (rec, child) {
    spawnedPid = rec.pid;
    setImmediate(function () {
      ac.abort();
      setTimeout(function () {
        child.emit('close', null);
      }, 10 * slow());
    });
  });

  const serverDone = _mcp.serve(ctx, {
    input: input,
    output: output,
    staleTracker: st.tracker,
    spawn: hang.spawn,
    delegateTimeoutMs: 5000 * slow(),
    signal: ac.signal,
    kill: function (pid, sig) {
      killed.push({ pid: pid, sig: sig });
    },
  });

  input.write(JSON.stringify(toolCall(1, 'keyflip_list', {})) + '\n');
  input.end();
  await serverDone;

  assert.ok(spawnedPid, 'child pid was recorded');
  assert.ok(
    killed.some(function (k) {
      return k.pid === spawnedPid && k.sig === 'SIGTERM';
    }),
    'shutdown signal kills recorded child pid',
  );
});

test('keyflip_status through delegation replaces mcpServer with parent metadata and delegated count', async function (t) {
  const tree = makeFakePackageTree(t);
  const ctx = makeCtx();
  t.after(function () {
    fs.rmSync(ctx.home, { recursive: true, force: true });
  });

  const st = makeStaleTracker(t, tree, Date.UTC(2026, 11, 11, 11, 0, 0));
  const fake = makeFakeSpawn(function (rec, child, stdout) {
    const req = JSON.parse(rec.stdinText);
    if (req.tool === 'keyflip_list') {
      stdout.end(
        JSON.stringify({
          ok: true,
          content: [{ type: 'text', text: JSON.stringify({ accounts: [] }) }],
          structuredContent: { accounts: [] },
          isError: false,
        }) + '\n',
      );
      child.emit('close', 0);
      return;
    }
    const childStatus = {
      cli: null,
      app: null,
      mcpServer: { startedAt: '1999-01-01T00:00:00.000Z', stale: false, staleSince: null },
    };
    stdout.end(
      JSON.stringify({
        ok: true,
        content: [{ type: 'text', text: JSON.stringify(childStatus, null, 2) }],
        structuredContent: childStatus,
        isError: false,
      }) + '\n',
    );
    child.emit('close', 0);
  });

  const r1 = await _mcp.handle(ctx, toolCall(1, 'keyflip_list', {}), {
    staleTracker: st.tracker,
    spawn: fake.spawn,
  });
  assert.strictEqual(r1.result.isError, false);

  const r2 = await _mcp.handle(ctx, toolCall(2, 'keyflip_status', {}), {
    staleTracker: st.tracker,
    spawn: fake.spawn,
  });
  assert.strictEqual(r2.result.isError, false);
  const expectedMcpServer = {
    startedAt: '2026-12-11T11:00:00.000Z',
    stale: true,
    staleSince: '2026-12-11T11:00:31.000Z',
    delegated: 2,
  };
  assert.deepStrictEqual(r2.result.structuredContent.mcpServer, expectedMcpServer);
  assert.deepStrictEqual(JSON.parse(r2.result.content[0].text).mcpServer, expectedMcpServer);
});

test('real e2e: keyflip mcp call answers single JSON line on stdout and masks conv search tokens', function (t) {
  const ctx = makeCtx();
  t.after(function () {
    fs.rmSync(ctx.home, { recursive: true, force: true });
  });
  fileBackendWithoutKeychain(ctx.home);
  const env = Object.assign({}, homeEnv(ctx.home), { KEYFLIP_TEST_OFFLINE: '1' });

  // 1) Config read via real `keyflip mcp call`
  const cfgRun = spawnSync(process.execPath, [BIN, 'mcp', 'call'], {
    input: JSON.stringify({ tool: 'keyflip_config_get', arguments: { key: 'mcp.staleCode' } }) + '\n',
    encoding: 'utf8',
    env: env,
    timeout: 15000 * slow(),
  });
  assert.strictEqual(cfgRun.status, 0, cfgRun.stderr);
  const cfgLines = cfgRun.stdout.trim().split('\n');
  assert.strictEqual(cfgLines.length, 1, 'stdout must contain exactly one JSON line: ' + cfgRun.stdout);
  const cfgObj = JSON.parse(cfgLines[0]);
  assert.strictEqual(cfgObj.ok, true);
  assert.strictEqual(cfgObj.isError, false);
  assert.strictEqual(JSON.parse(cfgObj.content[0].text).value, 'delegate');

  // 2) Conv search with a runtime-built fake token comes back masked through `keyflip mcp call`
  const fakeToken = ['sk', 'ant', 'api03', 'FakeDelegatedTok0123456789abcdefghij'].join('-');
  seedTokenConvFixture(ctx, fakeToken);
  const idxRun = spawnSync(process.execPath, [BIN, 'mcp', 'call'], {
    input: JSON.stringify({ tool: 'keyflip_conv_index', arguments: { confirm: true, embed: false } }) + '\n',
    encoding: 'utf8',
    env: env,
    timeout: 20000 * slow(),
  });
  assert.strictEqual(idxRun.status, 0, idxRun.stderr);
  assert.strictEqual(JSON.parse(idxRun.stdout.trim()).ok, true);

  const searchRun = spawnSync(process.execPath, [BIN, 'mcp', 'call'], {
    input: JSON.stringify({
      tool: 'keyflip_conv_search',
      arguments: { query: 'delegation-token-probe', mode: 'lexical' },
    }) + '\n',
    encoding: 'utf8',
    env: env,
    timeout: 20000 * slow(),
  });
  assert.strictEqual(searchRun.status, 0, searchRun.stderr);
  const searchLines = searchRun.stdout.trim().split('\n');
  assert.strictEqual(searchLines.length, 1, 'stdout must contain exactly one JSON line');
  assert.strictEqual(searchRun.stdout.indexOf(fakeToken), -1, 'fake token must be masked by child');
  const searchObj = JSON.parse(searchLines[0]);
  assert.strictEqual(searchObj.ok, true);
  assert.strictEqual(searchObj.isError, false);
  const payload = JSON.parse(searchObj.content[0].text);
  assert.ok(payload.count >= 1);
  assert.match(payload.hits[0].snippet, /\[REDACTED/);
});

test('real e2e: stale server delegates to real bin/keyflip.js mcp call without spawn injection', async function (t) {
  const ctx = makeCtx();
  t.after(function () {
    fs.rmSync(ctx.home, { recursive: true, force: true });
  });
  fileBackendWithoutKeychain(ctx.home);
  const fakeToken = ['sk', 'ant', 'api03', 'RealParentDelegate0123456789abcdefgh'].join('-');
  seedTokenConvFixture(ctx, fakeToken);

  const env = Object.assign({}, homeEnv(ctx.home), { KEYFLIP_TEST_OFFLINE: '1' });
  const now = Date.UTC(2026, 11, 11, 11, 30, 0);
  const staleTracker = {
    rootDir: _mcpstale.DEFAULT_PACKAGE_ROOT,
    startedAt: new Date(now).toISOString(),
    check: function () {
      return {
        stale: true,
        startedAt: new Date(now).toISOString(),
        staleSince: new Date(now + 31000).toISOString(),
        checked: true,
      };
    },
    status: function () {
      return {
        startedAt: new Date(now).toISOString(),
        stale: true,
        staleSince: new Date(now + 31000).toISOString(),
      };
    },
    _delegated: 0,
    recordDelegation: function () {
      this._delegated += 1;
      return this._delegated;
    },
  };

  await _mcp.handle(ctx, toolCall(1, 'keyflip_conv_index', { confirm: true, embed: false }), {
    staleTracker: staleTracker,
    env: env,
    delegateTimeoutMs: 20000 * slow(),
  });
  const searchRes = await _mcp.handle(
    ctx,
    toolCall(2, 'keyflip_conv_search', { query: 'delegation-token-probe', mode: 'lexical' }),
    {
      staleTracker: staleTracker,
      env: env,
      delegateTimeoutMs: 20000 * slow(),
    },
  );
  assert.strictEqual(searchRes.result.isError, false);
  const bodyText = searchRes.result.content[0].text;
  assert.strictEqual(bodyText.indexOf(fakeToken), -1, 'token masked in real delegated call');
  assert.match(bodyText, /\[REDACTED/);

  const statusRes = await _mcp.handle(ctx, toolCall(3, 'keyflip_status', {}), {
    staleTracker: staleTracker,
    env: env,
    delegateTimeoutMs: 20000 * slow(),
  });
  assert.strictEqual(statusRes.result.isError, false);
  assert.strictEqual(statusRes.result.structuredContent.mcpServer.stale, true);
  assert.strictEqual(statusRes.result.structuredContent.mcpServer.delegated, 3);
});

test('KEYFLIP_MCP_CHILD=1 disables stale check and delegation', async function (t) {
  const tree = makeFakePackageTree(t);
  const ctx = makeCtx();
  t.after(function () {
    fs.rmSync(ctx.home, { recursive: true, force: true });
  });
  const st = makeStaleTracker(t, tree, Date.UTC(2026, 11, 11, 12, 0, 0));
  const fake = makeFakeSpawn(function () {
    assert.fail('child process must never delegate again');
  });
  const prev = process.env.KEYFLIP_MCP_CHILD;
  process.env.KEYFLIP_MCP_CHILD = '1';
  t.after(function () {
    if (prev === undefined) delete process.env.KEYFLIP_MCP_CHILD;
    else process.env.KEYFLIP_MCP_CHILD = prev;
  });

  const res = await _mcp.handle(ctx, toolCall(1, 'keyflip_list', {}), {
    staleTracker: st.tracker,
    spawn: fake.spawn,
  });
  assert.strictEqual(res.result.isError, false);
  assert.strictEqual(fake.calls.length, 0);
});

test('config validation for mcp.staleDelegateTimeoutSec and help text for mcp call', function (t) {
  const ctx = makeCtx();
  t.after(function () {
    fs.rmSync(ctx.home, { recursive: true, force: true });
  });

  assert.strictEqual(_config.get(ctx, 'mcp.staleDelegateTimeoutSec'), 120);
  const desc = _config.describe()['mcp.staleDelegateTimeoutSec'];
  assert.strictEqual(desc.type, 'int');
  assert.strictEqual(desc.default, 120);
  assert.strictEqual(desc.min, 5);
  assert.strictEqual(desc.max, 900);

  [5, 120, 900].forEach(function (v) {
    assert.strictEqual(_config.set(ctx, 'mcp.staleDelegateTimeoutSec', v), v);
    assert.strictEqual(_config.get(ctx, 'mcp.staleDelegateTimeoutSec'), v);
  });

  [4, 901, 0, -1, 10.5, 'abc'].forEach(function (bad) {
    assert.throws(function () {
      _config.set(ctx, 'mcp.staleDelegateTimeoutSec', bad);
    });
  });

  const env = homeEnv(ctx.home);
  const badCli = spawnSync(process.execPath, [BIN, 'config', 'set', 'mcp.staleDelegateTimeoutSec', '4'], {
    encoding: 'utf8',
    env: env,
    timeout: 10000 * slow(),
  });
  assert.notStrictEqual(badCli.status, 0);

  const mainHelp = spawnSync(process.execPath, [BIN, '--help'], {
    encoding: 'utf8',
    env: env,
    timeout: 10000 * slow(),
  });
  assert.strictEqual(mainHelp.status, 0);
  assert.strictEqual(mainHelp.stdout.indexOf('mcp call'), -1, 'main help must not list hidden mcp call');

  const mcpHelp = spawnSync(process.execPath, [BIN, 'mcp', '--help'], {
    encoding: 'utf8',
    env: env,
    timeout: 10000 * slow(),
  });
  assert.strictEqual(mcpHelp.status, 0);
  assert.match(mcpHelp.stdout, /\bcall\b/);

  const mcpSetup = spawnSync(process.execPath, [BIN, 'mcp', '--setup'], {
    encoding: 'utf8',
    env: env,
    timeout: 10000 * slow(),
  });
  assert.strictEqual(mcpSetup.status, 0);
  assert.match(mcpSetup.stdout, /delegate\|refuse\|warn\|off \(default delegate/);
});
