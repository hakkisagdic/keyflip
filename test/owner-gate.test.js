// Touch ID or the Mac password before a saved login leaves, an account is deleted or remote access is opened (FAB-728).
// The macOS window is never opened here: every command goes to a stand-in (ctx.run), and the test guard refuses the
// real osascript besides.
import test from 'node:test';
import assert from 'node:assert';
import cp from 'child_process';
import fs from 'fs';
import path from 'path';
import { PassThrough } from 'stream';
import { makeCtx, tmpdir } from './helpers.js';
import * as backup from '../src/backup.js';
import * as cli from '../src/cli.js';
import * as config from '../src/config.js';
import * as core from '../src/core.js';
import * as fleet from '../src/fleet.js';
import * as lan from '../src/lantransfer.js';
import * as lock from '../src/lock.js';
import * as mcp from '../src/mcp.js';
import * as mcpauth from '../src/mcpauth.js';
import * as mcphttp from '../src/mcphttp.js';
import * as menu from '../src/menu.js';
import * as ownergate from '../src/ownergate.js';
import * as profiles from '../src/profiles.js';
import * as provider from '../src/provider.js';
import * as relayserver from '../src/relayserver.js';
import * as share from '../src/share.js';
import * as swarm from '../src/swarm.js';
import * as sync from '../src/sync.js';
import * as transfer from '../src/transfer.js';
import * as vcs from '../src/vcs.js';

const KEY = 'security.touchId';
const LOGIN = (n) => JSON.stringify({ claudeAiOauth: { accessToken: 'FAKE-' + n, refreshToken: 'FAKE-r-' + n } });
// What the stand-in for osascript gives back for each answer of the owner.
const said = (word) => ({ code: 0, stdout: 'keyflip-owner:' + word + '\n', stderr: '', error: null, timedOut: false });
const ANSWERS = {
  yes: said('yes'),
  refused: said('refused'),
  cancelled: said('cancelled'),
  timeout: { code: 1, stdout: '', stderr: '', error: new Error('ETIMEDOUT'), timedOut: true },
  unavailable: said('no-password'),
};
const NOES = Object.keys(ANSWERS).filter((a) => a !== 'yes');

// A Mac with two accounts, one of every other kind, and the setting on. asked: what the window said each time.
function machine(o) {
  o = o || {};
  const ctx = makeCtx({ platform: o.platform || 'darwin' });
  ctx.env = Object.assign({ HOME: ctx.home }, o.env);
  ctx.asked = [];
  ctx.programs = [];
  ctx.answer = 'yes';
  ctx.run = function (cmd, args) {
    const name = path.basename(String(cmd));
    ctx.programs.push(name);
    if (name === 'launchctl') return { code: 0, stdout: (o.session || 'Aqua') + '\n', stderr: '' };
    if (name !== 'osascript') return { code: 1, stdout: '', stderr: '', error: null };
    const held = fs.readdirSync(ctx.configDir).filter((f) => /^\.lock(-[a-z]+)?$/.test(f));
    assert.deepStrictEqual(held, [], 'the owner is asked while the lock is held');
    ctx.asked.push(args[args.length - 2]);
    if (ctx.answer instanceof Error) throw ctx.answer;
    if (Array.isArray(ctx.answer)) return ANSWERS[ctx.answer.shift()];
    return typeof ctx.answer === 'string' ? ANSWERS[ctx.answer] : ctx.answer;
  };
  ['work', 'home'].forEach(function (n) {
    save(ctx, n);
  });
  provider.add(ctx, 'relay', { baseUrl: 'https://relay.example/v1', key: 'FAKE-provider-key', authScheme: 'bearer' });
  ctx.pass = path.join(ctx.home, 'pass');
  fs.writeFileSync(ctx.pass, 'FAKE-passphrase');
  ctx.out = path.join(ctx.home, 'out.json');
  if (o.on !== false) turnOn(ctx);
  return ctx;
}
function save(ctx, n) {
  const email = n + '@example.com';
  profiles.write(ctx.configDir, { name: n, email: email, oauthAccount: { emailAddress: email }, userID: 'u-' + n });
  ctx.store.setProfile(n, LOGIN(n));
}
function turnOn(ctx) {
  const real = ctx.platform;
  ctx.platform = 'darwin';
  config.set(ctx, KEY, 'true');
  ctx.platform = real;
}
const has = (ctx, name) => profiles.exists(ctx.configDir, name) && !!ctx.store.getProfile(name);

// keyflip <argv> in this process -> { ok, text }
async function kf(ctx, ...argv) {
  const text = [];
  const real = { out: process.stdout.write, err: process.stderr.write, code: process.exitCode };
  const into = (stream, write) =>
    function (c, ...more) {
      // The test runner writes its own report as bytes.
      return typeof c === 'string' ? text.push(c) > 0 : write.call(stream, c, ...more);
    };
  process.stdout.write = into(process.stdout, real.out);
  process.stderr.write = into(process.stderr, real.err);
  process.exitCode = undefined;
  try {
    await cli.main(argv, ctx);
    return { ok: !process.exitCode, text: text.join('') };
  } finally {
    process.stdout.write = real.out;
    process.stderr.write = real.err;
    process.exitCode = real.code;
  }
}
async function tool(ctx, name, args, opts) {
  const r = await mcp.handle(
    ctx,
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: name, arguments: Object.assign({ confirm: true }, args) },
    },
    opts || {},
  );
  const text = r.error ? r.error.message : r.result.content.map((c) => c.text).join('\n');
  return { ok: !r.error && !r.result.isError, text: text };
}
async function call(fn) {
  try {
    return { ok: true, text: '', value: await fn() };
  } catch (e) {
    return { ok: false, text: e.message };
  }
}

