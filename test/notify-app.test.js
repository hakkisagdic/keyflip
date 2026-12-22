import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import _child_process from 'child_process';
import { fileURLToPath } from 'url';
import * as notify from '../src/notify.js';
import { makeCtx, assertPrivateMode } from './helpers.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.join(__dirname, '..');
const BIN = path.join(REPO_ROOT, 'bin', 'keyflip.js');
const DARWIN_ONLY = process.platform !== 'darwin' ? { skip: 'macOS only (desktop notifications require darwin)' } : {};

function setupSandbox(opts) {
  opts = opts || {};
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'keyflip-app-test-'));
  const home = path.join(base, 'home');
  const binDir = path.join(base, 'bin');
  const osascriptHit = path.join(base, 'osascript-was-called.txt');
  const stubLog = path.join(base, 'stub-calls.jsonl');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });

  // Poison `osascript` placed first on PATH — must never be executed.
  const osaShim = path.join(binDir, 'osascript');
  fs.writeFileSync(
    osaShim,
    '#!/bin/sh\necho "osascript called: $*" >> ' + JSON.stringify(osascriptHit) + '\nexit 99\n',
    { mode: 0o755 },
  );

  let appPath = opts.appPath;
  if (!opts.skipStub) {
    const stubExit = opts.stubExit === undefined ? 0 : opts.stubExit;
    const sleepSec = opts.stubSleepSec || 0;
    const scriptBody =
      '#! ' +
      process.execPath +
      '\n' +
      'const fs = require("fs");\n' +
      'const out = ' +
      JSON.stringify(stubLog) +
      ';\n' +
      'fs.appendFileSync(out, JSON.stringify({ argv: process.argv.slice(2), pid: process.pid }) + "\\n");\n' +
      (sleepSec > 0
        ? 'setTimeout(function () { process.exit(' + stubExit + '); }, ' + sleepSec * 1000 + ');\n'
        : 'process.exit(' + stubExit + ');\n');

    if (opts.bundleLayout) {
      const bundle = path.join(base, 'Keyflip.app');
      const macos = path.join(bundle, 'Contents', 'MacOS');
      fs.mkdirSync(macos, { recursive: true });
      const exe = path.join(macos, 'Keyflip');
      fs.writeFileSync(exe, scriptBody, { mode: 0o755 });
      appPath = bundle;
    } else {
      const exe = path.join(base, 'keyflip-notify-stub');
      fs.writeFileSync(exe, scriptBody, { mode: 0o755 });
      appPath = exe;
    }
  }

  return { base, home, binDir, osascriptHit, stubLog, appPath };
}

function runCli(sb, args, extraEnv) {
  const env = Object.assign({}, process.env, {
    HOME: sb.home,
    USERPROFILE: sb.home,
    XDG_CONFIG_HOME: path.join(sb.home, '.config'),
    KEYFLIP_CONFIG_DIR: path.join(sb.home, '.config', 'keyflip'),
    PATH: sb.binDir + path.delimiter + (process.env.PATH || ''),
    KEYFLIP_TEST_CLAUDE: 'stopped',
  });
  if (sb.appPath !== undefined) env.KEYFLIP_NOTIFY_APP = sb.appPath;
  else delete env.KEYFLIP_NOTIFY_APP;
  if (extraEnv) Object.assign(env, extraEnv);
  return _child_process.spawnSync(process.execPath, [BIN].concat(args), { encoding: 'utf8', env: env });
}

function readStubCalls(sb) {
  if (!fs.existsSync(sb.stubLog)) return [];
  const text = fs.readFileSync(sb.stubLog, 'utf8').trim();
  if (!text) return [];
  return text.split('\n').map(function (line) {
    return JSON.parse(line);
  });
}

test(
  'keyflip notify send passes title, body, group, and valid --open URLs as separate arguments and never invokes osascript',
  DARWIN_ONLY,
  function () {
    for (const layout of [false, true]) {
      const sb = setupSandbox({ bundleLayout: layout });
      const urls = [
        'https://jira.example.com/browse/FAB-5073',
        'http://127.0.0.1:4321/panel?tab=quota',
        'http://localhost:3847/',
      ];
      for (let i = 0; i < urls.length; i++) {
        const r = runCli(sb, [
          'notify',
          'send',
          '--title',
          'Quota alert',
          '--body',
          'Account rotated to alice',
          '--open',
          urls[i],
          '--group',
          'quota:alice',
        ]);
        assert.strictEqual(r.status, 0, r.stderr);
      }
      const calls = readStubCalls(sb);
      assert.strictEqual(calls.length, 3);
      assert.deepStrictEqual(calls[0].argv, [
        '--title',
        'Quota alert',
        '--body',
        'Account rotated to alice',
        '--group',
        'quota:alice',
        '--open',
        'https://jira.example.com/browse/FAB-5073',
      ]);
      assert.deepStrictEqual(calls[1].argv, [
        '--title',
        'Quota alert',
        '--body',
        'Account rotated to alice',
        '--group',
        'quota:alice',
        '--open',
        'http://127.0.0.1:4321/panel?tab=quota',
      ]);
      assert.deepStrictEqual(calls[2].argv, [
        '--title',
        'Quota alert',
        '--body',
        'Account rotated to alice',
        '--group',
        'quota:alice',
        '--open',
        'http://localhost:3847/',
      ]);
      assert.strictEqual(fs.existsSync(sb.osascriptHit), false, 'poison osascript must never be called');
    }
  },
);

