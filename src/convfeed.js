// `keyflip conv feed`: the recent conversations of every app as JSON lines, for another program to read, such as
// sleepytoken looking for topics that were raised and never finished (FAB-5841).
//
// One line per conversation, newest first:
//   { id, app, surface, title, cwd, path, updatedAt, userTurns, whole, prompts:[{ ts, text }], last:{ ts, text }|null }
// `prompts` holds what the person wrote, without the turns a host app or another agent put into the user's role;
// `last` is the last answer. A long prompt is cut, and of a long conversation only the newest prompts are given, unless
// `whole` is asked for: then every prompt is there from its first to its last character, and the row says so. It says
// `whole: false` when the reader itself had to cut (a message over its limit, a conversation or a line too long), or when
// lines of the file are damaged: `torn` says how many. Text is masked like `conv show`. A conversation removed with
// `conv forget` stays out.
//
// With `whole` nothing is left out in silence: the last line is { feed: { … } }, how many conversations were not given
// and why. A reader that does not see that line did not get everything.
//
// Reads the live sources, so it needs no index. When there is one, its message counts save opening the runs that
// `minTurns` would drop anyway, which in an automated setup are most of them.
import fs from 'fs';
import * as conversations from './conversations.js';
import * as convindex from './convindex.js';
import * as convforget from './convforget.js';
import * as convmask from './convmask.js';
import * as convmine from './convmine.js';

// A message this long was cut by the reader. A little less counts too: the reminders of a host app go after the cut.
const CUT_CHARS = conversations.MAX_MESSAGE_CHARS * 0.9;

const HEAD_BYTES = 64 * 1024;
const PROMPT_CHARS = 2000;
const PROMPTS_MAX = 200;
// A run that a program started: Claude Code's SDK / `claude -p`, and `codex exec`. A cloud chat says it itself.
const SCRIPTED = /"entrypoint"\s*:\s*"sdk|"originator"\s*:\s*"codex_exec"|"source"\s*:\s*"exec"/;

function clip(text) {
  const s = String(text || '').trim();
  return s.length > PROMPT_CHARS ? s.slice(0, PROMPT_CHARS).trimEnd() + ' …' : s;
}

function startedByProgram(src) {
  if (src.kind === 'cloud-chat') return !!src.program;
  if (src.kind !== 'claude-local' && src.kind !== 'codex-rollout') return false;
  if (!/\.jsonl$/i.test(src.path)) return false;
  let fd = -1;
  try {
    fd = fs.openSync(src.path, 'r');
    const buf = Buffer.alloc(HEAD_BYTES);
    return SCRIPTED.test(buf.toString('utf8', 0, fs.readSync(fd, buf, 0, HEAD_BYTES, 0)));
  } catch {
    return false;
  } finally {
    if (fd !== -1) fs.closeSync(fd);
  }
}

function rowOf(conv, asked, torn) {
  const whole = !!asked;
  let cut = !!torn || !!conv.capped || !!(conv.warnings && conv.warnings.length);
  const prompts = [];
  let last = null;
  conv.messages.forEach((m) => {
    if (m.role === 'assistant') {
      if (m.text) last = { ts: m.ts || null, text: clip(m.text) };
      return;
    }
    if (String(m.text || '').length >= CUT_CHARS) cut = true;
    const text = convmine.typedText(m.text);
    if (text) prompts.push({ ts: m.ts || null, text: whole ? text : clip(text) });
  });
  const row = {
    id: conv.id,
    app: conv.app,
    surface: conv.surface,
    title: conv.title,
    cwd: conv.cwd,
    path: conv.source.path,
    updatedAt: conv.updatedAt,
    userTurns: prompts.length,
    whole: whole && !cut,
    // The first prompt names the topic and the newest ones say where it stands.
    prompts: !whole && prompts.length > PROMPTS_MAX ? [prompts[0]].concat(prompts.slice(1 - PROMPTS_MAX)) : prompts,
    last: last,
  };
  if (whole) row.torn = torn;
  return row;
}

