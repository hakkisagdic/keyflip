// `keyflip conv` end to end: dispatch, JSON contract, auto-build on first search, Obsidian
// export and a handoff bundle. A tiny synthetic transcript; no real data or network.
import './setup.js';
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import _child_process from 'child_process';
import { fileURLToPath } from 'url';
import * as commands from '../src/commands.js';
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const BIN = path.join(__dirname, '..', 'bin', 'keyflip.js');

function home() {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), 'keyflip-conv-'));
  const dir = path.join(h, '.claude', 'projects', '-work-proj');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'sess-cli.jsonl'),
    [
      {
        type: 'user',
        timestamp: '2026-01-01T10:00:00.000Z',
        cwd: '/work/proj',
        message: { role: 'user', content: 'Check the database migration plan.' },
      },
      {
        type: 'assistant',
        timestamp: '2026-01-01T10:00:01.000Z',
        message: { role: 'assistant', content: 'Run it in dry-run mode first.' },
      },
    ]
      .map((l) => JSON.stringify(l))
      .join('\n') + '\n',
  );
  return h;
}

function run(h, args, extraEnv) {
  return _child_process.spawnSync(process.execPath, [BIN].concat(args), {
    encoding: 'utf8',
    env: Object.assign(
      {},
      process.env,
      {
        HOME: h,
        USERPROFILE: h,
        XDG_CONFIG_HOME: path.join(h, '.config'),
        KEYFLIP_CONFIG_DIR: path.join(h, '.config', 'keyflip'),
        APPDATA: path.join(h, 'AppData', 'Roaming'),
        CODEX_HOME: path.join(h, '.codex'),
        CLAUDE_CONFIG_DIR: path.join(h, '.claude'), // it wins over HOME
        KEYFLIP_TEST_CLAUDE: 'stopped',
      },
      extraEnv || {},
    ),
  });
}

function json(r) {
  const line = r.stdout.trim().split('\n').filter(Boolean).pop();
  return JSON.parse(line);
}

test('conv is a registered, safe command with a tool-agnostic description', function () {
  const row = commands.CATALOG.filter(function (c) {
    return c.name === 'conv';
  })[0];
  assert.ok(row, 'conv missing from the command catalog');
  assert.strictEqual(row.safe, true);
  assert.match(row.desc, /every local AI tool/i);
});

