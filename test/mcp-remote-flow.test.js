// Remote MCP end to end (FAB-5767): the flow a claude.ai custom connector makes, through a proxy that does what
// Tailscale Funnel does (keeps Host, SETS X-Forwarded-For), with a browser that sends the Origin its rules give.
// Then what a stranger can do at the same address, and what the exposed tools let out. Every secret is a FAKE- value.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import http from 'http';
import crypto from 'crypto';
import { makeCtx, writeClaude } from './helpers.js';
import * as core from '../src/core.js';
import * as threads from '../src/threads.js';
import * as logmod from '../src/log.js';
import * as runner from '../src/runner.js';
import * as _mcp from '../src/mcp.js';
import * as _mcphttp from '../src/mcphttp.js';
import * as _mcpauth from '../src/mcpauth.js';
import * as _mcpexpose from '../src/mcpexpose.js';
import * as _mcpstale from '../src/mcpstale.js';

const PASSWORD = 'FAKE-correct-horse-battery';
const HOST = 'kf.example.test:8443';
const BASE = 'https://' + HOST;
const CLAUDE_CALLBACK = 'https://claude.ai/api/mcp/auth_callback';
const OWNER_IP = '198.51.100.7';

function mkctx(t) {
  const ctx = makeCtx({ home: fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'keyflip-mcpflow-')) });
  t.after(function () {
    logmod.init(null, false);
    fs.rmSync(ctx.home, { recursive: true, force: true });
  });
  return ctx;
}

// One "machine": keyflip on a loopback port behind the proxy. restart() is a new server process as far as memory goes.
async function machine(t, extra) {
  const ctx = mkctx(t);
  _mcpauth.setPassword(ctx, PASSWORD);
  const m = { ctx: ctx, clock: { t: Date.now() }, srv: null };
  m.start = async function () {
    m.srv = await _mcphttp.start(
      ctx,
      Object.assign(
        {
          port: 0,
          publicUrl: BASE,
          trustProxy: true,
          allowedTools: _mcpexpose.resolve(_mcp.TOOLS, 'readonly').names,
          staleTracker: _mcpstale.createTracker({ disabled: true }),
          now: function () {
            return m.clock.t;
          },
        },
        extra || {},
      ),
    );
  };
  m.restart = async function () {
    await m.srv.close();
    await m.start();
  };
  const proxy = http.createServer(function (q, s) {
    const headers = Object.assign({}, q.headers);
    headers['x-forwarded-for'] = headers['x-test-from'] || OWNER_IP;
    headers['x-forwarded-host'] = q.headers.host;
    headers['x-forwarded-proto'] = 'https';
    delete headers['x-test-from'];
    const up = http.request(
      { host: '127.0.0.1', port: m.srv.port, method: q.method, path: q.url, headers: headers },
      function (r) {
        s.writeHead(r.statusCode, r.headers);
        r.pipe(s);
      },
    );
    up.on('error', function () {
      s.writeHead(502);
      s.end();
    });
    q.pipe(up);
  });
  await m.start();
  await new Promise(function (r) {
    proxy.listen(0, '127.0.0.1', r);
  });
  t.after(async function () {
    proxy.closeAllConnections();
    proxy.close();
    await m.srv.close();
  });
  m.req = function (method, url, opts) {
    opts = opts || {};
    const headers = Object.assign({ Host: HOST }, opts.headers || {});
    let body;
    if (opts.form) {
      body = new URLSearchParams(opts.form).toString();
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
    } else if (opts.json !== undefined) {
      body = JSON.stringify(opts.json);
      headers['Content-Type'] = 'application/json';
    }
    return new Promise(function (resolve, reject) {
      const p = String(url).startsWith(BASE) ? String(url).slice(BASE.length) : String(url);
      const r = http.request(
        { host: '127.0.0.1', port: proxy.address().port, method: method, path: p, headers: headers },
        function (res) {
          let text = '';
          res.setEncoding('utf8');
          res.on('data', function (c) {
            text += c;
          });
          res.on('end', function () {
            let json = null;
            try {
              json = JSON.parse(text);
            } catch {
              /* not JSON */
            }
            resolve({ status: res.statusCode, headers: res.headers, text: text, json: json });
          });
        },
      );
      r.on('error', reject);
      r.end(body);
    });
  };
  // POST /mcp the way a client of `version` does it
  m.rpc = function (token, sid, msg, version) {
    const headers = { Accept: 'application/json, text/event-stream' };
    if (token) headers.Authorization = 'Bearer ' + token;
    if (sid) headers['Mcp-Session-Id'] = sid;
    if (version) headers['MCP-Protocol-Version'] = version;
    return m.req('POST', '/mcp', { headers: headers, json: Object.assign({ jsonrpc: '2.0' }, msg) });
  };
  return m;
}

