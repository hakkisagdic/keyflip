// FAB-1904: named MCP sets, and agent runs that see only the servers of one set. The "claude" here is a script
// that records its arguments and the config file it was given; no real agent, account or network is used.
import test from 'node:test';
import assert from 'node:assert';
import { EventEmitter } from 'events';
import fs from 'fs';
import path from 'path';
import { spawn, spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import * as mcpreg from '../src/mcpreg.js';
import * as mcpset from '../src/mcpset.js';
import * as mcprun from '../src/mcprun.js';
import * as runner from '../src/runner.js';
import * as runnercli from '../src/runnercli.js';
import * as orch from '../src/orchestrator.js';
import * as profiles from '../src/profiles.js';
import * as secretpaths from '../src/secretpaths.js';
import * as mcp from '../src/mcp.js';
import { makeCtx, homeEnv, assertPrivateMode, slow } from './helpers.js';

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'keyflip.js');
const POSIX_ONLY = process.platform === 'win32' ? 'POSIX-only: the fake claude is a script' : false;
const SECRET = 'FAKE-server-secret';

function mkCtx(t, overrides) {
  const ctx = makeCtx(overrides);
  t.after(() => fs.rmSync(ctx.home, { recursive: true, force: true }));
  return ctx;
}

// Three registered servers; the set `ven` holds two of them.
function seed(ctx) {
  mcpreg.add(ctx, 'issues', { command: 'node', args: ['issues.js'], env: { ISSUES_VALUE: SECRET } });
  mcpreg.add(ctx, 'remote', { url: 'https://mcp.example.com/mcp', headersHelper: 'print-headers' });
  mcpreg.add(ctx, 'other', { command: 'node', args: ['other.js'] });
  mcpset.define(ctx, 'ven', ['issues', 'remote']);
}

const WANT = {
  mcpServers: {
    issues: { command: 'node', args: ['issues.js'], env: { ISSUES_VALUE: SECRET } },
    remote: { type: 'http', url: 'https://mcp.example.com/mcp', headersHelper: 'print-headers' },
  },
};

// A `claude` that writes what it was given to $FAKE_OUT, then waits while $FAKE_HOLD exists, then exits 7.
function fakeClaude(ctx) {
  const dir = path.join(ctx.home, 'fakebin');
  fs.mkdirSync(dir, { recursive: true });
  const bin = path.join(dir, 'claude');
  fs.writeFileSync(
    bin,
    [
      '#!' + process.execPath,
      "const fs = require('fs');",
      'const argv = process.argv.slice(2);',
      "const file = argv[argv.indexOf('--mcp-config') + 1];",
      'const rec = { argv, file, config: JSON.parse(fs.readFileSync(file)), mode: fs.statSync(file).mode & 0o777,',
      '  configDir: process.env.CLAUDE_CONFIG_DIR || null };',
      "fs.writeFileSync(process.env.FAKE_OUT + '.tmp', JSON.stringify(rec));",
      "fs.renameSync(process.env.FAKE_OUT + '.tmp', process.env.FAKE_OUT);",
      'const end = () => (fs.existsSync(process.env.FAKE_HOLD || "") ? setTimeout(end, 20) : process.exit(7));',
      'end();',
    ].join('\n'),
    { mode: 0o755 },
  );
  return { bin: bin, out: path.join(ctx.home, 'out.json'), hold: path.join(ctx.home, 'hold') };
}

function cliEnv(ctx, fake) {
  return Object.assign(homeEnv(ctx.home), {
    KEYFLIP_VCS: 'off',
    KEYFLIP_CLAUDE_BIN: fake.bin,
    FAKE_OUT: fake.out,
    FAKE_HOLD: fake.hold,
  });
}
function cli(ctx, fake, args) {
  return spawnSync(process.execPath, [BIN].concat(args), { encoding: 'utf8', cwd: ctx.home, env: cliEnv(ctx, fake) });
}
function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}
function leftovers(ctx) {
  return fs.existsSync(mcprun.runDir(ctx)) ? fs.readdirSync(mcprun.runDir(ctx)) : [];
}
async function until(fn, what) {
  const end = Date.now() + 15000 * slow();
  while (!fn()) {
    if (Date.now() > end) throw new Error('timed out waiting for ' + what);
    await new Promise((r) => setTimeout(r, 20));
  }
}

