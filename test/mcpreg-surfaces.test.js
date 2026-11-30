// Per-entry MCP surface allow-lists, import boundary preservation, and redacted list output.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import * as mcpreg from '../src/mcpreg.js';
import * as _mcp from '../src/mcp.js';
import { makeCtx } from './helpers.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const BIN = path.join(__dirname, '..', 'bin', 'keyflip.js');

function mkHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'keyflip-mcpreg-surf-'));
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.mkdirSync(path.join(home, '.config', 'keyflip'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ mcpServers: {} }, null, 2));
  t.after(function () {
    fs.rmSync(home, { recursive: true, force: true });
  });
  return home;
}

function mkCtxWithCleanup(t, overrides) {
  const ctx = makeCtx(overrides);
  t.after(function () {
    fs.rmSync(ctx.home, { recursive: true, force: true });
  });
  return ctx;
}

function cliRun(home, args) {
  return spawnSync(process.execPath, [BIN].concat(args), {
    encoding: 'utf8',
    env: Object.assign({}, process.env, {
      HOME: home,
      USERPROFILE: home,
      XDG_CONFIG_HOME: path.join(home, '.config'),
      KEYFLIP_CONFIG_DIR: path.join(home, '.config', 'keyflip'),
      APPDATA: path.join(home, 'AppData', 'Roaming'),
      KEYFLIP_TEST_CLAUDE: 'stopped',
      KEYFLIP_VCS: 'off',
    }),
  });
}

function toolByName(n) {
  return _mcp.TOOLS.find(function (t) {
    return t.name === n;
  });
}

function writeJson(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(obj, null, 2));
  return file;
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

test('K1: --surfaces restricts enable on disallowed surface (exit 3) and validates unknown surfaces (exit 2)', async function (t) {
  const home = mkHome(t);
  fs.mkdirSync(path.join(home, '.gemini'), { recursive: true });

  // Standard flag after name
  let r = cliRun(home, ['mcpreg', 'add', 'my-write', '--surfaces', 'claude-code', '--', 'node', 'server.js']);
  assert.strictEqual(r.status, 0, r.stderr);

  // Flag BEFORE name must not treat 'claude-code' as the server name
  r = cliRun(home, ['mcpreg', 'add', '--surfaces', 'claude-code', 'before-name', '--', 'node', 'server.js']);
  assert.strictEqual(r.status, 0, r.stderr);

  // --surfaces=a,b form
  r = cliRun(home, ['mcpreg', 'add', '--surfaces=claude-code,gemini', 'eq-form', '--', 'node', 'server.js']);
  assert.strictEqual(r.status, 0, r.stderr);

  const regFile = path.join(home, '.config', 'keyflip', 'mcp-registry.json');
  let reg = readJson(regFile);
  assert.deepStrictEqual(reg['my-write'].surfaces, ['claude-code']);
  assert.ok(reg['before-name'], 'before-name must be registered, not claude-code');
  assert.strictEqual(reg['claude-code'], undefined);
  assert.deepStrictEqual(reg['before-name'].surfaces, ['claude-code']);
  assert.deepStrictEqual(reg['eq-form'].surfaces, ['claude-code', 'gemini']);

  // Unknown surface fails with exit 2 and does not write registry
  r = cliRun(home, ['mcpreg', 'add', 'bad', '--surfaces', 'unknown-agent', '--', 'node', 'server.js']);
  assert.strictEqual(r.status, 2, 'unknown surface must exit 2, got ' + r.status + ': ' + r.stderr);
  assert.strictEqual(readJson(regFile).bad, undefined);

  // Enable on allowed surface succeeds
  r = cliRun(home, ['mcpreg', 'enable', 'my-write', '--surface', 'claude-code']);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(readJson(path.join(home, '.claude.json')).mcpServers['my-write'].command, 'node');

  // Enable on disallowed surface fails with exit 3, names surface + reason, creates no gemini file
  const gemFile = path.join(home, '.gemini', 'settings.json');
  r = cliRun(home, ['mcpreg', 'enable', 'my-write', '--surface', 'gemini']);
  assert.strictEqual(r.status, 3, 'disallowed surface must exit 3, got ' + r.status + ': ' + r.stderr);
  assert.match(r.stderr, /gemini/);
  assert.match(r.stderr, /restricted|allowed|claude-code/i);
  assert.strictEqual(fs.existsSync(gemFile), false);

  // Re-add without --surfaces preserves old surfaces
  r = cliRun(home, ['mcpreg', 'add', 'my-write', '--', 'node', 'server2.js']);
  assert.strictEqual(r.status, 0, r.stderr);
  reg = readJson(regFile);
  assert.deepStrictEqual(reg['my-write'].surfaces, ['claude-code']);
  assert.deepStrictEqual(reg['my-write'].args, ['server2.js']);

  // Re-add with --surfaces all clears surfaces
  r = cliRun(home, ['mcpreg', 'add', 'my-write', '--surfaces', 'all', '--', 'node', 'server2.js']);
  assert.strictEqual(r.status, 0, r.stderr);
  reg = readJson(regFile);
  assert.strictEqual(Object.prototype.hasOwnProperty.call(reg['my-write'], 'surfaces'), false);

  // Unit + MCP error code checks
  const ctx = mkCtxWithCleanup(t);
  mcpreg.add(ctx, 'my-write', { command: 'node', args: ['s.js'], surfaces: ['claude-code'] });
  assert.throws(
    function () {
      mcpreg.setEnabled(ctx, 'my-write', 'gemini', true);
    },
    function (err) {
      assert.strictEqual(err.code, 'E_SURFACE_RESTRICTED');
      assert.strictEqual(err.surface, 'gemini');
      assert.deepStrictEqual(err.allowedSurfaces, ['claude-code']);
      return true;
    },
  );
  await assert.rejects(
    function () {
      return toolByName('keyflip_mcpreg_enable').run(ctx, {
        name: 'my-write',
        surface: 'gemini',
        enabled: true,
        confirm: true,
      });
    },
    function (err) {
      assert.strictEqual(err.code, 'E_SURFACE_RESTRICTED');
      return true;
    },
  );
});

