// FAB-3646: mask secrets and configurable personal data in every text sent to an embedding
// endpoint, refuse dirty inputs on non-loopback endpoints, re-scrub older raw rows before
// --embed-raw, and provide counts-only --audit-embed-input (CLI + MCP).
// Every secret-shaped fixture is constructed at runtime so gitleaks finds nothing in this file.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import http from 'http';
import path from 'path';
import crypto from 'crypto';
import cp from 'child_process';
import { fileURLToPath } from 'url';
import { makeCtx, slow } from './helpers.js';
import * as config from '../src/config.js';
import * as convindex from '../src/convindex.js';
import * as embed from '../src/embed.js';
import * as pii from '../src/pii.js';
import * as secretscan from '../src/secretscan.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const BIN = path.join(__dirname, '..', 'bin', 'keyflip.js');
const DIM = 8;

function makeSecretToken() {
  return 'sk-' + 'ant-api03-' + 'AbCdEf1234567890'.repeat(2);
}

function makeGithubToken() {
  return 'gh' + 'p_' + 'AbCd1234EfGh5678IjKl9012MnOp3456QrSt';
}

function makeJwtToken() {
  return 'eyJ' + 'hbGciOiJIUzI1NiJ9.' + 'eyJzdWIiOiIxMjM0NTY3ODkwIn0.' + 'SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
}

function makeEmail() {
  return 'ada.lovelace' + '@' + 'example.test';
}

function makePhone() {
  return '+90 532 ' + '456 78 90';
}

function makeCtxIsolated(t) {
  const ctx = makeCtx();
  ctx.env = {};
  if (t) t.after(() => fs.rmSync(ctx.home, { recursive: true, force: true }));
  return ctx;
}

function writeClaude(ctx, id, rows) {
  const dir = path.join(ctx.home, '.claude', 'projects', '-work-embedmask');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, id + '.jsonl');
  fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  return file;
}

function vectorOf(text) {
  const h = crypto.createHash('sha256').update(String(text)).digest();
  const out = [];
  for (let i = 0; i < DIM; i++) out.push((h[i] - 128) / 97);
  return out;
}

function makeStubPost(seen) {
  return async function (url, body) {
    seen.push({ url: url, input: body.input.slice() });
    return { model: body.model, embeddings: body.input.map(vectorOf) };
  };
}

function cliEnv(ctx, extraEnv) {
  const env = Object.assign(
    {},
    process.env,
    {
      HOME: ctx.home,
      USERPROFILE: ctx.home,
      XDG_CONFIG_HOME: path.join(ctx.home, '.config'),
      KEYFLIP_CONFIG_DIR: ctx.configDir,
      KEYFLIP_DIR: ctx.configDir,
      KEYFLIP_VCS: 'off',
    },
    extraEnv || {},
  );
  delete env.KEYFLIP_EMBED_URL;
  delete env.KEYFLIP_EMBED_MODEL;
  return env;
}

function runCli(ctx, args, extraEnv) {
  return cp.spawnSync(process.execPath, [BIN].concat(args), {
    env: cliEnv(ctx, extraEnv),
    encoding: 'utf8',
    timeout: 15000 * slow(),
  });
}

function runCliAsync(ctx, args, extraEnv) {
  return new Promise((resolve, reject) => {
    const child = cp.spawn(process.execPath, [BIN].concat(args), {
      env: cliEnv(ctx, extraEnv),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try {
        child.kill('SIGTERM');
      } catch {
        /* ignore */
      }
      reject(new Error('CLI timed out'));
    }, 15000 * slow());
    child.stdout.on('data', (d) => (stdout += d.toString('utf8')));
    child.stderr.on('data', (d) => (stderr += d.toString('utf8')));
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (status) => {
      clearTimeout(timer);
      resolve({ status: status, stdout: stdout, stderr: stderr });
    });
  });
}

async function mcpSession(ctx, calls, extraEnv) {
  const env = Object.assign(
    {},
    process.env,
    {
      HOME: ctx.home,
      USERPROFILE: ctx.home,
      XDG_CONFIG_HOME: path.join(ctx.home, '.config'),
      KEYFLIP_CONFIG_DIR: ctx.configDir,
      KEYFLIP_DIR: ctx.configDir,
      KEYFLIP_VCS: 'off',
    },
    extraEnv || {},
  );
  delete env.KEYFLIP_EMBED_URL;
  delete env.KEYFLIP_EMBED_MODEL;
  const child = cp.spawn(process.execPath, [BIN, 'mcp'], { env: env, stdio: ['pipe', 'pipe', 'pipe'] });
  const lines = [];
  let buf = '';
  const done = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      try {
        child.kill('SIGTERM');
      } catch {
        /* ignore */
      }
      reject(new Error('MCP session timed out'));
    }, 15000 * slow());
    child.stdout.on('data', (d) => {
      buf += d.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) lines.push(JSON.parse(line));
      }
      if (lines.length >= calls.length + 1) child.stdin.end();
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', () => {
      clearTimeout(timer);
      resolve();
    });
  });
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'initialize', params: {} }) + '\n');
  for (const c of calls) child.stdin.write(JSON.stringify(c) + '\n');
  await done;
  return lines;
}

test('FAB-3646 config schema defaults and validation for conv.embedMaskPii / conv.embedPiiCategories / conv.piiCustom', function (t) {
  const ctx = makeCtxIsolated(t);
  assert.strictEqual(config.get(ctx, 'conv.embedMaskPii'), 'auto');
  assert.strictEqual(config.get(ctx, 'conv.embedPiiCategories'), pii.DEFAULT_CATEGORIES.concat(['address']).join(','));
  assert.strictEqual(config.get(ctx, 'conv.piiCustom'), '');

  assert.strictEqual(config.set(ctx, 'conv.embedMaskPii', 'on'), 'on');
  assert.strictEqual(config.set(ctx, 'conv.embedMaskPii', 'off'), 'off');
  assert.strictEqual(config.set(ctx, 'conv.embedMaskPii', 'auto'), 'auto');
  assert.throws(() => config.set(ctx, 'conv.embedMaskPii', 'maybe'), /must be one of: auto, on, off/);

  assert.strictEqual(config.set(ctx, 'conv.embedPiiCategories', 'email,phone'), 'email,phone');
  assert.strictEqual(config.set(ctx, 'conv.piiCustom', 'Ali, Acme Corp'), 'Ali, Acme Corp');
});

