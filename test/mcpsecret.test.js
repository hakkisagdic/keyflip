// What counts as a secret written out in an MCP server's definition, and what does not (FAB-1904).
import test from 'node:test';
import assert from 'node:assert';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { secretIn, isReference } from '../src/mcpsecret.js';
import { randomBase64Url, randomAlnum } from './fake-secret.js';

const V = 'FAKE-plain';
const cmd = (...args) => ({ command: 'srv', args: args });
const url = (u) => ({ url: u });

test('a value that its name calls a secret is found, and only its place is told', function () {
  [
    [url('https://h/mcp?token=' + V), "the query parameter 'token' of a URL"],
    [url('https://h/mcp?a=1&apiKey=' + V), "the query parameter 'apiKey' of a URL"],
    [url('https://h/mcp#access_token=' + V), "the query parameter 'access_token' of a URL"],
    [url('https://h/mcp?api%5Fkey=' + V), "the query parameter 'api_key' of a URL"],
    [url('https://h/mcp?key=${K:-' + V + '}'), "the query parameter 'key' of a URL"],
    [url('https://u:' + V + '@h/'), 'the user name or password in a URL'],
    [url('https://' + V + ':x@h/'), 'the user name or password in a URL'],
    [cmd('--dsn=postgres://u:' + V + '@h/db'), 'the user name or password in a URL'],
    [cmd('--api-key', V), 'the argument --api-key'],
    [cmd('--token', '-' + V), 'the argument --token'],
    [cmd('--clientSecret=' + V), 'the argument --clientSecret'],
    [cmd('--api-key', '${K}' + V), 'the argument --api-key'],
    [cmd('run', '-e', 'API_TOKEN=' + V), "the value of 'API_TOKEN'"],
    [cmd('--header', 'Authorization: Bearer ' + V), "the value of 'Authorization'"],
    [cmd('-c', "curl -H 'X-Api-Key: " + V + "' h"), "the value of 'X-Api-Key'"],
    [cmd('--conf={"apiKey":"' + V + '"}'), "the field 'apiKey'"],
    [{ url: 'https://h/', headersHelper: 'print --password ' + V }, 'the argument --password'],
    [{ url: 'https://h/', oauth: { clientSecret: V } }, "the field 'clientSecret'"],
  ].forEach(([def, where]) => assert.strictEqual(secretIn(def), where, JSON.stringify(def)));
});

test('references, switches, files and names that only mention a secret are not one', function () {
  const here = fileURLToPath(import.meta.url);
  [
    url('https://${U}:${PW}@h/mcp?token=${T}&page=2'),
    cmd('--api-key', '${K}', '--token=${T}', '--secret', '$S'),
    cmd('--header', 'Authorization: Bearer ${T}', '--header', 'X-Api-Key:${K}'),
    cmd('-c', 'curl -H "Authorization: Bearer ${T}" https://h/'),
    cmd('--max-tokens', '4096', '--tokenizer', 'x', '--author', 'me', '--no-auth', 'x', '--auth-type', 'oauth'),
    cmd('--token-file', '/run/token', '--key-id', 'k1', '--public-key', 'k2', '--auth', 'none'),
    cmd('--key', './server.pem', '--tls-key', path.resolve(here), '--token', '--verbose'),
    cmd('-y', '@example/token-server@1.2.3', 'git+ssh://git@github.com/a/b', 'api_key'),
  ].forEach((def) => assert.strictEqual(secretIn(def), null, JSON.stringify(def)));
});

const IN_PATH = 'the long random part in the path of a URL';

test('a long random part in the path of a URL is a secret', function () {
  // Random text can look like words by chance; at these lengths that does not happen in practice.
  [randomBase64Url(96), randomAlnum(80), crypto.randomBytes(40).toString('hex')].forEach(function (key) {
    [
      url('https://mcp.example.com/api/mcp/s/' + key + '/mcp'),
      url('https://mcp.example.com/' + key),
      url('https://mcp.example.com/fc-' + key + '/v2/mcp?page=2'),
      url('https://mcp.example.com/%73/' + key + '#top'),
      cmd('mcp-remote', 'https://mcp.example.com/s/' + key + '/sse'),
      cmd('-c', 'exec mcp-remote "https://mcp.example.com/s/' + key + '/sse"'),
    ].forEach((def) => assert.strictEqual(secretIn(def), IN_PATH, JSON.stringify(def)));
  });
  assert.strictEqual(secretIn(url('https://mcp.example.com/v3/a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d/mcp')), IN_PATH);
  assert.strictEqual(secretIn(url('https://${H}/s/${KEY}/mcp')), null);
});