test('search auto-builds the index once, then list/search/context/show work', function () {
  const h = home();
  const first = run(h, ['conv', 'search', 'database migration', '--json']);
  assert.strictEqual(first.status, 0, first.stderr);
  const s = json(first);
  assert.strictEqual(s.mode, 'lexical'); // no vectors: honest label
  assert.strictEqual(s.hits.length, 1);
  assert.strictEqual(s.hits[0].id, 'claude:local:sess-cli');

  const st = json(run(h, ['conv', 'status', '--json']));
  assert.strictEqual(st.exists, true);
  assert.strictEqual(st.stats.sources, 1);
  assert.strictEqual(st.vectorChunks, 0);

  const list = json(run(h, ['conv', 'list', '--json']));
  assert.strictEqual(list.indexed, true);
  assert.strictEqual(list.conversations.length, 1);
  assert.strictEqual(list.conversations[0].title, 'Check the database migration plan.');

  const pack = json(run(h, ['conv', 'context', 'database', '--json', '--budget', '2000']));
  assert.match(pack.context, /^# Conversation context/);
  assert.match(pack.context, /dry-run/);

  const shown = run(h, ['conv', 'show', 'sess-cli', '--format', 'md']);
  assert.strictEqual(shown.status, 0, shown.stderr);
  assert.match(shown.stdout, /Check the database migration plan/);
  assert.match(shown.stdout, /Run it in dry-run mode first/);
});

test('export --all --obsidian and transfer write files the user can open', function () {
  const h = home();
  const vault = path.join(h, 'vault');
  const exp = run(h, ['conv', 'export', '--all', '--obsidian', '--out', vault, '--json']);
  assert.strictEqual(exp.status, 0, exp.stderr);
  const report = json(exp);
  assert.strictEqual(report.written, 1);
  assert.ok(fs.existsSync(report.index));
  assert.ok(fs.existsSync(report.rows[0].file));

  const out = path.join(h, 'handoff');
  const tr = run(h, ['conv', 'transfer', 'sess-cli', '--to', 'claude', '--out', out, '--json']);
  assert.strictEqual(tr.status, 0, tr.stderr);
  const bundle = json(tr);
  assert.strictEqual(bundle.target, 'claude');
  ['conversation.json', 'CONTINUE.md', 'README.md'].forEach(function (f) {
    assert.ok(fs.existsSync(path.join(out, f)), 'missing ' + f);
  });
  assert.match(fs.readFileSync(path.join(out, 'CONTINUE.md'), 'utf8'), /Continue this conversation/);
});

test('an unknown subcommand falls back to list rather than "unknown command"', function () {
  const h = home();
  const r = run(h, ['conv', '--json']);
  assert.strictEqual(r.status, 0, r.stderr);
  const out = json(r);
  assert.strictEqual(out.conversations.length, 1);
});

test('conv index --watch reports changes on stdout as JSON and stays incremental', async function () {
  const h = home();
  const r = await new Promise(function (resolve) {
    const p = _child_process.spawn(process.execPath, [BIN, 'conv', 'index', '--watch', '--interval', '1', '--json'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: Object.assign({}, process.env, {
        HOME: h,
        USERPROFILE: h,
        XDG_CONFIG_HOME: path.join(h, '.config'),
        KEYFLIP_CONFIG_DIR: path.join(h, '.config', 'keyflip'),
        APPDATA: path.join(h, 'AppData', 'Roaming'),
        CODEX_HOME: path.join(h, '.codex'),
        CLAUDE_CONFIG_DIR: path.join(h, '.claude'), // it wins over HOME
        KEYFLIP_TEST_CLAUDE: 'stopped',
      }),
    });
    let out = '';
    p.stdout.on('data', function (d) {
      out += d;
    });
    // The FIRST tick indexes the seeded transcript and must report it. We do not wait a full
    // interval for a second tick: the incremental re-pickup is proven by the follow-up build.
    // Wait for the first complete line (load-independent); the cap is only a hang guard.
    const started = Date.now();
    const poll = setInterval(function () {
      if (out.indexOf('\n') !== -1 || Date.now() - started > 240000) {
        clearInterval(poll);
        p.kill();
        resolve(out);
      }
    }, 100);
  });
  const line = r.trim().split('\n').filter(Boolean).pop();
  const report = JSON.parse(line);
  assert.strictEqual(report.watched, true);
  assert.strictEqual(report.report.ok, true);
  assert.strictEqual(report.report.changed, 1);

  // A turn appended AFTER the watcher ran is picked up by the next incremental pass...
  const dir = path.join(h, '.claude', 'projects', '-work-proj');
  fs.appendFileSync(
    path.join(dir, 'sess-cli.jsonl'),
    JSON.stringify({
      type: 'user',
      message: { role: 'user', content: 'A totally new topic appeared: zeppelin maintenance.' },
    }) + '\n',
  );
  const again = json(run(h, ['conv', 'index', '--json']));
  assert.strictEqual(again.changed, 1); // only the appended conversation
  // ...and search finds it immediately.
  const found = run(h, ['conv', 'search', 'zeppelin maintenance', '--json']);
  assert.strictEqual(found.status, 0, found.stderr);
  assert.strictEqual(json(found).hits.length, 1);
});

test('conv index help and pacing flags (--no-embed, --embed-pause-ms, --embed-batch, --max-embed)', async function () {
  const h = home();
  const dir = path.join(h, '.claude', 'projects', '-work-proj');
  for (let i = 0; i < 3; i++) {
    fs.writeFileSync(
      path.join(dir, 'extra-' + i + '.jsonl'),
      JSON.stringify({
        type: 'user',
        timestamp: '2026-01-0' + (i + 2) + 'T10:00:00.000Z',
        message: { role: 'user', content: 'Extra conversation ' + i + ' ' + 'w'.repeat(200) },
      }) + '\n',
    );
  }
  const help = run(h, ['conv', '--help']);
  const helpText = (help.stdout || '') + (help.stderr || '');
  assert.match(helpText, /--embed-pause-ms/);
  assert.match(helpText, /--embed-batch/);
  assert.match(helpText, /--max-embed/);
  assert.match(helpText, /--no-embed/);
  assert.match(helpText, /--rebuild-profanity/);

  const lexOnly = run(h, ['conv', 'index', '--no-embed', '--json']);
  assert.strictEqual(lexOnly.status, 0, lexOnly.stderr);
  assert.strictEqual(json(lexOnly).embedded, 0);

  const batches = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => {
      body += d;
    });
    req.on('end', () => {
      const parsed = JSON.parse(body);
      batches.push(parsed.input.length);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ embeddings: parsed.input.map(() => new Array(8).fill(0.5)) }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const embedUrl = 'http://127.0.0.1:' + port + '/api/embed';
  try {
    const r = await new Promise((resolve, reject) => {
      const child = _child_process.spawn(
        process.execPath,
        [BIN, 'conv', 'index', '--embed', '--embed-pause-ms', '20', '--embed-batch', '2', '--max-embed', '2', '--json'],
        {
          stdio: ['ignore', 'pipe', 'pipe'],
          env: Object.assign({}, process.env, {
            HOME: h,
            USERPROFILE: h,
            XDG_CONFIG_HOME: path.join(h, '.config'),
            KEYFLIP_CONFIG_DIR: path.join(h, '.config', 'keyflip'),
            APPDATA: path.join(h, 'AppData', 'Roaming'),
            CODEX_HOME: path.join(h, '.codex'),
            CLAUDE_CONFIG_DIR: path.join(h, '.claude'), // it wins over HOME
            KEYFLIP_EMBED_URL: embedUrl,
            KEYFLIP_TEST_CLAUDE: 'stopped',
          }),
        },
      );
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => {
        stdout += d;
      });
      child.stderr.on('data', (d) => {
        stderr += d;
      });
      child.on('error', reject);
      child.on('close', (code) => resolve({ status: code, stdout: stdout, stderr: stderr }));
    });
    assert.strictEqual(r.status, 0, r.stderr);
    const out = json(r);
    assert.strictEqual(out.embedded, 2);
    assert.strictEqual(out.embedding.remainingSources, 2);
    assert.ok(batches.every((n) => n <= 2));

    const stHuman = run(h, ['conv', 'status'], { KEYFLIP_EMBED_URL: embedUrl });
    assert.strictEqual(stHuman.status, 0, stHuman.stderr);
    assert.match(stHuman.stdout, /pending:\s+2 chunk\(s\) across 2 conversation\(s\)/);
    assert.match(stHuman.stdout, /profanity filter:\s+on\s+·\s+0 chunk\(s\) masked/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(h, { recursive: true, force: true });
  }
});

test('conv CLI: --rebuild-profanity, status output, lexical search miss, and config off round-trip', function (t) {
  const h = home();
  t.after(() => fs.rmSync(h, { recursive: true, force: true }));

  const dir = path.join(h, '.claude', 'projects', '-work-proj');
  const profFile = path.join(dir, 'sess-prof.jsonl');
  const rawContent =
    JSON.stringify({
      type: 'user',
      timestamp: '2026-01-02T10:00:00.000Z',
      cwd: '/work/proj',
      message: { role: 'user', content: 'Bu siktir hatayı kubernetes podunda gördüm.' },
    }) + '\n';
  fs.writeFileSync(profFile, rawContent);

  const built = run(h, ['conv', 'index', '--rebuild-profanity', '--json']);
  assert.strictEqual(built.status, 0, built.stderr);
  const report = json(built);
  assert.strictEqual(report.profanityFilter, 'on');
  assert.strictEqual(report.profanityMasked, 1);
  assert.strictEqual(fs.readFileSync(profFile, 'utf8'), rawContent, 'source transcript untouched');

  const stJson = json(run(h, ['conv', 'status', '--json']));
  assert.strictEqual(stJson.profanityFilter, 'on');
  assert.strictEqual(stJson.profanityMasked, 1);

  const stText = run(h, ['conv', 'status']);
  assert.strictEqual(stText.status, 0, stText.stderr);
  assert.match(stText.stdout, /profanity filter:\s+on\s+·\s+1 chunk\(s\) masked/);

  const miss = json(run(h, ['conv', 'search', 'siktir', '--lexical', '--json']));
  assert.strictEqual(miss.hits.length, 0);

  const pack = json(run(h, ['conv', 'context', 'kubernetes', '--lexical', '--json']));
  assert.match(pack.context, /\[…\]/);
  assert.ok(!/siktir/i.test(pack.context));

  assert.strictEqual(run(h, ['config', 'set', 'conv.profanityFilter', 'off']).status, 0);
  const rebuiltOff = json(run(h, ['conv', 'index', '--json']));
  assert.strictEqual(rebuiltOff.profanityFilter, 'off');
  assert.strictEqual(rebuiltOff.profanityMasked, 0);

  const foundOff = json(run(h, ['conv', 'search', 'siktir', '--lexical', '--json']));
  assert.strictEqual(foundOff.hits.length, 1);
});

test('a deleted source is still listed, searched and shown from the index; no label leaks', function () {
  const h = home();
  const file = path.join(h, '.claude', 'projects', '-work-proj', 'sess-cli.jsonl');
  assert.strictEqual(run(h, ['conv', 'index', '--no-embed', '--json']).status, 0);
  fs.rmSync(file);
  const rebuilt = run(h, ['conv', 'index', '--no-embed', '--json']);
  assert.strictEqual(rebuilt.status, 0, rebuilt.stderr);

  const outs = [
    run(h, ['conv', 'list', '--json']),
    run(h, ['conv', 'search', 'database migration', '--json']),
    run(h, ['conv', 'status', '--json']),
    run(h, ['conv', 'context', 'database', '--json']),
  ];
  outs.forEach(function (o) {
    assert.strictEqual(o.status, 0, o.stderr);
    assert.ok(o.stdout.indexOf('sourceGoneAt') === -1, 'no internal field in output');
  });
  assert.strictEqual(json(outs[0]).conversations.length, 1);
  assert.strictEqual(json(outs[1]).hits[0].id, 'claude:local:sess-cli');

  const shown = run(h, ['conv', 'show', 'sess-cli', '--format', 'md']);
  assert.strictEqual(shown.status, 0, shown.stderr);
  assert.match(shown.stdout, /Check the database migration plan/);
  assert.match(shown.stdout, /dry-run mode first/);
  assert.match(shown.stdout, /shown from the index/);
  assert.ok(shown.stdout.indexOf('sourceGoneAt') === -1);
  const plain = run(h, ['conv', 'show', 'sess-cli']);
  assert.match(plain.stdout, /shown from the index/);
  const js = json(run(h, ['conv', 'show', 'sess-cli', '--json']));
  assert.strictEqual(js.conversation.fromIndex, true);

  const out = path.join(h, 'exp');
  const ex = run(h, ['conv', 'export', '--all', '--out', out, '--json']);
  assert.strictEqual(ex.status, 0, ex.stderr);
  assert.strictEqual(json(ex).files.length, 1);
  const vault = path.join(h, 'vault');
  const ob = run(h, ['conv', 'export', '--all', '--obsidian', '--out', vault, '--json']);
  assert.strictEqual(json(ob).written, 1);
});

test('conv forget refuses without --confirm, and with it removes only the index entry', function () {
  const h = home();
  const file = path.join(h, '.claude', 'projects', '-work-proj', 'sess-cli.jsonl');
  assert.strictEqual(run(h, ['conv', 'index', '--no-embed', '--json']).status, 0);
  const dry = run(h, ['conv', 'forget', 'sess-cli']);
  assert.strictEqual(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /Would remove/);
  assert.strictEqual(json(run(h, ['conv', 'list', '--json'])).conversations.length, 1);
  const done = run(h, ['conv', 'forget', 'sess-cli', '--confirm']);
  assert.strictEqual(done.status, 0, done.stderr);
  assert.match(done.stdout, /removed from the index/);
  assert.strictEqual(json(run(h, ['conv', 'list', '--json'])).conversations.length, 0);
  assert.ok(fs.existsSync(file), 'the source file is untouched');
  const missing = run(h, ['conv', 'forget', 'sess-cli', '--confirm']);
  assert.notStrictEqual(missing.status, 0);
});

test('conv.keepDeleted accepts on/off through config set', function () {
  const h = home();
  const set = run(h, ['config', 'set', 'conv.keepDeleted', 'off']);
  assert.strictEqual(set.status, 0, set.stderr + set.stdout);
  const file = path.join(h, '.claude', 'projects', '-work-proj', 'sess-cli.jsonl');
  run(h, ['conv', 'index', '--no-embed', '--json']);
  fs.rmSync(file);
  run(h, ['conv', 'index', '--no-embed', '--json']);
  assert.strictEqual(json(run(h, ['conv', 'list', '--json'])).conversations.length, 0);
});

test('conv profanity-model CLI: help, status, unknown id, consent refusal, and conv status fields', function () {
  const h = home();
  const help = run(h, ['conv', '--help']);
  assert.strictEqual(help.status, 0);
  assert.match(help.stdout, /profanity-model/);

  const pmStatus = run(h, ['conv', 'profanity-model', 'status']);
  assert.strictEqual(pmStatus.status, 0, pmStatus.stderr);
  assert.match(pmStatus.stdout, /configured:\s+off/);
  assert.match(pmStatus.stdout, /multilingual-toxicity-small/);

  const pmJson = json(run(h, ['conv', 'profanity-model', 'status', '--json']));
  assert.strictEqual(pmJson.configured, 'off');
  assert.strictEqual(pmJson.threshold, 0.8);
  assert.ok(Array.isArray(pmJson.catalog) && pmJson.catalog.length >= 2);

  // Unknown model id is rejected
  const bad = run(h, ['conv', 'profanity-model', 'install', 'not-a-real-model', '--yes']);
  assert.notStrictEqual(bad.status, 0);
  assert.match(bad.stderr + bad.stdout, /unknown|supported/i);

  // Non-interactive install without --yes prints licence + size and refuses
  const noConsent = run(h, ['conv', 'profanity-model', 'install', 'multilingual-toxicity-small']);
  assert.notStrictEqual(noConsent.status, 0);
  assert.match(noConsent.stdout + noConsent.stderr, /Apache-2\.0/);
  assert.match(noConsent.stdout + noConsent.stderr, /MB/);
  assert.match(noConsent.stdout + noConsent.stderr, /--yes/);

  // conv status prints profanity model line alongside profanity filter line
  assert.strictEqual(run(h, ['conv', 'index', '--no-embed', '--json']).status, 0);
  const st = run(h, ['conv', 'status']);
  assert.strictEqual(st.status, 0, st.stderr);
  assert.match(st.stdout, /profanity filter:\s+on/);
  assert.match(st.stdout, /profanity model:\s+off/);

  const stJson = json(run(h, ['conv', 'status', '--json']));
  assert.strictEqual(stJson.profanityModel, 'off');
  assert.strictEqual(stJson.profanityModelMasked, 0);
});

function runAsync(h, args, extraEnv) {
  return new Promise((resolve, reject) => {
    const child = _child_process.spawn(process.execPath, [BIN].concat(args), {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: Object.assign(
        {},
        process.env,
        {
          HOME: h,
          USERPROFILE: h,
          XDG_CONFIG_HOME: path.join(h, '.config'),
          KEYFLIP_CONFIG_DIR: path.join(h, '.config', 'keyflip'),
          APPDATA: path.join(h, 'AppData', 'Roaming'),
          CODEX_HOME: path.join(h, '.codex'),
          CLAUDE_CONFIG_DIR: path.join(h, '.claude'), // it wins over HOME
          KEYFLIP_TEST_CLAUDE: 'stopped',
        },
        extraEnv || {},
      ),
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => {
      stdout += d;
    });
    child.stderr.on('data', (d) => {
      stderr += d;
    });
    child.on('error', reject);
    child.on('close', (code) => resolve({ status: code, stdout: stdout, stderr: stderr }));
  });
}

test('conv index --pause and --resume stop all GPU embedding against a loopback server while lexical keeps running', async function (t) {
  const h = home();
  t.after(() => fs.rmSync(h, { recursive: true, force: true }));

  const help = run(h, ['conv', '--help']);
  assert.strictEqual(help.status, 0);
  assert.match(help.stdout, /--pause \| --resume.*all GPU embedding/i);

  const requests = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => {
      body += d;
    });
    req.on('end', () => {
      const parsed = JSON.parse(body);
      requests.push(parsed.input.length);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ embeddings: parsed.input.map(() => new Array(8).fill(0.25)) }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const embedUrl = 'http://127.0.0.1:' + server.address().port + '/api/embed';

  const paused = run(h, ['conv', 'index', '--pause']);
  assert.strictEqual(paused.status, 0, paused.stderr);
  assert.strictEqual(
    paused.stdout.trim(),
    'Embedding paused (main and raw layers): no request goes to the embedding server; `conv index` keeps the lexical index current. `keyflip conv index --resume` lifts it.',
  );

  const mainFlag = path.join(h, '.config', 'keyflip', 'conv-index', 'embed.pause');
  const rawFlag = path.join(h, '.config', 'keyflip', 'conv-index', 'raw', 'embed.pause');
  assert.strictEqual(fs.existsSync(mainFlag), true);
  assert.strictEqual(fs.existsSync(rawFlag), true);

  const pausedJson = json(run(h, ['conv', 'index', '--pause', '--json']));
  assert.deepStrictEqual(pausedJson.embed, { paused: true, changed: false });
  assert.deepStrictEqual(pausedJson.rawEmbed, { paused: true, changed: false });

  const stBefore = run(h, ['conv', 'status'], { KEYFLIP_EMBED_URL: embedUrl });
  assert.strictEqual(stBefore.status, 0, stBefore.stderr);
  assert.match(stBefore.stdout, /embedding:\s*paused/);

  const idxPausedJson = json(
    await runAsync(h, ['conv', 'index', '--embed', '--json'], { KEYFLIP_EMBED_URL: embedUrl }),
  );
  assert.strictEqual(requests.length, 0, 'no embedding request while paused');
  assert.strictEqual(idxPausedJson.ok, true);
  assert.ok(idxPausedJson.indexed >= 1);
  assert.strictEqual(idxPausedJson.embedded, 0);
  assert.strictEqual(idxPausedJson.embedding.paused, true);

  const stAfter = run(h, ['conv', 'status'], { KEYFLIP_EMBED_URL: embedUrl });
  assert.strictEqual(stAfter.status, 0, stAfter.stderr);
  assert.match(stAfter.stdout, /embedding:\s*paused/);
  assert.strictEqual(json(run(h, ['conv', 'status', '--json'], { KEYFLIP_EMBED_URL: embedUrl })).embedPaused, true);

  const idxPausedText = await runAsync(h, ['conv', 'index', '--embed'], { KEYFLIP_EMBED_URL: embedUrl });
  assert.strictEqual(idxPausedText.status, 0, idxPausedText.stderr);
  assert.strictEqual(requests.length, 0, 'still no embedding request while paused');
  assert.match(idxPausedText.stdout, /embedding paused \(keyflip conv index --resume\)/);

  const resumedJson = json(run(h, ['conv', 'index', '--resume', '--json']));
  assert.deepStrictEqual(resumedJson.embed, { paused: false, changed: true });
  assert.strictEqual(resumedJson.rawEmbed.paused, false);
  assert.strictEqual(resumedJson.rawEmbed.changed, true);
  assert.ok('progress' in resumedJson.rawEmbed);
  assert.strictEqual(fs.existsSync(mainFlag), false);
  assert.strictEqual(fs.existsSync(rawFlag), false);

  // Also check plain-text --resume preserves the raw progress line.
  assert.strictEqual(run(h, ['conv', 'index', '--pause']).status, 0);
  const resumedText = run(h, ['conv', 'index', '--resume']);
  assert.strictEqual(resumedText.status, 0, resumedText.stderr);
  assert.match(resumedText.stdout, /resumed/i);
  assert.match(resumedText.stdout, /raw chunks/);

  const idxResumed = json(await runAsync(h, ['conv', 'index', '--embed', '--json'], { KEYFLIP_EMBED_URL: embedUrl }));
  assert.ok(requests.length > 0, 'embedding requests resume after --resume');
  assert.ok(idxResumed.embedded >= 1);
  assert.ok(!idxResumed.embedding.paused);
});

test('FAB-3522 CLI: --embed-only, conflict with --no-embed, build.lock contention, and status embedRate/ETA', async function (t) {
  const h = home();
  t.after(() => fs.rmSync(h, { recursive: true, force: true }));
  const dir = path.join(h, '.claude', 'projects', '-work-proj');
  fs.writeFileSync(
    path.join(dir, 'sess-second.jsonl'),
    JSON.stringify({
      type: 'user',
      timestamp: '2026-01-02T10:00:00.000Z',
      message: { role: 'user', content: 'Second conversation for embed-only CLI test.' },
    }) + '\n',
  );

  // Reject --embed-only together with --no-embed
  const badFlags = run(h, ['conv', 'index', '--embed-only', '--no-embed']);
  assert.notStrictEqual(badFlags.status, 0);
  assert.match(badFlags.stderr + badFlags.stdout, /--embed-only.*--no-embed/);

  // Build lexical index only
  const lex = run(h, ['conv', 'index', '--no-embed', '--json']);
  assert.strictEqual(lex.status, 0, lex.stderr);
  assert.strictEqual(json(lex).stats.sources, 2);

  // Loopback embedder
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => {
      body += d;
    });
    req.on('end', () => {
      const parsed = JSON.parse(body);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ embeddings: parsed.input.map(() => new Array(8).fill(0.5)) }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const embedUrl = 'http://127.0.0.1:' + server.address().port + '/api/embed';

  // Partial embed-only (1 of 2) -> status shows embedRate > 0 and embedEta
  const partial = await runAsync(h, ['conv', 'index', '--embed-only', '--max-embed', '1'], {
    KEYFLIP_EMBED_URL: embedUrl,
  });
  assert.strictEqual(partial.status, 0, partial.stderr);
  assert.match(partial.stdout, /Vectors: 1 conversation\(s\) embedded .* · 1 remaining/);

  const stJson = json(run(h, ['conv', 'status', '--json'], { KEYFLIP_EMBED_URL: embedUrl }));
  assert.strictEqual(stJson.embedRate, 1);
  assert.ok(typeof stJson.embedEta === 'string' && !Number.isNaN(Date.parse(stJson.embedEta)));

  const stText = run(h, ['conv', 'status'], { KEYFLIP_EMBED_URL: embedUrl });
  assert.strictEqual(stText.status, 0, stText.stderr);
  assert.match(stText.stdout, /rate 1 chunks\/h · ETA /);

  // Finish remaining via --embed-only, then verify second pass prints 0 remaining
  const finish = await runAsync(h, ['conv', 'index', '--embed-only'], { KEYFLIP_EMBED_URL: embedUrl });
  assert.strictEqual(finish.status, 0, finish.stderr);
  assert.match(finish.stdout, /Vectors: 1 conversation\(s\) embedded .* · 0 remaining/);

  const idle = await runAsync(h, ['conv', 'index', '--embed-only'], { KEYFLIP_EMBED_URL: embedUrl });
  assert.strictEqual(idle.status, 0, idle.stderr);
  assert.match(idle.stdout, /Vectors: 0 conversation\(s\) embedded .* · 0 remaining/);

  // Concurrent main build exits 0 immediately while build.lock is held by a live pid
  const lockFile = path.join(h, '.config', 'keyflip', 'conv-index', 'build.lock');
  const holder = _child_process.spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], { stdio: 'ignore' });
  const holderExited = new Promise((resolve) => holder.on('exit', resolve));
  fs.writeFileSync(
    lockFile,
    JSON.stringify({ pid: holder.pid, startedAt: new Date().toISOString(), token: 'cli-lock-holder' }) + '\n',
  );
  try {
    const busy = await runAsync(h, ['conv', 'index']);
    assert.strictEqual(busy.status, 0, busy.stderr);
    assert.strictEqual(
      busy.stdout.trim(),
      'another conv index run is in progress (pid ' + holder.pid + '); this one did nothing',
    );
  } finally {
    holder.kill('SIGKILL');
    await holderExited;
  }

  // Stale lock (dead pid) is taken over
  const afterStale = run(h, ['conv', 'index', '--no-embed', '--json']);
  assert.strictEqual(afterStale.status, 0, afterStale.stderr);
  assert.ok(!json(afterStale).busy);
});

