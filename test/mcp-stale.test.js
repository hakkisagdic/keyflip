// Stale-code detection and conv-tool refusal for `keyflip mcp` (FAB-3829).
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { PassThrough } from 'stream';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import * as _mcp from '../src/mcp.js';
import * as _mcpstale from '../src/mcpstale.js';
import * as _config from '../src/config.js';
import { makeCtx, homeEnv, slow } from './helpers.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const BIN = path.join(__dirname, '..', 'bin', 'keyflip.js');

function makeFakePackageTree(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'keyflip-mcp-stale-tree-'));
  t.after(function () {
    fs.rmSync(root, { recursive: true, force: true });
  });
  fs.mkdirSync(path.join(root, 'src', 'cmd'), { recursive: true });
  fs.mkdirSync(path.join(root, 'bin'), { recursive: true });
  const files = {
    mcp: path.join(root, 'src', 'mcp.js'),
    cfg: path.join(root, 'src', 'config.js'),
    cmd: path.join(root, 'src', 'cmd', 'conv.js'),
    bin: path.join(root, 'bin', 'keyflip.js'),
  };
  fs.writeFileSync(files.mcp, '// mcp\n', 'utf8');
  fs.writeFileSync(files.cfg, '// cfg\n', 'utf8');
  fs.writeFileSync(files.cmd, '// cmd\n', 'utf8');
  fs.writeFileSync(files.bin, '// bin\n', 'utf8');
  return { root: root, files: files, fileCount: Object.keys(files).length };
}

function makeCountingFs() {
  const counts = { statSync: 0, readdirSync: 0 };
  const api = {
    readdirSync: function (dir, opts) {
      counts.readdirSync += 1;
      return fs.readdirSync(dir, opts);
    },
    statSync: function (p) {
      counts.statSync += 1;
      return fs.statSync(p);
    },
  };
  return { fs: api, counts: counts };
}

function seedConvFixture(ctx) {
  const projDir = path.join(ctx.claudeDir, 'projects', '-work-proj');
  fs.mkdirSync(projDir, { recursive: true });
  const lines = [
    JSON.stringify({
      type: 'user',
      timestamp: '2026-01-01T10:00:00.000Z',
      cwd: '/work/proj',
      message: { role: 'user', content: 'Check the staleness migration plan' },
    }),
    JSON.stringify({
      type: 'assistant',
      timestamp: '2026-01-01T10:01:00.000Z',
      cwd: '/work/proj',
      message: { role: 'assistant', content: 'Run a dry check before applying the migration.' },
    }),
  ];
  fs.writeFileSync(path.join(projDir, 'sess-stale-1.jsonl'), lines.join('\n') + '\n', 'utf8');
}

function toolCall(id, name, args) {
  return { jsonrpc: '2.0', id: id, method: 'tools/call', params: { name: name, arguments: args || {} } };
}

function expectedNotice(startedAt) {
  return (
    'keyflip MCP server runs older code than the installed keyflip (code changed after this server started at ' +
    startedAt +
    '). Ask the user to reconnect the keyflip MCP server; until then use the keyflip CLI.'
  );
}

test('fresh server: tool results carry no notice and keyflip_status reports mcpServer', async function (t) {
  const tree = makeFakePackageTree(t);
  const ctx = makeCtx();
  t.after(function () {
    fs.rmSync(ctx.home, { recursive: true, force: true });
  });
  seedConvFixture(ctx);

  let now = Date.UTC(2026, 11, 11, 8, 0, 0);
  const tracker = _mcpstale.createTracker({
    rootDir: tree.root,
    nowMs: function () {
      return now;
    },
    intervalMs: 30000,
  });

  const idxRes = await _mcp.handle(ctx, toolCall(1, 'keyflip_conv_index', { confirm: true }), {
    staleTracker: tracker,
  });
  assert.strictEqual(idxRes.result.isError, false);

  const statusRes = await _mcp.handle(ctx, toolCall(2, 'keyflip_status'), { staleTracker: tracker });
  assert.strictEqual(statusRes.result.isError, false);
  assert.strictEqual(statusRes.result.content.length, 1);
  assert.deepStrictEqual(JSON.parse(statusRes.result.content[0].text), statusRes.result.structuredContent);
  assert.deepStrictEqual(statusRes.result.structuredContent.mcpServer, {
    startedAt: '2026-12-11T08:00:00.000Z',
    stale: false,
    staleSince: null,
  });

  const searchRes = await _mcp.handle(
    ctx,
    toolCall(3, 'keyflip_conv_search', { query: 'migration', mode: 'lexical' }),
    {
      staleTracker: tracker,
    },
  );
  assert.strictEqual(searchRes.result.isError, false);
  assert.strictEqual(searchRes.result.content.length, 1);
  assert.ok(searchRes.result.structuredContent.count >= 1);
});

