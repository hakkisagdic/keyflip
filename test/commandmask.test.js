// FAB-5767: what a command line or an assignment names as a secret does not reach a remote MCP client. `§` stands for
// the secret in the tables. Every value is made up, and of letters only: no rule could tell it by its look.
import './setup.js';
import test from 'node:test';
import assert from 'node:assert';
import { maskRemote, maskTitle, partOf, redactResponse } from '../src/remotemask.js';
import { maskCommands } from '../src/commandmask.js';
import { SECRET_MARKER } from '../src/secretscan.js';

const FAKE = 'kirazagaci';
const T = String.raw;
const fill = (line) => line.replaceAll('§', FAKE);

// What a remote client gets for this value of a field.
const shown = (value, field) =>
  redactResponse({ result: { structuredContent: { [field || 'content']: value } } }).result.structuredContent[
    field || 'content'
  ];

const SECRET_LINES = {
  options: [
    'tool --access-token § --host h',
    'tool --client-secret=§',
    'tool --clientSecret §',
    'tool -accesstoken §',
    'tool --access-token:§',
    'tool --db-password §',
    'tool --db-passwd §',
    'tool --db-pwd §',
    'tool --storepass §',
    'tool --signing-key §',
    'tool --credential §',
    'tool --basic-auth me:§',
    'tool --bearer §',
    'tool --session-cookie §',
    'tool --pin §',
    'tool --app-private §',
    'tool --signature=§',
    'tool --access-token \\\n    § next',
    'tool --access-token `\n  § next',
    'a chat program wrote it as —access-token §',
    'Connect-Thing -ApiKey §',
    'net use x /password:§',
    'xfreerdp /u:me /p:§ /v:h',
    'java -Dapp.key=§ -jar a.jar',
  ],
  quoted: [
    "tool --access-token '§ §'",
    'tool --access-token="§ §"',
    "tool --access-token $'§\\nV'",
    'tool --access-token $"§ §"',
    'tool --access-token ab"§ §"cd',
    "tool --access-token 'a'\\''§'",
    'tool --access-token §\\ §',
    'tool --access-token “§ §”',
    'tool --access-token "§ §', // the quote was cut off
    'bash -c "tool --access-token §"',
    'bash -c "tool --access-token \'§ §\'"',
  ],
  users: [
    'curl -u user:§ https://h/',
    'curl -uuser:§ https://h/',
    'curl -sSu user:§ https://h/',
    "curl -u 'user:§ §' https://h/",
    'curl --user=user:§ https://h/',
    'curl -U me:§ --proxy-user me:§ https://h/',
    'curl -X POST \\\n  -u \\\n  user:§ https://h/',
    'curl -u §: https://h/', // the key is the user's name
    'curl -u §:x-oauth-basic https://h/',
    'other -u user:§',
    'http -a me:§ GET h',
    'smbclient //h/s -U me%§',
    'lftp -u me,§ h',
    'requests.get(u, auth=("me", "§"))',
  ],
  'options of one letter': [
    'mysql -u root -p§ db',
    "mysql -u root -p'§ §' db",
    'mysqldump -u root -p §',
    'mariadb-dump -p§ db',
    'mongosh -u a -p §',
    'sshpass -p § ssh h',
    'sshpass -p§ ssh h',
    'sudo docker login -u me -p § r.example',
    'docker login -u me -p§ r.example',
    'helm registry login r.example -u me -p §',
    'az login --service-principal -u a -p §',
    'redis-cli -h h -a § ping',
    'sqlcmd -S s -U u -P §',
    'ldapsearch -x -D cn=a -w §',
    'unzip -P § a.zip',
    '7z x -p§ a.7z',
    'openssl enc -k §',
    'ssh-keygen -t ed25519 -N § -f x',
    'security add-generic-password -a a -s s -w §',
    'plink -pw § h',
    'htpasswd -b file me §',
    'vault login §',
    'gh secret set X_KEY --body §',
    'gh secret set X_KEY -b§',
    'ConvertTo-SecureString -AsPlainText "§" -Force',
    'AZURE_STORAGE_KEY=§',
  ],
  headers: [
    'curl -H "Authorization: Bearer §" h',
    'curl -H "Authorization: Token § §" h',
    "curl -H 'X-Service-Key: §' h",
    "curl -H'X-Auth: §' h",
    'curl --header "X-Session: § §" h',
    'curl -b "a=1; sid=§" h',
    'curl --cookie sid=§ h',
  ],
  addresses: [
    'psql postgresql://app:§@db/x',
    'psql "postgresql://h/x?user=u&password=§"',
    'psql "host=h user=u password=§"',
    'GET https://h/x?key=§&page=1',
    'GET https://h/x?page=1&sig=§',
  ],
  variables: [
    'SOMETHING_KEY=§ node x.js',
    'export SOMETHING_KEY=§',
    'SOMETHING_KEY="§ §" run',
    "export SOMETHING_KEY=$'§'",
    'SMTP_PASS=§ run',
    'APP_CREDENTIALS=§ run',
    'APP_AUTH=§ run',
    'STRIPE_KEY_LIVE=§',
    'STRIPE_KEY_2=§',
    'stripe_key=§ run',
    'docker run -e SOMETHING_KEY=§ img',
    'docker run -e "SOMETHING_KEY=§ §" img',
    'set SOMETHING_KEY=§',
    'setx SOMETHING_KEY §',
    'set -x SOMETHING_KEY §',
    'ENV SOMETHING_KEY §',
    'npm config set //r.example/:_authToken §',
    'aws configure set aws_secret_access_key §',
    'echo ${SOMETHING_KEY:-§}',
    '$env:SOMETHING_KEY="§"',
    "$env:SOMETHING_KEY = '§ §'",
    'Set-Item env:SOMETHING_KEY §',
    '[Environment]::SetEnvironmentVariable("SOMETHING_KEY", "§", "User")',
    'os.environ["SOMETHING_KEY"] = "§"',
    "process.env.SOMETHING_KEY = '§';",
    'SOMETHING_KEY = §',
  ],
  'in JSON and YAML': [
    'run ["tool","--access-token","§","x"]',
    "Popen(['curl', '-u', 'me:§', u])",
    '["docker","login","-p","§"]',
    '["mysql","-p§"]',
    '["env","SOMETHING_KEY=§ §","x"]',
    '[\n  "tool",\n  "--access-token",\n  "§"\n]',
    T`run [\"tool\",\"--access-token\",\"§\"]`,
    T`{\"command\":\"tool --access-token '§ §'\"}`,
    T`{\\\"SOMETHING_KEY\\\":\\\"§\\\"}`,
    T`first\nSOMETHING_KEY=§\nlast`,
    '{"env":{"SOMETHING_KEY":"§"}}',
    '{"name":"SOMETHING_KEY","value":"§"}',
    'env:\n  - name: SOMETHING_KEY\n    value: §\n',
    'env:\n  SOMETHING_KEY: §\n',
    'data:\n  SOMETHING_KEY: |\n    §\n    §\nkind: x',
    'args:\n  - --access-token\n  - §\n',
    'args: [--access-token, §, x]',
  ],
};

