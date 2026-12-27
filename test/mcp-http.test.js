// Remote MCP (`keyflip mcp --http`): auth, OAuth 2.1 + PKCE, lockout, token lifetime, exposure filter,
// DNS-rebinding guard and parity with stdio. Every secret here is a FAKE- value in a temp config dir.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import http from 'http';
import crypto from 'crypto';
import net from 'net';
import { PassThrough } from 'stream';
import { fileURLToPath } from 'url';
import * as _child_process from 'child_process';
import { makeCtx, slow } from './helpers.js';
import { main } from '../src/cli.js';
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

// The same for `keyflip mcp --http`, which gives no tool that answers with the content of tool calls.
function httpSet() {
  return _mcpexpose.resolve(_mcp.TOOLS, 'readonly', { noToolContent: true }).names;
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

    // redirect_uri must match the registered one: a mismatch is shown, never redirected.
    const q2 = new URLSearchParams(q);
    q2.set('redirect_uri', REDIRECT + 'x');
    const mism = await req(srv, 'GET', '/authorize?' + q2.toString());
    assert.strictEqual(mism.status, 400);
    assert.ok(!mism.headers.location);
    // PKCE is required.
    const q3 = new URLSearchParams(q);
    q3.delete('code_challenge');
    const nopk = await req(srv, 'GET', '/authorize?' + q3.toString());
    assert.strictEqual(nopk.status, 400);
    assert.match(nopk.text, /invalid_request/);
    assert.ok(!nopk.headers.location, 'no redirect before the password');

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
      assert.strictEqual(fs.statSync(path.dirname(authFile)).mode & 0o777, 0o700);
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

test('mcp-http: a burst of failures from many addresses slows the guard but never refuses a fresh address', function () {
  let t = 1000;
  const g = _mcphttp.createGuard(function () {
    return t;
  });
  assert.strictEqual(g.slow(), 0, 'no slowdown while quiet');
  for (let i = 0; i < 25; i++) g.fail('10.0.0.' + i);
  assert.strictEqual(g.wait('10.9.9.9'), 0, 'a fresh address is never locked because of the others');
  assert.ok(g.slow() > 0, 'a burst only slows the next attempts');
  t += 15 * 60 * 1000 + 1;
  assert.strictEqual(g.slow(), 0, 'the slowdown ends with the window');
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

// ---- review round 2 (FAB-5767) ----

// One login attempt as seen from `source`: with trustProxy the local proxy's X-Forwarded-For entry.
function attempt(srv, clientId, pk, password, xff) {
  return req(srv, 'POST', '/authorize', {
    headers: xff ? { 'X-Forwarded-For': xff } : {},
    form: authorizeForm(clientId, pk, password),
  });
}
async function getCode(srv, clientId, pk) {
  const a = await attempt(srv, clientId, pk, PASSWORD);
  assert.strictEqual(a.status, 302, a.text);
  return new URL(a.headers.location).searchParams.get('code');
}
function tokenForm(code, clientId, pk, over) {
  return {
    form: Object.assign(
      {
        grant_type: 'authorization_code',
        code: code,
        redirect_uri: REDIRECT,
        client_id: clientId,
        code_verifier: pk.verifier,
      },
      over || {},
    ),
  };
}
function cliEnv(ctx) {
  return Object.assign({}, process.env, {
    HOME: ctx.home,
    USERPROFILE: ctx.home,
    KEYFLIP_CONFIG_DIR: ctx.configDir,
    XDG_CONFIG_HOME: path.join(ctx.home, '.config'),
    KEYFLIP_MCP_CHILD: '1',
  });
}

test('mcp-http: the 20th login attempt with the right password succeeds and never locks other sources out', async function () {
  const ctx = mkctx();
  const srv = await startServer(ctx, { trustProxy: true });
  try {
    const clientId = await register(srv);
    const pk = pkcePair();
    for (let i = 1; i <= 19; i++) {
      const r = await attempt(srv, clientId, pk, 'FAKE-wrong-' + i, '203.0.113.' + i);
      assert.strictEqual(r.status, 401, 'attempt ' + i);
    }
    const twentieth = await attempt(srv, clientId, pk, PASSWORD, '203.0.113.20');
    assert.strictEqual(twentieth.status, 302, 'the 20th attempt carries the right password: ' + twentieth.text);
    const t0 = Date.now();
    const next = await attempt(srv, clientId, pk, PASSWORD, '203.0.113.21');
    assert.strictEqual(next.status, 302, 'a right password from another source is never refused: ' + next.text);
    assert.ok(Date.now() - t0 >= 1000, 'after a burst the attempts are slowed, not refused');
  } finally {
    await srv.close();
  }
});

test('mcp-http: failures from source A do not block the right password of source B', async function () {
  const ctx = mkctx();
  const srv = await startServer(ctx, { trustProxy: true });
  try {
    const clientId = await register(srv);
    const pk = pkcePair();
    for (let i = 0; i < 5; i++)
      assert.strictEqual((await attempt(srv, clientId, pk, 'FAKE-wrong', '198.51.100.1')).status, 401);
    const a = await attempt(srv, clientId, pk, PASSWORD, '198.51.100.1');
    assert.strictEqual(a.status, 429, 'source A is locked, even with the right password');
    const b = await attempt(srv, clientId, pk, PASSWORD, '198.51.100.2');
    assert.strictEqual(b.status, 302, 'source B is not');
  } finally {
    await srv.close();
  }
});

test('mcp-http: the wait of a source grows with every further failure', async function () {
  const ctx = mkctx();
  const srv = await startServer(ctx, { trustProxy: true });
  try {
    const clientId = await register(srv);
    const pk = pkcePair();
    const src = '198.51.100.7';
    const waits = [];
    for (let i = 0; i < 5; i++) await attempt(srv, clientId, pk, 'FAKE-wrong', src);
    for (let round = 0; round < 3; round++) {
      const probe = await attempt(srv, clientId, pk, PASSWORD, src);
      assert.strictEqual(probe.status, 429);
      const ra = Number(probe.headers['retry-after']);
      waits.push(ra);
      srv.clock.t += ra * 1000 + 1000;
      assert.strictEqual((await attempt(srv, clientId, pk, 'FAKE-wrong', src)).status, 401, 'the wait ended');
    }
    assert.ok(waits[0] < waits[1] && waits[1] < waits[2], 'waits grow: ' + waits.join(','));
    assert.ok(waits[2] <= 3600, 'and stay capped');
  } finally {
    await srv.close();
  }
});

test('mcp-http: a forged X-Forwarded-For never changes the source', async function () {
  const ctx = mkctx();
  const srv = await startServer(ctx, { trustProxy: true });
  try {
    const clientId = await register(srv);
    const pk = pkcePair();
    // The proxy-set entry is not an address: the source stays the peer, whatever the client invents.
    const junk = ['FAKE-forged-1', 'FAKE-forged-2', 'FAKE-forged-3', ' ', '203.0.113.9,'];
    for (const j of junk) assert.strictEqual((await attempt(srv, clientId, pk, 'FAKE-wrong', j)).status, 401);
    const spoof = await attempt(srv, clientId, pk, PASSWORD, 'FAKE-forged-5');
    assert.strictEqual(spoof.status, 429, 'invented values share the peer address and its lock');
  } finally {
    await srv.close();
  }
});

test('mcp-http: a multi-hop X-Forwarded-For resolves to the entry the trusted proxy added', async function () {
  const ctx = mkctx();
  const srv = await startServer(ctx, { trustProxy: true });
  try {
    const clientId = await register(srv);
    const pk = pkcePair();
    for (let i = 0; i < 5; i++)
      await attempt(srv, clientId, pk, 'FAKE-wrong', '198.51.100.' + (100 + i) + ', 203.0.113.50');
    const same = await attempt(srv, clientId, pk, PASSWORD, '198.51.100.200, 203.0.113.50');
    assert.strictEqual(same.status, 429, 'the client-sent part does not matter: same proxy-added entry, same source');
    const other = await attempt(srv, clientId, pk, PASSWORD, '203.0.113.50, 203.0.113.51');
    assert.strictEqual(other.status, 302, 'a different proxy-added entry is a different source');
    // Two header lines are joined; the proxy line is the last one.
    for (let i = 0; i < 5; i++)
      await req(srv, 'POST', '/authorize', {
        headers: { 'X-Forwarded-For': ['198.51.100.' + (110 + i), '203.0.113.60'] },
        form: authorizeForm(clientId, pk, 'FAKE-wrong'),
      });
    const lines = await req(srv, 'POST', '/authorize', {
      headers: { 'X-Forwarded-For': ['198.51.100.230', '203.0.113.60'] },
      form: authorizeForm(clientId, pk, PASSWORD),
    });
    assert.strictEqual(lines.status, 429);
  } finally {
    await srv.close();
  }
});

test('mcp-http: without the trusted proxy the source is the peer address', async function () {
  assert.strictEqual(_mcphttp.sourceOf('127.0.0.1', '203.0.113.9', false), '127.0.0.1');
  assert.strictEqual(_mcphttp.sourceOf('::1', '203.0.113.9, 203.0.113.10', false), '::1');
  assert.strictEqual(_mcphttp.sourceOf('203.0.113.77', '198.51.100.1', true), '203.0.113.77', 'peer is not the proxy');
  assert.strictEqual(_mcphttp.sourceOf('127.0.0.1', '198.51.100.1, 203.0.113.10', true), '203.0.113.10');
  assert.strictEqual(_mcphttp.sourceOf('::ffff:127.0.0.1', '2001:db8::1', true), '2001:db8::1');
  assert.strictEqual(_mcphttp.sourceOf('127.0.0.1', undefined, true), '127.0.0.1', 'no header, peer');
  assert.strictEqual(_mcphttp.sourceOf('127.0.0.1', 'not-an-address', true), '127.0.0.1');
  const ctx = mkctx();
  const srv = await startServer(ctx);
  try {
    const clientId = await register(srv);
    const pk = pkcePair();
    for (let i = 0; i < 5; i++) await attempt(srv, clientId, pk, 'FAKE-wrong', '203.0.113.' + (i + 1));
    assert.strictEqual((await attempt(srv, clientId, pk, PASSWORD, '203.0.113.99')).status, 429);
  } finally {
    await srv.close();
  }
});

test('mcp-http: redactResponse masks every string of an error, data included', function () {
  const FAKE = 'FAKE-EXAMPLE-0001';
  const r = _mcphttp.redactResponse({
    jsonrpc: '2.0',
    id: 1,
    error: {
      code: -32603,
      message: 'boom Bearer ' + FAKE,
      data: { detail: 'Authorization: Bearer ' + FAKE, list: ['x Bearer ' + FAKE, { deep: 'Bearer ' + FAKE }] },
    },
  });
  assert.ok(JSON.stringify(r).indexOf(FAKE) === -1, JSON.stringify(r));
  assert.strictEqual(r.error.code, -32603);
});

test('mcp-http: an error message that echoes a secret-shaped tool name is masked on the wire', async function () {
  const ctx = mkctx();
  const srv = await startServer(ctx);
  try {
    const { tokens } = await login(srv);
    const sid = (await mcpInit(srv, tokens.access_token)).headers['mcp-session-id'];
    const c = await mcpCall(srv, tokens.access_token, sid, {
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'Bearer FAKE-EXAMPLE-0002', arguments: {} },
    });
    assert.strictEqual(c.json.error.code, -32602);
    assert.ok(c.text.indexOf('FAKE-EXAMPLE-0002') === -1, c.text);
  } finally {
    await srv.close();
  }
});

test('mcp-http: --public-url http://[::1]:PORT works like 127.0.0.1', async function () {
  const ctx = mkctx();
  const srv = await startServer(ctx, { publicUrl: 'http://[::1]:9999' });
  try {
    const r = await req(srv, 'POST', '/register', {
      headers: { Host: '[::1]:9999', Origin: 'http://[::1]:9999' },
      json: { client_name: 'FAKE-browser', redirect_uris: [REDIRECT] },
    });
    assert.strictEqual(r.status, 201, r.text);
  } finally {
    await srv.close();
  }
});

test('mcp-http: a redirect_uri with a bare # or any fragment is refused at registration', async function () {
  const ctx = mkctx();
  const srv = await startServer(ctx);
  try {
    for (const bad of ['https://example.com/cb#', 'https://example.com/cb#frag', 'http://127.0.0.1:9/cb#']) {
      const r = await req(srv, 'POST', '/register', { json: { redirect_uris: [bad] } });
      assert.strictEqual(r.status, 400, bad);
      assert.strictEqual(r.json.error, 'invalid_redirect_uri');
    }
    assert.strictEqual(_mcphttp.validRedirectUri('https://example.com/cb#'), false);
    assert.strictEqual(_mcphttp.validRedirectUri('http://[::1]:9/cb'), true);
    const ok = await req(srv, 'POST', '/register', { json: { redirect_uris: ['https://example.com/cb'] } });
    assert.strictEqual(ok.status, 201);
  } finally {
    await srv.close();
  }
});

test('mcp-http: an empty --tools fails closed to readonly on stdio, like over HTTP', function () {
  const ctx = mkctx();
  const want = Array.from(readonlySet()).sort();
  const listOver = function (args) {
    const r = _child_process.spawnSync(process.execPath, [BIN, 'mcp'].concat(args), {
      encoding: 'utf8',
      env: cliEnv(ctx),
      input: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) + '\n',
      timeout: 30000,
    });
    assert.strictEqual(r.status, 0, r.stderr);
    return JSON.parse(r.stdout.trim().split('\n')[0])
      .result.tools.map(function (t) {
        return t.name;
      })
      .sort();
  };
  assert.deepStrictEqual(listOver(['--tools', '']), want, 'empty value');
  assert.deepStrictEqual(listOver(['--tools']), want, 'no value');
  assert.strictEqual(listOver([]).length, _mcp.TOOLS.length, 'without the flag stdio is unchanged');
});

test('mcp-http: the HTTP server treats an empty --tools as readonly too', function () {
  const ctx = mkctx();
  _mcpauth.setPassword(ctx, PASSWORD);
  const r = _child_process.spawnSync(process.execPath, [BIN, 'mcp', '--http', '--port', '0', '--tools', ''], {
    encoding: 'utf8',
    env: cliEnv(ctx),
    timeout: 5000,
    killSignal: 'SIGTERM',
  });
  // The server runs until it is stopped: the timeout stops it. The banner names the resolved set.
  assert.match(r.stderr, new RegExp('tools: ' + httpSet().size + ' \\(readonly\\)'));
});

test('mcp-http: PKCE plain and a wrong-length verifier are refused', async function () {
  const ctx = mkctx();
  const srv = await startServer(ctx);
  try {
    const clientId = await register(srv);
    const pk = pkcePair();
    const form = authorizeForm(clientId, pk, PASSWORD);
    form.code_challenge_method = 'plain';
    const plain = await req(srv, 'POST', '/authorize', { form: form });
    assert.strictEqual(plain.status, 400);
    assert.match(plain.text, /invalid_request/);
    assert.ok(!plain.headers.location);
    const short = authorizeForm(clientId, pk, PASSWORD);
    short.code_challenge = pk.challenge.slice(0, 42);
    const sh = await req(srv, 'POST', '/authorize', { form: short });
    assert.strictEqual(sh.status, 400);
    assert.match(sh.text, /invalid_request/);

    for (const verifier of [pk.verifier.slice(0, 42), pk.verifier + 'a'.repeat(86), pk.challenge, '']) {
      const code = await getCode(srv, clientId, pk);
      const t = await req(srv, 'POST', '/token', tokenForm(code, clientId, pk, { code_verifier: verifier }));
      assert.strictEqual(t.status, 400, 'verifier length ' + verifier.length);
      assert.strictEqual(t.json.error, 'invalid_grant');
    }
    const code = await getCode(srv, clientId, pk);
    assert.strictEqual((await req(srv, 'POST', '/token', tokenForm(code, clientId, pk))).status, 200);
    assert.strictEqual(_mcpauth.pkceOk('a'.repeat(42), 'x'), false);
    assert.strictEqual(_mcpauth.pkceOk('a'.repeat(129), 'x'), false);
  } finally {
    await srv.close();
  }
});

test('mcp-http: /token refuses a redirect_uri that differs from the one the code was issued for', async function () {
  const ctx = mkctx();
  const srv = await startServer(ctx);
  try {
    const clientId = await register(srv);
    const pk = pkcePair();
    const code = await getCode(srv, clientId, pk);
    const bad = await req(srv, 'POST', '/token', tokenForm(code, clientId, pk, { redirect_uri: REDIRECT + 'x' }));
    assert.strictEqual(bad.status, 400);
    assert.strictEqual(bad.json.error, 'invalid_grant');
    const again = await req(srv, 'POST', '/token', tokenForm(code, clientId, pk));
    assert.strictEqual(again.status, 400, 'the code is spent by the failed exchange');
    const noUri = await req(
      srv,
      'POST',
      '/token',
      tokenForm(await getCode(srv, clientId, pk), clientId, pk, { redirect_uri: '' }),
    );
    assert.strictEqual(noUri.status, 400);
  } finally {
    await srv.close();
  }
});

test('mcp-http: revoking a refresh token directly ends its whole family and leaves other logins alone', async function () {
  const ctx = mkctx();
  const srv = await startServer(ctx);
  try {
    const a = await login(srv);
    const b = await login(srv);
    assert.strictEqual((await mcpInit(srv, a.tokens.access_token)).status, 200);
    const rev = await req(srv, 'POST', '/revoke', { form: { token: a.tokens.refresh_token } });
    assert.strictEqual(rev.status, 200);
    assert.strictEqual((await mcpInit(srv, a.tokens.access_token)).status, 401, 'its access token died with it');
    const ref = await req(srv, 'POST', '/token', {
      form: { grant_type: 'refresh_token', refresh_token: a.tokens.refresh_token, client_id: a.clientId },
    });
    assert.strictEqual(ref.status, 400);
    assert.strictEqual((await mcpInit(srv, b.tokens.access_token)).status, 200, 'another login is untouched');
    const unknown = await req(srv, 'POST', '/revoke', { form: { token: 'kfr_FAKE-unknown' } });
    assert.strictEqual(unknown.status, 200, 'RFC 7009: unknown tokens answer 200 too');
  } finally {
    await srv.close();
  }
});

test('mcp-http: hidden tools stay hidden under an alias or another case, and tools/list agrees with tools/call', async function () {
  const ctx = mkctx();
  const srv = await startServer(ctx);
  try {
    const { tokens } = await login(srv);
    const sid = (await mcpInit(srv, tokens.access_token)).headers['mcp-session-id'];
    const call = function (id, name) {
      return mcpCall(srv, tokens.access_token, sid, {
        jsonrpc: '2.0',
        id: id,
        method: 'tools/call',
        params: { name: name, arguments: { confirm: true } },
      });
    };
    const listed = (
      await mcpCall(srv, tokens.access_token, sid, { jsonrpc: '2.0', id: 2, method: 'tools/list' })
    ).json.result.tools.map(function (t) {
      return t.name;
    });
    assert.deepStrictEqual(
      listed,
      _mcp.TOOLS.map(function (t) {
        return t.name;
      }).filter(function (n) {
        return readonlySet().has(n);
      }),
    );
    let id = 100;
    for (const alias of [
      'KEYFLIP_SWITCH',
      'Keyflip_Switch',
      ' keyflip_switch',
      'keyflip_switch ',
      'keyflip_switch\u0000',
      'keyflip-switch',
      'keyflip_chains\n',
      'KEYFLIP_CHAINS',
      'keyflip_switch/../keyflip_status',
    ]) {
      const c = await call(id++, alias);
      assert.strictEqual(c.json.error && c.json.error.code, -32602, JSON.stringify(alias));
    }
    for (const t of _mcp.TOOLS) {
      if (listed.indexOf(t.name) !== -1) continue;
      const c = await call(id++, t.name);
      assert.ok(c.json.error && c.json.error.code === -32602, 'hidden tool answered: ' + t.name);
      assert.strictEqual(c.json.error.message, 'unknown tool: ' + t.name);
    }
  } finally {
    await srv.close();
  }
});

test('mcp-http: a missing Origin is allowed and Origin null is refused', async function () {
  const ctx = mkctx();
  const srv = await startServer(ctx);
  try {
    const none = await req(srv, 'POST', '/register', { json: { redirect_uris: [REDIRECT] } });
    assert.strictEqual(none.status, 201, 'non-browser clients send no Origin');
    for (const o of ['null', 'NULL', '', 'http://evil.example']) {
      const r = await req(srv, 'POST', '/register', { headers: { Origin: o }, json: { redirect_uris: [REDIRECT] } });
      assert.strictEqual(r.status, 403, 'Origin ' + JSON.stringify(o));
    }
    const good = await req(srv, 'POST', '/register', {
      headers: { Origin: 'http://127.0.0.1:' + srv.port },
      json: { redirect_uris: [REDIRECT] },
    });
    assert.strictEqual(good.status, 201);
  } finally {
    await srv.close();
  }
});

test('mcp-http: the audit log, error responses and SSE frames hold no access or refresh token', async function () {
  const ctx = mkctx();
  logmod.init(ctx.configDir, false);
  const srv = await startServer(ctx);
  const seen = [];
  try {
    const a = await login(srv);
    const sid = (await mcpInit(srv, a.tokens.access_token)).headers['mcp-session-id'];
    const secrets = [a.tokens.access_token, a.tokens.refresh_token, PASSWORD];
    const note = function (r) {
      seen.push(r.text);
      return r;
    };
    note(
      await req(srv, 'POST', '/mcp', {
        headers: {
          Authorization: 'Bearer ' + a.tokens.access_token,
          Accept: 'text/event-stream',
          'Mcp-Session-Id': sid,
        },
        json: { jsonrpc: '2.0', id: 3, method: 'ping' },
      }),
    );
    note(
      await req(srv, 'POST', '/mcp', {
        headers: {
          Authorization: 'Bearer ' + a.tokens.access_token,
          Accept: 'text/event-stream',
          'Mcp-Session-Id': sid,
        },
        json: { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'keyflip_nope', arguments: {} } },
      }),
    );
    note(
      await req(srv, 'POST', '/mcp', { headers: { Authorization: 'Bearer ' + a.tokens.access_token + 'x' }, json: {} }),
    );
    note(
      await req(srv, 'POST', '/mcp', { headers: { Authorization: 'Bearer ' + a.tokens.access_token }, body: '{bad' }),
    );
    note(
      await req(srv, 'POST', '/token', {
        form: { grant_type: 'refresh_token', refresh_token: a.tokens.refresh_token + 'x', client_id: a.clientId },
      }),
    );
    note(await req(srv, 'POST', '/authorize', { form: authorizeForm(a.clientId, pkcePair(), 'FAKE-wrong') }));
    const rotated = await req(srv, 'POST', '/token', {
      form: { grant_type: 'refresh_token', refresh_token: a.tokens.refresh_token, client_id: a.clientId },
    });
    secrets.push(rotated.json.access_token, rotated.json.refresh_token);
    note(
      await req(srv, 'POST', '/token', {
        form: { grant_type: 'refresh_token', refresh_token: a.tokens.refresh_token, client_id: a.clientId },
      }),
    );
    note(await req(srv, 'POST', '/revoke', { form: { token: rotated.json.refresh_token } }));
    note(
      await req(srv, 'POST', '/mcp', { headers: { Authorization: 'Bearer ' + rotated.json.access_token }, json: {} }),
    );
    const log = fs.readFileSync(path.join(ctx.configDir, 'logs', 'keyflip.log'), 'utf8');
    const wire = seen.join('\n');
    secrets.forEach(function (s) {
      assert.ok(wire.indexOf(s) === -1, 'a secret is on the wire in an error or SSE frame');
      assert.ok(log.indexOf(s) === -1, 'a secret is in the audit log');
    });
    assert.match(log, /mcp-http call client=/);
  } finally {
    await srv.close();
    logmod.init(null, false);
  }
});