test(
  'keyflip notify send truncates title/body (200/600), preserves Turkish alphabet, passes shell metacharacters literally, and redacts secrets',
  DARWIN_ONLY,
  function () {
    const sb = setupSandbox();
    const longTitle = 'A'.repeat(250);
    const longBody = 'Çğİöşü '.repeat(120) + '$(echo pwn) `id` "quoted" sk-ant-FAKE-0000 ' + 'B'.repeat(500);
    const r = runCli(sb, ['notify', 'send', '--title', longTitle, '--body', longBody]);
    assert.strictEqual(r.status, 0, r.stderr);
    const calls = readStubCalls(sb);
    assert.strictEqual(calls.length, 1);
    const argv = calls[0].argv;
    assert.strictEqual(argv[0], '--title');
    assert.strictEqual(Array.from(argv[1]).length, 200);
    assert.strictEqual(argv[2], '--body');
    assert.strictEqual(Array.from(argv[3]).length, 600);
    assert.ok(argv[3].includes('Çğİöşü'), 'Turkish letters preserved');

    // Shorter body containing shell metacharacters + fake secret reaches stub intact (with secret redacted)
    const r2 = runCli(sb, [
      'notify',
      'send',
      '--title',
      'Çalışma özeti',
      '--body',
      '$(whoami) `uname` sk-ant-FAKE-0000 tamamlandı',
    ]);
    assert.strictEqual(r2.status, 0, r2.stderr);
    const calls2 = readStubCalls(sb);
    assert.strictEqual(calls2[1].argv[1], 'Çalışma özeti');
    assert.ok(calls2[1].argv[3].includes('$(whoami) `uname`'), 'shell metacharacters passed as literal arg');
    assert.strictEqual(calls2[1].argv[3].indexOf('sk-ant-FAKE-0000'), -1, 'secret redacted before reaching app');
    assert.strictEqual(fs.existsSync(sb.osascriptHit), false);
  },
);

test('invalid --open addresses exit 2 without invoking the app or osascript', function () {
  const sb = setupSandbox();
  const badUrls = [
    'file:///etc/passwd',
    'javascript:alert(1)',
    'ssh://user@host/path',
    '/etc/passwd',
    './relative/path',
    'relative/path',
    'data:text/html,hi',
    'ftp://example.com/file',
    'mailto:user@example.com',
    '//evil.example/path',
    '',
    'https://example.com/\nfoo',
    'https://example.com/\tbar',
    'https://example.com/ space',
    'https://user:FAKE@example.com/panel',
    'http://evil.com\\@good.com',
    'http://.',
    'http://..',
    'httpİ://example.com',
    'https://example.com/' + 'a'.repeat(30000),
  ];

  for (let i = 0; i < badUrls.length; i++) {
    const r = runCli(sb, ['notify', 'send', '--title', 'Title', '--body', 'Body', '--open', badUrls[i]]);
    assert.strictEqual(r.status, 2, 'expected exit 2 for: ' + JSON.stringify(badUrls[i]) + ' stderr=' + r.stderr);
  }
  assert.strictEqual(readStubCalls(sb).length, 0, 'stub must never be invoked on invalid --open');
  assert.strictEqual(fs.existsSync(sb.osascriptHit), false, 'osascript must never be invoked');
});

test('invalid --title, --body, --group, and malformed CLI flags exit 2 without invoking the app', function () {
  const sb = setupSandbox();
  const badArgvSets = [
    ['notify', 'send'],
    ['notify', 'send', '--title', 'Only title'],
    ['notify', 'send', '--body', 'Only body'],
    ['notify', 'send', '--title', '   \n\t ', '--body', 'Body'],
    ['notify', 'send', '--title', 'Title', '--body', '   '],
    ['notify', 'send', '--title', 'Title', '--body', 'Body', '--group', '../bad'],
    ['notify', 'send', '--title', 'Title', '--body', 'Body', '--group', ''],
    ['notify', 'send', '--title', 'Title', '--body', 'Body', '--unknown', '1'],
    ['notify', 'send', '--title', 'Title', '--body', 'Body', 'extra-positional'],
    ['notify', 'send', '--title', 'Title', '--body'],
    ['notify', 'send', '--title', 'A', '--title', 'B', '--body', 'Body'],
    [
      'notify',
      'send',
      '--title',
      'A',
      '--body',
      'Body',
      '--open',
      'https://ok.example',
      '--open',
      'file:///etc/passwd',
    ],
  ];

  for (let i = 0; i < badArgvSets.length; i++) {
    const r = runCli(sb, badArgvSets[i]);
    assert.strictEqual(r.status, 2, 'expected exit 2 for args: ' + JSON.stringify(badArgvSets[i]));
  }
  assert.strictEqual(readStubCalls(sb).length, 0);
  assert.strictEqual(fs.existsSync(sb.osascriptHit), false);
});

test(
  'missing app exits 3, writes one sanitized line to notify.log (0600), and never calls osascript',
  DARWIN_ONLY,
  function () {
    const sb = setupSandbox({ skipStub: true });
    sb.appPath = path.join(sb.base, 'MissingKeyflip.app');
    const r = runCli(sb, [
      'notify',
      'send',
      '--title',
      'Secret title sk-ant-FAKE-0000',
      '--body',
      'Secret body',
      '--group',
      'quota',
    ]);
    assert.strictEqual(r.status, 3, r.stderr);
    assert.strictEqual(fs.existsSync(sb.osascriptHit), false);

    const logFile = path.join(sb.home, '.config', 'keyflip', 'notify.log');
    assert.ok(fs.existsSync(logFile), 'notify.log created');
    assertPrivateMode(logFile);
    const content = fs.readFileSync(logFile, 'utf8');
    const lines = content.trim().split('\n');
    assert.strictEqual(lines.length, 1);
    assert.match(lines[0], /status=app-missing exit=3 group=quota/);
    assert.strictEqual(content.indexOf('Secret title'), -1, 'title must not be logged');
    assert.strictEqual(content.indexOf('Secret body'), -1, 'body must not be logged');
    assert.strictEqual(content.indexOf('sk-ant-FAKE-0000'), -1, 'secret must not be logged');

    // Unset KEYFLIP_NOTIFY_APP with empty HOME also exits 3 and appends to notify.log.
    // Clear test-guard env vars for this one isolated empty-HOME subprocess so the production
    // default-path missing check ($HOME/Applications/Keyflip.app) runs end-to-end without writing spawns.log.
    const sb2 = setupSandbox({ skipStub: true });
    const r2 = runCli(sb2, ['notify', 'send', '--title', 'Test', '--body', 'Body'], {
      KEYFLIP_TEST_OFFLINE: '',
      NODE_TEST_CONTEXT: '',
    });
    assert.strictEqual(r2.status, 3, r2.stderr);
    assert.strictEqual(fs.existsSync(sb2.osascriptHit), false);
    const sb2Log = fs.readFileSync(path.join(sb2.home, '.config', 'keyflip', 'notify.log'), 'utf8');
    assert.match(sb2Log, /status=app-missing exit=3/);

    // Non-executable file also treated as missing (exit 3).
    const nonExec = path.join(sb2.base, 'not-executable');
    fs.writeFileSync(nonExec, '#!/bin/sh\nexit 0\n', { mode: 0o644 });
    const r3 = runCli(sb2, ['notify', 'send', '--title', 'Test', '--body', 'Body'], { KEYFLIP_NOTIFY_APP: nonExec });
    assert.strictEqual(r3.status, 3, r3.stderr);
  },
);

