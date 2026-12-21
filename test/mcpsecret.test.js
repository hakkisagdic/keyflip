// What counts as a secret written out in an MCP server's definition, and what does not (FAB-1904).
import test from 'node:test';
import assert from 'node:assert';
import path from 'path';
import { fileURLToPath } from 'url';
import { secretIn } from '../src/mcpsecret.js';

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
    url('https://app:${PW}@h/mcp?token=${T}&page=2'),
    cmd('--api-key', '${K}', '--token=${T}', '--secret', '$S'),
    cmd('--header', 'Authorization: Bearer ${T}', '--header', 'X-Api-Key:${K}'),
    cmd('-c', 'curl -H "Authorization: Bearer ${T}" https://h/'),
    cmd('--max-tokens', '4096', '--tokenizer', 'x', '--author', 'me', '--no-auth', 'x', '--auth-type', 'oauth'),
    cmd('--token-file', '/run/token', '--key-id', 'k1', '--public-key', 'k2', '--auth', 'none'),
    cmd('--key', './server.pem', '--tls-key', path.resolve(here), '--token', '--verbose'),
    cmd('-y', '@example/token-server@1.2.3', 'git+ssh://git@github.com/a/b', 'api_key'),
  ].forEach((def) => assert.strictEqual(secretIn(def), null, JSON.stringify(def)));
});
