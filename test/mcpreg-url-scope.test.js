// FAB-1904, the registry's gaps: servers reached by URL, Claude Code's project scopes, an update that keeps
// what it does not mention, and Codex's TOML config.
import test from 'node:test';
import assert from 'node:assert';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import * as mcpreg from '../src/mcpreg.js';
import * as mcp from '../src/mcp.js';
import { REDACTED } from '../src/redact.js';
import { makeCtx, homeEnv, assertPrivateMode } from './helpers.js';

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'keyflip.js');
const URL_ = 'https://mcp.example.com/mcp';

function mkCtx(t, overrides) {
  const ctx = makeCtx(overrides);
  ctx.home = fs.realpathSync(ctx.home); // macOS: the temp folder is behind a symlink
  ctx.codexHome = path.join(ctx.home, '.codex');
  t.after(() => fs.rmSync(ctx.home, { recursive: true, force: true }));
  return ctx;
}
function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof text === 'string' ? text : JSON.stringify(text, null, 2));
  return file;
}
function read(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}
function cli(ctx, args, cwd) {
  const env = Object.assign(homeEnv(ctx.home), { KEYFLIP_VCS: 'off', CODEX_HOME: ctx.codexHome });
  return spawnSync(process.execPath, [BIN].concat(args), { encoding: 'utf8', cwd: cwd || ctx.home, env: env });
}

test('add --url registers a remote server; a report shows neither its query nor its header values', function (t) {
  const ctx = mkCtx(t);
  let r = cli(ctx, ['mcpreg', 'add', 'vk', '--url', URL_ + '?k=FAKE-query', '--headers-helper', 'print-headers']);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.deepStrictEqual(mcpreg.readReg(ctx).vk, {
    type: 'http',
    url: URL_ + '?k=FAKE-query',
    headersHelper: 'print-headers',
  });
  mcpreg.add(ctx, 'vk', { url: URL_ + '?k=FAKE-query', headers: { 'X-Key': 'FAKE-header' } });
  assert.strictEqual(mcpreg.readReg(ctx).vk.headersHelper, 'print-headers', 'what is not mentioned stays');
  r = cli(ctx, ['mcpreg', 'list', '--json']);
  assert.strictEqual(r.stdout.indexOf('FAKE-'), -1);
  const row = JSON.parse(r.stdout).servers[0];
  assert.deepStrictEqual([row.type, row.url, row.headerNames, row.headersHelper], ['http', URL_, ['X-Key'], true]);
  assert.strictEqual(cli(ctx, ['mcpreg', 'list']).stdout.indexOf('FAKE-'), -1);

  assert.strictEqual(cli(ctx, ['mcpreg', 'add', 'sse', '--url', URL_, '--transport', 'sse']).status, 0);
  assert.strictEqual(mcpreg.readReg(ctx).sse.type, 'sse');
  [
    ['add', 'x', '--url', 'ftp://h/'],
    ['add', 'x', '--url', URL_, '--transport', 'ws'],
    ['add', 'x', '--transport', 'http', '--surfaces', 'cursor'],
    ['add', 'x', '--url', URL_, '--surfaces', 'nowhere'],
    ['add', 'x', '--surfaces', 'cursor'],
  ].forEach((a) => assert.strictEqual(cli(ctx, ['mcpreg'].concat(a)).status, 2, a.join(' ')));
  assert.deepStrictEqual(Object.keys(mcpreg.readReg(ctx)).sort(), ['sse', 'vk']);
});