function initMsg(version) {
  return {
    id: 0,
    method: 'initialize',
    params: { protocolVersion: version, capabilities: {}, clientInfo: { name: 'claude-ai', version: '1' } },
  };
}

// What a browser does with the login page: it sends back the form's fields, with the Origin that the page's
// Referrer-Policy yields. Under `no-referrer` that is `null` for every form POST, also to the page's own site (Fetch
// standard, "append a request Origin header"; web-platform-tests fetch/origin/assorted.window.js).
async function submitLogin(m, url, password, headers) {
  const page = await m.req('GET', url, { headers: headers });
  assert.strictEqual(page.status, 200, page.text);
  const form = {};
  for (const f of page.text.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g))
    form[f[1]] = f[2]
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&lt;/g, '<')
      .replace(/&amp;/g, '&');
  form.password = password;
  const origin = page.headers['referrer-policy'] === 'no-referrer' ? 'null' : BASE;
  const action = /<form method="post" action="([^"]+)">/.exec(page.text)[1];
  return m.req('POST', action, { form: form, headers: Object.assign({ Origin: origin }, headers) });
}

async function register(m, redirectUris) {
  const r = await m.req('POST', '/register', {
    json: {
      client_name: 'Claude',
      redirect_uris: redirectUris || [CLAUDE_CALLBACK],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      scope: 'mcp',
    },
  });
  assert.strictEqual(r.status, 201, r.text);
  return r.json.client_id;
}

function authorizeUrl(clientId, over) {
  const verifier = crypto.randomBytes(32).toString('base64url');
  const q = Object.assign(
    {
      response_type: 'code',
      client_id: clientId,
      redirect_uri: CLAUDE_CALLBACK,
      code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
      state: 'FAKE-state',
      scope: 'mcp',
      resource: BASE + '/mcp',
    },
    over || {},
  );
  return { url: BASE + '/authorize?' + new URLSearchParams(q), verifier: verifier };
}

function exchange(m, clientId, code, verifier, redirectUri) {
  return m.req('POST', '/token', {
    form: {
      grant_type: 'authorization_code',
      code: code,
      client_id: clientId,
      redirect_uri: redirectUri || CLAUDE_CALLBACK,
      code_verifier: verifier,
      resource: BASE + '/mcp',
    },
  });
}

