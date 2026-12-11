// Output-boundary secret masking tests for conv search / show / context (CLI + MCP).
// All fake tokens are constructed at runtime so no secret-shaped literal sits in the repo.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import cp from 'child_process';
import { fileURLToPath } from 'url';
import { makeCtx, homeEnv } from './helpers.js';
import * as convmask from '../src/convmask.js';
import * as convindex from '../src/convindex.js';
import * as secretscan from '../src/secretscan.js';
import * as mcp from '../src/mcp.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const BIN = path.join(__dirname, '..', 'bin', 'keyflip.js');

function fakeHf() {
  return 'hf' + '_' + 'A1b2C3d4'.repeat(5);
}
function fakeGhp() {
  return 'gh' + 'p_' + 'x'.repeat(36);
}
function fakeGho() {
  return 'gh' + 'o_' + 'y'.repeat(36);
}
function fakeGhPat() {
  return 'github_' + 'pat_' + 'A1b2C3d4_'.repeat(5);
}
function fakeAws() {
  return 'AK' + 'IA' + 'ABCDEFGHIJKLMNOP';
}
function fakeOpenAi() {
  return 'sk' + '-' + 'AbCdEf1234567890GhIjKlMn';
}
function fakeAnthropic() {
  return 'sk' + '-' + 'ant-api03-' + 'AbCdEf1234567890'.repeat(2);
}
function fakeSlack() {
  return 'xox' + 'b-1234567890-AbCdEfGhIjKl';
}
function fakeJwt() {
  return (
    'eyJ' +
    'hbGciOiJIUzI1NiJ9.' +
    'eyJzdWIiOiIxMjM0NTY3ODkwIn0.' +
    'SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c'
  );
}
function fakeUnlabeledMixed() {
  return 'Ab3xK9mP' + '2qR7vL4n' + 'W8yZ0cF5' + 'hJ1sT6uB' + '9dE1';
}
function fakeBase64Slash() {
  return 'K7gNU3sdo+OL0wNhqoVWhr3g6s1xYv72ol/pe/Unols' + '=';
}
function fakeBase64Alnum() {
  return 'YWJjZGVmZ2hpamtsbW5vcHFyc3R1dnd4eXoxMjM0NTY3';
}
function fakeBoundaryStraddler() {
  return 'Zp9Qx2Lm8Kr4Tn7Wv1Yb6Jc3Df5Gh0Ms2Pq8Rt4Vx';
}

function stubPost(dim) {
  return async function (url, body) {
    return { model: body.model, embeddings: body.input.map(() => Array(dim || 8).fill(0.5)) };
  };
}

function runCli(home, args) {
  return cp.spawnSync(process.execPath, [BIN].concat(args), {
    encoding: 'utf8',
    env: homeEnv(home),
  });
}

function tool(name) {
  const found = mcp.TOOLS.find((t) => t.name === name);
  assert.ok(found, 'MCP tool missing: ' + name);
  return found;
}

test('maskConvOutput masks known prefixes, JWTs, high-entropy tokens, and pure base64', function () {
  const secrets = [
    ['hf', fakeHf()],
    ['ghp', fakeGhp()],
    ['gho', fakeGho()],
    ['github_pat', fakeGhPat()],
    ['akia', fakeAws()],
    ['sk', fakeOpenAi()],
    ['sk-ant', fakeAnthropic()],
    ['xox', fakeSlack()],
    ['jwt', fakeJwt()],
    ['mixed32', fakeUnlabeledMixed()],
    ['b64slash', fakeBase64Slash()],
    ['b64alnum', fakeBase64Alnum()],
  ];

  for (const [label, tok] of secrets) {
    const r = convmask.maskConvOutput('Found token ' + tok + ' in output.');
    assert.ok(r.count >= 1, label + ' must increment masked count');
    assert.ok(r.text.includes(secretscan.SECRET_MARKER), label + ' must emit marker');
    assert.ok(!r.text.includes(tok), label + ' leaked in: ' + r.text);
  }

  // Trailing sentence period is preserved while token is masked.
  const mixed = fakeUnlabeledMixed();
  const dotRes = convmask.maskConvOutput('Use ' + mixed + '.');
  assert.strictEqual(dotRes.count, 1);
  assert.strictEqual(dotRes.text, 'Use ' + secretscan.SECRET_MARKER + '.');

  // Key=value preserves the variable name and masks only the secret value.
  const kvRes = convmask.maskConvOutput('MY_TOKEN=' + mixed);
  assert.strictEqual(kvRes.count, 1);
  assert.strictEqual(kvRes.text, 'MY_TOKEN=' + secretscan.SECRET_MARKER);

  // Idempotent on already masked text.
  const second = convmask.maskConvOutput(dotRes.text);
  assert.strictEqual(second.count, 0);
  assert.strictEqual(second.text, dotRes.text);
});

