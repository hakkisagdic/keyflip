// FAB-5767: when in doubt a remote client gets less. Of a command that can take a secret it sees the program and what is
// known to be harmless. Every value is made up, and of letters only: no rule could tell it by its look.
import './setup.js';
import test from 'node:test';
import assert from 'node:assert';
import { maskCommands } from '../src/commandmask.js';
import { cutShown, maskRemote, maskTitle, partOf, redactResponse } from '../src/remotemask.js';
import { SECRET_MARKER } from '../src/secretscan.js';
import { messageText } from '../src/remoteview.js';
import { ALL_LINES, FAKE } from './commandlines.js';

const T = String.raw;
const answer = (v) => redactResponse({ result: { structuredContent: v } }).result.structuredContent;
// In what a tool printed, and in a field that holds a command.
const hidden = function (text) {
  const line = text.replaceAll('§', FAKE);
  assert.ok(line.includes(FAKE), 'no secret in: ' + text);
  for (const out of [
    answer({ stdout: line }).stdout,
    answer({ command: line }).command,
    messageText({ text: line, machine: true }),
    messageText({ text: '<bash-stdout>' + line + '</bash-stdout>' }),
  ])
    assert.ok(!out.includes(FAKE), text + ' -> ' + out);
};
// Also where a person or a model wrote it: as a text, as a note, as the text a mask is asked for alone, and in the middle
// of a message.
const hiddenInText = function (text) {
  hidden(text);
  const line = text.replaceAll('§', FAKE);
  for (const out of [
    answer({ content: line }).content,
    answer({ note: line }).note,
    maskRemote(line, true),
    maskRemote('I ran this:\n\n' + line + '\n\nand it worked', true),
  ])
    assert.ok(!out.includes(FAKE), text + ' -> ' + out);
};
const hiddenIn = function (list) {
  const filled = list.map((x) => x.replaceAll('§', FAKE));
  for (const field of ['cmd', 'args', 'words']) {
    const out = JSON.stringify(answer({ [field]: filled }));
    assert.ok(!out.includes(FAKE), field + ': ' + JSON.stringify(list) + ' -> ' + out);
  }
};

test('a value that ends in backslashes ends at its quote, and the next one is read as a value', function () {
  for (const end of ['\\\\', '\\\\\\\\']) {
    hiddenInText('{"DB_PASSWORD":"elma' + end + '","API_TOKEN":"§"}');
    hiddenInText('tool --password "elma' + end + '" --token "§ §"');
  }
  hiddenInText(T`{\"DB_PASSWORD\":\"elma\\\\\",\"API_TOKEN\":\"§ §\"}`);
  hiddenInText(T`tool --password "elma\" § §"`);
});

test('an option and its value in one quoted piece: the value goes to the quote', function () {
  for (const piece of ['-pelma §', '--password=elma §', '--signing-key=elma §', '--signing-key elma §', '-p elma §']) {
    hiddenIn(['mysql', piece]);
    hidden("run ['mysql','" + piece + "']");
    hidden("mysql '" + piece + "' db");
  }
  hiddenIn(['tool', '--signing-key=elma §']);
  hidden("tool '--signing-key=elma §' x");
  hidden(T`{"args":"tool \"--signing-key=elma §\" x"}`);
});

test('a block of YAML goes on behind an empty line', function () {
  hiddenInText('data:\n  SOMETHING_KEY: |\n    elma\n\n    §\n  \n    §\nkind: x');
  hiddenInText('SOMETHING_KEY: |-\n  elma\r\n\r\n  §\r\nkind: x');
  assert.strictEqual(
    maskCommands('SOMETHING_KEY: |\n  elma\n\n  armut\n\nkind: x'),
    'SOMETHING_KEY: |\n  ' + SECRET_MARKER + '\n\nkind: x',
  );
});

// What a list says about one of its pieces reaches the mask as a place in it.
const place = (text) => [{ start: text.lastIndexOf(FAKE), end: text.lastIndexOf(FAKE) + FAKE.length }];

test('a value is hidden where it stands, also when the same text stands before it inside another value', function () {
  const dash = '-----';
  const key = [dash + 'BEGIN PRIVATE KEY' + dash, 'MIIE', FAKE + ' a', 'QUJD', dash + 'END PRIVATE KEY' + dash].join(
    '\n',
  );
  const text = key + '\n' + FAKE + ' ali@example.com';
  assert.strictEqual(
    maskRemote(text, true, undefined, place(text)),
    SECRET_MARKER + '\n' + SECRET_MARKER + ' a…@example.com',
  );
});