test('mcp-http: the denylist covers every readonly tool that names a file, directory, URL or key in its input', function () {
  // A readonly tool whose input names a place on this machine, a URL, a passphrase or a key can be made
  // to read it for a remote caller: it must be on the denylist, or be listed here with the reason it is
  // only a filter or a name (reviewed by hand, round 2).
  const SUSPECT =
    /(^|_)(file|files|path|projectpath|dir|directory|folder|url|uri|endpoint|passphrase|password|secret|token|apikey|key|keyfile)(_|$)/i;
  const FILTERS = {
    keyflip_conv_writes: { path: 'a path FRAGMENT matched against the recorded writes, not opened' },
    keyflip_proxy_explain: { path: 'a hypothetical request path, never opened' },
    keyflip_config_get: { key: 'a config key name; values are the same as config_list' },
    keyflip_memory: { key: 'a memory entry name inside keyflip state' },
  };
  const ro = readonlySet();
  const used = new Set();
  _mcp.TOOLS.forEach(function (t) {
    if (!_mcpexpose.isReadOnly(t) || !ro.has(t.name)) return;
    const props = Object.keys((t.inputSchema && t.inputSchema.properties) || {});
    props.forEach(function (p) {
      if (!SUSPECT.test(p.replace(/([a-z])([A-Z])/g, '$1_$2'))) return;
      const why = FILTERS[t.name] && FILTERS[t.name][p];
      if (why) used.add(t.name + '.' + p);
      assert.ok(
        why,
        'exposed readonly tool ' + t.name + ' takes "' + p + '": add it to the denylist, or review it as a filter',
      );
    });
  });
  Object.keys(FILTERS).forEach(function (n) {
    Object.keys(FILTERS[n]).forEach(function (p) {
      assert.ok(used.has(n + '.' + p), 'stale review entry ' + n + '.' + p);
    });
  });
});

