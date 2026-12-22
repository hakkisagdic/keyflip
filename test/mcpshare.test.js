// What a project's committed .mcp.json may hold without asking (FAB-1904): only what is known to be public.
import test from 'node:test';
import assert from 'node:assert';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { makeCtx } from './helpers.js';
import * as mcpreg from '../src/mcpreg.js';
import { unsureParts } from '../src/mcpshare.js';
import { secretIn } from '../src/mcpsecret.js';

const cmd = (command, ...args) => ({ command: command, args: args });
// Passwords a person could choose: letters only, with digits, with signs, and random ones.
const WORDS = ['kirazlar', 'Kiraz2026', 'k!raz-elma', 'elma/armut', crypto.randomBytes(9).toString('base64url')];

test('a password is never written without asking, whatever stands around it', function () {
  const forms = [
    (v) => cmd('docker', 'login', '-u', 'me', '-p', v),
    (v) => cmd('docker', 'login', '-p' + v),
    (v) => cmd('srv', '--token', 'Bearer', v),
    (v) => cmd('srv', '--token', 'Bearer ' + v),
    (v) => cmd('srv', 'password', v),
    (v) => cmd('srv', '--set', 'password', v),
    (v) => cmd('srv', '{"name":"password","value":"' + v + '"}'),
    (v) => cmd('srv', '--foo', v),
    (v) => cmd('srv', '--foo=' + v),
    (v) => cmd('srv', '-x', v),
    (v) => cmd('srv', '-x' + v),
    (v) => cmd('srv', v),
    (v) => cmd('srv', '--port', '80', v),
    (v) => cmd('npx', '-y', '@example/server', v),
    (v) => cmd('npx', '-y', 'server-name', v),
    (v) => cmd('npx', '--foo', v),
    (v) => cmd('docker', 'run', '-i', '--rm', '-e', 'K=' + v, 'mcp/time'),
    (v) => cmd('docker', 'run', '-i', '--rm', 'mcp/time', v),
    (v) => cmd('node', 'server.js', v),
    (v) => cmd('sh', '-c', 'srv ' + v),
    (v) => cmd('srv ' + v),
    (v) => ({ url: 'https://mcp.example.com/' + encodeURIComponent(v) + '/mcp' }),
    (v) => ({ url: 'https://mcp.example.com/mcp?x=' + encodeURIComponent(v) }),
    (v) => ({ url: 'https://mcp.example.com/mcp#' + encodeURIComponent(v) }),
    (v) => ({ url: 'https://' + encodeURIComponent(v) + ':x@mcp.example.com/mcp' }),
    (v) => ({ url: 'https://mcp.example.com/mcp', headersHelper: 'print ' + v }),
    (v) => ({ url: 'https://mcp.example.com/mcp', oauth: { other: v } }),
  ];
  for (const form of forms)
    for (const v of WORDS) {
      const def = form(v);
      const parts = unsureParts(def);
      assert.ok(parts.length || secretIn(def), JSON.stringify(def));
      assert.ok(!parts.join(' ').includes(v), 'the place is told, not the value: ' + parts);
    }
});

test('usual servers are written without a question', function () {
  for (const def of [
    cmd('npx', '-y', '@modelcontextprotocol/server-filesystem', './docs'),
    cmd('npx', '-y', '@playwright/mcp@latest', '--headless', '--port', '8931'),
    cmd('npx', 'mcp-remote', 'https://mcp.example.com/sse'),
    cmd('uvx', 'mcp-server-git', '--repository-path', './'),
    cmd('uvx', '--from', 'mcp-server-git==1.2.3', 'mcp-server-git'),
    cmd('docker', 'run', '-i', '--rm', '-e', 'GITHUB_TOKEN', 'ghcr.io/github/github-mcp-server'),
    cmd('python3', '-m', 'mcp_server_time', '--timezone', 'Europe/Istanbul'),
    cmd('node', './server.js', 'mcp'),
    cmd('node', 'dist/index.js', '--api-key', '${KEY}', '--db=${DB_URL}'),
    cmd('srv'),
    { type: 'http', url: 'https://mcp.example.com/mcp' },
    { type: 'http', url: 'https://mcp.example.com/v1/sse?key=${KEY}', timeout: 1000, alwaysLoad: true },
    { type: 'http', url: 'http://localhost:3000/mcp', headersHelper: './print-headers' },
    { type: 'http', url: '${BASE}', oauth: { clientId: 'x', callbackPort: 1 } },
  ])
    assert.deepStrictEqual(unsureParts(def), def.url === '${BASE}' ? ['the URL'] : [], JSON.stringify(def));
});

test('--project stops at a part it cannot judge, names its place, and --public-args writes it', function (t) {
  const ctx = makeCtx();
  t.after(() => fs.rmSync(ctx.home, { recursive: true, force: true }));
  const dir = path.join(ctx.home, 'repo');
  fs.mkdirSync(dir);
  const file = path.join(dir, '.mcp.json');
  mcpreg.add(ctx, 's', { command: 'srv', args: ['--port', '80', '--org', 'kirazlar'] });
  assert.throws(
    () => mcpreg.setScoped(ctx, 's', 'project', dir, true),
    (e) =>
      e.code === 'E_NOT_KNOWN_PUBLIC' && /argument 4 \(after --org\)/.test(e.message) && !/kirazlar/.test(e.message),
  );
  assert.strictEqual(fs.existsSync(file), false);
  mcpreg.setScoped(ctx, 's', 'project', dir, true, { publicArgs: true });
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')).mcpServers.s.args[3], 'kirazlar');
  // a secret stays refused, also with the flag
  mcpreg.add(ctx, 's', { command: 'srv', args: ['--token', 'Bearer', 'kirazlar'] });
  assert.throws(
    () => mcpreg.setScoped(ctx, 's', 'project', dir, true, { publicArgs: true }),
    /the argument --token is a secret/,
  );
});

test('a sign-in option, a scheme in its own argument and a name beside its value are found', function () {
  for (const [def, where] of [
    [cmd('docker', 'login', '-u', 'me', '-p', 'kirazlar'), 'the argument -p'],
    [cmd('sh', '-c', 'docker login -u me -p kirazlar'), 'the argument -p'],
    [cmd('srv', '--token', 'Bearer', 'kirazlar'), 'the argument --token'],
    [cmd('srv', 'password', 'kirazlar'), "the value of 'password'"],
    [cmd('srv', '{"name":"password","value":"kirazlar"}'), "the field 'password'"],
  ])
    assert.strictEqual(secretIn(def), where);
  for (const def of [
    cmd('docker', 'login', '-u', 'me', '-p', '${PW}'),
    cmd('srv', '--token', 'Bearer', '${T}'),
    cmd('docker', 'run', '-p', '8080:80', 'x/y'),
    cmd('srv', '--auth', 'basic', '--verbose'),
  ])
    assert.strictEqual(secretIn(def), null, JSON.stringify(def));
});
