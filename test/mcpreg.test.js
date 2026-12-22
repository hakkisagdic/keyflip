// Cross-agent MCP projection: one registry, every agent config keyflip can write safely.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import * as mcpreg from '../src/mcpreg.js';
import { makeCtx, assertPrivateMode } from './helpers.js';

function write(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(obj, null, 2));
  return file;
}
function read(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

test('cursor: creates ~/.cursor/mcp.json when Cursor is installed, keeps other keys, disable deletes only ours', function () {
  const ctx = makeCtx();
  fs.mkdirSync(path.join(ctx.home, '.cursor'), { recursive: true });
  const file = path.join(ctx.home, '.cursor', 'mcp.json');
  mcpreg.add(ctx, 'files', { command: 'npx', args: ['-y', 'server-filesystem'] });
  assert.strictEqual(mcpreg.setEnabled(ctx, 'files', 'cursor', true), 'applied');
  let cfg = read(file);
  assert.deepStrictEqual(cfg.mcpServers.files, { command: 'npx', args: ['-y', 'server-filesystem'], env: {} });
  assertPrivateMode(file);
  // A neighbour key survives an enable and a disable.
  mcpreg.add(ctx, 'other', { command: 'node', args: ['x.js'] });
  mcpreg.setEnabled(ctx, 'other', 'cursor', true);
  mcpreg.setEnabled(ctx, 'files', 'cursor', false);
  cfg = read(file);
  assert.strictEqual(cfg.mcpServers.files, undefined);
  assert.strictEqual(cfg.mcpServers.other.command, 'node');
});

test('Windows: npx/node/npm get a `cmd /c` head, other commands do not — in both shapes', function () {
  const ctx = makeCtx({ platform: 'win32' });
  fs.mkdirSync(path.join(ctx.home, '.cursor'), { recursive: true });
  const opencode = write(path.join(ctx.home, '.config', 'opencode', 'opencode.json'), {});
  mcpreg.add(ctx, 'npxsrv', { command: 'npx', args: ['-y', 'pkg'], env: { A: '1' } });
  mcpreg.add(ctx, 'nodesrv', { command: 'node', args: ['s.js'] });
  mcpreg.add(ctx, 'other', { command: 'uvx', args: ['x'] });
  ['npxsrv', 'nodesrv', 'other'].forEach(function (n) {
    assert.strictEqual(mcpreg.setEnabled(ctx, n, 'cursor', true), 'applied');
    assert.strictEqual(mcpreg.setEnabled(ctx, n, 'opencode', true), 'applied');
  });
  const cfg = read(path.join(ctx.home, '.cursor', 'mcp.json'));
  assert.deepStrictEqual(cfg.mcpServers.npxsrv, { command: 'cmd', args: ['/c', 'npx', '-y', 'pkg'], env: { A: '1' } });
  assert.deepStrictEqual(cfg.mcpServers.nodesrv, { command: 'cmd', args: ['/c', 'node', 's.js'], env: {} });
  assert.deepStrictEqual(cfg.mcpServers.other, { command: 'uvx', args: ['x'], env: {} });
  // opencode wants ONE argv array, so the wrapper travels at its head.
  const oc = read(opencode);
  assert.deepStrictEqual(oc.mcp.npxsrv, {
    type: 'local',
    command: ['cmd', '/c', 'npx', '-y', 'pkg'],
    environment: { A: '1' },
  });
  assert.deepStrictEqual(oc.mcp.other.command, ['uvx', 'x']);
});

test('kiro: never invents a config for an agent that is not on this machine', function () {
  const ctx = makeCtx();
  mcpreg.add(ctx, 'files', { command: 'node', args: ['s.js'] });
  assert.strictEqual(mcpreg.setEnabled(ctx, 'files', 'kiro', true), 'skipped-not-installed');
  assert.strictEqual(fs.existsSync(path.join(ctx.home, '.kiro', 'settings', 'mcp.json')), false);
  // Installed → the documented user-scope file is created.
  fs.mkdirSync(path.join(ctx.home, '.kiro'), { recursive: true });
  assert.strictEqual(mcpreg.setEnabled(ctx, 'files', 'kiro', true), 'applied');
  assert.strictEqual(read(path.join(ctx.home, '.kiro', 'settings', 'mcp.json')).mcpServers.files.command, 'node');
});

test('gemini: an existing settings.json survives with every unrelated key', function () {
  const ctx = makeCtx();
  const file = write(path.join(ctx.home, '.gemini', 'settings.json'), {
    theme: 'Default',
    security: { auth: { selectedType: 'oauth-personal' } },
    mcpServers: { existing: { command: 'uvx', args: ['x'] } },
  });
  mcpreg.add(ctx, 'keyflip', { command: '/usr/bin/node', args: ['/opt/keyflip/bin/keyflip.js', 'mcp'] });
  assert.strictEqual(mcpreg.setEnabled(ctx, 'keyflip', 'gemini', true), 'applied');
  const cfg = read(file);
  assert.strictEqual(cfg.theme, 'Default');
  assert.strictEqual(cfg.security.auth.selectedType, 'oauth-personal');
  assert.strictEqual(cfg.mcpServers.existing.command, 'uvx');
  assert.deepStrictEqual(cfg.mcpServers.keyflip.args, ['/opt/keyflip/bin/keyflip.js', 'mcp']);
});

test('opencode: servers go under mcp in its own shape, in opencode.json or opencode.jsonc, comments kept', function () {
  const ctx = makeCtx();
  const dir = path.join(ctx.home, '.config', 'opencode');
  fs.mkdirSync(dir, { recursive: true });
  const file = write(path.join(dir, 'opencode.json'), { $schema: 'https://opencode.ai/config.json', model: 'x' });
  mcpreg.add(ctx, 'files', { command: 'npx', args: ['-y', 'server-filesystem'] });
  assert.strictEqual(mcpreg.setEnabled(ctx, 'files', 'opencode', true), 'applied');
  let cfg = read(file);
  assert.strictEqual(cfg.model, 'x');
  assert.deepStrictEqual(cfg.mcp.files, { type: 'local', command: ['npx', '-y', 'server-filesystem'] });
  mcpreg.setEnabled(ctx, 'files', 'opencode', false);
  cfg = read(file);
  assert.deepStrictEqual(cfg.mcp, {});

  // Only opencode.jsonc: the server goes in, and the user's comments and layout stay (FAB-1904).
  const ctx2 = makeCtx();
  const dir2 = path.join(ctx2.home, '.config', 'opencode');
  fs.mkdirSync(dir2, { recursive: true });
  const jsonc = path.join(dir2, 'opencode.jsonc');
  const mine =
    '{\n  // mine\n  "model": "x", // why\n  "mcp": {\n    "own": { "type": "local", "command": ["o"] },\n  },\n}\n';
  fs.writeFileSync(jsonc, mine);
  mcpreg.add(ctx2, 'files', { command: 'npx', args: ['-y', 'x'] });
  assert.strictEqual(mcpreg.setEnabled(ctx2, 'files', 'opencode', true), 'applied');
  const out = fs.readFileSync(jsonc, 'utf8');
  assert.ok(out.startsWith(mine.slice(0, mine.indexOf('\n  },'))), 'everything above the new member is as it was');
  assert.match(out, /"files": \{\s+"type": "local",\s+"command": \[\s+"npx",\s+"-y",\s+"x"\s+\]\s+\},/);
  assert.deepStrictEqual(mcpreg.surfaces(ctx2).filter((r) => r.id === 'opencode')[0].servers, ['files']);
  mcpreg.setEnabled(ctx2, 'files', 'opencode', false);
  assert.strictEqual(fs.readFileSync(jsonc, 'utf8'), mine);
  assert.strictEqual(fs.existsSync(path.join(dir2, 'opencode.json')), false);
});

test('devin/windsurf: only an EXISTING file is edited, whichever version wrote it', function () {
  const ctx = makeCtx();
  fs.mkdirSync(path.join(ctx.home, '.windsurf'), { recursive: true });
  mcpreg.add(ctx, 'files', { command: 'node', args: ['s.js'] });
  assert.strictEqual(mcpreg.setEnabled(ctx, 'files', 'devin', true), 'skipped-no-config');
  const legacy = write(path.join(ctx.home, '.codeium', 'windsurf', 'mcp_config.json'), { mcpServers: {} });
  assert.strictEqual(mcpreg.setEnabled(ctx, 'files', 'devin', true), 'applied');
  assert.strictEqual(read(legacy).mcpServers.files.command, 'node');
});

test('a corrupt foreign config aborts instead of being overwritten', function () {
  const ctx = makeCtx();
  const dir = path.join(ctx.home, '.cursor');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'mcp.json');
  fs.writeFileSync(file, '{ not json');
  mcpreg.add(ctx, 'files', { command: 'node', args: ['s.js'] });
  assert.throws(function () {
    mcpreg.setEnabled(ctx, 'files', 'cursor', true);
  }, /not valid JSON/);
  assert.strictEqual(fs.readFileSync(file, 'utf8'), '{ not json');
});

