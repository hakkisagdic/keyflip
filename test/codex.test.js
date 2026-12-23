// codex.test.js — the ChatGPT/Codex surface adapter: one auth.json shared by
// ChatGPT.app and the Codex CLI. All fixtures are synthetic JWTs in a temp HOME;
// no real credential is ever read, and assertions check that no token leaks.
import test from 'node:test';
import assert from 'node:assert';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import _child_process from 'child_process';
import { fileURLToPath } from 'url';
import * as codex from '../src/codex.js';
import {
  authPath,
  accountDir,
  identityFromAuth,
  needsRefresh,
  refreshAuth,
  refreshLive,
  listCaptures,
  resolveCapture,
  capture,
  removeCapture,
  status,
  switchTo,
  pruneAuthBackups,
  listBackups,
  resolveBackup,
  restoreBackup,
  CLIENT_ID,
  TOKEN_URL,
} from '../src/codex.js';
import { tmpdir, makeCtx, assertPrivateMode } from './helpers.js';
import { writeNewBackup } from '../src/backupnames.js';
import { TOOLS } from '../src/mcp.js';
import { main as cliMain } from '../src/cli.js';
import * as _log from '../src/log.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function b64url(obj) {
  return Buffer.from(JSON.stringify(obj)).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function jwt(payload) {
  return ['e30', b64url(payload), 'sig'].join('.');
}
function authFor(email, opts) {
  opts = opts || {};
  const exp = opts.exp || Math.floor(Date.now() / 1000) + 5 * 86400;
  const id = jwt({
    email: email,
    name: 'Tester',
    exp: exp,
    'https://api.openai.com/auth': {
      chatgpt_plan_type: opts.plan || 'plus',
      chatgpt_account_id: opts.accountId || 'acct-' + email.split('@')[0],
      chatgpt_user_id: 'user-' + email.split('@')[0],
    },
  });
  const access = jwt({
    exp: exp,
    'https://api.openai.com/auth': {
      chatgpt_plan_type: opts.plan || 'plus',
      chatgpt_account_id: opts.accountId || 'acct-' + email.split('@')[0],
      chatgpt_user_id: 'user-' + email.split('@')[0],
    },
  });
  return {
    auth_mode: 'chatgpt',
    OPENAI_API_KEY: null,
    tokens: {
      id_token: id,
      access_token: access,
      refresh_token: opts.refresh || 'rt-' + email.split('@')[0],
      account_id: opts.accountId || 'acct-' + email.split('@')[0],
    },
    last_refresh: opts.lastRefresh || '2026-01-01T00:00:00.000Z',
  };
}
function setup() {
  const ctx = makeCtx({ platform: 'darwin' });
  ctx.codexHome = path.join(ctx.home, '.codex');
  fs.mkdirSync(ctx.codexHome, { recursive: true });
  return ctx;
}
function writeLive(ctx, auth) {
  const p = authPath(ctx);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(auth, null, 2), { mode: 0o600 });
  return p;
}
function writeCapture(ctx, slug, auth) {
  const dir = accountDir(ctx, slug);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'auth.json'), JSON.stringify(auth, null, 2), { mode: 0o600 });
  fs.writeFileSync(
    path.join(dir, 'meta.json'),
    JSON.stringify({ schemaVersion: 1, tool: 'codex', slug: slug, email: '' }),
  );
}
function sha256(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

test('identityFromAuth reads e-mail, plan and expiry without exposing tokens', function () {
  const auth = authFor('a@example.com', { plan: 'prolite' });
  const id = identityFromAuth(auth);
  assert.strictEqual(id.email, 'a@example.com');
  assert.strictEqual(id.plan, 'prolite');
  assert.strictEqual(id.authMode, 'chatgpt');
  assert.ok(id.expiresAt);
  assert.strictEqual(id.hasRefreshToken, true);
  const json = JSON.stringify(id);
  assert.ok(!json.includes(auth.tokens.access_token), 'no access token');
  assert.ok(!json.includes(auth.tokens.refresh_token), 'no refresh token');
  assert.ok(!json.includes(auth.tokens.id_token), 'no id token');
});

test('status reports the live identity, expiry and saved captures', function () {
  const ctx = setup();
  writeLive(ctx, authFor('live@example.com'));
  const st = status(ctx, { running: [] });
  assert.strictEqual(st.signedIn, true);
  assert.strictEqual(st.live.email, 'live@example.com');
  assert.strictEqual(st.live.hasRefreshToken, true);
  assert.deepStrictEqual(st.running, []);
  assert.ok(!JSON.stringify(st).includes('rt-live'), 'status never carries a refresh token');
});

test('capture stores the raw auth.json 0600 and a secret-free meta.json', function () {
  const ctx = setup();
  const live = authFor('a@example.com');
  writeLive(ctx, live);
  const r = capture(ctx, {});
  assert.strictEqual(r.slug, 'a');
  assert.strictEqual(r.email, 'a@example.com');
  const file = path.join(accountDir(ctx, 'a'), 'auth.json');
  assertPrivateMode(file);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')), live);
  const metaText = fs.readFileSync(path.join(accountDir(ctx, 'a'), 'meta.json'), 'utf8');
  assert.ok(!/rt-a|access_token|id_token|refresh_token/.test(metaText), 'meta.json holds no secret');
  assertPrivateMode(path.join(accountDir(ctx, 'a'), 'meta.json'), 'meta.json is still a private file');
});

test('capturing the same account again reuses its slug instead of forking it', function () {
  const ctx = setup();
  writeLive(ctx, authFor('a@example.com'));
  capture(ctx, {});
  writeLive(ctx, authFor('a@example.com', { refresh: 'rt-rotated' }));
  const r = capture(ctx, {});
  assert.strictEqual(r.slug, 'a');
  assert.strictEqual(listCaptures(ctx).length, 1);
});

test('a legacy capture without meta.json is still listed and resolvable by e-mail', function () {
  const ctx = setup();
  const dir = accountDir(ctx, 'legacy');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'auth.json'), JSON.stringify(authFor('legacy@example.com')), { mode: 0o600 });
  const list = listCaptures(ctx);
  assert.strictEqual(list.length, 1);
  assert.strictEqual(list[0].email, 'legacy@example.com');
  assert.strictEqual(resolveCapture(ctx, 'legacy@example.com'), 'legacy');
  assert.strictEqual(resolveCapture(ctx, 1), 'legacy');
});

test('switchTo --dry-run plans without writing, backing up or calling fetch', async function () {
  const ctx = setup();
  writeLive(ctx, authFor('live@example.com', { refresh: 'FAKE-REFRESH-DRY-LIVE' }));
  writeCapture(ctx, 'a', authFor('a@example.com', { refresh: 'FAKE-REFRESH-DRY-TARGET' }));
  const before = fs.readFileSync(authPath(ctx), 'utf8');
  let fetched = 0;
  const r = await switchTo(ctx, 'a', {
    dryRun: true,
    running: [],
    fetch: async function () {
      fetched += 1;
      throw new Error('dry-run must not call fetch');
    },
  });
  assert.strictEqual(r.dryRun, true);
  assert.strictEqual(r.plan.target, 'a');
  assert.strictEqual(fetched, 0);
  assert.strictEqual(fs.readFileSync(authPath(ctx), 'utf8'), before);
  assert.ok(!fs.existsSync(path.join(ctx.configDir, 'backups')));
});

test('switchTo refuses while ChatGPT/Codex is running unless forced', async function () {
  const ctx = setup();
  writeLive(ctx, authFor('live@example.com'));
  writeCapture(ctx, 'a', authFor('a@example.com'));
  await assert.rejects(async function () {
    await switchTo(ctx, 'a', {
      running: ['ChatGPT'],
      fetch: async function () {
        throw new Error('must not call fetch while running');
      },
    });
  }, /quit ChatGPT/);
});

test('switchTo writes the stored login, verifies via refresh, backs up the outgoing one and captures it', async function () {
  const ctx = setup();
  const outgoing = authFor('live@example.com', { refresh: 'FAKE-REFRESH-LIVE-ORIG' });
  writeLive(ctx, outgoing);
  const incoming = authFor('a@example.com', { refresh: 'FAKE-REFRESH-A-ORIG' });
  writeCapture(ctx, 'a', incoming);
  const rotatedAccess = jwt({ exp: Math.floor(new Date('2027-02-01T00:00:00Z').getTime() / 1000) });
  let calls = 0;
  const fetch = async function () {
    calls += 1;
    return {
      ok: true,
      status: 200,
      json: async function () {
        return { access_token: rotatedAccess, refresh_token: 'FAKE-REFRESH-A-ROTATED' };
      },
    };
  };
  const r = await switchTo(ctx, 'a', { running: [], force: true, fetch: fetch });
  assert.strictEqual(calls, 1);
  assert.strictEqual(r.verified, 'refresh');
  assert.strictEqual(r.email, 'a@example.com');
  const liveAfter = JSON.parse(fs.readFileSync(authPath(ctx), 'utf8'));
  assert.strictEqual(liveAfter.tokens.access_token, rotatedAccess);
  assert.strictEqual(liveAfter.tokens.refresh_token, 'FAKE-REFRESH-A-ROTATED');
  assertPrivateMode(authPath(ctx), 'live auth.json is 0600');
  const capAfter = JSON.parse(fs.readFileSync(path.join(accountDir(ctx, 'a'), 'auth.json'), 'utf8'));
  assert.strictEqual(capAfter.tokens.refresh_token, 'FAKE-REFRESH-A-ROTATED');
  assertPrivateMode(path.join(accountDir(ctx, 'a'), 'auth.json'), 'capture auth.json is 0600');
  assert.ok(r.backup && fs.existsSync(r.backup), 'outgoing auth.json backed up');
  assertPrivateMode(r.backup, 'backup is 0600');
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(r.backup, 'utf8')), outgoing);
  assert.strictEqual(r.capturedOutgoing, 'live');
  assert.deepStrictEqual(
    JSON.parse(fs.readFileSync(path.join(accountDir(ctx, 'live'), 'auth.json'), 'utf8')),
    outgoing,
  );
});

test('switchTo refreshes a custom-named capture when the outgoing login rotates', async function () {
  const ctx = setup();
  writeLive(ctx, authFor('e1@example.com', { refresh: 'FAKE-REFRESH-E1-INITIAL' }));
  capture(ctx, { name: 'work' });
  writeLive(ctx, authFor('e1@example.com', { refresh: 'FAKE-REFRESH-E1-ROTATED' }));
  const rotatedHash = sha256(fs.readFileSync(authPath(ctx)));
  const staleHash = sha256(fs.readFileSync(path.join(accountDir(ctx, 'work'), 'auth.json')));
  assert.notStrictEqual(rotatedHash, staleHash);
  writeCapture(ctx, 'other', authFor('other@example.com', { refresh: 'FAKE-REFRESH-OTHER-INITIAL' }));

  const seenTokens = [];
  const nextAccess = jwt({ exp: Math.floor(new Date('2027-03-01T00:00:00Z').getTime() / 1000) });
  const fetch = async function (_url, init) {
    const rt = new URLSearchParams(init.body).get('refresh_token');
    seenTokens.push(rt);
    return {
      ok: true,
      status: 200,
      json: async function () {
        return {
          access_token: nextAccess,
          refresh_token:
            rt === 'FAKE-REFRESH-OTHER-INITIAL' ? 'FAKE-REFRESH-OTHER-ROTATED' : 'FAKE-REFRESH-E1-ROTATED-2',
        };
      },
    };
  };

  const away = await switchTo(ctx, 'other', { running: [], force: true, fetch: fetch });
  assert.strictEqual(away.slug, 'other');
  assert.strictEqual(away.verified, 'refresh');
  assert.strictEqual(away.capturedOutgoing, 'work');
  assert.ok(away.backup && fs.existsSync(away.backup));
  assert.strictEqual(sha256(fs.readFileSync(away.backup)), rotatedHash);
  const e1 = listCaptures(ctx).filter(function (a) {
    return a.email === 'e1@example.com';
  });
  assert.strictEqual(e1.length, 1);
  assert.strictEqual(e1[0].slug, 'work');
  assert.strictEqual(sha256(fs.readFileSync(path.join(accountDir(ctx, 'work'), 'auth.json'))), rotatedHash);

  const back = await switchTo(ctx, 'work', { running: [], force: true, fetch: fetch });
  assert.strictEqual(back.slug, 'work');
  assert.strictEqual(back.verified, 'refresh');
  assert.deepStrictEqual(seenTokens, ['FAKE-REFRESH-OTHER-INITIAL', 'FAKE-REFRESH-E1-ROTATED']);
  assert.strictEqual(
    JSON.parse(fs.readFileSync(authPath(ctx), 'utf8')).tokens.refresh_token,
    'FAKE-REFRESH-E1-ROTATED-2',
  );
  assert.strictEqual(
    JSON.parse(fs.readFileSync(path.join(accountDir(ctx, 'work'), 'auth.json'), 'utf8')).tokens.refresh_token,
    'FAKE-REFRESH-E1-ROTATED-2',
  );
});

test('two different e-mails that share a slug base still get a -2 suffix', function () {
  const ctx = setup();
  writeLive(ctx, authFor('ada@one.example'));
  assert.strictEqual(capture(ctx, {}).slug, 'ada');
  writeLive(ctx, authFor('ada@two.example'));
  assert.strictEqual(capture(ctx, {}).slug, 'ada-2');
  const slugs = listCaptures(ctx)
    .map(function (a) {
      return a.slug;
    })
    .sort();
  assert.deepStrictEqual(slugs, ['ada', 'ada-2']);
  const emails = listCaptures(ctx)
    .map(function (a) {
      return a.email;
    })
    .sort();
  assert.deepStrictEqual(emails, ['ada@one.example', 'ada@two.example']);
});

test('an explicit capture name does not reuse a custom slug for the same e-mail', function () {
  const ctx = setup();
  writeLive(ctx, authFor('e1@example.com'));
  assert.strictEqual(capture(ctx, { name: 'work' }).slug, 'work');
  const again = capture(ctx, { name: 'x' });
  assert.strictEqual(again.slug, 'x');
  const rows = listCaptures(ctx);
  assert.deepStrictEqual(
    rows.map(function (a) {
      return a.slug;
    }),
    ['work', 'x'],
  );
  assert.ok(
    rows.every(function (a) {
      return a.email === 'e1@example.com';
    }),
  );
});

