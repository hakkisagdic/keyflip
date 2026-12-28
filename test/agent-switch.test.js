// keyflip's own agent changes the account through keyflip's MCP tool, and only the owner opens that (mcp.accountSwitch,
// FAB-4800). Made-up accounts and logins only; every login here has the word FAKE in it, so a leak would be seen.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import { execFile } from 'child_process';
import { Readable, Writable } from 'stream';
import { makeCtx, writeClaude } from './helpers.js';
import * as agentswitch from '../src/agentswitch.js';
import * as appauth from '../src/appauth.js';
import * as backup from '../src/backup.js';
import * as breaker from '../src/breaker.js';
import * as config from '../src/config.js';
import * as core from '../src/core.js';
import * as desktophold from '../src/desktophold.js';
import * as desktoprestart from '../src/desktoprestart.js';
import * as groups from '../src/groups.js';
import * as ledger from '../src/ledger.js';
import * as mcp from '../src/mcp.js';
import * as pacecli from '../src/pacecli.js';
import * as profiles from '../src/profiles.js';
import * as sup from '../src/kfsupervisor.js';
import * as toolloop from '../src/kfagent/toolloop.js';
import * as vcs from '../src/vcs.js';

delete process.env.KEYFLIP_ALLOW_KEYCHAIN_PROMPT;
delete process.env.KEYFLIP_SAFE_STORAGE_PW;
process.env.KEYFLIP_TEST_CLAUDE = 'running';

const NAMES = ['acct-a', 'acct-b', 'acct-c'];
const uuid = (i, n) => ['abc'[i].repeat(8), '1111', '4111', '8111', String(n).repeat(12)].join('-');
const mail = (n) => n + '@example.test';
const login = (n) =>
  JSON.stringify({
    claudeAiOauth: {
      accessToken: 'FAKE-' + n,
      refreshToken: 'FAKE-R-' + n,
      expiresAt: Date.now() + 86400e3,
      scopes: ['user:inference'],
    },
  });

// The history is on for this test (the test runner switches it off).
function withHistory(t) {
  const was = process.env.KEYFLIP_VCS;
  delete process.env.KEYFLIP_VCS;
  t.after(() => (was === undefined ? delete process.env.KEYFLIP_VCS : (process.env.KEYFLIP_VCS = was)));
}

// Claude Code is on acct-a. o.allow: mcp.accountSwitch. o.app: the account the desktop app is on, null = it holds a
// login that nobody can name.
function machine(t, o) {
  o = Object.assign({ allow: 'agent', app: 'acct-a' }, o);
  const ctx = makeCtx({
    platform: 'darwin',
    appDataDir: true,
    run: (cmd, args) =>
      cmd === 'sqlite3' && /count\(\*\)/.test(args.join(' '))
        ? { code: 0, stdout: '1\n', stderr: '' }
        : { code: 1, stdout: '', stderr: '' },
  });
  ctx.fetch = null;
  t.after(() => fs.rmSync(ctx.home, { recursive: true, force: true }));
  fs.mkdirSync(ctx.claudeDir, { recursive: true });
  fs.mkdirSync(ctx.appDataDir, { recursive: true });
  fs.mkdirSync(path.join(ctx.configDir, 'app'), { recursive: true });
  NAMES.forEach(function (n, i) {
    profiles.write(ctx.configDir, {
      name: n,
      email: mail(n),
      userID: 'u-' + n,
      oauthAccount: { emailAddress: mail(n), organizationUuid: uuid(i, 1), accountUuid: uuid(i, 2) },
    });
    ctx.store.setProfile(n, login(n));
    fs.writeFileSync(appauth.profilePath(ctx, n), JSON.stringify({ 'oauth:tokenCacheV2': 'FAKE' }));
    fs.writeFileSync(appauth.profileCookiesPath(ctx, n), 'FAKE');
  });
  writeClaude(ctx, {
    oauthAccount: { emailAddress: mail('acct-a'), organizationUuid: uuid(0, 1) },
    userID: 'u-acct-a',
  });
  ctx.store.setLive(login('acct-a'));
  fs.writeFileSync(path.join(ctx.appDataDir, 'Cookies'), 'FAKE');
  fs.writeFileSync(path.join(ctx.appDataDir, 'config.json'), '{}');
  if (o.allow) config.set(ctx, 'mcp.accountSwitch', o.allow);
  if (o.app) {
    // The app's account as a full read of its token would give it.
    const i = NAMES.indexOf(o.app);
    ctx.safeStoragePassword = 'FAKE-KEY';
    fs.writeFileSync(
      path.join(ctx.appDataDir, 'config.json'),
      JSON.stringify({
        'oauth:tokenCacheV2': appToken(uuid(i, 1) + ' ' + uuid(i, 2)),
        ['dxt:allowlistLastUpdated:' + uuid(i, 1)]: new Date().toISOString(),
      }),
    );
    fs.mkdirSync(path.join(ctx.appDataDir, 'claude-code-sessions', uuid(i, 2), uuid(i, 1)), { recursive: true });
  } else ctx.safeStoragePassword = null;
  return ctx;
}
import crypto from 'crypto';
function appToken(text) {
  const c = crypto.createCipheriv(
    'aes-128-cbc',
    crypto.pbkdf2Sync('FAKE-KEY', 'saltysalt', 1003, 16, 'sha1'),
    Buffer.alloc(16, 0x20),
  );
  return Buffer.concat([Buffer.from('v10'), c.update(text, 'utf8'), c.final()]).toString('base64');
}
const live = (ctx) => core.listProfiles(ctx).find((e) => e.active).name;
const row = (account, used, more) =>
  Object.assign(
    {
      account: account,
      used: used,
      fiveHour: 5,
      runnable: true,
      recommendation: 'normal',
      readAt: new Date().toISOString(),
    },
    more,
  );