test('FAB-3557 CLI: main-layer secret masking summary, conv index --rescrub, --embed-only, and conv search', async function (t) {
  const h = home();
  t.after(() => fs.rmSync(h, { recursive: true, force: true }));

  const help = run(h, ['conv', '--help']);
  assert.strictEqual(help.status, 0);
  assert.match(help.stdout + help.stderr, /--rescrub/);

  // Clean index: summary must NOT show "secret(s) masked" when 0.
  const cleanIdx = run(h, ['conv', 'index', '--no-embed']);
  assert.strictEqual(cleanIdx.status, 0, cleanIdx.stderr);
  assert.doesNotMatch(cleanIdx.stdout, /secret\(s\) masked/);

  // New conversation with a fake token in transcript -> main index masks it and prints count.
  const fakeOnIngest = 'ks' + '_' + 'IngestCliToken1234567890AbCd';
  const dir = path.join(h, '.claude', 'projects', '-work-proj');
  fs.writeFileSync(
    path.join(dir, 'sess-ingest-secret.jsonl'),
    JSON.stringify({
      type: 'user',
      timestamp: '2026-12-01T10:00:00.000Z',
      cwd: '/work/proj',
      message: { role: 'user', content: 'Configured ' + fakeOnIngest + ' for test.' },
    }) + '\n',
  );
  const maskedIdx = run(h, ['conv', 'index', '--no-embed']);
  assert.strictEqual(maskedIdx.status, 0, maskedIdx.stderr);
  assert.match(maskedIdx.stdout, /1 secret\(s\) masked/);

  // Plant fake tokens in an already-indexed main chunk and raw chunk, then embed with a local mock server.
  const fakeMain = 'hf' + '_' + 'CliRescrubMain1234567890AbCdEf';
  const fakeRaw = 'sgp' + '_' + '1122334455667788_0123456789abcdef0123456789abcdef01234567';
  fs.writeFileSync(
    path.join(dir, 'sess-planted.jsonl'),
    [
      {
        type: 'user',
        timestamp: '2026-12-01T11:00:00.000Z',
        cwd: '/work/proj',
        message: { role: 'user', content: 'Planted main marker CLI_PLANT_MAIN_SLOT' },
      },
      {
        type: 'assistant',
        timestamp: '2026-12-01T11:00:01.000Z',
        message: {
          role: 'assistant',
          content: [
            { type: 'text', text: 'Working.' },
            { type: 'tool_use', id: 'tu-cli-1', name: 'Bash', input: { command: 'echo CLI_PLANT_RAW_SLOT' } },
          ],
        },
      },
      {
        type: 'user',
        timestamp: '2026-12-01T11:00:02.000Z',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'tu-cli-1', content: 'CLI_PLANT_RAW_SLOT' }],
        },
      },
    ]
      .map((l) => JSON.stringify(l))
      .join('\n') + '\n',
  );

  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => {
      body += d;
    });
    req.on('end', () => {
      const parsed = JSON.parse(body);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ embeddings: parsed.input.map(() => new Array(8).fill(0.5)) }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const embedUrl = 'http://127.0.0.1:' + server.address().port + '/api/embed';

  const initBuild = await runAsync(h, ['conv', 'index', '--embed'], { KEYFLIP_EMBED_URL: embedUrl });
  assert.strictEqual(initBuild.status, 0, initBuild.stderr);

  const idxRoot = path.join(h, '.config', 'keyflip', 'conv-index');
  const patchPlanted = (baseDir, from, to) => {
    const cDir = path.join(baseDir, 'chunks');
    for (const f of fs.readdirSync(cDir)) {
      if (!f.endsWith('.jsonl')) continue;
      const p = path.join(cDir, f);
      const raw = fs.readFileSync(p, 'utf8');
      if (raw.includes(from)) fs.writeFileSync(p, raw.split(from).join(to), { mode: 0o600 });
    }
  };
  patchPlanted(idxRoot, 'CLI_PLANT_MAIN_SLOT', fakeMain);
  patchPlanted(path.join(idxRoot, 'raw'), 'CLI_PLANT_RAW_SLOT', fakeRaw);

  // Dry-run prints counts only and leaves planted tokens intact.
  const dry = run(h, ['conv', 'index', '--rescrub', '--dry-run', '--json']);
  assert.strictEqual(dry.status, 0, dry.stderr);
  const dryJson = json(dry);
  assert.strictEqual(dryJson.dryRun, true);
  assert.strictEqual(dryJson.filesChanged, 2);
  assert.ok(dryJson.valuesMasked >= 2);
  assert.ok(!dry.stdout.includes(fakeMain) && !dry.stderr.includes(fakeMain));
  assert.ok(!dry.stdout.includes(fakeRaw) && !dry.stderr.includes(fakeRaw));

  // Real rescrub (text output) masks both and drops vectors.
  const rescrubText = run(h, ['conv', 'index', '--rescrub']);
  assert.strictEqual(rescrubText.status, 0, rescrubText.stderr);
  assert.match(rescrubText.stdout, /Rescrub: \d+ file\(s\) scanned · 2 file\(s\) changed/);
  assert.ok(!rescrubText.stdout.includes(fakeMain) && !rescrubText.stderr.includes(fakeMain));
  assert.ok(!rescrubText.stdout.includes(fakeRaw) && !rescrubText.stderr.includes(fakeRaw));

  // Re-embed changed source via --embed-only.
  const reEmbed = await runAsync(h, ['conv', 'index', '--embed-only', '--json'], { KEYFLIP_EMBED_URL: embedUrl });
  assert.strictEqual(reEmbed.status, 0, reEmbed.stderr);
  assert.strictEqual(json(reEmbed).embedded, 1);

  // Search no longer returns the planted values in main or raw.
  const searchMain = json(run(h, ['conv', 'search', fakeMain, '--lexical', '--json']));
  assert.strictEqual(searchMain.hits.length, 0);
  const searchRaw = json(run(h, ['conv', 'search', fakeRaw, '--lexical', '--raw', '--json']));
  assert.strictEqual(searchRaw.hits.length, 0);
});

