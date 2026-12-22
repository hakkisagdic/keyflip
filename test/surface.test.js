import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import * as surface from '../src/surface.js';
import * as clisurfaces from '../src/clisurfaces.js';
import { makeCtx } from './helpers.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(__dirname, '..', 'bin', 'keyflip.js');

function write(ctx, rel, data) {
  const abs = path.join(ctx.home, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, data);
  return abs;
}

// ---- registry shape ----
test('SURFACES covers the registered CLI/IDE tools, each with the required shape', function () {
  const ids = surface.SURFACES.map(function (s) {
    return s.id;
  }).sort();
  assert.deepStrictEqual(ids, [
    'aider',
    'amp',
    'codex',
    'command-code',
    'copilot',
    'cursor',
    'droid',
    'gemini',
    'grok',
    'hermes',
    'kilocode',
    'kimi',
    'opencode',
    'qwen',
  ]);
  surface.SURFACES.forEach(function (s) {
    assert.strictEqual(typeof s.id, 'string');
    assert.strictEqual(typeof s.label, 'string');
    assert.ok(['file', 'keychain', 'env'].indexOf(s.kind) !== -1, s.id + ' kind');
    assert.strictEqual(typeof s.detect, 'function');
    assert.strictEqual(typeof s.list, 'function');
    const switchableIds = ['command-code', 'grok', 'qwen', 'kimi', 'hermes', 'droid', 'amp', 'kilocode'];
    assert.strictEqual(s.switchable, switchableIds.indexOf(s.id) !== -1, s.id + ' switchable');
  });
  assert.match(surface.get('command-code').switchHint, /keyflip commandcode/);
});

test('new Traycer-aligned CLI surfaces detect presence without reading secrets', function () {
  const ctx = makeCtx();
  write(ctx, '.grok/settings.json', JSON.stringify({ apiKey: 'xai-SECRET' }));
  write(ctx, '.qwen/oauth_creds.json', JSON.stringify({ access_token: 'qwen-SECRET' }));
  write(ctx, '.kimi/credentials.json', JSON.stringify({ token: 'kimi-SECRET' }));
  write(ctx, '.hermes/auth.json', JSON.stringify({ token: 'hermes-SECRET' }));
  write(ctx, '.factory/auth.json', JSON.stringify({ token: 'droid-SECRET' }));
  write(ctx, '.local/share/amp/secrets.json', JSON.stringify({ apiKey: 'amp-SECRET' }));
  write(ctx, '.kilocode/config.json', JSON.stringify({ token: 'kilo-SECRET' }));

  ['grok', 'qwen', 'kimi', 'hermes', 'droid', 'amp', 'kilocode'].forEach(function (id) {
    const s = surface.detectOne(ctx, id);
    assert.strictEqual(s.present, true, id + ' present');
    assert.strictEqual(s.store.exists, true, id + ' store exists');
    assert.strictEqual(s.store.secret, true, id + ' store secret');
    assert.doesNotMatch(JSON.stringify(s), /SECRET/, id + ' never leaks secret');
  });
});

// ---- absent (pristine home): everything not detected ----
test('pristine home -> every surface present:false, no active account, not switchable', function () {
  const ctx = makeCtx();
  const all = surface.detectAll(ctx);
  assert.strictEqual(all.length, surface.SURFACES.length);
  all.forEach(function (s) {
    assert.strictEqual(s.present, false, s.id);
    assert.strictEqual(s.activeAccount, null, s.id);
    assert.deepStrictEqual(s.accounts, [], s.id);
    // Switchability is a property of the adapter, not of presence.
    assert.strictEqual(
      s.switchable,
      ['command-code', 'grok', 'qwen', 'kimi', 'hermes', 'droid', 'amp', 'kilocode'].indexOf(s.id) !== -1,
      s.id,
    );
    assert.strictEqual(s.note, 'not detected', s.id);
  });
});