test('an unknown surface is refused by name, and the error lists what is known', function () {
  const ctx = makeCtx();
  mcpreg.add(ctx, 'files', { command: 'node', args: ['s.js'] });
  assert.throws(function () {
    mcpreg.setEnabled(ctx, 'files', 'claude-web', true);
  }, /unknown MCP surface.*cursor/);
});

test('surfaces(): ready rows name their servers; unwritable agents are listed WITH a reason', function () {
  const ctx = makeCtx();
  const cursor = write(path.join(ctx.home, '.cursor', 'mcp.json'), { mcpServers: { mine: { command: 'node' } } });
  assert.ok(cursor);
  mcpreg.add(ctx, 'mine', { command: 'node', args: [] });
  const rows = mcpreg.surfaces(ctx);
  const byId = {};
  rows.forEach(function (r) {
    byId[r.id] = r;
  });
  assert.strictEqual(byId.cursor.state, 'ready');
  assert.deepStrictEqual(byId.cursor.servers, ['mine']);
  assert.strictEqual(byId.kiro.state, 'not-installed');
  assert.strictEqual(byId.opencode.state, 'not-installed');
  // Installed but with no config yet is its own state — the file does not exist, so it must not
  // be reported as if it did.
  fs.mkdirSync(path.join(ctx.home, '.kiro'), { recursive: true });
  assert.strictEqual(mcpreg.surfaces(ctx).filter((r) => r.id === 'kiro')[0].state, 'will-create');
  mcpreg.setEnabled(ctx, 'mine', 'kiro', true);
  assert.strictEqual(mcpreg.surfaces(ctx).filter((r) => r.id === 'kiro')[0].state, 'ready');
  assert.strictEqual(byId.codex.state, 'not-installed');
  ['continue', 'copilot'].forEach(function (id) {
    assert.strictEqual(byId[id].supported, false);
    assert.ok(byId[id].reason && byId[id].reason.length > 10, id + ' must say why');
  });
});

