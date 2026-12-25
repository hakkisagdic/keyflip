// Read side of the write-input store (slice D1, src/writeindex.js): search what agents wrote to
// files, list the paths, and rebuild a file as of a moment by replaying the recorded events.
// Read-only: nothing here writes into the store, and nothing here reads a transcript. Every text
// that leaves this module is masked once more on the way out (defence in depth: the store is
// already masked, but an older or hand-edited blob must never leak a secret through a hit).
import path from 'path';
import * as writeindex from './writeindex.js';
import * as secretscan from './secretscan.js';
import * as convindex from './convindex.js';

const MAX_EXCERPT = 400;
// Characters one search masks for a remote client (some 2 s); nobody else is served meanwhile.
const MAX_MASKED = 5000000;
const ELLIPSIS = '…';
const NOT_REPLAYABLE = {
  sed: '`sed -i` edit',
  python: 'python write',
  node: 'node/bun/deno write',
  redirect: 'shell redirect of a command output',
  'append-cmd': 'shell append of a command output',
  tee: 'tee of a command output',
  'notebook-edit': 'notebook cell edit',
};

function maskForOutput(text) {
  const lined = secretscan.redactLines(String(text == null ? '' : text));
  const shaped = secretscan.redactShapes(lined.text);
  return Object.assign({}, shaped, { count: (lined.count || 0) + (shaped.count || 0) });
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// At most MAX_EXCERPT characters (ellipses included) around the first hit, whitespace collapsed
// to single spaces so a hit is always one line.
function excerptAround(text, index, matchLen) {
  const src = String(text == null ? '' : text);
  const budget = MAX_EXCERPT - 2;
  let start = 0;
  if (src.length > budget) {
    start = Math.max(0, index - Math.floor((budget - Math.min(matchLen, budget)) / 2));
    if (start + budget > src.length) start = src.length - budget;
  }
  const end = Math.min(src.length, start + budget);
  // control characters (ESC sequences and the like) never reach the terminal
  let out = src
    .slice(start, end)
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '?')
    .replace(/\s+/g, ' ')
    .trim();
  if (start > 0) out = ELLIPSIS + out;
  if (end < src.length) out = out + ELLIPSIS;
  return out.length > MAX_EXCERPT ? out.slice(0, MAX_EXCERPT) : out;
}

function toMs(value) {
  if (value == null || value === '') return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  const t = Date.parse(String(value));
  return Number.isNaN(t) ? null : t;
}

// `--since` accepts the same forms as `conv list`: 7d, 12h or an ISO date.
function parseSince(value) {
  if (value == null || value === '') return { ok: true, ms: null };
  const ms = convindex.parseSince(value);
  if (ms == null) return { ok: false, error: "unknown since '" + value + "' (use 7d, 12h or an ISO date)" };
  return { ok: true, ms: ms };
}

// ---- store state ----------------------------------------------------------------------------

const NO_STORE =
  'no write index yet — run `keyflip conv index --writes` (or `keyflip config set conv.writes.enabled true`) first';

function storeExists(ctx) {
  return writeindex.status(ctx).exists;
}

// One-line summary of what an event did ("wrote 120 lines to <path>").
function summarize(ev) {
  const where = ev.path;
  const n = ev.lines || 0;
  const lines = n + ' line' + (n === 1 ? '' : 's');
  switch (ev.kind) {
    case 'write':
      return 'wrote ' + lines + ' to ' + where;
    case 'append':
      return 'appended ' + lines + ' to ' + where;
    case 'edit':
      return 'edited ' + where + ' (' + lines + ' new)';
    case 'multiedit':
      return 'edited ' + where + ' with ' + ((ev.edits && ev.edits.length) || 0) + ' replacements';
    case 'notebook-edit':
      return 'edited notebook ' + where;
    default:
      return (NOT_REPLAYABLE[ev.kind] ? 'changed ' : 'wrote ') + where + ' via ' + (ev.kind || ev.tool);
  }
}