test('command-code: present -> switchable note points at the CLI group', function () {
  const ctx = makeCtx();
  write(ctx, '.commandcode/auth.json', JSON.stringify({ apiKey: 'SECRET-KEY', userName: 'me' }));
  const s = surface.detectOne(ctx, 'command-code');
  assert.strictEqual(s.present, true);
  assert.strictEqual(s.switchable, true);
  assert.match(s.note, /switchable: keyflip commandcode/);
  assert.strictEqual(s.store.location, '~/.commandcode/auth.json');
  assert.strictEqual(s.store.exists, true);
  assert.doesNotMatch(JSON.stringify(s), /SECRET-KEY/);
});

// ---- gemini happy path: active account read from the NON-SECRET identity file ----
test('gemini: reads active account + old accounts from google_accounts.json', function () {
  const ctx = makeCtx();
  write(
    ctx,
    '.gemini/google_accounts.json',
    JSON.stringify({ active: 'me@gmail.com', old: ['old1@gmail.com', 'old2@gmail.com'] }),
  );
  const s = surface.detectOne(ctx, 'gemini');
  assert.strictEqual(s.present, true);
  assert.strictEqual(s.kind, 'file');
  assert.strictEqual(s.activeAccount, 'me@gmail.com');
  assert.deepStrictEqual(s.accounts, ['me@gmail.com', 'old1@gmail.com', 'old2@gmail.com']);
  assert.strictEqual(s.switchable, false);
  assert.strictEqual(s.switchVia, 'keyflip antigravity');
  assert.strictEqual(s.captures, 0);
  assert.strictEqual(s.note, 'switch with: keyflip antigravity switch <name>');
  // surface.list() mirrors detect().accounts
  assert.deepStrictEqual(surface.get('gemini').list(ctx), ['me@gmail.com', 'old1@gmail.com', 'old2@gmail.com']);
  // store reports the SECRET creds path (existence probed, contents never read)
  assert.strictEqual(s.store.kind, 'file');
  assert.strictEqual(s.store.secret, true);
  assert.strictEqual(s.store.location, '~/.gemini/oauth_creds.json');
  assert.strictEqual(s.store.exists, false); // we only wrote the identity file, not the creds file
});

test('gemini: never reads or leaks the secret oauth_creds.json', function () {
  const ctx = makeCtx();
  write(ctx, '.gemini/google_accounts.json', JSON.stringify({ active: 'me@gmail.com', old: [] }));
  write(
    ctx,
    '.gemini/oauth_creds.json',
    JSON.stringify({ access_token: 'SECRET-TOKEN-XYZ', refresh_token: 'SECRET-REFRESH' }),
  );
  const s = surface.detectOne(ctx, 'gemini');
  assert.strictEqual(s.store.exists, true); // now the creds file exists (stat sees it)…
  assert.doesNotMatch(JSON.stringify(s), /SECRET-TOKEN|SECRET-REFRESH/); // …but its contents never appear
});

test('gemini present but identity unreadable -> present, null account, switchVia note', function () {
  const ctx = makeCtx();
  write(ctx, '.gemini/settings.json', '{}'); // installed, but no google_accounts.json
  const s = surface.detectOne(ctx, 'gemini');
  assert.strictEqual(s.present, true);
  assert.strictEqual(s.activeAccount, null);
  assert.strictEqual(s.switchVia, 'keyflip antigravity');
  assert.strictEqual(s.note, 'switch with: keyflip antigravity switch <name>');
});

// ---- gemini hostile inputs: corrupt / wrong-typed / prototype-poisoning must never throw or leak ----
test('gemini: malformed identity JSON is handled safely (no throw, no active account)', function () {
  const ctx = makeCtx();
  write(ctx, '.gemini/google_accounts.json', 'not-json {{{');
  const s = surface.detectOne(ctx, 'gemini');
  assert.strictEqual(s.present, true);
  assert.strictEqual(s.activeAccount, null);
  assert.deepStrictEqual(s.accounts, []);
});

test('gemini: wrong-typed fields are rejected (active must be string, old must be array)', function () {
  const ctx = makeCtx();
  write(ctx, '.gemini/google_accounts.json', JSON.stringify({ active: 123, old: 'nope' }));
  const s = surface.detectOne(ctx, 'gemini');
  assert.strictEqual(s.activeAccount, null);
  assert.deepStrictEqual(s.accounts, []);
});