test('ordinary URL paths are not secrets', function () {
  const commit = '8f57f09a1b2c3d4e5f60718293a4b5c6d7e8f901';
  [
    'https://registry.npmjs.org/@modelcontextprotocol/server-filesystem/-/server-filesystem-2025.12.18.tgz',
    'https://files.example.com/mcp-1.2.3-cp311-cp311-manylinux_2_17_x86_64.manylinux2014_x86_64.whl',
    'https://h.example/2026/12/21/20261221T101500Z-nightly-build.tar.gz',
    'https://h.example/v1beta2/projects/my-long-project-name-2/locations/europe-west4/publishers',
    'https://h.example/AbstractSingletonProxyFactoryBean/getUserAccountSettingsByIdentifier',
    'https://h.example/models/claude-3-5-sonnet-20241022/Qwen2.5-VL-7B-Instruct-GGUF-Q4_K_M',
    'https://h.example/rust-1.83.0-aarch64-apple-darwin23.4.0/x86_64-unknown-linux-gnu',
    'https://h.example/a%20long%20folder%20name%20with%20spaces/%C3%A7al%C4%B1%C5%9Fma',
    'https://github.com/example/server/archive/' + commit + '.tar.gz',
    'git+https://github.com/example/server.git@' + commit,
    'https://git.example.com/a/b.git@' + commit,
    'https://git.example.com/a/b/-/blob/' + commit + '/server.py',
    'https://h.example/api/linearRampToValueAtTime/getElementsByTagNameNS',
    'https://h.example/v2/server/blobs/sha256:' + commit + commit.slice(0, 24),
    'file:///nix/store/' + commit + '-server/bin',
  ].forEach((u) => assert.strictEqual(secretIn(cmd(u)), null, u));
});

test('a user without a password and a pair of references are not a secret', function () {
  [
    cmd('postgresql://postgres@localhost/db'),
    cmd('--dsn=postgresql://postgres@localhost/db', 'ssh://deploy@h.example/x'),
    cmd('--header', 'Authorization: Basic ${U}:${P}'),
    cmd('--header', 'Authorization:Basic ${U}:${P}', '--auth', '${U}:${P}'),
    cmd('-c', 'curl -H "Authorization: Basic ${U}:${P}" https://h.example/'),
  ].forEach((def) => assert.strictEqual(secretIn(def), null, JSON.stringify(def)));
  [
    [cmd('https://' + V + '@h.example/a'), 'the user name or password in a URL'],
    [cmd('git+https://' + V + '@h.example/a'), 'the user name or password in a URL'],
    [cmd('redis://' + randomAlnum(80) + '@h.example/0'), 'the user name or password in a URL'],
    [cmd('--header', 'Authorization: Basic ${U}:' + V), "the value of 'Authorization'"],
  ].forEach(([def, where]) => assert.strictEqual(secretIn(def), where, JSON.stringify(def)));
});

test('a command substitution is refused wherever it stands, and the answer names the way out', function () {
  [
    cmd('API_KEY=$(echo $PREFIX ' + V + ')'),
    cmd("API_KEY=$(printf '%s%s' $X " + V + ')'),
    cmd('API_KEY=$(true && echo ' + V + ')'),
    cmd('API_KEY=$(/bin/echo ' + V + ')'),
    cmd('--api-key', "$(curl -H 'Authorization: Bearer " + V + "' https://vault.example)"),
    cmd('--api-key', '$(cat /a || echo ' + V + ')'),
    cmd('--api-key', '$(echo $X ' + V + ')'),
    cmd("TOKEN='$(cat /dev/null) " + V + "'"),
    cmd('TOKEN="$(cat /dev/null) ' + V + '"'),
    cmd('-c', 'TOKEN=$(echo ' + V + ') srv'),
    cmd('-c', 'TOKEN=$(cat /run/x)' + V + ' srv'),
    cmd('-c', 'TOKEN=$(cat /run/x) srv --password ' + V),
    cmd('-c', 'TOKEN=$(srv login --password ' + V + ')'),
    cmd('--header', 'Authorization: Bearer $(id) ${X} ' + V),
    // no secret is written out in these, and they are refused all the same
    cmd('-c', 'TOKEN=$(cat /run/secrets/token) exec srv --port 80'),
    cmd('-c', 'TOKEN="$(security find-generic-password -s srv -w)" srv'),
    cmd('-c', 'export API_KEY=`cat ~/.srv/key`; srv'),
    cmd('-c', 'srv --token $(cat /run/secrets/token)'),
    cmd('TOKEN=$(cat /run/secrets/token)'),
    cmd('--api-key', '$(pass show srv)'),
    cmd('--header', 'Authorization: Bearer $(cat /run/secrets/token)'),
    cmd('--port', '$(srv-port)'),
    { command: '`which srv`' },
    url('https://h.example/$(hostname)/mcp'),
    { url: 'https://h.example/', headersHelper: 'print-headers `hostname`' },
    { url: 'https://h.example/', oauth: { clientId: '$(hostname)' } },
  ].forEach(function (def) {
    const where = String(secretIn(def));
    assert.match(where, /^a command substitution .*\$\{NAME\}.*script file/, JSON.stringify(def));
    assert.strictEqual(where.indexOf(V), -1);
  });
});