test('FAB-3646 embedInput: loopback masks secrets (keeps prose 40-hex & email), non-loopback masks both with stable markers', async function (t) {
  const ctx = makeCtxIsolated(t);
  const secret = makeSecretToken();
  const jwt = makeJwtToken();
  const email = makeEmail();
  const phone = makePhone();
  const sha40 = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
  const rawText = [
    'Commit ' + sha40 + ' tested with token ' + secret + ' and jwt ' + jwt,
    'Reach ' + email + ' or ' + phone + ' at 123 Main Street',
  ].join('\n');

  const localRes = convindex.embedInput(rawText, { remote: false }, { ctx: ctx });
  assert.strictEqual(localRes.clean, true);
  assert.strictEqual(localRes.masked.secret, 2);
  assert.strictEqual(localRes.masked.email, undefined);
  assert.ok(!localRes.text.includes(secret));
  assert.ok(!localRes.text.includes(jwt));
  assert.ok(localRes.text.includes(sha40), 'prose 40-hex SHA should survive');
  assert.ok(localRes.text.includes(email), 'loopback keeps email');
  assert.ok(localRes.text.includes(phone), 'loopback keeps phone');

  const remoteRes = convindex.embedInput(rawText, { remote: true }, { ctx: ctx });
  assert.strictEqual(remoteRes.clean, true);
  assert.strictEqual(remoteRes.masked.secret, 2);
  assert.strictEqual(remoteRes.masked.email, 1);
  assert.strictEqual(remoteRes.masked.phone, 1);
  assert.strictEqual(remoteRes.masked.address, 1);
  assert.ok(!remoteRes.text.includes(secret));
  assert.ok(!remoteRes.text.includes(jwt));
  assert.ok(!remoteRes.text.includes(email));
  assert.ok(!remoteRes.text.includes(phone));
  assert.ok(remoteRes.text.includes('[EMAIL]'));
  assert.ok(remoteRes.text.includes('[PHONE]'));
  assert.ok(remoteRes.text.includes('[ADDRESS]'));
  assert.ok(remoteRes.text.includes(sha40));

  // Verify end-to-end build() sends the right payloads and preserves email in main-layer chunk files on disk.
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d.toString('utf8')));
    req.on('end', () => {
      const parsed = JSON.parse(body);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ model: parsed.model, embeddings: parsed.input.map(vectorOf) }));
    });
  });
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  t.after(() => srv.close());
  const localUrl = 'http://127.0.0.1:' + srv.address().port + '/api/embed';

  writeClaude(ctx, 'sess-embed-loop', [
    {
      type: 'user',
      timestamp: '2026-12-01T10:00:00.000Z',
      cwd: '/work/proj',
      message: { role: 'user', content: 'Send logs to ' + email + ' using ' + secret },
    },
  ]);

  const localCalls = [];
  const postCapture = async (url, body) => {
    localCalls.push(body.input.slice());
    return new Promise((resolve, reject) => {
      const u = new URL(url);
      const req = http.request(
        {
          hostname: u.hostname,
          port: u.port,
          path: u.pathname,
          method: 'POST',
          headers: { 'content-type': 'application/json' },
        },
        (res) => {
          let b = '';
          res.on('data', (d) => (b += d.toString('utf8')));
          res.on('end', () => resolve(JSON.parse(b)));
        },
      );
      req.on('error', reject);
      req.end(JSON.stringify(body));
    });
  };

  config.set(ctx, 'conv.embedUrl', localUrl);
  const localBuild = await convindex.build(ctx, { embed: true, embedPauseMs: 0, post: postCapture });
  assert.strictEqual(localBuild.ok, true);
  assert.strictEqual(localBuild.embedded, 1);
  assert.ok(localCalls.length > 0);
  const localSent = localCalls.flat().join('\n');
  assert.ok(!localSent.includes(secret));
  assert.ok(localSent.includes(email));

  // Main-layer chunk file on disk keeps the email searchable.
  const chunkFile = convindex.chunkPath(ctx, 'claude:local:sess-embed-loop');
  const diskChunkText = convindex
    .readChunks(chunkFile)
    .map((c) => c.text)
    .join('\n');
  assert.ok(diskChunkText.includes(email), 'main-layer chunk on disk must keep email searchable');

  // Now switch to a non-loopback endpoint: both secret and email are masked in the outbound payload,
  // while the stored chunk file on disk still keeps the email.
  const remoteCalls = [];
  config.set(ctx, 'conv.embedUrl', 'https://embed.remote.example/api/embed');
  const remoteBuild = await convindex.build(ctx, {
    embed: true,
    embedPauseMs: 0,
    post: makeStubPost(remoteCalls),
  });
  assert.strictEqual(remoteBuild.ok, true);
  assert.strictEqual(remoteBuild.embedded, 1);
  const remoteSent = remoteCalls.flatMap((c) => c.input).join('\n');
  assert.ok(!remoteSent.includes(secret));
  assert.ok(!remoteSent.includes(email));
  assert.ok(remoteSent.includes('[EMAIL]'));
  const diskChunkAfter = convindex
    .readChunks(chunkFile)
    .map((c) => c.text)
    .join('\n');
  assert.ok(diskChunkAfter.includes(email));
});

test('FAB-3646 conv.piiCustom masks listed names whole-word and case-insensitively', function (t) {
  const ctx = makeCtxIsolated(t);
  config.set(ctx, 'conv.piiCustom', 'Ali, Sağdıç, Acme Corp');
  const sample = 'Ali met ali and ALI and Sağdıç at acme corp; Alice, caliber, Sağdıçlar, and AcmeCorp stayed.';
  const res = convindex.embedInput(sample, { remote: true }, { ctx: ctx });
  assert.strictEqual(res.clean, true);
  assert.strictEqual(res.masked.custom, 5);
  assert.ok(!/\bAli\b/i.test(res.text));
  assert.ok(!/Sağdıç(?!lar)/.test(res.text));
  assert.ok(!/acme corp/i.test(res.text));
  assert.ok(res.text.includes('Alice'), 'Alice must not be matched by Ali');
  assert.ok(res.text.includes('caliber'), 'caliber must not be matched by Ali');
  assert.ok(res.text.includes('Sağdıçlar'), 'Sağdıçlar must not be matched by Sağdıç');
  assert.ok(res.text.includes('AcmeCorp'), 'AcmeCorp must not be matched by Acme Corp');
  assert.ok(res.text.includes('[CUSTOM]'));
});

