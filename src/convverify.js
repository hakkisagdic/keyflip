// FAB-2914 D4: the completeness check (`keyflip conv verify`). Before a vendor store is ever cleaned, the
// keyflip index must provably hold what each source holds. For every discovered source this compares what
// the source holds now with what the index keeps:
//   * the main index: a row for it, its chunk file intact, the same message count, and (when read
//     again, e.g. `--deep`) the same message content hash when the row stores one;
//   * images: the set of image hashes (as a fingerprint) the source holds = the set its chunks name, and
//     every one of them is a file in the image store;
//   * the raw layer (when conv.raw is on): every raw item the source yields (tool inputs and outputs,
//     thinking, overflow, saved tool-result files) is referenced by the conversation's raw row and stored.
// A source whose file has not changed since the index read it (same size and time, read under the image
// store, raw row current) is checked from the index's own records (files present, counts, store, refs):
// those records were made from these very bytes. Every other source is read again (read-only: nothing is
// written to the index, the image store or the source). `deep` reads every source again.
//
// Checking the whole index (`conv verify`), two kinds of source are listed under `leftOut` with the reason and do not
// make the result red: one written in the last minutes ('writing': the next run picks it up) and one above the size
// keyflip reads that has not changed since it was indexed, with the index's own records of it complete ('too-large').
// Too large and written since is a gap: no later run picks that up. A source with nothing but tool calls and their
// output counts as empty, as in `conv index`: it gets no row, so neither layer holds it. A check of named sources,
// which archiving does before it removes a live file, excuses none of these.
//
// A store an app keeps its chats in that could not be read, or only in part, yields no source for what it hides: it is
// listed under `stores` and makes the result red. Named sources are checked without a look at the stores.
//
// The result names conversations by id (and the file's base name), counts and short hash prefixes; it never carries text.
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import * as conversations from './conversations.js';
import * as convindex from './convindex.js';
import * as _images from './convimages.js';
import * as _config from './config.js';

const MAX_GAPS = 500;
// Runs that died reading one unchanged file before the index leaves it alone (convindex KILLED_GIVE_UP).
const KILLED_GIVE_UP = 3;
// What an index that is only a few minutes behind can miss. A damaged chunk file or a source it gave up on is not that.
const BEHIND_KINDS = new Set(['not-indexed', 'messages', 'content', 'images', 'image-store', 'raw']);
const GAP_KINDS = [
  'not-indexed', // no row in the index for this source
  'deferred', // the index put it off (e.g. runs died reading it)
  'unreadable', // the source could not be read
  'chunks', // the row's chunk file is missing or not the one the row describes
  'messages', // the source holds a different number of messages than the index
  'content', // the source's content hash differs from the index's stored hash
  'images', // the source's image hashes differ from the ones the index names
  'image-store', // an image the source holds is not in the image store
  'raw', // raw items the raw layer does not hold
];

function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

function fingerprint(hashes) {
  return sha256(Array.from(new Set(hashes)).sort().join('\n')).slice(0, 16);
}

function bucketOf(src) {
  return src && src.surface === 'subagent' ? (src.app || 'other') + ' (subagent)' : (src && src.app) || 'other';
}

function emptyCounts() {
  return {
    discovered: 0,
    inIndex: 0,
    inRaw: 0,
    live: 0,
    deferred: 0,
    unreadable: 0,
    empty: 0,
    read: 0,
    clean: 0,
    gaps: 0,
    leftOut: 0,
  };
}

// The distinct image hashes the chunks of a row name, with their media types.
function chunkImages(ctx, id) {
  const out = new Map();
  for (const c of convindex.readChunks(convindex.chunkPath(ctx, id))) {
    for (const im of c.images || []) if (im && im.hash && !out.has(im.hash)) out.set(im.hash, im.mediaType || null);
  }
  return out;
}