test('auth backups list by identity and restore reversibly, never under a running app', function () {
  const ctx = setup();
  const dir = path.join(ctx.configDir, 'backups');
  fs.mkdirSync(dir, { recursive: true });
  const old = authFor('old@example.com', { plan: 'prolite' });
  const newer = authFor('newer@example.com');
  fs.writeFileSync(path.join(dir, 'codex-auth-20260101T000000.json'), JSON.stringify(old), { mode: 0o600 });
  fs.writeFileSync(path.join(dir, 'codex-auth-20260202T000000.json'), JSON.stringify(newer), { mode: 0o600 });

  const rows = listBackups(ctx);
  assert.deepStrictEqual(
    rows.map((r) => r.email),
    ['newer@example.com', 'old@example.com'],
  );
  assert.strictEqual(rows[0].plan, 'plus');
  assert.strictEqual(rows[1].plan, 'prolite');
  assert.ok(rows.every((r) => r.valid));
  assert.strictEqual(resolveBackup(ctx, '1').email, 'newer@example.com');
  assert.strictEqual(resolveBackup(ctx, 'codex-auth-20260101').email, 'old@example.com');
  assert.strictEqual(resolveBackup(ctx, 'nope'), null);

  const current = authFor('current@example.com');
  writeLive(ctx, current);
  const planned = restoreBackup(ctx, '1', { dryRun: true, running: [] });
  assert.strictEqual(planned.ok, true);
  assert.strictEqual(planned.plan.email, 'newer@example.com');
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(authPath(ctx), 'utf8')), current, 'dry run wrote nothing');

  const refused = restoreBackup(ctx, '1', { running: ['ChatGPT'] });
  assert.strictEqual(refused.ok, false);
  assert.strictEqual(refused.reason, 'running');
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(authPath(ctx), 'utf8')), current, 'refusal wrote nothing');

  const r = restoreBackup(ctx, '1', { running: [] });
  assert.strictEqual(r.ok, true);
  assert.strictEqual(r.email, 'newer@example.com');
  assert.strictEqual(r.verified, true);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(authPath(ctx), 'utf8')), newer);
  assertPrivateMode(authPath(ctx), 'restored live auth is 0600');
  assert.ok(r.previous && fs.existsSync(r.previous), 'the replaced login was backed up first');
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(r.previous, 'utf8')), current);
});

test('needsRefresh compares the access-token expiry against a threshold', function () {
  const now = '2026-01-01T00:00:00.000Z';
  const fresh = authFor('a@example.com', { exp: Math.floor(new Date('2026-01-10T00:00:00Z').getTime() / 1000) });
  assert.strictEqual(needsRefresh(fresh, { now: now }).needs, false);
  const soon = authFor('a@example.com', { exp: Math.floor(new Date('2026-01-01T02:00:00Z').getTime() / 1000) });
  const due = needsRefresh(soon, { now: now });
  assert.strictEqual(due.needs, true);
  assert.strictEqual(due.reason, 'expiring');
  const gone = authFor('a@example.com', { exp: Math.floor(new Date('2025-12-31T00:00:00Z').getTime() / 1000) });
  assert.strictEqual(needsRefresh(gone, { now: now }).reason, 'expired');
  const apiKey = { auth_mode: 'apikey', OPENAI_API_KEY: 'sk-test', tokens: null };
  assert.strictEqual(needsRefresh(apiKey, { now: now }).needs, false);
});

test('refreshAuth posts the documented grant and writes the rotated tokens', async function () {
  const ctx = setup();
  const before = authFor('a@example.com', { refresh: 'rt-old' });
  const p = writeLive(ctx, before);
  const nextAccess = jwt({ exp: Math.floor(new Date('2026-02-01T00:00:00Z').getTime() / 1000) });
  const nextId = jwt({ email: 'a@example.com' });
  let seen = null;
  const fetch = async function (url, init) {
    seen = { url: url, init: init };
    return {
      ok: true,
      status: 200,
      json: async function () {
        return { access_token: nextAccess, refresh_token: 'rt-new', id_token: nextId };
      },
    };
  };
  const r = await refreshAuth({ authPath: p, fetch: fetch, now: '2026-01-01T00:00:00.000Z' });
  assert.strictEqual(seen.url, TOKEN_URL);
  const body = new URLSearchParams(seen.init.body);
  assert.strictEqual(body.get('grant_type'), 'refresh_token');
  assert.strictEqual(body.get('refresh_token'), 'rt-old');
  assert.strictEqual(body.get('client_id'), CLIENT_ID);
  assert.strictEqual(seen.init.method, 'POST');
  const written = JSON.parse(fs.readFileSync(p, 'utf8'));
  assert.strictEqual(written.tokens.access_token, nextAccess);
  assert.strictEqual(written.tokens.refresh_token, 'rt-new');
  assert.strictEqual(written.last_refresh, '2026-01-01T00:00:00.000Z');
  assert.strictEqual(r.previousRefreshToken, 'rt-old');
  assertPrivateMode(p);
});

test('refreshAuth leaves the file untouched when the server rejects the grant', async function () {
  const ctx = setup();
  const p = writeLive(ctx, authFor('a@example.com'));
  const before = fs.readFileSync(p, 'utf8');
  const fetch = async function () {
    return {
      ok: false,
      status: 400,
      json: async function () {
        return { error: 'invalid_grant', error_description: 'refresh token revoked' };
      },
    };
  };
  await assert.rejects(function () {
    return refreshAuth({ authPath: p, fetch: fetch });
  }, /HTTP 400.*invalid_grant/);
  assert.strictEqual(fs.readFileSync(p, 'utf8'), before);
});

test('refreshLive skips a fresh token without calling the network', async function () {
  const ctx = setup();
  writeLive(ctx, authFor('a@example.com'));
  let called = false;
  const r = await refreshLive(ctx, {
    running: [],
    now: '2026-01-01T00:00:00.000Z',
    fetch: async function () {
      called = true;
      throw new Error('must not be called');
    },
  });
  assert.strictEqual(r.skipped, 'not-due');
  assert.strictEqual(called, false);
});

test('refreshLive never rotates under a running ChatGPT/Codex', async function () {
  const ctx = setup();
  writeLive(ctx, authFor('a@example.com', { exp: Math.floor(new Date('2026-01-01T01:00:00Z').getTime() / 1000) }));
  let called = false;
  const r = await refreshLive(ctx, {
    running: ['ChatGPT'],
    now: '2026-01-01T00:00:00.000Z',
    fetch: async function () {
      called = true;
      throw new Error('must not be called');
    },
  });
  assert.strictEqual(r.skipped, 'running');
  assert.strictEqual(called, false);
});

test('refreshLive rotates the live file and updates only the matching capture lineage', async function () {
  const ctx = setup();
  const expSoon = Math.floor(new Date('2026-01-01T01:00:00Z').getTime() / 1000);
  const live = authFor('a@example.com', { exp: expSoon, refresh: 'rt-shared' });
  writeLive(ctx, live);
  writeCapture(ctx, 'a', authFor('a@example.com', { exp: expSoon, refresh: 'rt-shared' }));
  writeCapture(ctx, 'b', authFor('b@example.com', { exp: expSoon, refresh: 'rt-other' }));
  const nextAccess = jwt({ exp: Math.floor(new Date('2026-02-01T00:00:00Z').getTime() / 1000) });
  const fetch = async function () {
    return {
      ok: true,
      status: 200,
      json: async function () {
        return { access_token: nextAccess, refresh_token: 'rt-shared-2' };
      },
    };
  };
  const r = await refreshLive(ctx, { running: [], now: '2026-01-01T00:00:00.000Z', fetch: fetch });
  assert.strictEqual(r.refreshed, true);
  assert.deepStrictEqual(r.updatedCaptures, ['a']);
  const liveAfter = JSON.parse(fs.readFileSync(authPath(ctx), 'utf8'));
  assert.strictEqual(liveAfter.tokens.refresh_token, 'rt-shared-2');
  const aAfter = JSON.parse(fs.readFileSync(path.join(accountDir(ctx, 'a'), 'auth.json'), 'utf8'));
  assert.strictEqual(aAfter.tokens.refresh_token, 'rt-shared-2');
  const bAfter = JSON.parse(fs.readFileSync(path.join(accountDir(ctx, 'b'), 'auth.json'), 'utf8'));
  assert.strictEqual(bAfter.tokens.refresh_token, 'rt-other');
});

test('removeCapture deletes only the saved copy', function () {
  const ctx = setup();
  writeCapture(ctx, 'a', authFor('a@example.com'));
  const r = removeCapture(ctx, 'a');
  assert.strictEqual(r.removed, 'a');
  assert.ok(!fs.existsSync(accountDir(ctx, 'a')));
});

// ---- MCP wiring ---------------------------------------------------------------------------

function mcpTool(name) {
  return TOOLS.filter(function (t) {
    return t.name === name;
  })[0];
}

test('MCP: keyflip_chatgpt* tools are mounted, read-only status works, writes gate on confirm', async function () {
  const statusTool = mcpTool('keyflip_chatgpt');
  assert.ok(statusTool, 'keyflip_chatgpt exists');
  assert.strictEqual(statusTool.annotations.readOnlyHint, true);
  const ctx = setup();
  writeLive(ctx, authFor('a@example.com'));
  const st = await statusTool.run(ctx, {});
  assert.strictEqual(st.tool, 'codex');
  assert.strictEqual(st.live.email, 'a@example.com');
  assert.ok(!JSON.stringify(st).includes('rt-a'), 'MCP status never returns a token');

  const cap = mcpTool('keyflip_chatgpt_capture');
  const sw = mcpTool('keyflip_chatgpt_switch');
  const rf = mcpTool('keyflip_chatgpt_refresh');
  assert.ok(cap && sw && rf, 'capture/switch/refresh are mounted');
  await assert.rejects(function () {
    return cap.run(ctx, {});
  }, /confirmation required/);
  await assert.rejects(function () {
    return sw.run(ctx, { account: 'a' });
  }, /confirmation required/);
  await assert.rejects(function () {
    return rf.run(ctx, {});
  }, /confirmation required/);

  const bk = mcpTool('keyflip_chatgpt_backups');
  const rs = mcpTool('keyflip_chatgpt_restore');
  assert.ok(bk && rs, 'backups/restore are mounted');
  assert.strictEqual(bk.annotations.readOnlyHint, true);
  assert.strictEqual(rs.annotations.readOnlyHint, false);
  assert.deepStrictEqual((await bk.run(ctx, {})).backups, []);
  await assert.rejects(function () {
    return rs.run(ctx, { backup: '1' });
  }, /confirmation required/);
});

// ---- CLI wiring ---------------------------------------------------------------------------

const BIN = path.join(__dirname, '..', 'bin', 'keyflip.js');
function runCli(home, args) {
  return _child_process.spawnSync(process.execPath, [BIN].concat(args), {
    encoding: 'utf8',
    env: Object.assign({}, process.env, {
      HOME: home,
      USERPROFILE: home,
      XDG_CONFIG_HOME: path.join(home, '.config'),
      APPDATA: path.join(home, 'AppData', 'Roaming'),
      KEYFLIP_CONFIG_DIR: path.join(home, 'kfcfg'),
      CODEX_HOME: path.join(home, '.codex'),
    }),
  });
}

test('chatgpt/codex are recognized CLI commands with an empty, secret-free status', function () {
  const home = tmpdir();
  for (const name of ['chatgpt', 'codex']) {
    const r = runCli(home, [name, 'status', '--json']);
    assert.ok(!/unknown command/i.test(r.stdout + r.stderr), name + ' should be dispatched');
    const line = r.stdout.trim().split('\n').filter(Boolean).pop();
    const obj = JSON.parse(line);
    assert.strictEqual(obj.surface, 'codex');
    assert.strictEqual(obj.signedIn, false);
    assert.deepStrictEqual(obj.accounts, []);
  }
  const l = runCli(home, ['chatgpt', 'list', '--json']);
  assert.deepStrictEqual(JSON.parse(l.stdout.trim().split('\n').pop()).accounts, []);
});

test('pruneAuthBackups keeps newest 3 old backups, moves older ones to Trash, and lets young extras wait', function () {
  const DAY = 24 * 60 * 60 * 1000;
  const nowMs = Date.parse('2026-12-10T12:00:00.000Z');
  const ctx = makeCtx({ platform: 'darwin', nowMs: nowMs });
  const bdir = path.join(ctx.configDir, 'backups');
  fs.mkdirSync(bdir, { recursive: true });
  for (let i = 1; i <= 5; i++) {
    const p = path.join(bdir, 'codex-auth-2026010' + i + 'T000000.json');
    fs.writeFileSync(p, JSON.stringify(authFor('a' + i + '@example.com')), { mode: 0o600 });
    const mt = new Date(nowMs - (15 - i) * DAY);
    fs.utimesSync(p, mt, mt);
  }
  assert.strictEqual(pruneAuthBackups(ctx), 2);
  assert.strictEqual(listBackups(ctx).length, 3);
  assert.strictEqual(fs.readdirSync(path.join(ctx.home, '.Trash')).length, 2);

  // Three recent kept backups (< 7d) plus two young extras (2 days old) stay waiting.
  listBackups(ctx).forEach(function (b) {
    const mt = new Date(nowMs - 1 * DAY);
    fs.utimesSync(b.path, mt, mt);
  });
  for (let j = 6; j <= 7; j++) {
    const p = path.join(bdir, 'codex-auth-2026120' + j + 'T000000.json');
    fs.writeFileSync(p, JSON.stringify(authFor('a' + j + '@example.com')), { mode: 0o600 });
    const mt = new Date(nowMs - 2 * DAY);
    fs.utimesSync(p, mt, mt);
  }
  assert.strictEqual(pruneAuthBackups(ctx), 0);
  assert.strictEqual(listBackups(ctx).length, 5);
});

// ---- FAB-5760: verified switchTo with refresh, rollback, refusal marking and callers ------

test('switchTo captures outgoing login into the same account only and never overwrites another account with the same e-mail', async function () {
  const ctx = setup();
  writeLive(ctx, authFor('shared@example.com', { accountId: 'acct-org-1', refresh: 'FAKE-REFRESH-ORG-ONE-OLD' }));
  capture(ctx, { name: 'org-one' });
  writeLive(ctx, authFor('shared@example.com', { accountId: 'acct-org-2', refresh: 'FAKE-REFRESH-ORG-TWO' }));
  capture(ctx, { name: 'org-two' });
  const orgTwoBefore = fs.readFileSync(path.join(accountDir(ctx, 'org-two'), 'auth.json'));

  // Live is org-one with a newly rotated token; switching to target must update org-one only.
  writeLive(ctx, authFor('shared@example.com', { accountId: 'acct-org-1', refresh: 'FAKE-REFRESH-ORG-ONE-LIVE' }));
  writeCapture(ctx, 'target', authFor('target@example.com', { refresh: 'FAKE-REFRESH-TARGET-IN' }));
  const nextAccess = jwt({ exp: Math.floor(new Date('2027-04-01T00:00:00Z').getTime() / 1000) });
  const okFetch = async function () {
    return {
      ok: true,
      status: 200,
      json: async function () {
        return { access_token: nextAccess, refresh_token: 'FAKE-REFRESH-TARGET-OUT' };
      },
    };
  };

  const r1 = await switchTo(ctx, 'target', { running: [], fetch: okFetch });
  assert.strictEqual(r1.verified, 'refresh');
  assert.strictEqual(r1.capturedOutgoing, 'org-one');
  assert.strictEqual(
    JSON.parse(fs.readFileSync(path.join(accountDir(ctx, 'org-one'), 'auth.json'), 'utf8')).tokens.refresh_token,
    'FAKE-REFRESH-ORG-ONE-LIVE',
  );
  assert.strictEqual(
    Buffer.compare(fs.readFileSync(path.join(accountDir(ctx, 'org-two'), 'auth.json')), orgTwoBefore),
    0,
    'other account with same e-mail must never be overwritten',
  );

  // Live is a third account with the same e-mail and a distinct accountId: must create a new slug.
  const orgOneBefore = fs.readFileSync(path.join(accountDir(ctx, 'org-one'), 'auth.json'));
  writeLive(ctx, authFor('shared@example.com', { accountId: 'acct-org-3', refresh: 'FAKE-REFRESH-ORG-THREE' }));
  const r2 = await switchTo(ctx, 'target', { running: [], fetch: okFetch });
  assert.strictEqual(r2.verified, 'refresh');
  assert.ok(r2.capturedOutgoing && r2.capturedOutgoing !== 'org-one' && r2.capturedOutgoing !== 'org-two');
  assert.strictEqual(
    Buffer.compare(fs.readFileSync(path.join(accountDir(ctx, 'org-one'), 'auth.json')), orgOneBefore),
    0,
  );
  assert.strictEqual(
    Buffer.compare(fs.readFileSync(path.join(accountDir(ctx, 'org-two'), 'auth.json')), orgTwoBefore),
    0,
  );
});