test('FAB-3646 dirty input after masking is refused on remote spaces (counted, no vector) and embedded on loopback', async function (t) {
  const ctx = makeCtxIsolated(t);
  writeClaude(ctx, 'sess-dirty', [
    {
      type: 'user',
      timestamp: '2026-12-01T10:00:00.000Z',
      cwd: '/work/proj',
      message: { role: 'user', content: 'DIRTY_MARKER payload in this turn' },
    },
    {
      type: 'assistant',
      timestamp: '2026-12-01T10:00:01.000Z',
      message: {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Ack.' },
          { type: 'tool_use', id: 'toolu_dirty_1', name: 'Bash', input: { command: 'echo DIRTY_MARKER' } },
        ],
      },
    },
    {
      type: 'user',
      timestamp: '2026-12-01T10:00:02.000Z',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'toolu_dirty_1', content: 'ok clean output' }],
      },
    },
  ]);
  writeClaude(ctx, 'sess-clean', [
    {
      type: 'user',
      timestamp: '2026-12-01T11:00:00.000Z',
      cwd: '/work/proj',
      message: { role: 'user', content: 'Completely clean conversation turn' },
    },
  ]);

  const stubResidual = (text) => {
    if (String(text).includes('DIRTY_MARKER')) {
      return { clean: false, count: 1, byCategory: { secret: 1 } };
    }
    return { clean: true, count: 0, byCategory: {} };
  };

  // Remote main layer: dirty source is not sent and gets counted in embedRefused; clean source IS embedded.
  const remoteSeen = [];
  config.set(ctx, 'conv.embedUrl', 'https://remote.example/api/embed');
  const remoteMain = await convindex.build(ctx, {
    embed: true,
    embedPauseMs: 0,
    post: makeStubPost(remoteSeen),
    residualCheck: stubResidual,
  });
  assert.strictEqual(remoteMain.ok, true);
  assert.strictEqual(remoteMain.embedded, 1);
  assert.strictEqual(remoteMain.embedRefused.secret, 1);
  const remoteInputs = remoteSeen.flatMap((c) => c.input).join('\n');
  assert.ok(!remoteInputs.includes('DIRTY_MARKER'), 'dirty chunk must never be sent to remote');
  assert.ok(remoteInputs.includes('Completely clean conversation turn'));

  const remoteSpace = convindex.buildSpaceOf(ctx, {});
  const vecPathFor = (id) =>
    remoteMain.embedding.isLegacy
      ? convindex.vectorPath(ctx, id)
      : convindex.spaceVectorPath(ctx, remoteSpace.hash, id, 'f32');
  assert.strictEqual(fs.existsSync(vecPathFor('claude:local:sess-dirty')), false);
  assert.strictEqual(fs.existsSync(vecPathFor('claude:local:sess-clean')), true);

  // Remote raw layer: dirty raw chunk is not sent, counted in embedRefused, stays without a vector.
  const rawRemoteSeen = [];
  const rawRemote = await convindex.embedRaw(ctx, {
    duty: 100,
    embedPauseMs: 0,
    alongsideMain: true,
    sleep: async () => {},
    post: makeStubPost(rawRemoteSeen),
    residualCheck: stubResidual,
  });
  assert.strictEqual(rawRemote.ok, true);
  assert.strictEqual(rawRemote.embedRefused.secret, 1);
  assert.strictEqual(rawRemote.complete, false);
  const rawRemoteInputs = rawRemoteSeen.flatMap((c) => c.input).join('\n');
  assert.ok(!rawRemoteInputs.includes('DIRTY_MARKER'));
  const rawVecPathFor = (id) =>
    rawRemote.isLegacy
      ? convindex.rawVectorPath(convindex.rawCtx(ctx), id)
      : convindex.spaceVectorPath(convindex.rawCtx(ctx), remoteSpace.hash, id, 'f16');
  assert.strictEqual(fs.existsSync(rawVecPathFor('claude:local:sess-dirty')), false);

  // Loopback main and raw layers: same dirty chunk IS embedded as today.
  config.set(ctx, 'conv.embedUrl', 'http://127.0.0.1:11434/api/embed');
  const localMainSeen = [];
  const localMain = await convindex.build(ctx, {
    embed: true,
    embedPauseMs: 0,
    post: makeStubPost(localMainSeen),
    residualCheck: stubResidual,
  });
  assert.strictEqual(localMain.ok, true);
  assert.strictEqual(localMain.embedded, 2);
  assert.deepStrictEqual(localMain.embedRefused, {});
  assert.ok(
    localMainSeen
      .flatMap((c) => c.input)
      .join('\n')
      .includes('DIRTY_MARKER'),
  );

  const localRawSeen = [];
  const localRaw = await convindex.embedRaw(ctx, {
    duty: 100,
    embedPauseMs: 0,
    sleep: async () => {},
    post: makeStubPost(localRawSeen),
    residualCheck: stubResidual,
  });
  assert.strictEqual(localRaw.ok, true);
  assert.strictEqual(localRaw.complete, true);
  assert.deepStrictEqual(localRaw.embedRefused, {});
  assert.ok(
    localRawSeen
      .flatMap((c) => c.input)
      .join('\n')
      .includes('DIRTY_MARKER'),
  );
});

