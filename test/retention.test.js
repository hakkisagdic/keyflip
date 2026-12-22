// `keyflip retention`: which agent apps delete their own chat history, and the one fix keyflip may
// write (Claude Code's cleanupPeriodDays). Every test runs with HOME and KEYFLIP_CONFIG_DIR in a
// temp dir; the real ~/.claude is never read or written.
import test from 'node:test';
import assert from 'node:assert';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import _child_process from 'child_process';
import { fileURLToPath } from 'url';
import * as retention from '../src/retention.js';
import * as doctor from '../src/doctor.js';
import * as _mcp from '../src/mcp.js';
import { makeCtx } from './helpers.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(__dirname, '..', 'bin', 'keyflip.js');
const DOC_URL = 'https://code.claude.com/docs/en/settings-reference#cleanupperioddays';

function mkhome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'keyflip-retention-'));
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  return home;
}

function settingsPath(home) {
  return path.join(home, '.claude', 'settings.json');
}

function cli(home, args, opts) {
  return _child_process.spawnSync(process.execPath, [BIN].concat(args), {
    encoding: 'utf8',
    env: Object.assign({}, process.env, {
      HOME: home,
      USERPROFILE: home,
      XDG_CONFIG_HOME: path.join(home, '.config'),
      KEYFLIP_CONFIG_DIR: path.join(home, '.config', 'keyflip'),
      // context.js prefers CLAUDE_CONFIG_DIR over HOME: a gate started inside a keyflip session would
      // otherwise point `fix --confirm` at the real Claude settings file.
      CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
      APPDATA: path.join(home, 'AppData', 'Roaming'),
      KEYFLIP_TEST_CLAUDE: 'stopped',
      KEYFLIP_VCS: 'off',
    }),
    cwd: (opts && opts.cwd) || home,
  });
}

function sha(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function backups(home) {
  const dir = path.join(home, '.config', 'keyflip', 'backups');
  try {
    return fs.readdirSync(dir).filter((n) => n.indexOf('retention-claude-settings-') === 0);
  } catch {
    return [];
  }
}

const OTHER = { model: 'opus', env: { A: '1' }, permissions: { allow: ['Bash(ls)'], deny: [] }, list: [1, 2, 3] };

test('inspect: no key means Claude Code deletes after 30 days (default); every other app says no auto-delete known', function () {
  const ctx = makeCtx();
  const r = retention.inspect(ctx, {});
  const claude = r.apps.find((a) => a.id === 'claude-code');
  assert.strictEqual(claude.summary, 'deletes after 30 days (default)');
  assert.strictEqual(claude.willDelete, true);
  assert.ok(claude.docUrls.indexOf(DOC_URL) !== -1);
  assert.ok(claude.docUrls.indexOf('https://code.claude.com/docs/en/claude-directory#cleaned-up-automatically') !== -1);
  const others = r.apps.filter((a) => a.id !== 'claude-code');
  assert.deepStrictEqual(
    others.map((a) => a.id),
    ['codex', 'kiro', 'cursor', 'opencode', 'gemini', 'copilot', 'qoder', 'command-code'],
  );
  others.forEach(function (a) {
    assert.strictEqual(a.summary, 'no auto-delete known');
    assert.strictEqual(a.fixable, false);
    assert.deepStrictEqual(a.docUrls, [], a.id + ' has no invented URL');
    assert.strictEqual(a.setting, null);
    assert.strictEqual(a.willDelete, false);
  });
});

test('inspect: values, defaults, an invalid string, project override and the desktop key are reported', function () {
  const ctx = makeCtx();
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'keyflip-retention-proj-'));
  fs.mkdirSync(path.join(cwd, '.claude'));
  fs.writeFileSync(path.join(cwd, '.claude', 'settings.local.json'), JSON.stringify({ cleanupPeriodDays: 7 }));
  fs.mkdirSync(ctx.claudeDir, { recursive: true });

  fs.writeFileSync(
    ctx.claudeSettingsPath,
    JSON.stringify({ cleanupPeriodDays: 90, desktopSessionCleanupPeriodDays: 400 }),
  );
  let row = retention.inspect(ctx, { cwd: cwd }).apps[0];
  assert.strictEqual(row.summary, 'deletes after 90 days (set in ~/.claude/settings.json)');
  assert.strictEqual(row.desktopValue, 400);
  assert.deepStrictEqual(row.overrides, [{ file: '.claude/settings.local.json', scope: 'project', value: 7 }]);

  fs.writeFileSync(ctx.claudeSettingsPath, JSON.stringify({ cleanupPeriodDays: 36500 }));
  row = retention.inspect(ctx, {}).apps[0];
  assert.strictEqual(row.willDelete, false);
  assert.strictEqual(row.state, 'keeps');

  fs.writeFileSync(ctx.claudeSettingsPath, JSON.stringify({ cleanupPeriodDays: '30' }));
  row = retention.inspect(ctx, {}).apps[0];
  assert.strictEqual(row.state, 'invalid');
  assert.strictEqual(row.willDelete, true);

  fs.writeFileSync(ctx.claudeSettingsPath, '{ not json');
  row = retention.inspect(ctx, {}).apps[0];
  assert.strictEqual(row.state, 'unreadable');
  assert.strictEqual(row.willDelete, false);
});

