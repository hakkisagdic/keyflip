// Remote MCP (`keyflip mcp --http`): auth, OAuth 2.1 + PKCE, lockout, token lifetime, exposure filter,
// DNS-rebinding guard and parity with stdio. Every secret here is a FAKE- value in a temp config dir.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import http from 'http';
import crypto from 'crypto';
import { PassThrough } from 'stream';
import { fileURLToPath } from 'url';
import * as _child_process from 'child_process';
import { makeCtx } from './helpers.js';
import * as _mcp from '../src/mcp.js';
import * as _mcphttp from '../src/mcphttp.js';
import * as _mcpauth from '../src/mcpauth.js';
import * as _mcpexpose from '../src/mcpexpose.js';
import * as _mcpstale from '../src/mcpstale.js';
import * as _secretpaths from '../src/secretpaths.js';
import * as logmod from '../src/log.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(__dirname, '..', 'bin', 'keyflip.js');
const PASSWORD = 'FAKE-correct-horse-battery';
const REDIRECT = 'http://127.0.0.1:9/callback';

function mkctx() {
  const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'keyflip-mcphttp-'));
  const ctx = makeCtx({ home: home });
  return ctx;
}

function readonlySet() {
  return _mcpexpose.resolve(_mcp.TOOLS, 'readonly').names;
}

async function startServer(ctx, extra) {
  _mcpauth.setPassword(ctx, PASSWORD);
  const clock = { t: Date.now() };
  const srv = await _mcphttp.start(
    ctx,
    Object.assign(
      {
        port: 0,
        allowedTools: readonlySet(),
        now: function () {
          return clock.t;
        },
        staleTracker: _mcpstale.createTracker({ disabled: true }),
      },
      extra || {},
    ),
  );
  srv.clock = clock;
  return srv;
}

function req(srv, method, p, opts) {
  opts = opts || {};
  return new Promise(function (resolve, reject) {
    const headers = Object.assign({ Host: '127.0.0.1:' + srv.port }, opts.headers || {});
    let body = opts.body;
    if (opts.form) {
      body = new URLSearchParams(opts.form).toString();
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
    } else if (opts.json !== undefined) {
      body = JSON.stringify(opts.json);
      headers['Content-Type'] = 'application/json';
    }
    const r = http.request(
      { host: '127.0.0.1', port: srv.port, method: method, path: p, headers: headers },
      function (res) {
        const chunks = [];
        res.on('data', function (c) {
          chunks.push(c);
        });
        res.on('end', function () {
          const text = Buffer.concat(chunks).toString('utf8');
          let json;
          try {
            json = JSON.parse(text);
          } catch {
            json = null;
          }
          resolve({ status: res.statusCode, headers: res.headers, text: text, json: json });
        });
      },
    );
    r.on('error', reject);
    if (body) r.write(body);
    r.end();
  });
}

function pkcePair() {
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  return { verifier: verifier, challenge: challenge };
}

async function register(srv) {
  const r = await req(srv, 'POST', '/register', { json: { client_name: 'FAKE-client', redirect_uris: [REDIRECT] } });
  assert.strictEqual(r.status, 201, r.text);
  return r.json.client_id;
}

function authorizeForm(clientId, pk, password) {
  return {
    response_type: 'code',
    client_id: clientId,
    redirect_uri: REDIRECT,
    code_challenge: pk.challenge,
    code_challenge_method: 'S256',
    state: 'FAKE-state',
    password: password,
  };
}

async function login(srv) {
  const clientId = await register(srv);
  const pk = pkcePair();
  const a = await req(srv, 'POST', '/authorize', { form: authorizeForm(clientId, pk, PASSWORD) });
  assert.strictEqual(a.status, 302, a.text);
  const loc = new URL(a.headers.location);
  const code = loc.searchParams.get('code');
  const t = await req(srv, 'POST', '/token', {
    form: {
      grant_type: 'authorization_code',
      code: code,
      redirect_uri: REDIRECT,
      client_id: clientId,
      code_verifier: pk.verifier,
    },
  });
  assert.strictEqual(t.status, 200, t.text);
  return { clientId: clientId, tokens: t.json };
}