test('mcp-http: an exact denylisted tool name is exposed with a warning, and a prototype key is not a denylist hit', function () {
  const r = _mcpexpose.resolve(_mcp.TOOLS, 'readonly,keyflip_chains,keyflip_status');
  assert.ok(r.names.has('keyflip_chains'), 'the documented escape hatch stays');
  assert.strictEqual(r.warnings.length, 1);
  assert.match(r.warnings[0], /keyflip_chains/);
  assert.deepStrictEqual(_mcpexpose.resolve(_mcp.TOOLS, 'readonly').warnings, []);
  assert.deepStrictEqual(_mcpexpose.resolve(_mcp.TOOLS, 'all').warnings, []);
  assert.deepStrictEqual(
    _mcpexpose.resolve(_mcp.TOOLS, 'keyflip_switch').warnings,
    [],
    'a mutating tool is not denylisted',
  );
  const synthetic = ['toString', 'constructor', '__proto__', 'hasOwnProperty'].map(function (n) {
    return { name: n, annotations: { readOnlyHint: true } };
  });
  synthetic.forEach(function (t) {
    assert.strictEqual(_mcpexpose.isDenied(t.name), false, t.name);
    assert.strictEqual(_mcpexpose.isUnreviewed(t), true, t.name);
  });
});

test('mcp-http: the CLI prints the denylist warning to stderr for http and stdio', function () {
  const ctx = mkctx();
  const http_ = _child_process.spawnSync(
    process.execPath,
    [BIN, 'mcp', '--http', '--port', '0', '--tools', 'keyflip_chains'],
    {
      encoding: 'utf8',
      env: cliEnv(ctx),
      timeout: 20000,
    },
  );
  assert.match(http_.stderr, /warning:.*keyflip_chains/);
  const stdio = _child_process.spawnSync(process.execPath, [BIN, 'mcp', '--tools', 'keyflip_chains'], {
    encoding: 'utf8',
    env: cliEnv(ctx),
    input: '',
    timeout: 20000,
  });
  assert.match(stdio.stderr, /warning:.*keyflip_chains/);
  assert.strictEqual(stdio.stdout, '', 'stdout stays the protocol channel');
});