function blobHashes(ev) {
  const out = [];
  if (Array.isArray(ev.edits) && ev.edits.length) {
    for (const ed of ev.edits) {
      if (ed.blob) out.push({ field: 'body', hash: ed.blob });
      if (ed.oldBlob) out.push({ field: 'old', hash: ed.oldBlob });
    }
  } else {
    if (ev.blob) out.push({ field: 'body', hash: ev.blob });
    if (ev.oldBlob) out.push({ field: 'old', hash: ev.oldBlob });
  }
  return out;
}

function eventRow(ev) {
  return {
    id: ev.id,
    ts: ev.ts || null,
    path: ev.path,
    session: ev.session || null,
    subagent: Boolean(ev.subagent),
    agent: ev.agent || null,
    tool: ev.tool,
    kind: ev.kind,
    lines: ev.lines || 0,
    bytes: typeof ev.rawBytes === 'number' ? ev.rawBytes : ev.bytes || 0,
    replayable: Boolean(ev.replayable),
    redacted: ev.redacted || 0,
    truncated: Boolean(ev.truncated),
    secretFile: Boolean(ev.secretFile),
  };
}

// ---- search ---------------------------------------------------------------------------------

/**
 * Search the masked event bodies and one-line summaries of the write store.
 * @param {object} ctx
 * @param {string} query
 * @param {{path?: string, sinceMs?: number|null, limit?: number, maskText?: (s: string) => string, maskPath?: (s: string) => string}} [opts]
 *   maskText, maskPath: what `query` and `path` look at instead of the text itself, and what the excerpt is cut out of (a
 *   remote client must not search what it is not shown). The result then says `partial` when MAX_MASKED ended the search.
 *   Every text is masked first, whatever it holds: neither the work nor `partial` may tell that a masked value matched.
 */
function search(ctx, query, opts) {
  opts = opts || {};
  const q = String(query == null ? '' : query);
  if (!q.trim()) throw new Error('search needs a non-empty query');
  if (!storeExists(ctx)) throw new Error(NO_STORE);
  const re = new RegExp(escapeRegExp(q), 'i');
  const pathFrag = opts.path ? String(opts.path).toLowerCase() : null;
  const sinceMs = opts.sinceMs == null ? null : Number(opts.sinceMs);
  const limit = Math.max(1, Math.min(500, Number(opts.limit) || 20));
  const blobCache = new Map();
  const maskedCache = new Map();
  const hits = [];
  let scanned = 0;
  let maskable = opts._maxMasked || MAX_MASKED; // a test's own limit
  let partial = false; // a text was left out

  // Where `text`, as it is shown, holds the query: { text, index, len }, or null.
  function matchIn(text, hash) {
    let shown = text;
    if (opts.maskText) {
      shown = maskedCache.get(hash);
      if (shown === undefined) {
        if (maskable <= 0) {
          partial = true;
          return null;
        }
        maskable -= text.length;
        shown = opts.maskText(text);
        if (hash && maskedCache.size < 256) maskedCache.set(hash, shown);
      }
    }
    const m = re.exec(shown);
    return m ? { text: shown, index: m.index, len: m[0].length } : null;
  }

  function blobText(hash) {
    if (blobCache.has(hash)) return blobCache.get(hash);
    const raw = writeindex.readBlob(ctx, hash);
    const text = raw == null ? null : maskForOutput(raw).text;
    // Bodies are at most 64 KiB, but a long scan must not grow without bound.
    if (blobCache.size < 256) blobCache.set(hash, text);
    return text;
  }

  for (const row of writeindex.listPaths(ctx)) {
    if (partial) break;
    if (pathFrag && !holdsPath(row.path, pathFrag, opts.maskPath)) continue;
    for (const ev of writeindex.readEvents(ctx, row.path)) {
      if (partial) break;
      if (sinceMs != null) {
        const t = toMs(ev.ts);
        if (t == null || t < sinceMs) continue;
      }
      scanned++;
      let found = null;
      for (const b of blobHashes(ev)) {
        const text = blobText(b.hash);
        if (text == null) continue;
        const m = matchIn(text, b.hash);
        if (m) {
          found = Object.assign({ field: b.field }, m);
          break;
        }
      }
      if (!found) {
        const m = matchIn(maskForOutput(summarize(ev)).text);
        if (m) found = Object.assign({ field: 'summary' }, m);
      }
      if (!found) continue;
      hits.push({
        path: ev.path,
        ts: ev.ts || null,
        session: ev.session || null,
        subagent: Boolean(ev.subagent),
        agent: ev.agent || null,
        tool: ev.tool,
        kind: ev.kind,
        field: found.field,
        excerpt: excerptAround(found.text, found.index, found.len),
      });
    }
  }
  hits.sort(function (a, b) {
    const ta = a.ts || '';
    const tb = b.ts || '';
    return ta < tb ? 1 : ta > tb ? -1 : 0;
  });
  const out = { total: hits.length, scanned: scanned, hits: hits.slice(0, limit) };
  if (partial) out.partial = true;
  return out;
}