test('CLI: `keyflip retention` lists the rows and --json carries the same rows', function () {
  const home = mkhome();
  const human = cli(home, ['retention']);
  assert.strictEqual(human.status, 0, human.stderr);
  assert.ok(human.stdout.indexOf('deletes after 30 days (default)') !== -1, human.stdout);
  assert.ok(human.stdout.indexOf(DOC_URL) !== -1);
  assert.strictEqual((human.stdout.match(/no auto-delete known/g) || []).length, 8);

  const js = cli(home, ['retention', '--json']);
  assert.strictEqual(js.status, 0, js.stderr);
  const doc = JSON.parse(js.stdout);
  assert.strictEqual(doc.schemaVersion, 1);
  assert.deepStrictEqual(
    doc.retention.apps.map((a) => a.id),
    ['claude-code', 'codex', 'kiro', 'cursor', 'opencode', 'gemini', 'copilot', 'qoder', 'command-code'],
  );
  assert.strictEqual(doc.retention.apps[0].summary, 'deletes after 30 days (default)');
  assert.ok(js.stdout.indexOf(home) === -1, 'no absolute home path in the JSON');
});

test('fix without --confirm prints the plan and writes nothing', function () {
  const home = mkhome();
  fs.writeFileSync(settingsPath(home), JSON.stringify(OTHER, null, 2) + '\n');
  const before = sha(settingsPath(home));
  const r = cli(home, ['retention', 'fix']);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.ok(r.stdout.indexOf('cleanupPeriodDays') !== -1 && r.stdout.indexOf('36500') !== -1, r.stdout);
  assert.ok(r.stdout.indexOf('Nothing was written') !== -1);
  assert.strictEqual(sha(settingsPath(home)), before);
  assert.deepStrictEqual(backups(home), []);
  assert.strictEqual(fs.existsSync(path.join(home, '.config', 'keyflip', 'backups')), false);
});

for (const fixture of [
  { name: '2-space with trailing newline', indent: 2, nl: '\n' },
  { name: '4-space without trailing newline', indent: 4, nl: '' },
  { name: 'tab indent with trailing newline', indent: '\t', nl: '\n' },
]) {
  test('fix --confirm: ' + fixture.name + ' keeps every key, the indent, the newline and the mode', function (t) {
    if (process.platform === 'win32') return t.skip('POSIX file modes');
    const home = mkhome();
    const original = JSON.stringify(OTHER, null, fixture.indent) + fixture.nl;
    fs.writeFileSync(settingsPath(home), original, { mode: 0o640 });
    fs.chmodSync(settingsPath(home), 0o640);

    const r = cli(home, ['retention', 'fix', '--confirm']);
    assert.strictEqual(r.status, 0, r.stderr);

    const after = fs.readFileSync(settingsPath(home), 'utf8');
    const parsed = JSON.parse(after);
    assert.strictEqual(parsed.cleanupPeriodDays, 36500);
    const rest = Object.assign({}, parsed);
    delete rest.cleanupPeriodDays;
    assert.deepStrictEqual(rest, OTHER, 'every other key is unchanged');
    assert.strictEqual(after.endsWith('\n'), fixture.nl === '\n');
    assert.strictEqual(
      after,
      JSON.stringify(Object.assign({}, OTHER, { cleanupPeriodDays: 36500 }), null, fixture.indent) + fixture.nl,
    );
    assert.strictEqual(fs.statSync(settingsPath(home)).mode & 0o777, 0o640);

    const b = backups(home);
    assert.strictEqual(b.length, 1, 'one backup');
    assert.strictEqual(fs.readFileSync(path.join(home, '.config', 'keyflip', 'backups', b[0]), 'utf8'), original);
  });
}

