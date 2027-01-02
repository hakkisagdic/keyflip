// Scrubbed conversation export: secret + PII removal, residual scan gate, cwd glob
// filtering, index-based chunk deduplication, JSONL export, and counts-only manifest.
// Never modifies source transcripts or prints raw conversation text in reports.
import fs from 'fs';
import path from 'path';
import * as _secretscan from './secretscan.js';
import * as _pii from './pii.js';
import { OUTBOUND_PATTERN } from './outboundmask.js';
import * as _convindex from './convindex.js';
import * as _convexport from './convexport.js';
import * as _fsutil from './fsutil.js';
import { typedText } from './convmine.js';

function countsOf(messages) {
  let user = 0;
  let assistant = 0;
  for (const m of messages) {
    if (m.role === 'user') user++;
    else if (m.role === 'assistant') assistant++;
  }
  return { messages: messages.length, user: user, assistant: assistant };
}

function parseScrubArgs(args) {
  const list = Array.isArray(args) ? args : [];
  const includeCwd = [];
  const excludeCwd = [];
  let scrub = false;
  let requireCwd = false;
  let cwdList = null;
  let dedupeChunks = null;
  let typed = false;
  let minTurns = null;
  let hasScrubFlags = false;
  let error = null;

  for (let i = 0; i < list.length; i++) {
    const a = list[i];
    if (a === '--scrub') {
      scrub = true;
    } else if (a === '--typed') {
      typed = true;
      hasScrubFlags = true;
    } else if (a === '--min-turns') {
      hasScrubFlags = true;
      const val = list[i + 1];
      if (!/^[1-9]\d{0,3}$/.test(String(val))) {
        error = '--min-turns needs an integer from 1 to 9999';
        break;
      }
      minTurns = Number(val);
      i++;
    } else if (a === '--require-cwd') {
      requireCwd = true;
      hasScrubFlags = true;
    } else if (a === '--include-cwd' || a === '--exclude-cwd') {
      hasScrubFlags = true;
      const val = list[i + 1];
      if (val == null || val === '' || String(val).indexOf('--') === 0) {
        error = a + ' needs a glob value';
        break;
      }
      if (a === '--include-cwd') includeCwd.push(String(val));
      else excludeCwd.push(String(val));
      i++;
    } else if (a === '--cwd-list') {
      hasScrubFlags = true;
      const val = list[i + 1];
      if (val == null || val === '' || String(val).indexOf('--') === 0) {
        error = '--cwd-list needs a file path';
        break;
      }
      cwdList = String(val);
      i++;
    } else if (a === '--dedupe-chunks') {
      hasScrubFlags = true;
      const val = list[i + 1];
      if (val == null || !/^\d+$/.test(String(val))) {
        error = '--dedupe-chunks needs an integer >= 2';
        break;
      }
      const n = parseInt(String(val), 10);
      if (!Number.isFinite(n) || n < 2) {
        error = '--dedupe-chunks needs an integer >= 2';
        break;
      }
      dedupeChunks = n;
      i++;
    }
  }

  if (!error && minTurns != null && !typed) error = '--min-turns counts what you typed: it needs --typed';

  return {
    scrub: scrub,
    typed: typed,
    minTurns: minTurns,
    requireCwd: requireCwd,
    includeCwd: includeCwd,
    excludeCwd: excludeCwd,
    cwdList: cwdList,
    dedupeChunks: dedupeChunks,
    hasScrubFlags: hasScrubFlags,
    error: error,
  };
}

function normalizePath(p) {
  let s = String(p == null ? '' : p)
    .replace(/\\/g, '/')
    .replace(/\/+/g, '/');
  if (s.length > 1 && s.endsWith('/')) s = s.slice(0, -1);
  return s;
}

function escapeRegexChar(ch) {
  return ch.replace(/[.+^$()[\]{}|\\]/g, '\\$&');
}