const pace = (a, b, c, desktop) => ({
  accounts: [row('acct-c', c), row('acct-b', b), row('acct-a', a)],
  next: { account: 'acct-c', reason: 'x' },
  desktop: { current: desktop === undefined ? null : desktop, action: 'stay' },
});
const msg = (name, args) => ({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: name, arguments: args } });
const text = (r) => (r.error ? r.error.message : r.result.content.map((c) => c.text).join('\n'));
const asked = (more) => Object.assign({ name: 'acct-b', surface: 'cli', confirm: true }, more);

test('the gate: off by default, open for the agent alone, or for every local program; never over HTTP', async function (t) {
  for (const [allow, agent, remote, moves] of [
    [null, false, false, false],
    [null, true, false, false],
    ['agent', false, false, false],
    ['agent', true, false, true],
    ['local', false, false, true],
    ['local', true, false, true],
    ['local', false, true, false],
    ['agent', false, true, false],
  ]) {
    const ctx = machine(t, { allow: allow });
    const opts = agent ? { agent: { person: true } } : remote ? { remote: true } : {};
    const r = await mcp.handle(ctx, msg('keyflip_switch', asked()), opts);
    const what = JSON.stringify([allow, agent, remote]) + ' ' + text(r);
    assert.strictEqual(live(ctx), moves ? 'acct-b' : 'acct-a', what);
    assert.strictEqual(!!r.result.isError, !moves, what);
    if (!moves)
      assert.match(text(r), remote ? /not changed over remote MCP/ : /changing the account over MCP is/, what);
    for (const tool of ['keyflip_next', 'keyflip_autoswitch_tick', 'keyflip_fleet_switch'])
      if (allow !== 'local' || remote) {
        const other = await mcp.handle(ctx, msg(tool, { confirm: true }), opts);
        assert.match(text(other), /over (remote )?MCP/, tool + ' ' + what);
      }
    // It carries out the switches that another machine queued.
    const push = await mcp.handle(
      ctx,
      msg('keyflip_fleet_push', { passphrase_file: 'none', apply: true, confirm: true }),
      opts,
    );
    if (allow !== 'local' || remote) assert.match(text(push), /over (remote )?MCP/, what);
    else assert.doesNotMatch(text(push), /over (remote )?MCP/, what);
    // Reading stays open.
    const st = await mcp.handle(ctx, msg('keyflip_status', {}), remote ? {} : opts);
    assert.strictEqual(st.result.structuredContent.accountSwitch.allowed, allow || 'off');
    assert.strictEqual((await mcp.handle(ctx, msg('keyflip_list', {}), {})).result.isError, false);
  }
});