async function mcpInit(srv, token) {
  const r = await req(srv, 'POST', '/mcp', {
    headers: { Authorization: 'Bearer ' + token, Accept: 'application/json, text/event-stream' },
    json: {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } },
    },
  });
  return r;
}
async function mcpCall(srv, token, sid, msg) {
  return req(srv, 'POST', '/mcp', {
    headers: {
      Authorization: 'Bearer ' + token,
      Accept: 'application/json, text/event-stream',
      'Mcp-Session-Id': sid,
      'MCP-Protocol-Version': '2025-06-18',
    },
    json: msg,
  });
}

test('mcp-http: refuses to start without a password', async function () {
  const ctx = mkctx();
  await assert.rejects(_mcphttp.start(ctx, { port: 0, allowedTools: readonlySet() }), /keyflip mcp passwd/);
});

test('mcp-http: CLI --http without a password exits with a clear message', function () {
  const ctx = mkctx();
  const r = _child_process.spawnSync(process.execPath, [BIN, 'mcp', '--http', '--port', '0'], {
    encoding: 'utf8',
    env: Object.assign({}, process.env, {
      HOME: ctx.home,
      USERPROFILE: ctx.home,
      KEYFLIP_CONFIG_DIR: ctx.configDir,
      XDG_CONFIG_HOME: path.join(ctx.home, '.config'),
    }),
    timeout: 20000,
  });
  assert.notStrictEqual(r.status, 0);
  assert.match(r.stderr, /keyflip mcp passwd/);
});

test('mcp-http: 401 without auth, with WWW-Authenticate resource_metadata', async function () {
  const ctx = mkctx();
  const srv = await startServer(ctx);
  try {
    const r = await req(srv, 'POST', '/mcp', { json: { jsonrpc: '2.0', id: 1, method: 'tools/list' } });
    assert.strictEqual(r.status, 401);
    assert.match(
      r.headers['www-authenticate'],
      /^Bearer resource_metadata="http:\/\/127\.0\.0\.1:\d+\/\.well-known\/oauth-protected-resource"/,
    );
    const bad = await req(srv, 'POST', '/mcp', {
      headers: { Authorization: 'Bearer kfa_FAKE-not-a-token' },
      json: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    });
    assert.strictEqual(bad.status, 401);
    assert.match(bad.headers['www-authenticate'], /error="invalid_token"/);
    const get = await req(srv, 'GET', '/mcp');
    assert.strictEqual(get.status, 401);
  } finally {
    await srv.close();
  }
});