for (const [name, lines] of Object.entries(SECRET_LINES))
  test('a remote client does not get the secret of a command line: ' + name, function () {
    for (const line of lines) {
      const text = fill(line);
      assert.ok(text.includes(FAKE), 'the table has no secret in: ' + line);
      // as a message of a conversation, in the middle of one, and in a field of another kind
      for (const out of [shown(text), shown('I ran this:\n\n' + text + '\n\nand it worked'), shown(text, 'note')])
        assert.ok(!out.includes(FAKE), line + ' -> ' + out);
    }
  });

test('a command line kept as a list is read as one, whatever its field is called', function () {
  const lists = [
    ['tool', '--access-token', '§'],
    ['tool', '--access-token', '§ § "§'],
    ['tool', '--client-secret=§ §'],
    ['tool', '--access-token', '-§ §'],
    ['curl', '-u', 'me:§ §', 'https://h/'],
    ['docker', 'login', '-u', 'me', '-p', '§'],
    [
      'mysql',
      '-h',
      'h',
      '-P',
      '3306',
      '-u',
      'root',
      '-D',
      'x',
      '--batch',
      '--raw',
      '--silent',
      '-e',
      'select 1',
      '-p§',
    ],
    ['env', 'SOMETHING_KEY=§ §', 'x'],
    ['sh', '-c', 'tool --access-token "§ §"'],
    ['curl', '-H', 'X-Service-Key: § §'],
  ];
  for (const list of lists)
    for (const field of ['cmd', 'words']) {
      const filled = list.map(fill);
      const out = shown(filled, field);
      assert.strictEqual(out.length, list.length);
      assert.ok(!JSON.stringify(out).includes(FAKE), field + ': ' + JSON.stringify(out));
      assert.strictEqual(out[0], list[0], 'the program stays');
    }
  assert.deepStrictEqual(shown({ STRIPE_KEY: FAKE, SORT_KEY: 'name', PORT: '80' }, 'env'), {
    STRIPE_KEY: '«keyflip_redacted»',
    SORT_KEY: 'name',
    PORT: '80',
  });
  for (const at of ['name', 'key'])
    assert.ok(!JSON.stringify(shown([{ [at]: 'STRIPE_KEY', value: FAKE }], 'env')).includes(FAKE));
  // The program in a field of its own
  for (const [command, args] of [
    ['mysql', ['-u', 'root', '-p' + FAKE]],
    ['docker', ['login', 'reg.example', '-u', 'me', '-p', FAKE]],
    ['redis-cli', ['-a', FAKE, 'ping']],
    ['sshpass', ['-p', FAKE, 'ssh', 'host']],
  ])
    assert.ok(!JSON.stringify(shown({ command: command, args: args }, 'server')).includes(FAKE), command);
});