test(
  'keyflip mcpreg set: define, list, show, remove; an unknown server or a reserved name is refused',
  { skip: POSIX_ONLY },
  function (t) {
    const ctx = mkCtx(t);
    seed(ctx);
    const fake = fakeClaude(ctx);
    let r = cli(ctx, fake, ['mcpreg', 'set', 'watch', 'other', 'issues', 'other']);
    assert.strictEqual(r.status, 0, r.stderr);
    assert.deepStrictEqual(readJson(mcpset.setsFile(ctx)), { ven: ['issues', 'remote'], watch: ['other', 'issues'] });
    assertPrivateMode(mcpset.setsFile(ctx));
    r = cli(ctx, fake, ['mcpreg', 'set', 'list', '--json']);
    assert.deepStrictEqual(
      JSON.parse(r.stdout).sets.map((s) => s.name),
      ['ven', 'watch'],
    );
    r = cli(ctx, fake, ['mcpreg', 'set', 'show', 'ven']);
    assert.match(r.stdout, /issues {3}node/);
    assert.match(r.stdout, /remote {3}http https:\/\/mcp\.example\.com\/mcp/);
    ['kiro', 'agy', 'opencode'].forEach((id) => assert.match(r.stdout, new RegExp('○ ' + id + ' {3}\\S+')));
    assert.strictEqual(r.stdout.indexOf(SECRET), -1);

    r = cli(ctx, fake, ['mcpreg', 'set', 'bad', 'issues', 'nobody']);
    assert.strictEqual(r.status, 1);
    assert.match(r.stderr, /not in the MCP registry: nobody/);
    assert.strictEqual(cli(ctx, fake, ['mcpreg', 'set', 'lonely']).status, 2);
    assert.throws(() => mcpset.define(ctx, 'show', ['issues']), /invalid MCP set name/);

    r = cli(ctx, fake, ['mcpreg', 'remove', 'other']);
    assert.match(r.stdout, /still named in MCP set: watch/);
    assert.throws(() => mcpset.resolve(ctx, 'watch'), /no longer registered: other/);
    assert.strictEqual(cli(ctx, fake, ['mcpreg', 'set', 'remove', 'watch']).status, 0);
    assert.strictEqual(cli(ctx, fake, ['mcpreg', 'set', 'remove', 'watch']).status, 1);
    assert.deepStrictEqual(Object.keys(readJson(mcpset.setsFile(ctx))), ['ven']);
  },
);

test('a corrupt sets file is not replaced, and the state files stay out of accounts and backups', function (t) {
  const ctx = mkCtx(t);
  seed(ctx);
  fs.writeFileSync(mcpset.setsFile(ctx), '{ broken');
  assert.throws(() => mcpset.define(ctx, 'x', ['issues']));
  assert.strictEqual(fs.readFileSync(mcpset.setsFile(ctx), 'utf8'), '{ broken');
  assert.strictEqual(profiles.isValidName('mcp-sets'), false);
  assert.ok(secretpaths.gitignoreLines().indexOf('mcp-run/') !== -1);
});

test(
  'keyflip run --mcp <set> -- args: Claude gets exactly the set, in a 0600 file that is gone afterwards',
  { skip: POSIX_ONLY },
  function (t) {
    const ctx = mkCtx(t);
    seed(ctx);
    const fake = fakeClaude(ctx);
    const r = cli(ctx, fake, ['run', '--mcp', 'ven', '--', 'a prompt', '-p']);
    assert.strictEqual(r.status, 7, r.stderr); // the agent's own exit code
    const got = readJson(fake.out);
    assert.deepStrictEqual(got.config, WANT);
    assert.strictEqual(got.mode, 0o600);
    // --mcp-config takes several values: another option must stand between the file and a prompt.
    assert.deepStrictEqual(got.argv, ['--mcp-config', got.file, '--strict-mcp-config', 'a prompt', '-p']);
    assert.strictEqual(got.configDir, null, 'no account named: the login this terminal already has');
    assert.strictEqual(fs.existsSync(got.file), false);
    assert.deepStrictEqual(leftovers(ctx), []);
  },
);

test('keyflip run <account> --mcp=<set>: the parallel session gets the set too', { skip: POSIX_ONLY }, function (t) {
  const ctx = mkCtx(t);
  seed(ctx);
  const fake = fakeClaude(ctx);
  const tok = path.join(ctx.home, 'tok.json');
  fs.writeFileSync(tok, JSON.stringify({ claudeAiOauth: { accessToken: 'FAKE-access' } }));
  assert.strictEqual(cli(ctx, fake, ['add', 'work', '--token', tok, '--force']).status, 0);
  const r = cli(ctx, fake, ['run', 'work', '-y', '--mcp=ven', '--', '-p', 'x']);
  assert.strictEqual(r.status, 7, r.stderr);
  const got = readJson(fake.out);
  assert.deepStrictEqual(got.config, WANT);
  assert.match(got.configDir, /sessions/);
  assert.deepStrictEqual(leftovers(ctx), []);
});