test('gemini: a __proto__ key in the identity file cannot pollute Object.prototype', function () {
  const ctx = makeCtx();
  write(ctx, '.gemini/google_accounts.json', '{"__proto__":{"polluted":"yes"},"active":"z@z.com","old":["a@a.com"]}');
  const s = surface.detectOne(ctx, 'gemini');
  assert.strictEqual(s.activeAccount, 'z@z.com');
  assert.deepStrictEqual(s.accounts, ['z@z.com', 'a@a.com']);
  assert.strictEqual({}.polluted, undefined);
  assert.strictEqual(Object.prototype.polluted, undefined);
});

test('gemini: control chars in the account are STRIPPED (no terminal-escape injection into the render/MCP result)', function () {
  const ctx = makeCtx();
  write(
    ctx,
    '.gemini/google_accounts.json',
    JSON.stringify({ active: 'me\x1b[2J\x07@gmail.com', old: ['ok\x1bx@g.com'] }),
  );
  const s = surface.detectOne(ctx, 'gemini');
  assert.strictEqual(
    /[\x00-\x1f\x7f]/.test(s.activeAccount || ''),
    false,
    'no control chars survive into the active account',
  );
  assert.strictEqual(s.activeAccount, 'me[2J@gmail.com');
  s.accounts.forEach(function (a) {
    assert.strictEqual(/[\x00-\x1f\x7f]/.test(a), false);
  });
});

// ---- opaque / secret-store surfaces: present but no identity, and secrets never read ----
test('codex: present via secret auth.json -> present, no active account, secret store', function () {
  const ctx = makeCtx();
  write(ctx, '.codex/auth.json', JSON.stringify({ OPENAI_API_KEY: 'sk-SECRET', tokens: { id_token: 'JWT-SECRET' } }));
  const s = surface.detectOne(ctx, 'codex');
  assert.strictEqual(s.present, true);
  assert.strictEqual(s.kind, 'file');
  assert.strictEqual(s.activeAccount, null); // identity is inside a secret file — never read
  assert.strictEqual(s.store.secret, true);
  assert.strictEqual(s.switchVia, 'keyflip chatgpt');
  assert.strictEqual(s.captures, 0);
  assert.strictEqual(s.note, 'switch with: keyflip chatgpt switch <name>');
  assert.doesNotMatch(JSON.stringify(s), /sk-SECRET|JWT-SECRET/);
});

test('cursor: present -> keychain kind, opaque store, no active account', function () {
  const ctx = makeCtx();
  write(ctx, '.cursor/mcp.json', '{}');
  const s = surface.detectOne(ctx, 'cursor');
  assert.strictEqual(s.present, true);
  assert.strictEqual(s.kind, 'keychain');
  assert.strictEqual(s.activeAccount, null);
  assert.strictEqual(s.store.exists, null); // opaque store: existence is unknown/not a single file
});

test('aider: env-kind surface detected from its config file', function () {
  const ctx = makeCtx();
  write(ctx, '.aider.conf.yml', 'model: gpt-4o\n');
  const s = surface.detectOne(ctx, 'aider');
  assert.strictEqual(s.present, true);
  assert.strictEqual(s.kind, 'env');
});

// ---- switch seam ----
test('switch() throws "not supported for <surface>" for a known surface', function () {
  const ctx = makeCtx();
  assert.throws(function () {
    surface.switch(ctx, 'gemini', 'me@gmail.com');
  }, /switch not supported for gemini/);
});

test('switch() throws "unknown surface" for an unregistered id', function () {
  const ctx = makeCtx();
  assert.throws(function () {
    surface.switch(ctx, 'nope', 'x');
  }, /unknown surface/);
});

test('detectOne returns null for an unknown surface id', function () {
  const ctx = makeCtx();
  assert.strictEqual(surface.detectOne(ctx, 'does-not-exist'), null);
  assert.strictEqual(surface.get('does-not-exist'), null);
  // hostile lookup keys must not resolve to inherited props
  assert.strictEqual(surface.get('__proto__'), null);
  assert.strictEqual(surface.get('constructor'), null);
});