// What stays as it is: a name that says something about a secret, a reference, a number, a file, a column, a sentence.
const PLAIN_LINES = [
  'tool --key-file /etc/x/server.pem --port 1',
  'tool --private-key ~/.ssh/id_ed25519',
  'tool --max-tokens 4096 --token-budget 5000',
  'tool --max-output-tokens 32k',
  'docker run -p 8080:80 -v /a:/b nginx',
  'docker run --name mysql -p 3306:3306 -d mysql:8',
  'docker run -d --name mongo -p 127.0.0.1:27017:27017/tcp mongo',
  'docker run --network mysql -p 8080:80 -d adminer',
  'ssh mysql -p 2222',
  'opencode --session myslug',
  '--session kapanınca silinir',
  'model_key=opus',
  'titleKey="home.title"',
  'docker run -u 1000:1000 img',
  'docker compose -p myproject up -d',
  'docker login ghcr.io -u me --password-stdin',
  'mkdir -p dir/sub',
  'after the mysql dump I ran mkdir -p out',
  'mysql -u root -p < dump.sql',
  'ssh -p 2222 host',
  'psql -h db -p 5432 -U app',
  'ps -p 1234 -o pid',
  'python -u script.py',
  'git push -u origin main:main',
  'gh auth login -p ssh',
  'primary_key=id',
  'PRIMARY_KEY=id',
  'sort_key=name',
  'rowKey="id" dataKey="value"',
  'issueKey=FAB-5767',
  'GET https://h/x?page=2&sort_key=name',
  '{"primary_key":"id","sort_key":"name"}',
  'claude --resume 11111111-2222-4333-8444-555555555555 --model opus',
  'opencode --session ses_5f2ab91c8ffe',
  'keyflip threads create x --session 1a2b3c4d',
  'curl --cookie-jar jar.txt -b jar.txt https://h',
  'curl -u "$USER:$PASS" https://h',
  'curl -sSfLo out.tgz https://h/x',
  'export API_KEY=$OTHER_KEY',
  'export X_KEY="$(op read op://vault/item/field)"',
  'X_KEY=${X_KEY:-}',
  '$env:X_KEY = $env:OTHER',
  'KEY_REPEAT=30',
  'NODE_ENV=production PORT=3000 node x.js',
  'npx jest --passWithNoTests src',
  'tool --author Ali --hotkey ctrl+c --public-key abc',
  'tool --no-auth localhost',
  'the --access-token flag is required',
  'Pass --client-secret to the tool, or set X_KEY in the environment.',
  'use `--access-token`, `--other` or `--api-key` for it',
  'kullanıcı --access-token olmadan çalıştırdı',
  'usage: tool [--access-token TOKEN] [--client-secret <secret>]',
  "const cmd = 'tool --access-token ' + token;",
  'const ROW_KEY = makeKey(row);',
];