test('FAB-3646 raw row with older PATTERN_VERSION is re-scrubbed in place before --embed-raw embeds it', async function (t) {
  const ctx = makeCtxIsolated(t);
  const gh = makeGithubToken();
  const id = 'claude:local:sess-old-pat';
  writeClaude(ctx, 'sess-old-pat', [
    {
      type: 'user',
      timestamp: '2026-12-01T10:00:00.000Z',
      cwd: '/work/proj',
      message: { role: 'user', content: 'run tool check' },
    },
    {
      type: 'assistant',
      timestamp: '2026-12-01T10:00:01.000Z',
      message: {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Running.' },
          { type: 'tool_use', id: 'toolu_old_1', name: 'Bash', input: { command: 'echo hello' } },
        ],
      },
    },
    {
      type: 'user',
      timestamp: '2026-12-01T10:00:02.000Z',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'toolu_old_1', content: 'safe baseline output' }],
      },
    },
  ]);

  const b = await convindex.build(ctx, { embed: false });
  assert.strictEqual(b.ok, true);

  const rctx = convindex.rawCtx(ctx);
  const rawMetaPath = convindex.metaPath(rctx);
  const rawMetaBefore = JSON.parse(fs.readFileSync(rawMetaPath, 'utf8'));
  assert.strictEqual(rawMetaBefore.sources[id].patternVersion, secretscan.PATTERN_VERSION);

  // Simulate an older raw row written under PATTERN_VERSION - 1 containing a secret that slipped past older patterns.
  const cFile = convindex.chunkPath(rctx, id);
  const oldChunks = convindex.readChunks(cFile);
  assert.ok(oldChunks.length > 0);
  oldChunks[0].text = 'leaked token ' + gh + ' inside raw chunk';
  const injectedBody = oldChunks.map((c) => JSON.stringify(c)).join('\n') + '\n';
  fs.writeFileSync(cFile, injectedBody, { mode: 0o600 });

  rawMetaBefore.sources[id].patternVersion = secretscan.PATTERN_VERSION - 1;
  rawMetaBefore.sources[id].chunkBytes = Buffer.byteLength(injectedBody);
  rawMetaBefore.sources[id].bytes = Buffer.byteLength(injectedBody);
  rawMetaBefore.sources[id].hash = 'raw:' + oldChunks.length + ':' + Buffer.byteLength(injectedBody);
  fs.writeFileSync(rawMetaPath, JSON.stringify(rawMetaBefore, null, 2) + '\n', { mode: 0o600 });

  const seen = [];
  const er = await convindex.embedRaw(ctx, {
    duty: 100,
    embedPauseMs: 0,
    alongsideMain: true,
    sleep: async () => {},
    post: makeStubPost(seen),
  });
  assert.strictEqual(er.ok, true);
  assert.strictEqual(er.complete, true);
  assert.strictEqual(er.rescrubbedRows, 1);
  assert.ok(er.rescrubbedSecrets >= 1);

  const rawMetaAfter = JSON.parse(fs.readFileSync(rawMetaPath, 'utf8'));
  const updatedRow = rawMetaAfter.sources[id];
  assert.strictEqual(updatedRow.patternVersion, secretscan.PATTERN_VERSION);
  assert.ok((updatedRow.redacted || 0) >= 1);

  const diskChunksAfter = convindex.readChunks(cFile);
  const diskAllText = diskChunksAfter.map((c) => c.text).join('\n');
  assert.ok(!diskAllText.includes(gh), 'raw chunk file on disk must be re-scrubbed');
  assert.ok(diskAllText.includes(secretscan.SECRET_MARKER));
  assert.strictEqual(updatedRow.chunkBytes, fs.statSync(cFile).size);

  const sentText = seen.flatMap((c) => c.input).join('\n');
  assert.ok(!sentText.includes(gh), 'stub embed server must never receive the old secret');
  assert.ok(sentText.includes(secretscan.SECRET_MARKER));
});