test('`mcp call` has the same gate, and a client cannot say that it is the agent', async function (t) {
  const ctx = machine(t);
  const ask = async function (req) {
    let out = '';
    const output = new Writable({
      write(c, _e, cb) {
        out += c;
        cb();
      },
    });
    await mcp.callFromStdin(ctx, { input: Readable.from([JSON.stringify(req)]), output: output });
    return JSON.parse(out);
  };
  const r = await ask({ tool: 'keyflip_switch', arguments: asked({ agent: {} }), agent: { person: true } });
  assert.match(r.error, /open for keyflip's own agent only/);
  const m = Object.assign(msg('keyflip_switch', asked({ agent: { person: true } })), { agent: { person: true } });
  assert.strictEqual((await mcp.handleEnvelope(ctx, m, {})).result.isError, true);
  assert.strictEqual(live(ctx), 'acct-a');
});

test('the setting cannot be changed over MCP', async function (t) {
  for (const allow of [null, 'local']) {
    const ctx = machine(t, { allow: allow });
    for (const [tool, args] of [
      ['keyflip_config_set', { key: 'mcp.accountSwitch', value: 'local', confirm: true }],
      ['keyflip_config_set', { key: ' mcp.accountSwitch ', value: 'local', confirm: true }],
      ['keyflip_config_unset', { key: 'mcp.accountSwitch', confirm: true }],
    ])
      assert.match(text(await mcp.handle(ctx, msg(tool, args), {})), /cannot be changed over MCP/);
    assert.strictEqual(config.get(ctx, 'mcp.accountSwitch'), allow || 'off');
  }
});

test('nothing that brings old files back changes the setting', async function (t) {
  withHistory(t);
  const ways = {
    keyflip_undo: () => ({}),
    keyflip_restore: (ctx, was) => ({ ref: was.ref }),
    keyflip_backup_restore: (ctx, was) => ({ which: was.backup }),
  };
  for (const [tool, args] of Object.entries(ways)) {
    for (const [then, now] of [
      ['local', 'off'],
      ['agent', 'off'],
      ['off', 'agent'],
    ]) {
      const ctx = machine(t, { allow: null });
      config.set(ctx, 'mcp.accountSwitch', then);
      config.set(ctx, 'autoswitch.threshold', 90);
      vcs.autoCommit(ctx, 'then');
      const was = { ref: vcs.readLog(ctx, 1)[0].ref, backup: backup.create(ctx, { keep: Infinity }).name };
      // The copies of an older keyflip hold it in config.json.
      const old = path.join(ctx.configDir, 'backups', was.backup, 'config.json');
      fs.writeFileSync(old, JSON.stringify({ 'mcp.accountSwitch': then, 'autoswitch.threshold': 90 }));
      config.set(ctx, 'mcp.accountSwitch', now);
      config.set(ctx, 'autoswitch.threshold', 80);
      vcs.autoCommit(ctx, 'now');
      const r = await mcp.handle(ctx, msg(tool, Object.assign({ confirm: true }, args(ctx, was))), {});
      const what = [tool, then, now, text(r)].join(' ');
      assert.strictEqual(r.result.isError, false, what);
      assert.strictEqual(config.get(ctx, 'autoswitch.threshold'), 90, what);
      assert.strictEqual(config.get(ctx, 'mcp.accountSwitch'), now, what);
    }
  }
});

test('the setting is read from its own file only, which no history and no backup holds', function (t) {
  withHistory(t);
  const ctx = machine(t, { allow: 'agent' });
  const at = (n) => path.join(ctx.configDir, n);
  config.set(ctx, 'autoswitch.threshold', 90);
  vcs.autoCommit(ctx, 'one');
  assert.strictEqual(vcs.tracked(ctx).includes('.config-owner.json'), false);
  assert.strictEqual(vcs.tracked(ctx).includes('config.json'), true);
  const snap = backup.create(ctx, { keep: Infinity });
  assert.strictEqual(fs.existsSync(path.join(ctx.configDir, 'backups', snap.name, '.config-owner.json')), false);
  assert.strictEqual(fs.statSync(at('.config-owner.json')).mode & 0o777, 0o600);
  assert.doesNotMatch(fs.readFileSync(at('config.json'), 'utf8'), /accountSwitch/);
  fs.writeFileSync(at('config.json'), JSON.stringify({ 'mcp.accountSwitch': 'local', 'autoswitch.threshold': 70 }));
  assert.strictEqual(config.get(ctx, 'mcp.accountSwitch'), 'agent');
  assert.strictEqual(config.getAll(ctx)['mcp.accountSwitch'], 'agent');
  // Another setting is changed: the one of the owner stays, and the stray copy goes.
  config.set(ctx, 'autoswitch.threshold', 75);
  assert.doesNotMatch(fs.readFileSync(at('config.json'), 'utf8'), /accountSwitch/);
  assert.strictEqual(config.get(ctx, 'mcp.accountSwitch'), 'agent');
  // Not readable: it opens nothing, the other settings are read as before, and no write goes over it.
  fs.writeFileSync(at('.config-owner.json'), '{ broken');
  assert.strictEqual(agentswitch.mode(ctx), 'off');
  assert.strictEqual(config.get(ctx, 'autoswitch.threshold'), 75);
  assert.throws(() => config.set(ctx, 'mcp.accountSwitch', 'local'));
  assert.strictEqual(config.set(ctx, 'autoswitch.threshold', 76), 76);
  fs.writeFileSync(at('.config-owner.json'), JSON.stringify({ 'autoswitch.threshold': 55 }));
  assert.strictEqual(config.get(ctx, 'autoswitch.threshold'), 76, 'that file holds the settings of the owner only');
  config.set(ctx, 'mcp.accountSwitch', 'local');
  assert.strictEqual(config.unset(ctx, 'mcp.accountSwitch'), true);
  assert.strictEqual(config.get(ctx, 'mcp.accountSwitch'), 'off');
});

test('what makes keyflip change the account by itself has the same gate', async function (t) {
  const calls = [
    ['keyflip_autoswitch_service', { action: 'install', confirm: true }],
    ['keyflip_autoswitch_service', { confirm: true }],
    ['keyflip_autoswitch_service', { action: 'set up', confirm: true }],
    ['keyflip_config_set', { key: 'autoswitch.threshold', value: '1', confirm: true }],
    ['keyflip_config_set', { key: ' autoswitch.appThreshold', value: '1', confirm: true }],
    ['keyflip_config_set', { key: 'pace.switchOnLimit', value: 'true', confirm: true }],
    ['keyflip_config_set', { key: 'desktop.switchWithoutKeychain', value: 'true', confirm: true }],
    ['keyflip_config_set', { key: 'desktop.turnWaitSeconds', value: '0', confirm: true }],
    ['keyflip_config_set', { key: 'desktop.exhaustedGraceMinutes', value: '0', confirm: true }],
    ['keyflip_config_set', { key: 'desktop.idleQuietSeconds', value: '0', confirm: true }],
    ['keyflip_config_set', { key: 'desktop.ignoreBusyTaskNames', value: '["work"]', confirm: true }],
    ['keyflip_config_set', { key: 'desktop.cpuBusyPercent', value: '800', confirm: true }],
    ['keyflip_config_set', { key: 'desktop.pendingMaxHours', value: '0', confirm: true }],
    ['keyflip_config_unset', { key: 'desktop.criticalWaitSeconds', confirm: true }],
    ['keyflip_config_unset', { key: 'autoswitch.group', confirm: true }],
  ];
  for (const [allow, opts, open] of [
    [null, {}, false],
    ['agent', {}, false],
    ['agent', { agent: { person: true } }, false],
    ['local', { remote: true }, false],
    ['local', {}, true],
  ]) {
    const ctx = machine(t, { allow: allow });
    const run = [];
    ctx.run = function (cmd, args) {
      run.push(cmd + ' ' + args.join(' '));
      return { code: 0, stdout: '', stderr: '' };
    };
    for (const [tool, args] of calls) {
      const said = text(await mcp.handle(ctx, msg(tool, args), opts));
      const what = JSON.stringify([allow, opts, tool, args.key]) + ' ' + said;
      if (open) assert.doesNotMatch(said, /over (remote )?MCP/, what);
      else assert.match(said, /over (remote )?MCP/, what);
    }
    assert.strictEqual(config.get(ctx, 'autoswitch.threshold'), open ? 1 : 95);
    if (!open) assert.deepStrictEqual(run, [], 'no service was set up');
    // Looking, taking the service away, and every other setting stay as they were.
    for (const [tool, args] of [
      ['keyflip_autoswitch_service', { action: 'status', confirm: true }],
      ['keyflip_autoswitch_service', { action: 'remove', confirm: true }],
      ['keyflip_config_set', { key: 'conv.embedBatch', value: '8', confirm: true }],
      ['keyflip_config_set', { key: 'desktop.resumeAfterSwitch', value: 'true', confirm: true }],
      ['keyflip_config_set', { key: 'desktop.resumeAtLimit', value: 'false', confirm: true }],
    ])
      assert.doesNotMatch(text(await mcp.handle(ctx, msg(tool, args), opts)), /over (remote )?MCP/, tool);
  }
});

test('an action that a tool does not have does nothing, whatever the tool', async function (t) {
  const ctx = machine(t, { allow: 'local' });
  const run = [];
  ctx.run = function (cmd, args) {
    run.push(cmd + ' ' + args.join(' '));
    return { code: 0, stdout: '', stderr: '' };
  };
  const own = JSON.stringify({ statusLine: { type: 'command', command: 'keyflip statusline' }, model: 'opus' });
  fs.mkdirSync(path.dirname(ctx.claudeSettingsPath), { recursive: true });
  fs.writeFileSync(ctx.claudeSettingsPath, own);
  const tools = mcp.TOOLS.filter((x) => x.inputSchema.properties && (x.inputSchema.properties.action || {}).enum);
  assert.ok(tools.length >= 9, String(tools.length));
  for (const tool of tools)
    for (const action of [undefined, '', 'set up', 'Install', ['status']]) {
      if (action === undefined && tool.name === 'keyflip_failover') continue;
      const r = await mcp.handle(
        ctx,
        msg(tool.name, { action: action, key: 'model', path: 'x.json', confirm: true }),
        {},
      );
      assert.strictEqual(r.result.isError, true, tool.name);
      assert.match(text(r), /action must be one of: /, tool.name);
    }
  assert.deepStrictEqual(run, []);
  assert.strictEqual(fs.readFileSync(ctx.claudeSettingsPath, 'utf8'), own);
  assert.doesNotMatch(text(await mcp.handle(ctx, msg('keyflip_failover', {}), {})), /action must be/);
});

test('a connected program changes the account three times in five hours, whatever its tool; a person is not counted', async function (t) {
  const ctx = machine(t, { allow: 'local' });
  const go = (name, more) => mcp.handle(ctx, msg('keyflip_switch', asked(Object.assign({ name: name }, more))), {});
  // By hand, as often as the person wants.
  for (const n of ['acct-b', 'acct-c', 'acct-b', 'acct-a']) core.performSwitch(ctx, n);
  // What changes nothing does not count: already there, no such account, no yes.
  for (let i = 0; i < 4; i++) {
    assert.strictEqual((await go('acct-a')).result.isError, false);
    assert.match(text(await go('nobody')), /no such account/);
    assert.match(text(await go('acct-b', { confirm: false })), /confirmation required/);
  }
  assert.strictEqual((await go('acct-b')).result.isError, false);
  assert.strictEqual((await mcp.handle(ctx, msg('keyflip_next', { confirm: true }), {})).result.isError, false);
  assert.strictEqual(live(ctx), 'acct-c');
  assert.strictEqual((await go('acct-a')).result.isError, false);
  for (const [tool, args] of [
    ['keyflip_switch', asked()],
    ['keyflip_switch', asked({ surface: 'app' })],
    ['keyflip_next', { confirm: true }],
    ['keyflip_autoswitch_tick', { confirm: true }],
    ['keyflip_fleet_switch', { machine: 'm', account: 'acct-b', passphrase_file: 'none', confirm: true }],
    ['keyflip_fleet_push', { passphrase_file: 'none', apply: true, confirm: true }],
  ]) {
    const said = text(await mcp.handle(ctx, msg(tool, args), {}));
    assert.match(said, /3 times in the last 5 hours.*keyflip <account>/s, tool);
  }
  assert.strictEqual(live(ctx), 'acct-a');
  // The person goes on: by hand, and by telling keyflip's own agent.
  core.performSwitch(ctx, 'acct-b');
  assert.strictEqual((await agentswitch.asked(ctx, { name: 'acct-c', surface: 'cli' }, {})).ok, true);
  assert.strictEqual(live(ctx), 'acct-c');
  // Five hours later there is room again.
  const file = path.join(ctx.configDir, 'ledger', ledger.monthOf(Date.now()) + '.jsonl');
  const earlier = (l) => l.replace(/"ts":"[^"]*"/, '"ts":"' + new Date(Date.now() - 6 * 3600e3).toISOString() + '"');
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').split('\n').map(earlier).join('\n'));
  assert.strictEqual((await go('acct-a')).result.isError, false);
});

test('many calls at once get no more than that, and nothing goes when it cannot be counted', async function (t) {
  const ctx = machine(t, { allow: 'local' });
  const names = Array.from({ length: 12 }, (_, i) => NAMES[(i + 1) % 3]);
  const all = await Promise.all(names.map((n) => mcp.handle(ctx, msg('keyflip_switch', asked({ name: n })), {})));
  const moved = ledger.query(ctx, {}).filter((e) => e.kind === 'switch.swap' && e.result === 'ok').length;
  assert.ok(moved <= 3, moved + ' switches');
  assert.ok(all.filter((r) => r.result.isError).length >= 9);

  const blind = machine(t, { allow: 'local' });
  fs.mkdirSync(path.join(blind.configDir, 'ledger'), { recursive: true });
  fs.mkdirSync(path.join(blind.configDir, 'ledger', ledger.monthOf(Date.now()) + '.jsonl'));
  assert.match(text(await mcp.handle(blind, msg('keyflip_switch', asked()), {})), /ledger cannot be/);
  assert.strictEqual(live(blind), 'acct-a');
  const shut = machine(t, { allow: 'local' });
  fs.writeFileSync(path.join(shut.configDir, 'ledger'), 'not a folder');
  assert.match(text(await mcp.handle(shut, msg('keyflip_switch', asked()), {})), /ledger cannot be/);
  assert.strictEqual(live(shut), 'acct-a');
});

test('several keyflip processes at the same moment share the same three', async function (t) {
  const ctx = machine(t, { allow: 'local' });
  const at = (f) => JSON.stringify(new URL('../src/' + f, import.meta.url).href);
  const code =
    `const { takeTurn } = await import(${at('agentswitch.js')});` +
    `await new Promise((ok) => setTimeout(ok, ${Date.now() + 1500} - Date.now()));` +
    `let n = 0; for (let i = 0; i < 3; i++) await takeTurn(${JSON.stringify({ configDir: ctx.configDir, home: ctx.home })},` +
    ` 'keyflip_next', { confirm: true }, {}).then(() => n++, (e) => { if (!/3 times/.test(e.message)) throw e; });` +
    `console.log(n);`;
  const one = () =>
    new Promise((ok, no) =>
      execFile(process.execPath, ['--input-type=module', '-e', code], (e, out) => (e ? no(e) : ok(Number(out)))),
    );
  const got = await Promise.all(Array.from({ length: 6 }, one));
  assert.strictEqual(
    got.reduce((a, b) => a + b),
    3,
    got.join(' '),
  );
});

test('over the threshold the agent moves Claude Code to the account with room, once, and says so in one line', async function (t) {
  const ctx = machine(t);
  assert.deepStrictEqual(await agentswitch.pass(ctx, pace(94, 10, 30), {}), [], 'below autoswitch.threshold');
  const r = await agentswitch.pass(ctx, pace(96, 10, 30), {});
  assert.deepStrictEqual(
    r.map((x) => [x.ok, x.line]),
    [[true, 'Claude Code acct-a \u2192 acct-c']],
  );
  assert.strictEqual(live(ctx), 'acct-c');
  assert.strictEqual(desktoprestart.readPending(ctx), null, 'the desktop app is another decision');
  const e = ledger.query(ctx, {}).filter((x) => x.kind === 'agent.switch');
  assert.deepStrictEqual(
    e.map((x) => [x.account, x.result]),
    [['acct-c', 'ok']],
  );
  const off = machine(t, { allow: null });
  assert.deepStrictEqual(await agentswitch.pass(off, pace(100, 10, 30), {}), []);
  assert.strictEqual(live(off), 'acct-a');
});

test('the 5-hour window counts too, and an account without a reading or without room is no target', async function (t) {
  const ctx = machine(t);
  const p = pace(20, 10, 97);
  p.accounts[2].fiveHour = 99;
  p.accounts[1].used = null;
  const r = await agentswitch.pass(ctx, p, {});
  assert.deepStrictEqual(
    r.map((x) => x.line),
    ['acct-a is at 99% and no account has room'],
  );
  assert.strictEqual(live(ctx), 'acct-a');

  // autoswitch.group limits the accounts here too: acct-c is the best one, and not in it.
  groups.addTag(ctx, 'acct-b', 'work');
  config.set(ctx, 'autoswitch.group', 'work');
  assert.strictEqual((await agentswitch.pass(ctx, pace(96, 40, 10), {}))[0].ok, true);
  assert.strictEqual(live(ctx), 'acct-b');
});

function turn(ctx, ago) {
  const dir = path.join(ctx.claudeDir, 'projects', '-w');
  fs.mkdirSync(dir, { recursive: true });
  const line = { type: 'user', timestamp: new Date(Date.now() - ago).toISOString(), message: { content: 'go' } };
  fs.writeFileSync(path.join(dir, 's.jsonl'), JSON.stringify(line) + '\n');
}

test('a session that works is waited for, unless its account is spent', async function (t) {
  const ctx = machine(t);
  turn(ctx, 5000);
  const r = await agentswitch.pass(ctx, pace(96, 10, 30), {});
  assert.match(r[0].line, /^Claude Code was not switched to acct-c: 1 session\(s\) work on acct-a/);
  assert.strictEqual(live(ctx), 'acct-a');
  turn(ctx, 20 * 60e3); // it stopped without a word
  assert.strictEqual((await agentswitch.pass(ctx, pace(96, 10, 30), {}))[0].ok, true);
  const spent = machine(t);
  turn(spent, 5000);
  assert.strictEqual((await agentswitch.pass(spent, pace(100, 10, 30), {}))[0].ok, true);
});

test('no going back and forth: twice in five hours at most, and never to an account that was just left', async function (t) {
  const ctx = machine(t);
  assert.strictEqual((await agentswitch.pass(ctx, pace(100, 90, 30), {}))[0].ok, true); // a -> c
  let r = await agentswitch.pass(ctx, pace(20, 90, 100), {}); // a has room again, b is fuller: a comes last in the rows
  assert.strictEqual(live(ctx), 'acct-b', r[0].line); // c -> b
  r = await agentswitch.pass(ctx, pace(20, 100, 20), {});
  assert.match(r[0].line, /changed 2 times in the last 5 hours; the next one is yours/);
  assert.strictEqual(live(ctx), 'acct-b');
  const later = { nowMs: Date.now() + agentswitch.WINDOW_MS + 60e3 };
  const then = pace(20, 100, 20);
  assert.deepStrictEqual(await agentswitch.pass(ctx, then, later), [], 'five hours old: no reason to move');
  then.accounts[1].readAt = new Date(later.nowMs).toISOString();
  assert.match((await agentswitch.pass(ctx, then, later))[0].line, /no account has room/, 'nor a place to go');
  then.accounts.forEach((r) => (r.readAt = then.accounts[1].readAt));
  assert.strictEqual((await agentswitch.pass(ctx, then, later))[0].ok, true);

  // one switch by anybody else counts as well
  const two = machine(t);
  core.performSwitch(two, 'acct-c');
  core.performSwitch(two, 'acct-a');
  assert.strictEqual((await agentswitch.pass(two, pace(100, 10, 30), {}))[0].ok, false);
  const one = machine(t);
  core.performSwitch(one, 'acct-b');
  const back = { name: 'acct-b', surface: 'cli', live: 'acct-c' };
  assert.match(agentswitch.hold(one, back, {}), /acct-b was left less than 5 hours ago/);
});

test('an unreadable ledger, a disabled account and a move made meanwhile stop the agent', async function (t) {
  const ctx = machine(t);
  const o = { name: 'acct-b', surface: 'cli', live: 'acct-a' };
  assert.strictEqual(agentswitch.hold(ctx, o, { from: 'acct-a' }), null);
  assert.match(agentswitch.hold(ctx, o, { from: 'acct-c' }), /moved to acct-a meanwhile/);
  assert.match(
    agentswitch.hold(ctx, Object.assign({}, o, { live: null }), { person: true }),
    /could not tell for certain/,
  );
  core.setProfileEnabled(ctx, 'acct-b', false);
  assert.match(agentswitch.hold(ctx, o, { person: true }), /disabled/);
  core.setProfileEnabled(ctx, 'acct-b', true);
  breaker.recordFailure(ctx, 'acct-b', { failureThreshold: 1 });
  assert.match(agentswitch.hold(ctx, o, {}), /rests after a limit/);
  breaker.reset(ctx, 'acct-b');
  const month = path.join(ledger.ledgerDir(ctx), new Date().toISOString().slice(0, 7) + '.jsonl');
  fs.rmSync(month, { force: true });
  fs.mkdirSync(month, { recursive: true });
  assert.match(agentswitch.hold(ctx, o, {}), /ledger cannot be read/);
});

test('the desktop app: asked for like the autoswitch service does, never by guess, never against a choice by hand', async function (t) {
  const ctx = machine(t);
  const r = await agentswitch.pass(ctx, pace(96, 10, 30, 'acct-a'), { live: null });
  assert.deepStrictEqual(
    r.map((x) => [x.ok, x.line]),
    [[true, 'Claude Desktop goes to acct-c when none of its sessions works']],
  );
  const a = desktoprestart.readPending(ctx).actions[0];
  assert.deepStrictEqual([a.target, a.source, a.reason], ['acct-c', 'desktop-quota', 'app quota']);
  assert.ok(desktophold.isAutomatic(a));
  assert.strictEqual(desktophold.readManual(ctx), null, 'it is no choice of a person');
  assert.strictEqual(live(ctx), 'acct-a', 'Claude Code stays');
  assert.deepStrictEqual(
    await agentswitch.pass(ctx, pace(97, 30, 10, 'acct-a'), { live: null }),
    [],
    'one that waits is not asked for again, and not told again',
  );

  const unsure = machine(t, { app: null });
  const u = await agentswitch.pass(unsure, pace(96, 10, 30, 'acct-a'), { live: null });
  assert.match(u[0].line, /could not tell for certain which account the desktop app is on/);
  assert.strictEqual(desktoprestart.readPending(unsure), null);

  const held = machine(t);
  desktophold.recordManual(held, 'acct-a', { nowMs: Date.now() - 60e3, by: 'manual' });
  const h = await agentswitch.pass(held, pace(96, 10, 30, 'acct-a'), { live: null });
  assert.strictEqual(h[0].ok, false, h[0].line);
  assert.match(h[0].line, /by hand/);
  assert.strictEqual(desktoprestart.readPending(held), null);
});

async function agentCli(ctx, rest, deps) {
  const out = [];
  const was = process.exitCode;
  process.exitCode = 0;
  try {
    await pacecli.agentCli(
      ctx,
      rest,
      {
        print: (s) => void out.push(s),
        fail: (s) => void (out.push(s), (process.exitCode = 1)),
        jsonOut: (o) => out.push(o),
      },
      deps,
    );
    return { out: out, code: process.exitCode };
  } finally {
    process.exitCode = was;
  }
}

test('`keyflip agent switch`: a person asks, named or not, and gets one line', async function (t) {
  const ctx = machine(t);
  turn(ctx, 5000); // a person does not wait for the turn: Claude Code is not cut by a switch
  let r = await agentCli(ctx, ['switch', 'acct-b', '--surface', 'cli']);
  assert.deepStrictEqual(r, { out: ['Claude Code is on acct-b'], code: 0 });
  assert.strictEqual(live(ctx), 'acct-b');
  r = await agentCli(ctx, ['switch', '--surface', 'cli'], { account: { pace: async () => pace(20, 96, 30) } });
  assert.strictEqual(live(ctx), 'acct-c', JSON.stringify(r));
  r = await agentCli(ctx, ['switch', 'nobody']);
  assert.strictEqual(r.code, 1);
  assert.match(r.out[0], /not switched to nobody: no such account/);
  for (const bad of [['switch', 'a', 'b'], ['switch', '--surface', 'x'], ['switch', '--force'], ['ask']])
    assert.strictEqual((await agentCli(ctx, bad)).code, 1, bad.join(' '));

  const both = machine(t, { app: null });
  r = await agentCli(both, ['switch', 'acct-b']);
  assert.strictEqual(live(both), 'acct-b');
  assert.match(r.out[0], /Claude Desktop was left alone, its account could not be told/);
  const off = machine(t, { allow: null });
  r = await agentCli(off, ['switch', 'acct-b']);
  assert.match(r.out[0], /changing the account over MCP is off/);
  assert.strictEqual(live(off), 'acct-a');
});

// A model that calls these tools one after the other and then says `last`.
function model(calls, last) {
  let i = 0;
  const seen = [];
  return {
    seen: seen,
    post: async function (_url, body) {
      seen.push(body);
      const c = calls[i++];
      if (!c) return { choices: [{ message: { content: last } }] };
      const f = { name: c[0], arguments: JSON.stringify(c[1] || {}) };
      return { choices: [{ message: { content: null, tool_calls: [{ id: 'c' + i, function: f }] } }] };
    },
  };
}
function withModel(ctx) {
  fs.mkdirSync(path.join(ctx.configDir, 'providers'), { recursive: true });
  fs.writeFileSync(
    path.join(ctx.configDir, 'providers', 'keysmith-agent.json'),
    JSON.stringify({ name: 'keysmith-agent', baseUrl: 'http://127.0.0.1:8787' }),
  );
  ctx.store.setProfile('provider__keysmith-agent', 'FAKE-MODEL-KEY');
  return ctx;
}

test('`keyflip agent ask`: the model picks the tool, keyflip tells what happened', async function (t) {
  const ctx = withModel(machine(t));
  const m = model(
    [
      ['switch_account', { to: 'acct-b', surface: 'cli' }],
      ['switch_account', { to: 'acct-c' }],
    ],
    'all moved to Mars',
  );
  const r = await agentCli(ctx, ['ask', 'hesab\u0131', 'de\u011fi\u015ftir'], { post: m.post });
  assert.deepStrictEqual(r, { out: ['Claude Code is on acct-b'], code: 0 }, JSON.stringify(r));
  assert.strictEqual(live(ctx), 'acct-b', 'one request, one change');
  assert.ok(m.seen[0].tools.some((x) => x.function.name === 'switch_account'));
  const none = await agentCli(ctx, ['ask', 'how', 'full?'], {
    post: model([], 'acct-b is half full').post,
  });
  assert.deepStrictEqual(none, { out: ['Nothing was changed. acct-b is half full'], code: 1 });
});

test('no skill but the answer to a person may change the account', async function (t) {
  const ctx = withModel(machine(t));
  const reg = toolloop.registry(ctx, {});
  const skill = { allowedTools: ['switch_account'] };
  assert.strictEqual(toolloop.permitted(skill, reg, 'switch_account').ok, false);
  assert.strictEqual(toolloop.permitted(skill, reg, 'switch_account', { person: true }).ok, true);
  assert.strictEqual(toolloop.permitted({ allowedTools: [] }, reg, 'switch_account', { person: true }).ok, false);
  const m = model([['switch_account', { to: 'acct-b' }]], 'done');
  const r = await toolloop.runSkill(ctx, { skill: 'switch-account', post: m.post });
  assert.match(r.calls[0].result, /^denied/);
  assert.strictEqual(live(ctx), 'acct-a');
});

test('the loop of the agent does it and notes it; nothing of a login is in an answer, the log or the ledger', async function (t) {
  const ctx = machine(t);
  const told = [];
  const quiet = {
    health: async () => ({ rows: [], notices: [] }),
    syncBack: async () => [],
    renew: async () => ({ renewals: [] }),
    syncForward: async () => [],
    jobs: async () => [],
    pace: async () => pace(97, 10, 30),
    tools: async () => [],
    useModel: false,
    notify: async (_c, event, m) => void told.push([event, m.message]),
  };
  const o = await sup.tick(ctx, quiet);
  assert.deepStrictEqual(o.switches, [{ ok: true, line: 'Claude Code acct-a \u2192 acct-c' }]);
  assert.deepStrictEqual(told, [['switch', 'keyflip: Claude Code acct-a \u2192 acct-c']]);
  const answer = await mcp.handle(ctx, msg('keyflip_switch', asked()), { agent: { person: true } });
  const status = await mcp.handle(ctx, msg('keyflip_status', {}), {});
  assert.strictEqual(status.result.structuredContent.accountSwitch.lastSwitch.to, 'acct-b');
  const files = [];
  (function walk(dir) {
    fs.readdirSync(dir, { withFileTypes: true }).forEach(function (e) {
      const f = path.join(dir, e.name);
      if (e.isDirectory()) walk(f);
      else if (/\.(log|jsonl)$|agent-state\.json$/.test(e.name)) files.push(fs.readFileSync(f, 'utf8'));
    });
  })(ctx.configDir);
  // What is held back is in the tick, and nobody is called for it.
  const again = await sup.tick(ctx, Object.assign({}, quiet, { pace: async () => pace(30, 99, 10) }));
  assert.match(again.switches[0].line, /not switched to acct-c/);
  assert.strictEqual(told.length, 1);
  assert.ok(files.join('').includes('agent.switch'));
  for (const s of files.concat(JSON.stringify(answer), JSON.stringify(status), JSON.stringify(o)))
    assert.doesNotMatch(s, /FAKE/);
});