test('ordinary command lines, settings and sentences stay readable for a remote client', function () {
  for (const line of PLAIN_LINES) {
    assert.strictEqual(shown(line), line);
    assert.strictEqual(maskCommands(line), line);
  }
  const list = ['docker', 'run', '-p', '8080:80', '-e', 'SORT_KEY=name', '--max-tokens', '4096', 'img'];
  assert.deepStrictEqual(shown(list, 'cmd'), list);
});

test('a long value goes to its end, and a masked text has nothing left to mask', function () {
  const long = 'kiraz'.repeat(4000);
  assert.strictEqual(maskCommands('SOMETHING_KEY=' + long + ' end'), 'SOMETHING_KEY=' + SECRET_MARKER + ' end');
  assert.strictEqual(
    maskCommands('SOMETHING_KEY="kiraz ' + long + '" end'),
    'SOMETHING_KEY="' + SECRET_MARKER + '" end',
  );
  for (const line of Object.values(SECRET_LINES).flat()) {
    const once = maskCommands(fill(line));
    assert.strictEqual(maskCommands(once), once);
  }
});

test('the name before a password is masked with it: it can be a key, and the password only a word that fills its place', function () {
  const key = 'xK9vQ2mT7pLw4RzB8nHc';
  for (const user of [FAKE, key])
    for (const fill of ['unused', 'none', 'x', 'ignored', 'anything', 'oauth2'])
      for (const start of [
        'curl -u ',
        'curl --user ',
        'curl --user=',
        'curl -sSu ',
        'tool -u ',
        'http -a ',
        'ab -A ',
      ]) {
        const line = start + user + ':' + fill + ' https://h/';
        assert.ok(!shown(line).includes(user), line + ' -> ' + shown(line));
      }
});

test('a value that is masked by another rule stays masked, whatever stands around it', function () {
  const key = 'ks_FAKEfake0123456789abcdEF';
  for (const line of [
    'curl -u §:unused h',
    "curl -u '§:two words' h",
    'lftp -u §,x h',
    'tool --token "a § b"',
    'X_KEY=§;Y=1',
  ])
    assert.ok(!shown(line.replace('§', key)).includes(key), line);
});

test('a secret that the older rules know stays masked beside one that a name gives away, also in a list', function () {
  const key = 'ks_FAKEfake0123456789abcdEF';
  assert.ok(!JSON.stringify(shown(['{"id":"' + key + '","DB_PASSWORD":"two words"}'], 'args')).includes(key));
  for (const next of ['login me password §', 'echo § | docker login --password-stdin', 'şifre: §']) {
    const out = shown(['bash', '-c', fill('export X_TOKEN=elma\n' + next)], 'command');
    assert.ok(!JSON.stringify(out).includes(FAKE), JSON.stringify(out));
  }
  const list = shown(['bash', '-c', 'export X_TOKEN=elma\nnpm run build'], 'command');
  assert.strictEqual(list[2], 'export X_TOKEN=' + SECRET_MARKER + '\nnpm run build');
});