// ---- MCP tool (read-only) ----
test('keyflip_surfaces MCP tool is read-only and returns detection with no secrets', async function () {
  const ctx = makeCtx();
  write(ctx, '.gemini/google_accounts.json', JSON.stringify({ active: 'me@gmail.com', old: [] }));
  write(ctx, '.codex/auth.json', JSON.stringify({ OPENAI_API_KEY: 'sk-SECRET' }));
  const tool = surface.mcpTools[0];
  assert.strictEqual(tool.name, 'keyflip_surfaces');
  assert.strictEqual(tool.annotations.readOnlyHint, true);
  assert.strictEqual(tool.annotations.destructiveHint, false);
  assert.match(surface.mcpTools[0].description, /Droid, Amp, and Kilo Code accounts are switched/);
  const out = await tool.run(ctx, {});
  assert.ok(Array.isArray(out.surfaces));
  const g = out.surfaces.filter(function (s) {
    return s.id === 'gemini';
  })[0];
  assert.strictEqual(g.activeAccount, 'me@gmail.com');
  assert.doesNotMatch(JSON.stringify(out), /sk-SECRET/);
});

// ---- clisurfaces adapter (grok, qwen, kimi, hermes, droid, amp, kilocode) ----
test('clisurfaces: capture, switchTo, backups, restore, remove across grok/qwen/kimi/hermes/droid/amp/kilocode', function () {
  const ctx = makeCtx();
  assert.deepStrictEqual(clisurfaces.SUPPORTED_IDS, ['grok', 'qwen', 'kimi', 'hermes', 'droid', 'amp', 'kilocode']);
  // Seed Grok account A
  write(ctx, '.grok/settings.json', JSON.stringify({ apiKey: 'xai-SECRET-A', email: 'alice@x.ai', userId: 'u-alice' }));
  const capA = clisurfaces.capture(ctx, 'grok', { name: 'alice' });
  assert.strictEqual(capA.slug, 'alice');
  assert.strictEqual(capA.meta.userName, 'alice@x.ai');
  assert.doesNotMatch(JSON.stringify(capA.meta), /xai-SECRET-A/);

  // Seed Grok account B live
  write(ctx, '.grok/settings.json', JSON.stringify({ apiKey: 'xai-SECRET-B', email: 'bob@x.ai', userId: 'u-bob' }));
  const dry = clisurfaces.switchTo(ctx, 'grok', 'alice', { dryRun: true });
  assert.strictEqual(dry.dryRun, true);
  assert.strictEqual(dry.plan.slug, 'alice');

  // Real switch to alice automatically captures outgoing bob and writes a backup
  const sw = clisurfaces.switchTo(ctx, 'grok', 'alice', {});
  assert.strictEqual(sw.slug, 'alice');
  assert.strictEqual(sw.verified, true);
  assert.ok(sw.capturedOutgoing);
  assert.ok(sw.backup);

  const st = clisurfaces.status(ctx, 'grok');
  assert.strictEqual(st.signedIn, true);
  assert.strictEqual(st.identity.userName, 'alice@x.ai');
  assert.strictEqual(st.accounts.length, 2);
  assert.doesNotMatch(JSON.stringify(st), /xai-SECRET/);

  const backups = clisurfaces.listBackups(ctx, 'grok');
  assert.strictEqual(backups.length, 1);
  const rest = clisurfaces.restoreBackup(ctx, 'grok', 1, {});
  assert.strictEqual(rest.verified, true);
  assert.strictEqual(clisurfaces.status(ctx, 'grok').identity.userName, 'bob@x.ai');

  const rem = clisurfaces.removeAccount(ctx, 'grok', 'alice', { force: true });
  assert.strictEqual(rem.removed, 'alice');
});

