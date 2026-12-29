// status / next / --json / --debug / styling behaviors via the spawned CLI.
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

function setupHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'keyflip-flags-'));
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(home, '.claude', '.credentials.json'), '{"live":"TOKEN-1"}');
  fs.writeFileSync(
    path.join(home, '.claude.json'),
    JSON.stringify({ oauthAccount: { emailAddress: 'alice@example.com' }, userID: 'u1' }),
  );
  return home;
}
function loginAs(home, email, userID, token) {
  fs.writeFileSync(path.join(home, '.claude', '.credentials.json'), JSON.stringify({ live: token }));
  fs.writeFileSync(
    path.join(home, '.claude.json'),
    JSON.stringify({ oauthAccount: { emailAddress: email }, userID: userID }),
  );
}
function run(home, args, extraEnv) {
  return _child_process.spawnSync(process.execPath, [BIN].concat(args), {
    encoding: 'utf8',
    env: Object.assign(
      {},
      process.env,
      {
        HOME: home,
        USERPROFILE: home,
        XDG_CONFIG_HOME: path.join(home, '.config'),
        KEYFLIP_CONFIG_DIR: path.join(home, '.config', 'keyflip'), // deterministic across OSes (Windows uses APPDATA otherwise)
        APPDATA: path.join(home, 'AppData', 'Roaming'),
        KEYFLIP_TEST_CLAUDE: 'stopped',
      },
      extraEnv || {},
    ),
  });
}

test('status prints the CLI account; --json emits schemaVersion object on stdout', function () {
  const home = setupHome();
  const human = run(home, ['status']);
  assert.strictEqual(human.status, 0, human.stderr);
  assert.match(human.stdout, /Claude Code: alice@example\.com/);

  const j = run(home, ['status', '--json']);
  const obj = JSON.parse(j.stdout.trim());
  assert.strictEqual(obj.schemaVersion, 1);
  assert.strictEqual(obj.cli.email, 'alice@example.com');
});

test('list --json emits accounts with capture/active flags and nothing else on stdout', function () {
  const home = setupHome();
  run(home, ['add']);
  const j = run(home, ['list', '--json']);
  const obj = JSON.parse(j.stdout.trim()); // throws if stdout isn't pure JSON
  assert.strictEqual(obj.schemaVersion, 1);
  assert.strictEqual(obj.accounts.length, 1);
  assert.strictEqual(obj.accounts[0].email, 'alice@example.com');
  assert.strictEqual(obj.accounts[0].cliCaptured, true);
  assert.strictEqual(obj.accounts[0].activeCli, true);
});

test('switch --json reports what was switched; errors become {error} with exit 1', function () {
  const home = setupHome();
  run(home, ['add']);
  loginAs(home, 'bob@example.com', 'u2', 'TOKEN-2');
  run(home, ['add']);
  const j = run(home, ['alice', '--force', '--json']);
  assert.strictEqual(j.status, 0, j.stderr);
  const obj = JSON.parse(j.stdout.trim());
  assert.strictEqual(obj.switched.name, 'alice');
  assert.strictEqual(obj.cliSwitched, true);

  const bad = run(home, ['no-such-profile-xyz', '--json']);
  assert.strictEqual(bad.status, 1);
});

test('next rotates to the other account (wrap-around)', function () {
  const home = setupHome();
  run(home, ['add']); // alice
  loginAs(home, 'bob@example.com', 'u2', 'TOKEN-2');
  run(home, ['add']); // bob (active)
  const r = run(home, ['next', '--force']);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(run(home, ['status']).stdout, /alice@example\.com/); // bob -> alice
  run(home, ['next', '--force']);
  assert.match(run(home, ['status']).stdout, /bob@example\.com/); // alice -> bob (wrap)
});