test('FAB-3646 --audit-embed-input CLI and MCP report counts only, feed gitleaks on standard input, and handle missing gitleaks', async function (t) {
  const ctx = makeCtxIsolated(t);
  const secret = makeSecretToken();
  const email = makeEmail();
  const customName = 'ZeynepKayaCustom';
  const uniquePhrase = 'UNIQ_AUDIT_PHRASE_4821';

  config.set(ctx, 'conv.piiCustom', customName);
  writeClaude(ctx, 'sess-audit', [
    {
      type: 'user',
      timestamp: '2026-12-01T10:00:00.000Z',
      cwd: '/work/proj',
      message: {
        role: 'user',
        content: uniquePhrase + ' token=' + secret + ' contact=' + email + ' person=' + customName,
      },
    },
    {
      type: 'assistant',
      timestamp: '2026-12-01T10:00:01.000Z',
      message: {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Second chunk for sample check.' },
          { type: 'tool_use', id: 'toolu_aud_1', name: 'Bash', input: { command: 'echo raw_cmd' } },
        ],
      },
    },
    {
      type: 'user',
      timestamp: '2026-12-01T10:00:02.000Z',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'toolu_aud_1', content: 'raw output ' + email }],
      },
    },
  ]);

  const idx = await convindex.build(ctx, { embed: false });
  assert.strictEqual(idx.ok, true);

  // Create a fake gitleaks executable on PATH that records what it was given and returns findings JSON.
  const binDir = path.join(ctx.home, 'fake-bin');
  const emptyBinDir = path.join(ctx.home, 'empty-bin');
  const obsPath = path.join(ctx.home, 'gitleaks-observed.json');
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(emptyBinDir, { recursive: true });
  const fakeGitleaks = path.join(binDir, 'gitleaks');
  fs.writeFileSync(
    fakeGitleaks,
    [
      '#!' + process.execPath,
      'const fs = require("fs");',
      'const input = fs.readFileSync(0, "utf8");',
      'fs.writeFileSync(' +
        JSON.stringify(obsPath) +
        ', JSON.stringify({ argv: process.argv.slice(2), bytes: input.length }));',
      'process.stdout.write(JSON.stringify([',
      '  { RuleID: "generic-api-key", Match: "redacted" },',
      '  { RuleID: "generic-api-key", Match: "redacted" },',
      '  { RuleID: "jwt", Match: "redacted" }',
      ']));',
      'process.exit(1);',
    ].join('\n'),
    { mode: 0o755 },
  );

  const cliWithGl = runCli(ctx, ['conv', 'index', '--audit-embed-input', '--remote', '--json'], {
    PATH: binDir + path.delimiter + (process.env.PATH || ''),
  });
  assert.strictEqual(cliWithGl.status, 0, cliWithGl.stderr);
  const parsed = JSON.parse(cliWithGl.stdout);
  assert.strictEqual(parsed.ok, true);
  assert.strictEqual(parsed.audit, true);
  assert.strictEqual(parsed.layer, 'main');
  assert.strictEqual(parsed.remote, true);
  assert.strictEqual(parsed.maskPiiActive, true);
  assert.ok(parsed.chunksChecked >= 1);
  assert.strictEqual(parsed.masked.email, 1);
  assert.strictEqual(parsed.masked.custom, 1);
  assert.strictEqual(parsed.dirty, 0);
  assert.deepStrictEqual(parsed.gitleaks, {
    total: 3,
    byRule: { 'generic-api-key': 2, jwt: 1 },
  });

  // Never print chunk text or any fixture value in stdout or stderr.
  const combinedOut = cliWithGl.stdout + '\n' + cliWithGl.stderr;
  [secret, email, customName, uniquePhrase].forEach((val) => {
    assert.strictEqual(combinedOut.indexOf(val), -1, 'audit output leaked fixture value: ' + val);
  });

  // The text went in on standard input: no folder or file is named.
  const obs = JSON.parse(fs.readFileSync(obsPath, 'utf8'));
  assert.strictEqual(obs.argv[0], 'stdin');
  assert.ok(obs.bytes > 0);
  assert.ok(!obs.argv.some((a) => a.indexOf(path.sep) !== -1), 'no path is passed to gitleaks');

  // Without gitleaks on PATH: gitleaks field is null.
  const cliNoGl = runCli(ctx, ['conv', 'index', '--audit-embed-input', '--remote', '--json'], {
    PATH: emptyBinDir,
  });
  assert.strictEqual(cliNoGl.status, 0, cliNoGl.stderr);
  const parsedNoGl = JSON.parse(cliNoGl.stdout);
  assert.strictEqual(parsedNoGl.gitleaks, null);

  // --layer raw and --sample 1
  const cliRawSample = runCli(
    ctx,
    ['conv', 'index', '--audit-embed-input', '--layer', 'raw', '--remote', '--sample', '1', '--json'],
    { PATH: emptyBinDir },
  );
  assert.strictEqual(cliRawSample.status, 0, cliRawSample.stderr);
  const parsedRaw = JSON.parse(cliRawSample.stdout);
  assert.strictEqual(parsedRaw.layer, 'raw');
  assert.strictEqual(parsedRaw.sample, 1);
  assert.strictEqual(parsedRaw.chunksChecked, 1);
  assert.strictEqual(parsedRaw.gitleaks, null);

  // MCP keyflip_conv_index { confirm: true, audit_embed_input: true, ... }
  const mcpRes = await mcpSession(
    ctx,
    [
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'keyflip_conv_index',
          arguments: { confirm: true, audit_embed_input: true, remote: true, layer: 'main' },
        },
      },
    ],
    { PATH: emptyBinDir },
  );
  const sc = mcpRes[1].result.structuredContent;
  assert.strictEqual(sc.ok, true);
  assert.strictEqual(sc.audit, true);
  assert.strictEqual(sc.remote, true);
  assert.strictEqual(sc.layer, 'main');
  assert.strictEqual(sc.gitleaks, null);
  const mcpWire = JSON.stringify(mcpRes[1]);
  [secret, email, customName, uniquePhrase].forEach((val) => {
    assert.strictEqual(mcpWire.indexOf(val), -1, 'MCP audit output leaked fixture value: ' + val);
  });
});