test('switchTo verifies via refreshAuth, updates live and capture atomically (0600), clears refusal and leaks no secret', async function () {
  const ctx = setup();
  _log.init(ctx.configDir, false);
  const outgoing = authFor('live@example.com', { refresh: 'FAKE-REFRESH-LIVE-SECRET' });
  writeLive(ctx, outgoing);
  const incoming = authFor('target@example.com', { refresh: 'FAKE-REFRESH-TARGET-OLD' });
  writeCapture(ctx, 'target', incoming);
  // Pre-mark capture refused so we verify a successful refresh clears it.
  fs.writeFileSync(
    path.join(accountDir(ctx, 'target'), 'meta.json'),
    JSON.stringify({
      schemaVersion: 1,
      tool: 'codex',
      slug: 'target',
      email: 'target@example.com',
      refused: true,
      refusedAt: '2026-01-01T00:00:00.000Z',
      refusedReason: 'HTTP 401',
    }),
    { mode: 0o600 },
  );

  const rotatedAccess = jwt({ exp: Math.floor(new Date('2027-05-01T00:00:00Z').getTime() / 1000) });
  const rotatedId = jwt({ email: 'target@example.com', name: 'Tester' });
  let seen = null;
  let backupExistedDuringFetch = false;
  const fetch = async function (url, init) {
    seen = { url: url, init: init };
    const backupsDir = path.join(ctx.configDir, 'backups');
    if (fs.existsSync(backupsDir)) {
      const files = fs.readdirSync(backupsDir).filter((n) => /^codex-auth-.*\.json$/.test(n));
      backupExistedDuringFetch = files.length === 1;
    }
    return {
      ok: true,
      status: 200,
      json: async function () {
        return {
          access_token: rotatedAccess,
          refresh_token: 'FAKE-REFRESH-TARGET-NEW',
          id_token: rotatedId,
        };
      },
    };
  };

  const r = await switchTo(ctx, 'target', {
    running: [],
    fetch: fetch,
    now: '2026-12-20T12:00:00.000Z',
  });
  assert.strictEqual(backupExistedDuringFetch, true, 'backup must exist before refresh verification runs');
  assert.strictEqual(seen.url, TOKEN_URL);
  const form = new URLSearchParams(seen.init.body);
  assert.strictEqual(form.get('grant_type'), 'refresh_token');
  assert.strictEqual(form.get('refresh_token'), 'FAKE-REFRESH-TARGET-OLD');
  assert.strictEqual(form.get('client_id'), CLIENT_ID);
  assert.strictEqual(r.verified, 'refresh');

  const liveBytes = fs.readFileSync(authPath(ctx));
  const capBytes = fs.readFileSync(path.join(accountDir(ctx, 'target'), 'auth.json'));
  assert.strictEqual(Buffer.compare(liveBytes, capBytes), 0, 'live and capture hold identical rotated auth.json');
  assertPrivateMode(authPath(ctx), 'live auth.json mode 0600');
  assertPrivateMode(path.join(accountDir(ctx, 'target'), 'auth.json'), 'capture auth.json mode 0600');
  const parsed = JSON.parse(liveBytes.toString('utf8'));
  assert.strictEqual(parsed.tokens.refresh_token, 'FAKE-REFRESH-TARGET-NEW');
  assert.strictEqual(parsed.tokens.access_token, rotatedAccess);

  const meta = JSON.parse(fs.readFileSync(path.join(accountDir(ctx, 'target'), 'meta.json'), 'utf8'));
  assert.notStrictEqual(meta.refused, true, 'successful refresh clears refused mark');

  const logFile = path.join(ctx.configDir, 'logs', 'keyflip.log');
  const logText = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '';
  const exposed = JSON.stringify(r) + '\n' + JSON.stringify(meta) + '\n' + logText;
  for (const secret of [
    'FAKE-REFRESH-LIVE-SECRET',
    'FAKE-REFRESH-TARGET-OLD',
    'FAKE-REFRESH-TARGET-NEW',
    rotatedAccess,
    rotatedId,
    incoming.tokens.access_token,
    sha256(Buffer.from('FAKE-REFRESH-TARGET-NEW')),
    sha256(Buffer.from('FAKE-REFRESH-TARGET-OLD')),
  ]) {
    assert.ok(!exposed.includes(secret), 'no token or hash may appear in result, meta or logs');
  }
});

test('switchTo rolls back byte-for-byte (or stays absent) and marks capture refused on 400/401', async function () {
  for (const [statusCode, body] of [
    [400, { error: 'invalid_grant', error_description: 'refresh token reused' }],
    [401, { error: 'invalid_token', error_description: 'token revoked' }],
  ]) {
    const ctx = setup();
    _log.init(ctx.configDir, false);
    const liveAuth = authFor('live@example.com', { refresh: 'FAKE-REFRESH-PREV-LIVE' });
    // Custom trailing formatting to assert strict byte-for-byte restore.
    const liveRaw = Buffer.from(JSON.stringify(liveAuth, null, 4) + '   \n\n', 'utf8');
    fs.writeFileSync(authPath(ctx), liveRaw, { mode: 0o600 });

    const staleAuth = authFor('stale@example.com', { refresh: 'FAKE-REFRESH-REVOKED-COPY' });
    writeCapture(ctx, 'stale', staleAuth);
    const staleRawBefore = fs.readFileSync(path.join(accountDir(ctx, 'stale'), 'auth.json'));

    const fetch = async function () {
      return {
        ok: false,
        status: statusCode,
        json: async function () {
          return body;
        },
      };
    };

    let caught = null;
    try {
      await switchTo(ctx, 'stale', { running: [], fetch: fetch, now: '2026-12-20T12:00:00.000Z' });
    } catch (e) {
      caught = e;
    }
    assert.ok(caught, 'must throw on HTTP ' + statusCode);
    assert.strictEqual(caught.code, 'CODEX_SWITCH_REFUSED');
    assert.match(caught.message, /new sign-in/i);
    assert.match(caught.message, /keyflip chatgpt backups restore codex-auth-/);
    assert.ok(!caught.message.includes('FAKE-REFRESH-REVOKED-COPY'));
    assert.ok(!caught.message.includes('FAKE-REFRESH-PREV-LIVE'));
    assert.ok(!caught.message.includes(sha256(Buffer.from('FAKE-REFRESH-REVOKED-COPY'))));

    assert.strictEqual(Buffer.compare(fs.readFileSync(authPath(ctx)), liveRaw), 0, 'live file restored byte-for-byte');
    assertPrivateMode(authPath(ctx), 'restored live file is 0600');
    assert.strictEqual(listBackups(ctx).length, 1, 'backup exists for crash recovery');
    assert.strictEqual(
      Buffer.compare(fs.readFileSync(path.join(accountDir(ctx, 'stale'), 'auth.json')), staleRawBefore),
      0,
      'saved copy is kept untouched',
    );
    const meta = JSON.parse(fs.readFileSync(path.join(accountDir(ctx, 'stale'), 'meta.json'), 'utf8'));
    assert.strictEqual(meta.refused, true, 'saved capture marked refused in meta.json');
    assert.strictEqual(listCaptures(ctx).find((c) => c.slug === 'stale').refused, true);
    const logFile = path.join(ctx.configDir, 'logs', 'keyflip.log');
    const logText = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '';
    assert.ok(!logText.includes('codex -> stale'), 'failed switch must not log codex -> stale');
  }

  // When no live file existed before the switch, rollback leaves it absent.
  const ctxEmpty = setup();
  writeCapture(ctxEmpty, 'stale', authFor('stale@example.com', { refresh: 'FAKE-REFRESH-EMPTY-LIVE' }));
  await assert.rejects(
    async function () {
      await switchTo(ctxEmpty, 'stale', {
        running: [],
        fetch: async function () {
          return {
            ok: false,
            status: 401,
            json: async function () {
              return { error: 'invalid_grant', error_description: 'revoked' };
            },
          };
        },
      });
    },
    function (e) {
      assert.strictEqual(e.code, 'CODEX_SWITCH_REFUSED');
      assert.match(e.message, /new sign-in/i);
      return true;
    },
  );
  assert.strictEqual(fs.existsSync(authPath(ctxEmpty)), false, 'live file stays absent when there was none');
});

test('switchTo rolls back with retry message on network error, timeout (10s default) or 5xx without marking refused', async function () {
  assert.strictEqual(codex.REFRESH_TIMEOUT_MS, 10000);
  const cases = [
    {
      name: 'network error',
      fetch: async function () {
        throw new Error('ECONNREFUSED');
      },
      opts: {},
    },
    {
      name: '5xx',
      fetch: async function () {
        return {
          ok: false,
          status: 503,
          json: async function () {
            return { error: 'temporarily_unavailable' };
          },
        };
      },
      opts: {},
    },
    {
      name: 'timeout honoring signal',
      fetch: function (_url, init) {
        return new Promise(function (_resolve, reject) {
          assert.ok(init && init.signal, 'fetch receives AbortSignal');
          init.signal.addEventListener('abort', function () {
            const ae = new Error('aborted');
            ae.name = 'AbortError';
            reject(ae);
          });
        });
      },
      opts: { timeoutMs: 60 },
    },
    {
      name: 'timeout ignoring signal',
      fetch: function () {
        return new Promise(function () {
          /* never resolves */
        });
      },
      opts: { timeoutMs: 60 },
    },
  ];

  for (const tc of cases) {
    const ctx = setup();
    const liveRaw = Buffer.from(
      JSON.stringify(authFor('live@example.com', { refresh: 'FAKE-REFRESH-KEEP-TRANSIENT' }), null, 2) + '\n',
      'utf8',
    );
    fs.writeFileSync(authPath(ctx), liveRaw, { mode: 0o600 });
    writeCapture(ctx, 'b', authFor('b@example.com', { refresh: 'FAKE-REFRESH-TARGET-TRANSIENT' }));

    let caught = null;
    try {
      await switchTo(ctx, 'b', Object.assign({ running: [], fetch: tc.fetch }, tc.opts));
    } catch (e) {
      caught = e;
    }
    assert.ok(caught, tc.name + ' must throw');
    assert.strictEqual(caught.code, 'CODEX_SWITCH_TRANSIENT', tc.name);
    assert.match(caught.message, /could not be verified/i, tc.name);
    assert.match(caught.message, /try again/i, tc.name);
    // an answer lost to the time limit may have ended the old login; the other faults say nothing of the kind
    if (tc.opts.timeoutMs) assert.match(caught.message, /if the next try is refused .* needs a new sign-in/, tc.name);
    else assert.doesNotMatch(caught.message, /new sign-in/i, tc.name + ' must differ from refusal message');
    assert.match(caught.message, /keyflip chatgpt backups restore codex-auth-/, tc.name);
    assert.ok(!caught.message.includes('FAKE-REFRESH-TARGET-TRANSIENT'));
    assert.strictEqual(Buffer.compare(fs.readFileSync(authPath(ctx)), liveRaw), 0, tc.name + ' restores live file');
    const meta = JSON.parse(fs.readFileSync(path.join(accountDir(ctx, 'b'), 'meta.json'), 'utf8'));
    assert.notStrictEqual(meta.refused, true, tc.name + ' must not mark capture refused');
  }
});

test('switchTo handles API-key login as verified:file-only without calling fetch', async function () {
  const ctx = setup();
  _log.init(ctx.configDir, false);
  writeLive(ctx, authFor('live@example.com', { refresh: 'FAKE-REFRESH-OUTGOING-API' }));
  const apiKeyAuth = {
    auth_mode: 'apikey',
    OPENAI_API_KEY: 'FAKE-API-KEY-DIRECT-0001',
    tokens: null,
  };
  writeCapture(ctx, 'apikey-acct', apiKeyAuth);
  let calls = 0;
  const r = await switchTo(ctx, 'apikey-acct', {
    running: [],
    fetch: async function () {
      calls += 1;
      throw new Error('must not refresh an API-key login');
    },
  });
  assert.strictEqual(calls, 0);
  assert.strictEqual(r.verified, 'file-only');
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(authPath(ctx), 'utf8')), apiKeyAuth);
  assertPrivateMode(authPath(ctx), 'live apikey auth.json is 0600');
  const logFile = path.join(ctx.configDir, 'logs', 'keyflip.log');
  const logText = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '';
  assert.ok(!JSON.stringify(r).includes('FAKE-API-KEY-DIRECT-0001'));
  assert.ok(!logText.includes('FAKE-API-KEY-DIRECT-0001'));
});

test('MCP keyflip_chatgpt_switch awaits async switchTo for dry_run, refresh success and refusal', async function () {
  const sw = mcpTool('keyflip_chatgpt_switch');
  assert.strictEqual(sw.annotations.openWorldHint, true);

  const ctx = setup();
  ctx.running = [];
  let calls = 0;
  const nextAccess = jwt({ exp: Math.floor(new Date('2027-06-01T00:00:00Z').getTime() / 1000) });
  ctx.fetch = async function () {
    calls += 1;
    return {
      ok: true,
      status: 200,
      json: async function () {
        return { access_token: nextAccess, refresh_token: 'FAKE-REFRESH-MCP-ROTATED' };
      },
    };
  };
  writeLive(ctx, authFor('live@example.com', { refresh: 'FAKE-REFRESH-MCP-LIVE' }));
  writeCapture(ctx, 'acct', authFor('acct@example.com', { refresh: 'FAKE-REFRESH-MCP-OLD' }));

  const dry = await sw.run(ctx, { account: 'acct', dry_run: true, confirm: true });
  assert.strictEqual(dry.switch.dryRun, true);
  assert.strictEqual(calls, 0);

  const live = await sw.run(ctx, { account: 'acct', confirm: true });
  assert.strictEqual(calls, 1);
  assert.strictEqual(live.switch.verified, 'refresh');
  assert.strictEqual(
    JSON.parse(fs.readFileSync(authPath(ctx), 'utf8')).tokens.refresh_token,
    'FAKE-REFRESH-MCP-ROTATED',
  );
  assert.ok(!JSON.stringify(live).includes('FAKE-REFRESH-MCP-ROTATED'));

  // Refused switch propagates rejection and restores live file.
  const beforeFail = fs.readFileSync(authPath(ctx));
  writeCapture(ctx, 'bad', authFor('bad@example.com', { refresh: 'FAKE-REFRESH-MCP-BAD' }));
  ctx.fetch = async function () {
    return {
      ok: false,
      status: 401,
      json: async function () {
        return { error: 'invalid_grant', error_description: 'revoked' };
      },
    };
  };
  await assert.rejects(async function () {
    await sw.run(ctx, { account: 'bad', confirm: true });
  }, /new sign-in/i);
  assert.strictEqual(Buffer.compare(fs.readFileSync(authPath(ctx)), beforeFail), 0);
});