test('remove() unhooks every surface it was projected into', function () {
  const ctx = makeCtx();
  const cur = write(path.join(ctx.home, '.cursor', 'mcp.json'), { mcpServers: {} });
  const gem = write(path.join(ctx.home, '.gemini', 'settings.json'), { mcpServers: {} });
  mcpreg.add(ctx, 'gone', { command: 'node', args: ['s.js'] });
  mcpreg.setEnabled(ctx, 'gone', 'cursor', true);
  mcpreg.setEnabled(ctx, 'gone', 'gemini', true);
  mcpreg.remove(ctx, 'gone');
  assert.strictEqual(read(cur).mcpServers.gone, undefined);
  assert.strictEqual(read(gem).mcpServers.gone, undefined);
  assert.strictEqual(mcpreg.list(ctx).length, 0);
});

test('remove() of a name that is not registered says so and changes nothing', function () {
  const ctx = makeCtx();
  mcpreg.add(ctx, 'kept', { command: 'node', args: ['s.js'] });
  for (const name of ['nope', 'toString']) assert.throws(() => mcpreg.remove(ctx, name), /nothing was removed/);
  assert.deepStrictEqual(
    mcpreg.list(ctx).map((r) => r.name),
    ['kept'],
  );
});

test('importLive() reads mcpServers and opencode’s mcp shape into one registry', function () {
  const ctx = makeCtx();
  write(path.join(ctx.home, '.cursor', 'mcp.json'), {
    mcpServers: { ctx7: { command: 'npx', args: ['-y', 'ctx7'] } },
  });
  write(path.join(ctx.home, '.config', 'opencode', 'opencode.json'), {
    mcp: { files: { type: 'local', command: ['node', 'files.js'], environment: { ROOT: '/tmp' } } },
  });
  const got = mcpreg.importLive(ctx);
  assert.deepStrictEqual(got.sort(), ['ctx7', 'files']);
  const reg = mcpreg.readReg(ctx);
  assert.deepStrictEqual(reg.files, { command: 'node', args: ['files.js'], env: { ROOT: '/tmp' } });
  assert.strictEqual(reg.ctx7.command, 'npx');
});