test('mcp-http: full OAuth 2.1 flow with PKCE, then MCP over the session; refresh rotates', async function () {
  const ctx = mkctx();
  logmod.init(ctx.configDir, false);
  const srv = await startServer(ctx);
  try {
    const pr = await req(srv, 'GET', '/.well-known/oauth-protected-resource');
    assert.strictEqual(pr.status, 200);
    assert.strictEqual(pr.json.resource, srv.baseUrl + '/mcp');
    assert.deepStrictEqual(pr.json.authorization_servers, [srv.baseUrl]);
    const as = await req(srv, 'GET', '/.well-known/oauth-authorization-server');
    assert.deepStrictEqual(as.json.code_challenge_methods_supported, ['S256']);
    assert.ok(as.json.registration_endpoint && as.json.revocation_endpoint);

    const clientId = await register(srv);
    const pk = pkcePair();
    const q = new URLSearchParams(authorizeForm(clientId, pk, ''));
    q.delete('password');
    const page = await req(srv, 'GET', '/authorize?' + q.toString());
    assert.strictEqual(page.status, 200);
    assert.match(page.text, /type="password"/);
    assert.strictEqual(page.headers['x-frame-options'], 'DENY');

    // redirect_uri must match exactly: a mismatch is shown, never redirected.
    const q2 = new URLSearchParams(q);
    q2.set('redirect_uri', REDIRECT + 'x');
    const mism = await req(srv, 'GET', '/authorize?' + q2.toString());
    assert.strictEqual(mism.status, 400);
    assert.ok(!mism.headers.location);
    // PKCE is required.
    const q3 = new URLSearchParams(q);
    q3.delete('code_challenge');
    const nopk = await req(srv, 'GET', '/authorize?' + q3.toString());
    assert.strictEqual(nopk.status, 302);
    assert.strictEqual(new URL(nopk.headers.location).searchParams.get('error'), 'invalid_request');

    const a = await req(srv, 'POST', '/authorize', { form: authorizeForm(clientId, pk, PASSWORD) });
    assert.strictEqual(a.status, 302);
    const loc = new URL(a.headers.location);
    assert.strictEqual(loc.origin + loc.pathname, REDIRECT);
    assert.strictEqual(loc.searchParams.get('state'), 'FAKE-state');
    const code = loc.searchParams.get('code');

    // Wrong verifier: rejected, and the code is spent.
    const wrong = await req(srv, 'POST', '/token', {
      form: {
        grant_type: 'authorization_code',
        code: code,
        redirect_uri: REDIRECT,
        client_id: clientId,
        code_verifier: pkcePair().verifier,
      },
    });
    assert.strictEqual(wrong.status, 400);
    assert.strictEqual(wrong.json.error, 'invalid_grant');
    const again = await req(srv, 'POST', '/token', {
      form: {
        grant_type: 'authorization_code',
        code: code,
        redirect_uri: REDIRECT,
        client_id: clientId,
        code_verifier: pk.verifier,
      },
    });
    assert.strictEqual(again.status, 400, 'a code is one-use');

    const { tokens } = await login(srv);
    assert.strictEqual(tokens.token_type, 'Bearer');
    assert.strictEqual(tokens.expires_in, 3600);
    assert.ok(tokens.refresh_token);

    const init = await mcpInit(srv, tokens.access_token);
    assert.strictEqual(init.status, 200, init.text);
    assert.strictEqual(init.json.result.serverInfo.name, 'keyflip');
    const sid = init.headers['mcp-session-id'];
    assert.ok(sid);
    const noSid = await req(srv, 'POST', '/mcp', {
      headers: { Authorization: 'Bearer ' + tokens.access_token },
      json: { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    });
    assert.strictEqual(noSid.status, 400);
    const notif = await mcpCall(srv, tokens.access_token, sid, { jsonrpc: '2.0', method: 'notifications/initialized' });
    assert.strictEqual(notif.status, 202);
    const list = await mcpCall(srv, tokens.access_token, sid, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
    assert.strictEqual(list.status, 200);
    assert.strictEqual(list.json.result.tools.length, readonlySet().size);
    const call = await mcpCall(srv, tokens.access_token, sid, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'keyflip_config_get', arguments: { key: 'autoswitch.threshold' } },
    });
    assert.strictEqual(call.status, 200);
    assert.strictEqual(call.json.result.isError, false, call.text);
    // SSE when the client only accepts a stream.
    const sse = await req(srv, 'POST', '/mcp', {
      headers: { Authorization: 'Bearer ' + tokens.access_token, Accept: 'text/event-stream', 'Mcp-Session-Id': sid },
      json: { jsonrpc: '2.0', id: 4, method: 'ping' },
    });
    assert.match(sse.headers['content-type'], /text\/event-stream/);
    assert.match(sse.text, /^event: message\ndata: \{"jsonrpc":"2.0","id":4,"result":\{\}\}\n\n$/);

    // The audit log names client and tool, never the arguments.
    const log = fs.readFileSync(path.join(ctx.configDir, 'logs', 'keyflip.log'), 'utf8');
    assert.match(log, /mcp-http call client=kfc_[0-9a-f]+ tool=keyflip_config_get/);
    assert.ok(log.indexOf('autoswitch.threshold') === -1);
    assert.ok(log.indexOf(PASSWORD) === -1);

    // Rotating refresh: the new pair works, the spent refresh token fails and kills the family.
    const ref = await req(srv, 'POST', '/token', {
      form: {
        grant_type: 'refresh_token',
        refresh_token: tokens.refresh_token,
        client_id: (await login(srv)).clientId,
      },
    });
    assert.strictEqual(ref.status, 400, 'a refresh token is bound to its client');
    const loginB = await login(srv);
    const r1 = await req(srv, 'POST', '/token', {
      form: { grant_type: 'refresh_token', refresh_token: loginB.tokens.refresh_token, client_id: loginB.clientId },
    });
    assert.strictEqual(r1.status, 200, r1.text);
    assert.notStrictEqual(r1.json.refresh_token, loginB.tokens.refresh_token);
    assert.strictEqual((await mcpInit(srv, r1.json.access_token)).status, 200);
    const reuse = await req(srv, 'POST', '/token', {
      form: { grant_type: 'refresh_token', refresh_token: loginB.tokens.refresh_token, client_id: loginB.clientId },
    });
    assert.strictEqual(reuse.status, 400);
    assert.strictEqual((await mcpInit(srv, r1.json.access_token)).status, 401, 'reuse revokes the family');

    // State at rest: 0600 files, hashes only.
    const authFile = _mcpauth.authPath(ctx);
    const oauthFile = _mcpauth.oauthPath(ctx);
    if (process.platform !== 'win32') {
      assert.strictEqual(fs.statSync(authFile).mode & 0o777, 0o600);
      assert.strictEqual(fs.statSync(oauthFile).mode & 0o777, 0o600);
    }
    const rest = fs.readFileSync(authFile, 'utf8') + fs.readFileSync(oauthFile, 'utf8');
    assert.ok(rest.indexOf(tokens.access_token) === -1 && rest.indexOf(tokens.refresh_token) === -1);
    assert.ok(rest.indexOf(PASSWORD) === -1);
    assert.ok(_secretpaths.SECRET_DIRS.indexOf(_mcpauth.DIR) !== -1, 'never versioned or backed up');
  } finally {
    await srv.close();
    logmod.init(null, false);
  }
});