function rawRefHashes(rctx, id, owned) {
  const out = [];
  let text;
  try {
    text = fs.readFileSync(convindex.rawRefsPath(rctx, id), 'utf8');
  } catch {
    return null;
  }
  for (const line of text.split('\n')) {
    if (!line) continue;
    try {
      const r = JSON.parse(line);
      if (r && typeof r.h === 'string' && (!owned || r.o === 1)) out.push(r.h);
    } catch {
      /* torn line: the hash is not counted as held */
    }
  }
  return out;
}

// The list of a layer's conversations when it is gone or damaged and the layer is not empty. The index goes on with the
// copy from before the last write, or makes the raw one from its files, so nothing else would show it.
function metaFault(lctx) {
  const file = convindex.metaPath(lctx);
  try {
    JSON.parse(fs.readFileSync(file, 'utf8'));
    return [];
  } catch {
    /* gone, cut or damaged */
  }
  try {
    return fs.readdirSync(path.join(path.dirname(file), 'chunks')).length ? [file] : [];
  } catch {
    return [];
  }
}

const chunksSound = (file) => convindex.readChunks(file).every(convindex.chunkSound);

function imageSound(file, hash) {
  try {
    return _images.sha256(fs.readFileSync(file)) === hash;
  } catch {
    return false;
  }
}

// Everything verify needs from the index, read once.
function openIndex(ctx, opts) {
  const meta = convindex.readMeta(ctx);
  const rctx = convindex.rawCtx(ctx);
  const rawOn = typeof opts.raw === 'boolean' ? opts.raw : _config.get(ctx, 'conv.raw') !== false;
  const rawMeta = rawOn ? convindex.readMeta(rctx) : null;
  const byKey = new Map();
  if (meta) {
    for (const id of Object.keys(meta.sources)) {
      const row = meta.sources[id];
      const k = conversations.sourceKey(row);
      if (k && row && row.id === id) byKey.set(k, row);
    }
  }
  let stored = null;
  return {
    deep: !!opts.deep,
    damagedMeta: [ctx].concat(rawOn ? [rctx] : []).flatMap(metaFault),
    meta: meta,
    rctx: rctx,
    rawOn: rawOn,
    rawMeta: rawMeta,
    byKey: byKey,
    scan: convindex.readScanState(ctx),
    storeDir: _images.storeDir(ctx.configDir),
    // items.idx: the first 16 bytes of each stored raw item's sha256. Loaded only when a check needs it.
    stored: function () {
      if (!stored) stored = convindex.loadRawStored(rctx);
      return stored;
    },
  };
}

function k16Of(hex) {
  return Buffer.from(hex.slice(0, 32), 'hex').toString('latin1');
}

// Is this raw row current for this source, with its files at least as long as committed?
function rawRowFresh(idx, rr, src, key) {
  if (!rr || rr.rawScheme !== convindex.RAW_SCHEME || rr.key !== key) return false;
  if (rr.mtimeMs !== src.mtimeMs || rr.size !== src.size) return false;
  if (!rr.chunks) return true;
  return rawFileWhole(idx, rr);
}

function rawFileWhole(idx, rr) {
  try {
    return fs.statSync(convindex.chunkPath(idx.rctx, rr.id)).size >= (rr.chunkBytes || 0);
  } catch {
    return false;
  }
}

// The raw items the raw layer is missing for this conversation: [] when it holds them all.
function rawMissing(idx, rr, itemHashes) {
  if (!itemHashes.length) return [];
  const refs = rr ? rawRefHashes(idx.rctx, rr.id) : null;
  const have = new Set(refs || []);
  const stored = idx.stored();
  // The lists can say "stored" while the file with this conversation's own items is gone or cut.
  const lost = new Set(rr && rr.chunks && !rawFileWhole(idx, rr) ? rawRefHashes(idx.rctx, rr.id, true) || [] : []);
  const missing = [];
  for (const h of new Set(itemHashes)) if (!have.has(h) || !stored.has(k16Of(h)) || lost.has(h)) missing.push(h);
  return missing;
}