test(
  'permission denied (stub exits 4) exits 4, writes one line to notify.log, and never calls osascript',
  DARWIN_ONLY,
  function () {
    const sb = setupSandbox({ stubExit: 4 });
    const r = runCli(sb, ['notify', 'send', '--title', 'Switch', '--body', 'Switched to work', '--group', 'switch']);
    assert.strictEqual(r.status, 4, r.stderr);
    assert.strictEqual(readStubCalls(sb).length, 1);
    assert.strictEqual(fs.existsSync(sb.osascriptHit), false);

    const logFile = path.join(sb.home, '.config', 'keyflip', 'notify.log');
    assert.ok(fs.existsSync(logFile));
    const lines = fs.readFileSync(logFile, 'utf8').trim().split('\n');
    assert.strictEqual(lines.length, 1);
    assert.match(lines[0], /status=not-allowed exit=4 group=switch/);
  },
);

test(
  'two notifications with the same --group pass the same thread identifier; omitting --group omits the flag',
  DARWIN_ONLY,
  function () {
    const sb = setupSandbox();
    const r1 = runCli(sb, ['notify', 'send', '--title', 'First', '--body', 'One', '--group', 'quota-main']);
    const r2 = runCli(sb, ['notify', 'send', '--title', 'Second', '--body', 'Two', '--group', 'quota-main']);
    const r3 = runCli(sb, ['notify', 'send', '--title', 'Third', '--body', 'Three']);
    assert.strictEqual(r1.status, 0, r1.stderr);
    assert.strictEqual(r2.status, 0, r2.stderr);
    assert.strictEqual(r3.status, 0, r3.stderr);

    const calls = readStubCalls(sb);
    assert.strictEqual(calls.length, 3);
    assert.strictEqual(calls[0].argv[calls[0].argv.indexOf('--group') + 1], 'quota-main');
    assert.strictEqual(calls[1].argv[calls[1].argv.indexOf('--group') + 1], 'quota-main');
    assert.strictEqual(calls[2].argv.indexOf('--group'), -1);
  },
);

test('CLI notify send exits 1 when the app fails with exit 1', DARWIN_ONLY, function () {
  const sbFail = setupSandbox({ stubExit: 1 });
  const rFail = runCli(sbFail, ['notify', 'send', '--title', 'T', '--body', 'B']);
  assert.strictEqual(rFail.status, 1);
});

test('dependency failures, timeouts, empty/unknown runner results, and pre-existing notify.log behave safely', async function () {
  const ctx = makeCtx({ platform: 'darwin' });
  const logFile = notify.notifyLogPath(ctx);
  fs.writeFileSync(logFile, '2025-12-31T00:00:00.000Z status=prior exit=4 group=- detail=earlier\n', { mode: 0o600 });

  // Timeout via real slow stub
  const sbSlow = setupSandbox({ stubSleepSec: 2, stubExit: 0 });
  const rSlow = await notify.sendDesktop(
    ctx,
    { title: 'T', body: 'B', group: 'slow' },
    { appPath: sbSlow.appPath, timeoutMs: 120 },
  );
  assert.strictEqual(rSlow.ok, false);
  assert.strictEqual(rSlow.code, 1);
  assert.strictEqual(rSlow.reason, 'app-timeout');

  // Empty / unknown runner responses never count as ok
  for (const badRes of [null, undefined, {}, { stdout: '' }]) {
    const rUnk = await notify.sendDesktop(
      ctx,
      { title: 'T', body: 'B' },
      {
        run: async function () {
          return badRes;
        },
      },
    );
    assert.strictEqual(rUnk.ok, false);
    assert.strictEqual(rUnk.code, 1);
    assert.strictEqual(rUnk.reason, 'app-unknown-result');
  }

  // Throwing runner is caught and logged
  const rThrow = await notify.sendDesktop(
    ctx,
    { title: 'T', body: 'B' },
    {
      run: async function () {
        throw new Error('boom-runner');
      },
    },
  );
  assert.strictEqual(rThrow.ok, false);
  assert.strictEqual(rThrow.code, 1);
  assert.strictEqual(rThrow.reason, 'app-error');

  // Pre-existing log line preserved + 6 new failure lines appended (1 timeout, 4 unknown, 1 throw)
  const lines = fs.readFileSync(logFile, 'utf8').trim().split('\n');
  assert.strictEqual(lines.length, 7);
  assert.match(lines[0], /status=prior/);
  assert.match(lines[1], /status=app-timeout/);

  // Unwritable notify.log (directory at log path) does not crash or turn failure into success
  const badCtx = makeCtx({ platform: 'darwin' });
  fs.mkdirSync(notify.notifyLogPath(badCtx), { recursive: true });
  const rDirLog = await notify.sendDesktop(badCtx, { title: 'T', body: 'B' }, { appPath: '/no/such/Keyflip.app' });
  assert.strictEqual(rDirLog.ok, false);
  assert.strictEqual(rDirLog.code, 3);
});