test('remote MCP flow: a claude.ai connector signs in behind Funnel, works, refreshes and survives a restart', async function (t) {
  const m = await machine(t);

  // 1. No token: 401 with the pointer. Both well-known forms give the same document, for the URL the user typed.
  const first = await m.rpc(null, null, initMsg('2025-11-25'));
  assert.strictEqual(first.status, 401);
  const pointer = /resource_metadata="([^"]+)"/.exec(first.headers['www-authenticate'])[1];
  assert.strictEqual(pointer, BASE + '/.well-known/oauth-protected-resource');
  const pr = await m.req('GET', pointer);
  const prPath = await m.req('GET', '/.well-known/oauth-protected-resource/mcp');
  assert.strictEqual(pr.status, 200);
  assert.deepStrictEqual(prPath.json, pr.json);
  assert.strictEqual(pr.json.resource, BASE + '/mcp');

  // 2. The authorization server's metadata.
  const issuer = pr.json.authorization_servers[0];
  const as = (await m.req('GET', issuer + '/.well-known/oauth-authorization-server')).json;
  assert.strictEqual(as.issuer, issuer);
  assert.deepStrictEqual(as.code_challenge_methods_supported, ['S256']);
  assert.ok(as.token_endpoint_auth_methods_supported.includes('none'));
  assert.strictEqual(as.authorization_response_iss_parameter_supported, true, 'RFC 9207 2.3: iss is announced');

  // 3. Registration, the login page, a wrong password, the right one.
  const clientId = await register(m);
  const a = authorizeUrl(clientId);
  const wrong = await submitLogin(m, a.url, 'FAKE-wrong-password');
  assert.strictEqual(wrong.status, 401, 'a browser reaches the password check: ' + wrong.text);
  assert.match(wrong.text, /Wrong password/);
  const back = await submitLogin(m, a.url, PASSWORD);
  assert.strictEqual(back.status, 302, back.text);
  const loc = new URL(back.headers.location);
  assert.strictEqual(loc.origin + loc.pathname, CLAUDE_CALLBACK);
  assert.strictEqual(loc.searchParams.get('state'), 'FAKE-state');
  assert.strictEqual(loc.searchParams.get('iss'), as.issuer);

  // 4. The code buys tokens once.
  const code = loc.searchParams.get('code');
  const tok = await exchange(m, clientId, code, a.verifier);
  assert.strictEqual(tok.status, 200, tok.text);
  assert.strictEqual(tok.json.token_type, 'Bearer');
  const again = await exchange(m, clientId, code, a.verifier);
  assert.strictEqual(again.status, 400);
  assert.strictEqual(again.json.error, 'invalid_grant');

  // 5. A client of the 2026-07-28 revision asks first; it goes back to `initialize` on a 400 that is no error of its own.
  let access = tok.json.access_token;
  const probe = await m.rpc(access, null, { id: 9, method: 'server/discover', params: {} }, '2026-07-28');
  assert.strictEqual(probe.status, 400);
  assert.ok(![-32020, -32021, -32022].includes(probe.json.error.code), 'not a 2026-07-28 error: ' + probe.text);

  // 6. Every version Claude speaks, also when the header already names a newer one.
  for (const v of ['2025-11-25', '2025-06-18', '2025-03-26']) {
    const r = await m.rpc(access, null, initMsg(v));
    assert.strictEqual(r.status, 200, r.text);
    assert.strictEqual(r.json.result.protocolVersion, v);
  }
  const init = await m.rpc(access, null, initMsg('2099-01-01'), '2099-01-01');
  assert.strictEqual(init.status, 200, init.text);
  const v = init.json.result.protocolVersion;
  assert.ok(_mcp.SUPPORTED_VERSIONS.includes(v));
  const sid = init.headers['mcp-session-id'];
  assert.ok(sid);
  assert.strictEqual((await m.rpc(access, sid, { method: 'notifications/initialized' }, v)).status, 202);
  assert.strictEqual((await m.rpc(access, sid, { id: 1, method: 'ping' }, '2099-01-01')).status, 400);

  // 7. The tools, one call, no stream of the server's own.
  const list = await m.rpc(access, sid, { id: 2, method: 'tools/list' }, v);
  const names = list.json.result.tools.map((x) => x.name);
  assert.ok(names.includes('keyflip_status'));
  assert.ok(!names.includes('keyflip_switch') && !names.includes('keyflip_verify'));
  const call = { id: 3, method: 'tools/call', params: { name: 'keyflip_config_get', arguments: {} } };
  call.params.arguments.key = 'autoswitch.threshold';
  assert.strictEqual((await m.rpc(access, sid, call, v)).json.result.structuredContent.value, 95);
  const get = await m.req('GET', '/mcp', {
    headers: { Accept: 'text/event-stream', Authorization: 'Bearer ' + access, 'Mcp-Session-Id': sid },
  });
  assert.strictEqual(get.status, 405);

  // 8. The server is restarted: the login stays, the session is gone with the 404 that makes a client initialize again.
  await m.restart();
  assert.strictEqual((await m.rpc(access, sid, call, v)).status, 404);
  const init2 = await m.rpc(access, null, initMsg(v));
  assert.strictEqual(init2.status, 200, init2.text);
  const sid2 = init2.headers['mcp-session-id'];
  assert.strictEqual((await m.rpc(access, sid2, call, v)).status, 200);

  // 9. The access token runs out: 401, refresh (rotated, also over a restart), the session goes on.
  m.clock.t += 61 * 60 * 1000;
  const expired = await m.rpc(access, sid2, call, v);
  assert.strictEqual(expired.status, 401);
  assert.match(expired.headers['www-authenticate'], /error="invalid_token"/);
  const refresh = (rt) =>
    m.req('POST', '/token', { form: { grant_type: 'refresh_token', refresh_token: rt, client_id: clientId } });
  const r1 = await refresh(tok.json.refresh_token);
  assert.strictEqual(r1.status, 200, r1.text);
  assert.notStrictEqual(r1.json.refresh_token, tok.json.refresh_token);
  access = r1.json.access_token;
  assert.strictEqual((await m.rpc(access, sid2, call, v)).status, 200, 'the session belongs to the client');
  await m.restart();
  const r2 = await refresh(r1.json.refresh_token);
  assert.strictEqual(r2.status, 200, r2.text);
  const spent = await refresh(tok.json.refresh_token);
  assert.strictEqual(spent.status, 400);
  assert.strictEqual(spent.json.error, 'invalid_grant', 'the code Claude reads as "sign in again"');
  assert.strictEqual((await m.rpc(r2.json.access_token, null, initMsg(v))).status, 401, 'reuse ends the login');

  // 10. The end of a session.
  const s = _mcpauth.newStaticToken(m.ctx, 'FAKE-cli').token;
  const last = (await m.rpc(s, null, initMsg(v))).headers['mcp-session-id'];
  const del = () => m.req('DELETE', '/mcp', { headers: { Authorization: 'Bearer ' + s, 'Mcp-Session-Id': last } });
  assert.strictEqual((await del()).status, 204);
  assert.strictEqual((await del()).status, 404);
});