test('maskConvOutput preserves UUIDs, git SHAs, commit ranges, file/URL paths, keyflip IDs, and low-entropy tokens', function () {
  const uuid = '550e8400-e29b-41d4-a716-446655440000';
  const sha40 = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
  const sha64 = 'a1b2c3d4e5f60718293a4b5c6d7e8f90123456789abcdef0123456789abcdef0';
  const range = sha40 + '..0123456789abcdef0123456789abcdef01234567';
  const preserved = [
    uuid,
    uuid + '.',
    sha40,
    sha40 + '.',
    sha64,
    range,
    '/Users/alice/Projects/keyflip/src/convindex.js',
    './src/kfagent/rehearse/2026-12-11/report.json',
    'src/kfagent/rehearse/2026-12-11/report.json',
    'https://github.com/hakkisagdic/keyflip/blob/main/src/convindex.js',
    'j-20261211-064516-a1b2c3',
    'j-20261211-064516-a1b2c3d4e5f67890',
    'a1b2c3d4e5f60718',
    'a1b2c3d4e5f60718293a4b5c6d7e8f90',
    'w'.repeat(200),
    '-'.repeat(50),
    'KEYFLIP_EMBED_MODEL=nomic-embed-text',
  ];

  for (const val of preserved) {
    const r = convmask.maskConvOutput('keep ' + val + ' intact');
    assert.strictEqual(r.count, 0, 'false positive on: ' + val + ' -> ' + r.text);
    assert.strictEqual(r.text, 'keep ' + val + ' intact');
  }
});