test('nothing starts with a set that cannot be used', { skip: POSIX_ONLY }, function (t) {
  const ctx = mkCtx(t);
  seed(ctx);
  const fake = fakeClaude(ctx);
  [
    [['run', '--mcp', 'nope', '--', '-p', 'x'], /no such MCP set: 'nope' \(known: ven\)/],
    [['run', '--mcp', '--', '-p', 'x'], /--mcp needs the name/],
    [['run', '--mcp', 'ven', '--', '--mcp-config', 'mine.json'], /cannot be used together/],
    [['run-job', 'do it', '--mcp', 'nope'], /no such MCP set/],
  ].forEach(function (c) {
    const r = cli(ctx, fake, c[0]);
    assert.strictEqual(r.status, 1, c[0].join(' '));
    assert.match(r.stderr, c[1]);
  });
  mcpreg.add(ctx, 'issues', { surfaces: ['gemini'] });
  assert.match(
    cli(ctx, fake, ['run', '--mcp', 'ven', '--', '-p', 'x']).stderr,
    /'issues' is restricted to surfaces \[gemini\]/,
  );
  assert.strictEqual(fs.existsSync(fake.out), false);
});

test(
  'after a crash of keyflip the file stays until the next run, which removes it',
  { skip: POSIX_ONLY },
  async function (t) {
    const ctx = mkCtx(t);
    seed(ctx);
    const fake = fakeClaude(ctx);
    fs.writeFileSync(fake.hold, '');
    const child = spawn(process.execPath, [BIN, 'run', '--mcp', 'ven', '--', '-p', 'x'], {
      cwd: ctx.home,
      env: cliEnv(ctx, fake),
      stdio: 'ignore',
    });
    const gone = new Promise((r) => child.once('exit', r));
    await until(() => fs.existsSync(fake.out), 'the fake claude');
    const stale = readJson(fake.out).file;
    assert.strictEqual(mcprun.sweep(ctx), 0, 'a live run keeps its file');
    child.kill('SIGKILL');
    await gone;
    fs.rmSync(fake.hold);
    assert.strictEqual(fs.existsSync(stale), true);
    assert.strictEqual(cli(ctx, fake, ['run', '--mcp', 'ven', '--', '-p', 'x']).status, 7);
    assert.strictEqual(fs.existsSync(stale), false);
    assert.deepStrictEqual(leftovers(ctx), []);
  },
);

test('run-job --mcp: the job remembers its set, and its claude gets it', async function (t) {
  const ctx = mkCtx(t);
  seed(ctx);
  ctx.store.setProfile('work', JSON.stringify({ claudeAiOauth: { accessToken: 'FAKE-a', expiresAt: 9999999999999 } }));
  profiles.write(ctx.configDir, { name: 'work', email: 'w@example.com', oauthAccount: {}, savedAt: ctx.now() });
  orch.enqueue(ctx, { prompt: 'hi', cwd: ctx.home, mcp: 'ven' });
  let got = null;
  const done = await orch.runNext(ctx, {
    fetch: async () => ({ ok: true, status: 200, json: async () => ({ five_hour: { utilization: 10 } }) }),
    run: function (bin, args) {
      got = { args: args, config: readJson(args[1]) };
      return { code: 0, stdout: 'ok' };
    },
  });
  assert.strictEqual(done.status, 'done', done.error);
  assert.deepStrictEqual(got.args, ['--mcp-config', got.args[1], '--strict-mcp-config', '-p', 'hi']);
  assert.deepStrictEqual(got.config, WANT);
  assert.deepStrictEqual(leftovers(ctx), []);
  assert.throws(() => orch.enqueue(ctx, { prompt: 'hi', mcp: 'nope' }), /no such MCP set/);
});

// ---- runner jobs -----------------------------------------------------------------------------------

function fakeSpawn() {
  const jobs = [];
  return {
    jobs: jobs,
    spawn: function (cmd, args, opts) {
      const c = new EventEmitter();
      c.pid = 70001 + jobs.length;
      c.unref = () => {};
      jobs.push({
        child: c,
        argv: args.slice(args.indexOf('claude') === -1 ? args.indexOf('codex') : args.indexOf('claude')),
        env: opts.env,
      });
      return c;
    },
  };
}