test('a quoted value is one value up to its closing quote', function () {
  [
    [cmd("TOKEN='./a.pem " + V + "'"), "the value of 'TOKEN'"],
    [cmd('TOKEN="./a.pem ' + V + '"'), "the value of 'TOKEN'"],
    [cmd('-c', "export TOKEN='./a.pem " + V + "'; srv"), "the value of 'TOKEN'"],
    [cmd('-c', 'srv --token "./a.pem ' + V + '" --port 80'), 'the argument --token'],
    [cmd('-c', 'srv "--token=./a.pem ' + V + '"'), 'the argument --token'],
    [cmd('-c', "echo don't; srv --token " + V), 'the argument --token'],
  ].forEach(([def, where]) => assert.strictEqual(secretIn(def), where, JSON.stringify(def)));
});

test('a named value is judged wherever it stands in a definition, inside quotes too', function () {
  ['echo ok;API_KEY=' + V, '(API_KEY=' + V + ' srv)', 'true&&API_KEY=' + V].forEach(function (line) {
    [
      cmd('-c', line),
      cmd('-lc', line),
      cmd('--command', line),
      cmd(line),
      cmd('-c', 'su --command "' + line + '"'),
      cmd('-c', "sh --run '" + line + "'"),
      { command: line },
      { url: 'https://h.example/', headersHelper: line },
      { url: 'https://h.example/', headersHelper: 'sh --run "' + line + '"' },
      { url: 'https://h.example/', oauth: { note: line } },
    ].forEach((def) => assert.strictEqual(secretIn(def), "the value of 'API_KEY'", JSON.stringify(def)));
  });
  [
    [cmd('--env=A=1,TOKEN=' + V), "the value of 'TOKEN'"],
    [cmd('-c', 'srv --note "a;key=b&token=c"'), "the value of 'key'"],
    [cmd('-c', "srv --note='a;key=b&token=c' --port 80"), "the value of 'key'"],
    [cmd('-c', 'srv --conf "{\\"apiKey\\":\\"' + V + '\\"}"'), "the field 'apiKey'"],
    [cmd('--port=${API_KEY:-' + V + '}'), "the value of 'API_KEY'"],
    [cmd('-c', 'true;TOKEN=${T}"' + V + '"'), "the value of 'TOKEN'"],
  ].forEach(([def, where]) => assert.strictEqual(secretIn(def), where, JSON.stringify(def)));
});

test('ordinary definitions and named references inside a longer text pass', function () {
  [
    cmd('-y', '@example/token-server@1.2.3', '--port', '80', '--header', 'X-Name: ${V}'),
    cmd('run', '-v', './token:/run/token:ro', '-v', './x:/key:ro', 'ghcr.io/acme/auth:1.2.3', 'acme/my-token:4'),
    cmd('-c', 'npx -y @example/auth@1.2.3 --port 80 --header "X-Api-Key: ${K}" --note "a: b"'),
    cmd('-c', 'sh --run "true;TOKEN=${T}" "a b"'),
    cmd('-c', 'curl "https://h.example/mcp?a=1&token=${T}#top" -H \'X-Api-Key: ${K}\''),
    cmd('-c', 'srv --conf "{\\"apiKey\\":\\"${K}\\",\\"a\\":\\"b\\"}"'),
    cmd('--conf={"auth":{"type":"none"},"key":null,"token":"${T}","a":"b"}'),
    cmd('--port=${KEY:-}', '--mode=${AUTH:-none}'),
    cmd('-c', 'srv --token --verbose; export KEY=none; srv'),
    url('http://auth:3000/mcp'),
    { url: 'https://h.example/', oauth: { clientId: 'srv', clientSecret: '${S}', scope: 'a b' } },
  ].forEach((def) => assert.strictEqual(secretIn(def), null, JSON.stringify(def)));
});