test('mcp-http: the login password is stored with scrypt N=2^17, and a hash made with 2^15 still verifies', async function () {
  const ctx = mkctx();
  _mcpauth.setPassword(ctx, PASSWORD);
  const a = JSON.parse(fs.readFileSync(_mcpauth.authPath(ctx), 'utf8'));
  assert.strictEqual(a.password.N, 1 << 17);
  assert.strictEqual(await _mcpauth.verifyPassword(ctx, PASSWORD), true);
  assert.strictEqual(await _mcpauth.verifyPassword(ctx, PASSWORD + 'x'), false);
  const salt = crypto.randomBytes(16);
  const old = crypto.scryptSync(PASSWORD, salt, 32, { N: 1 << 15, r: 8, p: 1, maxmem: 128 * (1 << 15) * 8 * 2 });
  a.password = { alg: 'scrypt', N: 1 << 15, r: 8, p: 1, salt: salt.toString('base64'), hash: old.toString('base64') };
  fs.writeFileSync(_mcpauth.authPath(ctx), JSON.stringify(a), { mode: 0o600 });
  assert.strictEqual(await _mcpauth.verifyPassword(ctx, PASSWORD), true, 'a stored hash keeps its own cost');
});

test('mcp-http: a static token with a damaged stored hash never authenticates and never throws', function () {
  const ctx = mkctx();
  _mcpauth.setPassword(ctx, PASSWORD);
  const t = _mcpauth.newStaticToken(ctx, 'FAKE-laptop');
  const store = _mcpauth.createStore(ctx, {});
  assert.deepStrictEqual(store.authenticate(t.token), { kind: 'static', clientId: 'static:' + t.id });
  assert.strictEqual(store.authenticate(t.token + 'x'), null);
  const a = JSON.parse(fs.readFileSync(_mcpauth.authPath(ctx), 'utf8'));
  a.tokens.push({ id: 'bad1', hash: 42 }, { id: 'bad2', hash: 'abc' }, { id: 'bad3' });
  fs.writeFileSync(_mcpauth.authPath(ctx), JSON.stringify(a), { mode: 0o600 });
  assert.strictEqual(createStoreAuth(ctx, 'kfs_FAKE-nothing'), null);
  assert.ok(createStoreAuth(ctx, t.token), 'the good token still works next to the damaged entries');
});
function createStoreAuth(ctx, token) {
  return _mcpauth.createStore(ctx, {}).authenticate(token);
}

test('mcp-http: spent refresh tokens are pruned oldest first by timestamp, not by key order', async function () {
  const ctx = mkctx();
  const srv = await startServer(ctx);
  try {
    const a = await login(srv);
    const file = _mcpauth.oauthPath(ctx);
    const o = JSON.parse(fs.readFileSync(file, 'utf8'));
    const spent = {};
    const base = srv.clock.t - 1000 * 1000;
    spent['f'.repeat(64)] = { family: 'FAKE-newest', at: base + 900 * 1000 }; // first key, newest
    spent['e'.repeat(64)] = { family: 'FAKE-oldest', at: base + 1 }; // in the middle, oldest
    for (let i = 0; i < 498; i++)
      spent['a' + String(i).padStart(63, '0')] = { family: 'FAKE-f' + i, at: base + 1000 + i };
    o.spent = spent;
    fs.writeFileSync(file, JSON.stringify(o), { mode: 0o600 });
    const ref = await req(srv, 'POST', '/token', {
      form: { grant_type: 'refresh_token', refresh_token: a.tokens.refresh_token, client_id: a.clientId },
    });
    assert.strictEqual(ref.status, 200, ref.text);
    const after = JSON.parse(fs.readFileSync(file, 'utf8')).spent;
    assert.strictEqual(Object.keys(after).length, 500);
    assert.ok(after['f'.repeat(64)], 'the newest entry survives although its key is first');
    assert.ok(!after['e'.repeat(64)], 'the oldest entry by timestamp is the one dropped');
  } finally {
    await srv.close();
  }
});

test('mcp-http: replaying a refresh token spent under the old on-disk format still revokes its family', async function () {
  const ctx = mkctx();
  const srv = await startServer(ctx);
  try {
    const a = await login(srv);
    const r1 = await req(srv, 'POST', '/token', {
      form: { grant_type: 'refresh_token', refresh_token: a.tokens.refresh_token, client_id: a.clientId },
    });
    assert.strictEqual(r1.status, 200);
    const file = _mcpauth.oauthPath(ctx);
    const o = JSON.parse(fs.readFileSync(file, 'utf8'));
    Object.keys(o.spent).forEach(function (k) {
      o.spent[k] = typeof o.spent[k] === 'string' ? o.spent[k] : o.spent[k].family;
    });
    fs.writeFileSync(file, JSON.stringify(o), { mode: 0o600 });
    const replay = await req(srv, 'POST', '/token', {
      form: { grant_type: 'refresh_token', refresh_token: a.tokens.refresh_token, client_id: a.clientId },
    });
    assert.strictEqual(replay.status, 400);
    assert.strictEqual((await mcpInit(srv, r1.json.access_token)).status, 401, 'the family is revoked');
  } finally {
    await srv.close();
  }
});

test('mcp-http: docs describe the per-source lockout and the trusted-proxy rule', function () {
  const doc = fs.readFileSync(path.join(__dirname, '..', 'docs', 'REMOTE-MCP.md'), 'utf8');
  assert.ok(!/lock the\s+login page for everyone/.test(doc), 'the global lock is gone from the doc');
  assert.match(doc, /per (client )?source/i);
  assert.match(doc, /--trust-proxy/);
  Object.keys(_mcpexpose.DENYLIST).forEach(function (name) {
    assert.ok(doc.indexOf('| `' + name + '` |') !== -1, 'missing from the doc: ' + name);
  });
});

// ---- fix round 3: the --flag=value form, hashEqual bytes, bounded guard, LRU sessions, log fields, timeout ----

function stdioToolsOver(ctx, args) {
  const r = _child_process.spawnSync(process.execPath, [BIN, 'mcp'].concat(args), {
    encoding: 'utf8',
    env: cliEnv(ctx),
    input: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) + '\n',
    timeout: 30000,
  });
  assert.strictEqual(r.status, 0, r.stderr);
  return JSON.parse(r.stdout.trim().split('\n')[0])
    .result.tools.map(function (t) {
      return t.name;
    })
    .sort();
}

function httpBanner(ctx, args) {
  _mcpauth.setPassword(ctx, PASSWORD);
  // The server runs until it is stopped: the timeout stops it. The banner on stderr names what it resolved.
  return _child_process.spawnSync(process.execPath, [BIN, 'mcp', '--http'].concat(args), {
    encoding: 'utf8',
    env: cliEnv(ctx),
    timeout: 5000,
    killSignal: 'SIGTERM',
  });
}

test('mcp-http: stdio --tools=readonly exposes only the readonly set', function () {
  const ctx = mkctx();
  assert.deepStrictEqual(stdioToolsOver(ctx, ['--tools=readonly']), Array.from(readonlySet()).sort());
});

test('mcp-http: stdio --tools= (empty) is readonly, never every tool', function () {
  const ctx = mkctx();
  assert.deepStrictEqual(stdioToolsOver(ctx, ['--tools=']), Array.from(readonlySet()).sort());
});

test('mcp-http: HTTP --tools=all is honoured, not silently readonly', function () {
  const ctx = mkctx();
  const all = _mcpexpose.resolve(_mcp.TOOLS, 'all', { noToolContent: true }).names.size;
  assert.notStrictEqual(all, httpSet().size);
  const r = httpBanner(ctx, ['--port=0', '--tools=all']);
  assert.match(r.stderr, new RegExp('tools: ' + all + ' \\(all\\)'), r.stderr);
});