// ---- paths ----------------------------------------------------------------------------------

// Does a path hold this fragment (lower case)? With `maskPath`, the path as it is shown.
function holdsPath(p, frag, maskPath) {
  return (maskPath ? maskPath(p) : p).toLowerCase().indexOf(frag) !== -1;
}

// opts: { path, maskPath } as in search().
function paths(ctx, opts) {
  opts = opts || {};
  if (!storeExists(ctx)) throw new Error(NO_STORE);
  const frag = opts.path ? String(opts.path).toLowerCase() : null;
  const rows = writeindex.listPaths(ctx).filter(function (r) {
    return !frag || holdsPath(r.path, frag, opts.maskPath);
  });
  return rows;
}

// ---- file recovery --------------------------------------------------------------------------

// Exact path, then relative to the current directory, then the store's own suffix/fragment match.
function resolvePath(ctx, query, cwd) {
  const q = String(query == null ? '' : query).trim();
  if (!q) return { error: 'a file path is required' };
  if (!storeExists(ctx)) return { error: NO_STORE };
  const rows = writeindex.listPaths(ctx);
  const byPath = new Map(rows.map((r) => [r.path, r]));
  const candidates = [q, path.normalize(q)];
  if (!path.isAbsolute(q)) candidates.push(path.resolve(cwd || process.cwd(), q));
  for (const c of candidates) if (byPath.has(c)) return { row: byPath.get(c) };
  const hit = writeindex.resolveTargetKey(ctx, q);
  if (hit) return { row: hit };
  const low = q.toLowerCase();
  const near = rows.filter((r) => r.path.toLowerCase().includes(low) || r.path.endsWith('/' + q));
  if (near.length > 1) {
    return {
      error:
        q +
        ' matches ' +
        near.length +
        ' recorded paths — give more of the path:\n  ' +
        near
          .slice(0, 10)
          .map((r) => r.path)
          .join('\n  ') +
        (near.length > 10 ? '\n  …' : ''),
    };
  }
  return { error: 'no recorded write for ' + q + ' (see `keyflip conv writes paths`)' };
}

function eventsUpTo(events, atMs) {
  if (atMs == null) return { used: events, undated: 0 };
  const used = [];
  let undated = 0;
  for (const ev of events) {
    const t = toMs(ev.ts);
    if (t == null) {
      undated++;
      continue;
    }
    if (t <= atMs) used.push(ev);
  }
  return { used: used, undated: undated };
}

function applyEdit(content, oldStr, newStr, replaceAll) {
  if (oldStr === '') return { ok: false };
  const first = content.indexOf(oldStr);
  if (first === -1) return { ok: false };
  if (replaceAll) return { ok: true, content: content.split(oldStr).join(newStr) };
  return { ok: true, content: content.slice(0, first) + newStr + content.slice(first + oldStr.length) };
}