function globToRegExp(glob) {
  let g = normalizePath(glob);
  while (g.indexOf('/**/**') !== -1) g = g.replace('/**/**', '/**');
  let re = '^';
  for (let i = 0; i < g.length; i++) {
    if (i > 0 && g.slice(i) === '/**') {
      re += '(?:\\/.*)?';
      break;
    }
    if (g.slice(i, i + 4) === '/**/') {
      re += '(?:\\/.*\\/|\\/)';
      i += 3;
      continue;
    }
    if ((i === 0 || g[i - 1] === '/') && g.slice(i, i + 3) === '**/') {
      re += '(?:.*\\/)?';
      i += 2;
      continue;
    }
    if (g.slice(i, i + 2) === '**') {
      re += '.*';
      i += 1;
      continue;
    }
    if (g[i] === '*') {
      re += '[^/]*';
      continue;
    }
    if (g[i] === '?') {
      re += '[^/]';
      continue;
    }
    re += escapeRegexChar(g[i]);
  }
  return new RegExp(re + '$');
}

function matchGlob(glob, targetPath) {
  const normTarget = normalizePath(targetPath);
  if (!normTarget) return false;
  return globToRegExp(glob).test(normTarget);
}

function globRoot(glob) {
  const norm = normalizePath(glob);
  if (!norm) return '(any)';
  if (norm === '/') return '/';
  const leadingSlash = norm.startsWith('/');
  const parts = (leadingSlash ? norm.slice(1) : norm).split('/');
  const prefix = [];
  for (let i = 0; i < parts.length; i++) {
    if (parts[i].indexOf('*') !== -1 || parts[i].indexOf('?') !== -1) break;
    if (parts[i] !== '') prefix.push(parts[i]);
  }
  if (!prefix.length) return leadingSlash ? '/' : '(any)';
  return (leadingSlash ? '/' : '') + prefix.join('/');
}

function parseCwdList(text) {
  const include = [];
  const exclude = [];
  String(text == null ? '' : text)
    .split(/\r?\n/)
    .forEach(function (raw) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) return;
      if (line.startsWith('!')) {
        const pat = line.slice(1).trim();
        if (pat) exclude.push(pat);
      } else {
        include.push(line);
      }
    });
  return { include: include, exclude: exclude };
}

function loadCwdList(filePath) {
  return parseCwdList(fs.readFileSync(path.resolve(filePath), 'utf8'));
}

function filterCwd(cwd, opts) {
  opts = opts || {};
  const include = Array.isArray(opts.include) ? opts.include : [];
  const exclude = Array.isArray(opts.exclude) ? opts.exclude : [];
  const requireCwd = !!opts.requireCwd;
  const raw = cwd == null ? '' : String(cwd).trim();

  if (!raw) {
    if (requireCwd) return { keep: false, reason: 'noCwd' };
    if (include.length > 0) return { keep: false, reason: 'filter' };
    return { keep: true, root: '(none)' };
  }

  let matchedInclude = null;
  if (include.length > 0) {
    for (let i = 0; i < include.length; i++) {
      if (matchGlob(include[i], raw)) {
        matchedInclude = include[i];
        break;
      }
    }
    if (!matchedInclude) return { keep: false, reason: 'filter' };
  }

  for (let i = 0; i < exclude.length; i++) {
    if (matchGlob(exclude[i], raw)) return { keep: false, reason: 'filter' };
  }

  return { keep: true, root: matchedInclude ? globRoot(matchedInclude) : '(unscoped)' };
}

function mergeCounts(target, source) {
  if (!source) return target;
  for (const k of Object.keys(source)) {
    target[k] = (target[k] || 0) + source[k];
  }
  return target;
}

function scrubText(text, opts) {
  opts = opts || {};
  const s = text == null ? '' : String(text);
  const counts = Object.create(null);
  const lined = _secretscan.redactLines(s);
  if (lined.count > 0) counts.secret = (counts.secret || 0) + lined.count;
  const categories = Array.isArray(opts.categories) ? opts.categories : _pii.DEFAULT_CATEGORIES;
  const custom = Array.isArray(opts.custom) ? opts.custom : [];
  const res = _pii.scrub(lined.text, { categories: categories, custom: custom });
  mergeCounts(counts, res.counts);
  return { text: res.text, counts: counts };
}