test('notify send --json returns structured output for success and errors', DARWIN_ONLY, function () {
  const sb = setupSandbox();
  const okRes = runCli(sb, [
    'notify',
    'send',
    '--title',
    'Hello',
    '--body',
    'World',
    '--open',
    'http://127.0.0.1:4321/',
    '--group',
    'g1',
    '--json',
  ]);
  assert.strictEqual(okRes.status, 0, okRes.stderr);
  const okJson = JSON.parse(okRes.stdout);
  assert.strictEqual(okJson.ok, true);
  assert.strictEqual(okJson.code, 0);
  assert.strictEqual(okJson.group, 'g1');
  assert.strictEqual(okJson.open, 'http://127.0.0.1:4321/');

  const badUrlRes = runCli(sb, [
    'notify',
    'send',
    '--title',
    'Hello',
    '--body',
    'World',
    '--open',
    'ssh://host',
    '--json',
  ]);
  assert.strictEqual(badUrlRes.status, 2);
  const badJson = JSON.parse(badUrlRes.stdout);
  assert.strictEqual(badJson.ok, false);
  assert.strictEqual(badJson.code, 2);
  assert.strictEqual(badJson.error.code, 'invalid-open-url');

  const sbDenied = setupSandbox({ stubExit: 4 });
  const deniedRes = runCli(sbDenied, ['notify', 'send', '--title', 'Hello', '--body', 'World', '--json']);
  assert.strictEqual(deniedRes.status, 4);
  const deniedJson = JSON.parse(deniedRes.stdout);
  assert.strictEqual(deniedJson.ok, false);
  assert.strictEqual(deniedJson.code, 4);
  assert.strictEqual(deniedJson.error.code, 'not-allowed');
});

test('scripts/build-keyflip-app.sh --dry-run prints swiftc and codesign steps and writes no file', function () {
  const emptyHome = fs.mkdtempSync(path.join(os.tmpdir(), 'keyflip-dry-home-'));
  const scriptPath = path.join(REPO_ROOT, 'scripts', 'build-keyflip-app.sh');
  // Even without Xcode/swiftc on PATH, --dry-run succeeds and touches nothing.
  const r = _child_process.spawnSync('bash', [scriptPath, '--dry-run'], {
    encoding: 'utf8',
    env: { HOME: emptyHome, PATH: '/usr/bin:/bin' },
  });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stdout, /swiftc\b/);
  assert.match(r.stdout, /main\.swift" "[^"]*claude-quit\.swift"/);
  assert.match(
    r.stdout,
    /make the certificate "Keyflip Local Signing" in "[^"]*signing\/keyflip-signing\.keychain-db"/,
  );
  assert.match(r.stdout, /codesign\b.*--sign "Keyflip Local Signing"/);
  assert.match(r.stdout, /dev\.keyflip\.notify/);
  assert.deepStrictEqual(fs.readdirSync(emptyHome), [], '--dry-run must write no files into HOME');

  const badFlag = _child_process.spawnSync('bash', [scriptPath, '--bogus'], {
    encoding: 'utf8',
    env: { HOME: emptyHome, PATH: '/usr/bin:/bin' },
  });
  assert.strictEqual(badFlag.status, 2);
});

test('src/notify.js has no osascript desktop path and Keyflip.app bundle assets are complete', function () {
  const notifySrc = fs.readFileSync(path.join(REPO_ROOT, 'src', 'notify.js'), 'utf8');
  assert.strictEqual(notifySrc.indexOf('osascript'), -1, 'src/notify.js must not reference osascript');
  assert.strictEqual(
    notifySrc.indexOf('display notification'),
    -1,
    'src/notify.js must not build AppleScript notifications',
  );

  const appDir = path.join(REPO_ROOT, 'src', 'native', 'keyflip-app');
  assert.ok(fs.existsSync(path.join(appDir, 'Keyflip.icns')), 'Keyflip.icns present');
  const plist = fs.readFileSync(path.join(appDir, 'Info.plist'), 'utf8');
  assert.match(plist, /<string>dev\.keyflip\.notify<\/string>/);
  assert.match(plist, /<string>Keyflip<\/string>/);
  assert.match(plist, /<string>Keyflip\.icns<\/string>/);
  assert.match(plist, /<key>LSUIElement<\/key>\s*<true\/>/);

  const swift = fs.readFileSync(path.join(appDir, 'main.swift'), 'utf8');
  assert.match(swift, /UNUserNotificationCenter/);
  assert.match(swift, /NSWorkspace\.shared\.open/);
  assert.strictEqual(swift.indexOf('osascript'), -1);
  assert.strictEqual(swift.indexOf('.ephemeral'), -1, 'main.swift must not use iOS-only .ephemeral status');
});

test('regression: src/notify.js, src/cli.js, and main.swift contain no osascript or /usr/bin/osascript reference', async function () {
  for (const rel of ['src/notify.js', 'src/cli.js', 'src/native/keyflip-app/main.swift']) {
    const src = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    assert.strictEqual(src.indexOf('/usr/bin/osascript'), -1, rel + ' must not contain /usr/bin/osascript');
    assert.strictEqual(/osascript/i.test(src), false, rel + ' must not reference osascript');
  }

  // Behavioral check across delivery, missing app, and denied permission via injected runner.
  const ctx = makeCtx({ platform: 'darwin' });
  notify.setConfig(ctx, { desktop: true, events: ['switch'] });
  const seenCmds = [];
  const recRun = async function (cmd) {
    seenCmds.push(cmd);
    return { code: seenCmds.length === 1 ? 0 : 4, stdout: '', stderr: '', error: null };
  };
  const rOk = await notify.send(ctx, 'switch', { message: 'ok' }, { run: recRun });
  assert.strictEqual(rOk.sent, true);
  const rDenied = await notify.send(ctx, 'switch', { message: 'denied' }, { run: recRun });
  assert.strictEqual(rDenied.sent, false);
  const rMissing = await notify.send(
    ctx,
    'switch',
    { message: 'missing' },
    { run: recRun, checkAppExists: true, appPath: path.join(ctx.home, 'NoKeyflip.app') },
  );
  assert.strictEqual(rMissing.sent, false);
  assert.strictEqual(seenCmds.length, 2);
  for (const c of seenCmds) {
    assert.notStrictEqual(c, '/usr/bin/osascript');
    assert.strictEqual(/osascript/i.test(c), false);
  }
});