test('an option behind a line break that is written out', function () {
  for (const at of ['', 'first', 'x '])
    for (const br of ['\\n', '\\r\\n', '\\t']) {
      hidden(at + br + '--access-token §');
      hidden(at + br + 'mysql -u root -p§');
      hidden(at + br + 'curl -u me:§ h');
    }
});

test('no cut goes through an emoji', function () {
  const smile = '\u{1F600}';
  for (let i = 0; i < 6; i++) {
    const text = 'a'.repeat(i) + smile.repeat(40) + ' X_KEY=' + FAKE + ' ' + smile.repeat(40);
    const masked = maskRemote(text, true);
    for (let to = 1; to < 40; to++) {
      assert.ok(partOf(text, masked, to, to + 9).isWellFormed(), 'partOf ' + to);
      assert.ok(cutShown(text, to).isWellFormed(), 'cutShown ' + to);
      assert.ok(cutShown(text, 80 + to).isWellFormed(), 'cutShown ' + (80 + to));
    }
  }
});

test('a user name that is a key, and a password of digits', function () {
  for (const flag of ['-u ', '-u', '--user ', '--user=', '--proxy-user '])
    for (const value of ['§:', '§:x', '§:12345', "'§:'", '"§:"']) hidden('curl ' + flag + value + ' https://h/');
  for (const flag of ['-u ', '--user ', '--user='])
    for (const value of ['§:', '§:12345']) hidden('tool ' + flag + value);
  hiddenIn(['curl', '--user', '§:', 'https://h/']);
  for (const digits of ['1234567', '12345'])
    assert.ok(!maskRemote('curl --user ali:' + digits + ' https://h/', true).includes(digits));
});

test('the name of another command as a user, a path or a host ends no command', function () {
  for (const word of ['git', 'install', 'ssh', 'make', 'tar', 'cp', 'psql', 'cargo']) {
    hidden('docker login -u ' + word + ' -p § registry.example');
    hidden('smbclient //host/' + word + ' -U ad%§');
    hidden('mysql -h h -u ' + word + ' -p§ db');
    hiddenIn(['docker', 'login', '-u', word, '-p', '§']);
  }
});

test('a sign that ends a command ends none inside a piece of a list', function () {
  for (const piece of ['select 1;', 'a | b', 'a && b', 'a & b', 'a\nb', "it's;", 'a "b";']) {
    hiddenIn(['mysql', '-e', piece, '-p', '§']);
    hiddenIn(['curl', '-d', piece, '-u', 'me:§']);
  }
  hidden(`run ['mysql','-e','select 1;','-p','§']`);
  hidden('run ["mysql","-e","select \\"a\\"; x","-p","§"]');
  hidden("mysql -e 'select 1; select 2' -p§ db");
});

test('an empty value does not take the next option for its own', function () {
  for (const quote of ["'", '"']) {
    hiddenInText('curl -H $X-Api-Key: $ -H $Service-Key: §$ h'.replaceAll('$', quote));
    hiddenInText('tool -H $X-Api-Key: $ -H $Service-Key: §$ h'.replaceAll('$', quote));
    hiddenInText('tool --token $$ --signing-key $§ §$'.replaceAll('$', quote));
    hiddenInText('export $X_KEY=$ $Y_KEY=§ §$'.replaceAll('$', quote));
  }
});

test('the marks of the other rules are marks here too', function () {
  for (const other of ['4111 1111 1111 1111', '+90 532 111 22 33', '192.168.10.20', 'ali@example.com']) {
    const text = 'elma ' + other + ' armut ' + FAKE + ' ' + other;
    const out = maskRemote(text, true, undefined, place(text));
    assert.ok(!out.includes(FAKE), out);
    assert.match(out, /^elma .* armut \[REDACTED:secret\] /);
  }
});

test('the text that was masked last is not kept in memory', async function () {
  const { heldText } = await import('../src/commandmask.js');
  maskCommands("SOMETHING_KEY='" + FAKE + '\\\' x\ncurl -u "a:' + FAKE);
  assert.strictEqual(heldText(), '');
});