/**
 * History of every recorded write of one path, in time order.
 */
function history(ctx, query, opts) {
  opts = opts || {};
  const r = resolvePath(ctx, query, opts.cwd);
  if (r.error) return { error: r.error };
  const atMs = toMs(opts.at);
  if (opts.at != null && opts.at !== '' && atMs == null) {
    return { error: "unknown --at '" + opts.at + "' (use an ISO time)" };
  }
  const all = writeindex.readEvents(ctx, r.row.path);
  const sel = eventsUpTo(all, atMs);
  return {
    path: r.row.path,
    at: opts.at || null,
    total: all.length,
    events: sel.used.map(eventRow),
  };
}

/**
 * Rebuild a file as of `opts.at` (default: the latest event) by replaying recorded events.
 * confidence is `full` only when the chain starts at a Write and every step applied unmasked;
 * anything else is `partial` with the reasons.
 */
function recover(ctx, query, opts) {
  opts = opts || {};
  const r = resolvePath(ctx, query, opts.cwd);
  if (r.error) return { error: r.error };
  let atMs = null;
  if (opts.at != null && opts.at !== '') {
    atMs = toMs(opts.at);
    if (atMs == null) return { error: "unknown --at '" + opts.at + "' (use an ISO time)" };
  }
  const all = writeindex.readEvents(ctx, r.row.path);
  const sel = eventsUpTo(all, atMs);
  if (!sel.used.length) {
    return {
      error:
        'no recorded write of ' +
        r.row.path +
        (atMs != null ? ' at or before ' + new Date(atMs).toISOString() : '') +
        (sel.undated ? ' (' + sel.undated + ' undated event(s) cannot be placed in time)' : ''),
    };
  }

  let reasons = [];
  let notReplayable = [];
  let content = null;
  let startedAtWrite = false;
  let applied = 0;
  let superseded = 0;
  let chainEvents = 0;
  const tag = (ev) => (ev.ts || 'undated') + (ev.session ? ' ' + String(ev.session).slice(0, 8) : '');

  // A Write replaces the whole file, so whatever came before it no longer matters.
  function restartAt(text) {
    superseded += chainEvents;
    chainEvents = 0;
    applied = 0;
    reasons = [];
    notReplayable = [];
    content = text;
    startedAtWrite = true;
  }
  function blobOrNull(hash) {
    return hash ? writeindex.readBlob(ctx, hash) : null;
  }
  // The store does not keep whether a heredoc delimiter was quoted: an unquoted one is expanded by the shell
  // ($VAR, $(cmd), backticks), so the recorded text may differ from what reached the disk.
  function noteShellExpansion(ev, body) {
    if (ev.tool === 'Bash' && body != null && /[$`]/.test(body)) {
      reasons.push('unquoted heredoc may have been expanded by the shell in the write at ' + tag(ev));
    }
  }
  function noteBody(ev) {
    if (ev.redacted > 0) reasons.push('masked ' + ev.redacted + ' secret(s) in the write at ' + tag(ev));
    if (ev.truncated) reasons.push('body cut at the 64 KiB store cap in the write at ' + tag(ev));
  }

  for (const ev of sel.used) {
    if (ev.secretFile) {
      reasons.push('secret file: its body is never stored (' + tag(ev) + ')');
      notReplayable.push({ ts: ev.ts || null, tool: ev.tool, kind: ev.kind, why: 'secret file body not stored' });
      chainEvents++;
      continue;
    }
    if (!ev.replayable) {
      notReplayable.push({
        ts: ev.ts || null,
        session: ev.session || null,
        tool: ev.tool,
        kind: ev.kind,
        why: 'not replayable: ' + (NOT_REPLAYABLE[ev.kind] || ev.kind),
      });
      chainEvents++;
      continue;
    }
    if (ev.kind === 'write') {
      const body = blobOrNull(ev.blob);
      if (body == null) {
        reasons.push('the body of the write at ' + tag(ev) + ' is missing from the store');
        chainEvents++;
        continue;
      }
      restartAt(body);
      chainEvents = 1;
      applied = 1;
      noteBody(ev);
      noteShellExpansion(ev, body);
    } else if (ev.kind === 'append') {
      chainEvents++;
      const body = blobOrNull(ev.blob);
      if (body == null) {
        reasons.push('the body of the append at ' + tag(ev) + ' is missing from the store');
        continue;
      }
      if (content === null) {
        content = '';
        reasons.push('the chain starts at an append: earlier content of the file is unknown (' + tag(ev) + ')');
      }
      content += body;
      applied++;
      noteBody(ev);
      noteShellExpansion(ev, body);
    } else if (ev.kind === 'edit' || ev.kind === 'multiedit') {
      const steps =
        ev.kind === 'edit'
          ? [{ oldBlob: ev.oldBlob, blob: ev.blob, replaceAll: ev.replaceAll }]
          : Array.isArray(ev.edits)
            ? ev.edits
            : [];
      let okAll = steps.length > 0;
      let created = false;
      for (const st of steps) {
        const oldStr = blobOrNull(st.oldBlob);
        const newStr = blobOrNull(st.blob);
        if (oldStr == null || newStr == null) {
          reasons.push('an edit at ' + tag(ev) + ' is missing from the store');
          okAll = false;
          continue;
        }
        if (content === null) {
          if (oldStr === '') {
            restartAt(newStr); // an Edit with an empty old string creates the file
            created = true;
            continue;
          }
          reasons.push('edit at ' + tag(ev) + ' has no recorded Write before it: the base text is unknown');
          okAll = false;
          continue;
        }
        const res = applyEdit(content, oldStr, newStr, Boolean(st.replaceAll));
        if (!res.ok) {
          reasons.push('gap: the old text of the edit at ' + tag(ev) + ' was not found, so that change is missing');
          okAll = false;
          continue;
        }
        content = res.content;
      }
      chainEvents = created ? 1 : chainEvents + 1;
      if (okAll) applied++;
      noteBody(ev);
    }
  }

  if (sel.undated) reasons.push(sel.undated + ' undated event(s) skipped (cannot be placed before --at)');
  const eventsInfo = { applied: applied, total: sel.used.length, superseded: superseded };
  if (content === null) {
    return {
      path: r.row.path,
      at: atMs != null ? new Date(atMs).toISOString() : null,
      confidence: 'partial',
      reasons: reasons.concat(['no replayable write: nothing to rebuild']),
      notReplayable: notReplayable,
      events: eventsInfo,
      content: null,
      lines: 0,
      bytes: 0,
    };
  }
  if (!startedAtWrite) reasons.push('the chain does not start at a Write');
  if (notReplayable.length) {
    reasons.push(
      notReplayable.length + ' write(s) cannot be replayed (listed under notReplayable); the file may differ',
    );
  }
  const masked = maskForOutput(content);
  if (masked.count > 0) reasons.push('masked ' + masked.count + ' more secret(s) while printing');
  const text = masked.text;
  const full = startedAtWrite && reasons.length === 0 && applied === chainEvents;
  const lines = text === '' ? 0 : text.split('\n').length - (text.endsWith('\n') ? 1 : 0);
  return {
    path: r.row.path,
    at: atMs != null ? new Date(atMs).toISOString() : null,
    confidence: full ? 'full' : 'partial',
    reasons: reasons,
    notReplayable: notReplayable,
    events: eventsInfo,
    content: text,
    lines: lines,
    bytes: Buffer.byteLength(text, 'utf8'),
  };
}

export {
  MAX_EXCERPT,
  NO_STORE,
  maskForOutput,
  excerptAround,
  parseSince,
  summarize,
  search,
  paths,
  resolvePath,
  history,
  recover,
};