test('remote MCP flow: a native client may come back on another loopback port, and nothing else may differ', async function (t) {
  const m = await machine(t);
  const clientId = await register(m, ['http://localhost:3118/callback', 'https://claude.ai:8443/cb']);
  const status = async (uri) => (await m.req('GET', authorizeUrl(clientId, { redirect_uri: uri }).url)).status;
  assert.strictEqual(await status('http://localhost:3118/callback'), 200);
  assert.strictEqual(await status('http://localhost:51234/callback'), 200);
  assert.strictEqual(await status('http://localhost/callback'), 200);
  for (const uri of [
    'http://localhost:51234/other',
    'http://localhost:51234/callback?x=1',
    'http://localhost:51234/callback#x',
    'http://127.0.0.1:3118/callback',
    'https://localhost:3118/callback',
    'http://localhost.example.test:3118/callback',
    'http://user@localhost:3118/callback',
    'https://claude.ai:9443/cb', // only loopback: another port of a public host is another server
    'https://claude.ai/cb',
  ])
    assert.strictEqual(await status(uri), 400, uri);

  // The code is bound to the address that asked, port included.
  const a = authorizeUrl(clientId, { redirect_uri: 'http://localhost:51234/callback' });
  const codeOf = async () => new URL((await submitLogin(m, a.url, PASSWORD)).headers.location).searchParams.get('code');
  const other = await exchange(m, clientId, await codeOf(), a.verifier, 'http://localhost:3118/callback');
  assert.strictEqual(other.status, 400);
  const good = await exchange(m, clientId, await codeOf(), a.verifier, 'http://localhost:51234/callback');
  assert.strictEqual(good.status, 200, good.text);
});