test('clisurfaces: droid, amp, and kilocode capture, switch between two accounts, backups, 0600 modes, and no secret leak', function () {
  const cases = [
    {
      id: 'droid',
      rel: '.factory/auth.json',
      bundle: 'auth.json',
      a: { token: 'droid-SECRET-A', email: 'alice@factory.ai', userId: 'u-droid-a' },
      b: { token: 'droid-SECRET-B', email: 'bob@factory.ai', userId: 'u-droid-b' },
    },
    {
      id: 'amp',
      rel: '.local/share/amp/secrets.json',
      bundle: 'secrets.json',
      a: { apiKey: 'amp-SECRET-A', userName: 'amp-alice', userId: 'u-amp-a' },
      b: { apiKey: 'amp-SECRET-B', userName: 'amp-bob', userId: 'u-amp-b' },
    },
    {
      id: 'kilocode',
      rel: '.kilocode/config.json',
      bundle: 'config.json',
      a: { token: 'kilo-SECRET-A', email: 'alice@kilo.dev', userId: 'u-kilo-a' },
      b: { token: 'kilo-SECRET-B', email: 'bob@kilo.dev', userId: 'u-kilo-b' },
    },
  ];
  cases.forEach(function (c) {
    const ctx = makeCtx();
    const livePath = write(ctx, c.rel, JSON.stringify(c.a));
    const capA = clisurfaces.capture(ctx, c.id, { name: 'acct-a' });
    assert.strictEqual(capA.slug, 'acct-a', c.id);
    assert.doesNotMatch(JSON.stringify(capA.meta), /SECRET/, c.id + ' meta has no secret');
    if (process.platform !== 'win32') {
      assert.strictEqual(fs.statSync(path.join(capA.dir, c.bundle)).mode & 0o777, 0o600, c.id + ' bundle mode');
      assert.strictEqual(fs.statSync(path.join(capA.dir, 'meta.json')).mode & 0o777, 0o600, c.id + ' meta mode');
    }

    write(ctx, c.rel, JSON.stringify(c.b));
    const capB = clisurfaces.capture(ctx, c.id, { name: 'acct-b' });
    assert.strictEqual(capB.slug, 'acct-b', c.id);
    assert.strictEqual(clisurfaces.status(ctx, c.id).activeAccount, 'acct-b', c.id);

    const sw = clisurfaces.switchTo(ctx, c.id, 'acct-a', {});
    assert.strictEqual(sw.switched, true, c.id);
    assert.strictEqual(sw.verified, true, c.id);
    assert.ok(sw.backup && fs.existsSync(sw.backup), c.id + ' backup kept');
    assert.strictEqual(JSON.parse(fs.readFileSync(livePath, 'utf8')).userId, c.a.userId, c.id + ' live updated');
    if (process.platform !== 'win32') {
      assert.strictEqual(fs.statSync(livePath).mode & 0o777, 0o600, c.id + ' live 0600');
      assert.strictEqual(fs.statSync(sw.backup).mode & 0o777, 0o600, c.id + ' backup 0600');
    }
    assert.ok(clisurfaces.listBackups(ctx, c.id).length >= 1, c.id + ' listBackups');

    const st = clisurfaces.status(ctx, c.id);
    assert.strictEqual(st.signedIn, true, c.id);
    assert.strictEqual(st.activeAccount, 'acct-a', c.id);
    assert.strictEqual(st.accounts.length, 2, c.id);
    assert.doesNotMatch(JSON.stringify(st), /SECRET/, c.id + ' status no secret');

    const det = surface.detectOne(ctx, c.id);
    assert.strictEqual(det.present, true, c.id);
    assert.strictEqual(det.switchable, true, c.id);
    assert.strictEqual(det.captures, 2, c.id);
    assert.match(det.note, new RegExp('switchable: keyflip ' + c.id), c.id);
    assert.doesNotMatch(JSON.stringify(det), /SECRET/, c.id + ' detect no secret');

    assert.throws(
      function () {
        surface.switch(ctx, c.id, 'acct-a');
      },
      new RegExp('keyflip ' + c.id + ' switch'),
    );
  });
});