function residualCheck(text, opts) {
  opts = opts || {};
  const s = text == null ? '' : String(text);
  if (!s) return { clean: true, count: 0, byCategory: {} };
  const categories = Array.isArray(opts.categories) ? opts.categories : _pii.DEFAULT_CATEGORIES;
  const custom = Array.isArray(opts.custom) ? opts.custom : [];
  const includeGenericHex = opts.includeGenericHex !== false;
  const secMatches = _secretscan.scanText(s, {
    includeGenericHex: includeGenericHex,
    patterns: opts.embedInput ? _secretscan.EMBED_PATTERNS : undefined,
  });
  // Text for a remote endpoint or an external run was masked with the wide rules; nothing they know may be left.
  if (opts.remote && opts.embedInput) secMatches.push(..._secretscan.scanText(s, { patterns: [OUTBOUND_PATTERN] }));
  const lineRes = _secretscan.redactLines(s);
  const piiMatches = _pii.detect(s, {
    categories: categories,
    custom: custom,
    includeGenericHex: includeGenericHex,
  });
  const byCategory = {};
  const secCount = secMatches.length + lineRes.count;
  let bodyRun = 0;
  // FAB-4806: a key can span three chunks; the middle one has neither BEGIN nor END. For a remote endpoint a run of
  // base64 body lines is not clean (never masked here, and local behaviour is unchanged).
  if (opts.remote && _secretscan.hasBase64BodyRun(s)) {
    bodyRun = 1;
    byCategory['base64-body'] = 1;
  }
  if (secCount > 0) byCategory.secret = secCount;
  for (let i = 0; i < piiMatches.length; i++) {
    const lbl = (piiMatches[i] && piiMatches[i].label) || 'pii';
    byCategory[lbl] = (byCategory[lbl] || 0) + 1;
  }
  const count = secCount + bodyRun + piiMatches.length;
  return { clean: count === 0, count: count, byCategory: byCategory };
}

function scrubConversation(conv, opts) {
  opts = opts || {};
  const counts = Object.create(null);
  const titleRes = scrubText(conv.title || '', opts);
  mergeCounts(counts, titleRes.counts);

  const messages = [];
  for (const m of conv.messages || []) {
    // `--typed`: the user's role keeps only what the person wrote, not what a host app or another agent put there.
    const said = opts.typed && m.role === 'user' ? (m.fromTool ? '' : typedText(m.text)) : m.text || '';
    if (opts.typed && m.role === 'user' && !said) continue;
    const msgRes = scrubText(said, opts);
    mergeCounts(counts, msgRes.counts);
    messages.push({
      role: m.role,
      text: msgRes.text,
      ts: m.ts || null,
      tools: Array.isArray(m.tools) ? m.tools.slice() : [],
    });
  }

  if (!residualCheck(titleRes.text, opts).clean) return { ok: false, reason: 'residual' };
  for (const m of messages) {
    if (!residualCheck(m.text, opts).clean) return { ok: false, reason: 'residual' };
  }

  const scrubbedConv = {
    schemaVersion: conv.schemaVersion || _convexport.VERSION,
    id: conv.id,
    app: conv.app,
    surface: conv.surface || 'local',
    title: titleRes.text || '(untitled)',
    cwd: null,
    account: null,
    createdAt: conv.createdAt || null,
    updatedAt: conv.updatedAt || null,
    messages: messages,
    counts: countsOf(messages),
    hash: conv.hash || null,
  };
  if (conv.parentId != null) scrubbedConv.parentId = conv.parentId;
  if (conv.fromIndex) scrubbedConv.fromIndex = true;

  const record = {
    format: _convexport.FORMAT,
    version: _convexport.VERSION,
    exportedAt: opts.now || new Date().toISOString(),
    exporter: 'keyflip',
    scrubbed: true,
    redactedSecrets: counts.secret || 0,
    conversation: scrubbedConv,
  };

  return { ok: true, record: record, counts: counts };
}