test('remote MCP flow: before the password nobody is sent anywhere (no open redirector)', async function (t) {
  const m = await machine(t);
  const clientId = await register(m, ['https://evil.example.test/x']);
  for (const over of [
    { response_type: 'token' },
    { code_challenge: 'x' },
    { code_challenge_method: 'plain' },
    { resource: 'https://other.example.test/mcp' },
    { redirect_uri: 'https://elsewhere.example.test/' },
  ]) {
    const url = authorizeUrl(clientId, Object.assign({ redirect_uri: 'https://evil.example.test/x' }, over)).url;
    const r = await m.req('GET', url);
    assert.strictEqual(r.status, 400, JSON.stringify(over));
    assert.strictEqual(r.headers.location, undefined, JSON.stringify(over));
  }
});

test('remote MCP flow: a stranger behind the proxy locks out only themselves, whatever they put in X-Forwarded-For', async function (t) {
  const m = await machine(t);
  const url = authorizeUrl(await register(m)).url;
  const codes = [];
  for (let i = 0; i < 7; i++) {
    const headers = { 'X-Test-From': '203.0.113.9', 'X-Forwarded-For': '192.0.2.' + i };
    codes.push((await submitLogin(m, url, 'FAKE-wrong-' + i, headers)).status);
  }
  assert.deepStrictEqual(codes, [401, 401, 401, 401, 401, 429, 429]);
  assert.strictEqual((await submitLogin(m, url, PASSWORD, { 'X-Test-From': '203.0.113.9' })).status, 429);
  assert.strictEqual((await submitLogin(m, url, PASSWORD)).status, 302, 'the owner, from another address');
});

test('remote MCP flow: one stranger with a whole IPv6 /64 is one source, and the owner still gets in', async function (t) {
  const m = await machine(t);
  const url = authorizeUrl(await register(m)).url;
  const tries = [];
  // More addresses than the waiting room has places.
  for (let i = 1; i <= 60; i++)
    tries.push(submitLogin(m, url, 'FAKE-wrong-' + i, { 'X-Test-From': '2001:db8:1:2::' + i.toString(16) }));
  const codes = (await Promise.all(tries)).map((r) => r.status);
  assert.strictEqual(codes.filter((c) => c === 401).length, 5, 'five free tries for the /64: ' + codes);
  assert.ok(m.srv.stats.loginsMaxWaiting < 50, 'the waiting room keeps places for others');
  assert.strictEqual((await submitLogin(m, url, PASSWORD, { 'X-Test-From': '2001:db8:1:3::1' })).status, 302);

  const g = _mcphttp.sourceGroup;
  assert.strictEqual(g('2001:DB8:1:2:3:4:5:6'), g('2001:db8:1:2::9'));
  assert.notStrictEqual(g('2001:db8::1'), g('2001:db8:0:1::1'));
  for (const ip of ['198.51.100.7', '::ffff:198.51.100.7', '127.0.0.1', '::1', '']) assert.strictEqual(g(ip), ip);
  assert.strictEqual(g('fe80::1%en0'), g('fe80::2'));
});

test('remote MCP flow: registrations of a stranger do not push out the client the owner is signing in with', async function (t) {
  const m = await machine(t);
  const clientId = await register(m);
  const a = authorizeUrl(clientId);
  assert.strictEqual((await m.req('GET', a.url)).status, 200);
  for (let i = 0; i < 60; i++) {
    const r = await m.req('POST', '/register', {
      json: { redirect_uris: ['https://evil.example.test/' + i] },
      headers: { 'X-Test-From': '203.0.113.9' },
    });
    assert.strictEqual(r.status, 201, r.text);
    m.clock.t++;
  }
  const back = await submitLogin(m, a.url, PASSWORD);
  assert.strictEqual(back.status, 302, back.text);
  const code = new URL(back.headers.location).searchParams.get('code');
  assert.strictEqual((await exchange(m, clientId, code, a.verifier)).status, 200);
  const clients = JSON.parse(fs.readFileSync(_mcpauth.oauthPath(m.ctx), 'utf8')).clients;
  assert.strictEqual(Object.keys(clients).length, 50, 'the table stays bounded');
});

