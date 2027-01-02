// contrib/demo/demo.js: the demo runs keyflip's read-only commands on made-up accounts in a temp folder. It must
// finish, show every step, never touch the caller's home or config folder, print no other address, home path or
// token, and on a failing step stop, name the step, exit 1 and still remove its folder.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { once } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { slow } from './helpers.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEMO = path.join(ROOT, 'contrib', 'demo', 'demo.js');
const ALLOWED_ENV = [
  'PATH',
  'HOME',
  'USERPROFILE',
  'XDG_CONFIG_HOME',
  'KEYFLIP_CONFIG_DIR',
  'APPDATA',
  'TMPDIR',
  'KEYFLIP_APP_BUNDLE',
  'KEYFLIP_TEST_CLAUDE',
  'KEYFLIP_TEST_OFFLINE',
];

// A stand-in for the caller's real home: a login of someone else, a config folder, a Codex login.
function fakeRealHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kf-demo-real-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.writeFileSync(
    path.join(home, '.claude', '.credentials.json'),
    JSON.stringify({ claudeAiOauth: { accessToken: 'sk-FAKE-0000', refreshToken: 'rt-FAKE-0000' } }),
  );
  fs.writeFileSync(
    path.join(home, '.claude.json'),
    JSON.stringify({ oauthAccount: { emailAddress: 'sahip@gercek-ev.test' }, userID: 'real-user' }),
  );
  fs.mkdirSync(path.join(home, '.config', 'keyflip'), { recursive: true });
  fs.writeFileSync(path.join(home, '.config', 'keyflip', 'sahip.json'), JSON.stringify({ name: 'sahip' }));
  return home;
}

// Every file under `dir` with its sha-256 and mtime: a write, a new file or a removal changes it.
function snapshot(dir) {
  const out = {};
  (function walk(d) {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else {
        const st = fs.statSync(p);
        out[path.relative(dir, p)] =
          crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex') + ':' + st.mtimeMs;
      }
    }
  })(dir);
  return out;
}

// The jobs folder of the demo's (only) temp folder, or '' while there is none.
function jobsDir(tmp) {
  const [one] = fs.readdirSync(tmp);
  return one ? path.join(tmp, one, 'home', '.config', 'keyflip', 'runner', 'jobs') : '';
}

function tempRoot(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kf-demo-tmp-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// The demo, started as the caller in `home` would start it (their HOME, config folder and Claude folder).
function demoEnv(home, tmp) {
  return Object.assign({}, process.env, {
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: path.join(home, '.config'),
    KEYFLIP_CONFIG_DIR: path.join(home, '.config', 'keyflip'),
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
    CODEX_HOME: path.join(home, '.codex'),
    TMPDIR: tmp,
    TMP: tmp,
    TEMP: tmp,
  });
}

function runDemo(home, tmp, args) {
  return spawnSync(process.execPath, [DEMO].concat(args || []), {
    encoding: 'utf8',
    timeout: 240 * 1000 * slow(),
    env: demoEnv(home, tmp),
  });
}

// A keyflip that records what it was given and fails on `failOn` (a joined argv), else exits 0.
function fakeBin(dir, failOn) {
  const file = path.join(dir, 'fake-keyflip.mjs');
  fs.writeFileSync(
    file,
    [
      "import fs from 'node:fs';",
      'const args = process.argv.slice(2).join(" ");',
      'fs.appendFileSync(' + JSON.stringify(path.join(dir, 'calls.jsonl')) + ',',
      '  JSON.stringify({ args, env: process.env, cwd: process.cwd() }) + "\\n");',
      'if (args === ' + JSON.stringify(failOn || '') + ') { console.error("sahte hata"); process.exit(3); }',
      'console.log("ok " + args);',
    ].join('\n'),
  );
  return file;
}

test('demo: every step runs on made-up data, exits 0, and leaves no trace outside its temp folder', function (t) {
  const home = fakeRealHome(t);
  const tmp = tempRoot(t);
  const before = snapshot(home);
  const r = runDemo(home, tmp, []);
  const out = (r.stdout || '') + (r.stderr || '');
  assert.equal(r.status, 0, out.slice(-3000));

  // each step's line and what it is expected to show
  for (let i = 1; i <= 6; i++) assert.match(out, new RegExp('Adım ' + i + '/6'));
  const expected = [
    '$ keyflip list\n',
    'is@example.com',
    'kisisel@example.com',
    'yedek@example.com',
    '$ keyflip list --usage',
    '5h 100%',
    '5h 0%',
    'Indexed 3 conversations',
    'Veritabanı yedeğini',
    '1 result(s)',
    'Fatura PDF',
    'gece-derlemesi',
    'fatura-testleri',
    'Tanıtım bitti',
  ];
  for (const word of expected) assert.ok(out.includes(word), 'missing: ' + word + '\n' + out.slice(-3000));

  // the caller's home and config folder: not one file written, the login unchanged
  assert.deepEqual(snapshot(home), before);
  // the demo removed its own folder
  assert.deepEqual(fs.readdirSync(tmp), []);

  // no other address, no home path outside the temp folder, no token text
  const emails = out.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g) || [];
  assert.ok(emails.length > 0);
  for (const e of emails) assert.match(e, /@example\.com$/, 'unexpected address in the output: ' + e);
  const outside = out.split(fs.realpathSync(tmp)).join('').split(tmp).join('');
  assert.ok(!outside.includes(home), 'the caller home appears in the output');
  assert.ok(!outside.includes(os.homedir()), 'a home path outside the temp folder appears in the output');
  assert.ok(!out.includes('demo-not-a-token'), 'token text in the output');
  assert.ok(!out.includes('FAKE-0000'), "the caller's login in the output");
});