test('K2: importLive and CLI mcpreg import preserve surfaces and never spread restricted entries', function (t) {
  const ctx = mkCtxWithCleanup(t);
  mcpreg.add(ctx, 'restricted-srv', {
    command: 'node',
    args: ['srv.js'],
    surfaces: ['claude-code'],
  });
  const gemFile = writeJson(path.join(ctx.home, '.gemini', 'settings.json'), {
    theme: 'Default',
    mcpServers: {
      'restricted-srv': { command: 'node', args: ['srv-from-gemini.js'], env: { MODE: 'ro' } },
    },
  });
  fs.mkdirSync(path.join(ctx.home, '.cursor'), { recursive: true });
  const gemSnapshot = fs.readFileSync(gemFile, 'utf8');

  const imported = mcpreg.importLive(ctx);
  assert.ok(imported.indexOf('restricted-srv') !== -1);
  assert.deepStrictEqual(mcpreg.readReg(ctx)['restricted-srv'].surfaces, ['claude-code']);
  assert.strictEqual(fs.readFileSync(gemFile, 'utf8'), gemSnapshot);
  assert.strictEqual(fs.existsSync(path.join(ctx.home, '.cursor', 'mcp.json')), false);
  assert.throws(
    function () {
      mcpreg.setEnabled(ctx, 'restricted-srv', 'gemini', true);
    },
    function (err) {
      return err && err.code === 'E_SURFACE_RESTRICTED';
    },
  );

  // Also check via CLI `mcpreg import`
  const home = mkHome(t);
  let r = cliRun(home, ['mcpreg', 'add', 'restricted-srv', '--surfaces', 'claude-code', '--', 'node', 'srv.js']);
  assert.strictEqual(r.status, 0, r.stderr);
  const cliGem = writeJson(path.join(home, '.gemini', 'settings.json'), {
    theme: 'Default',
    mcpServers: {
      'restricted-srv': { command: 'node', args: ['srv-from-gemini.js'] },
    },
  });
  const cliGemSnapshot = fs.readFileSync(cliGem, 'utf8');
  r = cliRun(home, ['mcpreg', 'import']);
  assert.strictEqual(r.status, 0, r.stderr);
  const reg = readJson(path.join(home, '.config', 'keyflip', 'mcp-registry.json'));
  assert.deepStrictEqual(reg['restricted-srv'].surfaces, ['claude-code']);
  assert.strictEqual(fs.readFileSync(cliGem, 'utf8'), cliGemSnapshot);
  r = cliRun(home, ['mcpreg', 'enable', 'restricted-srv', '--surface', 'gemini']);
  assert.strictEqual(r.status, 3);
});