function guessId(src) {
  if (src.idHint && /^claude-(local|archive)$/.test(src.kind) && src.surface !== 'subagent')
    return 'claude:local:' + src.idHint;
  if (src.idHint && src.surface === 'subagent') return (src.app || 'claude') + ':subagent:' + src.idHint;
  return (src.app || 'source') + ':' + (src.idHint || path.basename(String(src.path || '')));
}

function recentMs(ctx, opts) {
  const min = opts.liveSkipMinutes != null ? opts.liveSkipMinutes : _config.get(ctx, 'conv.liveSkipMinutes');
  return Number(min) > 0 ? Number(min) * 60000 : 0;
}

function isLive(ctx, src, opts) {
  const mb = opts.liveSkipMb != null ? opts.liveSkipMb : _config.get(ctx, 'conv.liveSkipMb');
  const bytes = Number(mb) > 0 ? Number(mb) * 1048576 : 0;
  const now = typeof opts.nowMs === 'number' ? opts.nowMs : Date.now();
  return bytes > 0 && (src.size || 0) > bytes && now - (src.mtimeMs || 0) < recentMs(ctx, opts);
}

// Was this source written in the last conv.liveSkipMinutes, and after the index read it (`indexedMs`)? Its file is looked
// at again: a long check outlives the listing.
// A store that keeps many conversations in one file and no time of their own says nothing about one of them.
function writtenLately(ctx, src, indexedMs, opts) {
  let fileMs = 0;
  try {
    fileMs = fs.statSync(src.path).mtimeMs;
  } catch {
    /* gone since the listing: its own time counts */
  }
  const own = src.mtimeMs || 0;
  if (src.subId && own === fileMs) return false;
  const last = src.subId ? own : Math.max(own, fileMs);
  const now = typeof opts.nowMs === 'number' ? opts.nowMs : Date.now();
  return last !== indexedMs && now - last < recentMs(ctx, opts);
}

// Why this gap is no fault of the index, or null: 'too-large' or 'writing'.
function leftOutReason(ctx, src, res, opts) {
  const g = res.gap;
  if (g.tooLarge) return res.intact ? 'too-large' : null;
  // A live transcript was compared up to its indexed end only, and a source that shrank lost what the index had.
  if (res.counted.live || res.shrank || !g.kinds.every((k) => BEHIND_KINDS.has(k))) return null;
  return writtenLately(ctx, src, res.indexedMs, opts) ? 'writing' : null;
}

// What the index's own records of a row lack, without a look at its source: the chunk file, the images, the raw items.
function recordGaps(ctx, idx, row, rr, kinds, detail) {
  const chunksOk = !!row && row.chunks > 0 && convindex.chunkBytesOk(ctx, row);
  if (!chunksOk) kinds.push('chunks');
  else if (idx.deep) {
    const file = convindex.chunkPath(ctx, row.id);
    if (convindex.readChunks(file).length !== row.chunks || !chunksSound(file)) {
      kinds.push('chunks');
      detail.damaged = true;
    }
  }
  const want = row.images || 0;
  if (want) {
    const named = chunksOk ? chunkImages(ctx, row.id) : new Map();
    if (named.size !== want) {
      kinds.push('images');
      detail.images = { source: want, index: named.size };
    }
    let notStored = 0;
    for (const [h, mt] of named) {
      const file = _images.storeFind(idx.storeDir, h, mt);
      if (!file || (idx.deep && !imageSound(file, h))) notStored++;
      if (file && idx.deep && !imageSound(file, h)) detail.damaged = true;
    }
    if (notStored) {
      kinds.push('image-store');
      detail.imagesNotStored = notStored;
    }
  }
  if (idx.rawOn && rr && rr.items) {
    const refs = rawRefHashes(idx.rctx, rr.id) || [];
    const stored = idx.stored();
    const missing = refs.length < rr.items ? rr.items - refs.length : 0;
    let notStored = 0;
    for (const h of new Set(refs)) if (!stored.has(k16Of(h))) notStored++;
    const rawFile = convindex.chunkPath(idx.rctx, rr.id);
    const damaged =
      idx.deep && rr.chunks && (convindex.readChunks(rawFile).length < rr.chunks || !chunksSound(rawFile));
    if (damaged) detail.damaged = true;
    if (missing || notStored || damaged) {
      kinds.push('raw');
      detail.raw = { items: rr.items, missing: missing + notStored };
    }
  }
}