test('a URL server is written in each agent’s own form, and an agent that cannot take it says why', function (t) {
  const ctx = mkCtx(t, { appDataDir: true });
  ['.cursor', '.kiro', '.gemini/antigravity', '.commandcode', '.codex'].forEach((d) =>
    fs.mkdirSync(path.join(ctx.home, d), { recursive: true }),
  );
  write(path.join(ctx.home, '.config/devin/mcp_config.json'), {});
  write(path.join(ctx.home, '.config/opencode/opencode.json'), {});
  write(mcpreg.desktopConfigPath(ctx), {});
  const headers = { 'X-A': 'b' };
  mcpreg.add(ctx, 'web', { url: URL_, headers: headers });
  mcpreg.add(ctx, 'old', { url: URL_, type: 'sse' });
  mcpreg.add(ctx, 'helper', { url: URL_, headersHelper: 'h' });
  mcpreg.add(ctx, 'ref', { url: URL_, headers: { 'X-A': '${NAME}' } });
  const got = {};
  mcpreg.TARGET_IDS.forEach(function (id) {
    got[id] = ['web', 'old', 'helper', 'ref'].map((n) => mcpreg.setEnabled(ctx, n, id, true).replace('skipped-', ''));
  });
  assert.deepStrictEqual(got, {
    'claude-code': ['applied', 'applied', 'applied', 'applied'],
    'claude-desktop': ['stdio-only', 'stdio-only', 'stdio-only', 'stdio-only'],
    cursor: ['applied', 'applied', 'headers-helper', 'variable-in-headers'],
    kiro: ['applied', 'applied', 'headers-helper', 'applied'],
    gemini: ['applied', 'applied', 'headers-helper', 'applied'],
    antigravity: ['applied', 'no-sse', 'headers-helper', 'variable-in-headers'],
    'command-code': ['applied', 'applied', 'headers-helper', 'applied'],
    devin: ['applied', 'applied', 'headers-helper', 'variable-in-headers'],
    opencode: ['applied', 'applied', 'headers-helper', 'variable-in-headers'],
    codex: ['applied', 'no-sse', 'applied', 'variable-in-headers'],
  });
  const web = (rel, key) => read(path.join(ctx.home, rel))[key || 'mcpServers'].web;
  assert.deepStrictEqual(read(ctx.claudeConfigPath).mcpServers.web, { type: 'http', url: URL_, headers: headers });
  assert.deepStrictEqual(read(ctx.claudeConfigPath).mcpServers.helper, { type: 'http', url: URL_, headersHelper: 'h' });
  assert.deepStrictEqual(web('.cursor/mcp.json'), { url: URL_, headers: headers });
  assert.deepStrictEqual(web('.gemini/settings.json'), { httpUrl: URL_, headers: headers });
  assert.deepStrictEqual(read(path.join(ctx.home, '.gemini/settings.json')).mcpServers.old, { url: URL_ });
  assert.deepStrictEqual(web('.gemini/antigravity/mcp_config.json'), { serverUrl: URL_, headers: headers });
  assert.deepStrictEqual(web('.commandcode/mcp.json'), { transport: 'http', url: URL_, headers: headers });
  assert.deepStrictEqual(web('.config/opencode/opencode.json', 'mcp'), { type: 'remote', url: URL_, headers: headers });
  assert.match(
    fs.readFileSync(path.join(ctx.codexHome, 'config.toml'), 'utf8'),
    /\[mcp_servers\.web\]\nurl = "https:\/\/mcp\.example\.com\/mcp"\nhttp_headers = \{ X-A = "b" \}\n/,
  );
  assert.match(
    cli(ctx, ['mcpreg', 'enable', 'helper', '--surface', 'cursor']).stdout,
    /cursor: skipped \(this agent has no headersHelper/,
  );
});

test('import takes URL servers from every form, and leaves out one whose login it cannot hold', function (t) {
  const ctx = mkCtx(t);
  write(ctx.claudeConfigPath, {
    mcpServers: {
      c: { type: 'sse', url: URL_, headersHelper: 'h', timeout: 9 },
      ws: { type: 'ws', url: 'wss://h.example/' },
    },
  });
  write(path.join(ctx.home, '.gemini/settings.json'), { mcpServers: { g1: { httpUrl: URL_ }, g2: { url: URL_ } } });
  write(
    path.join(ctx.home, '.config/opencode/opencode.jsonc'),
    '{ "mcp": { "o": { "type": "remote", "url": "' + URL_ + '", }, } }',
  );
  write(
    path.join(ctx.codexHome, 'config.toml'),
    '[mcp_servers.x]\nurl = "' +
      URL_ +
      '"\nhttp_headers = { A = "b" }\n[mcp_servers.tok]\nurl = "' +
      URL_ +
      '"\nbearer_token_env_var = "T"\n',
  );
  assert.deepStrictEqual(mcpreg.importLive(ctx).sort(), ['c', 'g1', 'g2', 'o', 'x']);
  const reg = mcpreg.readReg(ctx);
  assert.deepStrictEqual(reg.c, { type: 'sse', url: URL_, headersHelper: 'h', timeout: 9 });
  assert.deepStrictEqual([reg.g1.type, reg.g2.type, reg.o.type, reg.x.type], ['http', 'sse', 'http', 'http']);
  assert.deepStrictEqual(reg.x.headers, { A: 'b' });
});

test('add with only --surfaces, and a re-add from the CLI, keep env and unknown fields', function (t) {
  const ctx = mkCtx(t);
  write(path.join(ctx.configDir, 'mcp-registry.json'), {
    s: { command: 'node', args: ['a.js'], env: { K: 'FAKE-value' }, note: 'mine', timeout: 5 },
  });
  let r = cli(ctx, ['mcpreg', 'add', 's', '--surfaces', 'claude-code,cursor']);
  assert.strictEqual(r.status, 0, r.stderr);
  const kept = { env: { K: 'FAKE-value' }, note: 'mine', timeout: 5, surfaces: ['claude-code', 'cursor'] };
  assert.deepStrictEqual(mcpreg.readReg(ctx).s, Object.assign({ command: 'node', args: ['a.js'] }, kept));
  r = cli(ctx, ['mcpreg', 'add', 's', '--', 'bun', 'b.js']);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.deepStrictEqual(mcpreg.readReg(ctx).s, Object.assign({ command: 'bun', args: ['b.js'] }, kept));
  assert.strictEqual(cli(ctx, ['mcpreg', 'add', 's', '--surfaces=all']).status, 0);
  assert.strictEqual(mcpreg.readReg(ctx).s.surfaces, undefined);
  // An env that IS given replaces the old one, and a server that becomes a URL loses its command.
  mcpreg.add(ctx, 's', { command: 'bun', env: {} });
  assert.deepStrictEqual(mcpreg.readReg(ctx).s.env, {});
  mcpreg.add(ctx, 's', { url: URL_ });
  assert.deepStrictEqual(mcpreg.readReg(ctx).s, { type: 'http', url: URL_, note: 'mine', timeout: 5 });
});

test('the MCP tool keeps env too, and takes a URL', async function (t) {
  const ctx = mkCtx(t);
  const set = mcp.TOOLS.filter((x) => x.name === 'keyflip_mcpreg_set')[0];
  mcpreg.add(ctx, 's', { command: 'node', env: { K: 'v' } });
  await set.run(ctx, { name: 's', command: 'bun', confirm: true });
  assert.deepStrictEqual(mcpreg.readReg(ctx).s, { command: 'bun', args: [], env: { K: 'v' } });
  await set.run(ctx, { name: 's', surfaces: ['cursor'], confirm: true });
  assert.deepStrictEqual(mcpreg.readReg(ctx).s.surfaces, ['cursor']);
  const r = await set.run(ctx, { name: 'u', url: URL_ + '?k=FAKE-q', type: 'sse', confirm: true });
  assert.strictEqual(r.entry.url, URL_);
  await assert.rejects(set.run(ctx, { name: 'none', confirm: true }), /needs a command or a url/);
});

test('enable keeps the user’s own fields in an agent’s entry, and takes a disabled mark off', function (t) {
  const ctx = mkCtx(t);
  const file = write(path.join(ctx.home, '.kiro/settings/mcp.json'), {
    mcpServers: { s: { command: 'old', env: { A: '1' }, autoApprove: ['read'], disabled: true } },
  });
  mcpreg.add(ctx, 's', { command: 'node', args: ['a.js'] });
  mcpreg.setEnabled(ctx, 's', 'kiro', true);
  assert.deepStrictEqual(read(file).mcpServers.s, { command: 'node', args: ['a.js'], env: {}, autoApprove: ['read'] });
});

test('codex: enable and disable change one table of config.toml and give the same bytes back', function (t) {
  const ctx = mkCtx(t);
  mcpreg.add(ctx, 's', { command: 'node', args: ['a.js'], env: { K: 'v' } });
  assert.strictEqual(mcpreg.setEnabled(ctx, 's', 'codex', true), 'skipped-not-installed');
  const mine = '# mine\nmodel = "x" # why\n\n[mcp_servers.own]\ncommand = "o"\n';
  const file = write(path.join(ctx.codexHome, 'config.toml'), mine);
  fs.chmodSync(file, 0o600);
  const r = cli(ctx, ['mcpreg', 'enable', 's', '--surface', 'codex']);
  assert.match(r.stdout, /codex: enabled/, r.stderr);
  assert.strictEqual(
    fs.readFileSync(file, 'utf8'),
    mine + '\n[mcp_servers.s]\ncommand = "node"\nargs = ["a.js"]\nenv = { K = "v" }\n',
  );
  assertPrivateMode(file);
  assert.deepStrictEqual(mcpreg.surfaces(ctx).filter((x) => x.id === 'codex')[0].servers, ['s']);
  mcpreg.setEnabled(ctx, 's', 'codex', false);
  assert.strictEqual(fs.readFileSync(file, 'utf8'), mine);

  mcpreg.add(ctx, 'dot.name', { command: 'x' });
  assert.strictEqual(mcpreg.setEnabled(ctx, 'dot.name', 'codex', true), 'skipped-server-name');
  fs.writeFileSync(file, 'broken = \n');
  assert.throws(() => mcpreg.setEnabled(ctx, 's', 'codex', true), /config\.toml: not valid TOML at line 1/);
  assert.strictEqual(fs.readFileSync(file, 'utf8'), 'broken = \n');
  assert.strictEqual(mcpreg.surfaces(ctx).filter((x) => x.id === 'codex')[0].state, 'unreadable');
});

test('opencode: a server that stands in opencode.jsonc is changed there, not doubled in opencode.json', function (t) {
  const ctx = mkCtx(t);
  const json = write(path.join(ctx.home, '.config/opencode/opencode.json'), '{}\n');
  const jsonc = write(
    path.join(ctx.home, '.config/opencode/opencode.jsonc'),
    '{ "mcp": { "s": { "type": "local", "command": ["a"], "enabled": false } } }\n',
  );
  mcpreg.add(ctx, 's', { command: 'b' });
  mcpreg.setEnabled(ctx, 's', 'opencode', true);
  assert.strictEqual(fs.readFileSync(json, 'utf8'), '{}\n');
  assert.deepStrictEqual(read(jsonc).mcp.s, { type: 'local', command: ['b'] });
});

test('--local: the entry goes under the project Claude Code itself would use', function (t) {
  const ctx = mkCtx(t);
  const main = path.join(ctx.home, 'repo');
  const wt = path.join(ctx.home, 'linked');
  fs.mkdirSync(path.join(main, '.git', 'worktrees', 'linked'), { recursive: true });
  fs.mkdirSync(path.join(main, 'deep', 'er'), { recursive: true });
  write(path.join(wt, '.git'), 'gitdir: ' + path.join(main, '.git', 'worktrees', 'linked') + '\n');
  write(path.join(main, 'sub', '.git'), 'gitdir: ' + path.join(main, '.git', 'modules', 'sub') + '\n');
  fs.mkdirSync(path.join(ctx.home, 'plain'));
  assert.strictEqual(mcpreg.claudeProjectKey(path.join(main, 'deep', 'er')), main);
  assert.strictEqual(mcpreg.claudeProjectKey(wt), main, 'a linked worktree belongs to its main checkout');
  assert.strictEqual(
    mcpreg.claudeProjectKey(path.join(main, 'sub')),
    path.join(main, 'sub'),
    'a submodule is its own project',
  );
  assert.strictEqual(mcpreg.claudeProjectKey(path.join(ctx.home, 'plain')), path.join(ctx.home, 'plain'));

  write(ctx.claudeConfigPath, {
    userID: 'u',
    projects: { [main]: { hasTrustDialogAccepted: true } },
    mcpServers: { g: { command: 'g' } },
  });
  mcpreg.add(ctx, 's', { command: 'node', env: { K: 'FAKE-value' } });
  const r = cli(ctx, ['mcpreg', 'enable', 's', '--local'], wt);
  assert.strictEqual(r.status, 0, r.stderr);
  const cfg = read(ctx.claudeConfigPath);
  assert.deepStrictEqual(cfg.projects[main], {
    hasTrustDialogAccepted: true,
    mcpServers: { s: { command: 'node', args: [], env: { K: 'FAKE-value' } } },
  });
  assert.deepStrictEqual([cfg.userID, cfg.mcpServers], ['u', { g: { command: 'g' } }]);
  assert.strictEqual(cli(ctx, ['mcpreg', 'disable', 's', '--local', '--dir', main]).status, 0);
  assert.deepStrictEqual(read(ctx.claudeConfigPath).projects[main].mcpServers, {});
});

test('--project: .mcp.json names variables, never their values', function (t) {
  const ctx = mkCtx(t);
  const dir = path.join(ctx.home, 'repo');
  const file = write(path.join(dir, '.mcp.json'), { mcpServers: { team: { command: 't' } } });
  mcpreg.add(ctx, 's', { command: 'node', env: { K: 'FAKE-value', R: '${OTHER}' } });
  let r = cli(ctx, ['mcpreg', 'enable', 's', '--project'], dir);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stdout, /set them where Claude Code starts: K\n/);
  assert.deepStrictEqual(read(file).mcpServers, {
    team: { command: 't' },
    s: { command: 'node', args: [], env: { K: '${K}', R: '${OTHER}' } },
  });
  mcpreg.add(ctx, 'h', { url: URL_, headers: { Authorization: 'FAKE-header' } });
  r = cli(ctx, ['mcpreg', 'enable', 'h', '--project'], dir);
  assert.strictEqual(r.status, 1);
  assert.match(r.stderr, /header value of Authorization would be written into \.mcp\.json/);
  mcpreg.add(ctx, 's', { surfaces: ['cursor'] });
  assert.strictEqual(cli(ctx, ['mcpreg', 'enable', 's', '--project'], dir).status, 3);
  assert.strictEqual(cli(ctx, ['mcpreg', 'enable', 's', '--project', '--local'], dir).status, 2);
  assert.strictEqual(cli(ctx, ['mcpreg', 'disable', 's', '--project'], dir).status, 0);
  assert.deepStrictEqual(read(file).mcpServers, { team: { command: 't' } });
  const none = path.join(ctx.home, 'none');
  fs.mkdirSync(none);
  mcpreg.setScoped(ctx, 's', 'project', none, false);
  assert.strictEqual(fs.existsSync(path.join(none, '.mcp.json')), false, 'disable creates nothing');
});

