import fs from 'fs';
import os from 'os';
import path from 'path';
import * as _fsutil from './fsutil.js';
import * as _backuprotate from './backuprotate.js';
import * as conversations from './conversations.js';

const FORGOTTEN_FILE = 'forgotten.json';

function indexDir(ctx, dirOf) {
  if (typeof dirOf === 'function') return dirOf(ctx);
  if (typeof dirOf === 'string' && dirOf) return dirOf;
  if (ctx && ctx.convIndexDir) {
    return path.basename(ctx.convIndexDir) === 'raw' ? path.dirname(ctx.convIndexDir) : ctx.convIndexDir;
  }
  return path.join((ctx && ctx.configDir) || path.join((ctx && ctx.home) || os.homedir(), '.config', 'keyflip'), 'conv-index');
}

export function forgottenPath(ctx, dirOf) {
  return path.join(indexDir(ctx, dirOf), FORGOTTEN_FILE);
}

export function readForgotten(ctx, dirOf) {
  const file = forgottenPath(ctx, dirOf);
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e && e.code === 'ENOENT') return new Map();
    throw new Error(
      'conv-index/' + FORGOTTEN_FILE + ' is unreadable (' + ((e && e.code) || 'read-failed') + '); fix or remove it',
    );
  }
  let doc;
  try {
    doc = JSON.parse(raw);
  } catch {
    throw new Error(
      'conv-index/' + FORGOTTEN_FILE + ' is unreadable (bad JSON); refusing to build so forgotten conversations do not come back',
    );
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc) || !doc.keys || typeof doc.keys !== 'object') {
    throw new Error(
      'conv-index/' + FORGOTTEN_FILE + ' is unreadable (bad shape); refusing to build so forgotten conversations do not come back',
    );
  }
  const out = new Map();
  Object.keys(doc.keys).forEach(function (key) {
    if (key) out.set(key, doc.keys[key] == null ? null : doc.keys[key]);
  });
  return out;
}

export function writeForgotten(ctx, dirOf, keys) {
  const doc = { keys: Object.create(null) };
  Array.from(keys.keys()).sort().forEach(function (key) {
    doc.keys[key] = keys.get(key) || new Date().toISOString();
  });
  _fsutil.atomicWrite(forgottenPath(ctx, dirOf), JSON.stringify(doc, null, 2) + '\n', 0o600);
}

function busy(code, lock, holder) {
  const e = new Error(
    (lock === 'Trash'
      ? 'the Trash is unusable; nothing was changed'
      : 'the index is busy (' + lock + '); nothing was changed, try again') +
      (holder && holder.pid ? ' (pid ' + holder.pid + ')' : ''),
  );
  e.code = code;
  if (lock === 'Trash') e.code = 'CONV_FORGET_TRASH';
  return e;
}

function ownFiles(core, ctx, rctx, id) {
  return [
    core.chunkPath(ctx, id),
    core.tokenPath(ctx, id),
    core.vocPath(ctx, id),
    core.vectorPath(ctx, id),
    core.rawRefsPath(rctx, id),
    core.chunkPath(rctx, id),
    core.tokenPath(rctx, id),
    core.vocPath(rctx, id),
    core.rawVectorPath(rctx, id),
  ].filter(function (f) {
    try {
      return fs.existsSync(f);
    } catch {
      return false;
    }
  });
}

function readRefs(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const out = [];
  raw.split('\n').forEach(function (line) {
    if (!line) return;
    try {
      const r = JSON.parse(line);
      if (r && typeof r.h === 'string') out.push(r);
    } catch {
      /* torn line */
    }
  });
  return out;
}

function countLines(file) {
  let buf;
  try {
    buf = fs.readFileSync(file);
  } catch {
    return 0;
  }
  let n = 0;
  for (let i = 0; i < buf.length; i++) if (buf[i] === 10) n++;
  return n;
}

function fileSize(file) {
  try {
    return fs.statSync(file).size;
  } catch {
    return 0;
  }
}

function allRows(mainMeta, rawMeta) {
  const seen = new Set();
  const rows = [];
  function add(meta) {
    if (!meta || !meta.sources) return;
    Object.keys(meta.sources).forEach(function (id) {
      if (seen.has(id)) return;
      const row = meta.sources[id];
      if (!row) return;
      seen.add(id);
      rows.push(row);
    });
  }
  add(mainMeta);
  add(rawMeta);
  return rows;
}