async function runCliInProcess(argv, ctx) {
  const outChunks = [];
  const errChunks = [];
  const origOut = process.stdout.write.bind(process.stdout);
  const origErr = process.stderr.write.bind(process.stderr);
  const prevExit = process.exitCode;
  process.stdout.write = function (c, enc, cb) {
    if (typeof c === 'string') {
      outChunks.push(c);
      if (typeof enc === 'function') enc();
      else if (typeof cb === 'function') cb();
      return true;
    }
    return origOut(c, enc, cb);
  };
  process.stderr.write = function (c, enc, cb) {
    if (typeof c === 'string') {
      errChunks.push(c);
      if (typeof enc === 'function') enc();
      else if (typeof cb === 'function') cb();
      return true;
    }
    return origErr(c, enc, cb);
  };
  process.exitCode = 0;
  let exitCode;
  try {
    await cliMain(argv, ctx);
    exitCode = process.exitCode || 0;
  } finally {
    process.stdout.write = origOut;
    process.stderr.write = origErr;
    process.exitCode = prevExit;
  }
  return { exitCode: exitCode, stdout: outChunks.join(''), stderr: errChunks.join('') };
}

test('CLI chatgpt switch awaits switchTo, reports refresh/file-only/dry-run and exits non-zero on refusal/transient', async function () {
  const ctx = setup();
  ctx.running = [];
  writeLive(ctx, authFor('live@example.com', { refresh: 'FAKE-REFRESH-CLI-LIVE' }));
  writeCapture(ctx, 'good', authFor('good@example.com', { refresh: 'FAKE-REFRESH-CLI-GOOD' }));
  writeCapture(ctx, 'bad', authFor('bad@example.com', { refresh: 'FAKE-REFRESH-CLI-BAD' }));
  writeCapture(ctx, 'api', { auth_mode: 'apikey', OPENAI_API_KEY: 'FAKE-API-KEY-CLI-0001', tokens: null });

  // --dry-run writes nothing and calls nothing
  let fetchCalls = 0;
  ctx.fetch = async function () {
    fetchCalls += 1;
    throw new Error('dry-run must not fetch');
  };
  const dry = await runCliInProcess(['chatgpt', 'switch', 'good', '--dry-run', '--json'], ctx);
  assert.strictEqual(dry.exitCode, 0);
  assert.strictEqual(fetchCalls, 0);
  assert.strictEqual(JSON.parse(dry.stdout.trim()).dryRun, true);

  // Refused (401) exits non-zero, restores live, mentions new sign-in and restore command, leaks no secret
  const liveBefore = fs.readFileSync(authPath(ctx));
  ctx.fetch = async function () {
    return {
      ok: false,
      status: 401,
      json: async function () {
        return { error: 'invalid_grant', error_description: 'revoked' };
      },
    };
  };
  const refused = await runCliInProcess(['chatgpt', 'switch', 'bad'], ctx);
  assert.notStrictEqual(refused.exitCode, 0);
  assert.match(refused.stderr, /new sign-in/i);
  assert.match(refused.stderr, /keyflip chatgpt backups restore/);
  assert.ok(!(refused.stdout + refused.stderr).includes('FAKE-REFRESH-CLI-BAD'));
  assert.strictEqual(Buffer.compare(fs.readFileSync(authPath(ctx)), liveBefore), 0);

  // Transient (503) exits non-zero with retry text
  ctx.fetch = async function () {
    return {
      ok: false,
      status: 503,
      json: async function () {
        return { error: 'server_error' };
      },
    };
  };
  const trans = await runCliInProcess(['chatgpt', 'switch', 'good'], ctx);
  assert.notStrictEqual(trans.exitCode, 0);
  assert.match(trans.stderr, /try again/i);
  assert.strictEqual(Buffer.compare(fs.readFileSync(authPath(ctx)), liveBefore), 0);

  // Refresh success exits 0 with verified: 'refresh'
  const nextAccess = jwt({ exp: Math.floor(new Date('2027-07-01T00:00:00Z').getTime() / 1000) });
  ctx.fetch = async function () {
    return {
      ok: true,
      status: 200,
      json: async function () {
        return { access_token: nextAccess, refresh_token: 'FAKE-REFRESH-CLI-GOOD-NEW' };
      },
    };
  };
  const ok = await runCliInProcess(['chatgpt', 'switch', 'good', '--json'], ctx);
  assert.strictEqual(ok.exitCode, 0);
  const okObj = JSON.parse(ok.stdout.trim());
  assert.strictEqual(okObj.verified, 'refresh');
  assert.ok(!(ok.stdout + ok.stderr).includes('FAKE-REFRESH-CLI-GOOD-NEW'));

  // API-key exits 0 with verified: 'file-only' and zero fetch calls
  fetchCalls = 0;
  ctx.fetch = async function () {
    fetchCalls += 1;
    throw new Error('must not fetch apikey');
  };
  const apiRes = await runCliInProcess(['chatgpt', 'switch', 'api', '--json'], ctx);
  assert.strictEqual(apiRes.exitCode, 0);
  assert.strictEqual(fetchCalls, 0);
  assert.strictEqual(JSON.parse(apiRes.stdout.trim()).verified, 'file-only');
  assert.ok(!(apiRes.stdout + apiRes.stderr).includes('FAKE-API-KEY-CLI-0001'));
});

test('captureInfo/listCaptures/status compute ageDays and maybeStale for rotated live token, newer last_refresh, and >8d copy without leaking secrets', function () {
  const ctx = setup();
  const savedRefresh =
    'FAKE-codex-refresh-saved-000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000127';
  const liveRotatedRefresh =
    'FAKE-codex-refresh-rotated-00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000131';
  const otherRefresh =
    'FAKE-codex-refresh-other-0000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000129';
  const exp = Math.floor(Date.parse('2026-02-01T00:00:00.000Z') / 1000);
  const baseAuth = authFor('a@example.com', {
    exp: exp,
    refresh: savedRefresh,
    lastRefresh: '2026-01-01T00:00:00.000Z',
  });
  writeLive(ctx, baseAuth);
  capture(ctx, { now: '2026-01-01T00:00:00.000Z' });

  // Fresh and matching live token (3 days old)
  const freshSt = status(ctx, { now: '2026-01-04T00:00:00.000Z', running: [] });
  assert.strictEqual(freshSt.accounts.length, 1);
  assert.strictEqual(freshSt.accounts[0].ageDays, 3);
  assert.strictEqual(freshSt.accounts[0].maybeStale, false);
  assert.strictEqual(freshSt.accounts[0].staleReason, null);
  assert.strictEqual(typeof codex.captureInfo, 'function');
  const freshInfo = codex.captureInfo(ctx, 'a', { now: '2026-01-04T00:00:00.000Z' });
  assert.strictEqual(freshInfo.ageDays, 3);
  assert.strictEqual(freshInfo.maybeStale, false);
  assert.strictEqual(freshInfo.staleReason, null);

  // Exact 8-day boundary is not yet > 8 days
  const boundary = listCaptures(ctx, { now: '2026-01-09T00:00:00.000Z' })[0];
  assert.strictEqual(boundary.ageDays, 8);
  assert.strictEqual(boundary.maybeStale, false);
  assert.strictEqual(boundary.staleReason, null);

  // Older than 8 days (9 days old) -> maybeStale: true (also checks ctx.nowMs clock injection)
  ctx.nowMs = Date.parse('2026-01-10T00:00:00.000Z');
  const oldAcc = listCaptures(ctx)[0];
  assert.strictEqual(oldAcc.ageDays, 9);
  assert.strictEqual(oldAcc.maybeStale, true);
  assert.ok(typeof oldAcc.staleReason === 'string' && oldAcc.staleReason.length > 0);
  delete ctx.nowMs;

  // Same account live, live refresh_token rotated (even at 1 day old) -> maybeStale: true
  writeLive(
    ctx,
    authFor('a@example.com', {
      exp: exp,
      refresh: liveRotatedRefresh,
      lastRefresh: '2026-01-01T00:00:00.000Z',
    }),
  );
  const rotatedSt = status(ctx, { now: '2026-01-02T00:00:00.000Z', running: [] });
  assert.strictEqual(rotatedSt.accounts[0].ageDays, 1);
  assert.strictEqual(rotatedSt.accounts[0].maybeStale, true);
  assert.ok(typeof rotatedSt.accounts[0].staleReason === 'string' && rotatedSt.accounts[0].staleReason.length > 0);

  // Secret hygiene: neither tokens, nor their sha256 digests, nor their lengths appear anywhere
  const serialized = JSON.stringify({
    status: rotatedSt,
    list: listCaptures(ctx, { now: '2026-01-02T00:00:00.000Z' }),
    info: codex.captureInfo(ctx, 'a', { now: '2026-01-02T00:00:00.000Z' }),
  });
  // The name of the test folder holds a pid, which can be any number.
  for (const secret of [savedRefresh, liveRotatedRefresh]) {
    assert.ok(!serialized.includes(secret), 'must not contain raw token');
    assert.ok(!serialized.includes(sha256(secret)), 'must not contain token hash');
    assert.ok(!serialized.split(ctx.home).join('').includes(String(secret.length)), 'must not contain token length');
  }
  assert.ok(!serialized.includes('FAKE-'), 'must not contain FAKE- marker');

  // Same account live, same refresh_token, newer last_refresh -> maybeStale: true
  writeLive(
    ctx,
    authFor('a@example.com', {
      exp: exp,
      refresh: savedRefresh,
      lastRefresh: '2026-01-01T12:00:00.000Z',
    }),
  );
  const newerRefreshSt = status(ctx, { now: '2026-01-02T00:00:00.000Z', running: [] });
  assert.strictEqual(newerRefreshSt.accounts[0].ageDays, 1);
  assert.strictEqual(newerRefreshSt.accounts[0].maybeStale, true);
  assert.ok(
    typeof newerRefreshSt.accounts[0].staleReason === 'string' && newerRefreshSt.accounts[0].staleReason.length > 0,
  );

  // Different account live with different token and newer last_refresh -> saved copy a stays fresh at 2d
  writeLive(
    ctx,
    authFor('b@example.com', {
      exp: exp,
      refresh: otherRefresh,
      lastRefresh: '2026-01-02T00:00:00.000Z',
    }),
  );
  const otherLiveSt = status(ctx, { now: '2026-01-03T00:00:00.000Z', running: [] });
  assert.strictEqual(otherLiveSt.accounts[0].ageDays, 2);
  assert.strictEqual(otherLiveSt.accounts[0].maybeStale, false);
  assert.strictEqual(otherLiveSt.accounts[0].staleReason, null);
});

test('API-key login is never marked maybeStale', function () {
  const ctx = setup();
  const fakeKey =
    'FAKE-codex-apikey-0000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000133';
  writeLive(ctx, { auth_mode: 'apikey', OPENAI_API_KEY: fakeKey, tokens: null });
  capture(ctx, { name: 'keyacct', now: '2026-01-01T00:00:00.000Z' });
  const st = status(ctx, { now: '2026-02-01T00:00:00.000Z', running: [] });
  assert.strictEqual(st.accounts.length, 1);
  assert.strictEqual(st.accounts[0].ageDays, 31);
  assert.strictEqual(st.accounts[0].maybeStale, false);
  assert.strictEqual(st.accounts[0].staleReason, null);
  const serialized = JSON.stringify(st);
  assert.ok(!serialized.includes(fakeKey), 'must not leak API key');
  assert.ok(!serialized.includes(sha256(fakeKey)), 'must not leak API key hash');
  assert.ok(!serialized.includes(String(fakeKey.length)), 'must not leak API key length');
});

test('status reports liveMissing and suggests the newest saved copy without auto-restoring', function () {
  const ctx = setup();
  const emptyMissing = status(ctx, { now: '2026-01-06T00:00:00.000Z', running: [] });
  assert.strictEqual(emptyMissing.liveMissing, true);
  assert.strictEqual(emptyMissing.suggest, null);

  writeLive(ctx, authFor('older@example.com', { refresh: 'FAKE-refresh-older-0001' }));
  capture(ctx, { name: 'older', now: '2026-01-01T00:00:00.000Z' });
  writeLive(ctx, authFor('newer@example.com', { refresh: 'FAKE-refresh-newer-0002' }));
  capture(ctx, { name: 'newer', now: '2026-01-05T00:00:00.000Z' });

  const withLive = status(ctx, { now: '2026-01-06T00:00:00.000Z', running: [] });
  assert.strictEqual(withLive.liveMissing, false);
  assert.strictEqual(withLive.suggest, null);

  fs.unlinkSync(authPath(ctx));
  const missing = status(ctx, { now: '2026-01-06T00:00:00.000Z', running: [] });
  assert.strictEqual(missing.signedIn, false);
  assert.strictEqual(missing.liveMissing, true);
  assert.strictEqual(missing.suggest, 'newer');
  assert.strictEqual(fs.existsSync(authPath(ctx)), false, 'must not auto-restore auth.json');
});