test('stale server after touching mtime and advancing clock past 30 s: notice on all tools, conv tools refused, sticky', async function (t) {
  const tree = makeFakePackageTree(t);
  const ctx = makeCtx();
  t.after(function () {
    fs.rmSync(ctx.home, { recursive: true, force: true });
  });
  seedConvFixture(ctx);
  _config.set(ctx, 'mcp.staleCode', 'refuse');

  let now = Date.UTC(2026, 11, 11, 8, 0, 0);
  const tracker = _mcpstale.createTracker({
    rootDir: tree.root,
    nowMs: function () {
      return now;
    },
    intervalMs: 30000,
  });

  const origStat = fs.statSync(tree.files.mcp);
  const newSec = origStat.mtimeMs / 1000 + 5;
  fs.utimesSync(tree.files.mcp, newSec, newSec);
  now += 31000;

  const listRes = await _mcp.handle(ctx, toolCall(1, 'keyflip_list'), { staleTracker: tracker });
  assert.strictEqual(listRes.result.isError, false);
  assert.strictEqual(listRes.result.content.length, 2);
  const notice = expectedNotice('2026-12-11T08:00:00.000Z');
  assert.strictEqual(listRes.result.content[0].text, notice);
  assert.strictEqual(notice.indexOf('\n'), -1, 'notice must be single-line');
  assert.strictEqual(notice.indexOf(tree.root), -1, 'notice must not leak filesystem paths');
  assert.deepStrictEqual(JSON.parse(listRes.result.content[1].text), listRes.result.structuredContent);

  const statusRes = await _mcp.handle(ctx, toolCall(2, 'keyflip_status'), { staleTracker: tracker });
  assert.strictEqual(statusRes.result.isError, false);
  assert.strictEqual(statusRes.result.content.length, 2);
  assert.strictEqual(statusRes.result.content[0].text, notice);
  assert.deepStrictEqual(statusRes.result.structuredContent.mcpServer, {
    startedAt: '2026-12-11T08:00:00.000Z',
    stale: true,
    staleSince: '2026-12-11T08:00:31.000Z',
  });

  const convTools = [
    ['keyflip_conv_search', { query: 'migration', mode: 'lexical' }],
    ['keyflip_conv_show', { id: 'sess-stale-1' }],
    ['keyflip_conv_context', { query: 'migration', mode: 'lexical' }],
    ['keyflip_conv_export', { id: 'sess-stale-1', confirm: true }],
    ['keyflip_conv_writes', { action: 'paths' }],
    ['keyflip_sessions', {}],
    ['keyflip_sessions_export', { id: 'sess-stale-1' }],
    ['keyflip_foreign_export', { path: '/nonexistent' }],
    ['keyflip_chat', {}],
    ['keyflip_threads', {}],
    ['keyflip_thread_mirror', { slug: 'x', confirm: true }],
    ['keyflip_recall', { query: 'migration' }],
    ['keyflip_memory', {}],
  ];
  for (let i = 0; i < convTools.length; i++) {
    const pair = convTools[i];
    const r = await _mcp.handle(ctx, toolCall(10 + i, pair[0], pair[1]), { staleTracker: tracker });
    assert.strictEqual(r.result.isError, true, pair[0] + ' must be refused when stale');
    assert.deepStrictEqual(r.result.content, [{ type: 'text', text: notice }], pair[0] + ' must carry notice');
    assert.strictEqual(r.result.structuredContent, undefined, pair[0] + ' must not return structuredContent');
  }

  // Restore original mtime and advance clock again: staleness must stick for the process lifetime.
  fs.utimesSync(tree.files.mcp, origStat.atime, origStat.mtime);
  now += 60000;
  const stickyStatus = await _mcp.handle(ctx, toolCall(99, 'keyflip_status'), { staleTracker: tracker });
  assert.strictEqual(stickyStatus.result.content[0].text, notice);
  assert.deepStrictEqual(stickyStatus.result.structuredContent.mcpServer, {
    startedAt: '2026-12-11T08:00:00.000Z',
    stale: true,
    staleSince: '2026-12-11T08:00:31.000Z',
  });
  const stickyConv = await _mcp.handle(ctx, toolCall(100, 'keyflip_conv_search', { query: 'migration' }), {
    staleTracker: tracker,
  });
  assert.strictEqual(stickyConv.result.isError, true);
});

