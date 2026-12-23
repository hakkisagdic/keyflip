// What counts as a secret written out in an MCP server's definition, and what does not (FAB-1904).
import './setup.js';
import test from 'node:test';
import assert from 'node:assert';
import crypto from 'crypto';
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

test('a password in a connection string, an option of a known program or beside a user name is found', function () {
  const line = (text) => cmd('-c', text);
  const of = (program, ...args) => ({ command: program, args: args });
  [
    [cmd('Pwd=' + V), "the value of 'Pwd'"],
    [cmd('Server=h;User Id=sa;Pwd=' + V), "the value of 'Pwd'"],
    [cmd('--conn', 'Server=tcp:h,1433;Uid=sa;Password=' + V + ';Encrypt=true'), "the value of 'Password'"],
    [cmd('conn="Server=h;Pwd=' + V + '"'), "the value of 'Pwd'"],
    [cmd('a=1&pwd=' + V), "the value of 'pwd'"],
    [cmd("{'pwd': '" + V + "'}"), "the value of 'pwd'"],
    [line('x Pwd = ' + V), "the value of 'Pwd'"],
    [url('https://h/?conn=' + encodeURIComponent('Server=h;Pwd=' + V)), "the query parameter 'conn' of a URL"],
    [{ url: 'https://h/', oauth: { conn: 'Pwd=' + V } }, "the value of 'Pwd'"],
    [cmd('şifre=' + V), "the value of 'şifre'"],
    [cmd('--parola', V), 'the argument --parola'],
    [of('curl', '-u', 'ad:' + V, 'https://h'), 'the argument -u'],
    [of('curl', '-uad:' + V), 'the argument -u'],
    [of('curl', '--user=ad:' + V), 'the argument --user='],
    [of('curl', '--proxy-user', 'ad:' + V), 'the argument --proxy-user'],
    [of('curl', '-u', V + ':'), 'the argument -u'],
    [line("curl -u 'ad:" + V + "' https://h"), 'the argument -u'],
    [{ url: 'https://h/', headersHelper: 'curl -u ad:' + V + ' https://x' }, 'the argument -u'],
    [of('/usr/bin/sshpass', '-p', V, 'ssh', 'h'), 'the argument -p'],
    [line('mysql -u root -p' + V + ' db'), 'the argument -p'],
    [of('redis-cli', '-a', V), 'the argument -a'],
    [of('sqlcmd', '-U', 'sa', '-P', V), 'the argument -P'],
    [cmd('postgres://u:a/b' + V + '@h/db'), 'the user name or password in a URL'],
    [cmd('me:' + V + '@db.local'), 'a password in a text'],
    [cmd("CREATE USER x IDENTIFIED BY '" + V + "'"), 'a password in a text'],
  ].forEach(([def, where]) => assert.strictEqual(secretIn(def), where, JSON.stringify(def)));
});

test('users, ports, versions and references beside a colon or a short option are no password', function () {
  const of = (program, ...args) => ({ command: program, args: args });
  [
    cmd('Server=h;User Id=sa;Pwd=${DB_PWD}'),
    of('curl', '-u', '${U}:${P}', 'https://h'),
    of('curl', '-u', 'ad:${P}', 'https://h'),
    of('docker', 'run', '-u', '1000:1000', '-p', '8080:80', '-v', '/a:/b', '-e', 'GITHUB_TOKEN', 'ghcr.io/o/i:1'),
    of('docker', 'run', 'ghcr.io/o/i:1@sha256:' + 'ab12'.repeat(16)),
    of('mysql', '-u', 'root', '-p'),
    of('mysql', '-u', 'root', '-p${P}'),
    of('ssh', '-p', '2222', 'me@h'),
    of('npx', '-y', 'npm:srv@1.2.3', '--port=80', '--allowed-hosts=a:80,b:443'),
    of('npx', 'mcp-remote', 'https://h:8080/@scope/mcp', '--header', 'Authorization:${AUTH}'),
    of('uvx', '--from', 'git+https://github.com/o/r@v1', 'srv', '--directory', 'C:\\srv'),
    cmd('--user', 'me', '--mode=password', '--browser-url=http://127.0.0.1:9222', 'postgresql://localhost/db'),
    cmd('-c', 'cd /srv && PORT=80 node a.js --log level:info'),
  ].forEach((def) => assert.strictEqual(secretIn(def), null, JSON.stringify([def, secretIn(def)])));
});

test('a long argument takes linear time', function () {
  for (const part of ['a=', 'a="', 'a://b:', 'u:p@', '"a":"b",', 'login x ', '-p ']) {
    const t0 = process.hrtime.bigint();
    secretIn({ command: 'mysql', args: [part.repeat(Math.ceil(40000 / part.length))] });
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    assert.ok(ms < 8000, part + ' took ' + ms + ' ms'); // a fraction of a second on a free machine
  }
});