test('CLI chatgpt status and list print age, stale warning, and missing-live restore hint', function () {
  const home = tmpdir();
  const codexDir = path.join(home, '.codex');
  const configDir = path.join(home, 'kfcfg');
  fs.mkdirSync(codexDir, { recursive: true });
  fs.mkdirSync(configDir, { recursive: true });

  const DAY = 24 * 60 * 60 * 1000;
  const nowMs = Date.now();
  const staleToken =
    'FAKE-cli-refresh-stale-000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000137';
  const freshToken =
    'FAKE-cli-refresh-fresh-000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000139';
  const liveToken =
    'FAKE-cli-refresh-live-0000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000143';

  function seedCapture(slug, email, refresh, capturedAtIso) {
    const dir = path.join(configDir, 'surfaces', 'codex', slug);
    fs.mkdirSync(dir, { recursive: true });
    const auth = authFor(email, { refresh: refresh, lastRefresh: capturedAtIso });
    fs.writeFileSync(path.join(dir, 'auth.json'), JSON.stringify(auth, null, 2), { mode: 0o600 });
    fs.writeFileSync(
      path.join(dir, 'meta.json'),
      JSON.stringify({
        schemaVersion: 1,
        tool: 'codex',
        slug: slug,
        email: email,
        authMode: 'chatgpt',
        capturedAt: capturedAtIso,
        updatedAt: capturedAtIso,
      }),
      { mode: 0o600 },
    );
  }

  seedCapture('oldcopy', 'old@example.com', staleToken, new Date(nowMs - 10 * DAY).toISOString());
  seedCapture('newcopy', 'new@example.com', freshToken, new Date(nowMs - 1 * DAY).toISOString());

  const liveFile = path.join(codexDir, 'auth.json');
  fs.writeFileSync(
    liveFile,
    JSON.stringify(authFor('new@example.com', { refresh: liveToken, lastRefresh: new Date(nowMs).toISOString() })),
    { mode: 0o600 },
  );

  const stText = runCli(home, ['chatgpt', 'status']);
  assert.strictEqual(stText.status, 0);
  const stOut = stText.stdout + stText.stderr;
  assert.match(stOut, /age\s+10d/i);
  assert.match(stOut, /age\s+1d/i);
  assert.match(stOut, /refresh token may be old/i);
  assert.match(stOut, /capture again while this account is live/i);
  for (const secret of [staleToken, freshToken, liveToken]) {
    assert.ok(!stOut.includes(secret), 'CLI status must not print token');
    assert.ok(!stOut.includes(sha256(secret)), 'CLI status must not print token hash');
    // The name of the test folder holds a pid, which can be any number.
    assert.ok(!stOut.split(home).join('').includes(String(secret.length)), 'CLI status must not print token length');
  }

  const listText = runCli(home, ['chatgpt', 'list']);
  assert.strictEqual(listText.status, 0);
  const listOut = listText.stdout + listText.stderr;
  assert.match(listOut, /age\s+10d/i);
  assert.match(listOut, /refresh token may be old/i);
  assert.match(listOut, /capture again while this account is live/i);
  assert.ok(!listOut.includes('FAKE-'), 'CLI list must not print fake secrets');

  // Remove live auth.json -> status warns live login is gone, suggests newest copy + restore cmd, never auto-restores
  fs.unlinkSync(liveFile);
  const goneText = runCli(home, ['chatgpt', 'status']);
  assert.strictEqual(goneText.status, 0);
  const goneOut = goneText.stdout + goneText.stderr;
  assert.match(goneOut, /live login.*gone/i);
  assert.match(goneOut, /newcopy/);
  assert.match(goneOut, /keyflip chatgpt switch newcopy/);
  assert.strictEqual(fs.existsSync(liveFile), false, 'CLI status must not auto-restore auth.json');

  const goneJson = runCli(home, ['chatgpt', 'status', '--json']);
  assert.strictEqual(goneJson.status, 0);
  const obj = JSON.parse(goneJson.stdout.trim().split('\n').filter(Boolean).pop());
  assert.strictEqual(obj.liveMissing, true);
  assert.strictEqual(obj.suggest, 'newcopy');
  assert.strictEqual(fs.existsSync(liveFile), false, 'CLI status --json must not auto-restore auth.json');
  const goneRaw = goneJson.stdout + goneJson.stderr;
  assert.ok(!goneRaw.includes('FAKE-'), 'CLI status --json must not leak tokens');
});

// ---- FAB-5760-t2: live target, verified capture age, and object error parsing ------------

test('switchTo targeting the live account uses the fresh live login and never writes the older saved copy', async function () {
  const staleRefresh = 'FAKE-REFRESH-TARGET-STALE';
  const liveRefresh = 'FAKE-REFRESH-TARGET-LIVE';
  const rotatedRefresh = 'FAKE-REFRESH-TARGET-ROTATED';
  const nextAccess = jwt({ exp: Math.floor(new Date('2027-08-01T00:00:00Z').getTime() / 1000) });

  function seed() {
    const ctx = setup();
    writeCapture(ctx, 'a', authFor('a@example.com', { refresh: staleRefresh }));
    const liveAuth = authFor('a@example.com', { refresh: liveRefresh });
    // Custom indentation so exact byte-for-byte comparison is strict.
    const liveRaw = Buffer.from(JSON.stringify(liveAuth, null, 4) + '\n', 'utf8');
    fs.writeFileSync(authPath(ctx), liveRaw, { mode: 0o600 });
    return { ctx: ctx, liveRaw: liveRaw };
  }

  // 1. Verified success
  {
    const { ctx, liveRaw } = seed();
    const seen = [];
    let bytesDuringFetch = null;
    const fetch = async function (_url, init) {
      seen.push(new URLSearchParams(init.body).get('refresh_token'));
      bytesDuringFetch = fs.readFileSync(authPath(ctx));
      return {
        ok: true,
        status: 200,
        json: async function () {
          return { access_token: nextAccess, refresh_token: rotatedRefresh };
        },
      };
    };
    const r = await switchTo(ctx, 'a', { running: [], fetch: fetch, now: '2026-12-20T12:00:00.000Z' });
    assert.strictEqual(r.verified, 'refresh');
    assert.deepStrictEqual(seen, [liveRefresh], 'server must only see the newer live refresh token');
    assert.strictEqual(Buffer.compare(bytesDuringFetch, liveRaw), 0, 'live file must never hold older saved bytes');
    assert.strictEqual(JSON.parse(fs.readFileSync(authPath(ctx), 'utf8')).tokens.refresh_token, rotatedRefresh);
    assert.strictEqual(
      JSON.parse(fs.readFileSync(path.join(accountDir(ctx, 'a'), 'auth.json'), 'utf8')).tokens.refresh_token,
      rotatedRefresh,
    );
  }

  // 2. Refused (HTTP 401)
  {
    const { ctx, liveRaw } = seed();
    const seen = [];
    let bytesDuringFetch = null;
    const fetch = async function (_url, init) {
      seen.push(new URLSearchParams(init.body).get('refresh_token'));
      bytesDuringFetch = fs.readFileSync(authPath(ctx));
      return {
        ok: false,
        status: 401,
        json: async function () {
          return { error: 'invalid_grant', error_description: 'revoked' };
        },
      };
    };
    await assert.rejects(
      async function () {
        await switchTo(ctx, 'a', { running: [], fetch: fetch, now: '2026-12-20T12:00:00.000Z' });
      },
      function (e) {
        assert.strictEqual(e.code, 'CODEX_SWITCH_REFUSED');
        return true;
      },
    );
    assert.deepStrictEqual(seen, [liveRefresh], 'refused path must only send the newer live refresh token');
    assert.strictEqual(Buffer.compare(bytesDuringFetch, liveRaw), 0, 'refused path must never write older bytes');
    assert.strictEqual(Buffer.compare(fs.readFileSync(authPath(ctx)), liveRaw), 0, 'newer live login stays in place');
  }

  // 3. Transient (network error and timeout)
  for (const tc of [
    {
      name: 'network error',
      opts: {},
      makeResp: async function () {
        throw new Error('ECONNREFUSED');
      },
    },
    {
      name: 'timeout',
      opts: { timeoutMs: 50 },
      makeResp: function () {
        return new Promise(function () {
          /* never resolves */
        });
      },
    },
  ]) {
    const { ctx, liveRaw } = seed();
    const seen = [];
    let bytesDuringFetch = null;
    const fetch = function (_url, init) {
      seen.push(new URLSearchParams(init.body).get('refresh_token'));
      bytesDuringFetch = fs.readFileSync(authPath(ctx));
      return tc.makeResp();
    };
    await assert.rejects(
      async function () {
        await switchTo(ctx, 'a', Object.assign({ running: [], fetch: fetch }, tc.opts));
      },
      function (e) {
        assert.strictEqual(e.code, 'CODEX_SWITCH_TRANSIENT', tc.name);
        return true;
      },
    );
    assert.deepStrictEqual(seen, [liveRefresh], tc.name + ' must only send newer live refresh token');
    assert.strictEqual(Buffer.compare(bytesDuringFetch, liveRaw), 0, tc.name + ' must never write older bytes');
    assert.strictEqual(
      Buffer.compare(fs.readFileSync(authPath(ctx)), liveRaw),
      0,
      tc.name + ' keeps newer live login in place',
    );
  }
});

test('switchTo falls back to live login when capture fails or hits sibling slug, and never mixes different accountIds', async function () {
  const nextAccess = jwt({ exp: Math.floor(new Date('2027-09-01T00:00:00Z').getTime() / 1000) });

  // B1: capture fails with CODEX_NO_EMAIL; live matches target by the person's own id in the same workspace
  {
    const noEmailId = jwt({
      name: 'Tester',
      exp: Math.floor(Date.now() / 1000) + 5 * 86400,
      'https://api.openai.com/auth': { chatgpt_user_id: 'user-a' },
    });
    const liveAuthNoEmail = {
      auth_mode: 'chatgpt',
      OPENAI_API_KEY: null,
      tokens: {
        id_token: noEmailId,
        access_token: jwt({ exp: Math.floor(Date.now() / 1000) + 5 * 86400 }),
        refresh_token: 'FAKE-REFRESH-LIVE-NOEMAIL',
        account_id: 'acct-match-1',
      },
      last_refresh: '2026-01-02T00:00:00.000Z',
    };
    const liveRaw = Buffer.from(JSON.stringify(liveAuthNoEmail, null, 4) + '\n', 'utf8');

    function seedB1() {
      const ctx = setup();
      writeCapture(
        ctx,
        'liveid',
        authFor('a@example.com', { accountId: 'acct-match-1', refresh: 'FAKE-REFRESH-OLD-ID' }),
      );
      fs.writeFileSync(authPath(ctx), liveRaw, { mode: 0o600 });
      return ctx;
    }

    // Success
    {
      const ctx = seedB1();
      const seen = [];
      let bytesDuringFetch = null;
      const r = await switchTo(ctx, 'liveid', {
        running: [],
        now: '2026-12-20T12:00:00.000Z',
        fetch: async function (_url, init) {
          seen.push(new URLSearchParams(init.body).get('refresh_token'));
          bytesDuringFetch = fs.readFileSync(authPath(ctx));
          return {
            ok: true,
            status: 200,
            json: async function () {
              return { access_token: nextAccess, refresh_token: 'FAKE-REFRESH-NOEMAIL-ROTATED' };
            },
          };
        },
      });
      assert.strictEqual(r.capturedOutgoing, null);
      assert.strictEqual(r.verified, 'refresh');
      assert.deepStrictEqual(seen, ['FAKE-REFRESH-LIVE-NOEMAIL']);
      assert.strictEqual(Buffer.compare(bytesDuringFetch, liveRaw), 0);
      assert.strictEqual(
        JSON.parse(fs.readFileSync(authPath(ctx), 'utf8')).tokens.refresh_token,
        'FAKE-REFRESH-NOEMAIL-ROTATED',
      );
      assert.strictEqual(
        JSON.parse(fs.readFileSync(path.join(accountDir(ctx, 'liveid'), 'auth.json'), 'utf8')).tokens.refresh_token,
        'FAKE-REFRESH-NOEMAIL-ROTATED',
      );
    }

    // Refused (401)
    {
      const ctx = seedB1();
      await assert.rejects(
        async function () {
          await switchTo(ctx, 'liveid', {
            running: [],
            fetch: async function (_url, init) {
              assert.strictEqual(new URLSearchParams(init.body).get('refresh_token'), 'FAKE-REFRESH-LIVE-NOEMAIL');
              return {
                ok: false,
                status: 401,
                json: async function () {
                  return { error: 'invalid_grant' };
                },
              };
            },
          });
        },
        function (e) {
          assert.strictEqual(e.code, 'CODEX_SWITCH_REFUSED');
          return true;
        },
      );
      assert.strictEqual(Buffer.compare(fs.readFileSync(authPath(ctx)), liveRaw), 0);
    }

    // Network error
    {
      const ctx = seedB1();
      await assert.rejects(
        async function () {
          await switchTo(ctx, 'liveid', {
            running: [],
            fetch: async function (_url, init) {
              assert.strictEqual(new URLSearchParams(init.body).get('refresh_token'), 'FAKE-REFRESH-LIVE-NOEMAIL');
              throw new Error('ECONNREFUSED');
            },
          });
        },
        function (e) {
          assert.strictEqual(e.code, 'CODEX_SWITCH_TRANSIENT');
          return true;
        },
      );
      assert.strictEqual(Buffer.compare(fs.readFileSync(authPath(ctx)), liveRaw), 0);
    }
  }

  // B2: capture saves to sibling slug 'dup' while target is duplicate custom slug 'work' (no accountId, match by email)
  {
    const ctx = setup();
    const exp = Math.floor(Date.now() / 1000) + 5 * 86400;
    function authNoAccountId(email, refresh) {
      return {
        auth_mode: 'chatgpt',
        OPENAI_API_KEY: null,
        tokens: {
          id_token: jwt({ email: email, name: 'Tester', exp: exp }),
          access_token: jwt({ exp: exp }),
          refresh_token: refresh,
          account_id: null,
        },
        last_refresh: '2026-01-01T00:00:00.000Z',
      };
    }
    writeCapture(ctx, 'dup', authNoAccountId('dup@example.com', 'FAKE-REFRESH-DUP-OLD'));
    writeCapture(ctx, 'work', authNoAccountId('dup@example.com', 'FAKE-REFRESH-DUP-OLD'));
    const liveDupRaw = Buffer.from(
      JSON.stringify(authNoAccountId('dup@example.com', 'FAKE-REFRESH-DUP-LIVE'), null, 4) + '\n',
      'utf8',
    );
    fs.writeFileSync(authPath(ctx), liveDupRaw, { mode: 0o600 });

    const seen = [];
    let bytesDuringFetch = null;
    const r = await switchTo(ctx, 'work', {
      running: [],
      fetch: async function (_url, init) {
        seen.push(new URLSearchParams(init.body).get('refresh_token'));
        bytesDuringFetch = fs.readFileSync(authPath(ctx));
        return {
          ok: true,
          status: 200,
          json: async function () {
            return { access_token: nextAccess, refresh_token: 'FAKE-REFRESH-DUP-ROTATED' };
          },
        };
      },
    });
    assert.strictEqual(r.capturedOutgoing, 'dup');
    assert.deepStrictEqual(seen, ['FAKE-REFRESH-DUP-LIVE']);
    assert.strictEqual(Buffer.compare(bytesDuringFetch, liveDupRaw), 0);
    assert.strictEqual(
      JSON.parse(fs.readFileSync(authPath(ctx), 'utf8')).tokens.refresh_token,
      'FAKE-REFRESH-DUP-ROTATED',
    );
  }

  // B3: negative — same email, different accountId must NOT reuse live token
  {
    const ctx = setup();
    writeLive(ctx, authFor('shared@example.com', { accountId: 'acct-org-1', refresh: 'FAKE-REFRESH-ORG1-LIVE' }));
    writeCapture(
      ctx,
      'org2',
      authFor('shared@example.com', { accountId: 'acct-org-2', refresh: 'FAKE-REFRESH-ORG2-SAVED' }),
    );
    const seen = [];
    await switchTo(ctx, 'org2', {
      running: [],
      fetch: async function (_url, init) {
        seen.push(new URLSearchParams(init.body).get('refresh_token'));
        return {
          ok: true,
          status: 200,
          json: async function () {
            return { access_token: nextAccess, refresh_token: 'FAKE-REFRESH-ORG2-ROTATED' };
          },
        };
      },
    });
    assert.deepStrictEqual(seen, ['FAKE-REFRESH-ORG2-SAVED']);
  }
});