test('30 s throttle: no re-fingerprint stat calls happen before 30 s has elapsed', async function (t) {
  const tree = makeFakePackageTree(t);
  const counting = makeCountingFs();
  const ctx = makeCtx();
  t.after(function () {
    fs.rmSync(ctx.home, { recursive: true, force: true });
  });

  let now = Date.UTC(2026, 11, 11, 9, 0, 0);
  const tracker = _mcpstale.createTracker({
    rootDir: tree.root,
    nowMs: function () {
      return now;
    },
    intervalMs: 30000,
    fs: counting.fs,
  });

  assert.strictEqual(counting.counts.statSync, tree.fileCount, 'initial fingerprint stats every file once');

  await _mcp.handle(ctx, toolCall(1, 'keyflip_list'), { staleTracker: tracker });
  now += 10000;
  await _mcp.handle(ctx, toolCall(2, 'keyflip_list'), { staleTracker: tracker });
  now += 19999; // 29,999 ms elapsed
  await _mcp.handle(ctx, toolCall(3, 'keyflip_list'), { staleTracker: tracker });
  assert.strictEqual(counting.counts.statSync, tree.fileCount, 'no stat calls within 30 s window');

  now += 1; // 30,000 ms elapsed
  await _mcp.handle(ctx, toolCall(4, 'keyflip_list'), { staleTracker: tracker });
  assert.strictEqual(counting.counts.statSync, tree.fileCount * 2, 're-fingerprints once at 30 s');

  now += 29999;
  await _mcp.handle(ctx, toolCall(5, 'keyflip_list'), { staleTracker: tracker });
  assert.strictEqual(counting.counts.statSync, tree.fileCount * 2, 'throttled again until next 30 s');
});

test('mcp.staleCode = warn: conv tools run and carry the notice', async function (t) {
  const tree = makeFakePackageTree(t);
  const ctx = makeCtx();
  t.after(function () {
    fs.rmSync(ctx.home, { recursive: true, force: true });
  });
  seedConvFixture(ctx);
  _config.set(ctx, 'mcp.staleCode', 'warn');

  let now = Date.UTC(2026, 11, 11, 10, 0, 0);
  const tracker = _mcpstale.createTracker({
    rootDir: tree.root,
    nowMs: function () {
      return now;
    },
    intervalMs: 30000,
  });

  await _mcp.handle(ctx, toolCall(1, 'keyflip_conv_index', { confirm: true }), { staleTracker: tracker });

  const st = fs.statSync(tree.files.bin);
  fs.utimesSync(tree.files.bin, st.mtimeMs / 1000 + 3, st.mtimeMs / 1000 + 3);
  now += 35000;

  const res = await _mcp.handle(ctx, toolCall(2, 'keyflip_conv_search', { query: 'migration', mode: 'lexical' }), {
    staleTracker: tracker,
  });
  assert.strictEqual(res.result.isError, false);
  assert.strictEqual(res.result.content.length, 2);
  assert.strictEqual(res.result.content[0].text, expectedNotice('2026-12-11T10:00:00.000Z'));
  assert.ok(res.result.structuredContent.count >= 1);
  assert.deepStrictEqual(JSON.parse(res.result.content[1].text), res.result.structuredContent);
});

test('mcp.staleCode = off: serve() performs zero stat calls and emits no notice', async function (t) {
  const tree = makeFakePackageTree(t);
  const counting = makeCountingFs();
  const ctx = makeCtx();
  t.after(function () {
    fs.rmSync(ctx.home, { recursive: true, force: true });
  });
  _config.set(ctx, 'mcp.staleCode', 'off');

  let now = Date.UTC(2026, 11, 11, 11, 0, 0);
  const input = new PassThrough();
  const output = new PassThrough();
  const responses = new Map();
  let buf = '';
  output.on('data', function (chunk) {
    buf += chunk.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined) responses.set(msg.id, msg);
    }
  });

  const serverDone = _mcp.serve(ctx, {
    input: input,
    output: output,
    codeRoot: tree.root,
    nowMs: function () {
      return now;
    },
    staleIntervalMs: 30000,
    fs: counting.fs,
  });

  assert.strictEqual(counting.counts.statSync, 0, 'startup must not stat when mcp.staleCode=off');

  const st = fs.statSync(tree.files.cfg);
  fs.utimesSync(tree.files.cfg, st.mtimeMs / 1000 + 10, st.mtimeMs / 1000 + 10);
  now += 120000;

  input.write(JSON.stringify(toolCall(1, 'keyflip_status')) + '\n');
  input.write(JSON.stringify(toolCall(2, 'keyflip_sessions')) + '\n');
  input.end();

  await Promise.race([
    serverDone,
    new Promise(function (_, reject) {
      setTimeout(function () {
        reject(new Error('serve() did not finish in time'));
      }, 5000 * slow()).unref();
    }),
  ]);

  assert.strictEqual(counting.counts.statSync, 0, 'tools/call must not stat when mcp.staleCode=off');
  const statusMsg = responses.get(1);
  const sessionsMsg = responses.get(2);
  assert.strictEqual(statusMsg.result.isError, false);
  assert.strictEqual(statusMsg.result.content.length, 1);
  assert.strictEqual(statusMsg.result.structuredContent.mcpServer.stale, false);
  assert.strictEqual(statusMsg.result.structuredContent.mcpServer.staleSince, null);
  assert.strictEqual(sessionsMsg.result.isError, false);
  assert.strictEqual(sessionsMsg.result.content.length, 1);
});

