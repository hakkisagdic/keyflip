// `keyflip <command> --help` / `-h` must print help and change nothing: no lock, no state repo commit,
// no log line, no credential store write. Every name in the dispatcher's switch is run, in a temp HOME,
// with a before/after snapshot of the whole tree (path, size, mtime).
import './setup.js';
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';
import { main, helpRequested } from '../src/cli.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(__dirname, '..', 'bin', 'keyflip.js');
const CLI_SRC = fs.readFileSync(path.join(__dirname, '..', 'src', 'cli.js'), 'utf8');

// The case labels of dispatch() — the dispatcher's own subcommand list.
function dispatcherNames() {
  const lines = CLI_SRC.split('\n');
  const start = lines.findIndex((l) => l.startsWith('async function dispatch('));
  assert.ok(start >= 0, 'dispatch() not found in src/cli.js');
  const names = [];
  for (let i = start + 1; i < lines.length && !/^}/.test(lines[i]); i++) {
    const m = /^ {6}case '([^']+)':/.exec(lines[i]);
    if (m) names.push(m[1]);
  }
  return names;
}

function seedHome() {
  const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'keyflip-help-'));
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', '.credentials.json'), '{"live":"TOKEN-1"}');
  fs.writeFileSync(
    path.join(home, '.claude.json'),
    JSON.stringify({ oauthAccount: { emailAddress: 'alice@example.com' }, userID: 'u1' }),
  );
  fs.mkdirSync(path.join(home, '.config', 'keyflip'), { recursive: true });
  return home;
}

function snapshot(dir) {
  const out = [];
  (function walk(d) {
    fs.readdirSync(d, { withFileTypes: true }).forEach(function (e) {
      const p = path.join(d, e.name);
      const st = fs.lstatSync(p);
      out.push(path.relative(dir, p) + '|' + (e.isDirectory() ? 'dir' : st.size) + '|' + st.mtimeMs);
      if (e.isDirectory()) walk(p);
    });
  })(dir);
  return out.sort();
}

function runCli(home, args) {
  return new Promise(function (resolve) {
    const child = spawn(process.execPath, [BIN].concat(args), {
      env: Object.assign({}, process.env, {
        HOME: home,
        USERPROFILE: home,
        XDG_CONFIG_HOME: path.join(home, '.config'),
        KEYFLIP_CONFIG_DIR: path.join(home, '.config', 'keyflip'),
        APPDATA: path.join(home, 'AppData', 'Roaming'),
        KEYFLIP_TEST_CLAUDE: 'stopped',
        KEYFLIP_TEST_OFFLINE: '1',
      }),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d));
    child.stderr.on('data', (d) => (stderr += d));
    const timer = setTimeout(() => child.kill('SIGKILL'), 60000);
    child.on('close', function (code) {
      clearTimeout(timer);
      resolve({ code: code, stdout: stdout, stderr: stderr });
    });
  });
}

async function pool(items, limit, fn) {
  const results = [];
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]);
    }
  }
  await Promise.all(Array.from({ length: limit }, worker));
  return results;
}

// What the dispatcher's help guard answers is run in-process (it returns before any context exists, so a
// HOME pointed at a temp tree sees every stray write); the few commands that print their own richer help are
// spawned, because their own handlers and the startup path run for real.
async function inProcess(home, argv) {
  const keep = {};
  const env = {
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: path.join(home, '.config'),
    KEYFLIP_CONFIG_DIR: path.join(home, '.config', 'keyflip'),
    APPDATA: path.join(home, 'AppData', 'Roaming'),
  };
  Object.keys(env).forEach(function (k) {
    keep[k] = process.env[k];
    process.env[k] = env[k];
  });
  const write = process.stdout.write;
  const exitCode = process.exitCode;
  let stdout = '';
  process.stdout.write = function (chunk) {
    stdout += String(chunk);
    return true;
  };
  let pending;
  try {
    pending = main(argv); // the guard prints synchronously, before its first await
  } finally {
    process.stdout.write = write;
  }
  try {
    await pending;
  } finally {
    Object.keys(keep).forEach(function (k) {
      if (keep[k] === undefined) delete process.env[k];
      else process.env[k] = keep[k];
    });
  }
  const code = process.exitCode || 0;
  process.exitCode = exitCode;
  return { code: code, stdout: stdout, stderr: '' };
}

test('every dispatcher subcommand prints help for --help and -h and changes nothing', async function () {
  const names = dispatcherNames();
  assert.ok(names.length > 100, 'expected the whole dispatcher list, got ' + names.length);
  assert.ok(names.includes('add'), 'add is in the list');
  const jobs = [];
  names.forEach(function (n) {
    ['--help', '-h'].forEach(function (flag) {
      jobs.push({ name: n, flag: flag });
    });
  });
  const failures = [];
  const spawned = [];
  async function check(job, viaProcess) {
    const home = seedHome();
    try {
      const before = snapshot(home);
      const r = viaProcess ? await runCli(home, [job.name, job.flag]) : await inProcess(home, [job.name, job.flag]);
      const after = snapshot(home);
      const label = job.name + ' ' + job.flag;
      if (r.code !== 0) failures.push(label + ': exit ' + r.code + ' ' + r.stderr.slice(0, 200));
      else if (!r.stdout.trim()) failures.push(label + ': empty stdout');
      if (JSON.stringify(before) !== JSON.stringify(after)) {
        const b = new Set(before);
        const changed = after.filter((x) => !b.has(x)).map((x) => x.split('|')[0]);
        failures.push(label + ': changed ' + changed.slice(0, 5).join(', '));
      }
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  }
  for (const job of jobs) {
    if (helpRequested(job.name, [job.flag])) await check(job, false);
    else spawned.push(job);
  }
  assert.ok(spawned.length > 0 && spawned.length < 30, 'only the own-help commands are spawned: ' + spawned.length);
  assert.ok(spawned.some((j) => j.name === 'agent'));
  await pool(spawned, 8, (job) => check(job, true));
  assert.deepStrictEqual(failures, []);
});

test('--help on add prints help and never captures a login', async function () {
  const home = seedHome();
  try {
    const r = await runCli(home, ['add', '--help']);
    assert.strictEqual(r.code, 0);
    assert.match(r.stdout, /keyflip add/);
    assert.ok(!fs.existsSync(path.join(home, '.config', 'keyflip', 'alice@example.com.json')));
    assert.deepStrictEqual(fs.readdirSync(path.join(home, '.config', 'keyflip')), []);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('an unknown word with --help prints the reference and never switches to an account of that name', async function () {
  const home = seedHome();
  try {
    const r = await runCli(home, ['nosuchthing', '--help']);
    assert.strictEqual(r.code, 0);
    assert.match(r.stdout, /keyflip/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('-h after `--` or in later position of a passthrough command is not a help request', async function () {
  const home = seedHome();
  try {
    // run <name> -- -h : the -h belongs to claude; with no saved account keyflip fails on the name, not with help
    const a = await runCli(home, ['run', 'nosuchaccount', '--', '-h']);
    assert.notStrictEqual(a.code, 0);
    assert.ok(!/Full reference: keyflip help/.test(a.stdout));
    const b = await runCli(home, ['run', 'nosuchaccount', '-h']);
    assert.ok(!/Full reference: keyflip help/.test(b.stdout));
    // the first token is a help request for those commands, too
    const c = await runCli(home, ['run', '-h']);
    assert.strictEqual(c.code, 0);
    assert.match(c.stdout, /keyflip run/);
    const d = await runCli(home, ['proxy', 'status', '-h']);
    assert.strictEqual(d.code, 0);
    assert.match(d.stdout, /keyflip proxy/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