function collectRows(core, ctx) {
  const rctx = core.rawCtx(ctx);
  return allRows(core.readMeta(ctx), core.readMeta(rctx));
}

function nowIso(ctx) {
  return (ctx && ctx.now && ctx.now()) || new Date().toISOString();
}

function forgottenKeysOf(core, ctx) {
  return readForgotten(ctx, core.dirOf);
}

function trashIsUsable(ctx) {
  const platform = (ctx && ctx.platform) || process.platform;
  if (platform === 'win32') return true;
  try {
    if (platform === 'darwin') {
      const dir = path.join(ctx.home, '.Trash');
      fs.mkdirSync(dir, { recursive: true });
      const probe = path.join(dir, '.keyflip-forget-probe-' + process.pid);
      fs.writeFileSync(probe, 'probe', { mode: 0o600 });
      fs.rmSync(probe, { force: true });
      return true;
    }
    const dataHome =
      (ctx && ctx.xdgDataHome) ||
      (ctx && ctx.env && ctx.env.XDG_DATA_HOME) ||
      path.join((ctx && ctx.home) || os.homedir(), '.local', 'share');
    const filesDir = path.join(dataHome, 'Trash', 'files');
    const infoDir = path.join(dataHome, 'Trash', 'info');
    fs.mkdirSync(filesDir, { recursive: true });
    fs.mkdirSync(infoDir, { recursive: true });
    const probe = path.join(filesDir, '.keyflip-forget-probe-' + process.pid);
    fs.writeFileSync(probe, 'probe', { mode: 0o600 });
    fs.rmSync(probe, { force: true });
    return true;
  } catch {
    return false;
  }
}

function scanShared(core, rctx, id, rmeta) {
  const ownerFile = core.rawRefsPath(rctx, id);
  const ownerName = path.basename(ownerFile);
  const ownerRefs = readRefs(ownerFile);
  const owned = new Set();
  ownerRefs.forEach(function (r) {
    if (r.o === 1) owned.add(r.h);
  });
  const chunksByItem = new Map();
  core.readChunks(core.chunkPath(rctx, id)).forEach(function (c) {
    if (!c || typeof c.ih !== 'string' || !owned.has(c.ih)) return;
    if (!chunksByItem.has(c.ih)) chunksByItem.set(c.ih, []);
    chunksByItem.get(c.ih).push(c);
  });
  const keyToId = new Map();
  Object.keys((rmeta && rmeta.sources) || {}).forEach(function (rid) {
    keyToId.set(core.keyOf(rid), rid);
  });
  const targets = new Map();
  const refsDir = path.join(core.dirOf(rctx), 'refs');
  let names = [];
  try {
    names = fs.readdirSync(refsDir).sort();
  } catch {
    names = [];
  }
  names.forEach(function (name) {
    if (!/\.jsonl$/.test(name) || name === ownerName) return;
    const rid = keyToId.get(name.slice(0, -'.jsonl'.length));
    if (!rid) return;
    readRefs(path.join(refsDir, name)).forEach(function (line) {
      if (!owned.has(line.h) || targets.has(line.h)) return;
      targets.set(line.h, rid);
    });
  });
  const exclusive = [];
  owned.forEach(function (h) {
    if (!targets.has(h)) exclusive.push(h);
  });
  return { owned: owned, chunksByItem: chunksByItem, targets: targets, exclusive: exclusive };
}

function fingerprintOf(h) {
  return Buffer.from(String(h).slice(0, 32), 'hex').toString('latin1');
}

function dropStored(rctx, core, remove) {
  if (!remove.size) return;
  const file = path.join(core.dirOf(rctx), 'items.idx');
  let buf;
  try {
    buf = fs.readFileSync(file);
  } catch {
    return;
  }
  const keep = [];
  for (let i = 0; i + 16 <= buf.length; i += 16) {
    const k = buf.toString('latin1', i, i + 16);
    if (!remove.has(k)) keep.push(buf.subarray(i, i + 16));
  }
  if (keep.length === buf.length / 16) return;
  const out = Buffer.concat(keep);
  _fsutil.atomicWrite(file, out, 0o600);
}

