// FAB-1904: one [mcp_servers.<name>] table changes, every other byte of Codex's config.toml stays.
import './setup.js';
import test from 'node:test';
import assert from 'node:assert';
import * as toml from '../src/tomlmcp.js';

const REAL = [
  '# my codex config',
  'model = "gpt-5"   # keep me',
  'notify = [',
  '  "say", # [mcp_servers.fake] in a comment',
  '  "[mcp_servers.fake]",',
  ']',
  'banner = """',
  '[mcp_servers.fake]',
  'command = "not a server"',
  '"""',
  '',
  '[mcp_servers.old]   # the old one',
  'command = "npx"',
  'args = [\'-y\', "old-server"]',
  'startup_timeout_sec = 20 # slow',
  '',
  '[mcp_servers.old.env]',
  'TOKEN_NAME = "x"',
  '',
  '[mcp_servers.old.tools.search]',
  'approval_mode = "approve"',
  '',
  '# about the profile',
  '[profiles.fast]',
  'model   =   "o4"',
  '',
].join('\n');

test('reading: tables, sub-tables and inline forms; strings and comments that look like tables are not servers', function () {
  const s = toml.readServers(REAL);
  assert.deepStrictEqual(Object.keys(s), ['old']);
  assert.deepStrictEqual(s.old, {
    command: 'npx',
    args: ['-y', 'old-server'],
    startup_timeout_sec: 20,
    env: { TOKEN_NAME: 'x' },
    tools: { search: { approval_mode: 'approve' } },
  });
  assert.deepStrictEqual(toml.readServers('mcp_servers.a.command = "x"\n[mcp_servers]\nb = { url = "http://h/" }\n'), {
    a: { command: 'x' },
    b: { url: 'http://h/' },
  });
  assert.deepStrictEqual(toml.readServers('[mcp_servers."q.n"]\ncommand = "a\\tb\\u0041"\n'), {
    'q.n': { command: 'a\tbA' },
  });
});

test('adding appends one table and removing it gives the original bytes back', function () {
  const added = toml.upsert(REAL, 'new', { command: 'node', args: ['a "b".js'], env: { K: 'v\\1' } });
  assert.ok(added.startsWith(REAL), 'everything before the new table is untouched');
  assert.strictEqual(
    added.slice(REAL.length),
    '\n[mcp_servers.new]\ncommand = "node"\nargs = ["a \\"b\\".js"]\nenv = { K = "v\\\\1" }\n',
  );
  assert.deepStrictEqual(toml.readServers(added).new, { command: 'node', args: ['a "b".js'], env: { K: 'v\\1' } });
  assert.strictEqual(toml.remove(added, 'new'), REAL);
});

test('changing a server replaces its own keys only: timeouts, tool settings and comments stay', function () {
  const out = toml.upsert(REAL, 'old', { command: 'node', args: ['s.js'], env: {} });
  assert.strictEqual(
    out,
    REAL.replace('command = "npx"\nargs = [\'-y\', "old-server"]\n', 'command = "node"\nargs = ["s.js"]\n').replace(
      '[mcp_servers.old.env]\nTOKEN_NAME = "x"\n',
      '',
    ),
  );
});

test('a server that already has these values is not rewritten, whatever its spelling', function () {
  assert.strictEqual(
    toml.upsert(REAL, 'old', { command: 'npx', args: ['-y', 'old-server'], env: { TOKEN_NAME: 'x' } }),
    REAL,
  );
});

test('from a command to a URL and back: the keys of the other transport go, enabled = false goes', function () {
  const off = '[mcp_servers.s]\ncommand = "x"\nenv_vars = ["A"]\nenabled = false\ntool_timeout_sec = 5\n';
  const url = toml.upsert(off, 's', { url: 'https://h.example/mcp', http_headers: { 'X-A': 'b' } });
  assert.deepStrictEqual(toml.readServers(url).s, {
    url: 'https://h.example/mcp',
    http_headers: { 'X-A': 'b' },
    tool_timeout_sec: 5,
  });
  const back = toml.upsert(url, 's', { command: 'y', args: [] });
  assert.deepStrictEqual(toml.readServers(back).s, { command: 'y', tool_timeout_sec: 5 });
});

test('removing the server in the middle leaves its neighbours and their comments', function () {
  const out = toml.remove(REAL, 'old');
  assert.ok(out.indexOf('mcp_servers.old') === -1);
  assert.ok(out.startsWith(REAL.slice(0, REAL.indexOf('\n[mcp_servers.old]'))));
  assert.ok(out.endsWith('\n# about the profile\n[profiles.fast]\nmodel   =   "o4"\n'));
  assert.strictEqual(toml.remove(REAL, 'nobody'), REAL);
});

test('CRLF files stay CRLF, and a file without a last newline gets one before the table', function () {
  const crlf = 'model = "x"\r\n';
  assert.strictEqual(toml.upsert(crlf, 'a', { command: 'c' }), crlf + '\r\n[mcp_servers.a]\r\ncommand = "c"\r\n');
  assert.strictEqual(
    toml.upsert('model = "x"', 'a', { command: 'c' }),
    'model = "x"\n\n[mcp_servers.a]\ncommand = "c"\n',
  );
  assert.strictEqual(toml.upsert('', 'a', { command: 'c' }), '[mcp_servers.a]\ncommand = "c"\n');
});

test('what cannot be edited in place is refused with the reason', function () {
  const refused = { code: 'E_TOML_SHAPE' };
  assert.throws(() => toml.upsert('mcp_servers = { a = { command = "x" } }\n', 'b', { command: 'c' }), refused);
  assert.throws(() => toml.upsert('[mcp_servers]\na = { command = "x" }\n', 'a', { command: 'c' }), refused);
  assert.throws(() => toml.remove('[mcp_servers]\na = { command = "x" }\n', 'a'), refused);
  assert.throws(() => toml.readServers('[mcp_servers.a\ncommand = "x"\n'), /not valid TOML at line 1/);
  assert.throws(() => toml.upsert('a = "open\n', 'b', { command: 'c' }), /not valid TOML at line 1/);
});
