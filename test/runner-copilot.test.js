// `keyflip run --owner copilot:<name> -- copilot -p "…"` (FAB-3500): the sign-in that is already there is used, and a job
// without one is refused before anything is queued. The Keychain, the gh CLI and the runner are stand-ins.
import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import * as runner from '../src/runner.js';
import * as toolusage from '../src/toolusage.js';
import { makeCtx } from './helpers.js';

const USER =
  '// kept by the CLI\n' + JSON.stringify({ lastLoggedInUser: { host: 'https://github.com', login: 'octo' } });

function mkCtx(t, config) {
  const ctx = makeCtx();
  const home = ctx.home;
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  if (config !== undefined) {
    fs.mkdirSync(path.join(home, '.copilot'));
    fs.writeFileSync(path.join(home, '.copilot', 'config.json'), config);
  }
  return ctx;
}

// gh: what `gh auth token` prints, null when gh is missing or signed out. keychain: the exit code of a macOS Keychain
// lookup (0 there, 44 no such item); left out, the machine is a Linux one.
function deps(env, gh, keychain) {
  const run = (cmd, args) => {
    const line = [cmd].concat(args).join(' ');
    if (line === '/usr/bin/security find-generic-password -s copilot-cli') return { code: keychain, stdout: '' };
    assert.strictEqual(line, 'gh auth token');
    return gh ? { code: 0, stdout: gh + '\n' } : { code: 1, stdout: '' };
  };
  return { env, run, ps: [], platform: keychain === undefined ? 'linux' : 'darwin' };
}

test('the sign-in is looked for in the order the Copilot CLI uses', (t) => {
  const out = mkCtx(t);
  const signedIn = mkCtx(t, USER);
  const source = (ctx, d) => {
    const r = toolusage.copilotSignIn(ctx, d);
    return r && r.source;
  };
  assert.strictEqual(source(signedIn, deps({ GH_TOKEN: 'gho_a', GITHUB_TOKEN: 'gho_b' }, 'gho_c')), 'GH_TOKEN');
  assert.strictEqual(
    source(signedIn, deps({ COPILOT_GITHUB_TOKEN: 'gho_a', GH_TOKEN: 'gho_b' })),
    'COPILOT_GITHUB_TOKEN',
  );
  assert.strictEqual(source(signedIn, deps({})), 'copilot login');
  assert.strictEqual(source(signedIn, deps({}, null, 0)), 'copilot login');
  assert.strictEqual(source(signedIn, deps({}, 'gho_c', 44)), 'gh', 'the Keychain item is gone, gh is signed in');
  assert.strictEqual(source(signedIn, deps({}, null, 44)), null);
  assert.strictEqual(source(signedIn, deps({}, null, 36)), 'unknown', 'a locked Keychain says nothing');
  assert.strictEqual(source(out, deps({}, 'gho_c')), 'gh');
  assert.strictEqual(source(out, deps({ GH_TOKEN: ' ' })), null);
  assert.strictEqual(
    source(out, deps({ GH_TOKEN: 'ghp_classic' }, 'ghp_classic')),
    null,
    'Copilot takes no classic token',
  );
  assert.strictEqual(source(mkCtx(t, '{}'), deps({})), null, 'signed out of the CLI');
  assert.strictEqual(source(mkCtx(t, '{ half'), deps({})), 'unknown', 'what cannot be read is no proof');
  assert.strictEqual(source(out, deps({ COPILOT_PROVIDER_BASE_URL: 'http://127.0.0.1:1' })), 'unknown');
});

test('a sign-in that is not in the Keychain, or not needed, is no reason to refuse a job', (t) => {
  const source = (ctx, d) => (toolusage.copilotSignIn(ctx, d) || {}).source;
  // without a usable keychain the CLI keeps its token in config.json
  const plain = JSON.stringify({ copilotTokens: { 'https://github.com:octo': 'gho_FAKE' } });
  assert.strictEqual(source(mkCtx(t, plain), deps({}, null, 44)), 'copilot login');
  assert.strictEqual(source(mkCtx(t, plain), deps({})), 'copilot login');
  const older = JSON.stringify({ logged_in_users: [{ host: 'https://github.com', login: 'octo' }] });
  assert.strictEqual(source(mkCtx(t, older), deps({})), 'copilot login');
  // a provider of one's own, and the offline mode
  const byok = mkCtx(t, '{}');
  fs.writeFileSync(path.join(byok.home, '.copilot', 'providers.json'), '{"providers":[{"name":"local"}]}');
  assert.strictEqual(source(byok, deps({}, null, 44)), 'unknown');
  assert.strictEqual(source(mkCtx(t), deps({ COPILOT_OFFLINE: 'true' })), 'unknown');
  // gh waits for an answer in a window: that says nothing
  const slow = Object.assign(deps({}), { run: () => ({ code: 1, stdout: '', timedOut: true }) });
  assert.strictEqual(source(mkCtx(t), slow), 'unknown');
});

test('keyflip run takes a copilot job with a sign-in and refuses one without, before anything is queued', async (t) => {
  const submit = (ctx, cmd, d) =>
    runner.submit(
      ctx,
      { owner: 'copilot:nightly', cmd, cwd: ctx.home, env: d.env, detach: true },
      { assumeRunner: process.pid, deps: d },
    );
  const ctx = mkCtx(t);
  for (const cmd of [
    ['copilot', '-p', 'x'],
    ['/opt/bin/copilot', '--model', 'auto', '--prompt=x'],
  ]) {
    await assert.rejects(submit(ctx, cmd, deps({})), (e) => {
      assert.strictEqual(e.code, 'COPILOT_SIGNED_OUT');
      assert.match(e.message, /not started.*`copilot login`.*`gh auth login`.*GH_TOKEN/);
      return true;
    });
  }
  assert.ok(!fs.existsSync(path.join(ctx.configDir, 'runner')), 'no record and no request');

  const rec = await submit(ctx, ['copilot', '-p', 'x'], deps({}, 'gho_c'));
  assert.deepStrictEqual([rec.tool, rec.ownerName, rec.maxRunMs], ['copilot', 'nightly', 6 * 3600 * 1000]);
  const kept =
    fs.readFileSync(runner.jobFile(ctx, rec.id), 'utf8') + fs.readFileSync(runner.queueFile(ctx, rec.id), 'utf8');
  assert.ok(!kept.includes('gho_c'), 'the token of gh is asked for, not kept');

  // the sign-in itself, a version check and another command are not asked for one
  for (const cmd of [
    ['copilot', 'login'],
    ['copilot', '--version'],
    ['./review.sh', '-p', 'x'],
  ])
    assert.strictEqual((await submit(ctx, cmd, deps({}))).state, 'queued');
});

test('an agent session of the Copilot CLI is the owner process of the jobs it starts', async (t) => {
  const ctx = mkCtx(t);
  const row = (pid, ppid, command) => ({ pid, ppid, pgid: pid, etime: '10:00', ageSec: 600, command });
  const ps = [
    row(4003, 4002, 'node keyflip run'),
    row(4002, 4001, '/bin/zsh -c x'),
    row(4001, 1, '/opt/bin/copilot --resume'),
  ];
  const rec = await runner.submit(
    ctx,
    { owner: 'copilot:chat', cmd: ['true'], cwd: ctx.home, env: {}, detach: true, callerPid: 4003 },
    { assumeRunner: process.pid, deps: { ps } },
  );
  assert.strictEqual(rec.ownerPid, 4001);
});