test('FAB-3804: conv search, show, context, loadFromIndex, and MCP tools mask unmasked index outputs without touching disk', async function () {
  const ctx = makeCtx();
  ctx.env = {};

  const hf = fakeHf();
  const ghp = fakeGhp();
  const aws = fakeAws();
  const jwt = fakeJwt();
  const mixed = fakeUnlabeledMixed();
  const b64 = fakeBase64Slash();
  const straddler = fakeBoundaryStraddler();

  const uuid = '550e8400-e29b-41d4-a716-446655440000';
  const sha40 = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
  const filePath = '/Users/alice/Projects/keyflip/src/convindex.js';
  const jobId = 'j-20261211-064516-a1b2c3d4e5f67890';

  const pad = ' fillerword'.repeat(17); // ~187 chars so `straddler` sits across char ~210..252 after zephyrmarker
  const titleWithSecret = 'zephyrmarker title token ' + hf;
  const userText =
    titleWithSecret +
    pad +
    ' ' +
    straddler +
    ' uuid=' +
    uuid +
    ' sha=' +
    sha40 +
    ' path=' +
    filePath +
    ' job=' +
    jobId;
  const assistantText = [
    'Details for zephyrmarker:',
    'hf=' + hf,
    'ghp=' + ghp,
    'aws=' + aws,
    'jwt=' + jwt,
    'mixed=' + mixed,
    'b64=' + b64,
    'keep ' + uuid + ' ' + sha40 + ' ' + filePath + ' ' + jobId,
  ].join('\n');

  const dir = path.join(ctx.home, '.claude', 'projects', '-work-proj');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'sess-mask.jsonl'),
    [
      {
        type: 'user',
        timestamp: '2026-01-01T10:00:00.000Z',
        cwd: '/work/proj',
        message: { role: 'user', content: userText },
      },
      {
        type: 'assistant',
        timestamp: '2026-01-01T10:00:01.000Z',
        message: { role: 'assistant', content: assistantText },
      },
    ]
      .map((l) => JSON.stringify(l))
      .join('\n') + '\n',
  );

  const built = await convindex.build(ctx, { embed: true, post: stubPost(8) });
  assert.strictEqual(built.ok, true);

  const id = 'claude:local:sess-mask';
  const cFile = convindex.chunkPath(ctx, id);
  const mFile = convindex.metaPath(ctx);
  const tFile = convindex.tokenPath(ctx, id);

  // Overwrite chunk file + meta title to simulate an older pre-FAB-3557 index holding unmasked tokens on disk.
  const existingChunks = convindex.readChunks(cFile);
  assert.strictEqual(existingChunks.length, 1);
  const unmaskedBody = 'User: ' + userText + '\n\nAssistant: ' + assistantText;
  const rawChunk = Object.assign({}, existingChunks[0], { text: unmaskedBody });
  fs.writeFileSync(cFile, JSON.stringify(rawChunk) + '\n', 'utf8');

  const metaObj = JSON.parse(fs.readFileSync(mFile, 'utf8'));
  metaObj.sources[id].title = titleWithSecret;
  fs.writeFileSync(mFile, JSON.stringify(metaObj, null, 2) + '\n', 'utf8');

  // Drop token sidecar so lexical scanTokens uses textFallback directly over the unmasked chunk file.
  if (fs.existsSync(tFile)) fs.rmSync(tFile);

  const chunkSnapshot = fs.readFileSync(cFile);
  const metaSnapshot = fs.readFileSync(mFile);

  const allSecrets = [hf, ghp, aws, jwt, mixed, b64, straddler];
  const straddlerPrefix12 = straddler.slice(0, 12);

  function assertMaskedOutput(label, text) {
    assert.ok(text.includes(secretscan.SECRET_MARKER), label + ' missing secret marker');
    for (const s of allSecrets) {
      assert.ok(!text.includes(s), label + ' leaked secret: ' + s);
    }
    assert.ok(!text.includes(straddlerPrefix12), label + ' leaked straddler prefix');
  }

  function assertPreservedIds(label, text) {
    for (const keep of [uuid, sha40, filePath, jobId]) {
      assert.ok(text.includes(keep), label + ' lost preserved value: ' + keep);
    }
  }

  // 1. convindex.search (lexical, semantic, hybrid)
  for (const mode of ['lexical', 'semantic', 'hybrid']) {
    const res = await convindex.search(ctx, 'zephyrmarker', { mode: mode, post: stubPost(8) });
    assert.strictEqual(res.ok, true, mode + ' failed: ' + res.reason);
    assert.strictEqual(res.hits.length, 1, mode + ' expected 1 hit');
    assert.ok(res.masked > 0, mode + ' expected masked > 0, got ' + res.masked);
    const hit = res.hits[0];
    assert.strictEqual(hit.id, id);
    assert.strictEqual(hit.cwd, '/work/proj');
    assert.ok(typeof hit.score === 'number');
    assertMaskedOutput('search(' + mode + ') title+snippet', hit.title + '\n' + hit.snippet);
    assert.ok(!hit.snippet.includes(straddlerPrefix12), mode + ' snippet leaked straddler prefix');
  }

  // 2. convindex.loadFromIndex (deleted source fallback)
  const fromIdx = convindex.loadFromIndex(ctx, id);
  const fromIdxText = fromIdx.title + '\n' + fromIdx.messages.map((m) => m.text).join('\n');
  assertMaskedOutput('loadFromIndex', fromIdxText);
  assertPreservedIds('loadFromIndex', fromIdxText);

  // 3. CLI conv search (text + --json)
  const cliSearchText = runCli(ctx.home, ['conv', 'search', 'zephyrmarker', '--lexical']);
  assert.strictEqual(cliSearchText.status, 0, cliSearchText.stderr);
  assertMaskedOutput('CLI conv search text', cliSearchText.stdout);

  const cliSearchJson = runCli(ctx.home, ['conv', 'search', 'zephyrmarker', '--lexical', '--json']);
  assert.strictEqual(cliSearchJson.status, 0, cliSearchJson.stderr);
  const parsedSearch = JSON.parse(cliSearchJson.stdout);
  assert.ok(parsedSearch.masked > 0);
  assertMaskedOutput('CLI conv search --json', cliSearchJson.stdout);

  // 4. CLI conv show (text, --json, --format md, --format json)
  const cliShowText = runCli(ctx.home, ['conv', 'show', 'sess-mask']);
  assert.strictEqual(cliShowText.status, 0, cliShowText.stderr);
  assertMaskedOutput('CLI conv show text', cliShowText.stdout);
  assertPreservedIds('CLI conv show text', cliShowText.stdout);

  const cliShowJson = runCli(ctx.home, ['conv', 'show', 'sess-mask', '--json']);
  assert.strictEqual(cliShowJson.status, 0, cliShowJson.stderr);
  const parsedShow = JSON.parse(cliShowJson.stdout);
  assert.ok(parsedShow.masked > 0);
  assert.strictEqual(parsedShow.conversation.id, id);
  assertMaskedOutput('CLI conv show --json', cliShowJson.stdout);
  assertPreservedIds('CLI conv show --json', cliShowJson.stdout);

  const cliShowMd = runCli(ctx.home, ['conv', 'show', 'sess-mask', '--format', 'md']);
  assert.strictEqual(cliShowMd.status, 0, cliShowMd.stderr);
  assertMaskedOutput('CLI conv show --format md', cliShowMd.stdout);
  assertPreservedIds('CLI conv show --format md', cliShowMd.stdout);

  const cliShowFmtJson = runCli(ctx.home, ['conv', 'show', 'sess-mask', '--format', 'json']);
  assert.strictEqual(cliShowFmtJson.status, 0, cliShowFmtJson.stderr);
  assertMaskedOutput('CLI conv show --format json', cliShowFmtJson.stdout);
  assertPreservedIds('CLI conv show --format json', cliShowFmtJson.stdout);

  // 5. CLI conv context (text + --json)
  const cliCtxText = runCli(ctx.home, ['conv', 'context', 'zephyrmarker', '--lexical']);
  assert.strictEqual(cliCtxText.status, 0, cliCtxText.stderr);
  assertMaskedOutput('CLI conv context text', cliCtxText.stdout);
  assertPreservedIds('CLI conv context text', cliCtxText.stdout);

  const cliCtxJson = runCli(ctx.home, ['conv', 'context', 'zephyrmarker', '--lexical', '--json']);
  assert.strictEqual(cliCtxJson.status, 0, cliCtxJson.stderr);
  const parsedCtx = JSON.parse(cliCtxJson.stdout);
  assert.ok(parsedCtx.masked > 0);
  assertMaskedOutput('CLI conv context --json', cliCtxJson.stdout);
  assertPreservedIds('CLI conv context --json', cliCtxJson.stdout);

  // 6. MCP tools: keyflip_conv_search, keyflip_conv_show, keyflip_conv_context
  const mcpSearch = await tool('keyflip_conv_search').run(ctx, { query: 'zephyrmarker', mode: 'lexical' });
  assert.ok(mcpSearch.masked > 0);
  assertMaskedOutput('MCP keyflip_conv_search', JSON.stringify(mcpSearch));

  const mcpShowMd = await tool('keyflip_conv_show').run(ctx, { id: 'sess-mask', format: 'md' });
  assert.ok(mcpShowMd.masked > 0);
  assertMaskedOutput('MCP keyflip_conv_show md', JSON.stringify(mcpShowMd));
  assertPreservedIds('MCP keyflip_conv_show md', mcpShowMd.content);

  const mcpShowJson = await tool('keyflip_conv_show').run(ctx, { id: 'sess-mask', format: 'json' });
  assert.ok(mcpShowJson.masked > 0);
  assertMaskedOutput('MCP keyflip_conv_show json', JSON.stringify(mcpShowJson));
  assertPreservedIds('MCP keyflip_conv_show json', mcpShowJson.content);

  const mcpContext = await tool('keyflip_conv_context').run(ctx, { query: 'zephyrmarker', mode: 'lexical' });
  assert.ok(mcpContext.masked > 0);
  assertMaskedOutput('MCP keyflip_conv_context', JSON.stringify(mcpContext));
  assertPreservedIds('MCP keyflip_conv_context', mcpContext.context);

  // 7. Output-only check: chunk file and meta.json on disk still hold the original unmasked text unchanged.
  assert.deepStrictEqual(fs.readFileSync(cFile), chunkSnapshot, 'chunk file on disk must remain unmodified');
  assert.deepStrictEqual(fs.readFileSync(mFile), metaSnapshot, 'meta.json on disk must remain unmodified');
  const diskChunkText = chunkSnapshot.toString('utf8');
  for (const s of allSecrets) {
    assert.ok(diskChunkText.includes(s), 'disk chunk lost original unmasked token: ' + s);
  }
});