function applyReassign(core, rctx, rmeta, plan) {
  const byTarget = new Map();
  plan.targets.forEach(function (rid, h) {
    if (!byTarget.has(rid)) byTarget.set(rid, new Set());
    byTarget.get(rid).add(h);
  });
  const rollback = [];
  const updates = new Map();
  byTarget.forEach(function (assigned, rid) {
    const row = rmeta.sources[rid];
    if (!row) return;
    const cFile = core.chunkPath(rctx, rid);
    const tFile = core.tokenPath(rctx, rid);
    const vFile = core.vocPath(rctx, rid);
    const refsFile = core.rawRefsPath(rctx, rid);
    const committedChunks = row.chunkBytes || 0;
    const committedTokens = row.tokBytes || 0;
    if (fileSize(cFile) > committedChunks) fs.truncateSync(cFile, committedChunks);
    if (fileSize(tFile) > committedTokens) fs.truncateSync(tFile, committedTokens);
    const baseChunks = countLines(cFile);
    const baseChunkBytes = fileSize(cFile);
    const baseTokBytes = fileSize(tFile);
    const refsRaw = fs.existsSync(refsFile) ? fs.readFileSync(refsFile, 'utf8') : null;
    rollback.push({ cFile: cFile, tFile: tFile, vFile: vFile, refsFile: refsFile, refsRaw: refsRaw, baseChunkBytes: baseChunkBytes, baseTokBytes: baseTokBytes });
    const vocab = new Set();
    try {
      fs.readFileSync(vFile, 'utf8')
        .split('\n')
        .forEach(function (w) {
          if (w) vocab.add(w);
        });
    } catch {
      /* rebuilt */
    }
    let existingRaw = '';
    try {
      existingRaw = fs.readFileSync(cFile, 'utf8');
    } catch {
      existingRaw = '';
    }
    const vocabBefore = vocab.size;
    let n = baseChunks;
    let chunkBytes = baseChunkBytes;
    let tokBytes = baseTokBytes;
    let chars = 0;
    let ownedAdded = 0;
    const lines = [];
    const toks = [];
    assigned.forEach(function (h) {
      if (existingRaw.indexOf('"ih":"' + h + '"') !== -1) return;
      const chunks = plan.chunksByItem.get(h) || [];
      if (!chunks.length) return;
      chunks.forEach(function (c) {
        const enc = core.encodeChunkTokens(c.text, vocab);
        const chunk = Object.assign({}, c, { n: n++ });
        chunk.len = enc.len;
        const line = JSON.stringify(chunk) + '\n';
        const lb = Buffer.byteLength(line);
        lines.push(line);
        toks.push(enc.buf);
        chunkBytes += lb;
        tokBytes += enc.buf.length;
        chars += c.text.length;
      });
      ownedAdded++;
    });
    if (lines.length) {
      fs.appendFileSync(cFile, lines.join(''), { mode: 0o600 });
      fs.appendFileSync(tFile, Buffer.concat(toks), { mode: 0o600 });
    }
    if (vocab.size !== vocabBefore) _fsutil.atomicWrite(vFile, Array.from(vocab).join('\n'), 0o600);
    if (refsRaw !== null) {
      let changed = false;
      const out = refsRaw
        .split('\n')
        .map(function (line) {
          if (!line) return line;
          let r;
          try {
            r = JSON.parse(line);
          } catch {
            return line;
          }
          if (r && assigned.has(r.h) && r.o !== 1) {
            r.o = 1;
            changed = true;
            return JSON.stringify(r);
          }
          return line;
        })
        .join('\n');
      if (changed) _fsutil.atomicWrite(refsFile, out, 0o600);
    }
    const chunks = countLines(cFile);
    const nextRow = Object.assign({}, row, {
      chunks: chunks,
      chunkBytes: fileSize(cFile),
      tokBytes: fileSize(tFile),
      bytes: fileSize(cFile),
      chars: (row.chars || 0) + chars,
      owned: (row.owned || 0) + ownedAdded,
      hash: 'raw:' + chunks + ':' + fileSize(cFile),
    });
    updates.set(rid, nextRow);
  });
  return { updates: updates, rollback: rollback };
}

function rollbackReassign(rollback) {
  rollback.forEach(function (r) {
    try {
      if (fs.existsSync(r.cFile)) fs.truncateSync(r.cFile, r.baseChunkBytes);
      if (fs.existsSync(r.tFile)) fs.truncateSync(r.tFile, r.baseTokBytes);
      if (r.refsRaw === null) fs.rmSync(r.refsFile, { force: true });
      else _fsutil.atomicWrite(r.refsFile, r.refsRaw, 0o600);
    } catch {
      /* best-effort */
    }
  });
}