test('a value of several words goes to its end, however it is quoted and however long it is', function () {
  const long = 'two words of text '.repeat(40);
  for (const line of [
    'bash -c "mysql --password \\"elma §\\" db"',
    "tool --password $'elma §'",
    'tool --token elma\\ §',
    "tool --token 'elma §",
    "sshpass -p 'elma'\\''armut §'",
    'DB_PASSWORD: |\n  elma\n  §\nz: 1',
    'docker run -e \'GCP_CREDENTIALS={"type": "' + long + '", "k": "§"}\' img',
    'export "X_KEY=' + long + '§"',
    'tool --token “' + long + '§”',
    'tool --token ab"' + long + '§"',
  ])
    assert.ok(!shown(fill(line)).includes(FAKE), line.slice(0, 80) + ' -> ' + shown(fill(line)).slice(0, 300));
  const list = shown(['curl', '-H', 'X-Service-Key: ' + long + FAKE], 'args');
  assert.ok(!JSON.stringify(list).includes(FAKE));
});

test('long texts made of names, quotes and options take linear time', function () {
  const parts = [
    'X_KEY=',
    'X_KEY="',
    'sort_key=',
    'rowKey="',
    "sort_key=$'",
    '--access-token ',
    '${X_KEY:-',
    '-H "A-Key: ',
  ];
  for (const part of parts.concat(
    'mysql -p',
    'curl -u a:',
    '[--token, ',
    '\\"',
    "'\\''",
    'X_KEY: |\n  a\n',
    'curl x\n',
    'The security team\n',
  )) {
    const s = part.repeat(Math.ceil(400000 / part.length));
    const start = process.cpuUsage().user;
    maskCommands(s);
    const seconds = (process.cpuUsage().user - start) / 1e6;
    assert.ok(seconds < 15, part + ' took ' + seconds + ' s'); // a second or two; quadratic is minutes
  }
});

test('a line without a break is not read again from every place in it', function () {
  // A few hundredths of a second each; a place that reads ahead took a second.
  for (const part of ['-u=,', 'curl -u=,', '-b a=', "'key=", '--user=,', 'htpasswd -b -']) {
    const s = part.repeat(Math.ceil(80000 / part.length));
    let best = Infinity;
    for (let i = 0; i < 3; i++) {
      const start = process.cpuUsage().user;
      maskCommands(s);
      best = Math.min(best, (process.cpuUsage().user - start) / 1e6);
    }
    assert.ok(best < 0.6, part + ' took ' + best + ' s');
  }
});

test('the options of every program: a value that holds the option again and again is read once', function () {
  const places = [
    ['curl -u', 'a:'],
    ['http -a', 'a:'],
    ['ab -A', 'a:'],
    ['lftp -u', 'a,'],
    ['smbclient -U', 'a%'],
    ['mysql -p', 'a'],
    ['mongodump -p', 'a'],
    ['sshpass -p', 'a'],
    ['docker login -p', 'a'],
    ['7z -p', 'a'],
    ['redis-cli -a', 'a'],
    ['sqlcmd -P', 'a'],
    ['ldapsearch -w', 'a'],
    ['ssh-keygen -N', 'a'],
    ['openssl -k', 'a'],
    ['security -w', 'a'],
    ['htpasswd -b f u', ' a'],
    ['gh secret set X -b', 'a'],
    ['tool --password=', 'a'],
    ['curl -H "X-Api-Key: ', 'a'],
    ['curl -b ', 'a='],
  ];
  for (const [place, value] of places) {
    const flag = place.slice(place.lastIndexOf(' '));
    // the option repeated inside its own value, and the whole command inside it
    for (const part of [
      flag.trim() + value,
      '"' + flag.trim() + value,
      '\\"' + place + value + '"',
      '"' + place + value,
    ]) {
      const s = place + value + part.repeat(Math.ceil(60000 / part.length));
      let best = Infinity;
      for (let i = 0; i < 3 && best > 0.1; i++) {
        const start = process.cpuUsage().user;
        maskCommands(s);
        best = Math.min(best, (process.cpuUsage().user - start) / 1e6);
      }
      assert.ok(best < 0.4, place + ' … ' + part + ' took ' + best + ' s');
    }
  }
});