test('clisurfaces: uninstalled droid, amp, and kilocode report not detected and refuse switch/capture clearly', function () {
  const ctx = makeCtx();
  ['droid', 'amp', 'kilocode'].forEach(function (id) {
    const det = surface.detectOne(ctx, id);
    assert.strictEqual(det.present, false, id);
    assert.strictEqual(det.note, 'not detected', id);

    const st = clisurfaces.status(ctx, id);
    assert.strictEqual(st.present, false, id);
    assert.strictEqual(st.signedIn, false, id);
    assert.strictEqual(st.activeAccount, null, id);
    assert.deepStrictEqual(st.accounts, [], id);

    assert.throws(function () {
      clisurfaces.capture(ctx, id, {});
    }, /no .* login at/);
    assert.throws(function () {
      clisurfaces.switchTo(ctx, id, 'acct-a', {});
    }, /no .* accounts saved yet/);
  });

  const env = Object.assign({}, process.env, {
    HOME: ctx.home,
    USERPROFILE: ctx.home,
    XDG_CONFIG_HOME: path.join(ctx.home, '.config'),
    KEYFLIP_CONFIG_DIR: ctx.configDir,
    APPDATA: path.join(ctx.home, 'AppData', 'Roaming'),
    KEYFLIP_VCS: 'off',
  });
  const stRes = spawnSync(process.execPath, [BIN, 'droid', 'status'], { encoding: 'utf8', env: env });
  assert.strictEqual(stRes.status, 0, stRes.stderr);
  assert.match(stRes.stdout, /signed out/);

  const swRes = spawnSync(process.execPath, [BIN, 'droid', 'switch', 'acct-a'], { encoding: 'utf8', env: env });
  assert.notStrictEqual(swRes.status, 0);
  assert.match(swRes.stderr, /no Factory Droid accounts saved yet/);
});

test('K4: gemini and codex expose switchVia, numeric capture counts, and surfaces --json includes them', function () {
  const ctx = makeCtx();
  write(ctx, '.gemini/settings.json', '{}');
  write(ctx, '.codex/auth.json', JSON.stringify({ OPENAI_API_KEY: 'sk-' + 'SECRET' }));

  // Antigravity captures: two valid dirs with meta.json, one empty dir, one active.json
  const agyBase = path.join(ctx.configDir, 'surfaces', 'antigravity');
  fs.mkdirSync(path.join(agyBase, 'a'), { recursive: true });
  fs.writeFileSync(path.join(agyBase, 'a', 'meta.json'), '{"slug":"a"}');
  fs.mkdirSync(path.join(agyBase, 'b'), { recursive: true });
  fs.writeFileSync(path.join(agyBase, 'b', 'meta.json'), '{"slug":"b"}');
  fs.mkdirSync(path.join(agyBase, 'no-meta'), { recursive: true });
  fs.writeFileSync(path.join(agyBase, 'active.json'), '{"activeSlug":"a"}');

  // Codex captures: one valid dir + .backups dir (excluded)
  const codexBase = path.join(ctx.configDir, 'surfaces', 'codex');
  fs.mkdirSync(path.join(codexBase, 'work'), { recursive: true });
  fs.writeFileSync(path.join(codexBase, 'work', 'meta.json'), '{"slug":"work"}');
  fs.mkdirSync(path.join(codexBase, '.backups', 'b1'), { recursive: true });
  fs.writeFileSync(path.join(codexBase, '.backups', 'meta.json'), '{}');

  const g = surface.detectOne(ctx, 'gemini');
  const c = surface.detectOne(ctx, 'codex');
  assert.strictEqual(g.switchVia, 'keyflip antigravity');
  assert.strictEqual(g.captures, 2);
  assert.strictEqual(c.switchVia, 'keyflip chatgpt');
  assert.strictEqual(c.captures, 1);

  const cliRes = spawnSync(process.execPath, [BIN, 'surfaces', '--json'], {
    encoding: 'utf8',
    env: Object.assign({}, process.env, {
      HOME: ctx.home,
      USERPROFILE: ctx.home,
      XDG_CONFIG_HOME: path.join(ctx.home, '.config'),
      KEYFLIP_CONFIG_DIR: ctx.configDir,
      APPDATA: path.join(ctx.home, 'AppData', 'Roaming'),
    }),
  });
  assert.strictEqual(cliRes.status, 0, cliRes.stderr);
  const parsed = JSON.parse(cliRes.stdout);
  const cliGemini = parsed.surfaces.find(function (s) {
    return s.id === 'gemini';
  });
  const cliCodex = parsed.surfaces.find(function (s) {
    return s.id === 'codex';
  });
  assert.strictEqual(cliGemini.switchVia, 'keyflip antigravity');
  assert.strictEqual(cliGemini.captures, 2);
  assert.strictEqual(cliCodex.switchVia, 'keyflip chatgpt');
  assert.strictEqual(cliCodex.captures, 1);
});