test('--project refuses a secret in the URL or the arguments, and writes nothing', function (t) {
  const ctx = mkCtx(t);
  const dir = path.join(ctx.home, 'repo');
  const file = path.join(dir, '.mcp.json');
  fs.mkdirSync(dir);
  [
    { url: URL_ + '?token=FAKE-plain' },
    { url: 'https://user:FAKE-plain@mcp.example.com/mcp' },
    { command: 'srv', args: ['--api-key', 'FAKE-plain'] },
    { command: 'srv', args: ['--token=FAKE-plain'] },
    { command: 'npx', args: ['mcp-remote', URL_, '--header', 'X-Api-Key: FAKE-plain'] },
  ].forEach(function (def) {
    mcpreg.add(ctx, 's', def);
    const r = cli(ctx, ['mcpreg', 'enable', 's', '--project'], dir);
    assert.strictEqual(r.status, 1, JSON.stringify(def));
    assert.match(r.stderr, /written into \.mcp\.json.*environment variable reference like \$\{NAME\}/);
    assert.strictEqual((r.stdout + r.stderr).indexOf('FAKE-plain'), -1);
    assert.strictEqual(fs.existsSync(file), false);
  });
  const def = { url: URL_ + '?token=${T}', headers: { Authorization: 'Bearer ${T}' } };
  mcpreg.add(ctx, 'ok', def);
  mcpreg.setScoped(ctx, 'ok', 'project', dir, true);
  assert.deepStrictEqual(read(file).mcpServers.ok, Object.assign({ type: 'http' }, def));
  // a reference beside a secret, or with a secret as its default, is not a reference
  mcpreg.add(ctx, 'env', { command: 'x', env: { DB: 'postgres://u:FAKE-plain@${HOST}/d', TOKEN: '${T:-FAKE-plain}' } });
  mcpreg.setScoped(ctx, 'env', 'project', dir, true);
  assert.deepStrictEqual(read(file).mcpServers.env.env, { DB: '${DB}', TOKEN: '${TOKEN}' });
  mcpreg.add(ctx, 'ok', { url: URL_, headers: { Authorization: 'FAKE-plain${T}' } });
  assert.throws(() => mcpreg.setScoped(ctx, 'ok', 'project', dir, true), /header value of Authorization/);
  // whatever the name says about the value
  mcpreg.add(ctx, 'env', { command: 'x', env: { MY_SETTING: 'FAKE-plain-${FOO}' } });
  mcpreg.setScoped(ctx, 'env', 'project', dir, true);
  assert.deepStrictEqual(read(file).mcpServers.env.env, { MY_SETTING: '${MY_SETTING}' });
  mcpreg.add(ctx, 'named', { url: URL_, headers: { 'X-Auth-Header': '${TOKEN:-FAKE-plain}' } });
  assert.throws(() => mcpreg.setScoped(ctx, 'named', 'project', dir, true), /header value of X-Auth-Header/);
  assert.strictEqual(fs.readFileSync(file, 'utf8').indexOf('FAKE-plain'), -1);
});

test('a report shows only the usual endpoint names of a URL’s path', function (t) {
  const ctx = mkCtx(t);
  const shown = function (url) {
    mcpreg.add(ctx, 's', { url: url });
    return mcpreg.listPublic(ctx)[0].url;
  };
  const host = 'https://mcp.example.com';
  [crypto.randomUUID(), crypto.randomBytes(24).toString('base64url'), 'FAKE-plain'].forEach((part) =>
    assert.strictEqual(shown(host + '/api/' + part + '/mcp'), host + '/api/' + REDACTED + '/mcp'),
  );
  ['/', '/mcp', '/sse/', '/v1/mcp', '/v1beta2/messages'].forEach((p) => assert.strictEqual(shown(host + p), host + p));
});