test('FAB-3646 --embed-raw batches raw meta.json rescrub writes on checkpoint cadence and drops re-masked vectors', async function (t) {
  const ctx = makeCtxIsolated(t);
  const gh = makeGithubToken();
  const batchTotal = 50;
  for (let i = 0; i < batchTotal; i++) {
    const slug = 'sess-batch-' + String(i).padStart(2, '0');
    writeClaude(ctx, slug, [
      {
        type: 'user',
        timestamp: '2026-12-01T10:00:00.000Z',
        cwd: '/work/proj',
        message: { role: 'user', content: 'batch session ' + i },
      },
      {
        type: 'assistant',
        timestamp: '2026-12-01T10:00:01.000Z',
        message: {
          role: 'assistant',
          content: [
            { type: 'text', text: 'Working ' + i },
            { type: 'tool_use', id: 'toolu_b_' + i, name: 'Bash', input: { command: 'echo item-' + i } },
          ],
        },
      },
      {
        type: 'user',
        timestamp: '2026-12-01T10:00:02.000Z',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'toolu_b_' + i, content: 'clean output ' + i }],
        },
      },
    ]);
  }

  const built = await convindex.build(ctx, { embed: false });
  assert.strictEqual(built.ok, true);

  const rctx = convindex.rawCtx(ctx);
  const rawMetaPath = convindex.metaPath(rctx);
  const rawMetaBefore = JSON.parse(fs.readFileSync(rawMetaPath, 'utf8'));
  const ids = Object.keys(rawMetaBefore.sources).sort();
  assert.strictEqual(ids.length, batchTotal);

  const dirtyId = 'claude:local:sess-batch-07';
  const cleanId = 'claude:local:sess-batch-00';
  const space = convindex.buildSpaceOf(ctx, {});

  // Inject a secret into dirtyId's raw chunk file and attach a sentinel .f16 vector so it appears embedded.
  const secretChunkFile = convindex.chunkPath(rctx, dirtyId);
  const secretChunks = convindex.readChunks(secretChunkFile);
  assert.ok(secretChunks.length > 0);
  secretChunks[0].text = 'BATCH_SECRET_TAG leaked token ' + gh + ' inside raw chunk';
  const injectedBody = secretChunks.map((c) => JSON.stringify(c)).join('\n') + '\n';
  const injectedBytes = Buffer.byteLength(injectedBody);
  fs.writeFileSync(secretChunkFile, injectedBody, { mode: 0o600 });

  const secretVecFile = convindex.rawVectorPath(rctx, dirtyId);
  fs.mkdirSync(path.dirname(secretVecFile), { recursive: true, mode: 0o700 });
  const sentinelFloats = new Array(secretChunks.length * DIM).fill(0.5);
  const sentinelBuf = convindex.encodeF16(sentinelFloats);
  fs.writeFileSync(secretVecFile, sentinelBuf, { mode: 0o600 });

  const secretRow = rawMetaBefore.sources[dirtyId];
  secretRow.chunkBytes = injectedBytes;
  secretRow.bytes = injectedBytes;
  secretRow.hash = 'raw:' + secretChunks.length + ':' + injectedBytes;
  secretRow.vec = {
    space: space.hash,
    dim: DIM,
    count: secretChunks.length,
    off: injectedBytes,
    model: space.model,
    host: space.host,
    remote: space.remote,
    dtype: 'f16',
  };

  for (const id of ids) {
    rawMetaBefore.sources[id].patternVersion = secretscan.PATTERN_VERSION - 1;
  }
  fs.writeFileSync(rawMetaPath, JSON.stringify(rawMetaBefore, null, 2) + '\n', { mode: 0o600 });

  const cleanChunkFile = convindex.chunkPath(rctx, cleanId);
  const cleanStatBefore = fs.statSync(cleanChunkFile);

  let metaWrites = 0;
  let droppedBeforeReembed = false;
  const seen = [];
  const postCapture = async (url, body) => {
    if (body.input.some((txt) => txt.includes('BATCH_SECRET_TAG'))) {
      droppedBeforeReembed = !fs.existsSync(secretVecFile);
    }
    seen.push({ url: url, input: body.input.slice() });
    return { model: body.model, embeddings: body.input.map(vectorOf) };
  };

  const er = await convindex.embedRaw(ctx, {
    duty: 100,
    embedPauseMs: 0,
    alongsideMain: true,
    embedCheckpointSources: 20,
    embedCheckpointSec: 3600,
    sleep: async () => {},
    post: postCapture,
    metaWriter: function (_file, _doc, doWrite) {
      metaWrites++;
      doWrite();
    },
  });
  assert.strictEqual(er.ok, true);
  assert.strictEqual(er.complete, true);
  assert.strictEqual(er.rescrubbedRows, batchTotal);
  assert.ok(er.rescrubbedSecrets >= 1);
  assert.ok(
    metaWrites >= 1 && metaWrites <= Math.ceil(batchTotal / 20) + 1,
    'expected at most ceil(50/20)+1=4 raw meta.json writes, got ' + metaWrites,
  );
  assert.strictEqual(droppedBeforeReembed, true, 'old vector must be dropped before re-embedding re-masked chunk');

  const rawMetaAfter = JSON.parse(fs.readFileSync(rawMetaPath, 'utf8'));
  for (const id of ids) {
    assert.strictEqual(
      rawMetaAfter.sources[id].patternVersion,
      secretscan.PATTERN_VERSION,
      id + ' must have current PATTERN_VERSION',
    );
  }

  const secretChunksAfter = convindex.readChunks(secretChunkFile);
  const secretTextAfter = secretChunksAfter.map((c) => c.text).join('\n');
  assert.ok(!secretTextAfter.includes(gh));
  assert.ok(secretTextAfter.includes(secretscan.SECRET_MARKER));
  const secretRowAfter = rawMetaAfter.sources[dirtyId];
  assert.strictEqual(secretRowAfter.chunkBytes, fs.statSync(secretChunkFile).size);
  assert.strictEqual(secretRowAfter.hash, 'raw:' + secretChunksAfter.length + ':' + secretRowAfter.chunkBytes);
  assert.ok((secretRowAfter.redacted || 0) >= 1);

  assert.strictEqual(fs.existsSync(secretVecFile), true);
  const newVecBuf = fs.readFileSync(secretVecFile);
  assert.notStrictEqual(newVecBuf.compare(sentinelBuf), 0, 'sentinel vector must be replaced by re-embedded vector');

  const sentAll = seen.flatMap((c) => c.input).join('\n');
  assert.ok(!sentAll.includes(gh), 'stub embed server must never receive the old secret');

  const cleanStatAfter = fs.statSync(cleanChunkFile);
  assert.strictEqual(cleanStatAfter.ino, cleanStatBefore.ino, 'clean chunk file inode must be unchanged');
  assert.strictEqual(cleanStatAfter.mtimeMs, cleanStatBefore.mtimeMs, 'clean chunk file mtime must be unchanged');
});