test('remote MCP flow: the addresses that are allowed are answered, in any case and with the default port', async function (t) {
  const m = await machine(t, {
    publicUrl: 'HTTPS://KF.Example.Test',
    allowHosts: ['Other.Example.Test'],
    allowOrigins: ['https://app.example.test/'],
  });
  const status = async (host, origin) =>
    (await m.req('GET', '/.well-known/oauth-protected-resource', { headers: { Host: host, ...(origin || {}) } }))
      .status;
  for (const h of ['kf.example.test', 'KF.example.test', 'kf.example.test:443', 'other.example.test:443'])
    assert.strictEqual(await status(h), 200, h);
  for (const h of ['kf.example.test:8443', 'evil.example.test', 'kf.example.test.evil.test'])
    assert.strictEqual(await status(h), 403, h);
  for (const o of ['https://kf.example.test', 'https://other.example.test', 'https://app.example.test'])
    assert.strictEqual(await status('kf.example.test', { Origin: o }), 200, o);
  for (const o of ['http://kf.example.test', 'https://claude.ai', 'null'])
    assert.strictEqual(await status('kf.example.test', { Origin: o }), 403, o);
});

// ---- what is exposed --------------------------------------------------------------------------------------------

test('remote MCP tools: every read-only tool is on exactly one of the two lists', function () {
  const byName = new Map(_mcp.TOOLS.map((x) => [x.name, x]));
  const open = _mcp.TOOLS.filter(_mcpexpose.isUnreviewed).map((x) => x.name);
  assert.deepStrictEqual(
    open,
    [],
    'new read-only tools, closed to remote clients until someone puts them in REVIEWED or DENYLIST (src/mcpexpose.js)',
  );
  _mcpexpose.REVIEWED.forEach(function (n) {
    assert.ok(byName.has(n), 'REVIEWED names no tool: ' + n);
    assert.ok(_mcpexpose.isReadOnly(byName.get(n)), 'REVIEWED names a tool that is not read-only: ' + n);
    assert.ok(!_mcpexpose.isDenied(n), 'on both lists: ' + n);
  });
});

test('remote MCP tools: a read-only tool nobody has reviewed is refused by readonly and by all', async function (t) {
  const fresh = { name: 'keyflip_fake_new', annotations: { readOnlyHint: true, destructiveHint: false } };
  const tools = _mcp.TOOLS.concat([fresh]);
  for (const spec of ['readonly', 'all', '']) {
    const r = _mcpexpose.resolve(tools, spec);
    assert.ok(!r.names.has(fresh.name), spec);
    const msg = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: fresh.name, arguments: {} } };
    const answer = await _mcp.handleEnvelope(mkctx(t), msg, { allowedTools: r.names, remote: true });
    assert.match(answer.error.message, /unknown tool/);
  }
  const exact = _mcpexpose.resolve(tools, 'readonly,keyflip_fake_new');
  assert.ok(exact.names.has(fresh.name), 'the exact name still opens it');
  assert.match(exact.warnings.join('\n'), /keyflip_fake_new.*not been reviewed/);
});