test('mcp-http: wrong password locks the client out (per IP), even for the right password', async function () {
  const ctx = mkctx();
  const srv = await startServer(ctx);
  try {
    const clientId = await register(srv);
    const pk = pkcePair();
    for (let i = 0; i < 5; i++) {
      const r = await req(srv, 'POST', '/authorize', { form: authorizeForm(clientId, pk, 'FAKE-wrong-' + i) });
      assert.strictEqual(r.status, 401);
      assert.ok(!r.headers.location);
    }
    const locked = await req(srv, 'POST', '/authorize', { form: authorizeForm(clientId, pk, PASSWORD) });
    assert.strictEqual(locked.status, 429);
    assert.ok(Number(locked.headers['retry-after']) > 0);
    srv.clock.t += 31 * 1000;
    const after = await req(srv, 'POST', '/authorize', { form: authorizeForm(clientId, pk, PASSWORD) });
    assert.strictEqual(after.status, 302, 'the backoff ends');
  } finally {
    await srv.close();
  }
});

test('mcp-http: global lockout after a burst of failures from many addresses', function () {
  let t = 1000;
  const g = _mcphttp.createGuard(function () {
    return t;
  });
  for (let i = 0; i < 20; i++) g.fail('10.0.0.' + i);
  assert.ok(g.wait('10.9.9.9') > 0, 'a fresh address is locked too');
  t += 15 * 60 * 1000 + 1;
  assert.strictEqual(g.wait('10.9.9.9'), 0);
});

test('mcp-http: expired, revoked and password-rotated tokens are rejected; static tokens work until revoked', async function () {
  const ctx = mkctx();
  const srv = await startServer(ctx);
  try {
    const a = await login(srv);
    assert.strictEqual((await mcpInit(srv, a.tokens.access_token)).status, 200);
    srv.clock.t += 3600 * 1000 + 1;
    assert.strictEqual((await mcpInit(srv, a.tokens.access_token)).status, 401, 'expired after 1 h');

    const b = await login(srv);
    const rv = await req(srv, 'POST', '/revoke', { form: { token: b.tokens.access_token } });
    assert.strictEqual(rv.status, 200);
    assert.strictEqual((await mcpInit(srv, b.tokens.access_token)).status, 401, 'revoked');
    const rr = await req(srv, 'POST', '/token', {
      form: { grant_type: 'refresh_token', refresh_token: b.tokens.refresh_token, client_id: b.clientId },
    });
    assert.strictEqual(rr.status, 400, 'revoking the access token revokes its refresh token');

    const c = await login(srv);
    _mcpauth.setPassword(ctx, PASSWORD + '-2');
    assert.strictEqual((await mcpInit(srv, c.tokens.access_token)).status, 401, 'a password change ends old logins');

    const st = _mcpauth.newStaticToken(ctx, 'FAKE-cli');
    assert.match(st.token, /^kfs_/);
    assert.strictEqual((await mcpInit(srv, st.token)).status, 200);
    assert.ok(fs.readFileSync(_mcpauth.authPath(ctx), 'utf8').indexOf(st.token) === -1, 'only the hash is stored');
    assert.deepStrictEqual(
      _mcpauth.listStaticTokens(ctx).map(function (x) {
        return x.id;
      }),
      [st.id],
    );
    assert.ok(_mcpauth.revokeStaticToken(ctx, st.id));
    assert.strictEqual((await mcpInit(srv, st.token)).status, 401, 'a revoked static token is rejected at once');
  } finally {
    await srv.close();
  }
});