function findDuplicateHashes(rows, threshold) {
  const dropped = new Set();
  if (!Number.isFinite(threshold) || threshold < 2) return dropped;
  const freq = new Map();
  for (const row of rows || []) {
    const hashes = row && Array.isArray(row.chunkHashes) ? row.chunkHashes : [];
    const seenInRow = new Set();
    for (const h of hashes) {
      if (!h || seenInRow.has(h)) continue;
      seenInRow.add(h);
      freq.set(h, (freq.get(h) || 0) + 1);
    }
  }
  for (const [h, count] of freq.entries()) {
    if (count >= threshold) dropped.add(h);
  }
  return dropped;
}

function messagesFromChunks(chunks) {
  const messages = [];
  for (const c of chunks) {
    String(c.text)
      .split(/\n\n(?=(?:User|Assistant): )/)
      .forEach(function (part, i) {
        let role = c.role || 'system';
        let text = part;
        const m = /^(User|Assistant): ([\s\S]*)$/.exec(part);
        if (m) {
          role = m[1] === 'User' ? 'user' : 'assistant';
          text = m[2];
        }
        messages.push({ role: role, ts: i === 0 ? c.ts || null : null, text: text, tools: [] });
      });
  }
  return messages;
}

function applyChunkDedupe(conv, row, droppedHashes, ctx) {
  if (!droppedHashes || droppedHashes.size === 0) {
    return { conv: conv, dropped: 0, allDropped: false };
  }
  const rowHashes = row && Array.isArray(row.chunkHashes) ? row.chunkHashes : [];
  if (rowHashes.length > 0) {
    let hitCount = 0;
    for (const h of rowHashes) {
      if (droppedHashes.has(h)) hitCount++;
    }
    if (hitCount === 0) return { conv: conv, dropped: 0, allDropped: false };
    if (hitCount === rowHashes.length) return { conv: null, dropped: rowHashes.length, allDropped: true };
  }

  let chunks = ctx ? _convindex.readChunks(_convindex.chunkPath(ctx, row.id)) : [];
  if (!chunks.length) chunks = _convindex.chunkConversation(conv);
  if (!chunks.length) return { conv: conv, dropped: 0, allDropped: false };

  const kept = [];
  let dropped = 0;
  for (const c of chunks) {
    if (c && c.h && droppedHashes.has(c.h)) dropped++;
    else kept.push(c);
  }
  if (!dropped) return { conv: conv, dropped: 0, allDropped: false };
  if (!kept.length) return { conv: null, dropped: dropped, allDropped: true };

  const messages = messagesFromChunks(kept);
  return {
    conv: Object.assign({}, conv, { messages: messages, counts: countsOf(messages) }),
    dropped: dropped,
    allDropped: false,
  };
}

function resolveOutPaths(outOpt) {
  const raw = outOpt || path.join(process.cwd(), 'keyflip-conversations');
  const resolved = path.resolve(raw);
  const asJsonlFile =
    String(raw).toLowerCase().endsWith('.jsonl') && !(fs.existsSync(resolved) && fs.statSync(resolved).isDirectory());
  if (asJsonlFile) {
    return {
      outDir: path.dirname(resolved),
      jsonlPath: resolved,
      manifestPath: path.join(path.dirname(resolved), 'manifest.json'),
    };
  }
  return {
    outDir: resolved,
    jsonlPath: path.join(resolved, 'conversations.jsonl'),
    manifestPath: path.join(resolved, 'manifest.json'),
  };
}