test('clisurfaces: same-millisecond switchTo backups do not overwrite each other and preserve order', function () {
  const fixedTs = '2026-01-01T00:00:00.000Z';
  const stamp = '2026-01-01T00-00-00-000Z';
  const ctx = makeCtx({
    now: function () {
      return fixedTs;
    },
  });

  write(
    ctx,
    '.grok/settings.json',
    JSON.stringify({ apiKey: 'FAKE-GROK-ALICE', email: 'alice@example.com', userId: 'u-alice' }),
  );
  clisurfaces.capture(ctx, 'grok', { name: 'alice' });
  write(
    ctx,
    '.grok/settings.json',
    JSON.stringify({ apiKey: 'FAKE-GROK-BOB', email: 'bob@example.com', userId: 'u-bob' }),
  );
  clisurfaces.capture(ctx, 'grok', { name: 'bob' });

  const fakeKeyA = 'FAKE-GROK-LIVE-1';
  const live1 = JSON.stringify({ apiKey: fakeKeyA, email: 'live1@example.com', userId: 'u-live-1' });
  write(ctx, '.grok/settings.json', live1);
  const sw1 = clisurfaces.switchTo(ctx, 'grok', 'alice', {});
  assert.strictEqual(sw1.switched, true);
  assert.ok(sw1.backup);

  const fakeKeyB = 'FAKE-GROK-LIVE-2';
  const live2 = JSON.stringify({ apiKey: fakeKeyB, email: 'live2@example.com', userId: 'u-live-2' });
  write(ctx, '.grok/settings.json', live2);
  const sw2 = clisurfaces.switchTo(ctx, 'grok', 'bob', {});
  assert.strictEqual(sw2.switched, true);
  assert.ok(sw2.backup);
  assert.notStrictEqual(sw2.backup, sw1.backup, 'same-ms backups must land on distinct files');

  const bdir = clisurfaces.backupsDir(ctx, 'grok');
  assert.strictEqual(path.basename(sw1.backup), stamp + '.settings.json');
  assert.strictEqual(path.basename(sw2.backup), stamp + '.1.settings.json');
  assert.strictEqual(fs.readFileSync(sw1.backup, 'utf8'), live1, 'first backup content intact');
  assert.strictEqual(fs.readFileSync(sw2.backup, 'utf8'), live2, 'second backup content intact');

  const listed = clisurfaces.listBackups(ctx, 'grok');
  assert.strictEqual(listed.length, 2);
  assert.strictEqual(listed[0].file, stamp + '.1.settings.json', 'newest suffixed backup sorts first');
  assert.strictEqual(listed[1].file, stamp + '.settings.json', 'unsuffixed older backup sorts second');

  // 10 more same-ms switches -> 12 total attempts; retention keeps newest 10 (.2 .. .11) and drops unsuffixed + .1.
  for (let i = 3; i <= 12; i++) {
    const target = i % 2 === 1 ? 'alice' : 'bob';
    write(
      ctx,
      '.grok/settings.json',
      JSON.stringify({ apiKey: 'FAKE-GROK-LIVE-LOOP', email: 'live' + i + '@example.com', userId: 'u-live-' + i }),
    );
    clisurfaces.switchTo(ctx, 'grok', target, {});
  }

  const remaining = fs.readdirSync(bdir).filter(function (f) {
    return f.endsWith('.settings.json');
  });
  assert.strictEqual(remaining.length, 10, 'retention caps backups at 10');
  assert.strictEqual(
    fs.existsSync(path.join(bdir, stamp + '.settings.json')),
    false,
    'oldest unsuffixed backup pruned',
  );
  assert.strictEqual(
    fs.existsSync(path.join(bdir, stamp + '.1.settings.json')),
    false,
    'second-oldest .1 backup pruned',
  );

  const afterPrune = clisurfaces.listBackups(ctx, 'grok');
  assert.strictEqual(afterPrune.length, 10);
  assert.strictEqual(afterPrune[0].file, stamp + '.11.settings.json', 'newest (.11) is first after numeric sort');
  assert.strictEqual(afterPrune[9].file, stamp + '.2.settings.json', 'oldest surviving (.2) is last');
});