test('20-day-old capture becomes fresh after verified switch and refreshLive, but stays old after refused switch', async function () {
  const oldIso = '2026-01-01T00:00:00.000Z';
  const nowIso = '2026-01-21T00:00:00.000Z';
  const nextAccess = jwt({ exp: Math.floor(Date.parse('2026-02-01T00:00:00.000Z') / 1000) });

  // C1: verified switch resets capturedAt to now -> ageDays 0, maybeStale false
  {
    const ctx = setup();
    writeLive(ctx, authFor('oldgood@example.com', { refresh: 'FAKE-REFRESH-OLDGOOD-1' }));
    capture(ctx, { name: 'oldgood', now: oldIso });
    writeLive(ctx, authFor('other@example.com', { refresh: 'FAKE-REFRESH-OTHER-1' }));
    const before = codex.captureInfo(ctx, 'oldgood', { now: nowIso });
    assert.strictEqual(before.ageDays, 20);
    assert.strictEqual(before.maybeStale, true);

    await switchTo(ctx, 'oldgood', {
      running: [],
      now: nowIso,
      fetch: async function () {
        return {
          ok: true,
          status: 200,
          json: async function () {
            return { access_token: nextAccess, refresh_token: 'FAKE-REFRESH-OLDGOOD-2' };
          },
        };
      },
    });
    const afterInfo = codex.captureInfo(ctx, 'oldgood', { now: nowIso });
    assert.strictEqual(afterInfo.ageDays, 0);
    assert.strictEqual(afterInfo.maybeStale, false);
    assert.strictEqual(afterInfo.staleReason, null);
    assert.strictEqual(afterInfo.capturedAt, nowIso);
    const afterStatus = status(ctx, { now: nowIso, running: [] }).accounts.find((a) => a.slug === 'oldgood');
    assert.strictEqual(afterStatus.ageDays, 0);
    assert.strictEqual(afterStatus.maybeStale, false);
    const afterList = listCaptures(ctx, { now: nowIso }).find((a) => a.slug === 'oldgood');
    assert.strictEqual(afterList.ageDays, 0);
    assert.strictEqual(afterList.maybeStale, false);
  }

  // C2: refused switch keeps old capturedAt for normal and legacy captures
  {
    const ctx = setup();
    writeLive(ctx, authFor('oldbad@example.com', { refresh: 'FAKE-REFRESH-OLDBAD-1' }));
    capture(ctx, { name: 'oldbad', now: oldIso });

    const legacyDir = accountDir(ctx, 'oldlegacy');
    fs.mkdirSync(legacyDir, { recursive: true });
    const legacyAuthPath = path.join(legacyDir, 'auth.json');
    fs.writeFileSync(
      legacyAuthPath,
      JSON.stringify(authFor('oldlegacy@example.com', { refresh: 'FAKE-REFRESH-OLDLEG-1' }), null, 2),
      {
        mode: 0o600,
      },
    );
    const oldDate = new Date(oldIso);
    fs.utimesSync(legacyAuthPath, oldDate, oldDate);

    writeLive(ctx, authFor('other@example.com', { refresh: 'FAKE-REFRESH-OTHER-2' }));
    assert.strictEqual(codex.captureInfo(ctx, 'oldbad', { now: nowIso }).ageDays, 20);
    assert.strictEqual(codex.captureInfo(ctx, 'oldbad', { now: nowIso }).maybeStale, true);
    assert.strictEqual(codex.captureInfo(ctx, 'oldlegacy', { now: nowIso }).ageDays, 20);
    assert.strictEqual(codex.captureInfo(ctx, 'oldlegacy', { now: nowIso }).maybeStale, true);

    const refuseFetch = async function () {
      return {
        ok: false,
        status: 401,
        json: async function () {
          return { error: 'invalid_grant', error_description: 'revoked' };
        },
      };
    };
    for (const slug of ['oldbad', 'oldlegacy']) {
      await assert.rejects(
        async function () {
          await switchTo(ctx, slug, { running: [], now: nowIso, fetch: refuseFetch });
        },
        function (e) {
          assert.strictEqual(e.code, 'CODEX_SWITCH_REFUSED');
          return true;
        },
      );
      const after = codex.captureInfo(ctx, slug, { now: nowIso });
      assert.strictEqual(after.ageDays, 20, slug + ' age stays 20 after refusal');
      assert.strictEqual(after.maybeStale, true, slug + ' stays maybeStale after refusal');
      assert.strictEqual(after.refused, true, slug + ' marked refused');
    }
  }

  // C3: refreshLive updates capturedAt to now for matching capture lineage
  {
    const ctx = setup();
    const expSoon = Math.floor(Date.parse('2026-01-21T01:00:00.000Z') / 1000);
    const liveAuth = authFor('liveold@example.com', {
      exp: expSoon,
      refresh: 'FAKE-REFRESH-LIVEOLD-1',
      lastRefresh: oldIso,
    });
    writeLive(ctx, liveAuth);
    capture(ctx, { name: 'liveold', now: oldIso });
    assert.strictEqual(codex.captureInfo(ctx, 'liveold', { now: nowIso }).ageDays, 20);
    assert.strictEqual(codex.captureInfo(ctx, 'liveold', { now: nowIso }).maybeStale, true);

    const r = await refreshLive(ctx, {
      running: [],
      now: nowIso,
      fetch: async function () {
        return {
          ok: true,
          status: 200,
          json: async function () {
            return { access_token: nextAccess, refresh_token: 'FAKE-REFRESH-LIVEOLD-2' };
          },
        };
      },
    });
    assert.strictEqual(r.refreshed, true);
    assert.deepStrictEqual(r.updatedCaptures, ['liveold']);
    const after = codex.captureInfo(ctx, 'liveold', { now: nowIso });
    assert.strictEqual(after.ageDays, 0);
    assert.strictEqual(after.maybeStale, false);
    assert.strictEqual(after.staleReason, null);
    assert.strictEqual(after.capturedAt, nowIso);
  }
});

test('refreshAuth and switchTo handle object payload.error with HTTP 403, empty objects, missing access_token, and redact secrets', async function () {
  // 1. HTTP 403 with { error: { code: 'refresh_token_reused', message: ... } }
  {
    const ctx = setup();
    const p = writeLive(ctx, authFor('a@example.com', { refresh: 'FAKE-REFRESH-REUSED-1' }));
    const reusedFetch = async function () {
      return {
        ok: false,
        status: 403,
        json: async function () {
          return {
            error: {
              code: 'refresh_token_reused',
              message: 'Your refresh token has already been used.',
            },
          };
        },
      };
    };
    await assert.rejects(
      function () {
        return refreshAuth({ authPath: p, fetch: reusedFetch });
      },
      function (e) {
        assert.strictEqual(e.code, 'CODEX_REFRESH_REFUSED');
        assert.strictEqual(e.refused, true);
        assert.strictEqual(e.transient, false);
        assert.strictEqual(e.httpStatus, 403);
        assert.ok(e.message.includes('refresh_token_reused'), 'message includes code');
        assert.ok(e.message.includes('Your refresh token has already been used.'), 'message includes error message');
        assert.ok(!e.message.includes('[object Object]'), 'must not stringify object as [object Object]');
        return true;
      },
    );

    const liveRaw = Buffer.from(
      JSON.stringify(authFor('live@example.com', { refresh: 'FAKE-REFRESH-LIVE-403' }), null, 4) + '\n',
      'utf8',
    );
    fs.writeFileSync(authPath(ctx), liveRaw, { mode: 0o600 });
    writeCapture(ctx, 'reused', authFor('reused@example.com', { refresh: 'FAKE-REFRESH-REUSED-2' }));
    await assert.rejects(
      async function () {
        await switchTo(ctx, 'reused', { running: [], fetch: reusedFetch, now: '2026-12-20T12:00:00.000Z' });
      },
      function (e) {
        assert.strictEqual(e.code, 'CODEX_SWITCH_REFUSED');
        assert.strictEqual(e.httpStatus, 403);
        return true;
      },
    );
    assert.strictEqual(Buffer.compare(fs.readFileSync(authPath(ctx)), liveRaw), 0);
    const meta = JSON.parse(fs.readFileSync(path.join(accountDir(ctx, 'reused'), 'meta.json'), 'utf8'));
    assert.strictEqual(meta.refused, true);
    assert.strictEqual(meta.refusedReason, 'HTTP 403');
  }

  // 2. HTTP 403 with empty error object {}
  {
    const ctx = setup();
    const p = writeLive(ctx, authFor('a@example.com', { refresh: 'FAKE-REFRESH-EMPTY-ERR' }));
    await assert.rejects(
      function () {
        return refreshAuth({
          authPath: p,
          fetch: async function () {
            return {
              ok: false,
              status: 403,
              json: async function () {
                return { error: {} };
              },
            };
          },
        });
      },
      function (e) {
        assert.strictEqual(e.code, 'CODEX_REFRESH_TRANSIENT');
        assert.strictEqual(e.refused, false);
        assert.ok(!e.message.includes('[object Object]'));
        return true;
      },
    );
  }

  // 3. HTTP 200 with missing access_token
  {
    const ctx = setup();
    const p = writeLive(ctx, authFor('a@example.com', { refresh: 'FAKE-REFRESH-MISSING-AT' }));
    await assert.rejects(
      function () {
        return refreshAuth({
          authPath: p,
          fetch: async function () {
            return {
              ok: true,
              status: 200,
              json: async function () {
                return {};
              },
            };
          },
        });
      },
      function (e) {
        assert.strictEqual(e.code, 'CODEX_REFRESH_TRANSIENT');
        return true;
      },
    );
  }

  // 4. Secret embedded inside error object message is redacted
  {
    const leakFixture = 'FAKE-REFRESH-ERR-OBJ-LEAK';
    const ctx = setup();
    const p = writeLive(ctx, authFor('a@example.com', { refresh: leakFixture }));
    await assert.rejects(
      function () {
        return refreshAuth({
          authPath: p,
          fetch: async function () {
            return {
              ok: false,
              status: 403,
              json: async function () {
                return { error: { code: 'refresh_token_reused', message: 'token ' + leakFixture + ' reused' } };
              },
            };
          },
        });
      },
      function (e) {
        assert.strictEqual(e.code, 'CODEX_REFRESH_REFUSED');
        assert.ok(e.message.includes('refresh_token_reused'));
        assert.ok(e.message.includes('[redacted]'));
        assert.ok(!e.message.includes(leakFixture));
        return true;
      },
    );
  }
});

function assertNoTokenChunk(text, token, chunkLen) {
  assert.ok(token.length >= chunkLen, 'fixture token must be at least ' + chunkLen + ' chars');
  for (let i = 0; i <= token.length - chunkLen; i++) {
    const piece = token.slice(i, i + chunkLen);
    assert.ok(!text.includes(piece), 'output must not contain token chunk: ' + piece);
  }
}

test('refreshAuth strips secrets before truncating network errors, handles empty messages, and guards edge cases', async function () {
  // 1. Refresh token crossing the 200-character cut in a fetch network error
  {
    const refreshToken = 'FAKE-REFRESH-CUT-BOUNDARY-TOKEN-99';
    const ctx = setup();
    const p = writeLive(ctx, authFor('a@example.com', { refresh: refreshToken }));
    const padding = 'x'.repeat(188) + ' ';
    await assert.rejects(
      function () {
        return refreshAuth({
          authPath: p,
          fetch: async function () {
            throw new Error(padding + refreshToken + ' tail');
          },
        });
      },
      function (e) {
        assert.strictEqual(e.code, 'CODEX_REFRESH_TRANSIENT');
        assert.strictEqual(e.transient, true);
        assert.strictEqual(e.refused, false);
        assert.ok(e.message.length <= 'token refresh request failed: '.length + 200);
        assertNoTokenChunk(e.message, refreshToken, 8);
        return true;
      },
    );
  }

  // 2. Access token crossing the 200-character cut in a fetch network error
  {
    const auth = authFor('a@example.com', { refresh: 'FAKE-REFRESH-ACCESS-CUT' });
    const accessToken = auth.tokens.access_token;
    const ctx = setup();
    const p = writeLive(ctx, auth);
    const padding = 'x'.repeat(188) + ' ';
    await assert.rejects(
      function () {
        return refreshAuth({
          authPath: p,
          fetch: async function () {
            throw new Error(padding + accessToken + ' tail');
          },
        });
      },
      function (e) {
        assert.strictEqual(e.code, 'CODEX_REFRESH_TRANSIENT');
        assertNoTokenChunk(e.message, accessToken, 8);
        return true;
      },
    );
  }

  // 3. Errors without a usable message still report "network error"
  {
    const ctx = setup();
    const p = writeLive(ctx, authFor('a@example.com', { refresh: 'FAKE-REFRESH-EMPTY-ERR-MSG' }));
    const emptyThrows = [new Error(), new Error(''), new Error('   \r\n\t  '), { message: '' }, {}, '', null];
    for (const thrown of emptyThrows) {
      await assert.rejects(
        function () {
          return refreshAuth({
            authPath: p,
            fetch: async function () {
              throw thrown;
            },
          });
        },
        function (e) {
          assert.strictEqual(e.code, 'CODEX_REFRESH_TRANSIENT');
          assert.strictEqual(e.message, 'token refresh request failed: network error');
          return true;
        },
      );
    }
  }

  // 4. Control character (line break) inside refresh token crossing char 200
  {
    const refreshToken = 'FAKE-REFRESH-CTRL-SPLIT-TOKEN-77';
    const ctx = setup();
    const p = writeLive(ctx, authFor('a@example.com', { refresh: refreshToken }));
    const padding = 'x'.repeat(188) + ' ';
    const splitWithNewline = refreshToken.slice(0, 10) + '\n' + refreshToken.slice(10);
    await assert.rejects(
      function () {
        return refreshAuth({
          authPath: p,
          fetch: async function () {
            throw new Error(padding + splitWithNewline + ' tail');
          },
        });
      },
      function (e) {
        assert.strictEqual(e.code, 'CODEX_REFRESH_TRANSIENT');
        assertNoTokenChunk(e.message, refreshToken, 8);
        return true;
      },
    );
  }

  // 5. URL-encoded token with special characters crossing char 200
  {
    const specialToken = 'FAKE-RT+SLASH/EQ=99';
    const encoded = encodeURIComponent(specialToken);
    const ctx = setup();
    const p = writeLive(ctx, authFor('a@example.com', { refresh: specialToken }));
    const padding = 'x'.repeat(188) + ' ';
    await assert.rejects(
      function () {
        return refreshAuth({
          authPath: p,
          fetch: async function () {
            throw new Error(padding + encoded + ' tail');
          },
        });
      },
      function (e) {
        assert.strictEqual(e.code, 'CODEX_REFRESH_TRANSIENT');
        assertNoTokenChunk(e.message, encoded, 8);
        assertNoTokenChunk(e.message, specialToken, 8);
        return true;
      },
    );
  }

  // 6. Repeated token and 30,000-character error message
  {
    const refreshToken = 'FAKE-REFRESH-REPEAT-LONG-MSG-55';
    const ctx = setup();
    const p = writeLive(ctx, authFor('a@example.com', { refresh: refreshToken }));
    const longMsg = 'a=' + refreshToken + ' ' + 'x'.repeat(30000) + refreshToken;
    await assert.rejects(
      function () {
        return refreshAuth({
          authPath: p,
          fetch: async function () {
            throw new Error(longMsg);
          },
        });
      },
      function (e) {
        assert.strictEqual(e.code, 'CODEX_REFRESH_TRANSIENT');
        assert.ok(e.message.length <= 'token refresh request failed: '.length + 200);
        assertNoTokenChunk(e.message, refreshToken, 8);
        return true;
      },
    );
  }

  // 7. extractRefreshError strips control-char-split token before truncating
  {
    const refreshToken = 'FAKE-REFRESH-DESC-CTRL-SPLIT-44';
    const ctx = setup();
    const p = writeLive(ctx, authFor('a@example.com', { refresh: refreshToken }));
    const splitDesc =
      'x'.repeat(188) + ' ' + refreshToken.slice(0, 10) + '\n' + refreshToken.slice(10) + ' ' + 'y'.repeat(250);
    await assert.rejects(
      function () {
        return refreshAuth({
          authPath: p,
          fetch: async function () {
            return {
              ok: false,
              status: 400,
              json: async function () {
                return { error: 'invalid_grant', error_description: splitDesc };
              },
            };
          },
        });
      },
      function (e) {
        assert.strictEqual(e.code, 'CODEX_REFRESH_REFUSED');
        assertNoTokenChunk(e.message, refreshToken, 8);
        return true;
      },
    );
  }

  // 8. identityFromAuth strips secrets embedded in claims crossing char 200
  {
    const refreshToken = 'FAKE-REFRESH-CLAIM-EMBEDDED-33';
    const exp = Math.floor(Date.now() / 1000) + 5 * 86400;
    const idToken = jwt({
      email: 'a@example.com',
      name: 'x'.repeat(188) + ' ' + refreshToken + ' tail',
      exp: exp,
    });
    const auth = {
      auth_mode: 'chatgpt',
      OPENAI_API_KEY: null,
      tokens: {
        id_token: idToken,
        access_token: jwt({ exp: exp }),
        refresh_token: refreshToken,
        account_id: 'acct-claim',
      },
    };
    const id = identityFromAuth(auth);
    assertNoTokenChunk(id.name || '', refreshToken, 8);
  }

  // 9. Timeout and empty/null JSON response stay transient failures
  {
    const ctx = setup();
    const p = writeLive(ctx, authFor('a@example.com', { refresh: 'FAKE-REFRESH-TIMEOUT-NULL' }));
    await assert.rejects(
      function () {
        return refreshAuth({
          authPath: p,
          timeoutMs: 20,
          fetch: function () {
            return new Promise(function () {
              /* never resolves */
            });
          },
        });
      },
      function (e) {
        assert.strictEqual(e.code, 'CODEX_REFRESH_TRANSIENT');
        assert.strictEqual(e.timedOut, true);
        return true;
      },
    );
    await assert.rejects(
      function () {
        return refreshAuth({
          authPath: p,
          fetch: async function () {
            return {
              ok: true,
              status: 200,
              json: async function () {
                return null;
              },
            };
          },
        });
      },
      function (e) {
        assert.strictEqual(e.code, 'CODEX_REFRESH_TRANSIENT');
        return true;
      },
    );
  }
});