test('of a command that can take a secret, the program and what is harmless is shown', function () {
  const R = SECRET_MARKER;
  for (const [line, out] of [
    ['curl -sS -X POST -d a=1 https://h/x', `curl -sS -X POST -d ${R}`],
    ['curl --silent --max-time 20 https://h/x | jq .', `curl --silent --max-time 20 ${R}`],
    ['mysql -h db -P 3306 -u root shop < dump.sql', `mysql -h ${R} -P ${R} -u ${R}`],
    ['docker login ghcr.io -u me --password-stdin && docker ps', `docker ${R} -u ${R} --password-stdin ${R}`],
    ['curl -u a:b \\\n  -d x h\nnext line', `curl -u ${R}\n  -d ${R}`],
  ])
    assert.strictEqual(answer({ command: line }).command, out);
  assert.deepStrictEqual(answer({ cmd: ['docker', 'run', '--rm', '-p', '8080:80', '--name', 'x', 'img'] }).cmd, [
    'docker',
    R,
    '--rm',
    '-p',
    R,
    R,
    R,
    R,
  ]);
  // A command that keyflip itself tells a person to type, and one that opens a session again
  for (const line of ['keyflip instance create claude work', 'claude --resume 11111111-2222-4333-8444-555555555555'])
    assert.strictEqual(answer({ command: line }).command, line);
});

test('a configuration: the pieces of a command go, whatever the program is and wherever it is named', function () {
  for (const text of [
    '{\n  "command": "redis-cli",\n  "args": ["-a", "§"]\n}',
    '{\n  "args": [\n    "-p§"\n  ],\n  "command": "mysql"\n}',
    '{"command":"unknown","args":["one","§"]}',
    T`{\"command\":\"unknown\",\"args\":[\"one\",\"§\"]}`,
    'command: unknown\nargs:\n  - one\n  - §\n',
    'entrypoint: [unknown, one, §]',
    'args = ["one", "§"]',
  ])
    hidden(text);
  // The same as fields of an answer, whatever the case of their names
  for (const value of [
    { entrypoint: ['unknown', 'one', FAKE] },
    { Entrypoint: 'unknown ' + FAKE, Cmd: [FAKE] },
    { Command: 'unknown ' + FAKE },
    { Args: ['one', FAKE], Argv: ['one', FAKE] },
    { commandLine: 'unknown ' + FAKE, command_line: 'unknown ' + FAKE },
  ]) {
    assert.ok(!JSON.stringify(answer(value)).includes(FAKE), JSON.stringify(answer(value)));
    const text = redactResponse({ result: { content: [{ type: 'text', text: JSON.stringify(value) }] } });
    assert.ok(!JSON.stringify(text).includes(FAKE), JSON.stringify(text));
  }
});

test('a list with other brackets in it, a chain of calls, and a text in two pieces', function () {
  for (const text of [
    '["mysql","-h",os.environ["H"],"-p§"]',
    '["docker","login","-u",str(u),"-p","§"]',
    'spawn("mysql",["-h",hosts[0],"-p§"])',
    'Command::new("mysql").arg("-p§")',
    'Command::new("mysql")\n    .arg("-h")\n    .arg("-p§")',
    'run("mysql -h x " \\\n  "-p§")',
    'run("mysql -h x " + "-p§")',
  ])
    hidden(text);
});

test('a quote inside the quotes of another shell ends no command', function () {
  for (const text of [
    "ssh h 'redis-cli -a '\\''§'\\'' ping'",
    'powershell -c "sqlcmd -Q ""select 1"" -P §"',
    'bash -c "docker login -u "$U" -p § reg"',
    "bash -c 'mysql -d 'it'\\''s' -p §'",
    'ssh host "mysql -p\'§\'"',
    'mysql -h $(cat x | head -1) -p§',
    'mysql -h `cat x | head -1` -p§',
  ])
    hidden(text);
});

test('programs that take a secret without an option, from a pipe, or in an address', function () {
  for (const text of [
    'sqlplus a/§@db',
    'openssl passwd -6 §',
    'rabbitmqctl add_user u §',
    'nmcli dev wifi connect x password §',
    'curl https://hooks.example.com/services/T/B/§',
    'kubectl -n prod create secret generic x --from-literal=foo=§',
    'echo § | gh auth login --with-token',
    "echo 'root:§' | sudo chpasswd",
    'printf § | docker login -u me --password-stdin',
    '\x1b[32mmysql\x1b[0m -p§',
    '\x1b[32m--token\x1b[0m §',
    '\x1b[1mX_KEY=\x1b[0m§',
    T`\u001b[32mmysql -p§`,
  ])
    hidden(text);
});