test('a named value ends at a shell operator, with or without spaces around it', function () {
  [
    'echo ok;TOKEN=' + V,
    '(TOKEN=' + V + ' srv)',
    'true&&TOKEN=' + V,
    'true|TOKEN=' + V + ' srv',
    'PORT=80;TOKEN=' + V + ' srv',
    "echo don't;TOKEN=" + V,
    'sh -c "true;TOKEN=' + V + '"',
    'curl https://h.example/a&&TOKEN=' + V + ' srv',
    'curl https://h.example/?a=1&TOKEN="' + V + '"',
  ].forEach((line) => assert.strictEqual(secretIn(cmd('-c', line)), "the value of 'TOKEN'", line));
  [
    'true&&TOKEN=${T} srv',
    '(KEY=./x.pem srv);echo ok',
    'srv --token && echo ok',
    'curl https://h.example/mcp?a=1&token=${T}#top',
  ].forEach((line) => assert.strictEqual(secretIn(cmd('-c', line)), null, line));
  assert.strictEqual(secretIn(url('https://h.example/mcp?a=1&token=${T}#top')), null);
});

test('a quoted value keeps its operators and spaces', function (t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcpsecret-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'with some spaces.pem');
  fs.writeFileSync(file, '');
  [
    "srv --api-key 'Bearer ${T}'",
    "srv --api-key='Bearer ${T}'",
    "srv --api-key='Token ${T}'",
    "srv --key '" + file + "'",
    'srv --key="' + file + '";echo ok',
  ].forEach((line) => assert.strictEqual(secretIn(cmd('-c', line)), null, line));
  [
    'srv --token "./a.pem;' + V + '"',
    "srv --token './a.pem&" + V + "'",
    "echo don't; srv --token " + V + "; echo don't",
  ].forEach((line) => assert.strictEqual(secretIn(cmd('-c', line)), 'the argument --token', line));
});

test('every plain text in an array under a secret name is judged', function () {
  [
    [cmd('--conf={"api_keys":["' + V + '"]}'), "the field 'api_keys'"],
    [cmd('--conf={"api_keys":["${A}", "' + V + '"]}'), "the field 'api_keys'"],
    [cmd('--conf={\n  "tokens": [\n    "${A}",\n    "' + V + '"\n  ]\n}'), "the field 'tokens'"],
    [cmd('--conf={"auth":[["${A}"],["' + V + '"]]}'), "the field 'auth'"],
    [cmd('--conf={"auth":[{"type":"bearer","apiKey":"' + V + '"}]}'), "the field 'apiKey'"],
    [cmd('-c', 'srv --conf "{\\"passwords\\":[\\"${A}\\",\\"' + V + '\\"]}"'), "the field 'passwords'"],
    [cmd('API_KEYS=["${A}","' + V + '"]'), "the value of 'API_KEYS'"],
    [cmd('PASSWORD=[]' + V), "the value of 'PASSWORD'"],
    [{ url: 'https://h.example/', oauth: { cookies: ['${A}', V] } }, "the field 'cookies'"],
  ].forEach(([def, where]) => assert.strictEqual(secretIn(def), where, JSON.stringify(def)));
  [
    cmd('--conf={"api_keys":["${A}", "Bearer ${B}"],"note":["a","b"]}'),
    cmd('--conf={\n  "tokens": [\n    "${A}",\n    "${B}"\n  ],\n  "a": "b"\n}'),
    cmd('--conf={"auth":[{"type":"custom"}],"keys":[],"tokens":[1,2,null]}'),
    cmd('API_KEYS=["${A}","${B}"]'),
    { url: 'https://h.example/', oauth: { tokens: ['${A}'], scopes: ['a', 'b'] } },
  ].forEach((def) => assert.strictEqual(secretIn(def), null, JSON.stringify(def)));
});

test('the values of an object under a plural secret name are secrets, whatever the names inside are', function () {
  [
    [cmd('--conf={"api_keys":{"prod":"' + V + '"}}'), "the field 'api_keys'"],
    [cmd('--conf={"apiKeys":{"dev":"${A}","prod":"' + V + '"}}'), "the field 'apiKeys'"],
    [cmd('--conf={"tokens":{"prod":{"eu":["' + V + '"]}}}'), "the field 'tokens'"],
    [{ url: 'https://h.example/', oauth: { secrets: { prod: V } } }, "the field 'secrets'"],
  ].forEach(([def, where]) => assert.strictEqual(secretIn(def), where, JSON.stringify(def)));
  [
    cmd('--conf={"auth":{"type":"bearer"}}'),
    cmd('--conf={"auth":{"type":"custom","realm":"main"}}'),
    cmd('--conf={"api_keys":{"dev":"${A}","prod":"${B}"},"region":"eu"}'),
    cmd('--conf={"tokens":{"input":4096,"output":null},"a":"b"}'),
  ].forEach((def) => assert.strictEqual(secretIn(def), null, JSON.stringify(def)));
});

