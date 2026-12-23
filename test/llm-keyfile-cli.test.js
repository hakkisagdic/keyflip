// FAB-5439 through the REAL CLI: a key file is referenced by PATH (`llm.key_file`,
// `provider add --key-file-ref`), its value reaches no output, no log, no state file and no line of
// keyflip's own config history (`$HOME/.config/keyflip/.git`: commit messages and reflog), also
// when a command is refused because the key was pasted where the path belongs. Spawned like
// test/llm-cli.test.js (temp HOME + FileStore).
import './setup.js';
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import _child_process from 'child_process';
import { fileURLToPath } from 'url';
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const BIN = path.join(__dirname, '..', 'bin', 'keyflip.js');
const WIN = process.platform === 'win32';
const VALUE = 'FAKE-EXAMPLE-KEY-0001';
const NO_GIT = _child_process.spawnSync('git', ['--version'], { encoding: 'utf8' }).status !== 0;

function mkhome(env) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'keyflip-llmkf-'));
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.writeFileSync(
    path.join(home, '.claude', '.credentials.json'),
    JSON.stringify({ claudeAiOauth: { accessToken: 'AT', refreshToken: 'RT', expiresAt: Date.now() + 86400000 } }),
  );
  fs.writeFileSync(
    path.join(home, '.claude.json'),
    JSON.stringify({ oauthAccount: { emailAddress: 'alice@example.com' }, userID: 'u1' }),
  );
  // A `claude` on PATH, so "is the claude provider usable" has one answer here.
  const bin = path.join(home, 'stubbin');
  fs.mkdirSync(bin, { recursive: true });
  const stub = path.join(bin, 'claude');
  fs.writeFileSync(stub, '#!/bin/sh\necho stub 1.0\n');
  fs.chmodSync(stub, 0o755);
  run(home, ['add'], env);
  return home;
}

function run(home, args, env) {
  return _child_process.spawnSync(process.execPath, [BIN].concat(args), {
    encoding: 'utf8',
    timeout: 180000,
    env: Object.assign(
      {},
      process.env,
      {
        HOME: home,
        USERPROFILE: home,
        XDG_CONFIG_HOME: path.join(home, '.config'),
        KEYFLIP_CONFIG_DIR: path.join(home, '.config', 'keyflip'),
        APPDATA: path.join(home, 'AppData', 'Roaming'),
        KEYFLIP_TEST_CLAUDE: 'stopped',
        PATH: path.join(home, 'stubbin') + path.delimiter + process.env.PATH,
      },
      env || {},
    ),
  });
}
const json = (out) => JSON.parse(out.slice(out.indexOf('{')));

function cfg(home) {
  const p = path.join(home, '.config', 'keyflip', 'config.json');
  return fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : {};
}

function writeKeyFile(home) {
  const keyFile = path.join(home, 'keys', 'gateway.key');
  fs.mkdirSync(path.dirname(keyFile), { recursive: true });
  fs.writeFileSync(keyFile, VALUE + '\n');
  fs.chmodSync(keyFile, 0o600);
  return keyFile;
}

// Every line keyflip's config history holds: the reflog files as they are on disk, plus every
// commit message and the reflog as git prints them. A missing repo is an empty history; a git that
// fails to answer fails the test (an unread history is not a clean one).
function historyText(home) {
  const dir = path.join(home, '.config', 'keyflip');
  if (!fs.existsSync(path.join(dir, '.git'))) return '';
  let out = '';
  (function walk(d) {
    if (!fs.existsSync(d)) return;
    fs.readdirSync(d, { withFileTypes: true }).forEach(function (e) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) out += fs.readFileSync(p, 'latin1') + '\n';
    });
  })(path.join(dir, '.git', 'logs'));
  [
    ['log', '--all', '--format=%B'],
    ['reflog', '--format=%gs'],
  ].forEach(function (args) {
    const r = _child_process.spawnSync('git', ['-C', dir].concat(args), {
      encoding: 'utf8',
      env: Object.assign({}, process.env, { HOME: home, GIT_CONFIG_NOSYSTEM: '1' }),
    });
    assert.strictEqual(r.status, 0, 'git ' + args[0] + ' answers: ' + r.stderr);
    out += r.stdout + '\n';
  });
  return out;
}