test('a definition that holds JSON is judged string by string, each under its own name', function () {
  [
    [cmd('--conf={"api_keys":["${A}", "' + V + '"]}'), "'api_keys'"],
    [cmd('--conf={\n  "tokens": [\n    "${A}",\n    "' + V + '"\n  ]\n}'), "'tokens'"],
    [cmd('--conf={"auth":[["${A}"],["' + V + '"]]}'), "'auth'"],
    [cmd('--conf={"auth":[{"type":"bearer","apiKey":"' + V + '"}]}'), "'apiKey'"],
    [cmd('--conf={"api_keys":{"dev":"${A}","prod":"' + V + '"}}'), "'api_keys'"],
    [cmd('--conf={"tokens":{"prod":{"eu":["' + V + '"]}}}'), "'tokens'"],
    [cmd('--conf={"auth":{"value":"' + V + '"}}'), "'auth'"],
    [cmd('--conf={"env":[{"name":"password","value":"' + V + '"}]}'), "'password'"],
    [cmd('--conf={"password":12345678}'), "'password'"],
    [cmd('--conf={"args":["--token","' + V + '"]}'), '--token'],
    [cmd('--conf={"token":"' + V + '","token":"${T}"}'), "'token'"],
    [cmd('API_KEYS=["${A}","' + V + '"]'), "'API_KEYS'"],
    [{ url: 'https://h.example/', oauth: { cookies: ['${A}', V] } }, "'cookies'"],
    [{ url: 'https://h.example/', oauth: { secrets: { prod: V } } }, "'secrets'"],
  ].forEach(([def, name]) => assert.ok(String(secretIn(def)).includes(name), JSON.stringify(def)));
  [
    cmd('--conf={"auth":{"type":"none"},"key":null,"token":"${T}","a":"b"}'),
    cmd('--conf={"api_keys":["${A}", "Bearer ${B}"],"note":["a","b"]}'),
    cmd('--conf={"auth":[{"type":"none"}],"keys":[],"passwords":[],"tokens":[null]}'),
    cmd('--conf={"api_keys":{"dev":"${A}","prod":"${B}"},"region":"eu"}'),
    cmd('--conf={"tokens":{"input":4096,"output":null},"a":"b"}'),
    cmd('API_KEYS=["${A}","${B}"]'),
    { url: 'https://h.example/', oauth: { clientSecret: '${S}', tokens: ['${A}'], scopes: ['a', 'b'] } },
  ].forEach((def) => assert.strictEqual(secretIn(def), null, JSON.stringify(def)));
});

test('under the name of a secret only a counter in a `tokens` object is a harmless number', function () {
  const twice = '{"tokens":{"a":"' + V + '","a":"${A}"},"note":"\\u0022\\u0022\\u0022\\u0022"}';
  [
    '{"passwords":[123456]}',
    '{"passwords":{"pin":123456}}',
    '{"passwords":{"count":123456}}',
    '{"secrets":[[1234]]}',
    '{"secrets":{"tokens":{"input":1234}}}',
    '{"credentials":{"a":{"b":1234}}}',
    '{"apiKeys":[1234]}',
    '{"tokens":[1234]}',
    '{"tokens":[{"input":1234}]}',
    '{"tokens":{"alice":1234}}',
    '{"tokens":{"input":123456789}}',
    '{"tokens":{"input":-1234}}',
    '["--token",12345678]',
    '["--token","' + V + '",1e0]',
    '["--token","' + V + '",{"a":1,"a":2}]',
    '{"tokens":{"input":4096.00000000000000001234567}}',
    '{"tokens":{"input":1234567e-9999}}',
    twice,
  ].forEach(function (json) {
    for (const arg of [json, '--conf=' + json, '--conf={"x":[' + json + ']}'])
      assert.notStrictEqual(secretIn(cmd(arg)), null, arg);
  });
  for (const list of ['[123456]', '{"pin":123456}']) assert.notStrictEqual(secretIn(cmd('--passwords=' + list)), null);
  [
    '{"tokens":{"input":4096}}',
    '{"max_tokens":4096,"tokens":{"max":4096.0,"used":0},"temperature":1.0}',
    '{"passwords":[]}',
    '{"note":"\\u0022","tokens":{"input":4096}}',
  ].forEach((json) => assert.strictEqual(secretIn(cmd('--conf=' + json)), null, json));
});