test('a value in escaped quotes is read up to its own closing quote', function () {
  [
    [cmd('-c', 'sh -c "API_KEY=\\"' + V + '\\" srv"'), "the value of 'API_KEY'"],
    [cmd('-c', 'sh -c "API_KEY=\\"' + V + '\\""'), "the value of 'API_KEY'"],
    [cmd('-c', 'sh -c "TOKEN=Bearer \\"' + V + '\\""'), "the value of 'TOKEN'"],
    [cmd('-c', 'ssh h "sh -c \\"API_KEY=\\\\\\"' + V + '\\\\\\" srv\\""'), "the value of 'API_KEY'"],
    [cmd('-c', 'ssh h "srv \\"{\\\\\\"apiKey\\\\\\":\\\\\\"' + V + '\\\\\\"}\\""'), "the field 'apiKey'"],
    [cmd('-c', "sh -c 'API_KEY='\\''" + V + "'\\'' srv'"), "the value of 'API_KEY'"],
    [{ url: 'https://h.example/', oauth: { note: 'API_KEY="' + V + '"' } }, "the value of 'API_KEY'"],
  ].forEach(([def, where]) => assert.strictEqual(secretIn(def), where, JSON.stringify(def)));
  [
    cmd('-c', 'sh -c "API_KEY=\\"${K}\\" srv --port 80"'),
    cmd('-c', 'ssh h "sh -c \\"API_KEY=\\\\\\"${K}\\\\\\" srv\\""'),
    cmd('-c', "sh -c 'API_KEY='\\''${K}'\\'' srv'"),
    cmd('-c', 'sh -c "TOKEN=Bearer \\"${T}\\""'),
    cmd('-c', 'env "TOKEN=" srv "a b"'),
    { url: 'https://h.example/', oauth: { note: 'TOKEN=', scope: 'a b' } },
  ].forEach((def) => assert.strictEqual(secretIn(def), null, JSON.stringify(def)));
});

test('a file path counts only when it stands alone, and the user name beside a reference is judged', function () {
  const random = randomAlnum(80);
  [
    [{ url: 'https://h/', headersHelper: 'KEY=./x.pem API_KEY=' + V }, "the value of 'KEY'"],
    [cmd('KEY=./x.pem srv --password ' + V), "the value of 'KEY'"],
    [cmd('KEY=./x.pem srv --port 80'), "the value of 'KEY'"],
    [cmd('--api-key=./' + random), 'the argument --api-key'],
    [cmd('--api-key', '~/keys/' + random + '.pem'), 'the argument --api-key'],
    [cmd('--header', 'X-Api-Key: ./x.pem ' + V), "the value of 'X-Api-Key'"],
    [url('https://' + V + ':${PW}@h/mcp'), 'the user name or password in a URL'],
    [cmd('redis://' + random + ':${PW}@h/0'), 'the user name or password in a URL'],
  ].forEach(([def, where]) => assert.strictEqual(secretIn(def), where, JSON.stringify(def)));
  [
    cmd('-c', 'export KEY=./x.pem; srv --port 80'),
    cmd('-c', '(srv --key ./x.pem)'),
    cmd("KEY='./x.pem'", '--token', '"${T}"'),
    cmd('--key', '~/.ssh/id_srv', '--cert-key=../tls/server.key'),
    cmd('postgres://app:${PW}@h/db', 'https://oauth2:${PW}@h/a.git'),
  ].forEach((def) => assert.strictEqual(secretIn(def), null, JSON.stringify(def)));
});

test('an env or header value is a reference only when nothing else stands in it', function () {
  ['${A}', '${env:A}', '${A:-}', 'Bearer ${A}', 'Basic ${U}:${P}', ' ${A}${B} '].forEach((v) =>
    assert.strictEqual(isReference(v), true, v),
  );
  ['', V, '$A', '${A:-' + V + '}', V + '-${A}', '${A}' + V, '${A} ' + V, 'https://${H}/x', '${A}\n' + V].forEach((v) =>
    assert.strictEqual(isReference(v), false, v),
  );
});