function normalizePercentForTest(s) {
  return String(s).replace(/%[0-9a-fA-F]{2}/g, function (m) {
    return m.toUpperCase();
  });
}

function assertNoSecretPiece(text, secret, minLen) {
  const len = minLen || 12;
  const hay = normalizePercentForTest(text);
  const forms = [secret];
  try {
    const enc = encodeURIComponent(secret);
    if (enc && enc !== secret) forms.push(enc);
  } catch {
    /* ignore */
  }
  try {
    const formEnc = new URLSearchParams([['x', secret]]).toString().slice(2);
    if (formEnc && formEnc !== secret) forms.push(formEnc);
  } catch {
    /* ignore */
  }
  for (const form of forms) {
    const norm = normalizePercentForTest(form);
    if (norm.length < len) continue;
    for (let i = 0; i <= norm.length - len; i++) {
      const piece = norm.slice(i, i + len);
      assert.ok(!hay.includes(piece), 'output must not contain secret piece (' + len + '+ chars): ' + piece);
    }
  }
}

test('blank and tiny stored tokens do not hide invalid_grant or corrupt error text', async function () {
  const auth = {
    auth_mode: 'chatgpt',
    OPENAI_API_KEY: null,
    tokens: {
      id_token: 'a',
      access_token: ' ',
      refresh_token: 'FAKE-REFRESH-TINY-TOKENS-01',
      account_id: 'acct-tiny',
    },
    last_refresh: '2026-01-01T00:00:00.000Z',
  };
  const refusedFetch = async function () {
    return {
      ok: false,
      status: 403,
      json: async function () {
        return { error: 'invalid_grant', error_description: 'refresh token revoked' };
      },
    };
  };

  // refreshAuth recognizes HTTP 403 invalid_grant and leaves message intact
  {
    const ctx = setup();
    const p = writeLive(ctx, auth);
    await assert.rejects(
      function () {
        return refreshAuth({ authPath: p, fetch: refusedFetch });
      },
      function (e) {
        assert.strictEqual(e.code, 'CODEX_REFRESH_REFUSED');
        assert.strictEqual(e.refused, true);
        assert.ok(e.message.includes('invalid_grant'), 'expected invalid_grant in: ' + e.message);
        assert.ok(e.message.includes('refresh token revoked'), 'expected description in: ' + e.message);
        assert.ok(!e.message.includes('[redacted]'), 'unexpected [redacted] in: ' + e.message);
        return true;
      },
    );
  }

  // switchTo also treats the HTTP 403 invalid_grant as refused (not transient)
  {
    const ctx = setup();
    writeCapture(ctx, 'tiny', auth);
    await assert.rejects(
      function () {
        return switchTo(ctx, 'tiny', { running: [], fetch: refusedFetch, now: '2026-12-20T12:00:00.000Z' });
      },
      function (e) {
        assert.strictEqual(e.code, 'CODEX_SWITCH_REFUSED');
        assert.strictEqual(e.refused, true);
        return true;
      },
    );
  }
});

test('refreshAuth strips secret pieces, lower-case escapes, JWT segments, and wrapped tokens for all credential fields', async function () {
  const auth = {
    auth_mode: 'chatgpt',
    OPENAI_API_KEY: 'FAKE-AK-HDR+A/B=1.FAKE-AK-MID-SEG+C/D=2.FAKE-AK-SIG+E/F=3',
    tokens: {
      refresh_token: 'FAKE-RT-HDR+A/B=1.FAKE-RT-MID-SEG+C/D=2.FAKE-RT-SIG+E/F=3',
      access_token: 'FAKE-AT-HDR+A/B=1.FAKE-AT-MID-SEG+C/D=2.FAKE-AT-SIG+E/F=3',
      id_token: 'FAKE-ID-HDR+A/B=1.FAKE-ID-MID-SEG+C/D=2.FAKE-ID-SIG+E/F=3',
      account_id: 'acct-table',
    },
    last_refresh: '2026-01-01T00:00:00.000Z',
  };
  const fields = [
    ['refresh_token', auth.tokens.refresh_token],
    ['access_token', auth.tokens.access_token],
    ['id_token', auth.tokens.id_token],
    ['OPENAI_API_KEY', auth.OPENAI_API_KEY],
  ];
  const variantsOf = function (sec) {
    return [
      [
        'lowercase-escape',
        encodeURIComponent(sec).replace(/%[0-9A-F]{2}/g, function (m) {
          return m.toLowerCase();
        }),
      ],
      ['first-40', sec.slice(0, 40)],
      ['jwt-middle-segment', sec.split('.')[1]],
      ['wrapped-20-nl', sec.match(/.{1,20}/g).join('\n')],
      ['wrapped-20-nl-indent', sec.match(/.{1,20}/g).join('\n  ')],
    ];
  };
  const ctx = setup();
  const p = writeLive(ctx, auth);

  for (const [fieldName, secret] of fields) {
    for (const [variantName, variant] of variantsOf(secret)) {
      const leakedText = 'leaked: ' + variant + ' end';

      // Path A: server JSON payload message
      await assert.rejects(
        function () {
          return refreshAuth({
            authPath: p,
            fetch: async function () {
              return {
                ok: false,
                status: 500,
                json: async function () {
                  return { error: { code: 'upstream', message: leakedText } };
                },
              };
            },
          });
        },
        function (e) {
          assert.strictEqual(e.code, 'CODEX_REFRESH_TRANSIENT', fieldName + '/' + variantName + '/payload');
          assertNoSecretPiece(e.message, secret, 12);
          return true;
        },
      );

      // Path B: error thrown by fetch
      await assert.rejects(
        function () {
          return refreshAuth({
            authPath: p,
            fetch: async function () {
              throw new Error(leakedText);
            },
          });
        },
        function (e) {
          assert.strictEqual(e.code, 'CODEX_REFRESH_TRANSIENT', fieldName + '/' + variantName + '/fetch');
          assertNoSecretPiece(e.message, secret, 12);
          return true;
        },
      );
    }
  }
});

test('non-secret text and 11-char overlap pass unchanged; 12-char overlap and 8-11 char whole secrets are redacted', async function () {
  const refreshToken = 'FAKE-BOUNDARY-TOKEN-1234567890';
  const shortApiKey = 'FAKE-9999';
  const auth = {
    auth_mode: 'chatgpt',
    OPENAI_API_KEY: shortApiKey,
    tokens: {
      refresh_token: refreshToken,
      access_token: 'FAKE-BOUNDARY-ACCESS-TOKEN-999',
      id_token: 'FAKE-BOUNDARY-ID-TOKEN-888888',
      account_id: 'acct-boundary',
    },
    last_refresh: '2026-01-01T00:00:00.000Z',
  };
  const ctx = setup();
  const p = writeLive(ctx, auth);

  const checkBoth = async function (inputMsg, expectedFragment) {
    await assert.rejects(
      function () {
        return refreshAuth({
          authPath: p,
          fetch: async function () {
            return {
              ok: false,
              status: 500,
              json: async function () {
                return { error: { code: 'upstream', message: inputMsg } };
              },
            };
          },
        });
      },
      function (e) {
        assert.strictEqual(e.message, 'token refresh rejected (HTTP 500): upstream: ' + expectedFragment);
        return true;
      },
    );
    await assert.rejects(
      function () {
        return refreshAuth({
          authPath: p,
          fetch: async function () {
            throw new Error(inputMsg);
          },
        });
      },
      function (e) {
        assert.strictEqual(e.message, 'token refresh request failed: ' + expectedFragment);
        return true;
      },
    );
  };

  // (a) No secret
  await checkBoth('upstream service temporarily unavailable', 'upstream service temporarily unavailable');
  // (b) 11-character overlap passes unchanged
  await checkBoth('near ' + refreshToken.slice(0, 11) + ' ok', 'near ' + refreshToken.slice(0, 11) + ' ok');
  // (c) 12-character overlap is redacted
  await checkBoth('near ' + refreshToken.slice(0, 12) + ' ok', 'near [redacted] ok');
  // (d) 9-character secret is redacted whole only (8-char prefix passes unchanged)
  await checkBoth('near ' + shortApiKey.slice(0, 8) + ' ok', 'near ' + shortApiKey.slice(0, 8) + ' ok');
  await checkBoth('near ' + shortApiKey + ' ok', 'near [redacted] ok');
});

test('server message holding the token beside refresh_token_reused is still classified as refused', async function () {
  // 4a: token beside refresh_token_reused in HTTP 403 message
  {
    const refreshToken = 'FAKE-REFRESH-BESIDE-REUSED-01';
    const ctx = setup();
    const p = writeLive(ctx, authFor('a@example.com', { refresh: refreshToken }));
    await assert.rejects(
      function () {
        return refreshAuth({
          authPath: p,
          fetch: async function () {
            return {
              ok: false,
              status: 403,
              json: async function () {
                return { error: { message: 'token ' + refreshToken + ' refresh_token_reused' } };
              },
            };
          },
        });
      },
      function (e) {
        assert.strictEqual(e.code, 'CODEX_REFRESH_REFUSED');
        assert.strictEqual(e.refused, true);
        assert.ok(e.message.includes('refresh_token_reused'));
        assert.ok(e.message.includes('[redacted]'));
        assertNoSecretPiece(e.message, refreshToken, 12);
        return true;
      },
    );
  }

  // 4b: refresh_token_reused placed past the 400-character message cut
  {
    const refreshToken = 'FAKE-REFRESH-PAST-CUT-REUSED-02';
    const ctx = setup();
    const p = writeLive(ctx, authFor('a@example.com', { refresh: refreshToken }));
    await assert.rejects(
      function () {
        return refreshAuth({
          authPath: p,
          fetch: async function () {
            return {
              ok: false,
              status: 403,
              json: async function () {
                return {
                  error: {
                    code: 'access_denied',
                    message: 'x'.repeat(400) + ' ' + refreshToken + ' refresh_token_reused',
                  },
                };
              },
            };
          },
        });
      },
      function (e) {
        assert.strictEqual(e.code, 'CODEX_REFRESH_REFUSED');
        assert.strictEqual(e.refused, true);
        assertNoSecretPiece(e.message, refreshToken, 12);
        return true;
      },
    );
  }

  // 4c: token overlapping refresh_token_reused itself must still classify HTTP 403 as refused
  {
    const refreshToken = 'FAKE-refresh_token_reused-OVERLAP-01';
    const ctx = setup();
    const p = writeLive(ctx, authFor('a@example.com', { refresh: refreshToken }));
    await assert.rejects(
      function () {
        return refreshAuth({
          authPath: p,
          fetch: async function () {
            return {
              ok: false,
              status: 403,
              json: async function () {
                return { error: { message: 'token ' + refreshToken + ' refresh_token_reused' } };
              },
            };
          },
        });
      },
      function (e) {
        assert.strictEqual(e.code, 'CODEX_REFRESH_REFUSED');
        assert.strictEqual(e.refused, true);
        assertNoSecretPiece(e.message, refreshToken, 12);
        return true;
      },
    );
  }
});