// FAB-1236: a long turn is stored in overlapping pieces, each with a copy of its question. Once the chat's own
// file is gone `conv show` must print the messages as they were, not the pieces.
test('conv show of a deleted chat prints a long answer once and whole, under the right speaker', function () {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), 'keyflip-conv-gone-'));
  const long = Array.from({ length: 400 }, (_, i) => 'sentence' + i + ' of the answer.').join(' ');
  const say = (role, content, s) => ({
    type: role,
    timestamp: '2026-01-01T10:00:0' + s + '.000Z',
    cwd: '/work/proj',
    message: { role: role, content: content },
  });
  const dir = path.join(h, '.claude', 'projects', '-work-proj');
  fs.mkdirSync(dir, { recursive: true });
  const rows = [
    say('user', 'Explain the plan.', 0),
    say('assistant', long, 1),
    say('user', 'Thanks.', 2),
    say('assistant', 'Fine.', 3),
  ];
  fs.writeFileSync(path.join(dir, 'gone.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  assert.strictEqual(run(h, ['conv', 'index', '--no-embed']).status, 0);
  const messages = () =>
    JSON.parse(run(h, ['conv', 'show', 'claude:local:gone', '--json']).stdout).conversation.messages.map((m) => [
      m.role,
      m.text,
    ]);
  const live = messages();
  assert.strictEqual(live.length, 4);
  fs.rmSync(dir, { recursive: true });
  assert.strictEqual(run(h, ['conv', 'index', '--no-embed']).status, 0, 'a run without the source keeps the row');
  assert.deepStrictEqual(messages(), live);
  assert.match(
    run(h, ['conv', 'show', 'claude:local:gone']).stdout,
    /shown from the index: the chat’s own file is gone/,
  );
});