function writeRowsToTrash(ctx, mainRow, rawRow) {
  const file = path.join(os.tmpdir(), 'keyflip-forget-' + process.pid + '-' + Date.now() + '.json');
  fs.writeFileSync(file, JSON.stringify({ main: mainRow || null, raw: rawRow || null }, null, 2) + '\n', {
    mode: 0o600,
  });
  return file;
}

function undo(ctx, ref, opts, core) {
  const trimmed = String(ref || '').trim();
  const rctx = core.rawCtx(ctx);
  const keys = forgottenKeysOf(core, ctx);
  let id = null;
  if (keys.has(core.keyOf(trimmed))) id = trimmed;
  if (!id) {
    const rows = collectRows(core, ctx);
    const m = conversations.matchRef(rows, trimmed);
    if (m.match && keys.has(core.keyOf(m.match.id))) id = m.match.id;
  }
  if (!id) {
    const e = new Error("no forgotten conversation matching '" + trimmed + "'");
    e.code = 'CONV_NOT_FOUND';
    throw e;
  }
  const res = { id: id, title: null, app: null, files: [], confirmed: !!opts.confirm, removed: false, undone: false };
  keys.delete(core.keyOf(id));
  const lock = core.withMetaLock(ctx, { timeoutMs: 5000 }, function () {
    if (keys.size) writeForgotten(ctx, core.dirOf, keys);
    else fs.rmSync(forgottenPath(ctx, core.dirOf), { force: true });
  });
  if (!lock.acquired) throw busy('CONV_FORGET_BUSY', 'meta.lock');
  res.undone = true;
  return res;
}

export function forget(ctx, ref, opts, core) {
  opts = opts || {};
  if (opts.undo) return undo(ctx, ref, opts, core);
  const trimmed = String(ref || '').trim();
  const rctx = core.rawCtx(ctx);
  const mainMeta = core.readMeta(ctx);
  const rawMeta = core.readMeta(rctx);
  const keys = forgottenKeysOf(core, ctx);
  const rows = allRows(mainMeta, rawMeta);
  const m = conversations.matchRef(rows, trimmed);
  let id = null;
  if (m.match) id = m.match.id;
  else if (
    keys.has(core.keyOf(trimmed)) &&
    (ownFiles(core, ctx, rctx, trimmed).length ||
      (mainMeta && mainMeta.sources && mainMeta.sources[trimmed]) ||
      (rawMeta && rawMeta.sources && rawMeta.sources[trimmed]))
  ) {
    id = trimmed;
  } else {
    const e = new Error(
      m.reason === 'ambiguous'
        ? "'" + trimmed + "' matches several conversations — use more of the id"
        : "no conversation matching '" + trimmed + "'",
    );
    e.code = m.reason === 'ambiguous' ? 'CONV_AMBIGUOUS' : 'CONV_NOT_FOUND';
    e.candidates = m.candidates || [];
    throw e;
  }
  const mainRow = mainMeta && mainMeta.sources ? mainMeta.sources[id] || null : null;
  const rawRow = rawMeta && rawMeta.sources ? rawMeta.sources[id] || null : null;
  const files = ownFiles(core, ctx, rctx, id);
  const plan = {
    id: id,
    title: (mainRow && mainRow.title) || (rawRow && rawRow.title) || null,
    app: (mainRow && mainRow.app) || (rawRow && rawRow.app) || null,
    files: files.map(function (f) {
      return path.basename(f);
    }),
    layers: [mainRow ? 'main' : null, rawRow ? 'raw' : null].filter(Boolean),
    confirmed: !!opts.confirm,
    removed: false,
    undone: false,
  };
  if (!opts.confirm) return plan;

  const buildLock = core.acquireBuildLock(ctx);
  if (!buildLock.acquired) throw busy('CONV_FORGET_BUSY', 'build.lock', buildLock.holder);
  let rawToken = null;
  try {
    const hasRaw = fs.existsSync(core.dirOf(rctx));
    if (hasRaw) {
      rawToken = core.acquireRawLock(rctx, { waitEmbedMs: 0 });
      if (!rawToken) throw busy('CONV_FORGET_BUSY', 'raw/build.lock');
    }
    const metaProbe = core.withMetaLock(ctx, { timeoutMs: 0 }, function () {});
    if (!metaProbe.acquired) throw busy('CONV_FORGET_BUSY', 'meta.lock');
    if (hasRaw) {
      const rawProbe = core.withMetaLock(rctx, { timeoutMs: 0 }, function () {});
      if (!rawProbe.acquired) throw busy('CONV_FORGET_BUSY', 'raw/meta.lock');
    }
    if (!trashIsUsable(ctx)) throw busy('CONV_FORGET_TRASH', 'Trash');
    return confirm(ctx, id, plan, core, rctx);
  } finally {
    if (rawToken) core.releaseRawLock(rctx, rawToken);
    if (buildLock.owned) core.releaseBuildLock(ctx, buildLock.token);
  }
}