test('command-code: creates ~/.commandcode/mcp.json only when the tool is installed, 0600', function () {
  const ctx = makeCtx();
  mcpreg.add(ctx, 'files', { command: 'node', args: ['s.js'] });
  assert.strictEqual(mcpreg.setEnabled(ctx, 'files', 'command-code', true), 'skipped-not-installed');
  assert.strictEqual(fs.existsSync(path.join(ctx.home, '.commandcode', 'mcp.json')), false);
  fs.mkdirSync(path.join(ctx.home, '.commandcode'), { recursive: true });
  assert.strictEqual(mcpreg.surfaces(ctx).filter((r) => r.id === 'command-code')[0].state, 'will-create');
  assert.strictEqual(mcpreg.setEnabled(ctx, 'files', 'command-code', true), 'applied');
  const file = path.join(ctx.home, '.commandcode', 'mcp.json');
  assert.deepStrictEqual(read(file).mcpServers.files, { command: 'node', args: ['s.js'], env: {} });
  assertPrivateMode(file);
  assert.strictEqual(mcpreg.surfaces(ctx).filter((r) => r.id === 'command-code')[0].state, 'ready');
  mcpreg.setEnabled(ctx, 'files', 'command-code', false);
  assert.deepStrictEqual(read(file).mcpServers, {});
});

test('command-code: an unparseable mcp.json aborts instead of being replaced by {}', function () {
  const ctx = makeCtx();
  const dir = path.join(ctx.home, '.commandcode');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'mcp.json');
  fs.writeFileSync(file, '{ broken');
  mcpreg.add(ctx, 'files', { command: 'node', args: ['s.js'] });
  assert.throws(function () {
    mcpreg.setEnabled(ctx, 'files', 'command-code', true);
  }, /not valid JSON/);
  assert.strictEqual(fs.readFileSync(file, 'utf8'), '{ broken');
});

test('Antigravity (agy) is a projected surface; Qoder is listed as not projected, with the reason', function () {
  const ctx = makeCtx();
  mcpreg.add(ctx, 'keyflip', { command: 'keyflip', args: ['mcp'] });
  assert.strictEqual(mcpreg.surfaces(ctx).filter((r) => r.id === 'antigravity')[0].state, 'not-installed');
  const file = write(path.join(ctx.home, '.gemini', 'antigravity', 'mcp_config.json'), {
    mcpServers: { other: { command: 'x' } },
  });
  assert.strictEqual(mcpreg.setEnabled(ctx, 'keyflip', 'antigravity', true), 'applied');
  const cfg = read(file);
  assert.deepStrictEqual(Object.keys(cfg.mcpServers).sort(), ['keyflip', 'other'], 'other servers are kept');
  const qoder = mcpreg.surfaces(ctx).filter((r) => r.id === 'qoder')[0];
  assert.strictEqual(qoder.supported, false);
  assert.ok(qoder.reason.length > 10);
});

const NO_LINKS = process.platform === 'win32' ? 'making a symlink needs a privilege on Windows' : false;