// A chat whose source is gone: the index is the only place that has it, so its files are looked at. A raw file that is
// shorter than its row says, or was cut before its row was made anew (rawFromFiles), lost items for good.
function checkGone(ctx, idx, row) {
  const kinds = [];
  const detail = {};
  const rr = idx.rawMeta ? idx.rawMeta.sources[row.id] || null : null;
  recordGaps(ctx, idx, row, rr, kinds, detail);
  if (idx.rawOn && rr && rr.chunks && (rr.rawScheme !== convindex.RAW_SCHEME || !rawFileWhole(idx, rr))) {
    if (!kinds.includes('raw')) kinds.push('raw');
  }
  if (!kinds.length) return null;
  return Object.assign(
    { id: row.id, app: row.app || null, file: path.basename(String(row.path || '')), kinds: kinds, gone: true },
    row.surface === 'subagent' ? { surface: 'subagent' } : {},
    detail,
  );
}

// Check one source. Returns { id, gap: null | {...}, counted: {...} }.
function checkSource(ctx, idx, src, opts) {
  const key = conversations.sourceKey(src);
  // A session that moved into the archive or back keeps its row under the other path until the index reads it again.
  const alias = src.aliasPath
    ? path.resolve(src.aliasPath)
    : src.subId
      ? null
      : conversations.archivedOfLive(ctx, src.path);
  const row = idx.byKey.get(key) || (alias && idx.byKey.get(alias)) || null;
  const rawDeferred = idx.scan.deferred[key] || null;
  const deferred = rawDeferred && rawDeferred.reason !== 'live' ? rawDeferred : null;
  const c = {
    inIndex: !!row,
    inRaw: false,
    live: false,
    deferred: !!deferred,
    unreadable: false,
    empty: false,
    read: false,
  };
  const kinds = [];
  const detail = {};
  let id = row ? row.id : null;
  let intact = false; // true only once every check was run and passed
  const rr = row && idx.rawMeta ? idx.rawMeta.sources[row.id] || null : null;
  c.inRaw = !!rr;
  const done = () => ({
    id: id || guessId(src),
    counted: c,
    indexedMs: row ? row.mtimeMs : null,
    intact: intact,
    shrank: !!row && typeof row.size === 'number' && row.size > (src.size || 0),
    gap: kinds.length
      ? Object.assign(
          { id: id || guessId(src), app: src.app || null, file: path.basename(String(src.path || '')), kinds: kinds },
          src.surface === 'subagent' ? { surface: 'subagent' } : {},
          detail,
        )
      : null,
  });
  // A source that runs died reading is left alone until it changes: reading it here could die too.
  const gaveUp =
    !!deferred &&
    deferred.reason === 'killed' &&
    deferred.size === src.size &&
    deferred.mtimeMs === src.mtimeMs &&
    (deferred.attempts || 0) >= KILLED_GIVE_UP;
  if (gaveUp) {
    if (!row) kinds.push('not-indexed');
    kinds.push('deferred');
    detail.deferred = 'killed';
    return done();
  }
  const live = isLive(ctx, src, opts);
  // One over the size limit goes on to the read, which says so: no later run picks it up.
  if (live && !row && !((src.size || 0) > conversations.streamLimit(ctx, opts))) {
    kinds.push('not-indexed');
    return done();
  }
  const livePrefix = live && !!row && typeof row.size === 'number' && row.size > 0 && row.size <= (src.size || 0);
  if (livePrefix) {
    c.live = true;
    c.behindBytes = (src.size || 0) - row.size;
  }
  const chunksOk = row && row.chunks > 0 && convindex.chunkBytesOk(ctx, row);
  const unchanged =
    !!row &&
    row.mtimeMs === src.mtimeMs &&
    row.size === src.size &&
    row.imageScheme === convindex.IMAGE_SCHEME &&
    (!idx.rawOn || rawRowFresh(idx, rr, src, key));
  // The checks from the index's own records (they were made from these bytes).
  const checkRecords = () => {
    recordGaps(ctx, idx, row, rr, kinds, detail);
    intact = !kinds.length;
  };
  if (!opts.deep && !livePrefix && unchanged) {
    checkRecords();
    return done();
  }
  // Read the source again: what it holds now, against what the index keeps.
  c.read = true;
  const items = [];
  let conv;
  try {
    const loadOpts = {
      rawSink: idx.rawOn
        ? (it) => {
            items.push(sha256(it.text));
          }
        : undefined,
    };
    if (livePrefix) loadOpts.endByte = row.size;
    conv = conversations.load(ctx, src, loadOpts);
    if (idx.rawOn) {
      const warnings = [];
      convindex.rawToolResultFiles(src, (it) => items.push(sha256(it.text)), warnings);
    }
  } catch (e) {
    c.unreadable = true;
    if (e && e.code === 'CONV_TOO_LARGE') {
      if (unchanged) checkRecords(); // all there is to check: it cannot be read again
      detail.tooLarge = true;
      detail.bytes = src.size || 0;
      detail.indexedTo = (row && row.updatedAt) || null;
    }
    kinds.unshift('unreadable');
    detail.error = String((e && e.message) || e)
      .split('\n')[0]
      .slice(0, 160);
    return done();
  }
  id = row ? row.id : conv.id;
  const srcImages = _images
    .wanted(conv.messages)
    .map((im) => im.hash)
    .filter(Boolean);
  const msgs = conv.counts.messages;
  const nothing = !msgs && !items.length && !srcImages.length;
  // The app cut the chat short, and the index kept what it had: a row may hold more than its source, never less.
  const held = row && row.held;
  if (held || (row && idx.deep && unchanged)) recordGaps(ctx, idx, row, rr, kinds, detail);
  if (held && nothing) return done();
  if (nothing || (!row && !Array.isArray(opts.sources) && !convindex.hasChunkText(conv))) {
    c.empty = true;
    return done();
  }
  if (!row) {
    kinds.push('not-indexed');
    if (deferred) kinds.push('deferred');
    detail.source = { messages: msgs, images: srcImages.length, rawItems: items.length };
    return done();
  }
  if (msgs && !chunksOk && !kinds.includes('chunks')) kinds.push('chunks');
  const idxMsgs = (held ? held.messages : row.counts && row.counts.messages) || 0;
  if (msgs !== idxMsgs) {
    kinds.push('messages');
    detail.messages = { source: msgs, index: idxMsgs };
  }
  if (typeof row.hash === 'string' && row.hash && typeof conv.hash === 'string' && conv.hash !== row.hash) {
    kinds.push('content');
    detail.content = { source: conv.hash.slice(0, 12), index: row.hash.slice(0, 12) };
  }
  const named = chunksOk ? chunkImages(ctx, row.id) : new Map();
  const srcFp = fingerprint(srcImages);
  const idxFp = fingerprint(Array.from(named.keys()));
  if (!kinds.includes('images') && (held ? srcImages.some((h) => !named.has(h)) : srcFp !== idxFp)) {
    kinds.push('images');
    detail.images = { source: new Set(srcImages).size, index: named.size, sourceFp: srcFp, indexFp: idxFp };
  }
  let notStored = 0;
  for (const h of new Set(srcImages)) if (!_images.storeFind(idx.storeDir, h, named.get(h))) notStored++;
  if (notStored && !kinds.includes('image-store')) {
    kinds.push('image-store');
    detail.imagesNotStored = notStored;
  }
  if (idx.rawOn && !kinds.includes('raw')) {
    const missing = rawMissing(idx, rr, items);
    if (missing.length) {
      kinds.push('raw');
      detail.raw = { items: new Set(items).size, missing: missing.length };
    }
  }
  intact = !kinds.length && !c.behindBytes;
  if (deferred && kinds.length) kinds.push('deferred');
  return done();
}