// ---- round 4: every --tools form on both transports (=value, space value, empty, unknown) ----

const UNKNOWN_TOOLS = 'FAKE-unknown';

function assertToolsRefused(r, label) {
  assert.strictEqual(r.status, 2, label + ': ' + r.stderr);
  assert.match(r.stderr, new RegExp("--tools: unknown tool or set '" + UNKNOWN_TOOLS + "'"), label);
  assert.strictEqual(r.stdout, '', label + ': no tool is exposed');
  assert.ok(r.stderr.indexOf('keyflip MCP (HTTP)') === -1, label + ': no server started');
}

function assertReadonlyBanner(r) {
  assert.match(r.stderr, new RegExp('tools: ' + httpSet().size + ' \\(readonly\\)'), r.stderr);
  assert.ok(r.stderr.indexOf('(all)') === -1, r.stderr);
}

test('mcp-http: stdio --tools readonly (space form) exposes only the readonly set', function () {
  const ctx = mkctx();
  assert.deepStrictEqual(stdioToolsOver(ctx, ['--tools', 'readonly']), Array.from(readonlySet()).sort());
});

test('mcp-http: stdio --tools=FAKE-unknown exits 2 and exposes no tool', function () {
  const ctx = mkctx();
  const r = _child_process.spawnSync(process.execPath, [BIN, 'mcp', '--tools=' + UNKNOWN_TOOLS], {
    encoding: 'utf8',
    env: cliEnv(ctx),
    input: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) + '\n',
    timeout: 5000,
    killSignal: 'SIGTERM',
  });
  assertToolsRefused(r, 'stdio --tools=' + UNKNOWN_TOOLS);
});

test('mcp-http: HTTP --tools=readonly exposes only the readonly set', function () {
  const ctx = mkctx();
  assertReadonlyBanner(httpBanner(ctx, ['--port=0', '--tools=readonly']));
});

test('mcp-http: HTTP --tools readonly (space form) exposes only the readonly set', function () {
  const ctx = mkctx();
  assertReadonlyBanner(httpBanner(ctx, ['--port=0', '--tools', 'readonly']));
});

test('mcp-http: HTTP --tools= (empty) is readonly, never every tool', function () {
  const ctx = mkctx();
  assertReadonlyBanner(httpBanner(ctx, ['--port=0', '--tools=']));
});

test('mcp-http: HTTP --tools=FAKE-unknown exits 2 and starts no server', function () {
  const ctx = mkctx();
  assertToolsRefused(httpBanner(ctx, ['--port=0', '--tools=' + UNKNOWN_TOOLS]), 'HTTP --tools=' + UNKNOWN_TOOLS);
});

test('mcp-http: --public-url=URL works like --public-url URL', function () {
  const ctx = mkctx();
  const r = httpBanner(ctx, ['--port', '0', '--public-url=https://FAKE-host.example.test']);
  assert.match(r.stderr, /resource https:\/\/fake-host\.example\.test\/mcp/i, r.stderr);
});

test('mcp-http: a switch or unknown flag in --flag=value form is refused, never ignored', function () {
  const ctx = mkctx();
  _mcpauth.setPassword(ctx, PASSWORD);
  [
    ['--http=1'],
    ['--http', '--port', '0', '--trust-proxy=yes'],
    ['--http', '--port=', '--tools', 'readonly'],
    ['--toolz=all'],
  ].forEach(function (args) {
    const r = _child_process.spawnSync(process.execPath, [BIN, 'mcp'].concat(args), {
      encoding: 'utf8',
      env: cliEnv(ctx),
      input: '',
      timeout: 5000,
      killSignal: 'SIGTERM',
    });
    assert.strictEqual(r.status, 2, args.join(' ') + ': ' + r.stderr);
    assert.match(r.stderr, /--(http|trust-proxy|port|toolz)/, args.join(' '));
    assert.strictEqual(r.stdout, '', 'no server answered: ' + args.join(' '));
  });
});

test('mcp-http: token new --name=LABEL keeps the label', function () {
  const ctx = mkctx();
  const made = _child_process.spawnSync(
    process.execPath,
    [BIN, '--json', 'mcp', 'token', 'new', '--name=FAKE-laptop'],
    {
      encoding: 'utf8',
      env: cliEnv(ctx),
      timeout: 20000,
    },
  );
  assert.strictEqual(made.status, 0, made.stderr);
  assert.deepStrictEqual(
    _mcpauth.listStaticTokens(ctx).map(function (t) {
      return t.name;
    }),
    ['FAKE-laptop'],
  );
});

test('mcp-http: a stored hash with a multi-byte character gives no match, not a RangeError', function () {
  const ctx = mkctx();
  _mcpauth.setPassword(ctx, PASSWORD);
  const t = _mcpauth.newStaticToken(ctx, 'FAKE-laptop');
  const a = JSON.parse(fs.readFileSync(_mcpauth.authPath(ctx), 'utf8'));
  // As many characters as a sha256 hex digest (64), but 65 bytes.
  a.tokens.unshift({ id: 'bad-mb', hash: 'é' + 'a'.repeat(63) });
  fs.writeFileSync(_mcpauth.authPath(ctx), JSON.stringify(a), { mode: 0o600 });
  assert.strictEqual(createStoreAuth(ctx, 'kfs_FAKE-nothing'), null);
  assert.ok(createStoreAuth(ctx, t.token), 'the good token still works next to the damaged entry');
});

test('mcp-http: the global failure record stays bounded under a distributed burst, and slow() is unchanged', function () {
  let t = 1000;
  const g = _mcphttp.createGuard(function () {
    return t;
  });
  for (let i = 0; i < 20000; i++) g.fail('10.' + ((i >> 16) & 255) + '.' + ((i >> 8) & 255) + '.' + (i & 255));
  const s = g.sizes();
  assert.ok(s.globalFails <= 30, 'global failures kept: ' + s.globalFails);
  assert.ok(s.sources <= 10000, 'sources kept: ' + s.sources);
  assert.strictEqual(g.slow(), 5000, 'the delay is at its cap');
  t += 15 * 60 * 1000 + 1;
  assert.strictEqual(g.slow(), 0, 'the slowdown still ends with the window');
  assert.strictEqual(g.sizes().globalFails, 0);
});

test('mcp-http: at the session cap the least recently used session is dropped, not an active one', async function () {
  const ctx = mkctx();
  const srv = await startServer(ctx);
  try {
    const tok = _mcpauth.newStaticToken(ctx, 'FAKE-cli').token;
    const sids = [];
    for (let i = 0; i < 200; i++) {
      const r = await mcpInit(srv, tok);
      assert.strictEqual(r.status, 200, r.text);
      sids.push(r.headers['mcp-session-id']);
    }
    // The first (oldest-created) session is the active one: it is used after all the others exist.
    const used = await mcpCall(srv, tok, sids[0], { jsonrpc: '2.0', id: 2, method: 'ping' });
    assert.strictEqual(used.status, 200, used.text);
    const extra = await mcpInit(srv, tok);
    assert.strictEqual(extra.status, 200, extra.text);
    const again = await mcpCall(srv, tok, sids[0], { jsonrpc: '2.0', id: 3, method: 'ping' });
    assert.strictEqual(again.status, 200, 'the active session survived the burst: ' + again.text);
    const idle = await mcpCall(srv, tok, sids[1], { jsonrpc: '2.0', id: 4, method: 'ping' });
    assert.strictEqual(idle.status, 404, 'the least recently used session was dropped');
  } finally {
    await srv.close();
  }
});

test('mcp-http: a CR or LF in a tool name cannot add a line to the audit log', async function () {
  const ctx = mkctx();
  logmod.init(ctx.configDir, false);
  const srv = await startServer(ctx);
  try {
    const tok = _mcpauth.newStaticToken(ctx, 'FAKE-cli').token;
    const sid = (await mcpInit(srv, tok)).headers['mcp-session-id'];
    const name = 'keyflip_nope\r\n2026-01-01T00:00:00.000Z FAKE-injected line\u0085end';
    const r = await mcpCall(srv, tok, sid, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: name, arguments: {} },
    });
    assert.strictEqual(r.status, 200, r.text);
    const log = fs.readFileSync(path.join(ctx.configDir, 'logs', 'keyflip.log'), 'utf8');
    log.split('\n').forEach(function (line) {
      assert.ok(line.indexOf('2026-01-01T00:00:00.000Z FAKE-injected') !== 0, 'an injected line: ' + line);
      assert.ok(line.indexOf(' ') === -1 && line.indexOf('\r') === -1, 'a raw separator in: ' + line);
    });
    assert.match(log, /tool=keyflip_nope\\u000d\\u000a2026-01-01T00:00:00\.000Z FAKE-injected\\u2028line\\u0085end/);
  } finally {
    await srv.close();
    logmod.init(null, false);
  }
});