async function withRunner(ctx, fn) {
  const fake = fakeSpawn();
  const ac = new AbortController();
  const srv = runner.serve(ctx, { pollMs: 20, handleSignals: false, signal: ac.signal, spawn: fake.spawn });
  try {
    await fn(fake);
  } finally {
    ac.abort();
    await srv;
  }
}

async function runCli(ctx, args) {
  const out = { printed: [], failed: null };
  const before = process.exitCode;
  await runnercli.runCli(ctx, args, {
    JSON_MODE: false,
    print: (l) => out.printed.push(String(l)),
    jsonOut: () => {},
    fail: (m) => (out.failed = String(m)),
  });
  process.exitCode = before;
  return out;
}

test('a runner job with --mcp: the file lives as long as the job, and the record holds no secret', async function (t) {
  const ctx = mkCtx(t);
  seed(ctx);
  await withRunner(ctx, async function (fake) {
    const out = await runCli(ctx, [
      '--owner',
      'claude:a',
      '--mcp',
      'ven',
      '--cwd',
      ctx.home,
      '--',
      'claude',
      '-p',
      'x',
    ]);
    assert.strictEqual(out.failed, null);
    const id = out.printed[0];
    const file = path.join(mcprun.runDir(ctx), id + '.json');
    assert.deepStrictEqual(fake.jobs[0].argv, ['claude', '--mcp-config', file, '--strict-mcp-config', '-p', 'x']);
    assert.deepStrictEqual(readJson(file), WANT);
    assertPrivateMode(file);
    assert.strictEqual(mcprun.sweep(ctx), 0, 'a running job keeps its file');
    assert.strictEqual(runner.readJob(ctx, id).mcpSet, 'ven');
    assert.strictEqual(JSON.stringify(runner.readJob(ctx, id)).indexOf(SECRET), -1);
    fake.jobs[0].child.emit('exit', 0, null);
    assert.strictEqual(fs.existsSync(file), false, 'gone when the job ends');
  });
});

test('a runner job whose record is over or missing loses its file to the next sweep', function (t) {
  const ctx = mkCtx(t);
  const dir = mcprun.runDir(ctx);
  const jobs = path.join(ctx.configDir, 'runner', 'jobs');
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(jobs, { recursive: true });
  const ids = ['j-20260101-000000-aaaaaa', 'j-20260101-000000-bbbbbb', 'j-20260101-000000-cccccc'];
  ids.forEach((id) => fs.writeFileSync(path.join(dir, id + '.json'), '{}'));
  fs.writeFileSync(path.join(jobs, ids[0] + '.json'), JSON.stringify({ id: ids[0], state: 'waiting' }));
  fs.writeFileSync(path.join(jobs, ids[1] + '.json'), JSON.stringify({ id: ids[1], state: 'exited' }));
  assert.strictEqual(mcprun.sweep(ctx), 2);
  assert.deepStrictEqual(leftovers(ctx), [ids[0] + '.json']);
});

test('a waiting job that is stopped takes its file with it', async function (t) {
  const ctx = mkCtx(t);
  seed(ctx);
  const rec = await runner.submit(
    ctx,
    { owner: 'claude:a', cmd: ['claude', '-p', 'x'], cwd: ctx.home, env: {}, mcpSet: 'ven', detach: true },
    { assumeRunner: process.pid },
  );
  assert.deepStrictEqual(leftovers(ctx), [rec.id + '.json']);
  fs.writeFileSync(runner.jobFile(ctx, rec.id), JSON.stringify(Object.assign(rec, { state: 'waiting' })));
  assert.strictEqual((await runner.stop(ctx, rec.id)).result, 'stopped');
  assert.deepStrictEqual(leftovers(ctx), []);
});