// FAB-5760: the server ends the old refresh token when it answers, so the new one must survive a failed write.
function rotatingFetch(email, refresh, seen) {
  return async function (_url, init) {
    if (seen) seen.push(new URLSearchParams(init.body).get('refresh_token'));
    const t = authFor(email).tokens;
    return {
      ok: true,
      status: 200,
      json: async () => ({ access_token: t.access_token, id_token: t.id_token, refresh_token: refresh }),
    };
  };
}
// Writes that carry `text` below `prefix` fail with ENOSPC until the returned function is called.
function failWrites(t, prefix, text) {
  const real = fs.writeFileSync;
  const undo = () => (fs.writeFileSync = real);
  fs.writeFileSync = function (p, data) {
    if (String(p).startsWith(prefix) && String(data).includes(text))
      throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
    return real.apply(fs, arguments);
  };
  t.after(undo);
  return undo;
}
const refreshOf = (file) => JSON.parse(fs.readFileSync(file, 'utf8')).tokens.refresh_token;
const savedFile = (ctx, slug) => path.join(accountDir(ctx, slug), 'auth.json');

test('a renewed login whose live write fails is kept in the saved copy, and the next switch uses it', async function (t) {
  for (const liveEmail of ['live@example.com', 'b@example.com']) {
    const ctx = setup();
    writeLive(ctx, authFor(liveEmail, { refresh: 'FAKE-REFRESH-LIVE-OLD' }));
    writeCapture(ctx, 'b', authFor('b@example.com', { refresh: 'FAKE-REFRESH-LIVE-OLD' }));
    const undo = failWrites(t, authPath(ctx), 'FAKE-REFRESH-NEW');
    const opts = {
      running: [],
      now: '2026-02-01T00:00:00.000Z',
      fetch: rotatingFetch('b@example.com', 'FAKE-REFRESH-NEW'),
    };
    await assert.rejects(switchTo(ctx, 'b', opts), function (e) {
      assert.strictEqual(e.code, 'CODEX_LIVE_WRITE');
      assert.match(e.message, /kept in the saved copy 'b'.*keyflip chatgpt switch b/);
      assert.match(e.message, /ENOSPC/);
      assert.ok(!e.message.includes('FAKE-REFRESH'));
      return true;
    });
    undo();
    assert.strictEqual(refreshOf(savedFile(ctx, 'b')), 'FAKE-REFRESH-NEW');
    assert.strictEqual(refreshOf(authPath(ctx)), 'FAKE-REFRESH-LIVE-OLD', 'the previous live file is back');

    // the older live file of the same account must not be saved over the renewed login, nor offered to the server
    const seen = [];
    const again = await switchTo(ctx, 'b', {
      running: [],
      now: '2026-02-02T00:00:00.000Z',
      fetch: rotatingFetch('b@example.com', 'FAKE-REFRESH-NEWER', seen),
    });
    assert.strictEqual(again.verified, 'refresh');
    assert.deepStrictEqual(seen, ['FAKE-REFRESH-NEW']);
    assert.strictEqual(refreshOf(authPath(ctx)), 'FAKE-REFRESH-NEWER');
  }
});

test('a switch whose saved copy cannot be written says that the renewed login is only in the live file', async function (t) {
  const ctx = setup();
  writeLive(ctx, authFor('live@example.com', { refresh: 'FAKE-REFRESH-LIVE' }));
  writeCapture(ctx, 'b', authFor('b@example.com', { refresh: 'FAKE-REFRESH-B-OLD' }));
  failWrites(t, accountDir(ctx, 'b'), 'FAKE-REFRESH-NEW');
  await assert.rejects(
    switchTo(ctx, 'b', { running: [], fetch: rotatingFetch('b@example.com', 'FAKE-REFRESH-NEW') }),
    function (e) {
      assert.strictEqual(e.code, 'CODEX_SAVED_WRITE');
      assert.match(e.message, /switched to 'b'.*only in .*keyflip chatgpt capture b/);
      return true;
    },
  );
  assert.strictEqual(refreshOf(authPath(ctx)), 'FAKE-REFRESH-NEW');
});

test('refreshLive keeps a renewed login it cannot write, in the saved copy or in a backup, and puts it in place later', async function (t) {
  const due = { exp: Math.floor(Date.parse('2026-01-01T01:00:00Z') / 1000), refresh: 'FAKE-REFRESH-OLD' };
  const opts = (seen) => ({
    running: [],
    now: '2026-01-02T00:00:00.000Z',
    fetch: rotatingFetch('a@example.com', 'FAKE-REFRESH-NEW', seen),
  });
  const ctx = setup();
  writeLive(ctx, authFor('a@example.com', due));
  writeCapture(ctx, 'a', authFor('a@example.com', due));
  let undo = failWrites(t, authPath(ctx), 'FAKE-REFRESH-NEW');
  await assert.rejects(refreshLive(ctx, opts()), { code: 'CODEX_LIVE_WRITE', message: /kept in the saved copy 'a'/ });
  undo();
  assert.strictEqual(refreshOf(savedFile(ctx, 'a')), 'FAKE-REFRESH-NEW');
  const seen = [];
  const r = await refreshLive(ctx, opts(seen));
  assert.deepStrictEqual([r.refreshed, r.restoredFrom, seen], [true, 'a', []], 'the dead token is not sent again');
  assert.strictEqual(refreshOf(authPath(ctx)), 'FAKE-REFRESH-NEW');
  assert.strictEqual(refreshOf(r.backup), 'FAKE-REFRESH-OLD', 'the replaced live login is backed up');
  assert.strictEqual(listBackups(ctx)[0].path, r.backup);
  assertPrivateMode(r.backup);

  const bare = setup(); // no saved copy at all
  writeLive(bare, authFor('a@example.com', due));
  undo = failWrites(t, authPath(bare), 'FAKE-REFRESH-NEW');
  await assert.rejects(refreshLive(bare, opts()), {
    code: 'CODEX_LIVE_WRITE',
    message: /kept in a backup.*backups restore/,
  });
  undo();
  assert.strictEqual(refreshOf(listBackups(bare)[0].path), 'FAKE-REFRESH-NEW');
});

test('refreshLive leaves the live login alone when it cannot be backed up before a newer saved copy replaces it', async function (t) {
  const ctx = setup();
  const exp = Math.floor(Date.parse('2026-01-01T01:00:00Z') / 1000);
  writeLive(ctx, authFor('a@example.com', { exp: exp, refresh: 'FAKE-REFRESH-LIVE' }));
  const newer = authFor('a@example.com', { refresh: 'FAKE-REFRESH-OTHER-MAC' });
  newer.last_refresh = '2026-06-01T00:00:00.000Z';
  writeCapture(ctx, 'a', newer);
  failWrites(t, path.join(ctx.configDir, 'backups'), 'FAKE-REFRESH-LIVE');
  await assert.rejects(refreshLive(ctx, { running: [], now: '2026-02-01T00:00:00.000Z' }), { code: 'ENOSPC' });
  assert.strictEqual(refreshOf(authPath(ctx)), 'FAKE-REFRESH-LIVE');
});

test('a switch whose renewed login fits neither the live file nor the saved copy keeps it in a backup', async function (t) {
  const ctx = setup();
  writeLive(ctx, authFor('live@example.com', { refresh: 'FAKE-REFRESH-LIVE' }));
  writeCapture(ctx, 'b', authFor('b@example.com', { refresh: 'FAKE-REFRESH-B-OLD' }));
  const undoLive = failWrites(t, authPath(ctx), 'FAKE-REFRESH-NEW');
  const undoSaved = failWrites(t, accountDir(ctx, 'b'), 'FAKE-REFRESH-NEW');
  let error;
  await assert.rejects(
    switchTo(ctx, 'b', { running: [], fetch: rotatingFetch('b@example.com', 'FAKE-REFRESH-NEW') }),
    function (e) {
      error = e;
      assert.strictEqual(e.code, 'CODEX_LIVE_WRITE');
      assert.match(e.message, /renewed login is kept in a backup.*backups restore/);
      assert.ok(!e.message.includes('FAKE-REFRESH'));
      return true;
    },
  );
  undoSaved();
  undoLive();
  assert.strictEqual(refreshOf(error.renewedBackup), 'FAKE-REFRESH-NEW');
  assert.strictEqual(refreshOf(error.backup), 'FAKE-REFRESH-LIVE', 'the login that was live has its own backup');
  assert.strictEqual(refreshOf(authPath(ctx)), 'FAKE-REFRESH-LIVE');
  assertPrivateMode(error.renewedBackup);
});

test('two people of one workspace: the live login of one is not used for the other', async function () {
  const ctx = setup();
  const shared = { accountId: 'FAKE-workspace' };
  writeLive(ctx, authFor('ann@example.com', Object.assign({ refresh: 'FAKE-REFRESH-ANN' }, shared)));
  writeCapture(ctx, 'bob', authFor('bob@example.com', Object.assign({ refresh: 'FAKE-REFRESH-BOB' }, shared)));
  const seen = [];
  const r = await switchTo(ctx, 'bob', {
    running: [],
    fetch: rotatingFetch('bob@example.com', 'FAKE-REFRESH-BOB-NEW', seen),
  });
  assert.strictEqual(r.verified, 'refresh');
  assert.deepStrictEqual(seen, ['FAKE-REFRESH-BOB']);
  assert.strictEqual(refreshOf(savedFile(ctx, 'bob')), 'FAKE-REFRESH-BOB-NEW');
  const ann = listCaptures(ctx).filter((c) => c.email === 'ann@example.com');
  assert.deepStrictEqual(
    ann.map((c) => refreshOf(savedFile(ctx, c.slug))),
    ['FAKE-REFRESH-ANN'],
    'and hers is saved as hers',
  );
});

test('without an e-mail a shared workspace is no match: the person or the very same token decides', async function () {
  const bare = function (user, o) {
    const a = authFor('x@example.com', Object.assign({ accountId: 'FAKE-workspace' }, o));
    const claims = user ? { 'https://api.openai.com/auth': { chatgpt_user_id: user } } : {};
    const exp = Math.floor(Date.now() / 1000) + 5 * 86400;
    a.tokens.id_token = jwt(Object.assign({ exp: exp }, claims));
    a.tokens.access_token = jwt(Object.assign({ exp: exp }, claims));
    return a;
  };
  const go = async function (live, saved) {
    const ctx = setup();
    writeLive(ctx, live);
    writeCapture(ctx, 'bob', saved);
    const stale = listCaptures(ctx)[0].staleReason;
    const seen = [];
    const r = await switchTo(ctx, 'bob', {
      running: [],
      fetch: rotatingFetch('bob@example.com', 'FAKE-REFRESH-NEXT', seen),
    });
    return { sent: seen[0], stale: stale, kept: refreshOf(r.backup) };
  };
  const newer = '2026-02-01T00:00:00.000Z';
  const bob = bare('user-bob', { refresh: 'FAKE-REFRESH-BOB' });
  // a colleague, an unknown person, and a person only one side knows: bob's own login goes to the server
  for (const user of ['user-ann', null]) {
    for (const saved of [bob, bare(null, { refresh: 'FAKE-REFRESH-BOB' })]) {
      const r = await go(bare(user, { refresh: 'FAKE-REFRESH-LIVE', lastRefresh: newer }), saved);
      assert.deepStrictEqual(r, { sent: 'FAKE-REFRESH-BOB', stale: null, kept: 'FAKE-REFRESH-LIVE' }, String(user));
    }
  }
  // bob himself
  const own = await go(bare('user-bob', { refresh: 'FAKE-REFRESH-LIVE', lastRefresh: newer }), bob);
  assert.strictEqual(own.sent, 'FAKE-REFRESH-LIVE');
  assert.strictEqual(own.stale, 'live refresh token changed');

  // nobody known on either side, but the very same token: one login
  const same = await go(
    bare(null, { refresh: 'FAKE-REFRESH-SAME', lastRefresh: newer }),
    bare(null, { refresh: 'FAKE-REFRESH-SAME' }),
  );
  assert.strictEqual(same.sent, 'FAKE-REFRESH-SAME');
  assert.strictEqual(same.stale, 'live last_refresh is newer');

  // a saved API key is never "the renewed copy" of a login, whatever else its file still holds
  const key = Object.assign(authFor('bob@example.com', { refresh: 'FAKE-REFRESH-KEY', lastRefresh: newer }), {
    auth_mode: 'apikey',
  });
  const c2 = setup();
  writeLive(c2, authFor('bob@example.com', { refresh: 'FAKE-REFRESH-BOB' }));
  writeCapture(c2, 'key', key);
  const sent = [];
  await refreshLive(c2, { force: true, running: [], fetch: rotatingFetch('bob@example.com', 'FAKE-NEXT', sent) });
  assert.deepStrictEqual(sent, ['FAKE-REFRESH-BOB']);

  // refreshLive() does not put a colleague's newer saved login in place either
  const ctx = setup();
  writeLive(ctx, bare('user-ann', { refresh: 'FAKE-REFRESH-ANN' }));
  writeCapture(ctx, 'bob', bare('user-bob', { refresh: 'FAKE-REFRESH-BOB', lastRefresh: newer }));
  const seen = [];
  await refreshLive(ctx, {
    force: true,
    running: [],
    fetch: rotatingFetch('ann@example.com', 'FAKE-REFRESH-ANN-NEW', seen),
  });
  assert.deepStrictEqual(seen, ['FAKE-REFRESH-ANN']);
  assert.strictEqual(refreshOf(savedFile(ctx, 'bob')), 'FAKE-REFRESH-BOB');
});

test('a live file that does not say when it was refreshed does not write over a renewed saved login', async function () {
  const sec = (iso) => Math.floor(Date.parse(iso) / 1000);
  const undated = function (o) {
    const a = authFor('b@example.com', o);
    delete a.last_refresh;
    return a;
  };
  const go = async function (live, saved) {
    const ctx = setup();
    writeLive(ctx, live);
    writeCapture(ctx, 'b', saved);
    const seen = [];
    await switchTo(ctx, 'b', { running: [], fetch: rotatingFetch('b@example.com', 'FAKE-REFRESH-NEXT', seen) });
    return seen;
  };
  const saved = authFor('b@example.com', { refresh: 'FAKE-REFRESH-SAVED', exp: sec('2027-03-01T00:00:00Z') });
  // the saved copy is the renewed one
  const old = undated({ refresh: 'FAKE-REFRESH-LIVE', exp: sec('2027-02-01T00:00:00Z') });
  assert.deepStrictEqual(await go(old, saved), ['FAKE-REFRESH-SAVED']);
  // the live login is newer: a sign-in made since
  const fresh = undated({ refresh: 'FAKE-REFRESH-LIVE', exp: sec('2027-04-01T00:00:00Z') });
  assert.deepStrictEqual(await go(fresh, saved), ['FAKE-REFRESH-LIVE']);
});

test('backups of one second: none replaces another, and the list keeps the order they were written in', function () {
  const ctx = setup();
  const dir = path.join(ctx.configDir, 'backups');
  const made = [];
  for (let i = 0; i < 12; i++) {
    writeLive(ctx, authFor('n' + i + '@example.com', { refresh: 'FAKE-REFRESH-' + i }));
    made.push(writeNewBackup(dir, 'codex-auth-20260201T000000', '.json', fs.readFileSync(authPath(ctx))));
  }
  assert.strictEqual(new Set(made).size, 12);
  assert.deepStrictEqual(
    listBackups(ctx).map((b) => b.email),
    Array.from({ length: 12 }, (_, i) => 'n' + (11 - i) + '@example.com'),
  );
});