test('K3: mcpreg list --json and keyflip_mcpreg_list redact env values and paths', async function (t) {
  const CANARY = 'CANARY_' + 'SECRET_' + '987654';
  const home = mkHome(t);
  const ctx = makeCtx({ home: home });
  mcpreg.add(ctx, 'secret-srv', {
    command: '/opt/tools/bin/node',
    args: ['/opt/tools/secret-path/server.js'],
    env: { API_TOKEN_SAMPLE: CANARY, MODE: 'ro' },
    surfaces: ['claude-code'],
  });
  assert.strictEqual(mcpreg.setEnabled(ctx, 'secret-srv', 'claude-code', true), 'applied');

  const r = cliRun(home, ['mcpreg', 'list', '--json']);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(r.stdout.indexOf(CANARY), -1, 'stdout must not leak env value');
  assert.strictEqual(r.stderr.indexOf(CANARY), -1, 'stderr must not leak env value');
  const parsed = JSON.parse(r.stdout);
  assert.ok(Array.isArray(parsed.servers));
  assert.ok(Array.isArray(parsed.surfaces));
  const row = parsed.servers.find(function (s) {
    return s.name === 'secret-srv';
  });
  assert.deepStrictEqual(row, {
    name: 'secret-srv',
    command: 'node',
    surfaces: ['claude-code'],
    enabledOn: ['claude-code'],
    envNames: ['API_TOKEN_SAMPLE', 'MODE'],
  });
  assert.strictEqual(JSON.stringify(parsed.servers).indexOf('/opt/tools/bin'), -1);

  const mcpList = await toolByName('keyflip_mcpreg_list').run(ctx);
  assert.strictEqual(JSON.stringify(mcpList).indexOf(CANARY), -1, 'MCP list must not leak env value');
  assert.deepStrictEqual(
    mcpList.servers.find(function (s) {
      return s.name === 'secret-srv';
    }),
    {
      name: 'secret-srv',
      command: 'node',
      surfaces: ['claude-code'],
      enabledOn: ['claude-code'],
      envNames: ['API_TOKEN_SAMPLE', 'MODE'],
    },
  );

  const mcpSet = await toolByName('keyflip_mcpreg_set').run(ctx, {
    name: 'secret-two',
    command: '/usr/local/bin/python3',
    args: ['-m', 'srv'],
    env: { TOKEN: CANARY },
    surfaces: ['claude-code'],
    confirm: true,
  });
  assert.strictEqual(JSON.stringify(mcpSet).indexOf(CANARY), -1, 'MCP set response must not echo env value');
  assert.deepStrictEqual(mcpreg.readReg(ctx)['secret-two'].surfaces, ['claude-code']);
});

test('K4: legacy registry without surfaces stays compatible and byte-identical when re-added without --surfaces', function (t) {
  const ctx = mkCtxWithCleanup(t);
  const regPath = path.join(ctx.configDir, 'mcp-registry.json');
  const legacyObj = {
    legacy: {
      args: ['s.js'],
      command: 'node',
      env: {},
    },
  };
  fs.writeFileSync(regPath, JSON.stringify(legacyObj, null, 2) + '\n', { mode: 0o600 });
  const beforeBytes = fs.readFileSync(regPath, 'utf8');

  const items = mcpreg.list(ctx);
  assert.strictEqual(items.length, 1);
  assert.strictEqual(Object.prototype.hasOwnProperty.call(items[0], 'surfaces'), false);

  const pub = mcpreg.listPublic(ctx);
  assert.deepStrictEqual(pub, [
    {
      name: 'legacy',
      command: 'node',
      surfaces: null,
      enabledOn: [],
      envNames: [],
    },
  ]);

  fs.mkdirSync(path.join(ctx.home, '.gemini'), { recursive: true });
  assert.strictEqual(mcpreg.setEnabled(ctx, 'legacy', 'claude-code', true), 'applied');
  assert.strictEqual(mcpreg.setEnabled(ctx, 'legacy', 'gemini', true), 'applied');

  mcpreg.add(ctx, 'legacy', { command: 'node', args: ['s.js'], env: {} });
  assert.strictEqual(fs.readFileSync(regPath, 'utf8'), beforeBytes);
});