test('fix --confirm replaces an existing low or invalid value and leaves the desktop key alone', function () {
  const home = mkhome();
  fs.writeFileSync(
    settingsPath(home),
    JSON.stringify({ cleanupPeriodDays: '30', desktopSessionCleanupPeriodDays: 400, z: 1 }, null, 2) + '\n',
  );
  const r = cli(home, ['retention', 'fix', '--confirm']);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(settingsPath(home), 'utf8')), {
    cleanupPeriodDays: 36500,
    desktopSessionCleanupPeriodDays: 400,
    z: 1,
  });
});

test('fix --confirm changes the one value and no other byte, whatever the file’s spacing', function () {
  const odd = [
    '{\n   "model":   "opus",\n   "cleanupPeriodDays" : 30,\n\t"env": { "A":"1, } \\" x" },\n   "z": [1,2.50]\n}\n',
    '{"nested":{"cleanupPeriodDays": 5},  "cleanupPeriodDays":"30" }',
    '{ "cleanupPeriodDays":30\r\n}\r\n',
  ];
  odd.forEach(function (original, i) {
    const ctx = makeCtx();
    fs.mkdirSync(ctx.claudeDir, { recursive: true });
    fs.writeFileSync(ctx.claudeSettingsPath, original);
    assert.strictEqual(retention.fix(ctx, { confirm: true }).applied, true);
    const want = original.replace(i === 1 ? '"30"' : '30', '36500');
    assert.strictEqual(fs.readFileSync(ctx.claudeSettingsPath, 'utf8'), want);
  });
  // Unset: one member is added in the file's own layout, the rest stays.
  const ctx = makeCtx();
  fs.mkdirSync(ctx.claudeDir, { recursive: true });
  fs.writeFileSync(ctx.claudeSettingsPath, '{\n\t"a" : [1,2],\n\t"b" : {"c":1.0}\n}');
  assert.strictEqual(retention.fix(ctx, { confirm: true }).applied, true);
  assert.strictEqual(
    fs.readFileSync(ctx.claudeSettingsPath, 'utf8'),
    '{\n\t"a" : [1,2],\n\t"b" : {"c":1.0},\n\t"cleanupPeriodDays" : 36500\n}',
  );
});

test('fix --confirm never lowers a value that already keeps a year or more, and writes no backup', function () {
  const home = mkhome();
  const original = JSON.stringify({ cleanupPeriodDays: 500 }, null, 2) + '\n';
  fs.writeFileSync(settingsPath(home), original);
  const r = cli(home, ['retention', 'fix', '--confirm']);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(fs.readFileSync(settingsPath(home), 'utf8'), original);
  assert.deepStrictEqual(backups(home), []);
});

test('fix --confirm on a missing settings.json creates it with only the key', function () {
  const home = mkhome();
  const r = cli(home, ['retention', 'fix', '--confirm']);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(fs.readFileSync(settingsPath(home), 'utf8'), '{\n  "cleanupPeriodDays": 36500\n}\n');
  assert.deepStrictEqual(backups(home), [], 'nothing to back up');
});

test('fix --confirm refuses a settings file that is not valid JSON and leaves it unchanged', function () {
  const home = mkhome();
  fs.writeFileSync(settingsPath(home), '{ "model": "opus", ');
  const before = sha(settingsPath(home));
  const r = cli(home, ['retention', 'fix', '--confirm']);
  assert.notStrictEqual(r.status, 0);
  assert.ok(/not valid JSON/.test(r.stderr + r.stdout), r.stderr);
  assert.strictEqual(sha(settingsPath(home)), before);
  assert.deepStrictEqual(backups(home), []);
  // The plan (no --confirm) refuses too: a plan on a broken file would promise a write that cannot happen.
  assert.notStrictEqual(cli(home, ['retention', 'fix']).status, 0);
});