test('more shapes that were read again and again: a quote that does not close, a block, a long name, a list', function () {
  const slashes = '\\'.repeat(9);
  const answer = (v) => redactResponse({ result: { structuredContent: v } });
  const shapes = {
    'a quote that does not close': () => maskRemote(('X_KEY=a' + slashes + '"b ').repeat(4000)),
    'many of them in one word': () => maskRemote('--token a' + (slashes + '"a').repeat(7000)),
    'a block that is no secret': () => maskRemote('  X_KEY: |\n  {a}\n'.repeat(4500)),
    'pairs of quotes, and a long rest': () =>
      maskRemote(('mysql sshpass security -p X_KEY=a' + "''".repeat(10000) + 'c'.repeat(19900) + '\n').repeat(3)),
    'escaped quotes, and a long rest': () => maskRemote('mysql -pa' + "'\\'a'".repeat(5000) + 'c'.repeat(14000)),
    'a long name of a list': () => answer({ ['A_'.repeat(20000)]: Array(2000).fill(1) }),
  };
  for (const [what, run] of Object.entries(shapes)) {
    let best = Infinity;
    for (let i = 0; i < 3 && best > 0.1; i++) {
      const start = process.cpuUsage().user;
      run();
      best = Math.min(best, (process.cpuUsage().user - start) / 1e6);
    }
    assert.ok(best < 0.35, what + ' took ' + best + ' s'); // 0.03 to 0.07 s; it was 0.5 to 1.8 s
  }
});

test('half of a key before a cut goes also where a rule for command lines marks what stands before it', function () {
  assert.ok(!maskRemote('X_KEY=Bearer &' + FAKE + '… and more', true).includes(FAKE));
  for (const title of ['X_KEY=Bearer &' + FAKE, '?key=Bearer \\' + FAKE]) {
    assert.ok(!maskTitle(title).includes(FAKE), maskTitle(title));
    const shown = redactResponse({ result: { structuredContent: { title: title } } });
    assert.ok(!JSON.stringify(shown).includes(FAKE), JSON.stringify(shown));
  }
});

test('pieces of a list: also after a cut preview, behind a long piece, and with a long name', function () {
  const mail = 'mail to ali@example.com now and then more, nothing else';
  partOf(mail, maskRemote(mail, true), 0, 5);
  for (const items of [
    ['curl', '-u', 'ali@example.com:' + FAKE],
    ['tool', '--password', 'ali@example.com:' + FAKE],
    ['--v', 'curl https://x.example/' + 'b'.repeat(120) + ' --token', FAKE],
  ]) {
    const shown = JSON.stringify(redactResponse({ result: { structuredContent: { items: items } } }));
    assert.ok(!shown.includes(FAKE), shown);
  }
  const name = 'STRIPE' + '_1234567'.repeat(30) + '_KEY';
  assert.ok(!JSON.stringify(redactResponse({ result: { structuredContent: { [name]: FAKE } } })).includes(FAKE));
});

test('a quoted value at a place that a program knows goes also when it begins like a sentence', function () {
  for (const line of [
    "mysql -p 'a § b'",
    "docker login -u bob -p 'for §' r",
    "vault login 'a §'",
    "gh secret set A --body 'for §'",
  ])
    assert.ok(!maskCommands(line.replace('§', FAKE)).includes(FAKE), line);
  const prose = 'use mysql -p for a prompt';
  assert.strictEqual(maskCommands(prose), prose);
});