test('next skips an account whose login the server refused to renew, and says why', function () {
  const home = setupHome();
  const old = Date.now() - 3600000;
  const oauth = (t, at) => ({ claudeAiOauth: { accessToken: t, refreshToken: 'rt-' + t, expiresAt: at } });
  const cred = path.join(home, '.claude', '.credentials.json');
  for (const [n, at] of [
    ['alice', Date.now() + 8 * 3600000],
    ['bob', old],
    ['carol', Date.now() + 8 * 3600000],
  ]) {
    loginAs(home, n + '@example.com', 'u-' + n, 'x');
    fs.writeFileSync(cred, JSON.stringify(oauth(n, at)));
    run(home, ['add', n]);
  }
  run(home, ['alice']);
  const st = path.join(home, '.config', 'keyflip', 'refresh-state.json');
  fs.writeFileSync(
    st,
    JSON.stringify({ bob: { lastResult: 'dead', lastAttemptAt: new Date(old).toISOString(), deadForExpiresAt: old } }),
  );
  const env = { KEYFLIP_TEST_OFFLINE: '1' };
  const r = run(home, ['next'], env);
  assert.match(r.stdout, /skipped bob: saved login expired, refresh rejected \(run: keyflip login bob\)/);
  assert.match(r.stdout, /Rotating to: carol@example\.com/, r.stdout + r.stderr);
  assert.match(fs.readFileSync(cred, 'utf8'), /"carol"/);
  run(home, ['alice']);
  // The refused CLI login is not handed over here, and bob's app login may be good.
  const app = run(home, ['next', '--only=app'], env);
  assert.match(app.stdout, /Rotating to: bob@example\.com/, app.stdout + app.stderr);
});

test('next with fewer than 2 accounts fails cleanly', function () {
  const home = setupHome();
  run(home, ['add']);
  const r = run(home, ['next', '--force']);
  assert.notStrictEqual(r.status, 0);
});

test('soonest-reset is a known strategy for config and `next`; an unknown one is still refused', function () {
  const home = setupHome();
  const set = run(home, ['config', 'set', 'autoswitch.strategy', 'soonest-reset']);
  assert.strictEqual(set.status, 0, set.stderr);
  assert.match(run(home, ['config', 'get', 'autoswitch.strategy']).stdout, /soonest-reset/);
  run(home, ['add']); // alice
  loginAs(home, 'bob@example.test', 'u2', 'TOKEN-2');
  run(home, ['add']); // bob (active); the fixture logins carry no access token, so nothing is fetched
  const r = run(home, ['next', '--strategy', 'soonest-reset', '--force']);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stderr + r.stdout, /unknown strategy/);
  assert.match(run(home, ['status']).stdout, /Claude Code: alice@/);
  const bad = run(home, ['next', '--strategy', 'soonest', '--force']);
  assert.notStrictEqual(bad.status, 0);
  assert.match(bad.stderr + bad.stdout, /unknown strategy 'soonest'.*soonest-reset/);
});

test('a read-only run creates no log dir; a mutation writes the action log', function () {
  const home = setupHome();
  run(home, ['list']);
  const logDir = path.join(home, '.config', 'keyflip', 'logs');
  assert.ok(!fs.existsSync(logDir), 'no logs for read-only run');
  run(home, ['add']);
  assert.ok(fs.existsSync(path.join(logDir, 'keyflip.log')), 'mutation logged');
});

test('--debug echoes records to stderr', function () {
  const home = setupHome();
  const r = run(home, ['add', '--debug']);
  assert.match(r.stderr, /\[debug\]/);
});