test('key file refs: no command prints, logs or stores the key', { skip: WIN }, function () {
  const home = mkhome();
  const keyFile = writeKeyFile(home);
  const outputs = [];
  const step = function (args, wantOk) {
    const r = run(home, args);
    outputs.push({ cmd: args[0] + ' ' + args[1], text: r.stdout + r.stderr });
    if (wantOk !== undefined) assert.strictEqual(r.status === 0, wantOk, args.join(' ') + ': ' + r.stdout + r.stderr);
    return r;
  };

  let r = step(['config', 'set', 'llm.key_file', keyFile], true);
  assert.match(r.stdout + r.stderr, /usable/);
  r = step(['config', 'get', 'llm.key_file'], true);
  assert.strictEqual(r.stdout.trim(), JSON.stringify(keyFile), 'config get prints the PATH');
  step(['config', 'list'], true);
  step(['config', 'list', '--json'], true);
  r = step(['llm', 'set', '--provider', 'openai', '--base-url', 'http://127.0.0.1:9/v1', '--key-file', keyFile], true);
  assert.match(r.stdout + r.stderr, /key file .* is usable/);
  r = step(['llm'], true);
  assert.match(r.stdout, /key: +file .*gateway\.key \(usable\)/);
  r = step(['llm', '--json'], true);
  const st = json(r.stdout).llm;
  assert.deepStrictEqual([st.key_file, st.key_present, st.usable], [keyFile, true, true]);
  step(['llm', 'test', '--timeout', '3000'], false); // nothing listens on :9 — the error must not carry the key
  r = step(['provider', 'add', 'ks', '--base-url', 'http://127.0.0.1:9', '--key-file-ref', keyFile], true);
  assert.match(r.stdout + r.stderr, /key file usable/);
  r = step(['provider', 'list'], true);
  assert.match(r.stdout, /key file .*gateway\.key \(usable\)/);
  r = step(['provider', 'list', '--json'], true);
  const row = json(r.stdout).providers.find((p) => p.name === 'ks');
  assert.deepStrictEqual([row.keyFileRef, row.keyFileUsable], [keyFile, true]);
  r = step(['use', 'ks'], false);
  assert.match(r.stdout + r.stderr, /would write a copy of that key/);
  // A loosened file: every surface names the path and the reason, still never the value.
  fs.chmodSync(keyFile, 0o644);
  r = step(['config', 'set', 'llm.key_file', keyFile], true);
  assert.match(r.stdout + r.stderr, /not usable: key file .*must be 0600/);
  r = step(['llm', '--json'], true);
  assert.deepStrictEqual([json(r.stdout).llm.usable, json(r.stdout).llm.reason], [false, 'key-file-unusable']);
  r = step(['llm', 'test', '--timeout', '3000'], false);
  assert.match(r.stdout + r.stderr, /must be 0600/);
  step(['provider', 'list'], true);
  // A key pasted where the path belongs is refused and not echoed.
  r = step(['config', 'set', 'llm.key_file', VALUE], false);
  assert.match(r.stdout + r.stderr, /absolute path/);
  step(['provider', 'add', 'ks2', '--base-url', 'http://127.0.0.1:9', '--key-file-ref', VALUE], false);
  step(['llm', 'set', '--key-file', VALUE], false);
  // `llm off` forgets the path; the file is untouched.
  step(['llm', 'off'], true);
  assert.strictEqual(cfg(home)['llm.key_file'], undefined);
  assert.strictEqual(fs.readFileSync(keyFile, 'utf8'), VALUE + '\n');

  outputs.forEach(function (o) {
    assert.ok(!o.text.includes(VALUE), 'the key leaked into the output of: ' + o.cmd);
  });
  // Nothing keyflip keeps (config, provider metadata, logs, ledger, the credential store) holds it.
  const hits = [];
  (function walk(d) {
    fs.readdirSync(d, { withFileTypes: true }).forEach(function (e) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile() && fs.readFileSync(p, 'latin1').includes(VALUE)) hits.push(p);
    });
  })(path.join(home, '.config'));
  [path.join(home, '.claude.json'), path.join(home, '.claude', 'settings.json')].forEach(function (p) {
    if (fs.existsSync(p) && fs.readFileSync(p, 'utf8').includes(VALUE)) hits.push(p);
  });
  assert.deepStrictEqual(hits, []);
});