test('mcp-http: one hung tools/call times out and does not block the next call', async function () {
  const ctx = mkctx();
  const srv = await startServer(ctx, {
    callTimeoutMs: 300,
    handleEnvelope: function (c, parsed, o) {
      if (parsed && parsed.method === 'tools/call' && parsed.params && parsed.params.name === 'FAKE-hang')
        return new Promise(function () {});
      return _mcp.handleEnvelope(c, parsed, o);
    },
  });
  try {
    const tok = _mcpauth.newStaticToken(ctx, 'FAKE-cli').token;
    const sid = (await mcpInit(srv, tok)).headers['mcp-session-id'];
    const t0 = Date.now();
    const hung = mcpCall(srv, tok, sid, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'FAKE-hang', arguments: {} },
    });
    const next = mcpCall(srv, tok, sid, { jsonrpc: '2.0', id: 3, method: 'ping' });
    const h = await hung;
    const n = await next;
    assert.strictEqual(h.status, 200, h.text);
    assert.ok(h.json.error && /did not finish within/.test(h.json.error.message), 'the hung call times out: ' + h.text);
    assert.strictEqual(h.json.id, 2);
    assert.strictEqual(n.status, 200, n.text);
    assert.ok(n.json.result, 'the next call is answered: ' + n.text);
    assert.ok(Date.now() - t0 < 10000 * slow(), 'the endpoint was not blocked');
  } finally {
    await srv.close();
  }
});

test('mcp-http: while a timed-out change still runs no other change starts, and reads go on', async function () {
  const ctx = mkctx();
  const started = [];
  const release = {};
  const srv = await startServer(ctx, {
    callTimeoutMs: 300,
    handleEnvelope: function (c, parsed, o) {
      const m = Array.isArray(parsed) ? parsed[0] : parsed;
      if (!m || m.method !== 'tools/call') return _mcp.handleEnvelope(c, parsed, o);
      const name = m.params.name;
      started.push(name + '#' + m.id);
      const answer = { jsonrpc: '2.0', id: m.id, result: { content: [] } };
      if (m.params.arguments.hang !== true) return Promise.resolve(answer);
      return new Promise(function (resolve, reject) {
        release[m.id] = { resolve: () => resolve(answer), reject: () => reject(new Error('FAKE late failure')) };
      });
    },
  });
  try {
    const tok = _mcpauth.newStaticToken(ctx, 'FAKE-cli').token;
    const sid = (await mcpInit(srv, tok)).headers['mcp-session-id'];
    const msg = (id, name, hang) => ({
      jsonrpc: '2.0',
      id: id,
      method: 'tools/call',
      params: { name: name, arguments: { hang: hang === true } },
    });
    const send = (body) => mcpCall(srv, tok, sid, body);
    const refused = (r, id) => {
      assert.strictEqual(r.status, 200, r.text);
      assert.strictEqual(r.json.id, id);
      assert.strictEqual(r.json.error && r.json.error.code, -32000, r.text);
      assert.match(r.json.error.message, /^not run: .*still running/);
    };
    const runs = async (body) => assert.ok((await send(body)).json.result, 'answered: ' + JSON.stringify(body));

    for (const end of ['resolve', 'reject']) {
      started.length = 0;
      const queued = [send(msg(2, 'keyflip_switch', true)), send(msg(3, 'keyflip_next'))];
      assert.match((await queued[0]).json.error.message, /did not finish within/);
      refused(await queued[1], 3); // it was waiting in the queue when the first one ran out of time
      refused(await send(msg(4, 'FAKE-unknown-tool')), 4); // an unknown tool counts as a change
      const batch = await send([msg(5, 'keyflip_status'), msg(6, 'keyflip_next'), { jsonrpc: '2.0', method: 'x' }]);
      assert.deepStrictEqual(
        batch.json.map((x) => [x.id, x.error.code]),
        [
          [5, -32000],
          [6, -32000],
        ],
      );
      const silent = await send({
        jsonrpc: '2.0',
        method: 'tools/call',
        params: { name: 'keyflip_next', arguments: {} },
      });
      assert.strictEqual(silent.status, 202, 'a message without an id gets no answer: ' + silent.text);
      await runs({ jsonrpc: '2.0', id: 7, method: 'ping' });
      await runs(msg(8, 'keyflip_status'));
      assert.deepStrictEqual(started, ['keyflip_switch#2', 'keyflip_status#8'], 'nothing else started');
      release[2][end]();
      await runs(msg(9, 'keyflip_next'));
    }

    // A read that hangs changes nothing, so it holds nobody up.
    assert.match((await send(msg(10, 'keyflip_status', true))).json.error.message, /did not finish within/);
    await runs(msg(11, 'keyflip_next'));
  } finally {
    await srv.close();
  }
});

test('mcp-http: --public-url takes http only for loopback, and no other scheme', async function () {
  for (const url of ['ftp://127.0.0.1', 'file://localhost/x', 'ws://[::1]:9', 'http://kf.example.test']) {
    // A server that starts all the same is closed, or it would keep the test process alive.
    const refusal = startServer(mkctx(), { publicUrl: url }).then((open) => open.close());
    await assert.rejects(refusal, /must be https/, url);
  }
  const srv = await startServer(mkctx(), { allowHosts: ['[::1]:8443', '[::1]'] });
  try {
    for (const [host, status] of [
      ['[::1]:8443', 200],
      ['[::1]:443', 200],
      ['[::1]:8443:443', 403],
    ]) {
      const r = await req(srv, 'GET', '/.well-known/oauth-protected-resource', { headers: { Host: host } });
      assert.strictEqual(r.status, status, host + ' ' + r.text);
    }
  } finally {
    await srv.close();
  }
});

test('mcpauth: a stored password with unusable scrypt numbers counts as no password', async function () {
  // The last four are whole numbers that scrypt itself takes, or throws on, instead of answering.
  const numbers = [{ N: 0 }, { N: 3 }, { N: 1 }, { N: '131072' }, { r: -1 }, { p: 1.5 }, { p: null }].concat([
    { N: 2 ** 52 },
    { N: 2 ** 30 },
    { r: 2 ** 40 },
    { p: 2 ** 30 },
  ]);
  for (const bad of numbers) {
    const ctx = mkctx();
    _mcpauth.setPassword(ctx, PASSWORD);
    const a = JSON.parse(fs.readFileSync(_mcpauth.authPath(ctx), 'utf8'));
    Object.assign(a.password, bad);
    fs.writeFileSync(_mcpauth.authPath(ctx), JSON.stringify(a));
    assert.strictEqual(_mcpauth.hasPassword(ctx), false, JSON.stringify(bad));
    assert.strictEqual(await _mcpauth.verifyPassword(ctx, PASSWORD), false, JSON.stringify(bad));
  }
});

test('mcp-http: docs describe the --flag=value form, the session cap and the call timeout', function () {
  const doc = fs.readFileSync(path.join(__dirname, '..', 'docs', 'REMOTE-MCP.md'), 'utf8');
  assert.match(doc, /--tools=all/);
  assert.match(doc, /never ignored/);
  assert.match(doc, /least recently/);
  assert.match(doc, /5 minutes/);
});

test('mcp-http: a server error after listen is logged and does not end the process', async function () {
  const ctx = mkctx();
  logmod.init(ctx.configDir, false);
  const srv = await startServer(ctx);
  try {
    const err = Object.assign(new Error('FAKE accept failure'), { code: 'EMFILE' });
    assert.doesNotThrow(function () {
      srv.server.emit('error', err);
    }, 'an error after listen must not be an unhandled EventEmitter error');
    assert.ok(srv.server.listening, 'the server is still listening');
    const r = await req(srv, 'GET', '/.well-known/oauth-protected-resource');
    assert.strictEqual(r.status, 200, r.text);
    const log = fs.readFileSync(path.join(ctx.configDir, 'logs', 'keyflip.log'), 'utf8');
    const lines = log.split('\n').filter(function (l) {
      return l.indexOf('mcp-http server error') !== -1;
    });
    assert.strictEqual(lines.length, 1, log);
    assert.match(lines[0], /mcp-http server error code=EMFILE$/);
    assert.ok(lines[0].indexOf('FAKE accept failure') === -1, 'only the code is logged');
  } finally {
    await srv.close();
    logmod.init(null, false);
  }
});

test('mcp-http: an address already in use still makes start() reject', async function () {
  const ctx = mkctx();
  const first = await startServer(ctx);
  try {
    await assert.rejects(startServer(ctx, { port: first.port }), function (e) {
      return e && e.code === 'EADDRINUSE';
    });
    assert.ok(first.server.listening, 'the first server keeps listening');
  } finally {
    await first.close();
  }
});

// ---- strict arguments: one parser for every word after `keyflip mcp` ----

const TOOLS_LIST = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) + '\n';