test('remote MCP tools: no exposed tool lets out a planted token, password or e-mail address', async function (t) {
  const ctx = makeCtx({ appDataDir: true, fetch: async () => ({ ok: false, status: 401, json: async () => ({}) }) });
  t.after(function () {
    logmod.init(null, false);
    fs.rmSync(ctx.home, { recursive: true, force: true });
  });
  const planted = {
    github: 'ghp_' + 'FAKE1234567890abcdefFAKE1234567890ab',
    anthropic: 'sk-ant-api03-FAKEabcdefghijklmnop1234567890',
    password: 'FAKE-kiraz-agaci',
    header: 'FAKEplainheadervalue99',
    access: 'FAKE-access-token-aaaaaaaaaaaa',
    ownerMail: 'owner.long@example.test',
    otherMail: 'boss@corp.example',
  };
  // The first token stands at the start of a line: in the JSON text of an answer an `n` comes right before it.
  const prose =
    'notes:\n' +
    planted.anthropic +
    '\npassword: ' +
    planted.password +
    '\nuse ' +
    planted.github +
    ' or mail ' +
    planted.otherMail +
    '\nmigration';
  [planted.ownerMail, planted.otherMail].forEach(function (email, i) {
    writeClaude(ctx, { oauthAccount: { emailAddress: email }, userID: 'u' + i });
    ctx.store.setLive(JSON.stringify({ claudeAiOauth: { accessToken: planted.access + i, refreshToken: 'FAKE-r' } }));
    core.addCurrent(ctx);
  });
  const sid = '11111111-2222-4333-8444-555555555555';
  const turns = [
    ['user', prose],
    ['user', 'password: ' + planted.password],
    ['assistant', 'migration answer ' + planted.github],
  ];
  const put = function (file, value) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
  };
  put(
    path.join(ctx.home, '.claude', 'projects', '-work-proj', sid + '.jsonl'),
    turns
      .map(([role, content], i) =>
        JSON.stringify({
          type: role,
          sessionId: sid,
          timestamp: '2026-01-01T10:00:0' + i + '.000Z',
          cwd: '/work/proj',
          message: { role: role, content: content },
        }),
      )
      .join('\n') + '\n',
  );
  put(path.join(ctx.configDir, 'jobs.json'), {
    jobs: [
      { id: 'j1', prompt: prose, result: prose, status: 'done', cwd: '/w' },
      { id: 'j2', prompt: 'x', error: 'login failed, password: ' + planted.password, status: 'error', cwd: '/w' },
    ],
  });
  const runId = 'j-20260101-100000-abcdef';
  put(runner.jobFile(ctx, runId), {
    id: runId,
    owner: 'script:x',
    tool: 'script',
    state: 'exited',
    exitCode: 0,
    cwd: '/w',
    cmd: [
      'env',
      'API_KEY=' + planted.password,
      'sync',
      '--password',
      planted.password,
      '-H',
      'x-api-key: ' + planted.header,
    ],
    startedAt: '2026-01-01T10:00:00.000Z',
    endedAt: '2026-01-01T10:00:01.000Z',
  });
  put(path.join(ctx.configDir, 'memory', 'migration.md'), '# migration\n' + prose);
  put(path.join(ctx.configDir, 'proxy-routes.json'), {
    version: 1,
    transforms: { setHeaders: { 'x-api-key': planted.header, 'x-goog-api-key': planted.header } },
  });
  logmod.init(ctx.configDir, false);
  logmod.log('switch to ' + planted.ownerMail + ' with ' + planted.github);
  logmod.log('sync failed, password: ' + planted.password + ' was refused');
  const tool = (n) => _mcp.TOOLS.find((x) => x.name === n);
  await tool('keyflip_conv_index').run(ctx, { confirm: true });
  await tool('keyflip_provider_add').run(ctx, {
    name: 'relay',
    base_url: 'https://user:' + planted.header + '@relay.example.test/v1',
    confirm: true,
  });
  await tool('keyflip_provider_add').run(ctx, {
    name: 'relay2',
    base_url: 'https://relay.example.test/v1?api_key=' + planted.header,
    confirm: true,
  });
  const thread = threads.create(ctx, { title: 'migration ' + planted.ownerMail, members: [{ sessionId: sid }] });

  const lexical = { query: 'migration', mode: 'lexical' };
  const calls = {
    keyflip_status: [{}],
    keyflip_list: [{}],
    keyflip_switch_plan: [{ name: 'boss' }],
    keyflip_providers: [{}],
    keyflip_proxy_status: [{}],
    keyflip_proxy_routes: [{}],
    keyflip_proxy_explain: [{ model: 'claude-opus-4' }],
    keyflip_cooldowns: [{}],
    keyflip_autoswitch_plan: [{}],
    keyflip_conv_list: [{}],
    keyflip_conv_show: [{ id: sid }, { id: sid, format: 'json' }, { id: sid, format: 'html' }],
    keyflip_conv_search: [
      { ...lexical, per_conv: 9 },
      { ...lexical, raw: true },
      { ...lexical, mine: true },
    ],
    keyflip_conv_context: [lexical, { ...lexical, raw: true }],
    keyflip_threads: [{}, { suggest: true }, { slug: thread.slug, timeline: true }],
    keyflip_recall: [{ query: 'migration' }],
    keyflip_memory: [{ key: 'migration' }],
    keyflip_jobs: [{}, { id: 'j1' }, { id: 'j2' }],
    keyflip_run_list: [{ all: true }],
    keyflip_run_status: [{ id: runId }],
    keyflip_audit_log: [{}],
    keyflip_pii_scrub_text: [{ text: prose }],
  };
  const exposed = _mcpexpose.resolve(_mcp.TOOLS, 'readonly').names;
  const seen = {};
  for (const [name, list] of Object.entries(calls))
    for (const args of list) {
      const msg = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: name, arguments: args } };
      const opts = { allowedTools: exposed, remote: true, staleTracker: _mcpstale.createTracker({ disabled: true }) };
      const r = _mcphttp.redactResponse(await _mcp.handleEnvelope(ctx, msg, opts));
      const label = name + ' ' + JSON.stringify(args);
      assert.ok(r.result && !r.result.isError, label + ': ' + JSON.stringify(r).slice(0, 300));
      const wire = JSON.stringify(r);
      Object.entries(planted).forEach(function ([what, secret]) {
        assert.ok(!wire.includes(secret), label + ' lets out the planted ' + what);
      });
      assert.deepStrictEqual(JSON.parse(r.result.content[0].text), r.result.structuredContent, label);
      seen[name] = r.result.structuredContent;
    }
  // It is still an answer: the accounts can be told apart and the text around the secrets is there.
  assert.match(JSON.stringify(seen.keyflip_list), /o…@example\.test/);
  assert.match(JSON.stringify(seen.keyflip_list), /b…@corp\.example/);
  assert.match(seen.keyflip_memory.content, /^# migration\nnotes:\n/);
  assert.match(JSON.stringify(seen.keyflip_conv_show), new RegExp(sid));
  assert.strictEqual(seen.keyflip_run_list.jobs.length, 1);
  assert.strictEqual(seen.keyflip_run_status.job.id, runId);
  assert.deepStrictEqual(
    [0, 2, 3, 5].map((i) => seen.keyflip_run_status.job.cmd[i]),
    ['env', 'sync', '--password', '-H'],
  );
});