// The config history is a git repo; its commit message is built from the command line. Versioning
// is forced ON here (the suite usually runs with KEYFLIP_VCS=off, which would make this vacuous).
test(
  'a refused command carrying a key writes no history; no history line holds the key',
  {
    skip: WIN || NO_GIT,
  },
  function () {
    const vcsOn = { KEYFLIP_VCS: 'on' };
    const home = mkhome(vcsOn);
    const keyFile = writeKeyFile(home);
    assert.ok(fs.existsSync(path.join(home, '.config', 'keyflip', '.git')), 'versioning is on for this test');
    const ok = function (args) {
      const r = run(home, args, vcsOn);
      assert.strictEqual(r.status, 0, args.join(' ') + ': ' + r.stdout + r.stderr);
    };
    // Leave a change that no lock commits yet, so a refused locked command has something to commit.
    ok(['config', 'set', 'llm.key_file', keyFile]);
    ok(['llm', 'set', '--provider', 'openai', '--base-url', 'http://127.0.0.1:9/v1', '--key-file', keyFile]);
    [
      ['config', 'set', 'llm.key_file', VALUE],
      ['provider', 'add', 'ks2', '--base-url', 'http://127.0.0.1:9', '--key-file-ref', VALUE],
      ['llm', 'set', '--key-file', VALUE],
      ['llm', 'set', VALUE],
      [VALUE],
    ].forEach(function (args) {
      const before = historyText(home);
      const r = run(home, args, vcsOn);
      assert.notStrictEqual(r.status, 0, args.join(' ') + ' is refused');
      const after = historyText(home);
      assert.ok(!after.includes(VALUE), 'the key reached the config history through: ' + args.join(' '));
      assert.strictEqual(after, before, 'a refused command writes no history: ' + args.join(' '));
    });
    // A command that succeeds with a flag VALUE in it records only its command and subcommand.
    ok(['provider', 'add', 'ks', '--base-url', 'http://127.0.0.1:9', '--key-file-ref', keyFile]);
    const hist = historyText(home);
    ['openai', keyFile, '127.0.0.1'].forEach(function (flagValue) {
      assert.ok(!hist.includes(flagValue), 'a flag value reached a history message: ' + flagValue);
    });
    assert.match(hist, /keyflip: provider add$/m);
  },
);

// The history message is a closed set: the command and only known dispatched subcommands before
// the first flag or unknown word. User-chosen names, config key paths, flag values, paths, URLs,
// line breaks, long or odd words, and pasted keys are all dropped.
test('vcsLabel keeps the command words and drops every argument value', async function () {
  const { vcsLabel } = await import('../src/cli.js');
  const cases = [
    [['config', ['set', 'llm.key_file', VALUE]], 'config set'],
    [['llm', ['set', '--key-file', VALUE]], 'llm set'],
    [['llm', ['set', '--provider', 'openai', '--key-env', 'GW_KEY']], 'llm set'],
    [['provider', ['add', 'ks', '--base-url', 'http://127.0.0.1:9', '--key-file-ref', '/k/a.key']], 'provider add'],
    [['provider', ['add', '/home/u/keys/a.key']], 'provider add'],
    [['llm', ['set', 'a\nb']], 'llm set'],
    [['llm', ['set', 'x'.repeat(30000)]], 'llm set'],
    [['llm', ['set', '', VALUE]], 'llm set'],
    [['llm', ['set', 'çğış']], 'llm set'],
    [['config', ['set', 'Llm.Key_File', 'Llm.Key_File']], 'config set'],
    [['bad cmd', ['set']], 'update'],
    [[undefined, undefined], 'update'],
    [['status', null], 'status'],
    [['pools', ['usable', 'qoder:' + VALUE]], 'pools usable'],
  ];
  cases.forEach(function (c) {
    assert.strictEqual(vcsLabel(c[0][0], c[0][1]), c[1], JSON.stringify(c[0]).slice(0, 80));
  });
});

test('vcsLabel drops pasted keys in positional arguments', async function () {
  const { vcsLabel } = await import('../src/cli.js');
  const pasted = 'FAKE-sk-0000-EXAMPLE';
  const cases = [
    [['provider', ['add', pasted]], 'provider add'],
    [['provider', ['add', 'ks', pasted]], 'provider add'],
    [['provider', ['add', pasted, 'list']], 'provider add'],
    [['provider', [pasted, 'add']], 'provider'],
    [['add', [pasted]], 'add'],
    [['config', ['set', pasted]], 'config set'],
    [['config', ['set', 'llm.key_file', pasted]], 'config set'],
    [['llm', ['set', pasted]], 'llm set'],
    [['kiro', ['apikey', 'add', pasted]], 'kiro apikey add'],
    [['kiro', ['apikey', pasted]], 'kiro apikey'],
    [['mcp', ['token', 'revoke', pasted]], 'mcp token revoke'],
    [['autoswitch', ['service', 'refresh']], 'autoswitch service refresh'],
    [['context', ['decision', 'add', pasted]], 'context decision add'],
    [['context', ['task', 'set', pasted]], 'context task set'],
    [['context', ['sync', 'mode', 'local']], 'context sync mode'],
  ];
  cases.forEach(function (c) {
    const out = vcsLabel(c[0][0], c[0][1]);
    assert.ok(!out.includes(pasted), 'pasted key leaked into vcsLabel output');
    assert.strictEqual(out, c[1], JSON.stringify(c[0]).slice(0, 80));
  });
});