// Run the CLI for every argument list, a few at a time. A server that (wrongly) starts is stopped after 6 s.
async function runAll(ctx, lists) {
  const out = new Array(lists.length);
  let next = 0;
  const worker = async function () {
    while (next < lists.length) {
      const i = next++;
      out[i] = await new Promise(function (resolve) {
        const child = _child_process.spawn(process.execPath, [BIN].concat(lists[i]), { env: cliEnv(ctx) });
        const r = { status: null, stdout: '', stderr: '' };
        const timer = setTimeout(function () {
          child.kill('SIGKILL');
        }, 6000);
        child.stdout.on('data', function (d) {
          r.stdout += d;
        });
        child.stderr.on('data', function (d) {
          r.stderr += d;
        });
        child.stdin.on('error', function () {});
        child.stdin.end(TOOLS_LIST);
        child.on('close', function (code) {
          clearTimeout(timer);
          r.status = code;
          resolve(r);
        });
      });
    }
  };
  await Promise.all([worker(), worker(), worker(), worker()]);
  return out;
}

async function assertAllRefused(lists) {
  const ctx = mkctx();
  _mcpauth.setPassword(ctx, PASSWORD);
  const before = fs.readFileSync(_mcpauth.authPath(ctx), 'utf8');
  const results = await runAll(
    ctx,
    lists.map(function (a) {
      return ['mcp'].concat(a);
    }),
  );
  const wrong = [];
  results.forEach(function (r, i) {
    if (r.status !== 2 || r.stdout !== '' || !r.stderr) wrong.push(JSON.stringify(lists[i]) + ' -> ' + r.status);
  });
  assert.deepStrictEqual(wrong, [], 'every form must exit 2, with a message, and answer nothing on stdout');
  assert.strictEqual(fs.readFileSync(_mcpauth.authPath(ctx), 'utf8'), before, 'no token was made or revoked');
}

test('mcp args: stdio refuses every form it would otherwise ignore or misread', async function () {
  await assertAllRefused([
    ['--tool', 'readonly'],
    ['--toolz'],
    ['readonly'],
    ['--'],
    ['--tools', 'all', '--tools', 'readonly'],
    ['--tools=all', '--tools=readonly'],
    ['--tools=--http'],
    ['--tools=--register'],
    ['--tools=--setup'],
    ['--tools', '--setup'],
    ['--port', '0'],
    ['--allow-host', 'a.example.test'],
    ['--trust-proxy'],
    ['--name', 'FAKE-laptop'],
    ['--register=1'],
    ['--setup='],
    ['--setup', '--setup'],
    ['--setup', '--tools', 'readonly'],
    ['--setup', '--register'],
    ['--setup', 'extra'],
  ]);
});

test('mcp args: --http refuses every form it would otherwise ignore or misread', async function () {
  const http_ = ['--http', '--port', '0'];
  await assertAllRefused(
    [
      ['--allow-host', ''],
      ['--allow-host', ' '],
      ['--allow-host='],
      ['--allow-host'],
      ['--allow-host', 'a.example.test', '--allow-host', ''],
      ['--allow-origin', ''],
      ['--allow-origin='],
      ['--allow-origin'],
      ['--allow-origin', '--trust-proxy'],
      ['--public-url', ''],
      ['--public-url'],
      ['--public-url=--trust-proxy'],
      ['--public-url', 'https://a.example.test', '--public-url', 'https://b.example.test'],
      ['--tools=--http'],
      ['--tools', '--trust-proxy'],
      ['--tools', 'all', '--tools', 'readonly'],
      ['--tool', 'readonly'],
      ['--trust-proxy', '--trust-proxy'],
      ['--trust-proxy='],
      ['--http'],
      ['--register'],
      ['--name', 'FAKE-laptop'],
      ['--port', '1'],
      ['extra'],
    ]
      .map(function (a) {
        return http_.concat(a);
      })
      .concat([
        ['--http', '--port', ''],
        ['--http', '--port'],
        ['--http', '--port', ' '],
        ['--http', '--port', '0x10'],
        ['--http', '--port', '65536'],
      ]),
  );
});

test('mcp args: passwd, token and call refuse unknown flags, extra words and empty values', async function () {
  await assertAllRefused([
    ['passwd', 'FAKE-typed-password'],
    ['passwd', '--http'],
    ['passwd', '--force'],
    ['token'],
    ['token', 'toString'],
    ['token', 'new', 'laptop'],
    ['token', 'new', '--label', 'laptop'],
    ['token', 'new', '--name', ''],
    ['token', 'new', '--name'],
    ['token', 'new', '--name=--http'],
    ['token', 'new', '--name', 'a', '--name', 'b'],
    ['token', 'new', '--tools', 'readonly'],
    ['token', 'list', 'extra'],
    ['token', 'list', '--all'],
    ['token', 'revoke'],
    ['token', 'revoke', ''],
    ['token', 'revoke', '--all'],
    ['token', 'revoke', 'FAKE-id', 'FAKE-other'],
    ['call', '--tools', 'readonly'],
  ]);
});

test('mcp args: a word in the wrong place is not printed back (it can be a password)', async function () {
  const [r] = await runAll(mkctx(), [['mcp', 'passwd', 'FAKE-typed-password']]);
  assert.strictEqual(r.status, 2);
  assert.ok(r.stderr.indexOf('FAKE-typed-password') === -1, r.stderr);
});

test('mcp args: token revoke repeats a well-formed id only (the word can be the token itself)', async function () {
  const ctx = mkctx();
  const token = _mcpauth.newStaticToken(ctx, 'FAKE-old').token;
  const [pasted, unknown] = await runAll(ctx, [
    ['mcp', 'token', 'revoke', token],
    ['mcp', 'token', 'revoke', '0123abcd'],
  ]);
  assert.notStrictEqual(pasted.status, 0);
  assert.ok((pasted.stdout + pasted.stderr).indexOf(token) === -1, 'the token was printed');
  assert.match(pasted.stderr, /no static token with that id/);
  assert.match(unknown.stderr, /no static token with id 0123abcd/);
  assert.strictEqual(_mcpauth.listStaticTokens(ctx).length, 1, 'nothing was revoked');
});

test('mcp args: every form in use still works, with the global flags anywhere', async function () {
  const ctx = mkctx();
  _mcpauth.setPassword(ctx, PASSWORD);
  const id = _mcpauth.newStaticToken(ctx, 'FAKE-old').id;
  const url = 'https://kf.example.test';
  const all = _mcp.TOOLS.length;
  const safe = readonlySet().size;
  const toolCount = function (r) {
    return JSON.parse(r.stdout.trim().split('\n')[0]).result.tools.length;
  };
  const [plain, debug, json, setup, setupJson, made, revoked, register] = await runAll(ctx, [
    ['mcp'],
    ['--debug', 'mcp'],
    ['mcp', '--json', '--tools', 'readonly'],
    ['mcp', '--setup'],
    ['mcp', '--setup', '--json'],
    ['mcp', 'token', 'new', '--json', '--name', 'FAKE-laptop'],
    ['mcp', '--json', 'token', 'revoke', id],
    ['mcp', '--register', '--json'],
  ]);
  assert.strictEqual(toolCount(plain), all);
  assert.strictEqual(toolCount(debug), all);
  assert.strictEqual(toolCount(json), safe);
  assert.match(setup.stdout, /mcpServers/);
  assert.strictEqual(setupJson.status, 0, setupJson.stderr);
  assert.ok(JSON.parse(made.stdout).token, made.stderr);
  assert.strictEqual(JSON.parse(revoked.stdout).revoked, id);
  assert.ok(Array.isArray(JSON.parse(register.stdout).registered), register.stderr);

  // Flags in any order, the repeatable ones twice, a label with one dash.
  const started = httpBanner(
    ctx,
    ['--port=0', '--public-url', url, '--trust-proxy']
      .concat(['--allow-host', 'a.example.test', '--allow-host=b.example.test'])
      .concat(['--allow-origin', 'https://c.example.test', '--allow-origin', 'https://d.example.test']),
  );
  assertReadonlyBanner(started);
  assert.match(started.stderr, /resource https:\/\/kf\.example\.test\/mcp/);
});

// A request written by hand: http.request() does not send an empty Host.
function rawStatus(port, headerLines) {
  return new Promise(function (resolve, reject) {
    const sock = net.connect(port, '127.0.0.1', function () {
      sock.write(
        ['GET /.well-known/oauth-protected-resource HTTP/1.1']
          .concat(headerLines, 'Connection: close', '', '')
          .join('\r\n'),
      );
    });
    let text = '';
    sock.on('data', function (d) {
      text += d;
    });
    sock.on('error', reject);
    sock.on('close', function () {
      resolve(Number((/^HTTP\/1\.1 (\d{3})/.exec(text) || [])[1]));
    });
  });
}