test('a field that holds a command is closed in every form', function () {
  for (const value of [
    { command: 'mysql', args: '-p' + FAKE },
    { args: [FAKE, 'x'] },
    { args: [['tool', FAKE]] },
    { command: { args: [FAKE] } },
    { command: 'keyflip x && ./deploy ' + FAKE },
    { cmd: ['keyflip', 'run', '--', 'tool', FAKE] },
    { command: 'tool ' + FAKE },
    { command: 'X_KEY=a tool ' + FAKE },
  ])
    assert.ok(!JSON.stringify(answer(value)).includes(FAKE), JSON.stringify(answer(value)));
  const resume = 'codex resume 11111111-2222-4333-8444-555555555555';
  assert.strictEqual(answer({ command: resume }).command, resume);
});

test('a sentence that names a program stays, and what is stored cut loses nothing of a command', function () {
  for (const text of [
    'use https and http, never ftp',
    'the `mysql` and "psql" clients, `curl -s` too',
    'use "mysql", "psql" or "curl" for it',
  ])
    assert.strictEqual(maskRemote(text, true), text);
  const title =
    'Fix login: curl -X POST https://api.example.com/users -d @body.json returns 500 when the body is empty, see it';
  for (let max = 1; max < title.length; max++) assert.strictEqual(cutShown(title, max), title.slice(0, max));
});

test('a text inside a text is read as what it says', function () {
  for (const text of [
    'data:\n  SOMETHING_KEY: |\n    elma\n    §\nkind: x',
    'args:\n  - --access-token\n  - §\n',
    'tool --access-token \\\n    § next',
    'mysql -h h \\\n  -u root \\\n  -p§',
  ])
    for (const inside of [text, JSON.stringify(text)])
      hidden('log: ' + JSON.stringify({ out: inside.replaceAll('§', FAKE) }));
});

test('any white space parts the words of a command', { timeout: 20000 }, function () {
  for (const space of ['\u00a0', '\u2028', '\f', '\v', '\u3000']) {
    hidden('mysql' + space + '-p§');
    hidden('curl -u' + space + 'me:§ h');
    assert.strictEqual(maskRemote('use mysql' + space + 'for it', true), 'use mysql' + space + 'for it');
  }
});

test('no sign keeps the reader of a command where it is', { timeout: 20000 }, function () {
  for (const sign of ['\\\r', '\\', '&', '$', '$(', '(', '`', '^\r', '\0', '\ud83d'])
    for (const text of ['mysql ' + sign, 'mysql ' + sign + ' -p' + FAKE, 'mysql -p' + FAKE + sign + sign + 'x'])
      assert.ok(!maskRemote(text, true).includes(FAKE), JSON.stringify(text));
});

test('more ways to write a command: a path, a prefix of a line, a list in two parts, a block, a script behind it', function () {
  for (const text of [
    '"/usr/bin/sshpass" -p § ssh h',
    '"/usr/bin/ldapsearch" -x -w § y',
    'sshpass.exe -p § ssh h',
    'a.sh:3:htpasswd -b f u §',
    '\t@mysql -p§ db',
    '-mysql -p§ db',
    'x = ["mysql"] + ["-p§"]',
    'x = ["mysql"].concat(["-p§"])',
    'command: >\n  redis-cli\n  -a §\nport: 1',
    'docker login r -u me --password-stdin <<EOF\n§\nEOF\nls',
    '["vault","login","§"]',
    '["kubectl","create","secret","generic","x","§"]',
    'redis-cli AUTH §',
    'mysqlsh a:§@h',
    'echo "§" |\n  docker login -u me --password-stdin',
  ])
    hidden(text);
  for (const text of [
    'sqlplus is not installed on this machine',
    'docker compose up works and login now redirects to the page',
  ])
    assert.strictEqual(maskRemote(text, true), text);
});

test('a text of names that stand in it many times takes no long time', function () {
  const s = '“mysql -p x” mysql -p zip -x '.repeat(14000);
  const start = process.cpuUsage().user;
  maskRemote(s, true);
  const seconds = (process.cpuUsage().user - start) / 1e6;
  assert.ok(seconds < 6, 'took ' + seconds + ' s'); // half a second
});