test('off macOS (not-macos) exits 3 and writes one sanitized line to notify.log (0600)', async function () {
  const ctx = makeCtx({ platform: 'linux' });
  const r = await notify.sendDesktop(ctx, {
    title: 'SecretTitle sk-ant-FAKE-0000',
    body: 'SecretBody',
    group: 'quota',
  });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.code, 3);
  assert.strictEqual(r.reason, 'not-macos');
  const logFile = notify.notifyLogPath(ctx);
  assert.ok(fs.existsSync(logFile), 'notify.log created off macOS');
  assertPrivateMode(logFile);
  const content = fs.readFileSync(logFile, 'utf8');
  const lines = content.trim().split('\n');
  assert.strictEqual(lines.length, 1);
  assert.match(lines[0], /status=not-macos exit=3 group=quota/);
  assert.strictEqual(content.indexOf('SecretTitle'), -1);
  assert.strictEqual(content.indexOf('SecretBody'), -1);
  assert.strictEqual(content.indexOf('sk-ant-FAKE-0000'), -1);
});

test('first-run desktop send waits longer than 5 s for permission and records known state for later 5 s sends', async function () {
  assert.ok(notify.DESKTOP_FIRST_RUN_TIMEOUT_MS >= 60000, 'first-run timeout must be generous');
  assert.strictEqual(notify.DESKTOP_TIMEOUT_MS, 5000);

  // 1. State-machine verification for timeout selection across first run, failures, rebuilds, and overrides.
  const ctx = makeCtx({ platform: 'darwin' });
  const stubFile = path.join(ctx.home, 'StubApp');
  fs.writeFileSync(stubFile, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const recordedTimeouts = [];
  const makeRunner = function (res) {
    return async function (_bin, _argv, _input, runOpts) {
      recordedTimeouts.push(runOpts.timeoutMs);
      return res;
    };
  };

  // Initial send uses DESKTOP_FIRST_RUN_TIMEOUT_MS and persists state on exit 0.
  const r1 = await notify.sendDesktop(
    ctx,
    { title: 'First', body: 'Prompt' },
    { appPath: stubFile, checkAppExists: true, run: makeRunner({ code: 0, stdout: '', stderr: '', error: null }) },
  );
  assert.strictEqual(r1.ok, true);
  assert.strictEqual(recordedTimeouts[0], notify.DESKTOP_FIRST_RUN_TIMEOUT_MS);
  const statePath = notify.notifyAppStatePath(ctx);
  assert.ok(fs.existsSync(statePath));
  assertPrivateMode(statePath);

  // Subsequent send for unchanged app uses DESKTOP_TIMEOUT_MS (5000).
  const r2 = await notify.sendDesktop(
    ctx,
    { title: 'Second', body: 'Normal' },
    { appPath: stubFile, checkAppExists: true, run: makeRunner({ code: 0, stdout: '', stderr: '', error: null }) },
  );
  assert.strictEqual(r2.ok, true);
  assert.strictEqual(recordedTimeouts[1], notify.DESKTOP_TIMEOUT_MS);

  // Rebuilding app (updated mtime) resets to DESKTOP_FIRST_RUN_TIMEOUT_MS.
  const future = new Date(Date.now() + 10000);
  fs.utimesSync(stubFile, future, future);
  const r3 = await notify.sendDesktop(
    ctx,
    { title: 'Rebuilt', body: 'After rebuild' },
    { appPath: stubFile, checkAppExists: true, run: makeRunner({ code: 0, stdout: '', stderr: '', error: null }) },
  );
  assert.strictEqual(r3.ok, true);
  assert.strictEqual(recordedTimeouts[2], notify.DESKTOP_FIRST_RUN_TIMEOUT_MS);

  // Corrupt state file fails safe to DESKTOP_FIRST_RUN_TIMEOUT_MS and recovers on next success.
  fs.writeFileSync(statePath, '{corrupt json', { mode: 0o600 });
  await notify.sendDesktop(
    ctx,
    { title: 'Corrupt', body: 'Safe fallback' },
    { appPath: stubFile, checkAppExists: true, run: makeRunner({ code: 0, stdout: '', stderr: '', error: null }) },
  );
  assert.strictEqual(recordedTimeouts[3], notify.DESKTOP_FIRST_RUN_TIMEOUT_MS);

  // Explicit opts.timeoutMs always wins.
  await notify.sendDesktop(
    ctx,
    { title: 'Explicit', body: 'Override' },
    {
      appPath: stubFile,
      checkAppExists: true,
      timeoutMs: 250,
      run: makeRunner({ code: 0, stdout: '', stderr: '', error: null }),
    },
  );
  assert.strictEqual(recordedTimeouts[4], 250);

  // Fresh context: timeout / exit 1 / missing app do NOT record permissionKnown, so retry keeps long wait.
  const ctxFail = makeCtx({ platform: 'darwin' });
  const failTimeouts = [];
  await notify.sendDesktop(
    ctxFail,
    { title: 'T', body: 'B' },
    {
      appPath: stubFile,
      checkAppExists: true,
      run: async function (_bin, _argv, _input, runOpts) {
        failTimeouts.push(runOpts.timeoutMs);
        return { code: 1, stdout: '', stderr: '', error: null, timedOut: true };
      },
    },
  );
  assert.strictEqual(fs.existsSync(notify.notifyAppStatePath(ctxFail)), false);
  await notify.sendDesktop(
    ctxFail,
    { title: 'T', body: 'B' },
    {
      appPath: stubFile,
      checkAppExists: true,
      run: async function (_bin, _argv, _input, runOpts) {
        failTimeouts.push(runOpts.timeoutMs);
        return { code: 4, stdout: '', stderr: '', error: null };
      },
    },
  );
  // Exit 4 (denied) DOES record a known decision so subsequent sends use normal 5s timeout.
  await notify.sendDesktop(
    ctxFail,
    { title: 'T', body: 'B' },
    {
      appPath: stubFile,
      checkAppExists: true,
      run: async function (_bin, _argv, _input, runOpts) {
        failTimeouts.push(runOpts.timeoutMs);
        return { code: 4, stdout: '', stderr: '', error: null };
      },
    },
  );
  assert.deepStrictEqual(failTimeouts, [
    notify.DESKTOP_FIRST_RUN_TIMEOUT_MS,
    notify.DESKTOP_FIRST_RUN_TIMEOUT_MS,
    notify.DESKTOP_TIMEOUT_MS,
  ]);
});

test(
  'first-run CLI stub sleeping > 5 s succeeds on the long first-run timeout without hitting app-timeout',
  DARWIN_ONLY,
  function () {
    const sb = setupSandbox({ stubSleepSec: 5.5, stubExit: 0 });
    const r = runCli(sb, ['notify', 'send', '--title', 'First run', '--body', 'Grant permission']);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.strictEqual(readStubCalls(sb).length, 1);
    assert.strictEqual(fs.existsSync(sb.osascriptHit), false);
    const stateFile = path.join(sb.home, '.config', 'keyflip', 'notify-app-state.json');
    assert.ok(fs.existsSync(stateFile), 'notify-app-state.json written after first run');
    assertPrivateMode(stateFile);
    assert.strictEqual(JSON.parse(fs.readFileSync(stateFile, 'utf8')).permissionKnown, true);
  },
);

test('keyflip notify send preserves values starting with -psn_ through CLI stub', DARWIN_ONLY, function () {
  const sb = setupSandbox();
  const r = runCli(sb, ['notify', 'send', '--title', '-psn_x', '--body', '-psn_0_12345']);
  assert.strictEqual(r.status, 0, r.stderr);
  const calls = readStubCalls(sb);
  assert.strictEqual(calls.length, 1);
  assert.deepStrictEqual(calls[0].argv, ['--title', '-psn_x', '--body', '-psn_0_12345']);
});

test('Swift main.swift typechecks cleanly and parseArgs handles -psn_ arguments safely', DARWIN_ONLY, function () {
  const which = _child_process.spawnSync('which', ['swiftc'], { encoding: 'utf8' });
  assert.strictEqual(which.status, 0, 'swiftc is required to typecheck main.swift (Xcode command line tools)');
  const swiftSrcPath = path.join(REPO_ROOT, 'src', 'native', 'keyflip-app', 'main.swift');
  const quitSrcPath = path.join(REPO_ROOT, 'src', 'native', 'keyflip-app', 'claude-quit.swift');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'keyflip-swift-test-'));
  const modCache = path.join(tmpDir, 'mod-cache');
  fs.mkdirSync(modCache, { recursive: true });
  try {
    // 1. Typecheck unmodified main.swift (proves it compiles without .ephemeral issues).
    const tc = _child_process.spawnSync(
      'swiftc',
      [
        '-typecheck',
        '-module-cache-path',
        modCache,
        '-framework',
        'Cocoa',
        '-framework',
        'UserNotifications',
        swiftSrcPath,
        quitSrcPath,
      ],
      { encoding: 'utf8' },
    );
    assert.strictEqual(tc.status, 0, tc.stderr);

    // 2. Compile a pure parseArgs test harness reusing main.swift functions (never launching NSApp).
    const swiftSrc = fs.readFileSync(swiftSrcPath, 'utf8');
    const entryMarker = '\nswitch parseArgs(CommandLine.arguments)';
    const idx = swiftSrc.indexOf(entryMarker);
    assert.ok(idx > 0, 'entrypoint marker found in main.swift');
    const harnessBody =
      swiftSrc.slice(0, idx) +
      `
func checkCase(_ name: String, _ args: [String], expectedKind: String, title: String? = nil, body: String? = nil) {
  switch parseArgs(args) {
  case .success(.clickHandler):
    if expectedKind != "click" {
      fputs("FAIL \\(name): got clickHandler, expected \\(expectedKind)\\n", stderr)
      exit(1)
    }
  case .success(.claude):
    if expectedKind != "claude" {
      fputs("FAIL \\(name): got a claude call, expected \\(expectedKind)\\n", stderr)
      exit(1)
    }
  case .success(.send(let req)):
    if expectedKind != "send" || req.title != title || req.body != body {
      fputs("FAIL \\(name): got send(title=\\(req.title), body=\\(req.body))\\n", stderr)
      exit(1)
    }
  case .failure(let err):
    if expectedKind != "fail" {
      fputs("FAIL \\(name): unexpected failure \\(err.message)\\n", stderr)
      exit(1)
    }
  }
}

checkCase("title_psn_x", ["Keyflip", "--title", "-psn_x", "--body", "Hello"], expectedKind: "send", title: "-psn_x", body: "Hello")
checkCase("title_body_psn_digits", ["Keyflip", "--title", "-psn_0_12345", "--body", "-psn_999"], expectedKind: "send", title: "-psn_0_12345", body: "-psn_999")
checkCase("equals_psn_x", ["Keyflip", "--title=-psn_x", "--body=-psn_0_12345"], expectedKind: "send", title: "-psn_x", body: "-psn_0_12345")
checkCase("leading_ls_psn_only", ["Keyflip", "-psn_0_12345"], expectedKind: "click")
checkCase("leading_ls_psn_then_flags", ["Keyflip", "-psn_0_12345", "--title", "Hi", "--body", "There"], expectedKind: "send", title: "Hi", body: "There")
checkCase("stray_psn_x_fails", ["Keyflip", "-psn_x"], expectedKind: "fail")
checkCase("stray_psn_empty_fails", ["Keyflip", "-psn_"], expectedKind: "fail")
checkCase("stray_psn_trailing_underscore_fails", ["Keyflip", "-psn_0_"], expectedKind: "fail")
checkCase("stray_psn_three_parts_fails", ["Keyflip", "-psn_0_1_2"], expectedKind: "fail")

// The calls keyflip makes to have Claude's quit confirmation answered: exact, and nothing beyond the two button lists.
let press = ["Keyflip", "--claude-press", "--pid", "42", "--window", "1", "--kind", "sheet"]
checkCase("claude_quit", ["Keyflip", "--claude-quit", "--pid", "42", "--pid", "43"], expectedKind: "claude")
checkCase("claude_quit_no_pid", ["Keyflip", "--claude-quit"], expectedKind: "fail")
checkCase("claude_quit_bad_pid", ["Keyflip", "--claude-quit", "--pid", "1x"], expectedKind: "fail")
checkCase("claude_quit_zero_pid", ["Keyflip", "--claude-quit", "--pid", "0"], expectedKind: "fail")
checkCase("claude_look", ["Keyflip", "--claude-look", "--pid", "42", "--limit-ms", "500"], expectedKind: "claude")
checkCase("claude_press", press + ["--button", "Quit anyway"], expectedKind: "claude")
checkCase("claude_press_no_button", press, expectedKind: "fail")
checkCase("claude_press_two_pids", press + ["--pid", "43", "--button", "Quit"], expectedKind: "fail")
checkCase("claude_press_bad_kind", ["Keyflip", "--claude-press", "--pid", "42", "--window", "1", "--kind", "window", "--button", "Quit"], expectedKind: "fail")
checkCase("claude_access", ["Keyflip", "--claude-access", "--ask"], expectedKind: "claude")
checkCase("claude_unknown", ["Keyflip", "--claude-type", "--pid", "42"], expectedKind: "fail")
checkCase("claude_after_other_flags", ["Keyflip", "--title", "T", "--body", "B", "--claude-quit"], expectedKind: "fail")
for title in ["Quit anyway", " QUIT ", "Yine de Çık", "Cancel", "\\u{0130}ptal", "İPTAL"] where !isPressableTitle(title) {
  fputs("FAIL pressable \\(title)\\n", stderr)
  exit(1)
}
for title in ["Wait for Claude", "Delete", "Quit and discard", "OK", ""] where isPressableTitle(title) {
  fputs("FAIL not pressable \\(title)\\n", stderr)
  exit(1)
}

// What a click opens: the stored address, checked again. Anything else opens nothing.
func checkClick(_ name: String, _ userInfo: [AnyHashable: Any], opens: String?) {
  let got = clickURL(userInfo)?.absoluteString
  if got != opens {
    fputs("FAIL \\(name): a click opens \\(got ?? "nothing")\\n", stderr)
    exit(1)
  }
}
checkClick("click_https", ["open": "https://example.com/a?b=c"], opens: "https://example.com/a?b=c")
checkClick("click_local_panel", ["open": "http://127.0.0.1:4321/"], opens: "http://127.0.0.1:4321/")
checkClick("click_none", [:], opens: nil)
checkClick("click_not_text", ["open": 7], opens: nil)
checkClick("click_file", ["open": "file:///etc/hosts"], opens: nil)
checkClick("click_javascript", ["open": "javascript:alert(1)"], opens: nil)
checkClick("click_credentials", ["open": "https://user:FAKE@example.com/"], opens: nil)

// A second notification of a group takes the first one's place; without a group nothing is replaced.
func check(_ name: String, _ ok: Bool) {
  if !ok {
    fputs("FAIL \\(name)\\n", stderr)
    exit(1)
  }
}
let first = buildRequest(SendRequest(title: "One", body: "1", openURL: nil, group: "quota"))
let second = buildRequest(SendRequest(title: "Two", body: "2", openURL: nil, group: "quota"))
let other = buildRequest(SendRequest(title: "Three", body: "3", openURL: nil, group: "switch"))
let loose = buildRequest(SendRequest(title: "Four", body: "4", openURL: nil, group: nil))
let loose2 = buildRequest(SendRequest(title: "Four", body: "4", openURL: nil, group: nil))
check("group_replaces_previous", second.replaces == [first.request.identifier])
check("group_same_identifier", second.request.identifier == first.request.identifier)
check("group_thread", second.request.content.threadIdentifier == "quota")
check("group_other_stays", other.replaces != [first.request.identifier])
check("no_group_replaces_nothing", loose.replaces.isEmpty)
check("no_group_own_identifier", loose.request.identifier != loose2.request.identifier)
check("no_open_click", clickURL(first.request.content.userInfo) == nil)
print("swift-parseArgs-ok")
`;
    const harnessFile = path.join(tmpDir, 'main.swift');
    const harnessBin = path.join(tmpDir, 'harness');
    fs.writeFileSync(harnessFile, harnessBody, 'utf8');
    const comp = _child_process.spawnSync(
      'swiftc',
      [
        '-module-cache-path',
        modCache,
        '-framework',
        'Cocoa',
        '-framework',
        'UserNotifications',
        harnessFile,
        quitSrcPath,
        '-o',
        harnessBin,
      ],
      { encoding: 'utf8' },
    );
    assert.strictEqual(comp.status, 0, comp.stderr);
    const runHarness = _child_process.spawnSync(harnessBin, [], { encoding: 'utf8' });
    assert.strictEqual(runHarness.status, 0, runHarness.stderr);
    assert.match(runHarness.stdout, /swift-parseArgs-ok/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// The whole build, not only a typecheck: compile, bundle, sign, verify, run. The binary only ever gets --self-test or
// a bad argument here, so it posts nothing and asks for no permission.
test('scripts/build-keyflip-app.sh builds a signed app that runs, over an old launcher too', DARWIN_ONLY, function (t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'keyflip-real-build-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  // The certificate goes to a folder of the test, never to the person's own.
  const signDir = path.join(base, 'signing');
  const env = Object.assign({}, process.env, { KEYFLIP_SIGN_DIR: signDir });
  const spawn = function (cmd, args) {
    return _child_process.spawnSync(cmd, args, { encoding: 'utf8', timeout: 300000, env: env });
  };
  if (spawn('swiftc', ['--version']).status !== 0) return t.skip('swiftc does not run here (Xcode command line tools)');
  try {
    const app = path.join(base, 'Keyflip.app');
    const macos = path.join(app, 'Contents', 'MacOS');
    // What install.sh used to leave at this path, made by the real osacompile where it runs. "applet" is the name
    // install.sh and the build script know a launcher by.
    const script = path.join(base, 'launcher.applescript');
    fs.writeFileSync(script, 'on run\nend run\n');
    if (spawn('/usr/bin/osacompile', ['-o', app, script]).status === 0) {
      assert.ok(fs.existsSync(path.join(macos, 'applet')), 'osacompile names its program applet');
    } else {
      t.diagnostic('osacompile does not run here: a stand-in launcher is used');
      fs.rmSync(app, { recursive: true, force: true });
      fs.mkdirSync(macos, { recursive: true });
      fs.writeFileSync(path.join(macos, 'applet'), 'old launcher');
    }

    // The keychain search list of the person, as macOS keeps it on disk.
    const listFile = path.join(os.homedir(), 'Library', 'Preferences', 'com.apple.security.plist');
    const searchList = () => (fs.existsSync(listFile) ? fs.readFileSync(listFile, 'base64') : null);
    const keychains = searchList();
    const buildScript = path.join(REPO_ROOT, 'scripts', 'build-keyflip-app.sh');
    const built = spawn('bash', [buildScript, '--out', app]);
    assert.strictEqual(built.status, 0, built.stderr);
    assert.match(built.stdout, /^Signed with: Keyflip Local Signing \(/m, built.stderr);
    assert.deepStrictEqual(fs.readdirSync(macos), ['Keyflip'], 'only the app itself is in the bundle');

    const verify = spawn('/usr/bin/codesign', ['--verify', '--strict', app]);
    assert.strictEqual(verify.status, 0, verify.stderr);
    const signed = spawn('/usr/bin/codesign', ['-dv', app]);
    assert.match(signed.stderr, /^Identifier=dev\.keyflip\.notify$/m);
    const plist = spawn('/usr/bin/plutil', ['-convert', 'json', '-o', '-', path.join(app, 'Contents', 'Info.plist')]);
    assert.strictEqual(plist.status, 0, plist.stderr);
    const info = JSON.parse(plist.stdout);
    assert.strictEqual(info.CFBundleIdentifier, 'dev.keyflip.notify');
    assert.strictEqual(info.CFBundleExecutable, 'Keyflip');

    const exe = path.join(macos, 'Keyflip');
    const url = 'https://example.com/browse/X-1?a=b';
    const send = ['--title', 'Çalışma', '--body', 'Bitti', '--group', 'quota', '--open', url];
    const self = spawn(exe, ['--self-test'].concat(send));
    assert.strictEqual(self.status, 0, self.stderr);
    assert.deepStrictEqual(JSON.parse(self.stdout), {
      identifier: 'group:quota',
      replaces: ['group:quota'],
      thread: 'quota',
      title: 'Çalışma',
      body: 'Bitti',
      clickOpens: url,
    });
    const bad = spawn(exe, ['--self-test', '--title', 'T', '--body', 'B', '--open', 'file:///etc/hosts']);
    assert.strictEqual(bad.status, 2, bad.stderr);
    assert.strictEqual(spawn(exe, ['--no-such-flag']).status, 2);
    assert.strictEqual(info.KeyflipAnswersQuit, true);

    // macOS keeps a permission for the app's "designated requirement": the same one after a build of other code.
    const requirement = () => spawn('/usr/bin/codesign', ['-d', '-r-', app]).stdout;
    const before = requirement();
    assert.match(before, /identifier "dev\.keyflip\.notify" and certificate leaf = H"[0-9a-f]{40}"/);
    const cdhash = () => /^CDHash=(.*)$/m.exec(spawn('/usr/bin/codesign', ['-dvvv', app]).stderr)[1];
    const oldCode = cdhash();
    const copy = path.join(base, 'copy');
    fs.cpSync(path.join(REPO_ROOT, 'src', 'native'), path.join(copy, 'src', 'native'), { recursive: true });
    fs.mkdirSync(path.join(copy, 'scripts'));
    fs.copyFileSync(buildScript, path.join(copy, 'scripts', 'build-keyflip-app.sh'));
    fs.appendFileSync(path.join(copy, 'src', 'native', 'keyflip-app', 'claude-quit.swift'), 'let laterVersion = 2\n');
    const again = spawn('bash', [path.join(copy, 'scripts', 'build-keyflip-app.sh'), '--out', app]);
    assert.strictEqual(again.status, 0, again.stderr);
    assert.notStrictEqual(cdhash(), oldCode, 'it is another build');
    assert.strictEqual(requirement(), before);

    // The certificate stays among its own files, readable by the person only, and the search list is as it was.
    assert.deepStrictEqual(fs.readdirSync(signDir).sort(), ['keychain-pass', 'keyflip-signing.keychain-db']);
    assert.strictEqual(fs.statSync(path.join(signDir, 'keychain-pass')).mode & 0o777, 0o600);
    assert.strictEqual(searchList(), keychains);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});