test('fix --confirm through a symlinked settings.json rewrites the target and keeps the link', function (t) {
  if (process.platform === 'win32') return t.skip('symlinks need privileges on Windows');
  const home = mkhome();
  const real = path.join(home, 'dotfiles-settings.json');
  fs.writeFileSync(real, JSON.stringify({ a: 1 }, null, 2) + '\n');
  fs.symlinkSync(real, settingsPath(home));
  const r = cli(home, ['retention', 'fix', '--confirm']);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.ok(fs.lstatSync(settingsPath(home)).isSymbolicLink());
  assert.strictEqual(JSON.parse(fs.readFileSync(real, 'utf8')).cleanupPeriodDays, 36500);
});

test('doctor: warns on cleanupPeriodDays 30 and stops after fix --confirm', async function () {
  const ctx = makeCtx();
  fs.mkdirSync(ctx.claudeDir, { recursive: true });
  fs.writeFileSync(ctx.claudeSettingsPath, JSON.stringify({ cleanupPeriodDays: 30 }, null, 2) + '\n');
  const find = (r) => r.checks.find((c) => c.name === 'chat retention');

  const bad = find(await doctor.diagnose(ctx));
  assert.strictEqual(bad.ok, 'warn');
  assert.ok(bad.detail.indexOf('deletes after 30 days') !== -1, bad.detail);
  assert.strictEqual(bad.fix, 'keyflip retention fix --confirm');

  const res = retention.fix(ctx, { confirm: true });
  assert.strictEqual(res.ok, true);
  assert.strictEqual(res.applied, true);
  assert.ok(fs.existsSync(res.backup));

  const good = find(await doctor.diagnose(ctx));
  assert.strictEqual(good.ok, true);
});

test('doctor: the retention row stays quiet when settings.json is unreadable (the settings.json row owns that)', async function () {
  const ctx = makeCtx();
  fs.mkdirSync(ctx.claudeDir, { recursive: true });
  fs.writeFileSync(ctx.claudeSettingsPath, '{ nope');
  const r = await doctor.diagnose(ctx);
  assert.strictEqual(
    r.checks.find((c) => c.name === 'chat retention'),
    undefined,
  );
});

test('fix --confirm keeps CRLF line endings and refuses a settings file that is not a JSON object', function () {
  const home = mkhome();
  fs.writeFileSync(settingsPath(home), '{\r\n  "a": 1\r\n}\r\n');
  const r = cli(home, ['retention', 'fix', '--confirm']);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(
    fs.readFileSync(settingsPath(home), 'utf8'),
    '{\r\n  "a": 1,\r\n  "cleanupPeriodDays": 36500\r\n}\r\n',
  );

  for (const body of ['[1]\n', 'null\n']) {
    const h = mkhome();
    fs.writeFileSync(settingsPath(h), body);
    const refused = cli(h, ['retention', 'fix', '--confirm']);
    assert.strictEqual(refused.status, 1, body);
    assert.strictEqual(fs.readFileSync(settingsPath(h), 'utf8'), body, 'file unchanged');
    assert.deepStrictEqual(backups(h), []);
  }
});

test('doctor: no retention row on a machine without a Claude directory', async function () {
  const ctx = makeCtx();
  assert.ok(!fs.existsSync(ctx.claudeDir));
  const r = await doctor.diagnose(ctx);
  assert.strictEqual(
    r.checks.find((c) => c.name === 'chat retention'),
    undefined,
  );
});

test('MCP: keyflip_retention is read-only, takes no arguments and has no fix action', async function () {
  const tool = _mcp.TOOLS.find((t) => t.name === 'keyflip_retention');
  assert.ok(tool, 'registered');
  assert.strictEqual(tool.annotations.readOnlyHint, true);
  assert.deepStrictEqual(tool.inputSchema.properties, {});
  assert.ok(!('confirm' in tool.inputSchema.properties) && !('action' in tool.inputSchema.properties));
  assert.ok(!_mcp.TOOLS.some((t) => /retention.*fix|retention_fix/.test(t.name)));

  const ctx = makeCtx();
  fs.mkdirSync(ctx.claudeDir, { recursive: true });
  fs.writeFileSync(ctx.claudeSettingsPath, JSON.stringify({ cleanupPeriodDays: 30 }));
  const before = sha(ctx.claudeSettingsPath);
  const out = await tool.run(ctx, {});
  assert.strictEqual(out.apps[0].summary, 'deletes after 30 days (set in ~/.claude/settings.json)');
  assert.strictEqual(sha(ctx.claudeSettingsPath), before);
});