test('codex: -c overrides switch the set on and every other configured server off; secrets go by environment', async function (t) {
  const ctx = mkCtx(t);
  seed(ctx);
  mcpreg.add(ctx, 'tok', { url: 'https://t.example.com/mcp', headers: { Authorization: 'Bearer ' + SECRET } });
  mcpset.define(ctx, 'cx', ['issues', 'tok']);
  ctx.codexHome = path.join(ctx.home, '.codex');
  fs.mkdirSync(path.join(ctx.home, 'proj', '.codex'), { recursive: true });
  fs.mkdirSync(ctx.codexHome);
  fs.writeFileSync(path.join(ctx.codexHome, 'config.toml'), '[mcp_servers.global]\ncommand = "g"\n');
  fs.writeFileSync(path.join(ctx.home, 'proj', '.codex', 'config.toml'), '[mcp_servers.proj]\ncommand = "p"\n');
  await withRunner(ctx, async function (fake) {
    const cwd = path.join(ctx.home, 'proj');
    const out = await runCli(ctx, ['--owner', 'codex:a', '--mcp', 'cx', '--cwd', cwd, '--', 'codex', 'exec', 'x']);
    assert.strictEqual(out.failed, null);
    const job = fake.jobs[0];
    const pairs = job.argv.filter((a) => a.indexOf('mcp_servers.') === 0);
    assert.deepStrictEqual(pairs, [
      'mcp_servers.issues.command="node"',
      'mcp_servers.issues.args=["issues.js"]',
      'mcp_servers.issues.env_vars=["ISSUES_VALUE"]',
      'mcp_servers.issues.enabled=true',
      'mcp_servers.tok.url="https://t.example.com/mcp"',
      'mcp_servers.tok.env_http_headers={ Authorization = "KEYFLIP_MCP_HEADER_1_0" }',
      'mcp_servers.tok.enabled=true',
      'mcp_servers.global.enabled=false',
      'mcp_servers.proj.enabled=false',
    ]);
    assert.deepStrictEqual(job.argv.slice(-2), ['exec', 'x']);
    assert.strictEqual(job.env.ISSUES_VALUE, SECRET);
    assert.strictEqual(job.env.KEYFLIP_MCP_HEADER_1_0, 'Bearer ' + SECRET);
    assert.strictEqual(JSON.stringify(runner.readJob(ctx, out.printed[0])).indexOf(SECRET), -1);
    assert.deepStrictEqual(leftovers(ctx), [], 'codex needs no file');
    job.child.emit('exit', 0, null);
  });
});

test('codex: what its overrides cannot express is refused by name', function (t) {
  const ctx = mkCtx(t);
  ctx.codexHome = path.join(ctx.home, '.codex');
  fs.mkdirSync(ctx.codexHome);
  const toml = path.join(ctx.codexHome, 'config.toml');
  const plan = function (def, env) {
    if (mcpreg.list(ctx).length) mcpreg.remove(ctx, 'srv');
    mcpreg.add(ctx, 'srv', def);
    mcpset.define(ctx, 's', ['srv']);
    return mcprun.plan(ctx, 's', ['codex', 'exec'], { env: env || {}, cwd: ctx.home });
  };
  assert.throws(() => plan({ url: 'https://h.example/sse', type: 'sse' }), /no SSE transport.*'srv'/);
  assert.throws(
    () => plan({ command: 'x', env: { A: '1' } }, { A: '2' }),
    /A of MCP server 'srv' already has another meaning/,
  );
  assert.throws(() => plan({ command: 'x', env: { OPENAI_BASE_URL: 'http://h/' } }), /OPENAI_BASE_URL/);
  assert.throws(() => plan({ url: 'https://h.example/mcp', headers: { 'X-K': '${K}' } }), /does not expand/);
  mcpreg.add(ctx, 'a.b', { command: 'x' });
  mcpset.define(ctx, 'dots', ['a.b']);
  assert.throws(
    () => mcprun.plan(ctx, 'dots', ['codex'], { env: {}, cwd: ctx.home }),
    /cannot take the MCP server name 'a\.b'/,
  );
  plan({ command: 'x' });
  fs.writeFileSync(toml, '[mcp_servers.srv]\nurl = "https://h.example/mcp"\n');
  const again = () => mcprun.plan(ctx, 's', ['codex'], { env: {}, cwd: ctx.home });
  assert.throws(again, /another kind of server named 'srv'/);
  fs.writeFileSync(toml, '[mcp_servers.srv]\ncommand = "x"\nenv = { OLD = "1" }\n');
  assert.throws(again, /other variables or headers than the registry/);
});