test('demo: children see only PATH and temp-home variables; a failing step stops, named, with 1', function (t) {
  const home = fakeRealHome(t);
  const tmp = tempRoot(t);
  const work = tempRoot(t);
  const bin = fakeBin(work, 'conv list');
  const before = snapshot(home);
  const r = runDemo(home, tmp, ['--bin', bin]);
  assert.equal(r.status, 1, (r.stdout || '') + (r.stderr || ''));
  assert.match(r.stderr, /Durdu: adım 4\/6 \(keyflip conv list\): çıkış kodu 3/);
  assert.ok(!/Adım 5\/6/.test(r.stdout), 'a step after the failing one ran');
  assert.deepEqual(fs.readdirSync(tmp), [], 'the temp folder was not removed after the failure');
  assert.deepEqual(snapshot(home), before);

  const calls = fs
    .readFileSync(path.join(work, 'calls.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l));
  assert.deepEqual(
    calls.map((c) => c.args),
    [
      'add is',
      'add kisisel',
      'add yedek',
      'config set usage.cacheTtlSeconds 3600',
      'list',
      'list --usage',
      'conv index --no-embed',
      'conv list',
    ],
  );
  const inside = (p) => [tmp, fs.realpathSync(tmp)].some((root) => p.startsWith(root + path.sep));
  for (const c of calls) {
    // macOS adds __CF_USER_TEXT_ENCODING (uid and text encoding) to every process it starts; the demo does not pass it.
    const macAdded = process.platform === 'darwin' ? ['__CF_USER_TEXT_ENCODING'] : [];
    const extra = Object.keys(c.env).filter((k) => ALLOWED_ENV.indexOf(k) === -1 && macAdded.indexOf(k) === -1);
    assert.deepEqual(extra, [], 'a child saw ' + extra.join(', '));
    for (const k of ['HOME', 'USERPROFILE', 'XDG_CONFIG_HOME', 'KEYFLIP_CONFIG_DIR', 'APPDATA', 'TMPDIR']) {
      assert.ok(inside(c.env[k]), k + ' points outside the temp folder: ' + c.env[k]);
    }
    assert.equal(c.env.PATH, process.env.PATH);
    assert.ok(inside(c.cwd), 'cwd outside the temp folder: ' + c.cwd);
  }
});

test('demo: no command opens a network connection', function (t) {
  const home = fakeRealHome(t);
  const tmp = tempRoot(t);
  const work = tempRoot(t);
  const log = path.join(work, 'net.log');
  // The real keyflip, with every outgoing connection recorded (and fetch refused) before it starts.
  const wrap = path.join(work, 'net-keyflip.mjs');
  fs.writeFileSync(
    wrap,
    [
      "import fs from 'node:fs';",
      "import net from 'node:net';",
      'const note = (w) =>',
      '  fs.appendFileSync(' + JSON.stringify(log) + ', process.argv.slice(2).join(" ") + " " + w + "\\n");',
      'globalThis.fetch = (u) => {',
      '  note("fetch " + String((u && u.url) || u));',
      '  return Promise.reject(new Error("offline"));',
      '};',
      'const connect = net.Socket.prototype.connect;',
      'net.Socket.prototype.connect = function (...a) {',
      '  const o = a[0];',
      '  if (o && typeof o === "object" && !o.path) note("connect " + JSON.stringify([o.host, o.port]));',
      '  else if (typeof o === "number") note("connect " + o);',
      '  return connect.apply(this, a);',
      '};',
      'await import(' + JSON.stringify(pathToFileURL(path.join(ROOT, 'bin', 'keyflip.js')).href) + ');',
    ].join('\n'),
  );
  const r = runDemo(home, tmp, ['--bin', wrap]);
  assert.equal(r.status, 0, ((r.stdout || '') + (r.stderr || '')).slice(-3000));
  assert.ok(r.stdout.includes('Tanıtım bitti'));
  assert.equal(fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '', '');
});

test('demo: a failing setup command stops before the steps, names it, exits 1 and removes the folder', function (t) {
  const home = fakeRealHome(t);
  const tmp = tempRoot(t);
  const work = tempRoot(t);
  const r = runDemo(home, tmp, ['--bin', fakeBin(work, 'add kisisel')]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /Durdu: Hazırlık \(keyflip add kisisel\): çıkış kodu 3/);
  assert.ok(!/Adım 1\/6/.test(r.stdout));
  assert.deepEqual(fs.readdirSync(tmp), []);
});

test('demo: --keep leaves the folder, --help prints usage, a bad --pause is refused up front', function (t) {
  const home = fakeRealHome(t);
  const tmp = tempRoot(t);
  const work = tempRoot(t);
  const bin = fakeBin(work, '');

  const kept = runDemo(home, tmp, ['--bin', bin, '--keep', '--pause', '1']);
  assert.equal(kept.status, 0, kept.stderr);
  const left = fs.readdirSync(tmp);
  assert.equal(left.length, 1);
  assert.ok(kept.stdout.includes(path.join(tmp, left[0])) || kept.stdout.includes(left[0]));
  assert.ok(fs.existsSync(path.join(tmp, left[0], 'home', 'projeler', 'fatura-servisi')));

  const help = runDemo(home, tmp, ['--help']);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /--pause <ms>/);
  assert.match(help.stdout, /--keep/);

  for (const bad of [['--pause', 'abc'], ['--pause', '-5'], ['--pause', ''], ['--nope']]) {
    fs.rmSync(path.join(work, 'calls.jsonl'), { force: true });
    const r = runDemo(home, tmp, ['--bin', bin].concat(bad));
    assert.equal(r.status, 1, bad.join(' '));
    assert.ok(!fs.existsSync(path.join(work, 'calls.jsonl')), 'a command ran after ' + bad.join(' '));
  }
  assert.equal(fs.readdirSync(tmp).length, 1, 'a refused run left a folder');
});

const SIGNAL_TEST = { timeout: 60000 * slow() };
test('demo: SIGTERM during a --pause ends it at once with 143 and removes the folder', SIGNAL_TEST, async function (t) {
  const home = fakeRealHome(t);
  const tmp = tempRoot(t);
  const work = tempRoot(t);
  const child = spawn(process.execPath, [DEMO, '--bin', fakeBin(work, ''), '--pause', '600000'], {
    env: demoEnv(home, tmp),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  });
  let out = '';
  child.stdout.setEncoding('utf8').on('data', (d) => (out += d));
  child.stderr.setEncoding('utf8').on('data', (d) => (out += d));
  // setup is done (the jobs are written after the last setup command) and the first pause has started
  const deadline = Date.now() + 30000 * slow();
  while (!(jobsDir(tmp) && fs.existsSync(jobsDir(tmp)))) {
    assert.ok(Date.now() < deadline, 'setup did not finish: ' + out);
    await new Promise((r) => setTimeout(r, 50));
  }
  const sent = Date.now();
  child.kill('SIGTERM');
  const [code] = await once(child, 'exit');
  assert.equal(code, 143, out);
  assert.ok(Date.now() - sent < 10000, 'the pause was not cut short');
  assert.match(out, /Durdu: SIGTERM/);
  assert.deepEqual(fs.readdirSync(tmp), []);
});