test('mcp-http: readonly hides mutating and denylisted tools; hidden tools cannot be called', async function () {
  const ro = readonlySet();
  _mcp.TOOLS.forEach(function (t) {
    if (!_mcpexpose.isReadOnly(t)) assert.ok(!ro.has(t.name), 'mutating tool exposed: ' + t.name);
  });
  Object.keys(_mcpexpose.DENYLIST).forEach(function (name) {
    const t = _mcp.TOOLS.find(function (x) {
      return x.name === name;
    });
    assert.ok(t, 'denylist names a missing tool: ' + name);
    assert.ok(_mcpexpose.isReadOnly(t), 'denylist entry is not read-only: ' + name);
    assert.ok(!ro.has(name));
  });
  assert.ok(ro.has('keyflip_status') && ro.has('keyflip_config_get'));
  const all = _mcpexpose.resolve(_mcp.TOOLS, 'all').names;
  assert.ok(all.has('keyflip_switch') && !all.has('keyflip_chains'), 'all never includes the denylist');
  const explicit = _mcpexpose.resolve(_mcp.TOOLS, 'readonly,keyflip_switch,keyflip_chains').names;
  assert.ok(explicit.has('keyflip_switch') && explicit.has('keyflip_chains'));
  assert.throws(function () {
    _mcpexpose.resolve(_mcp.TOOLS, 'keyflip_nope');
  }, /unknown tool/);

  const ctx = mkctx();
  const srv = await startServer(ctx);
  try {
    const { tokens } = await login(srv);
    const sid = (await mcpInit(srv, tokens.access_token)).headers['mcp-session-id'];
    const list = await mcpCall(srv, tokens.access_token, sid, { jsonrpc: '2.0', id: 2, method: 'tools/list' });
    const names = list.json.result.tools.map(function (t) {
      return t.name;
    });
    assert.ok(names.indexOf('keyflip_switch') === -1 && names.indexOf('keyflip_chains') === -1);
    for (const name of ['keyflip_switch', 'keyflip_chains']) {
      const c = await mcpCall(srv, tokens.access_token, sid, {
        jsonrpc: '2.0',
        id: 9,
        method: 'tools/call',
        params: { name: name, arguments: { confirm: true } },
      });
      assert.strictEqual(c.json.error.code, -32602);
      assert.strictEqual(c.json.error.message, 'unknown tool: ' + name);
    }
    const noRedact = await mcpCall(srv, tokens.access_token, sid, {
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: { name: 'keyflip_conv_show', arguments: { id: 'x', redact: false } },
    });
    assert.strictEqual(noRedact.json.result.isError, true);
    assert.match(noRedact.json.result.content[0].text, /redact:false is not available/);
  } finally {
    await srv.close();
  }
});