function scrubExport(ctx, rows, loadConv, opts) {
  opts = opts || {};
  const filterOpts = {
    include: Array.isArray(opts.includeCwd) ? opts.includeCwd : [],
    exclude: Array.isArray(opts.excludeCwd) ? opts.excludeCwd : [],
    requireCwd: !!opts.requireCwd,
  };
  const skipped = { residual: 0, filter: 0, noCwd: 0, duplicate: 0, unreadable: 0 };
  // `--typed` leaves out the runs no person took part in: subagents, runs a program started, and too few typed messages.
  const minTurns = opts.typed ? opts.minTurns || 1 : 0;
  if (opts.typed) Object.assign(skipped, { subagent: 0, scripted: 0, short: 0 });
  const kept = [];

  for (const row of rows || []) {
    const f = filterCwd(row && row.cwd, filterOpts);
    if (!f.keep) {
      if (f.reason === 'noCwd') skipped.noCwd++;
      else skipped.filter++;
      continue;
    }
    if (opts.typed) {
      // The index counts every message in the user's role, so fewer than that is too few whoever wrote them.
      const known = row.counts && Number.isFinite(row.counts.user) ? row.counts.user : null;
      const why =
        row.surface === 'subagent'
          ? 'subagent'
          : known != null && known < minTurns
            ? 'short'
            : opts.isScripted && opts.isScripted(row)
              ? 'scripted'
              : null;
      if (why) {
        skipped[why]++;
        continue;
      }
    }
    kept.push({ row: row, root: f.root });
  }

  const droppedHashes =
    opts.dedupeChunks != null
      ? findDuplicateHashes(
          kept.map((item) => item.row),
          opts.dedupeChunks,
        )
      : null;

  const custom = Array.isArray(opts.custom) ? opts.custom : ctx ? _pii.loadCustom(ctx) : [];
  const scrubOpts = {
    categories: Array.isArray(opts.categories) ? opts.categories : _pii.DEFAULT_CATEGORIES,
    custom: custom,
    now: opts.now || new Date().toISOString(),
    typed: !!opts.typed,
  };

  const lines = [];
  const byApp = {};
  const byRoot = {};
  const redactions = {};
  let exported = 0;
  let dedupedChunks = 0;

  for (const item of kept) {
    let conv;
    try {
      conv = loadConv(item.row);
    } catch {
      skipped.unreadable++;
      continue;
    }
    if (!conv) {
      skipped.unreadable++;
      continue;
    }
    if (droppedHashes && droppedHashes.size > 0) {
      const dd = applyChunkDedupe(conv, item.row, droppedHashes, ctx);
      dedupedChunks += dd.dropped;
      if (dd.allDropped) {
        skipped.duplicate++;
        continue;
      }
      conv = dd.conv;
    }

    const res = scrubConversation(conv, scrubOpts);
    if (!res.ok) {
      skipped.residual++;
      continue;
    }
    if (res.record.conversation.counts.user < minTurns) {
      skipped.short++;
      continue;
    }

    lines.push(JSON.stringify(res.record) + '\n');
    exported++;
    const appKey = String(conv.app || 'unknown');
    byApp[appKey] = (byApp[appKey] || 0) + 1;
    byRoot[item.root] = (byRoot[item.root] || 0) + 1;
    mergeCounts(redactions, res.counts);
  }

  const paths = resolveOutPaths(opts.out);
  fs.mkdirSync(paths.outDir, { recursive: true, mode: 0o700 });
  _fsutil.atomicWriteChunks(paths.jsonlPath, lines, 0o600);

  const manifest = {
    schemaVersion: 1,
    scrubbed: true,
    ...(opts.typed ? { typed: true, minTurns: minTurns } : {}),
    toolVersion: opts.toolVersion || '0.0.0',
    exportedAt: scrubOpts.now,
    exported: exported,
    byApp: byApp,
    byRoot: byRoot,
    redactions: redactions,
    dedupedChunks: dedupedChunks,
    skipped: skipped,
  };
  _fsutil.writeJsonStable(paths.manifestPath, manifest, 0o600);

  return {
    dir: paths.outDir,
    jsonl: paths.jsonlPath,
    manifestPath: paths.manifestPath,
    manifest: manifest,
    exitCode: skipped.residual > 0 ? 3 : 0,
  };
}

export {
  parseScrubArgs,
  normalizePath,
  globToRegExp,
  matchGlob,
  globRoot,
  parseCwdList,
  loadCwdList,
  filterCwd,
  scrubText,
  residualCheck,
  scrubConversation,
  findDuplicateHashes,
  applyChunkDedupe,
  scrubExport,
};