// verify(ctx, { apps, deep, sources, raw, maxGaps }) -> report. `sources` checks just those (a session's
// transcripts); otherwise every source discovery finds, without its per-app and total caps.
function verify(ctx, opts) {
  opts = opts || {};
  // A caller checking many sessions in a row (bulk archive) opens the index once and passes it in.
  const idx = opts.index || openIndex(ctx, opts);
  const sources = Array.isArray(opts.sources)
    ? opts.sources
    : conversations.discover(ctx, {
        apps: opts.apps && opts.apps.length ? opts.apps : null,
        excludeSubagents: !!opts.excludeSubagents,
        perAppBudget: Number.MAX_SAFE_INTEGER,
        sourceBudget: Number.MAX_SAFE_INTEGER,
      });
  const maxGaps = opts.maxGaps > 0 ? opts.maxGaps : MAX_GAPS;
  const report = {
    ok: true,
    indexed: !!idx.meta,
    deep: !!opts.deep,
    raw: idx.rawOn ? (idx.rawMeta ? 'on' : 'empty') : 'off',
    totals: emptyCounts(),
    apps: {},
    gaps: [],
    gapsDropped: 0,
    gapKinds: {},
    leftOut: [],
    // [{ app, path, error, part? }]: not read; `part`: read, but not all of it
    stores: (sources.storeIssues || [])
      .map((s) => ({ app: s.app, path: s.path, error: s.error }))
      .concat((sources.storeWarnings || []).map((s) => ({ app: s.app, path: s.path, error: s.error, part: true }))),
  };
  if (idx.damagedMeta.length) report.damagedMeta = idx.damagedMeta;
  if (report.stores.length || idx.damagedMeta.length) report.ok = false;
  const addGap = (gap) => {
    report.ok = false;
    gap.kinds.forEach((k) => (report.gapKinds[k] = (report.gapKinds[k] || 0) + 1));
    if (report.gaps.length < maxGaps) report.gaps.push(gap);
    else report.gapsDropped++;
  };
  // Without an index there is nothing that could be a few minutes behind.
  const strict = Array.isArray(opts.sources) || !idx.meta;
  const seenRows = new Set();
  let done = 0;
  for (const src of sources) {
    done++;
    if (opts.onProgress && done % 500 === 0) opts.onProgress({ done: done, total: sources.length });
    const bucket = bucketOf(src);
    const a = report.apps[bucket] || (report.apps[bucket] = emptyCounts());
    const res = checkSource(ctx, idx, src, opts);
    const why = res.gap && !strict ? leftOutReason(ctx, src, res, opts) : null;
    seenRows.add(res.id);
    for (const t of [a, report.totals]) {
      t.discovered++;
      if (res.counted.inIndex) t.inIndex++;
      if (res.counted.inRaw) t.inRaw++;
      if (res.counted.live) t.live++;
      if (res.counted.deferred) t.deferred++;
      if (res.counted.unreadable) t.unreadable++;
      if (res.counted.empty) t.empty++;
      if (res.counted.read) t.read++;
      if (why) t.leftOut++;
      else if (res.gap) t.gaps++;
      else t.clean++;
    }
    if (why) {
      if (report.leftOut.length < maxGaps) report.leftOut.push(Object.assign({ reason: why }, res.gap));
    } else if (res.gap) addGap(res.gap);
  }
  // Conversations only the index holds now (their source is gone): kept, and not a gap while their own files are whole.
  if (!Array.isArray(opts.sources) && !(opts.apps && opts.apps.length) && !opts.excludeSubagents && idx.meta) {
    let indexOnly = 0;
    for (const id of Object.keys(idx.meta.sources)) {
      if (seenRows.has(id)) continue;
      indexOnly++;
      const row = idx.meta.sources[id];
      const gap = row && row.id === id ? checkGone(ctx, idx, row) : null;
      if (gap) addGap(gap);
    }
    report.indexOnly = indexOnly;
  }
  return report;
}

export { GAP_KINDS, MAX_GAPS, verify, openIndex, fingerprint, checkSource };