test('K6: all-surface enable (CLI no flags & MCP surface=all) skips disallowed surfaces without error', async function (t) {
  const home = mkHome(t);
  fs.mkdirSync(path.join(home, '.gemini'), { recursive: true });
  fs.mkdirSync(path.join(home, '.cursor'), { recursive: true });

  let r = cliRun(home, ['mcpreg', 'add', 'scoped', '--surfaces', 'claude-code', '--', 'node', 's.js']);
  assert.strictEqual(r.status, 0, r.stderr);

  r = cliRun(home, ['mcpreg', 'enable', 'scoped']);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(readJson(path.join(home, '.claude.json')).mcpServers.scoped.command, 'node');
  assert.strictEqual(fs.existsSync(path.join(home, '.gemini', 'settings.json')), false);
  assert.strictEqual(fs.existsSync(path.join(home, '.cursor', 'mcp.json')), false);
  assert.match(r.stdout, /gemini:\s+skipped \(restricted\)/);
  assert.match(r.stdout, /cursor:\s+skipped \(restricted\)/);

  const ctx = mkCtxWithCleanup(t);
  fs.mkdirSync(path.join(ctx.home, '.gemini'), { recursive: true });
  fs.mkdirSync(path.join(ctx.home, '.cursor'), { recursive: true });
  mcpreg.add(ctx, 'scoped', { command: 'node', args: ['s.js'], surfaces: ['claude-code'] });
  const res = await toolByName('keyflip_mcpreg_enable').run(ctx, {
    name: 'scoped',
    surface: 'all',
    enabled: true,
    confirm: true,
  });
  assert.strictEqual(res.results['claude-code'], 'applied');
  assert.strictEqual(res.results.gemini, 'skipped-restricted');
  assert.strictEqual(res.results.cursor, 'skipped-restricted');
  assert.strictEqual(fs.existsSync(path.join(ctx.home, '.gemini', 'settings.json')), false);
});

test('K7: explicit disable on a non-listed surface and remove() remain allowed', function (t) {
  const home = mkHome(t);
  const gemFile = writeJson(path.join(home, '.gemini', 'settings.json'), {
    mcpServers: {
      scoped: { command: 'node', args: ['s.js'], env: {} },
    },
  });
  writeJson(path.join(home, '.claude.json'), {
    mcpServers: {
      scoped: { command: 'node', args: ['s.js'], env: {} },
    },
  });

  let r = cliRun(home, ['mcpreg', 'add', 'scoped', '--surfaces', 'claude-code', '--', 'node', 's.js']);
  assert.strictEqual(r.status, 0, r.stderr);

  r = cliRun(home, ['mcpreg', 'disable', 'scoped', '--surface', 'gemini']);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(readJson(gemFile).mcpServers.scoped, undefined);
  assert.strictEqual(readJson(path.join(home, '.claude.json')).mcpServers.scoped.command, 'node');

  // Re-plant on gemini and verify mcpreg.remove unhooks both
  const ctx = makeCtx({ home: home });
  writeJson(gemFile, {
    mcpServers: {
      scoped: { command: 'node', args: ['s.js'], env: {} },
    },
  });
  mcpreg.remove(ctx, 'scoped');
  assert.strictEqual(readJson(gemFile).mcpServers.scoped, undefined);
  assert.strictEqual(readJson(path.join(home, '.claude.json')).mcpServers.scoped, undefined);
});