// The conversations that only the index still has: the tool that held them removed the file.
function goneOf(opts, indexed, found) {
  const here = new Set(found.map((s) => conversations.sourceKey(s)));
  let n = 0;
  indexed.forEach((row, key) => {
    if (here.has(key) || row.surface === 'subagent') return;
    if (opts.apps && opts.apps.length && opts.apps.indexOf(row.app) === -1) return;
    if (!fs.existsSync(row.path)) n++;
  });
  return n;
}

// A file that cannot be read to its end is counted as unreadable where it is loaded.
function tornOf(ctx, src) {
  try {
    return conversations.tornLines(ctx, src, {});
  } catch {
    return 0;
  }
}

// Calls `onRow` per conversation and returns { rows, scripted, short, unreadable, left }: how many were given, how
// many were left out as program runs and as shorter than `minTurns`, how many could not be read, and how many
// newer than `sinceMs` were never looked at because `limit` was reached. With `whole` also: how many hold nothing that a
// person typed (`empty`, not in `short`), were removed with `conv forget`, are from before `sinceMs`, are held in
// another folder than `cwd`, or are of sub-agents; how many are in the index only, since their file is gone; how
// many stores or folders could not be read, or only in part; and how many lines of the files were damaged (`torn`), those
// of a conversation that held nothing else among them.
function feed(ctx, opts, onRow) {
  const minTurns = opts.minTurns || 1;
  const meta = convindex.readMeta(ctx);
  const counted = new Map();
  Object.values((meta && meta.sources) || {}).forEach((r) => {
    if (r.counts) counted.set(conversations.sourceKey(r), r);
  });
  const forgotten = convindex.forgottenKeysOf(ctx);
  const found = conversations.discover(
    ctx,
    opts.whole
      ? { apps: opts.apps, sourceBudget: Infinity, perAppBudget: Infinity }
      : { apps: opts.apps, excludeSubagents: !opts.subagents },
  );
  const wanted = found.filter((s) => opts.subagents || s.surface !== 'subagent');
  const all = wanted.filter((s) => !opts.sinceMs || s.mtimeMs >= opts.sinceMs);
  const out = { rows: 0, scripted: 0, short: 0, unreadable: 0, left: 0 };
  if (opts.whole)
    Object.assign(out, {
      empty: 0,
      forgotten: 0,
      elsewhere: 0,
      older: wanted.length - all.length,
      subagents: found.length - wanted.length,
      gone: goneOf(opts, counted, found),
      stores: found.storeIssues.length + found.storeWarnings.length,
      torn: 0,
    });
  const few = (turns) => (opts.whole && !turns ? out.empty++ : out.short++);
  for (let i = 0; i < all.length; i++) {
    if (out.rows >= opts.limit) {
      out.left = all.length - i;
      break;
    }
    const src = all[i];
    const known = counted.get(conversations.sourceKey(src));
    if (known && known.mtimeMs === src.mtimeMs && known.counts.user < minTurns) {
      if (opts.whole) out.torn += tornOf(ctx, src);
      few(known.counts.user);
      continue;
    }
    if (!opts.scripted && startedByProgram(src)) {
      out.scripted++;
      continue;
    }
    let conv;
    let torn = 0;
    try {
      conv = conversations.load(ctx, src, {});
      if (opts.whole) torn = tornOf(ctx, src);
    } catch {
      out.unreadable++;
      continue;
    }
    if (!convforget.withoutForgotten(ctx, forgotten, [conv], (c) => c.id, meta).length) {
      if (opts.whole) out.forgotten++;
      continue;
    }
    if (
      opts.cwd &&
      String(conv.cwd || '')
        .toLowerCase()
        .indexOf(String(opts.cwd).toLowerCase()) === -1
    ) {
      if (opts.whole) out.elsewhere++;
      continue;
    }
    if (opts.whole) out.torn += torn;
    const row = rowOf(convmask.maskConversation(conv).conv, opts.whole, torn);
    if (row.userTurns < minTurns) {
      few(row.userTurns);
      continue;
    }
    out.rows++;
    onRow(row);
  }
  return out;
}

export { feed };