test('piped (non-TTY) output contains no ANSI colors', function () {
  const home = setupHome();
  run(home, ['add']);
  const r = run(home, ['list']);
  assert.doesNotMatch(r.stdout, /\x1b\[/);
});

// A --dry-run promises to write nothing. A command that has none must not read it as "do it".
test('a command without a dry run refuses --dry-run and does nothing', function () {
  const home = setupHome();
  run(home, ['add', 'alice']);
  loginAs(home, 'bob@example.com', 'u2', 'TOKEN-2');
  run(home, ['add', 'bob']);
  const cfg = path.join(home, '.config', 'keyflip');
  const seen = () => ['alice.json', 'bob.json', 'config.json'].map((f) => read(path.join(cfg, f)));
  const live = () => read(path.join(home, '.claude', '.credentials.json'));
  const before = [seen(), live()];
  for (const args of [
    ['disable', 'bob'],
    ['undo'],
    ['restore', 'HEAD~1'],
    ['backup', 'now'],
    ['autoswitch', '--once'],
    ['refresh', 'bob'],
    ['config', 'set', 'autoswitch.threshold', '60'],
    ['logout', '-y'],
    ['remove', 'bob', '-y'],
    ['reset', '-y'],
    ['use', 'nobody'],
    ['versioning', 'off'],
    ['sessions', 'prune', '--apply'],
    ['context', 'init'],
    ['conv', 'index'],
    ['codex', 'remove', 'bob'], // an alias, and a command that has one for other words
    ['export', path.join(home, 'out.json')],
  ]) {
    const r = run(home, args.concat('--dry-run'));
    assert.strictEqual(r.status, 2, args.join(' ') + ': ' + r.stdout + r.stderr);
    assert.match(r.stderr, /has no --dry-run, so nothing was done/);
    assert.deepStrictEqual([seen(), live()], before, args.join(' '));
  }
  assert.ok(!fs.existsSync(path.join(cfg, 'backups')));
  assert.ok(!fs.existsSync(path.join(home, 'out.json')));
  assert.match(run(home, ['migrate', 'export', 'x', '--dry-run']).stderr, /it has one for: import/);
  assert.match(run(home, ['autoswitch', '--once', '--dry-run']).stderr, /keyflip autoswitch plan/);
});
function read(f) {
  return fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : null;
}

test('without a desktop app nothing speaks of its sign-in', function () {
  const home = setupHome();
  for (const args of [['add', 'alice'], ['list']]) {
    const r = run(home, args);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.doesNotMatch(r.stdout + r.stderr, /The desktop app is signed in|signed out on disk/, args[0]);
  }
});

test('list --usage shows the last reading and its age while the endpoint cannot be asked', function () {
  const home = setupHome();
  run(home, ['add', 'alice']);
  const at = Date.now() - 20 * 60000;
  const soon = new Date(Date.now() + 3600000).toISOString();
  const w = (pct) => ({ pct: pct, resetsAt: soon });
  const last = { fiveHour: w(41), sevenDay: w(63) };
  fs.writeFileSync(
    path.join(home, '.config', 'keyflip', '.usage-cache.json'),
    JSON.stringify({
      alice: {
        at: Date.now() - 1000,
        status: 'throttled',
        usage: null,
        lastGood: last,
        lastGoodAt: at,
        throttle: { until: Date.now() + 600000, strikes: 1 },
      },
    }),
  );
  assert.match(run(home, ['list', '--usage']).stdout, /\[throttled, 20m ago: 5h 41% · 7d 63%\]/);
});

test('what has a dry run still gets it', function () {
  const home = setupHome();
  run(home, ['add', 'alice']);
  loginAs(home, 'bob@example.com', 'u2', 'TOKEN-2');
  run(home, ['add', 'bob']);
  for (const args of [
    ['alice'],
    ['switch', 'alice'],
    ['next'],
    ['add', 'carol'],
    ['launcher', 'alfred', '--run', 'alice'],
    ['conv', 'search', 'login'],
    ['autoswitch', 'plan'],
  ]) {
    const r = run(home, args.concat('--dry-run'), { KEYFLIP_TEST_OFFLINE: '1' });
    assert.doesNotMatch(r.stderr, /has no --dry-run/, args.join(' '));
  }
  assert.match(read(path.join(home, '.claude', '.credentials.json')), /TOKEN-2/);
});