test('remote MCP tools: a masked answer keeps ids and every key, and keeps nothing past the depth it reads', function () {
  const deep = {};
  let at = deep;
  for (let i = 0; i < 70; i++) at = at.next = {};
  at.secret = at.other = 'FAKE-deep-value';
  const value = {
    session: 'local_11111111-2222-4333-8444-555555555555',
    sha: '1234567890abcdef1234567890abcdef12345678',
    tokenKind: 'oauth',
    password: { value: 'FAKE-nested', list: ['FAKE-nested'] },
    credentials: 'FAKE-nested',
    tags: { 'ali@example.test': ['a'], 'ayse@example.test': ['b'] },
    deep: deep,
  };
  const r = _mcphttp.redactResponse({ result: { structuredContent: value, isError: false } }).result;
  const out = r.structuredContent;
  assert.strictEqual(r.isError, false);
  assert.ok(!('content' in r));
  assert.strictEqual(out.session, value.session);
  assert.strictEqual(out.sha, value.sha);
  assert.strictEqual(out.tokenKind, 'oauth');
  assert.deepStrictEqual(Object.values(out.tags), [['a'], ['b']], 'two addresses that look the same stay two keys');
  assert.ok(!JSON.stringify(out).includes('FAKE-deep-value'));
  assert.ok(!JSON.stringify(out).includes('FAKE-nested'), 'everything under a secret field is the secret');
});

test('remote MCP tools: keyflip_recall does not spend a model call for a remote caller', async function (t) {
  const args = { query: 'x', answer: true };
  const msg = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'keyflip_recall', arguments: args } };
  const opts = { remote: true, staleTracker: _mcpstale.createTracker({ disabled: true }) };
  const r = await _mcp.handleEnvelope(mkctx(t), msg, opts);
  assert.strictEqual(r.result.isError, true);
  assert.match(r.result.content[0].text, /answer:true is not available over remote MCP/);
});