test('codex: a secret in a URL or an argument is refused with its place, a ${NAME} reference is not', function (t) {
  const ctx = mkCtx(t);
  ctx.codexHome = path.join(ctx.home, '.codex');
  const argv = function (def) {
    mcpreg.add(ctx, 'srv', def);
    mcpset.define(ctx, 's', ['srv']);
    return mcprun.plan(ctx, 's', ['codex', 'exec'], { env: {}, cwd: ctx.home }).cmdFor(null).join(' ');
  };
  const V = 'FAKE-plain'; // nothing about the value itself looks like a key
  [
    [{ url: 'https://h.example/mcp?token=' + V }, /query parameter 'token'/],
    [{ url: 'https://' + V + '@h.example/mcp' }, /user name or password in a URL/],
    [{ command: 'srv', args: ['--api-key', V] }, /argument --api-key/],
    [{ command: 'srv', args: ['--db-password=' + V] }, /argument --db-password/],
    [{ url: 'https://h.example/mcp', headersHelper: 'print --secret ' + V }, /argument --secret/],
  ].forEach(function (c) {
    assert.throws(
      () => argv(c[0]),
      (e) => c[1].test(e.message) && /environment variable reference/.test(e.message) && e.message.indexOf(V) === -1,
      JSON.stringify(c[0]),
    );
    mcpreg.remove(ctx, 'srv');
  });
  assert.match(argv({ command: 'srv', args: ['--api-key', '${SRV_KEY}'] }), /"--api-key", ?"\$\{SRV_KEY\}"/);
});

test('gemini: the filter option, last on the line, and only for servers its settings hold', function (t) {
  const ctx = mkCtx(t);
  seed(ctx);
  mcpset.define(ctx, 'g', ['issues', 'other']);
  const plan = (args) => mcprun.plan(ctx, 'g', ['/opt/bin/gemini'].concat(args), { env: {}, cwd: ctx.home });
  assert.throws(() => plan(['-p', 'x']), /not there: issues, other/);
  fs.mkdirSync(path.join(ctx.home, '.gemini'));
  mcpreg.setEnabled(ctx, 'issues', 'gemini', true);
  assert.throws(() => plan(['-p', 'x']), /not there: other/);
  mcpreg.setEnabled(ctx, 'other', 'gemini', true);
  assert.deepStrictEqual(plan(['a prompt']).cmdFor(null), [
    '/opt/bin/gemini',
    'a prompt',
    '--allowed-mcp-server-names',
    'issues,other',
  ]);
  assert.throws(() => plan(['--allowed-mcp-server-names=x']), /cannot be used together/);
});

test('an agent without a way is refused by name with the reason, and nothing is queued', async function (t) {
  const ctx = mkCtx(t);
  seed(ctx);
  const cases = {
    'kiro-cli': /Kiro has no per-run option/,
    agy: /Antigravity \(agy\) has no per-run option/,
    opencode: /opencode has no command-line option/,
  };
  for (const bin of Object.keys(cases)) {
    const out = await runCli(ctx, ['--owner', 'script:a', '--detach', '--mcp', 'ven', '--', bin, 'chat']);
    assert.match(out.failed || '', cases[bin]);
  }
  const out = await runCli(ctx, ['--owner', 'script:a', '--detach', '--mcp', 'ven', '--', 'bash', '-c', 'claude -p x']);
  assert.match(out.failed || '', /cannot give 'bash' an MCP set: keyflip knows how for claude, codex, gemini/);
  assert.deepStrictEqual(runner.allJobs(ctx), []);
  assert.deepStrictEqual(leftovers(ctx), []);
});

test('--account with a bad set fails before an account is picked or reserved', async function (t) {
  const ctx = mkCtx(t);
  seed(ctx);
  await assert.rejects(
    runnercli.startOnAccount(ctx, { account: 'auto', mcp: 'nope' }, ['claude', '-p', 'x'], {}),
    /no such MCP set/,
  );
  assert.deepStrictEqual(runner.allJobs(ctx), []);
});

test('MCP tools: the list names the sets, and a job can be queued with one', async function (t) {
  const ctx = mkCtx(t);
  seed(ctx);
  const tool = (n) => mcp.TOOLS.filter((x) => x.name === n)[0];
  const l = await tool('keyflip_mcpreg_list').run(ctx, {});
  assert.deepStrictEqual(l.sets, [{ name: 'ven', servers: ['issues', 'remote'], missing: [] }]);
  const remote = l.servers.filter((s) => s.name === 'remote')[0];
  assert.deepStrictEqual(
    [remote.type, remote.url, remote.headersHelper],
    ['http', 'https://mcp.example.com/mcp', true],
  );
  assert.strictEqual(JSON.stringify(l).indexOf(SECRET), -1);
  const q = await tool('keyflip_job_enqueue').run(ctx, { prompt: 'x', mcp: 'ven', confirm: true });
  assert.strictEqual(q.enqueued.mcp, 'ven');
});