test('mcp-http: Host and Origin outside the allow-list are rejected (DNS rebinding)', async function () {
  const ctx = mkctx();
  const srv = await startServer(ctx, { publicUrl: 'https://kf.example.ts.net' });
  try {
    const evilHost = await req(srv, 'GET', '/.well-known/oauth-authorization-server', {
      headers: { Host: 'evil.example' },
    });
    assert.strictEqual(evilHost.status, 403);
    const evilOrigin = await req(srv, 'POST', '/mcp', {
      headers: { Origin: 'https://evil.example' },
      json: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    });
    assert.strictEqual(evilOrigin.status, 403);
    const pub = await req(srv, 'GET', '/.well-known/oauth-authorization-server', {
      headers: { Host: 'kf.example.ts.net', Origin: 'https://kf.example.ts.net' },
    });
    assert.strictEqual(pub.status, 200);
    assert.strictEqual(pub.json.issuer, 'https://kf.example.ts.net');
    const reg = await req(srv, 'POST', '/register', { json: { redirect_uris: ['http://evil.example/cb'] } });
    assert.strictEqual(reg.status, 400, 'plain http redirect only to loopback');
  } finally {
    await srv.close();
  }
  assert.strictEqual(srv.server.address(), null, 'closed');
});

test('mcp-http: same tools/list as stdio for the same --tools', async function () {
  const ctx = mkctx();
  const allowed = readonlySet();
  async function stdioList(allowedTools) {
    const input = new PassThrough();
    const output = new PassThrough();
    let out = '';
    output.on('data', function (c) {
      out += c.toString('utf8');
    });
    const done = _mcp.serve(ctx, {
      input: input,
      output: output,
      allowedTools: allowedTools,
      staleTracker: _mcpstale.createTracker({ disabled: true }),
    });
    input.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) + '\n');
    input.end();
    await done;
    return JSON.parse(out.trim().split('\n')[0]).result.tools;
  }
  const srv = await startServer(ctx);
  try {
    const { tokens } = await login(srv);
    const sid = (await mcpInit(srv, tokens.access_token)).headers['mcp-session-id'];
    const httpTools = (await mcpCall(srv, tokens.access_token, sid, { jsonrpc: '2.0', id: 2, method: 'tools/list' }))
      .json.result.tools;
    assert.deepStrictEqual(await stdioList(allowed), httpTools);
    assert.strictEqual((await stdioList(undefined)).length, _mcp.TOOLS.length, 'stdio default is unchanged');
  } finally {
    await srv.close();
  }
});

test('mcp-http: CLI token new prints the token once, list shows only ids; passwd needs a terminal', function () {
  const ctx = mkctx();
  const env = Object.assign({}, process.env, {
    HOME: ctx.home,
    USERPROFILE: ctx.home,
    KEYFLIP_CONFIG_DIR: ctx.configDir,
    XDG_CONFIG_HOME: path.join(ctx.home, '.config'),
  });
  const run = function (args, input) {
    return _child_process.spawnSync(process.execPath, [BIN].concat(args), {
      encoding: 'utf8',
      env: env,
      input: input,
      timeout: 20000,
    });
  };
  const made = run(['mcp', 'token', 'new', '--name', 'FAKE-laptop']);
  assert.strictEqual(made.status, 0, made.stderr);
  const tok = (made.stdout.match(/kfs_[A-Za-z0-9_-]+/) || [])[0];
  assert.ok(tok, made.stdout);
  const list = run(['mcp', 'token', 'list']);
  assert.match(list.stdout, /FAKE-laptop/);
  assert.ok(list.stdout.indexOf(tok) === -1);
  const pw = run(['mcp', 'passwd'], 'FAKE-piped-password\nFAKE-piped-password\n');
  assert.notStrictEqual(pw.status, 0);
  assert.match(pw.stderr, /terminal/);
  assert.strictEqual(_mcpauth.hasPassword(ctx), false);
});

test('mcp-http: docs/REMOTE-MCP.md lists every denylisted tool', function () {
  const doc = fs.readFileSync(path.join(__dirname, '..', 'docs', 'REMOTE-MCP.md'), 'utf8');
  Object.keys(_mcpexpose.DENYLIST).forEach(function (name) {
    assert.ok(doc.indexOf('| `' + name + '` |') !== -1, 'missing from the doc: ' + name);
  });
});

// ---- review round 1 (FAB-5767) ----