// A folder that stands for the other side: a WebDAV server on this machine, or a shared folder.
async function dav(t, ctx) {
  const dir = tmpdir();
  const srv = await relayserver.start({ dir: dir, host: '127.0.0.1', port: 0 });
  t.after(() => srv.close());
  ctx.url = 'http://127.0.0.1:' + srv.port + '/kf/blob';
  ctx.there = () => fs.readdirSync(dir).length > 0;
}
function shared(t, ctx) {
  const dir = tmpdir();
  fleet.setConfig(ctx, { dir: dir, name: 'here' });
  const other = makeCtx();
  fleet.setConfig(other, { dir: dir, name: 'there' });
  const b = fleet.bus(other, { passphrase: 'FAKE-passphrase' });
  save(other, 'far');
  fleet.publish(other, b, { withSecrets: true });
  ctx.peer = b.machineId;
  ctx.queued = () => fleet.readInbox(other, b).some((c) => c.type === 'save-account');
  ctx.published = () => fleet.readFleet(other, b).some((s) => s.name === 'here' && s.creds);
  ctx.trusted = () => fleet.isPinned(ctx, b.machineId);
  ctx.invited = function () {
    const r = fleet.invite(other, b, { code: 'ABCDEFGH' });
    fs.writeFileSync(path.join(ctx.home, 'code'), 'ABCDEFGH');
    return r.hostId;
  };
}
function team(t, ctx) {
  ctx.pool = tmpdir();
  ctx.there = () => fs.readdirSync(ctx.pool).length > 0;
}
// The provider in use: its key is in the settings.json of Claude Code, which a bundle takes as it is.
const inUse = (t, ctx) => provider.use(ctx, 'relay');
const RAW = ['--no-accounts', '--no-providers'];
async function receiver(t, c) {
  const other = makeCtx();
  const h = lan.serveReceive(other, {
    port: 0,
    host: '127.0.0.1',
    discovery: false,
    ttlMs: 60000,
    onBundle: function (b) {
      c.arrived = b;
      return {};
    },
  });
  t.after(() => h.close());
  await new Promise((r) => setTimeout(r, 50));
  c.to = ['127.0.0.1:' + (h.port || h.server.address().port), h.code];
}
function relayDir(t, c) {
  c.relay = tmpdir();
  c.there = () => fs.readdirSync(c.relay).length > 0;
  // Somebody fetches it at once, so that the command does not wait for its time.
  const timer = setInterval(function () {
    if (c.there()) fs.readdirSync(c.relay).forEach((f) => fs.rmSync(path.join(c.relay, f), { recursive: true }));
  }, 100);
  t.after(() => clearInterval(timer));
}
// A third machine asks to join with the code that this one gave it.
function joining(t, c) {
  shared(t, c);
  const mine = fleet.invite(c, fleet.bus(c, { passphrase: 'FAKE-passphrase' }), { code: 'ABCDEFGH' }).hostId;
  const other = makeCtx();
  fleet.setConfig(other, { dir: fleet.identity(c).dir, name: 'third' });
  const b = fleet.bus(other, { passphrase: 'FAKE-passphrase', dir: fleet.identity(c).dir });
  fleet.join(other, b, { hostId: mine, code: 'ABCDEFGH' });
  fs.writeFileSync(path.join(c.home, 'code'), 'ABCDEFGH');
  c.accept = ['--accept-join', mine, '--code-file', path.join(c.home, 'code'), '--passphrase-file', c.pass];
  c.trusted = () => fleet.isPinned(c, b.machineId);
  c.seen = () => fleet.readFleet(other, b).some((s) => s.name === 'here');
}
// keyflip with `text` in a pipe: whoever reads it second gets nothing.
async function piped(t, text, fn) {
  const real = fs.readFileSync;
  const m = t.mock.method(fs, 'readFileSync', function (what, ...more) {
    if (what !== 0) return real.call(fs, what, ...more);
    const now = text;
    text = '';
    return now;
  });
  try {
    return await fn();
  } finally {
    m.mock.restore();
  }
}
const written = (ctx) => fs.existsSync(ctx.out);
function surface(ctx, root, name, files) {
  const dir = path.join(ctx.configDir, 'surfaces', root, name);
  fs.mkdirSync(dir, { recursive: true });
  Object.keys(files).forEach((f) => fs.writeFileSync(path.join(dir, f), JSON.stringify(files[f])));
  ctx.saved = () => fs.existsSync(dir);
}
const gone = (ctx) => !ctx.saved();
const META = { name: 'a', slug: 'a', email: 'a@example.com', capturedAt: '2026-01-01T00:00:00.000Z' };