function confirm(ctx, id, plan, core, rctx) {
  const key = core.keyOf(id);
  const keys = forgottenKeysOf(core, ctx);
  keys.set(key, nowIso(ctx));
  const mark = core.withMetaLock(ctx, { timeoutMs: 5000 }, function () {
    writeForgotten(ctx, core.dirOf, keys);
  });
  if (!mark.acquired) throw busy('CONV_FORGET_BUSY', 'meta.lock');
  const mainMeta = core.readMeta(ctx);
  const rawMeta = core.readMeta(rctx);
  const mainRow = mainMeta && mainMeta.sources ? mainMeta.sources[id] || null : null;
  const rawRow = rawMeta && rawMeta.sources ? rawMeta.sources[id] || null : null;
  const scanned = scanShared(core, rctx, id, rawMeta);
  let reassigned = { updates: new Map(), rollback: [] };
  try {
    reassigned = applyReassign(core, rctx, rawMeta || { sources: {} }, scanned);
  } catch (e) {
    rollbackReassign(reassigned.rollback);
    keys.delete(key);
    core.withMetaLock(ctx, { timeoutMs: 5000 }, function () {
      writeForgotten(ctx, core.dirOf, keys);
    });
    throw e;
  }
  const left = [];
  if (rawMeta && rawMeta.sources && (rawRow || reassigned.updates.size)) {
    const nextRaw = Object.assign({}, rawMeta.sources);
    reassigned.updates.forEach(function (row, rid) {
      nextRaw[rid] = row;
    });
    delete nextRaw[id];
    const wroteRaw = core.writeMeta(
      rctx,
      Object.assign({}, rawMeta, { sources: nextRaw }),
      { removedIds: new Set([id]) },
    );
    if (!wroteRaw) {
      rollbackReassign(reassigned.rollback);
      keys.delete(key);
      core.withMetaLock(ctx, { timeoutMs: 5000 }, function () {
        writeForgotten(ctx, core.dirOf, keys);
      });
      throw busy('CONV_FORGET_BUSY', 'raw/meta.lock');
    }
  }
  const removeStored = new Set();
  scanned.exclusive.forEach(function (h) {
    removeStored.add(fingerprintOf(h));
  });
  dropStored(rctx, core, removeStored);
  const rowFile = writeRowsToTrash(ctx, mainRow, rawRow);
  ownFiles(core, ctx, rctx, id)
    .concat([rowFile])
    .forEach(function (file) {
      if (!fs.existsSync(file)) return;
      const r = _backuprotate.toTrash(ctx, file);
      if (!r.moved) left.push({ file: file, what: 'index file', reason: r.error || 'trash-failed' });
    });
  left.push(...core.dropSourcesVectorsAllSpaces(ctx, [id]));
  left.push(...core.dropSourcesVectorsAllSpaces(rctx, [id]));
  for (const lctx of [ctx, rctx]) {
    try {
      fs.rmSync(path.join(core.dirOf(lctx), 'vocab.cache'), { force: true });
    } catch {
      /* derived */
    }
  }
  try {
    const st = core.readScanState(ctx);
    let changed = false;
    if (st && st.deferred && st.deferred[id]) {
      delete st.deferred[id];
      changed = true;
    }
    if (st && st.current && (st.current.key === id || st.current.id === id)) {
      st.current = null;
      changed = true;
    }
    if (changed) core.writeScanState(ctx, st);
  } catch {
    /* derived */
  }
  try {
    fs.rmSync(core.classifyCachePath(ctx, id), { force: true });
  } catch {
    /* derived */
  }
  if (mainMeta && mainMeta.sources && mainRow) {
    const nextMain = Object.assign({}, mainMeta.sources);
    delete nextMain[id];
    const wroteMain = core.writeMeta(
      ctx,
      Object.assign({}, mainMeta, { sources: nextMain }),
      { removedIds: new Set([id]) },
    );
    if (!wroteMain) left.push({ file: core.metaPath(ctx), what: 'index file', reason: 'meta.lock busy' });
  }
  plan.removed = true;
  if (left.length) plan.leftOnDisk = left;
  return plan;
}