test('mcp-http: 50 parallel wrong passwords trip the lockout and never run more than 2 scrypt at once', async function () {
  const ctx = mkctx();
  const srv = await startServer(ctx);
  try {
    const clientId = await register(srv);
    const pk = pkcePair();
    const burst = [];
    for (let i = 0; i < 50; i++)
      burst.push(req(srv, 'POST', '/authorize', { form: authorizeForm(clientId, pk, 'FAKE-wrong-' + i) }));
    const statuses = (await Promise.all(burst)).map(function (r) {
      return r.status;
    });
    assert.ok(
      statuses.every(function (s) {
        return s === 401 || s === 429;
      }),
      statuses.join(','),
    );
    assert.ok(srv.stats.scryptMaxInflight <= 2, 'scrypt concurrency ' + srv.stats.scryptMaxInflight);
    assert.ok(srv.stats.scryptCalls <= 5, 'per-address budget exceeded: ' + srv.stats.scryptCalls + ' scrypt runs');
    const after = await req(srv, 'POST', '/authorize', { form: authorizeForm(clientId, pk, PASSWORD) });
    assert.strictEqual(after.status, 429, 'locked after the burst, even for the right password');
  } finally {
    await srv.close();
  }
});

test('mcp-http: an authorization code issued before a password change is rejected', async function () {
  const ctx = mkctx();
  const srv = await startServer(ctx);
  try {
    const clientId = await register(srv);
    const pk = pkcePair();
    const a = await req(srv, 'POST', '/authorize', { form: authorizeForm(clientId, pk, PASSWORD) });
    assert.strictEqual(a.status, 302);
    const code = new URL(a.headers.location).searchParams.get('code');
    _mcpauth.setPassword(ctx, PASSWORD + '-new');
    const t = await req(srv, 'POST', '/token', {
      form: {
        grant_type: 'authorization_code',
        code: code,
        redirect_uri: REDIRECT,
        client_id: clientId,
        code_verifier: pk.verifier,
      },
    });
    assert.strictEqual(t.status, 400);
    assert.strictEqual(t.json.error, 'invalid_grant');
  } finally {
    await srv.close();
  }
});

test('mcp-http: X-Forwarded-For is ignored unless trustProxy is set', async function () {
  const ctx = mkctx();
  const srv = await startServer(ctx);
  try {
    const clientId = await register(srv);
    const pk = pkcePair();
    for (let i = 0; i < 5; i++) {
      const r = await req(srv, 'POST', '/authorize', {
        headers: { 'X-Forwarded-For': '203.0.113.' + i },
        form: authorizeForm(clientId, pk, 'FAKE-wrong-' + i),
      });
      assert.strictEqual(r.status, 401);
    }
    const spoof = await req(srv, 'POST', '/authorize', {
      headers: { 'X-Forwarded-For': '203.0.113.99' },
      form: authorizeForm(clientId, pk, PASSWORD),
    });
    assert.strictEqual(spoof.status, 429, 'a forged XFF must not give a fresh address');
  } finally {
    await srv.close();
  }
  const ctx2 = mkctx();
  const srv2 = await startServer(ctx2, { trustProxy: true });
  try {
    const clientId = await register(srv2);
    const pk = pkcePair();
    for (let i = 0; i < 5; i++)
      await req(srv2, 'POST', '/authorize', {
        headers: { 'X-Forwarded-For': '203.0.113.1' },
        form: authorizeForm(clientId, pk, 'FAKE-wrong'),
      });
    const other = await req(srv2, 'POST', '/authorize', {
      headers: { 'X-Forwarded-For': '203.0.113.2' },
      form: authorizeForm(clientId, pk, PASSWORD),
    });
    assert.strictEqual(other.status, 302, 'with trustProxy the proxy-set address counts');
  } finally {
    await srv2.close();
  }
});

test('mcp-http: an http loopback --public-url allows its own http origin', async function () {
  const ctx = mkctx();
  const srv = await startServer(ctx, { publicUrl: 'http://127.0.0.1:9999' });
  try {
    const r = await req(srv, 'POST', '/register', {
      headers: { Host: '127.0.0.1:9999', Origin: 'http://127.0.0.1:9999' },
      json: { client_name: 'FAKE-browser', redirect_uris: [REDIRECT] },
    });
    assert.strictEqual(r.status, 201, r.text);
  } finally {
    await srv.close();
  }
});