// Every way to one of the three. done: did it happen?
const WAYS = [
  // ---- a saved login leaves this machine ----
  ['export', 'keyflip export', null, (c) => kf(c, 'export', c.out), written],
  ['export', 'keyflip migrate export', null, (c) => kf(c, 'migrate', 'export', c.out), written],
  ['export', 'keyflip_migrate_export', null, (c) => tool(c, 'keyflip_migrate_export', { path: c.out }), written],
  [
    'export',
    'keyflip migrate push',
    dav,
    (c) => kf(c, 'migrate', 'push', '--url', c.url, '--passphrase-file', c.pass),
    (c) => c.there(),
  ],
  [
    'export',
    'keyflip_migrate_push',
    dav,
    (c) => tool(c, 'keyflip_migrate_push', { url: c.url, passphrase_file: c.pass }),
    (c) => c.there(),
  ],
  [
    'export',
    'keyflip sync push',
    dav,
    (c) => kf(c, 'sync', 'push', '--url', c.url, '--passphrase-file', c.pass),
    (c) => c.there(),
  ],
  [
    'export',
    'keyflip_sync_push',
    dav,
    (c) => tool(c, 'keyflip_sync_push', { url: c.url, passphrase_file: c.pass }),
    (c) => c.there(),
  ],
  [
    'export',
    'sync.pushStream',
    dav,
    (c) => call(() => sync.pushStream(c, { url: c.url, passphrase: 'FAKE' })),
    (c) => c.there(),
  ],
  [
    'export',
    'keyflip transfer serve',
    null,
    (c) => call(() => lan.serve(c, { port: 0, host: '127.0.0.1', discovery: false, ttlMs: 60000 })),
    (c, r) => r.ok,
    (r) => r.value.close(),
  ],
  [
    'export',
    'keyflip transfer serve --relay',
    relayDir,
    (c) => kf(c, 'transfer', 'serve', '--relay', c.relay, '--ttl', '15'),
    (c, r) => /uploaded an encrypted bundle/.test(r.text),
  ],
  [
    'export',
    'keyflip transfer push',
    receiver,
    (c) => kf(c, 'transfer', 'push', c.to[0], '--code', c.to[1]),
    (c) => !!c.arrived && c.arrived.accounts.length === 2,
  ],
  [
    'export',
    'keyflip fleet push --with-secrets',
    shared,
    (c) => kf(c, 'fleet', 'push', '--with-secrets', '--passphrase-file', c.pass),
    (c) => c.published(),
  ],
  [
    'export',
    'keyflip_fleet_push with_secrets',
    shared,
    (c) => tool(c, 'keyflip_fleet_push', { passphrase_file: c.pass, with_secrets: true }),
    (c) => c.published(),
  ],
  [
    'export',
    'keyflip fleet send-account',
    shared,
    (c) => kf(c, 'fleet', 'send-account', 'work', '--to', 'there', '--passphrase-file', c.pass),
    (c) => c.queued(),
  ],
  [
    'export',
    'keyflip fleet send-account --from another machine',
    shared,
    (c) => kf(c, 'fleet', 'send-account', 'far', '--from', 'there', '--to', 'there', '--passphrase-file', c.pass),
    (c) => c.queued(),
  ],
  [
    'export',
    'keyflip_fleet_send_account',
    shared,
    (c) => tool(c, 'keyflip_fleet_send_account', { account: 'work', to: 'there', passphrase_file: c.pass }),
    (c) => c.queued(),
  ],
  [
    'export',
    'keyflip team publish',
    team,
    (c) => kf(c, 'team', 'publish', '--dir', c.pool, '--pool', 'p', '--passphrase-file', c.pass),
    (c) => c.there(),
  ],
  [
    'export',
    'keyflip_team_publish',
    team,
    (c) => tool(c, 'keyflip_team_publish', { dir: c.pool, pool: 'p', passphrase_file: c.pass }),
    (c) => c.there(),
  ],
  ['export', 'keyflip share <provider>', null, (c) => kf(c, 'share', 'relay'), (c, r) => /keyflip:\/\/v1/.test(r.text)],
  [
    'export',
    'keyflip_share',
    null,
    (c) => tool(c, 'keyflip_share', { resource: 'provider', name: 'relay' }),
    (c, r) => /keyflip:\/\/v1/.test(r.text),
  ],
  // the config files alone: they are raw copies
  [
    'export',
    'keyflip migrate export --only-config',
    inUse,
    (c) => kf(c, 'migrate', 'export', c.out, '--only-config'),
    (c) => written(c) && /FAKE-provider-key/.test(fs.readFileSync(c.out, 'utf8')),
  ],
  [
    'export',
    'keyflip migrate export --no-accounts --no-providers',
    inUse,
    (c) => kf(c, 'migrate', 'export', c.out, ...RAW),
    written,
  ],
  [
    'export',
    'keyflip migrate push --only-config',
    async function (t, c) {
      inUse(t, c);
      await dav(t, c);
    },
    (c) => kf(c, 'migrate', 'push', '--url', c.url, '--passphrase-file', c.pass, '--only-config'),
    (c) => c.there(),
  ],
  [
    'export',
    'keyflip transfer serve --only-config',
    inUse,
    (c) =>
      call(() =>
        lan.serve(c, {
          ...{ port: 0, host: '127.0.0.1', discovery: false, ttlMs: 60000 },
          ...{ noAccounts: true, noProviders: true, noSessions: true, noMemory: true },
        }),
      ),
    (c, r) => r.ok,
    (r) => r.value.close(),
  ],
  [
    'export',
    'keyflip transfer serve --relay --only-config',
    function (t, c) {
      inUse(t, c);
      relayDir(t, c);
    },
    (c) => kf(c, 'transfer', 'serve', '--relay', c.relay, '--ttl', '15', '--only-config'),
    (c, r) => /uploaded an encrypted bundle/.test(r.text),
  ],
  [
    'export',
    'keyflip transfer push --only-config',
    async function (t, c) {
      inUse(t, c);
      await receiver(t, c);
    },
    (c) => kf(c, 'transfer', 'push', c.to[0], '--code', c.to[1], '--only-config'),
    (c) => !!c.arrived && /FAKE-provider-key/.test(c.arrived.config.claudeSettings),
  ],
  // the passphrase in a pipe, which gives it only once
  [
    'export',
    'keyflip fleet push --with-secrets --passphrase-file -',
    shared,
    (c, t) => piped(t, 'FAKE-passphrase\n', () => kf(c, 'fleet', 'push', '--with-secrets', '--passphrase-file', '-')),
    (c) => c.published(),
  ],

  // ---- a saved account is deleted ----
  ['remove', 'keyflip remove', null, (c) => kf(c, 'remove', 'work', '--force'), (c) => !has(c, 'work')],
  [
    'remove',
    'keyflip_account_remove',
    null,
    (c) => tool(c, 'keyflip_account_remove', { name: 'work' }),
    (c) => !has(c, 'work'),
  ],
  [
    'remove',
    'keyflip provider remove',
    null,
    (c) => kf(c, 'provider', 'remove', 'relay', '--force'),
    (c) => !provider.exists(c, 'relay'),
  ],
  [
    'remove',
    'keyflip_provider_remove',
    null,
    (c) => tool(c, 'keyflip_provider_remove', { name: 'relay' }),
    (c) => !provider.exists(c, 'relay'),
  ],
  ['remove', 'keyflip reset', null, (c) => kf(c, 'reset', '--force'), (c) => !has(c, 'work')],
  [
    'remove',
    'keyflip uninstall --purge',
    null,
    (c) => kf(c, 'uninstall', '--purge', '--force'),
    (c) => !has(c, 'work'),
  ],
  [
    'remove',
    'keyflip kiro remove',
    (t, c) => surface(c, 'kiro', 'a', { 'meta.json': META }),
    (c) => kf(c, 'kiro', 'remove', 'a', '--force'),
    gone,
  ],
  [
    'remove',
    'keyflip commandcode remove',
    (t, c) => surface(c, 'command-code', 'a', { 'meta.json': META, 'auth.json': {} }),
    (c) => kf(c, 'commandcode', 'remove', 'a', '--force'),
    gone,
  ],
  [
    'remove',
    'keyflip_commandcode_remove',
    (t, c) => surface(c, 'command-code', 'a', { 'meta.json': META, 'auth.json': {} }),
    (c) => tool(c, 'keyflip_commandcode_remove', { account: 'a' }),
    gone,
  ],
  [
    'remove',
    'keyflip grok remove',
    (t, c) => surface(c, 'grok', 'a', { 'meta.json': META, 'settings.json': {} }),
    (c) => kf(c, 'grok', 'remove', 'a', '--force'),
    gone,
  ],
  [
    'remove',
    'keyflip_cli_surface_remove',
    (t, c) => surface(c, 'grok', 'a', { 'meta.json': META, 'settings.json': {} }),
    (c) => tool(c, 'keyflip_cli_surface_remove', { surface: 'grok', account: 'a' }),
    gone,
  ],
  [
    'remove',
    'keyflip chatgpt remove',
    (t, c) => surface(c, 'codex', 'a', { 'meta.json': META, 'auth.json': {} }),
    (c) => kf(c, 'chatgpt', 'remove', 'a', '--force'),
    gone,
  ],
  [
    'remove',
    'keyflip qoder remove',
    (t, c) => surface(c, 'qoder', 'a', { 'meta.json': META }),
    (c) => kf(c, 'qoder', 'remove', 'a', '--force'),
    gone,
  ],
  [
    'remove',
    'keyflip antigravity remove',
    (t, c) => surface(c, 'antigravity', 'a', { 'meta.json': META }),
    (c) => kf(c, 'antigravity', 'remove', 'a', '--force'),
    gone,
  ],
  ['remove', 'keyflip kiro apikey remove', kiroKey, (c) => kf(c, 'kiro', 'apikey', 'remove', 'a'), gone],
  [
    'remove',
    'keyflip_kiro_apikey_remove',
    kiroKey,
    (c) => tool(c, 'keyflip_kiro_apikey_remove', { account: 'a' }),
    gone,
  ],
  [
    'remove',
    'keyflip api remove',
    function (t, c) {
      const f = path.join(c.configDir, 'api-accounts.json');
      fs.writeFileSync(f, JSON.stringify({ accounts: [{ id: 'a', label: 'a', kind: 'admin' }] }));
      c.saved = () => JSON.parse(fs.readFileSync(f, 'utf8')).accounts.length > 0;
    },
    (c) => kf(c, 'api', 'remove', 'a'),
    gone,
  ],
  ['remove', 'the menu: [d]', null, (c) => viaMenu(c), (c) => !has(c, 'work')],

  // ---- remote access is opened ----
  [
    'remote',
    'keyflip mcp passwd',
    null,
    (c) => call(() => mcpauth.setPassword(c, 'FAKE-password-1')),
    (c) => mcpauth.hasPassword(c),
  ],
  [
    'remote',
    'keyflip mcp token new',
    null,
    (c) => kf(c, 'mcp', 'token', 'new'),
    (c) => mcpauth.listStaticTokens(c).length > 0,
  ],
  [
    'remote',
    'keyflip mcp --http',
    function (t, c) {
      fs.rmSync(path.join(c.configDir, '.config-owner.json'), { force: true }); // the password was set before
      mcpauth.setPassword(c, 'FAKE-password-1');
      if (c.wasOn) turnOn(c);
    },
    (c) => call(() => mcphttp.start(c, { port: 0, allowedTools: new Set(['keyflip_list']) })),
    (c, r) => r.ok,
    (r) => r.value.close(),
  ],
  [
    'remote',
    'keyflip fleet trust',
    shared,
    (c) => kf(c, 'fleet', 'trust', 'there', '--passphrase-file', c.pass),
    (c) => c.trusted(),
  ],
  [
    'remote',
    'keyflip_fleet_trust',
    shared,
    (c) => tool(c, 'keyflip_fleet_trust', { machine: 'there', passphrase_file: c.pass }),
    (c) => c.trusted(),
  ],
  [
    'remote',
    'keyflip fleet join',
    shared,
    (c) => kf(c, 'fleet', 'join', c.invited(), '--code', 'ABCDEFGH', '--passphrase-file', c.pass),
    (c) => c.trusted(),
  ],
  [
    'remote',
    'keyflip fleet push --accept-join',
    joining,
    (c) => kf(c, 'fleet', 'push', ...c.accept),
    (c) => c.trusted(),
  ],
  [
    'remote',
    'keyflip swarm trust',
    shared,
    (c) => kf(c, 'swarm', 'trust', 'there', '--passphrase-file', c.pass),
    (c) => swarm.isExecTrusted(c, c.peer),
  ],
  [
    'remote',
    'keyflip swarm trust --passphrase-file -',
    shared,
    (c, t) => piped(t, 'FAKE-passphrase\n', () => kf(c, 'swarm', 'trust', 'there', '--passphrase-file', '-')),
    (c) => swarm.isExecTrusted(c, c.peer),
  ],
  [
    'remote',
    'keyflip transfer serve --receive',
    null,
    (c) => call(() => lan.serveReceive(c, { port: 0, host: '127.0.0.1', discovery: false, ttlMs: 60000 })),
    (c, r) => r.ok,
    (r) => r.value.close(),
  ],

  // ---- the question is turned off ----
  ['off', 'keyflip config set', null, (c) => kf(c, 'config', 'set', KEY, 'false'), (c) => config.get(c, KEY) === false],
  ['off', 'keyflip config unset', null, (c) => kf(c, 'config', 'unset', KEY), (c) => config.get(c, KEY) === false],
  [
    'off',
    'keyflip_config_set',
    null,
    (c) => tool(c, 'keyflip_config_set', { key: KEY, value: 'false' }),
    (c) => config.get(c, KEY) === false,
  ],
  [
    'off',
    'keyflip_config_unset',
    null,
    (c) => tool(c, 'keyflip_config_unset', { key: KEY }),
    (c) => config.get(c, KEY) === false,
  ],
];
function kiroKey(t, c) {
  const f = path.join(c.configDir, 'kiro-apikey', 'a.json');
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify({ account: 'a', service: 'FAKE-service', owned: false }));
  c.saved = () => fs.existsSync(f);
}
async function viaMenu(c) {
  const input = new PassThrough();
  let out = '';
  const running = menu.runMenuLine(c, { input: input, out: { write: (x) => ((out += x), true) } });
  const at = core.listProfiles(c).find((e) => e.name === 'work').index;
  input.write('d\n' + at + '\ny\n');
  input.end();
  const r = await call(() => running);
  return { ok: r.ok && /removed: work/.test(out), text: r.text + out };
}
const WINDOW = {
  export: /^export saved logins from keyflip/,
  remove: /^delete a saved account from keyflip \(/,
  remote: /^open remote access to keyflip \(/,
  off: /^turn off the Touch ID question of keyflip$/,
};

for (const [deed, name, setup, act, done, close] of WAYS) {
  const go = async function (t, o, answer) {
    const ctx = machine(o);
    ctx.wasOn = o.on !== false;
    if (setup) await setup(t, ctx);
    assert.ok(!done(ctx, { ok: false, text: '' }) || o.on === false, 'the start already looks done');
    ctx.asked.length = 0;
    ctx.programs.length = 0;
    ctx.answer = answer;
    const r = await act(ctx, t);
    const did = done(ctx, r);
    if (did && r.ok && close) await close(r);
    return { ctx: ctx, r: r, did: did };
  };

  test(name + ': asked once; only a yes lets it happen', async function (t) {
    const yes = await go(t, {}, 'yes');
    assert.ok(yes.did, 'not done after a yes: ' + yes.r.text);
    assert.strictEqual(yes.ctx.asked.length, 1, JSON.stringify(yes.ctx.asked));
    assert.match(yes.ctx.asked[0], WINDOW[deed]);
    for (const no of NOES) {
      const r = await go(t, {}, no);
      assert.ok(!r.did, 'done after: ' + no);
      assert.strictEqual(r.ctx.asked.length, 1, no);
      assert.strictEqual(r.r.ok, false, no + ' looks like a success: ' + r.r.text);
      assert.match(r.r.text, /not done: security\.touchId is on/, no);
    }
  });

  if (deed !== 'off')
    test(name + ': with the setting off nothing is asked and no program for it is started', async function (t) {
      const r = await go(t, { on: false }, 'refused');
      assert.ok(r.did, r.r.text);
      assert.deepStrictEqual(r.ctx.asked, []);
      assert.ok(!r.ctx.programs.includes('launchctl'));
    });
}

test('off by default, kept as a permission of this machine, and not in config.json', function () {
  const ctx = machine({ on: false });
  assert.strictEqual(config.get(ctx, KEY), false);
  assert.strictEqual(ownergate.state(ctx), 'off');
  config.set(ctx, KEY, 'on');
  assert.strictEqual(ownergate.state(ctx), 'on', 'the gate reads the file that config.js writes');
  assert.deepStrictEqual(ctx.asked, [], 'turning it on asks nothing');
  assert.ok(!fs.existsSync(path.join(ctx.configDir, 'config.json')));
});

test('an older backup does not turn it off', function () {
  const ctx = machine({ on: false });
  config.set(ctx, 'autoswitch.threshold', '80');
  backup.create(ctx);
  turnOn(ctx);
  backup.restore(ctx, '1');
  assert.strictEqual(ownergate.state(ctx), 'on');
});

test('where nobody can be asked nothing is asked and nothing is done, and the reason is said', async function () {
  for (const [o, why] of [
    [{ env: { SSH_CONNECTION: '192.0.2.1 1 192.0.2.2 22' } }, /SSH session/],
    [{ env: { SSH_TTY: '/dev/ttys001' } }, /SSH session/],
    [{ env: { XPC_SERVICE_NAME: 'com.example.keyflip-job' } }, /background service/],
    [{ session: 'Background' }, /no desktop session/],
    [{ platform: 'linux' }, /macOS only/],
    [{ platform: 'win32' }, /macOS only/],
  ]) {
    const ctx = machine(o);
    for (const r of [
      await kf(ctx, 'export', ctx.out),
      await kf(ctx, 'remove', 'work', '--force'),
      await kf(ctx, 'mcp', 'token', 'new'),
    ]) {
      assert.strictEqual(r.ok, false);
      assert.match(r.text, why);
    }
    assert.ok(!written(ctx) && has(ctx, 'work') && !mcpauth.listStaticTokens(ctx).length);
    assert.deepStrictEqual(ctx.asked, [], JSON.stringify(o));
  }
});

test('a terminal and a program of the desktop can be asked', async function () {
  for (const job of ['0', 'application.com.example.terminal.1.2']) {
    const ctx = machine({ env: { XPC_SERVICE_NAME: job } });
    assert.ok((await kf(ctx, 'export', ctx.out)).ok, job);
    assert.strictEqual(ctx.asked.length, 1);
  }
});

test('a client of the remote MCP server opens no window on this Mac and gets nothing', async function () {
  const ctx = machine();
  const r = await tool(ctx, 'keyflip_migrate_export', { path: ctx.out }, { remote: true });
  assert.strictEqual(r.ok, false);
  assert.match(r.text, /remote MCP/);
  const off = await tool(ctx, 'keyflip_config_set', { key: KEY, value: 'false' }, { remote: true });
  assert.strictEqual(off.ok, false);
  assert.deepStrictEqual(ctx.asked, []);
  assert.ok(!written(ctx));
  assert.strictEqual(ownergate.state(ctx), 'on');
});

test('a gate that fails is a no: odd answers, a program that crashes, a settings file that cannot be read', async function () {
  const odd = (stdout, more) => Object.assign({ code: 0, stdout: stdout, stderr: '', error: null }, more);
  for (const answer of [
    new Error('spawn failed'),
    odd(''),
    odd('yes'),
    odd('true'),
    odd('keyflip-owner:yes\nkeyflip-owner:refused'),
    odd('keyflip-owner:constructor'),
    odd('keyflip-owner:yes', { code: 1 }),
    odd('keyflip-owner:yes', { error: new Error('ENOENT') }),
    odd('keyflip-owner:yes', { timedOut: true }),
    null,
    Promise.resolve(ANSWERS.yes),
  ]) {
    const ctx = machine();
    ctx.answer = answer;
    const r = await kf(ctx, 'export', ctx.out);
    assert.ok(!r.ok && !written(ctx), String(answer && answer.stdout));
    assert.match(r.text, /not done/);
  }
  for (const text of ['{', '[]', 'null', '{"security.touchId":"true"}', '{"security.touchId":1}']) {
    const ctx = machine();
    const file = path.join(ctx.configDir, '.config-owner.json');
    fs.writeFileSync(file, text);
    for (const r of [
      await kf(ctx, 'export', ctx.out),
      // Each of these would write the file anew, without the value that nobody understood.
      await kf(ctx, 'config', 'set', KEY, 'false'),
      await kf(ctx, 'config', 'set', 'mcp.accountSwitch', 'agent'),
    ])
      assert.strictEqual(r.ok, false, text);
    assert.strictEqual(fs.readFileSync(file, 'utf8'), text);
    assert.ok(!written(ctx));
    assert.deepStrictEqual(ctx.asked, []);
  }
});

test('the real osascript is not reachable from a test, and that is a no too', function () {
  const ctx = machine();
  const run = ctx.run;
  delete ctx.run;
  ctx.env.SSH_TTY = 'x'; // and it is not even tried
  assert.throws(() => core.removeProfile(ctx, 'work'), /SSH session/);
  ctx.run = run;
  assert.ok(has(ctx, 'work'));
});

test('it cannot be turned on outside macOS', async function () {
  for (const p of ['linux', 'win32']) {
    const ctx = machine({ on: false, platform: p });
    const r = await kf(ctx, 'config', 'set', KEY, 'true');
    assert.strictEqual(r.ok, false);
    assert.match(r.text, /works on macOS only/);
    assert.strictEqual(ownergate.state(ctx), 'off');
    assert.ok((await kf(ctx, 'config', 'set', KEY, 'false')).ok);
  }
});

test('the window says what it is for, in one line, whatever the name holds', async function () {
  const ctx = machine();
  ownergate.need(ctx, 'remove', 'x', 'a\n\u001b[31m' + 'b'.repeat(500));
  assert.match(ctx.asked[0], /^delete a saved account from keyflip \(a {2}\[31mb+\)$/);
  assert.ok(ctx.asked[0].length < 220);
});

test('a yes for one account is no yes for another, nor for the next time', async function () {
  const ctx = machine();
  let n = 0;
  await ownergate.guarded(ctx, async function () {
    n++;
    ownergate.need(ctx, 'remove', 'claude/work', 'work');
    ownergate.need(ctx, 'remove', 'claude/work', 'work');
    ownergate.need(ctx, 'remove', 'claude/home', 'home');
  });
  assert.strictEqual(n, 3);
  assert.strictEqual(ctx.asked.length, 2);
  await ownergate.guarded(ctx, async () => ownergate.need(ctx, 'remove', 'claude/work', 'work'));
  assert.strictEqual(ctx.asked.length, 3);
});

test('what is not one of the three is not asked about', async function (t) {
  const ctx = machine();
  ctx.answer = 'refused';
  // a switch, as a person and as the background work does it
  core.performSwitch(ctx, 'work');
  assert.ok((await kf(ctx, 'home', '--cli-only')).ok || core.listProfiles(ctx).length === 2);
  // a link without a key, a pointer to an account, sessions alone, nothing to export
  assert.match(share.build(ctx, 'provider', 'relay', { noSecrets: true }), /^keyflip:/);
  assert.match(share.build(ctx, 'account', 'work'), /^keyflip:/);
  const r = await kf(ctx, 'migrate', 'export', ctx.out, '--only-sessions');
  assert.ok(r.ok || /nothing to migrate/.test(r.text), r.text);
  assert.ok((await tool(ctx, 'keyflip_list', {})).ok);
  // the fleet status without logins, and a setting that is not this one
  shared(t, ctx);
  assert.ok((await kf(ctx, 'fleet', 'push', '--passphrase-file', ctx.pass)).ok);
  assert.ok((await kf(ctx, 'config', 'set', 'mcp.accountSwitch', 'agent')).ok);
  assert.ok((await kf(ctx, 'config', 'set', KEY, 'true')).ok);
  assert.deepStrictEqual(ctx.asked, []);
});

test('a pull still makes its safety copy of the logins here, and asks nothing for it', function () {
  const ctx = machine();
  ctx.answer = 'refused';
  const other = makeCtx();
  save(other, 'far');
  sync.apply(ctx, { _bundle: transfer.buildExport(other).envelope }, {});
  const dir = path.join(ctx.configDir, 'pre-sync-backups');
  const copy = JSON.parse(fs.readFileSync(path.join(dir, fs.readdirSync(dir)[0]), 'utf8'));
  assert.strictEqual(copy.accounts.length, 2);
  assert.deepStrictEqual(ctx.asked, []);
});

test('a relay that other machines can reach is asked about, one for this machine is not', async function () {
  const ctx = machine();
  // 192.0.2.1 is an address this machine does not have: after a yes the server itself cannot start.
  for (const no of NOES) {
    ctx.answer = no;
    const r = await kf(ctx, 'transfer', 'relay', '--host', '192.0.2.1', '--allow-open');
    assert.strictEqual(r.ok, false);
    assert.match(r.text, /not done: security\.touchId/);
  }
  assert.strictEqual(ctx.asked.length, NOES.length);
  ctx.answer = 'yes';
  const r = await kf(ctx, 'transfer', 'relay', '--host', '192.0.2.1', '--allow-open');
  assert.doesNotMatch(r.text, /not done/);
  assert.strictEqual(ctx.asked.length, NOES.length + 1);
  // Without --allow-open and a password the relay refuses by itself on a host like that, and starts on this one.
  ctx.asked.length = 0;
  const busy = await relayserver.start({ dir: tmpdir(), host: '127.0.0.1', port: 0 });
  const own = await kf(ctx, 'transfer', 'relay', '--port', String(busy.port));
  await busy.close();
  assert.doesNotMatch(own.text, /not done/);
  assert.deepStrictEqual(ctx.asked, []);
});

test('the command line says its lines once, although it starts again after the answer', async function () {
  const ctx = machine();
  const r = await kf(ctx, 'reset', '--force');
  assert.strictEqual(r.text.split('DELETES all keyflip data').length, 2, r.text);
  assert.ok(!(await lockLeft(ctx)));
});
test('the question on the terminal and the one of macOS both count, each asked once and without the lock', async function () {
  for (const [typed, answer, left] of [
    ['y', 'yes', false],
    ['y', 'refused', true],
    ['n', 'yes', true],
  ]) {
    const ctx = machine();
    ctx.answer = answer;
    const was = Object.getOwnPropertyDescriptor(process, 'stdin');
    const input = Object.assign(new PassThrough(), { isTTY: true });
    Object.defineProperty(process, 'stdin', { value: input, configurable: true });
    input.write(typed + '\n');
    let r;
    try {
      r = await kf(ctx, 'remove', 'work');
    } finally {
      Object.defineProperty(process, 'stdin', was);
    }
    assert.strictEqual(has(ctx, 'work'), left, typed + ' ' + answer + ' ' + r.text);
    assert.strictEqual(r.text.split('Delete account').length, 2, r.text);
    assert.strictEqual(ctx.asked.length, typed === 'y' ? 1 : 0);
  }
});

test('the window counts the config files, and the note of a bundle with them alone promises nothing', async function (t) {
  const ctx = machine();
  inUse(t, ctx);
  const r = await kf(ctx, 'migrate', 'export', ctx.out, '--only-config');
  assert.match(ctx.asked[0], /0 account\(s\), 0 provider key\(s\), 1 config file\(s\) that can hold keys/);
  assert.match(r.text, /MAY CONTAIN SECRETS/);
  assert.doesNotMatch(r.text, /No account\/provider secrets/);
});

test('fleet push --with-secrets --accept-join: both questions come before anything is written', async function (t) {
  for (const [answers, asked] of [
    [['yes', 'refused'], 2],
    [['refused'], 1],
    [['yes', 'yes'], 2],
  ]) {
    const ctx = machine();
    joining(t, ctx);
    const all = answers.every((a) => a === 'yes');
    ctx.answer = answers.slice();
    const r = await kf(ctx, 'fleet', 'push', '--with-secrets', ...ctx.accept);
    assert.strictEqual(r.ok, all, r.text);
    assert.strictEqual(ctx.asked.length, asked, JSON.stringify(ctx.asked));
    assert.deepStrictEqual([ctx.seen(), ctx.trusted()], [all, all], answers.join());
  }
});

// ---- what was taken back stays so, whatever is brought back ----
const TRUST = ['swarm.json', 'fleet-known.json'];
function withHistory(t) {
  const was = process.env.KEYFLIP_VCS;
  delete process.env.KEYFLIP_VCS;
  t.after(() => (was === undefined ? delete process.env.KEYFLIP_VCS : (process.env.KEYFLIP_VCS = was)));
  return vcs.gitAvailable();
}
// Two entries: in the first one a machine is let in, in the second one no more. older: made by a keyflip that had both
// files in its history and its backups.
function takenBack(t, older) {
  const ctx = machine({ on: false });
  shared(t, ctx);
  const at = (f) => path.join(ctx.configDir, f);
  const git = (...args) => assert.strictEqual(vcsGit(ctx, args).status, 0, args.join(' '));
  const entry = function (label) {
    if (!older) return vcs.autoCommit(ctx, label);
    fs.writeFileSync(at('.gitignore'), 'creds/\n.config-owner.json\n');
    git('add', '-A');
    git('commit', '-q', '-m', label);
  };
  vcs.ensureRepo(ctx);
  fs.mkdirSync(at('skills/mine'), { recursive: true });
  TRUST.forEach((f) => fs.writeFileSync(at('skills/mine/' + f), 'ONE'));
  config.set(ctx, 'autoswitch.threshold', '80');
  swarm.trustExec(ctx, ctx.peer);
  fleet.trustKey(ctx, ctx.peer, fleet.publicKey(ctx));
  const open = TRUST.map((f) => fs.readFileSync(at(f), 'utf8'));
  entry('let in');
  ctx.ref = vcs.log(ctx, 1)[0].ref;
  const snap = backup.create(ctx, { keep: Infinity });
  if (older) TRUST.forEach((f, i) => fs.writeFileSync(path.join(snap.path, f), open[i]));
  ctx.snap = snap;
  config.set(ctx, 'autoswitch.threshold', '70');
  TRUST.forEach((f) => fs.writeFileSync(at('skills/mine/' + f), 'TWO'));
  swarm.untrustExec(ctx, ctx.peer);
  fs.writeFileSync(at('fleet-known.json'), '{}');
  entry('taken back');
  turnOn(ctx);
  ctx.answer = 'refused';
  ctx.open = () => [swarm.isExecTrusted(ctx, ctx.peer), ctx.trusted()];
  assert.deepStrictEqual(ctx.open(), [false, false]);
  return ctx;
}
const vcsGit = (ctx, args) =>
  cp.spawnSync(
    'git',
    ['-C', ctx.configDir, '-c', 'user.name=x', '-c', 'user.email=x@example.com', '-c', 'commit.gpgsign=false'].concat(
      args,
    ),
  );
for (const [name, act] of [
  ['keyflip undo', (c) => kf(c, 'undo')],
  ['keyflip_undo', (c) => tool(c, 'keyflip_undo', {})],
  ['keyflip restore', (c) => kf(c, 'restore', c.ref)],
  ['keyflip_restore', (c) => tool(c, 'keyflip_restore', { ref: c.ref })],
  ['keyflip backup restore', (c) => kf(c, 'backup', 'restore', c.snap.name)],
  ['keyflip_backup_restore', (c) => tool(c, 'keyflip_backup_restore', { which: c.snap.name })],
])
  for (const older of [false, true])
    test(
      name + (older ? ', made by an older keyflip' : '') + ': lets no machine in again, all else goes back',
      async function (t) {
        if (!withHistory(t)) return t.skip('git not installed');
        const ctx = takenBack(t, older);
        const r = await act(ctx);
        assert.ok(r.ok, r.text);
        assert.deepStrictEqual(ctx.open(), [false, false]);
        assert.strictEqual(config.get(ctx, 'autoswitch.threshold'), 80);
        for (const f of TRUST)
          assert.strictEqual(fs.readFileSync(path.join(ctx.configDir, 'skills/mine', f), 'utf8'), 'ONE', f);
        assert.strictEqual(config.get(ctx, KEY), true);
      },
    );

test('a machine that is let in now stays so when older things are brought back', async function (t) {
  if (!withHistory(t)) return t.skip('git not installed');
  for (const act of [(c) => kf(c, 'restore', c.ref), (c) => kf(c, 'backup', 'restore', c.snap.name)]) {
    const ctx = machine({ on: false });
    shared(t, ctx);
    swarm.trustExec(ctx, 'an-older-one');
    fleet.trustKey(ctx, 'an-older-one', fleet.publicKey(ctx));
    vcs.autoCommit(ctx, 'one');
    ctx.ref = vcs.log(ctx, 1)[0].ref;
    ctx.snap = backup.create(ctx, { keep: Infinity });
    swarm.trustExec(ctx, ctx.peer);
    fleet.trustKey(ctx, ctx.peer, fleet.publicKey(ctx));
    config.set(ctx, 'autoswitch.threshold', '70');
    vcs.autoCommit(ctx, 'two');
    const r = await act(ctx);
    assert.ok(r.ok, r.text);
    assert.deepStrictEqual([swarm.isExecTrusted(ctx, ctx.peer), ctx.trusted()], [true, true]);
  }
});

test('undo after swarm trust or untrust does not take back the change before it', async function (t) {
  if (!withHistory(t)) return t.skip('git not installed');
  const ctx = machine({ on: false });
  shared(t, ctx);
  vcs.autoCommit(ctx, 'start');
  for (const [sub, threshold] of [
    ['trust', '80'],
    ['untrust', '70'],
  ]) {
    assert.ok((await kf(ctx, 'config', 'set', 'autoswitch.threshold', threshold)).ok);
    assert.ok((await kf(ctx, 'swarm', sub, 'there', '--passphrase-file', ctx.pass)).ok);
    const r = await kf(ctx, 'undo');
    assert.strictEqual(r.ok, false);
    assert.match(r.text, /left nothing that undo can take back/);
    assert.strictEqual(config.get(ctx, 'autoswitch.threshold'), Number(threshold));
    assert.strictEqual(swarm.isExecTrusted(ctx, ctx.peer), sub === 'trust');
  }
});

test('a backup used as the config folder asks as the real folder does', async function () {
  const ctx = machine();
  const snap = backup.create(ctx, { keep: Infinity });
  const link = path.join(tmpdir(), 'link');
  fs.symlinkSync(snap.path, link);
  for (const dir of [snap.path, link, path.join(snap.path, '..', snap.name) + path.sep]) {
    const there = { ...ctx, configDir: dir };
    ctx.asked.length = 0;
    ctx.answer = 'refused';
    for (const argv of [
      ['remove', 'work', '--force'],
      ['export', ctx.out],
      ['mcp', 'token', 'new'],
    ]) {
      const r = await kf(there, ...argv);
      assert.ok(!r.ok, argv[0] + ' ' + dir);
      assert.match(r.text, /not done: security\.touchId is on/);
    }
    assert.strictEqual(ctx.asked.length, 3);
    assert.ok(has(ctx, 'work') && !written(ctx));
    // It is turned off where it is on, and a yes here would not do that.
    const off = await kf(there, 'config', 'set', KEY, 'false');
    assert.ok(!off.ok);
    assert.match(off.text, /turn it off there/);
    assert.strictEqual(ctx.asked.length, 3);
    // An answer nobody can read counts there too.
    const file = path.join(ctx.configDir, '.config-owner.json');
    const was = fs.readFileSync(file, 'utf8');
    fs.writeFileSync(file, '{');
    assert.strictEqual(ownergate.state(there), 'broken');
    fs.rmSync(file);
    assert.strictEqual(ownergate.state(there), 'off');
    fs.writeFileSync(file, was);
  }
});

test('fleet untrust takes a machine out again, asks nothing, and undo does not bring it back', async function (t) {
  if (!withHistory(t)) return t.skip('git not installed');
  const ctx = machine();
  shared(t, ctx);
  ctx.answer = 'refused';
  const far = makeCtx();
  const b = fleet.bus(ctx, { passphrase: 'FAKE-passphrase' });
  const out = (who) => kf(ctx, 'fleet', 'untrust', who, '--passphrase-file', ctx.pass);
  await kf(ctx, 'list'); // the first command in a folder leaves a file of its own
  for (const who of ['there', ctx.peer, 'not-in-the-folder']) {
    const id = who === 'there' ? ctx.peer : who;
    fs.writeFileSync(
      path.join(ctx.configDir, 'fleet-known.json'),
      JSON.stringify({ [id]: fleet.publicKey(far), other: fleet.publicKey(far) }),
    );
    config.set(ctx, 'autoswitch.threshold', who === 'there' ? '80' : '70');
    vcs.autoCommit(ctx, 'the change before');
    const r = await out(who);
    assert.ok(r.ok, r.text);
    assert.match(r.text, /no longer trusted/);
    assert.deepStrictEqual([fleet.isPinned(ctx, id), fleet.isPinned(ctx, 'other')], [false, true]);
    assert.match((await kf(ctx, 'undo')).text, /left nothing that undo can take back/);
    assert.strictEqual(fleet.isPinned(ctx, id), false);
    assert.strictEqual(config.get(ctx, 'autoswitch.threshold'), who === 'there' ? 80 : 70);
  }
  assert.deepStrictEqual(
    fleet.reconcileKeys(ctx, fleet.readFleet(ctx, b)).pending.map((p) => p.machineId),
    [ctx.peer],
    'it is seen, and not trusted',
  );
  assert.match((await out('there')).text, /was not trusted/);
  assert.strictEqual((await out('nobody')).ok, false);
  assert.deepStrictEqual(ctx.asked, []);
});

test('a caller that names no config folder gets the answer of the default one', async function (t) {
  const env = { KEYFLIP_CONFIG_DIR: undefined, XDG_CONFIG_HOME: undefined };
  for (const k of Object.keys(env)) {
    env[k] = process.env[k];
    delete process.env[k];
  }
  t.after(() => Object.keys(env).forEach((k) => env[k] !== undefined && (process.env[k] = env[k])));
  const real = machine({ on: false });
  const home = tmpdir();
  const ctx = { home: home, platform: 'darwin', env: {}, run: real.run };
  const serve = () => lan.serveReceive(ctx, { port: 0, host: '127.0.0.1', discovery: false, ttlMs: 60000 });
  serve().close();
  assert.deepStrictEqual(real.asked, [], 'off there: as before');
  config.set({ ...ctx, configDir: path.join(home, '.config', 'keyflip') }, KEY, 'true');
  real.answer = 'refused';
  assert.throws(serve, /not done: security\.touchId is on/);
  assert.strictEqual(real.asked.length, 1);
  real.answer = 'yes';
  serve().close();
});

async function lockLeft(ctx) {
  fs.mkdirSync(ctx.configDir, { recursive: true });
  const l = await lock.acquire(ctx.configDir, { timeoutMs: 1000 });
  l.release();
  return false;
}