test('a value in escaped quotes, or in a quoted part after a reference, is judged', function () {
  [
    [cmd('-c', 'srv --conf "{\\"apiKey\\":\\"' + V + '\\"}"'), "the field 'apiKey'"],
    [cmd('-c', 'ssh h "srv \\"{\\\\\\"apiKey\\\\\\":\\\\\\"' + V + '\\\\\\"}\\""'), "the field 'apiKey'"],
    [cmd('-c', 'sh -c "API_KEY=\\"' + V + '\\" srv"'), "the value of 'API_KEY'"],
    [cmd('-c', "sh -c 'API_KEY='\\''" + V + "'\\'' srv'"), "the value of 'API_KEY'"],
    [cmd('-c', 'true;TOKEN=${T}"' + V + '"'), "the value of 'TOKEN'"],
    [cmd('--port=${API_KEY:-' + V + '}'), "the value of 'API_KEY'"],
    [cmd('-c', 'curl https://h.example/?a=1&TOKEN="' + V + '"'), "the value of 'TOKEN'"],
  ].forEach(([def, where]) => assert.strictEqual(secretIn(def), where, JSON.stringify(def)));
  assert.strictEqual(secretIn(cmd('-c', 'srv --conf "{\\"apiKey\\":\\"${K}\\",\\"a\\":\\"b\\"}"')), null);
});

test('a mount, an image and a host are not taken for a secret', function () {
  [
    cmd('run', '-v', './token:/run/token:ro', '-v', './x:/key:ro', 'ghcr.io/acme/auth:1.2.3', 'acme/my-token:4'),
    url('http://auth:3000/mcp'),
    cmd('--port=${KEY:-}', '--mode=${AUTH:-none}'),
  ].forEach((def) => assert.strictEqual(secretIn(def), null, JSON.stringify(def)));
  [
    [cmd('./token:' + V), "the value of 'token'"],
    [cmd('password:1234'), "the value of 'password'"],
    [cmd('token:1.2.3'), "the value of 'token'"],
    [cmd('./token:/' + randomAlnum(40)), "the value of 'token'"],
    [cmd('-c', "srv --api-key='Token " + V + "'"), 'the argument --api-key'],
  ].forEach(([def, where]) => assert.strictEqual(secretIn(def), where, JSON.stringify(def)));
});

test('what a secret can stand beside does not hide it', function () {
  [
    cmd('Server=h;Auth=token ' + V + ';Db=x'),
    cmd('--api-key=token ' + V),
    cmd('https://h.example/?next=' + encodeURIComponent('https://i.example/?token=' + V)),
    cmd("API_KEY=${NAME:-'" + V + "'}"),
    cmd('API_KEY=${NAME:-"' + V + '"}'),
    cmd('API_KEY=${NAME:-none ' + V + '}'),
    cmd('--port=${API_KEY:-' + V + '}'),
    cmd('--conf={"password=' + V + '":1}'),
    cmd('--conf={"auth":{"password=' + V + '":"none"}}'),
    cmd('--conf={"auth":{"type":"' + V + '"}}'),
    cmd('--conf={"token":{"id":"' + V + '"}}'),
    cmd('--conf={"password":{"name":"' + V + '"}}'),
    cmd('--conf={"x":"https://u:' + V + '@h.example/","auth":{"type":"none"}}'),
    cmd('--conf={"auth":{"type":"none"},"note":"password ' + V + '"}'),
    cmd('--conf={"__proto__":{"token":"' + V + '"},"auth":{"type":"none"}}'),
    cmd('./token:/' + V),
    cmd('./token:/run/' + randomAlnum(40)),
    cmd('acme/token:' + V),
    url('http://token:' + V + '/mcp'),
    url('http://token:3000@h.example/mcp'),
  ].forEach((def) => assert.notStrictEqual(secretIn(def), null, JSON.stringify(def)));
});

test('a text of megabytes is refused when it holds a secret, and does not throw', function () {
  const text = JSON.stringify('\n'.repeat(2000000));
  assert.notStrictEqual(secretIn(cmd('--conf={"a":' + text + ',"token":"' + V + '"}')), null);
  assert.doesNotThrow(() => secretIn(cmd('--conf={"a":' + text + ',"tokens":{"input":5}}')));
});

test('a long definition is judged in linear time', function () {
  const size = 320000;
  for (const piece of ['://?', '://h/?a=', '\\', '\\\\"', '${K:-}', '{', '{"a":', '/token:', "'\\''", 'a=1;']) {
    const text = piece.repeat(Math.ceil(size / piece.length));
    const start = process.cpuUsage().user;
    secretIn(cmd(text));
    secretIn(cmd('--conf={"a":' + JSON.stringify(text) + '}'));
    const seconds = (process.cpuUsage().user - start) / 1e6;
    assert.ok(seconds < 4, piece + ' took ' + seconds + ' s'); // a quadratic rule takes minutes
  }
});