test('mcp.staleCode config validation rejects invalid values via API and CLI', function (t) {
  const ctx = makeCtx();
  t.after(function () {
    fs.rmSync(ctx.home, { recursive: true, force: true });
  });

  assert.strictEqual(_config.get(ctx, 'mcp.staleCode'), 'delegate');
  const desc = _config.describe()['mcp.staleCode'];
  assert.strictEqual(desc.type, 'enum');
  assert.deepStrictEqual(desc.values, ['delegate', 'refuse', 'warn', 'off']);
  assert.strictEqual(desc.default, 'delegate');
  assert.ok(typeof desc.help === 'string' && desc.help.length > 0);

  ['delegate', 'refuse', 'warn', 'off'].forEach(function (v) {
    assert.strictEqual(_config.set(ctx, 'mcp.staleCode', v), v);
    assert.strictEqual(_config.get(ctx, 'mcp.staleCode'), v);
  });

  ['bogus', 'true', '', 'WARN', 'always'].forEach(function (bad) {
    assert.throws(function () {
      _config.set(ctx, 'mcp.staleCode', bad);
    }, /must be one of: delegate, refuse, warn, off/);
  });

  const badCli = spawnSync(process.execPath, [BIN, 'config', 'set', 'mcp.staleCode', 'bogus'], {
    encoding: 'utf8',
    env: homeEnv(ctx.home),
    timeout: 10000 * slow(),
  });
  assert.notStrictEqual(badCli.status, 0);
  assert.match((badCli.stderr || '') + (badCli.stdout || ''), /must be one of: delegate, refuse, warn, off/);
});

test('mcp.serve() end-to-end detects code change on temp root and refuses conv tools', async function (t) {
  const tree = makeFakePackageTree(t);
  const ctx = makeCtx();
  t.after(function () {
    fs.rmSync(ctx.home, { recursive: true, force: true });
  });
  seedConvFixture(ctx);
  _config.set(ctx, 'mcp.staleCode', 'refuse');

  let now = Date.UTC(2026, 11, 11, 12, 0, 0);
  const input = new PassThrough();
  const output = new PassThrough();
  const waiters = new Map();
  let buf = '';
  output.on('data', function (chunk) {
    buf += chunk.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && waiters.has(msg.id)) {
        waiters.get(msg.id)(msg);
        waiters.delete(msg.id);
      }
    }
  });

  function sendReq(id, name, args) {
    return new Promise(function (resolve, reject) {
      const timer = setTimeout(function () {
        waiters.delete(id);
        reject(new Error('timeout waiting for request ' + id));
      }, 5000 * slow());
      waiters.set(id, function (msg) {
        clearTimeout(timer);
        resolve(msg);
      });
      input.write(JSON.stringify(toolCall(id, name, args)) + '\n');
    });
  }

  const serverDone = _mcp.serve(ctx, {
    input: input,
    output: output,
    codeRoot: tree.root,
    nowMs: function () {
      return now;
    },
    staleIntervalMs: 30000,
  });

  const freshStatus = await sendReq(1, 'keyflip_status', {});
  assert.strictEqual(freshStatus.result.structuredContent.mcpServer.stale, false);
  assert.strictEqual(freshStatus.result.content.length, 1);

  const st = fs.statSync(tree.files.cmd);
  fs.utimesSync(tree.files.cmd, st.mtimeMs / 1000 + 2, st.mtimeMs / 1000 + 2);
  now += 30000;

  const staleStatus = await sendReq(2, 'keyflip_status', {});
  assert.strictEqual(staleStatus.result.isError, false);
  assert.strictEqual(staleStatus.result.content.length, 2);
  assert.strictEqual(staleStatus.result.content[0].text, expectedNotice('2026-12-11T12:00:00.000Z'));
  assert.strictEqual(staleStatus.result.structuredContent.mcpServer.stale, true);
  assert.strictEqual(staleStatus.result.structuredContent.mcpServer.staleSince, '2026-12-11T12:00:30.000Z');

  const refusedConv = await sendReq(3, 'keyflip_conv_search', { query: 'migration' });
  assert.strictEqual(refusedConv.result.isError, true);
  assert.deepStrictEqual(refusedConv.result.content, [
    { type: 'text', text: expectedNotice('2026-12-11T12:00:00.000Z') },
  ]);

  input.end();
  await serverDone;
});