test('FAB-3646 + FAB-3820 --embed-raw --shard 1/2 --embed-url re-scrubs only shard-1 rows, masks secrets sent to stub, and leaves shard-2 untouched', async function (t) {
  const ctx = makeCtxIsolated(t);
  const gh = makeGithubToken();
  const spaceInputs = [];
  const transportInputs = [];

  function makeStubServer(logArr) {
    return http.createServer((req, res) => {
      let body = '';
      req.on('data', (d) => (body += d.toString('utf8')));
      req.on('end', () => {
        const parsed = JSON.parse(body);
        logArr.push(parsed.input.slice());
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ model: parsed.model, embeddings: parsed.input.map(vectorOf) }));
      });
    });
  }

  const spaceSrv = makeStubServer(spaceInputs);
  const transportSrv = makeStubServer(transportInputs);
  await new Promise((resolve) => spaceSrv.listen(0, '127.0.0.1', resolve));
  t.after(() => spaceSrv.close());
  await new Promise((resolve) => transportSrv.listen(0, '127.0.0.1', resolve));
  t.after(() => transportSrv.close());

  const spaceUrl = 'http://127.0.0.1:' + spaceSrv.address().port + '/api/embed';
  const transportUrl = 'http://127.0.0.1:' + transportSrv.address().port + '/api/embed';
  config.set(ctx, 'conv.embedUrl', spaceUrl);
  config.set(ctx, 'conv.maxLoadFactor', 0);
  config.set(ctx, 'conv.minUptimeMin', 0);

  for (let i = 0; i < 12; i++) {
    const slug = 'sess-shard-mask-' + String(i).padStart(2, '0');
    writeClaude(ctx, slug, [
      {
        type: 'user',
        timestamp: '2026-12-01T10:00:00.000Z',
        cwd: '/work/proj',
        message: { role: 'user', content: 'shard session ' + i },
      },
      {
        type: 'assistant',
        timestamp: '2026-12-01T10:00:01.000Z',
        message: {
          role: 'assistant',
          content: [
            { type: 'text', text: 'Working shard ' + i },
            { type: 'tool_use', id: 'toolu_sm_' + i, name: 'Bash', input: { command: 'echo item-' + i } },
          ],
        },
      },
      {
        type: 'user',
        timestamp: '2026-12-01T10:00:02.000Z',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'toolu_sm_' + i, content: 'clean output ' + i }],
        },
      },
    ]);
  }

  const built = await convindex.build(ctx, { embed: false });
  assert.strictEqual(built.ok, true);

  const rctx = convindex.rawCtx(ctx);
  const rawMetaPath = convindex.metaPath(rctx);
  const rawMetaBefore = JSON.parse(fs.readFileSync(rawMetaPath, 'utf8'));
  const allIds = Object.keys(rawMetaBefore.sources).sort();
  const sh1 = convindex.parseShard('1/2');
  const shard1Ids = allIds.filter((id) => convindex.sourceInShard(id, sh1));
  const shard2Ids = allIds.filter((id) => !convindex.sourceInShard(id, sh1));
  assert.ok(shard1Ids.length >= 2, 'expected at least 2 rows in shard 1/2');
  assert.ok(shard2Ids.length >= 2, 'expected at least 2 rows in shard 2/2');

  const s1SecretId = shard1Ids[0];
  const s2SecretId = shard2Ids[0];
  for (const id of [s1SecretId, s2SecretId]) {
    const cf = convindex.chunkPath(rctx, id);
    const chs = convindex.readChunks(cf);
    assert.ok(chs.length > 0);
    chs[0].text = 'SHARD_SECRET_TAG token=' + gh + ' inside raw chunk';
    const body = chs.map((c) => JSON.stringify(c)).join('\n') + '\n';
    const bytes = Buffer.byteLength(body);
    fs.writeFileSync(cf, body, { mode: 0o600 });
    rawMetaBefore.sources[id].chunkBytes = bytes;
    rawMetaBefore.sources[id].bytes = bytes;
    rawMetaBefore.sources[id].hash = 'raw:' + chs.length + ':' + bytes;
  }

  for (const id of allIds) {
    rawMetaBefore.sources[id].patternVersion = secretscan.PATTERN_VERSION - 1;
  }
  fs.writeFileSync(rawMetaPath, JSON.stringify(rawMetaBefore, null, 2) + '\n', { mode: 0o600 });

  const s2ChunkFile = convindex.chunkPath(rctx, s2SecretId);
  const s2ContentBefore = fs.readFileSync(s2ChunkFile, 'utf8');
  const s2StatBefore = fs.statSync(s2ChunkFile);

  const res = await runCliAsync(ctx, [
    'conv',
    'index',
    '--embed-raw',
    '--shard',
    '1/2',
    '--embed-url',
    transportUrl,
    '--alongside-main',
    '--duty',
    '100',
    '--embed-pause-ms',
    '0',
    '--json',
  ]);
  assert.strictEqual(res.status, 0, res.stderr || res.stdout);
  const report = JSON.parse(res.stdout);
  assert.strictEqual(report.ok, true);
  assert.strictEqual(report.complete, true);
  assert.strictEqual(report.rescrubbedRows, shard1Ids.length);
  assert.ok(report.rescrubbedSecrets >= 1);
  assert.strictEqual(report.sameSpaceCheck.ok, true);

  const sentTransport = transportInputs.flat().join('\n');
  const sentSpace = spaceInputs.flat().join('\n');
  assert.ok(sentTransport.length > 0, 'transport stub must receive embedded inputs');
  assert.ok(sentTransport.includes(secretscan.SECRET_MARKER), 'transport stub must receive masked secret marker');
  assert.ok(!sentTransport.includes(gh), 'transport stub must never receive raw secret');
  assert.ok(!sentSpace.includes(gh), 'space stub must never receive raw secret');

  const rawMetaAfter = JSON.parse(fs.readFileSync(rawMetaPath, 'utf8'));
  const space = convindex.buildSpaceOf(ctx, {});
  const spVecDoc = convindex.readSpaceVec(rctx, space.hash);
  for (const id of shard1Ids) {
    const row = rawMetaAfter.sources[id];
    assert.strictEqual(row.patternVersion, secretscan.PATTERN_VERSION, id + ' must have updated PATTERN_VERSION');
    const hasVec = row.vec || (spVecDoc && spVecDoc.rows && spVecDoc.rows[id]);
    assert.ok(hasVec, id + ' in shard 1 must have a vector');
  }
  const s1AfterText = convindex
    .readChunks(convindex.chunkPath(rctx, s1SecretId))
    .map((c) => c.text)
    .join('\n');
  assert.ok(!s1AfterText.includes(gh));
  assert.ok(s1AfterText.includes(secretscan.SECRET_MARKER));

  for (const id of shard2Ids) {
    const row = rawMetaAfter.sources[id];
    assert.strictEqual(
      row.patternVersion,
      secretscan.PATTERN_VERSION - 1,
      id + ' in shard 2 must keep older PATTERN_VERSION',
    );
    const hasVec = row.vec || (spVecDoc && spVecDoc.rows && spVecDoc.rows[id]);
    assert.ok(!hasVec, id + ' in shard 2 must not be embedded');
  }
  assert.strictEqual(fs.readFileSync(s2ChunkFile, 'utf8'), s2ContentBefore, 'shard-2 chunk file must be untouched');
  const s2StatAfter = fs.statSync(s2ChunkFile);
  assert.strictEqual(s2StatAfter.ino, s2StatBefore.ino, 'shard-2 chunk file inode must be unchanged');
  assert.strictEqual(s2StatAfter.mtimeMs, s2StatBefore.mtimeMs, 'shard-2 chunk file mtime must be unchanged');
});