test(
  'a config that is a symlink into a dotfiles folder is written there, and stays a link',
  { skip: NO_LINKS },
  function () {
    const ctx = makeCtx();
    ctx.codexHome = path.join(ctx.home, '.codex');
    const dir = path.join(ctx.home, 'repo');
    const dot = path.join(ctx.home, 'dotfiles');
    fs.mkdirSync(dir);
    const link = function (file, name, text, mode) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.mkdirSync(dot, { recursive: true });
      fs.rmSync(file, { force: true });
      fs.writeFileSync(path.join(dot, name), text, { mode: mode });
      fs.symlinkSync(path.relative(path.dirname(file), path.join(dot, name)), file);
      return [file, path.join(dot, name), mode];
    };
    const links = [
      link(path.join(ctx.home, '.cursor', 'mcp.json'), 'cursor.json', '{"theme":"x"}', 0o644),
      link(
        path.join(ctx.home, '.config', 'opencode', 'opencode.jsonc'),
        'oc.jsonc',
        '{\n  // mine\n  "a": 1\n}\n',
        0o600,
      ),
      link(path.join(ctx.codexHome, 'config.toml'), 'config.toml', '# mine\nmodel = "x"\n', 0o644),
      link(ctx.claudeConfigPath, 'claude.json', '{"userID":"u"}', 0o600),
      link(path.join(dir, '.mcp.json'), 'mcp.json', '{"mcpServers":{}}', 0o644),
    ];
    mcpreg.add(ctx, 'srv', { command: 'srv-command' });
    ['cursor', 'opencode', 'codex', 'claude-code'].forEach((s) =>
      assert.strictEqual(mcpreg.setEnabled(ctx, 'srv', s, true), 'applied'),
    );
    mcpreg.setScoped(ctx, 'srv', 'project', dir, true);
    mcpreg.setScoped(ctx, 'srv', 'local', dir, true);
    links.forEach(function ([file, real, mode]) {
      assert.ok(fs.lstatSync(file).isSymbolicLink(), file + ' is still a link');
      assert.ok(fs.readFileSync(real, 'utf8').includes('srv-command'), real + ' was written');
      assert.strictEqual(fs.statSync(real).mode & 0o777, mode, real);
    });
    assert.ok(fs.readFileSync(links[1][1], 'utf8').includes('// mine'));
    mcpreg.remove(ctx, 'srv');
    links.slice(0, 3).forEach(function ([file, real]) {
      assert.ok(fs.lstatSync(file).isSymbolicLink());
      assert.strictEqual(fs.readFileSync(real, 'utf8').includes('srv-command'), false);
    });
    assert.deepStrictEqual(
      fs.readdirSync(dot).filter((n) => n.includes('.tmp-')),
      [],
    );
  },
);

test(
  'a config that is a link to nothing is an error with the link and its target, and stays as it is',
  { skip: NO_LINKS },
  function () {
    const ctx = makeCtx();
    ctx.codexHome = path.join(ctx.home, '.codex');
    const gone = path.join(ctx.home, 'gone');
    const files = {
      cursor: path.join(ctx.home, '.cursor', 'mcp.json'),
      opencode: path.join(ctx.home, '.config', 'opencode', 'opencode.jsonc'),
      codex: path.join(ctx.codexHome, 'config.toml'),
      'claude-code': ctx.claudeConfigPath,
    };
    mcpreg.add(ctx, 'srv', { command: 'x' });
    Object.keys(files).forEach(function (s) {
      fs.mkdirSync(path.dirname(files[s]), { recursive: true });
      fs.rmSync(files[s], { force: true });
      fs.symlinkSync(gone, files[s]);
      assert.throws(
        () => mcpreg.setEnabled(ctx, 'srv', s, true),
        (e) => e.message.includes(files[s] + ' is a symbolic link to ' + gone + ', which does not exist'),
        s,
      );
      assert.strictEqual(fs.readlinkSync(files[s]), gone);
    });
    assert.strictEqual(fs.existsSync(gone), false);
    assert.strictEqual(mcpreg.surfaces(ctx).find((r) => r.id === 'cursor').state, 'unreadable');
  },
);
