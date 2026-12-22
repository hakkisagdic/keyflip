// `keyflip conv why` and the session efficiency score (FAB-3375). Every test uses a temp HOME, a real git
// repository in a temp folder with fixed commit dates, and transcripts written by the test.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import _child_process from 'child_process';
import { fileURLToPath } from 'url';
import * as convwhy from '../src/convwhy.js';
import * as sessionscore from '../src/sessionscore.js';
import * as writeindex from '../src/writeindex.js';
import * as pii from '../src/pii.js';
import * as mcp from '../src/mcp.js';
import { makeCtx, homeEnv, tmpdir } from './helpers.js';

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'keyflip.js');
const at = (hhmm) => '2026-02-01T' + hhmm + ':00.000Z';

function git(cwd, args, date) {
  const env = Object.assign({}, process.env, {
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  });
  if (date) Object.assign(env, { GIT_AUTHOR_DATE: date.author || date, GIT_COMMITTER_DATE: date.commit || date });
  const r = _child_process.spawnSync('git', ['-C', cwd].concat(args), { encoding: 'utf8', env: env });
  assert.strictEqual(r.status, 0, r.stderr);
  return r.stdout.trim();
}
function commit(repo, files, message, date) {
  Object.keys(files).forEach(function (f) {
    fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true });
    fs.writeFileSync(path.join(repo, f), files[f]);
  });
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', message], date);
  return git(repo, ['rev-parse', 'HEAD']);
}
function setup() {
  const ctx = makeCtx({ home: fs.realpathSync(tmpdir()) });
  const repo = path.join(ctx.home, 'work', 'proj');
  fs.mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-q', '-b', 'main']);
  return { ctx: ctx, repo: repo };
}
function write(ts, file, content, extra) {
  return Object.assign(
    {
      type: 'assistant',
      timestamp: ts,
      cwd: path.dirname(file),
      message: {
        id: 'm' + ts,
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 't' + ts + file, name: 'Write', input: { file_path: file, content: content } },
        ],
      },
    },
    extra || {},
  );
}
function transcript(ctx, session, records, sub) {
  const dir = path.join(ctx.claudeDir, 'projects', '-work-proj');
  const file = sub ? path.join(dir, session, 'subagents', sub + '.jsonl') : path.join(dir, session + '.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, records.map((r) => JSON.stringify(r)).join('\n') + '\n');
  return file;
}
function why(s, target, opts) {
  writeindex.build(s.ctx, { enabled: true });
  return convwhy.why(s.ctx, target, Object.assign({ cwd: s.repo }, opts || {}));
}
const ids = (r) => r.conversations.map((c) => c.session);

test('a commit is explained by the sessions that wrote its files since their previous commit', function () {
  const s = setup();
  const a = path.join(s.repo, 'src', 'a.js');
  const b = path.join(s.repo, 'src', 'b.js');
  commit(s.repo, { 'src/a.js': '1\n' }, 'first', at('10:00'));
  const second = commit(s.repo, { 'src/a.js': '2\n', 'src/b.js': '1\n', 'hand.txt': 'x' }, 'second', at('12:00'));
  commit(s.repo, { 'src/a.js': '3\n' }, 'third', at('14:00'));
  transcript(s.ctx, 'sess-old', [write(at('09:30'), a, '1\n')]);
  transcript(s.ctx, 'sess-two', [write(at('11:00'), a, '2\n'), write(at('11:10'), b, '1\n')]);
  transcript(s.ctx, 'sess-two', [write(at('11:20'), b, '1\n')], 'agent-1');
  transcript(s.ctx, 'sess-new', [write(at('13:00'), a, '3\n')]);

  const r = why(s, second);
  assert.strictEqual(r.kind, 'commit');
  assert.strictEqual(r.commit, second);
  assert.strictEqual(r.subject, 'second');
  assert.deepStrictEqual(ids(r), ['sess-two'], 'not the session of the commit before, not the one after');
  assert.strictEqual(r.conversations[0].confidence, 'high');
  assert.strictEqual(r.conversations[0].writes, 3);
  assert.strictEqual(r.conversations[0].subagentWrites, 1);
  assert.deepStrictEqual(r.conversations[0].files, [
    { path: 'src/a.js', writes: 1 },
    { path: 'src/b.js', writes: 2 },
  ]);
  assert.deepStrictEqual(r.unexplained, ['hand.txt']);
  assert.deepStrictEqual(ids(why(s, 'HEAD~2')), ['sess-old'], 'the first commit has no parent');
  assert.deepStrictEqual(ids(why(s, 'HEAD')), ['sess-new']);
});

test('a rebased commit keeps its writes; an amend and an unknown folder are only low confidence', function () {
  const s = setup();
  const a = path.join(s.repo, 'src', 'a.js');
  commit(s.repo, { 'src/a.js': '1\n' }, 'one', { author: at('10:00'), commit: at('18:00') });
  commit(s.repo, { 'src/a.js': '2\n' }, 'two', { author: at('12:00'), commit: at('18:00') });
  transcript(s.ctx, 'sess-one', [write(at('09:00'), a, '1\n')]);
  transcript(s.ctx, 'sess-two', [write(at('11:00'), a, '2\n')]);
  transcript(s.ctx, 'sess-amend', [write(at('13:00'), a, '2\n')]);
  transcript(s.ctx, 'sess-gone', [write(at('11:30'), path.join(s.ctx.home, 'wt', 'src', 'a.js'), '2\n')]);
  const r = why(s, 'HEAD');
  assert.deepStrictEqual(
    r.conversations.map((c) => [c.session, c.confidence]),
    [
      ['sess-two', 'high'],
      ['sess-amend', 'low'],
      ['sess-gone', 'low'],
    ],
  );
});

test('writes in a git worktree count for the commit made there', function () {
  const s = setup();
  commit(s.repo, { 'a.js': '1\n' }, 'one', at('10:00'));
  const wt = path.join(s.ctx.home, 'work', 'wt');
  git(s.repo, ['worktree', 'add', '-q', wt, '-b', 'side']);
  const sha = commit(wt, { 'a.js': '2\n' }, 'side', at('12:00'));
  transcript(s.ctx, 'sess-wt', [write(at('11:00'), path.join(wt, 'a.js'), '2\n')]);
  const r = why(s, sha);
  assert.deepStrictEqual(ids(r), ['sess-wt']);
  assert.strictEqual(r.conversations[0].confidence, 'high');
});

test('a file is explained by every session that wrote it, from a subfolder too, and wins over a branch name', function () {
  const s = setup();
  const f = path.join(s.repo, 'src', 'side');
  commit(s.repo, { 'src/side': '1\n' }, 'one', at('10:00'));
  git(s.repo, ['branch', 'side']);
  transcript(s.ctx, 'sess-1', [write(at('09:00'), f, '1\n')]);
  transcript(s.ctx, 'sess-2', [write(at('11:00'), f, '2\n')]);
  const r = why(s, 'side', { cwd: path.join(s.repo, 'src') });
  assert.strictEqual(r.kind, 'file');
  assert.deepStrictEqual(ids(r), ['sess-2', 'sess-1'], 'the last writer first');
  assert.strictEqual(r.path, '~/work/proj/src/side');
  assert.strictEqual(why(s, 'side', { cwd: path.join(s.repo, 'src'), limit: 1 }).conversations.length, 1);
});

test('no home path, account name or e-mail leaves the answer', function () {
  const s = setup();
  const f = path.join(s.repo, 'a.js');
  commit(s.repo, { 'a.js': '1\n' }, 'ask someone@example.com about ' + s.ctx.home + '/x', at('10:00'));
  transcript(s.ctx, 'sess-1', [write(at('09:00'), f, '1\n')]);
  const r = why(s, 'HEAD', { score: true });
  assert.strictEqual(r.subject, 'ask [REDACTED:email] about ~/x');
  assert.ok(JSON.stringify(r).indexOf(s.ctx.home) === -1, JSON.stringify(r));
  assert.throws(
    function () {
      why(s, path.join(s.repo, 'never.js'));
    },
    function (e) {
      return /no recorded write/.test(e.message) && e.message.indexOf(s.ctx.home) === -1;
    },
  );
});

test('maskPaths hides the own home and the names of other accounts, and leaves the rest', function () {
  const m = (t) => pii.maskPaths(t, '/Users/me');
  assert.strictEqual(m('/Users/me/a and /Users/me'), '~/a and ~');
  assert.strictEqual(m('/Users/meg/a'), '/Users/[USER]/a');
  assert.strictEqual(m('see "/home/bob/x"'), 'see "/home/[USER]/x"');
  assert.strictEqual(m('C:\\Users\\bob\\x'), 'C:\\Users\\[USER]\\x');
  assert.strictEqual(m('/Users/Shared/x src/home/index.js /opt/x'), '/Users/Shared/x src/home/index.js /opt/x');
});

test('an option is never read as a commit, and without a store the answer says how to build one', function () {
  const s = setup();
  assert.throws(() => convwhy.why(s.ctx, 'HEAD', { cwd: s.repo }), /conv index --writes/);
  transcript(s.ctx, 'x', [write(at('09:00'), path.join(s.repo, 'a.js'), '1\n')]);
  assert.throws(() => why(s, '--output=x'), /no recorded write/);
  assert.throws(() => why(s, ' '), /needs a file or a commit/);
});

// ---- the score ----

function answer(id, block, usage) {
  return {
    type: 'assistant',
    timestamp: at('09:00'),
    cwd: '/w',
    message: { id: id, role: 'assistant', content: [block], usage: usage },
  };
}
const result = (isError) => ({
  type: 'user',
  timestamp: at('09:01'),
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', is_error: isError }] },
});

test('the score weighs failed calls, the cache share and lines per output token, counting an answer once', function () {
  const ctx = makeCtx();
  const usage = {
    input_tokens: 100,
    cache_creation_input_tokens: 100,
    cache_read_input_tokens: 800,
    output_tokens: 1000,
  };
  const body = Array.from({ length: 25 }, (_, i) => 'l' + i).join('\n') + '\n';
  const file = transcript(ctx, 's', [
    answer('m1', { type: 'text', text: 'hi' }, usage),
    answer('m1', { type: 'tool_use', id: 't1', name: 'Write', input: { file_path: '/w/a', content: body } }, usage),
    result(false),
    answer('m2', { type: 'tool_use', id: 't2', name: 'Read', input: {} }, { output_tokens: 0 }),
    result(true),
  ]);
  const s = sessionscore.scoreFile(file, ctx.home);
  assert.deepStrictEqual(s.counts, {
    toolCalls: 2,
    failedCalls: 1,
    promptTokens: 1000,
    cachedTokens: 800,
    outputTokens: 1000,
    linesWritten: 25,
    writes: 1,
  });
  assert.deepStrictEqual(s.parts, { tools: 0.5, cache: 0.8, output: 0.5 });
  assert.strictEqual(s.score, 59); // 100 * (0.4*0.5 + 0.3*0.8 + 0.3*0.5)
});

test('a part that cannot be measured drops out; with none the score is null', function () {
  const none = { toolCalls: 0, failedCalls: 0, promptTokens: 0, cachedTokens: 0, outputTokens: 0, linesWritten: 0 };
  assert.strictEqual(sessionscore.scoreOf(Object.assign({ writes: 0 }, none)).score, null);
  const review = Object.assign({}, none, { writes: 0, toolCalls: 4, failedCalls: 1, outputTokens: 900 });
  assert.strictEqual(sessionscore.scoreOf(review).score, 75, 'a session that wrote no file is not judged on lines');
});

test('CLI and MCP give the same answer, and the MCP tool is read-only', async function () {
  const s = setup();
  const f = path.join(s.repo, 'a.js');
  const sha = commit(s.repo, { 'a.js': '1\n' }, 'one', at('10:00'));
  transcript(s.ctx, 'sess-cli', [
    { type: 'user', timestamp: at('08:59'), message: { role: 'user', content: 'write a' } },
    write(at('09:00'), f, '1\n'),
  ]);
  const cli = function (args) {
    return _child_process.spawnSync(process.execPath, [BIN].concat(args), {
      encoding: 'utf8',
      cwd: s.repo,
      env: Object.assign(homeEnv(s.ctx.home), { KEYFLIP_VCS: 'off' }),
    });
  };
  const missing = cli(['conv', 'why', 'HEAD']);
  assert.strictEqual(missing.status, 1);
  assert.match(missing.stderr, /conv index --writes/);
  assert.strictEqual(cli(['conv', 'index', '--writes', '--no-embed']).status, 0);
  const j = cli(['conv', 'why', 'HEAD', '--score', '--json']);
  assert.strictEqual(j.status, 0, j.stderr);
  const fromCli = JSON.parse(j.stdout.trim().split('\n').pop());
  assert.strictEqual(fromCli.commit, sha);
  assert.strictEqual(fromCli.conversations[0].title, 'write a');
  assert.strictEqual(fromCli.conversations[0].efficiency.counts.writes, 1);

  const tool = mcp.TOOLS.find((t) => t.name === 'keyflip_conv_why');
  assert.strictEqual(tool.annotations.readOnlyHint, true);
  const fromMcp = await tool.run(s.ctx, { target: 'HEAD', cwd: s.repo, score: true });
  delete fromCli.schemaVersion; // the CLI's own envelope
  assert.deepStrictEqual(JSON.parse(JSON.stringify(fromMcp)), fromCli);

  const text = cli(['conv', 'why', 'a.js']);
  assert.match(text.stdout, /~\/work\/proj\/a\.js/);
  const score = cli(['conv', 'score', 'sess-cli']);
  assert.strictEqual(score.status, 0, score.stderr);
  assert.match(score.stdout, /score 100\/100 \(tools 1\)/);
});