test(
  'FAB-4806 --gitleaks-findings lists each finding in text and in --json, without its value',
  { skip: process.platform === 'win32' },
  async function (t) {
    const ctx = makeCtxIsolated(t);
    const value = 'FAKE-0000-abcd';
    writeClaude(ctx, 'sess-findings', [
      {
        type: 'user',
        timestamp: '2026-12-01T10:00:00.000Z',
        cwd: '/work/proj',
        message: { role: 'user', content: 'export OPENAI_API_KEY=' + value },
      },
    ]);
    assert.strictEqual((await convindex.build(ctx, { embed: false })).ok, true);
    const binDir = path.join(ctx.home, 'fake-bin');
    fs.mkdirSync(binDir);
    fs.writeFileSync(
      path.join(binDir, 'gitleaks'),
      [
        '#!' + process.execPath,
        'const lines = require("fs").readFileSync(0, "utf8").split("\\n");',
        'const i = lines.findIndex((l) => l.includes("OPENAI_API_KEY"));',
        'const at = lines[i].indexOf("OPENAI_API_KEY") + (i > 0 ? 2 : 1);',
        'const f = { RuleID: "generic-api-key", StartLine: i + 1, EndLine: i + 1, StartColumn: at, EndColumn: at + 28 };',
        'process.stdout.write(JSON.stringify([f, f]));',
        'process.exit(1);',
      ].join('\n'),
      { mode: 0o755 },
    );
    const run = (...more) => {
      const r = runCli(ctx, ['conv', 'index', '--audit-embed-input', '--remote'].concat(more), {
        PATH: binDir + path.delimiter + (process.env.PATH || ''),
      });
      assert.strictEqual(r.status, 0, r.stderr);
      assert.ok(!(r.stdout + r.stderr).includes(value), 'the output holds the value');
      return r.stdout;
    };
    const found = JSON.parse(run('--gitleaks-findings', '--json')).gitleaks;
    assert.strictEqual(found.total, 2);
    assert.strictEqual(found.findings.length, 1);
    const { chunkId, ...row } = found.findings[0];
    assert.match(chunkId, /^[A-Za-z0-9._:@-]+#\d+$/);
    assert.deepStrictEqual(row, {
      ruleId: 'generic-api-key',
      keyName: 'api_key',
      shape: 'other',
      nearMarker: true,
      count: 2,
    });
    const text = run('--gitleaks-findings');
    assert.ok(text.includes('gitleaks: 2 finding(s) (generic-api-key=2)'), text);
    assert.ok(text.includes('generic-api-key chunk=' + chunkId + ' key=api_key shape=other marker=yes x2'), text);
    // Without the flag there is no list.
    assert.ok(!run().includes('chunk='));
    assert.strictEqual(JSON.parse(run('--json')).gitleaks.findings, undefined);
  },
);

// FAB-5248: a lone surrogate (half an emoji, from a cut or already in the source) makes the server's tokenizer
// raise TypeError: HTTP 500 for the whole batch, and the conversation is skipped in every run.
test('FAB-5248 embed() sends no half character: at the start, in the middle, at the end; the caller keeps its text', async function () {
  const seen = [];
  const texts = ['\ude00 start', 'mid \ud83d dle', 'end \ud83d', 'whole \ud83d\ude00 ğüş', ''];
  const before = texts.slice();
  const vecs = await embed.embed(texts, { url: 'http://127.0.0.1:9/api/embed', model: 'm', post: makeStubPost(seen) });
  assert.strictEqual(vecs.length, texts.length);
  assert.deepStrictEqual(seen[0].input, ['\ufffd start', 'mid \ufffd dle', 'end \ufffd', 'whole \ud83d\ude00 ğüş', '']);
  assert.deepStrictEqual(texts, before);
});

test('FAB-5248 a conversation with half characters is embedded, and its stored chunks and their ids do not change', async function (t) {
  const ctx = makeCtxIsolated(t);
  const says = (role, text) => ({
    type: role,
    timestamp: '2026-12-01T10:00:00.000Z',
    cwd: '/work/proj',
    message: { role: role, content: text },
  });
  // The long run of emoji has no space to break at and starts at an odd place: chunk borders fall inside pairs.
  writeClaude(ctx, 'sess-half', [
    says('user', '\ude00 starts with a tail, has \ud83d in the middle and ends with a head \ud83d'),
    says('assistant', 'x' + '\ud83d\ude00'.repeat(3000)),
  ]);
  config.set(ctx, 'conv.embedUrl', 'http://127.0.0.1:9/api/embed');
  const file = convindex.chunkPath(ctx, 'claude:local:sess-half');

  assert.strictEqual((await convindex.build(ctx, { embed: false })).ok, true);
  const stored = fs.readFileSync(file, 'utf8');
  const chunks = convindex.readChunks(file);
  assert.ok(
    chunks.filter((c) => !c.text.isWellFormed()).length >= 2,
    'the source and a chunk border both leave halves',
  );

  const seen = [];
  const stub = makeStubPost(seen);
  const post = async function (url, body) {
    if (body.input.some((x) => !x.isWellFormed())) throw new Error('embed endpoint returned http 500');
    return stub(url, body);
  };
  const r = await convindex.build(ctx, { embed: true, embedPauseMs: 0, post: post });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.embedded, 1);
  const sent = seen.flatMap((c) => c.input).filter((x) => x.includes('\ufffd'));
  assert.ok(sent.length >= 2, 'the halves were sent as U+FFFD');
  assert.strictEqual(fs.readFileSync(file, 'utf8'), stored, 'stored text and chunk ids are byte for byte the same');
});

test('FAB-5058: a long run of dots after a credential word is judged in linear time, and the sentence end is still cut', () => {
  const mask = (t) => secretscan.maskSecrets(t, { patterns: secretscan.EMBED_PATTERNS });
  // Tried from every start again this is 4.5e10 steps (half a minute); one walk back from the end is milliseconds.
  const t0 = process.cpuUsage();
  const res = mask('api_key = ' + '.'.repeat(300000) + 'a');
  const d = process.cpuUsage(t0);
  assert.strictEqual(res.count, 0, 'dots and one letter are not a secret');
  assert.ok((d.user + d.system) / 1000 < 1000 * slow(), 'took ' + (d.user + d.system) / 1000 + ' ms of CPU');

  // What is masked did not change: words before a sentence end stay, a value with digits goes.
  assert.strictEqual(mask('the key: organization-wide...').count, 0);
  assert.strictEqual(mask('the key: ' + ['q7Zt', 'R2mK', '9xWv'].join('') + '...').count, 1);
});