test('mcp-http: an empty Host or Origin gets 403, whatever the caller of start() allowed', async function () {
  const configs = [{}, { publicUrl: 'https://kf.example.test' }];
  [[''], [' '], ['a.example.test', ''], [null], [undefined], [':443'], ['https://'], ['HTTPS://']].forEach(
    function (bad) {
      configs.push({ allowHosts: bad }, { allowOrigins: bad });
    },
  );
  configs.push({ allowOrigins: ['/'] }, { publicUrl: '' });
  for (const [i, config] of configs.entries()) {
    const label = JSON.stringify(config);
    let srv = null;
    try {
      srv = await startServer(mkctx(), config);
    } catch (e) {
      assert.match(e.message, /empty/, label);
    }
    // The first two are ordinary configurations; every other one holds an empty entry and must not start.
    if (i > 1) {
      if (srv) await srv.close();
      assert.strictEqual(srv, null, label + ' must be refused');
      continue;
    }
    assert.ok(srv, label);
    try {
      const host = 'Host: 127.0.0.1:' + srv.port;
      assert.strictEqual(await rawStatus(srv.port, [host]), 200, label);
      assert.strictEqual(await rawStatus(srv.port, ['Host:']), 403, label);
      assert.strictEqual(await rawStatus(srv.port, ['Host: ']), 403, label);
      assert.strictEqual(await rawStatus(srv.port, [host, 'Origin:']), 403, label);
      assert.strictEqual(await rawStatus(srv.port, [host, 'Origin: ']), 403, label);
    } finally {
      await srv.close();
    }
  }
});

test('mcp passwd: Ctrl-D and Ctrl-C at either prompt end with exit 1 and a message', async function (t) {
  const stdin = Object.getOwnPropertyDescriptor(process, 'stdin');
  const realWrite = process.stderr.write;
  const realExit = process.exitCode;
  t.after(function () {
    if (stdin) Object.defineProperty(process, 'stdin', stdin);
    process.stderr.write = realWrite;
    process.exitCode = realExit;
  });
  for (const key of ['\x04', '\x03']) {
    for (const typed of [null, 'FAKE-first-entry\r']) {
      const ctx = mkctx();
      const input = new PassThrough();
      Object.assign(input, { isTTY: true, setRawMode: function () {} });
      Object.defineProperty(process, 'stdin', { value: input, configurable: true });
      let err = '';
      let prompts = 0;
      process.stderr.write = function (s) {
        err += s;
        // Answer each prompt only after it is shown, as a person does.
        if (/password \(min|Repeat/.test(String(s))) {
          prompts++;
          setImmediate(function () {
            input.write(prompts === 1 && typed ? typed : key);
          });
        }
        return true;
      };
      process.exitCode = 0;
      let timer;
      const ended = await Promise.race([
        main(['mcp', 'passwd'], ctx).then(function () {
          return true;
        }),
        new Promise(function (r) {
          timer = setTimeout(r, 2000 * slow(), false);
        }),
      ]);
      clearTimeout(timer);
      const code = process.exitCode;
      process.stderr.write = realWrite;
      process.exitCode = realExit;
      const label = JSON.stringify([key, typed]);
      assert.strictEqual(ended, true, label + ': the prompt never settled');
      assert.strictEqual(code, 1, label);
      assert.match(err, /nothing was changed/, label);
      assert.strictEqual(prompts, typed ? 2 : 1, label);
      assert.ok(err.indexOf('FAKE-first-entry') === -1, 'not echoed');
      assert.strictEqual(_mcpauth.hasPassword(ctx), false, label);
    }
  }
});

// ---- login guard: bounded waiting, uncharged refusals, eviction order, damaged password hash ----

// Wait until cond() holds, at most ms. -> whether it did
async function until(cond, ms) {
  const end = Date.now() + ms * slow();
  while (!cond()) {
    if (Date.now() > end) return false;
    await new Promise(function (r) {
      setTimeout(r, 5);
    });
  }
  return true;
}

// Rewrite the stored login password. With a hash made here at a low cost a burst of checks takes no CPU time.
function editPassword(ctx, change) {
  const file = _mcpauth.authPath(ctx);
  const a = JSON.parse(fs.readFileSync(file, 'utf8'));
  Object.assign(a.password, change);
  fs.writeFileSync(file, JSON.stringify(a), { mode: 0o600 });
}
function cheapPassword(ctx) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(PASSWORD, salt, 32, { N: 1024, r: 8, p: 1 });
  editPassword(ctx, { N: 1024, salt: salt.toString('base64'), hash: hash.toString('base64') });
}

test('mcp-http: at most 50 delayed logins wait at once; one more gets 429 with Retry-After and is not charged', async function () {
  const ctx = mkctx();
  const srv = await startServer(ctx, { trustProxy: true });
  try {
    cheapPassword(ctx);
    const clientId = await register(srv);
    const pk = pkcePair();
    // 19 failures first: from here on every attempt is delayed by 1 to 5 s, so the room stays full for a while.
    const prime = [];
    for (let i = 0; i < 19; i++) prime.push(attempt(srv, clientId, pk, 'FAKE-wrong', '198.18.9.' + i));
    (await Promise.all(prime)).forEach(function (r) {
      assert.strictEqual(r.status, 401);
    });
    const burst = [];
    for (let i = 0; i < 120; i++) burst.push(attempt(srv, clientId, pk, 'FAKE-wrong', '198.18.0.' + i));
    assert.ok(
      await until(function () {
        return srv.stats.loginsWaiting === 50;
      }, 3000),
      'the waiting room never reached its cap: ' + srv.stats.loginsWaiting,
    );
    // The owner retries while the room is full: refused, but not because of anything the owner did.
    for (let i = 0; i < 6; i++) {
      const r = await attempt(srv, clientId, pk, PASSWORD, '203.0.113.50');
      assert.strictEqual(r.status, 429, r.text);
      assert.match(r.text, /at once/, 'busy, not locked');
      assert.ok(Number(r.headers['retry-after']) >= 1);
    }
    const results = await Promise.all(burst);
    const refused = results.filter(function (r) {
      return r.status === 429;
    });
    assert.ok(refused.length > 0);
    refused.forEach(function (r) {
      assert.ok(Number(r.headers['retry-after']) >= 1);
    });
    assert.strictEqual(
      results.filter(function (r) {
        return r.status === 401;
      }).length,
      120 - refused.length,
    );
    assert.strictEqual(srv.stats.loginsMaxWaiting, 50);
    assert.strictEqual(srv.stats.loginsWaiting, 0, 'every place is given back');
    const owner = await attempt(srv, clientId, pk, PASSWORD, '203.0.113.50');
    assert.strictEqual(owner.status, 302, 'the owner was not charged: ' + owner.text);
  } finally {
    await srv.close();
  }
});

test("mcp-http: an owner who retries during someone else's burst of checks is never locked out", async function () {
  const ctx = mkctx();
  const srv = await startServer(ctx, { trustProxy: true });
  try {
    const clientId = await register(srv);
    const pk = pkcePair();
    const burst = [];
    for (let i = 0; i < 10; i++) burst.push(attempt(srv, clientId, pk, 'FAKE-wrong', '198.18.1.' + i));
    assert.ok(
      await until(function () {
        return srv.stats.scryptInflight === 2;
      }, 5000),
    );
    for (let i = 0; i < 6; i++) {
      const r = await attempt(srv, clientId, pk, PASSWORD, '203.0.113.51');
      assert.strictEqual(r.status, 302, 'retry ' + i + ': ' + r.status);
    }
    await Promise.all(burst);
    assert.ok(srv.stats.scryptMaxInflight <= 2);
    assert.strictEqual(srv.stats.scryptInflight, 0);
  } finally {
    await srv.close();
  }
});

test('mcp-http: at the source cap the source that failed longest ago is dropped, not one still attacking', function () {
  const g = _mcphttp.createGuard(function () {
    return 1000;
  });
  for (let i = 0; i < 4; i++) g.fail('198.51.100.1');
  for (let i = 0; i < 9999; i++) g.fail('10.0.' + (i >> 8) + '.' + (i & 255));
  g.fail('198.51.100.1');
  assert.ok(g.wait('198.51.100.1') > 0, 'locked at its fifth failure');
  for (let i = 0; i < 100; i++) g.fail('10.1.0.' + i);
  assert.strictEqual(g.sizes().sources, 10000);
  assert.ok(g.wait('198.51.100.1') > 0, 'still locked after 100 new sources');
});

test('mcp-http: a stored password hash that decodes to too few bytes accepts no password', async function () {
  for (const hash of ['===', '=', '!', 'AA==', 'AAAAAAAAAAAAAAAAAAAAAA==']) {
    const ctx = mkctx();
    const srv = await startServer(ctx);
    try {
      const clientId = await register(srv);
      editPassword(ctx, { hash: hash });
      const r = await attempt(srv, clientId, pkcePair(), 'FAKE-anything');
      assert.strictEqual(r.status, 401, hash + ' -> ' + r.status);
    } finally {
      await srv.close();
    }
    assert.strictEqual(_mcpauth.hasPassword(ctx), false, hash + ' is no password');
    await assert.rejects(_mcphttp.start(ctx, { port: 0, allowedTools: readonlySet() }), /keyflip mcp passwd/);
  }
});
