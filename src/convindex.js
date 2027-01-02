// Cross-app conversation retrieval: a local, incremental index over every chat keyflip can
// read (src/conversations.js). Nothing is uploaded. Text is stored 0600 under
// <configDir>/conv-index/, which secretpaths registers as a SECRET_DIR, so it never enters
// keyflip's git repo, metadata backups or `migrate`.
//
// Design notes (best practice, zero runtime deps):
//   * One directory per conversation (`chunks/<key>.jsonl`) instead of one giant file: a
//     changed chat rewrites only its own slice, and a search streams sources it needs.
//   * Lexical ranking is BM25 (src/bm25.js) over ALL documents. A per-source token sidecar
//     (`tokens/<key>.t32`: per chunk len + [token hash, tf]) is written with the chunks, so a
//     query compares 32-bit hashes instead of re-tokenizing 150 MB of text; df/avgdl stay exact
//     because every chunk is scanned. The sidecar is derived data and can be rebuilt from chunks.
//   * Embeddings are OPT-IN (`--semantic`). Vectors are per-source Float32LE files, keyed by
//     an embedding-space hash (url+model). A changed conversation reuses the unchanged
//     prefix's vectors, so an append-only chat only embeds its new turns.
//   * A remote embedding endpoint is treated as untrusted: text is secret-scanned/redacted
//     before it leaves the machine. Localhost (the Ollama default) keeps full fidelity.
//   * `--hybrid` fuses lexical + vector rankings with Reciprocal Rank Fusion.
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import childProcess from 'child_process';
import { fileURLToPath } from 'url';
import { promisify } from 'util';
import * as conversations from './conversations.js';
import * as _images from './convimages.js';
import * as _convaccounts from './convaccounts.js';
import * as _bm25 from './bm25.js';
import * as _embed from './embed.js';
import { makeEmbedLink, FastPathDue } from './embedlink.js';
import * as _secretscan from './secretscan.js';
import { maskOutbound } from './outboundmask.js';
import { cutShown, maskTitle, partOf } from './remotemask.js';
import * as _remoteview from './remoteview.js';
import * as _leakclass from './leakclass.js';
import * as _pii from './pii.js';
import * as _convkeep from './convkeep.js';
import * as _convmask from './convmask.js';
import * as _fsutil from './fsutil.js';
import * as _writeindex from './writeindex.js';
import * as _config from './config.js';
import * as _profanity from './profanity.js';
import * as _profanityModel from './profanity-model.js';
import * as _convscrub from './convscrub.js';
import * as _convraw from './convraw.js';
import * as _convmine from './convmine.js';
import * as _gzlines from './gzlines.js';
import * as _convforget from './convforget.js';
import * as _ledger from './ledger.js';
import * as _convbits from './convbits.js';
import * as _convsummary from './convsummary.js';
import * as _imagevec from './convimagevec.js';
import * as _lockfile from './lockfile.js';
import * as _warpcopy from './warpcopy.js';
import * as _lockowner from './lockowner.js';
import { pidAlive } from './pid.js';

const fsOpen = promisify(fs.open);
const fsRead = promisify(fs.read);
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const SCHEMA_VERSION = 1;
// Bump when the way a conversation id is derived changes. A row written by an older scheme
// is re-parsed once (so its id is re-derived) instead of being reused with the old id.
const ID_SCHEME = 2;
// Bump when the way text is cut into chunks changes. The reuse paths compare mtime/size, so
// without this an unchanged transcript would keep serving chunks cut by the old rules.
// 2: whole turns (question + its answer) instead of ~1400-char windows.
// 3: each chunk says which parts of it a tool or an app wrote (`tr`). A remote client gets text only from rows of this
//    scheme (src/remoteview.js). The text of the chunks is the same as in 2.
// Not bumped for the tool-output cap below: a tool payload only exists in a Cursor message, and
// the flag changes that conversation's hash, so those sources re-chunk on their own — bumping
// here would re-parse all 142 MB of this machine's transcripts to change nothing.
const CHUNK_SCHEME = 3;
// FAB-2914 D1: a row read while the image store was open (its images are in `<configDir>/images`).
// 3: attached files, and words of the person that older versions left out; 4: the same for the other apps (FAB-3638)
const IMAGE_SCHEME = 4;
const INDEX_DIR = 'conv-index';
const CHUNK_TARGET = 1400; // characters per chunk
// A tool result (Cursor keeps it inside the message) is searchable by its head; the tail of a
// `cat` of a large file is not what anyone is looking for, and it would eat the chunk budget.
const MACHINE_CAP = 800;
const CHUNK_OVERLAP = 180; // only for a single oversized message
const EMBED_BATCH = 32;
const EMBED_MAX_CHARS = 6000;
// Flush meta.json periodically while embedding so an interrupted or background pass makes
// every completed conversation immediately searchable instead of waiting for all 2k sources.
// How often an embedding run refreshes embed.lock (progress for `conv status`, liveness). The meta.json
// checkpoint cadence is separate and configurable (conv.embedCheckpointSources / conv.embedCheckpointSec): on a
// large index one meta.json write is tens of MB and takes seconds, so it must not follow every conversation.
const EMBED_LOCK_REFRESH_MS = 15000;
// `conv status` starts no program, so on macOS it cannot always tell the owner of an embed.lock from a process that
// got its number later. It then calls a lock without a heartbeat for 2 hours stale. No lock is taken over by age.
const EMBED_LOCK_STALE_MS = 2 * 60 * 60 * 1000;
const META_LOCK_STALE_MS = 30 * 1000;
const META_LOCK_WAIT_MS = 5 * 1000;
const EMBED_RATE_WINDOW_MS = 60 * 60 * 1000;
const EMBED_RATE_MAX_BYTES = 64 * 1024;
const SAME_SPACE_MEDIAN_MIN = 0.9999;
const SAME_SPACE_MIN_COSINE = 0.995;
const SAME_SPACE_SAMPLE_MAX = 16;
const PARTIAL_CHECKPOINT_BATCHES = 25;
const PARTIAL_CHECKPOINT_MS = 120 * 1000;
const SHARD_MAX = 16;
const DEFAULT_QWEN_QUERY_INSTRUCTION =
  'Given a search query, retrieve relevant passages from past conversations that answer it.';

// Rank fusion between the lexical (BM25) list and the semantic (vector) list.
//
// RRF's classic k=60 assumes an ensemble of *many* result lists. With only two lists of very
// different precision it flattens the rank so hard that "appears deep in both lists" outranks
// "rank 1 in one": 1/(60+21) twice beats 1/(60+1). Measured over 1856 live conversations the
// shipped k=60 gave hybrid search a hit@1 of 0.33 against BM25's 0.60 — the fusion was
// destroying the stronger retriever, and hybrid is the default mode of `conv search`.
//
// A small constant keeps the rank meaningful, and the semantic list carries less weight, so
// BM25 stays in front and the vector only promotes what it agrees with (and fills in when
// BM25 returns little). Measured on 109 verbatim and 38 paraphrased live queries, through the
// shipped search path: hybrid now ties BM25 on hit@1/hit@5 (0.596/0.798 verbatim, 0.447/0.763
// paraphrased) instead of trailing it (0.330/0.587 and 0.395/0.684). Every more aggressive
// weighting was measured too and lost: equal weights drop verbatim hit@1 to 0.486, and a
// vector-only ranking breaks 41 of the 109 queries BM25 got right.
//
// That holds for the small embedding models. With Qwen3-VL-Embedding-8B the vectors are the sharper list (FAB-3638: 193
// questions over about 8,000 chunks, hit@1 / hit@5 / hit@10 / MRR): 1:0.25 gave 0.497 / 0.710 / 0.777 / 0.606, 1:2 gave
// 0.720 / 0.917 / 0.953 / 0.804. So the weight belongs to the model of the space that was searched: rrfWeightsFor().
const RRF_K = 2;
const RRF_WEIGHTS = [1, 0.25]; // list 0 = lexical, list 1 = semantic
const RRF_WEIGHTS_QWEN = [1, 2];
// A chunk without a vector can only come from the word list, and heavy vectors would push it off the page for that
// reason alone: they lead only when at least this share of the searched chunks has a vector.
const RRF_LEAD_COVERAGE = 0.99;
// When the server of the chosen vector store gives no query vector, the other store answers only if it has vectors for
// at least this share of the main layer's chunks.
const FALLBACK_COVERAGE = 0.5;

// A context may point at another index directory: the raw layer (FAB-2914 D2) is a second index of the same
// shape under `conv-index/raw/`, so the chunk, token, meta and lexical code serves both.
function dirOf(ctx) {
  return ctx.convIndexDir || path.join(ctx.configDir, INDEX_DIR);
}
function metaPath(ctx) {
  return path.join(dirOf(ctx), 'meta.json');
}
function metaLockPath(ctx) {
  return path.join(dirOf(ctx), 'meta.lock');
}
function buildLockPath(ctx) {
  return path.join(dirOf(ctx), 'build.lock');
}
function parseShard(raw) {
  if (raw == null || raw === '') return null;
  let k;
  let n;
  if (typeof raw === 'object') {
    k = Number(raw.k);
    n = Number(raw.n);
  } else {
    const m = /^(\d+)\/(\d+)$/.exec(String(raw).trim());
    if (!m) throw new Error("invalid --shard '" + raw + "' (expected k/n with 1 <= k <= n <= " + SHARD_MAX + ')');
    k = parseInt(m[1], 10);
    n = parseInt(m[2], 10);
  }
  if (!Number.isInteger(k) || !Number.isInteger(n) || n < 1 || n > SHARD_MAX || k < 1 || k > n) {
    throw new Error(
      "invalid --shard '" +
        (typeof raw === 'object' ? String(k) + '/' + String(n) : raw) +
        "' (expected k/n with 1 <= k <= n <= " +
        SHARD_MAX +
        ')',
    );
  }
  return { k: k, n: n, label: k + '/' + n };
}
function validateEmbedUrl(raw) {
  if (raw == null || raw === '') return null;
  const s = String(raw).trim();
  if (!s) return null;
  let u;
  try {
    u = new URL(s);
  } catch (e) {
    throw new Error('invalid --embed-url: ' + s, { cause: e });
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error('invalid --embed-url (expected http:// or https://): ' + s);
  }
  return s;
}
function normalizeHoldFiles(holdFiles) {
  if (!holdFiles) return [];
  const arr = Array.isArray(holdFiles) ? holdFiles : [holdFiles];
  const out = [];
  for (const item of arr) {
    const s = typeof item === 'string' ? item.trim() : '';
    if (s && out.indexOf(s) === -1) out.push(s);
  }
  return out;
}
function activeHoldFile(holdFiles) {
  const list = normalizeHoldFiles(holdFiles);
  for (const file of list) {
    try {
      if (fs.existsSync(file)) return file;
    } catch {
      /* treat unreadable path as absent */
    }
  }
  return null;
}
function shardIndexOf(id, n) {
  return crypto.createHash('sha1').update(String(id)).digest().readUInt32BE(0) % n;
}
function sourceInShard(id, shard) {
  if (!shard) return true;
  return shardIndexOf(id, shard.n) === shard.k - 1;
}
function parseShardLockFilename(name) {
  const m = /^embed-(\d+)of(\d+)\.lock$/.exec(String(name || ''));
  if (!m) return null;
  const k = parseInt(m[1], 10);
  const n = parseInt(m[2], 10);
  if (!Number.isInteger(k) || !Number.isInteger(n) || n < 1 || n > SHARD_MAX || k < 1 || k > n) return null;
  return { k: k, n: n, label: k + '/' + n };
}
function embedLockPath(ctx, shard) {
  const s = shard ? parseShard(shard) : null;
  return path.join(dirOf(ctx), s ? 'embed-' + s.k + 'of' + s.n + '.lock' : 'embed.lock');
}
function embedRatePath(ctx, spaceHash) {
  return spaceHash ? spaceRatePath(ctx, spaceHash) : path.join(dirOf(ctx), 'embed-rate.jsonl');
}
function embedUrlStatsPath(ctx) {
  return path.join(dirOf(ctx), 'embed-url-stats.json');
}
function spacesDir(ctx) {
  return path.join(dirOf(ctx), 'spaces');
}
function spaceDir(ctx, hash) {
  return path.join(spacesDir(ctx), hash);
}
function spaceVectorsDir(ctx, hash) {
  return path.join(spaceDir(ctx, hash), 'vectors');
}
function spaceVectorPath(ctx, hash, id, dtype) {
  return path.join(spaceVectorsDir(ctx, hash), keyOf(id) + (dtype === 'f16' ? '.f16' : '.f32'));
}
function spaceVecPath(ctx, hash) {
  return path.join(spaceDir(ctx, hash), 'vec.json');
}
function spaceVecLockPath(ctx, hash) {
  return path.join(spaceDir(ctx, hash), 'vec.lock');
}
function spaceRatePath(ctx, hash) {
  return path.join(spaceDir(ctx, hash), 'embed-rate.jsonl');
}
function spacePartialDir(ctx, hash) {
  return path.join(spaceDir(ctx, hash), 'partial');
}
function spacePartialVectorPath(ctx, hash, id) {
  return path.join(spacePartialDir(ctx, hash), keyOf(id) + '.f32');
}
function spacePartialMetaPath(ctx, hash, id) {
  return path.join(spacePartialDir(ctx, hash), keyOf(id) + '.json');
}
function spaceRawJournalPath(rctx, hash, shard) {
  const s = shard ? parseShard(shard) : null;
  return path.join(spaceDir(rctx, hash), s ? 'embed-' + s.k + 'of' + s.n + '.journal' : 'embed.journal');
}
function chunksDir(ctx) {
  return path.join(dirOf(ctx), 'chunks');
}
function vectorsDir(ctx) {
  return path.join(dirOf(ctx), 'vectors');
}
// The sources of the search that runs now, when it read them from a summary: that holds every key ready, and one search
// asks for all of them (search() sets this and lets go of it).
let keyedSources = null;
function keyOf(id) {
  const known = keyedSources && keyedSources[id];
  if (known) return known.key;
  return crypto.createHash('sha1').update(String(id)).digest('hex').slice(0, 16);
}
function chunkPath(ctx, id) {
  return path.join(chunksDir(ctx), keyOf(id) + '.jsonl');
}
function vectorPath(ctx, id) {
  return path.join(vectorsDir(ctx), keyOf(id) + '.f32');
}
function tokensDir(ctx) {
  return path.join(dirOf(ctx), 'tokens');
}
function tokenPath(ctx, id) {
  return path.join(tokensDir(ctx), keyOf(id) + '.t32');
}
function vocPath(ctx, id) {
  return path.join(tokensDir(ctx), keyOf(id) + '.voc');
}
function tokenVersionPath(ctx) {
  return path.join(tokensDir(ctx), 'VERSION');
}
function prevMetaPath(ctx) {
  return metaPath(ctx) + '.prev';
}
function vocabCachePath(ctx) {
  return path.join(dirOf(ctx), 'vocab.cache');
}
function hashText(text) {
  return crypto.createHash('sha1').update(String(text)).digest('hex').slice(0, 16);
}

// Is the chunk what it was when it was written? A file of the right size can still be damaged.
const chunkSound = (c) => !c.h || hashText(c.text) === c.h;

function readMeta(ctx) {
  try {
    const m = JSON.parse(fs.readFileSync(metaPath(ctx), 'utf8'));
    // One of another keyflip version is no damage: it is made anew, not taken from an older copy.
    if (m && m.schemaVersion) return usableMeta(m);
  } catch (e) {
    if (!(e instanceof SyntaxError) && e.code !== 'ENOENT') return null;
  }
  // No index yet, or its file is gone or damaged. The rows of conversations whose app deleted them stand nowhere else, so
  // the copy from before the last write is read then.
  try {
    return usableMeta(JSON.parse(fs.readFileSync(prevMetaPath(ctx), 'utf8')));
  } catch {
    return null;
  }
}
const usableMeta = (m) =>
  m && m.schemaVersion === SCHEMA_VERSION && m.sources && typeof m.sources === 'object' ? m : null;

// ---- what a search reads instead of the full files (FAB-4937) --------------------------------
//
// `opts._read` holds what one search has read already, so its parts (the word search, the choice of the space, the
// vectors) share one copy of each file. `full` in it means: no summaries, the full files and a look at every vector
// file, as --exact does (it is the measure the fast path is compared with).

const NOTHING_READ = {
  recheck: false, // look at the vector files and keep what that finds in the summary
  unchecked: false, // the space was chosen without a look at the vector files
};

function searchReads(opts) {
  return (opts && opts._read) || freshReads({}, { full: !!(opts && opts.exact) });
}

function freshReads(reads, how) {
  return Object.assign(reads, { meta: new Map(), space: new Map(), chosen: undefined }, NOTHING_READ, how);
}

function searchMeta(ctx, reads) {
  const file = metaPath(ctx);
  if (reads.meta.has(file)) return reads.meta.get(file);
  let meta = reads.full ? null : _convsummary.readMeta(file, SCHEMA_VERSION);
  if (meta) {
    if (reads.keyed) keyedSources = meta.sources;
  } else {
    const stamp = _convsummary.stampOf(file);
    meta = readMeta(ctx);
    if (reads.recheck) reads.recheck = stamp;
    else if (meta && !(reads.full && _convsummary.isCurrent(file))) saveMetaSummary(ctx, stamp, meta, null);
  }
  reads.meta.set(file, meta);
  return meta;
}

function searchSpaceVec(ctx, hash, reads) {
  const file = spaceVecPath(ctx, hash);
  if (reads.space.has(file)) return reads.space.get(file);
  let doc = reads.full ? null : _convsummary.readSpace(file);
  if (!doc) {
    const stamp = _convsummary.stampOf(file);
    doc = stamp ? readSpaceVec(ctx, hash) : null;
    if (doc && !(reads.full && _convsummary.isCurrent(file))) {
      withoutFail(() =>
        withSpaceVecLock(ctx, hash, { timeoutMs: 0 }, function () {
          if (_convsummary.stampOf(file) === stamp) _convsummary.writeSpace(file, stamp, hash, doc);
        }),
      );
    }
  }
  reads.space.set(file, doc);
  return doc;
}

// A search that had to read the full file leaves the summary for the next one: only while the file is still the one
// it read (under the lock of its writers), so a summary never brings back what `conv forget` just removed. A busy
// lock or a folder that cannot be written changes nothing.
function saveMetaSummary(ctx, stamp, meta, checked) {
  const file = metaPath(ctx);
  withoutFail(() =>
    withMetaLock(ctx, { timeoutMs: 0 }, function () {
      if (stamp && _convsummary.stampOf(file) === stamp) _convsummary.writeMeta(file, stamp, meta, keyOf, checked);
    }),
  );
}

function withoutFail(fn) {
  try {
    fn();
  } catch {
    /* derived data: the full files answer */
  }
}

function makeLockToken() {
  return process.pid + '-' + Date.now() + '-' + crypto.randomBytes(6).toString('hex');
}

function privateDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    /* best-effort (Windows) */
  }
}

function ensureSpaceDirs(lctx, hash) {
  privateDir(dirOf(lctx));
  privateDir(spacesDir(lctx));
  privateDir(spaceDir(lctx, hash));
  privateDir(spaceVectorsDir(lctx, hash));
}

function ensureSpacePartialDir(lctx, hash) {
  privateDir(dirOf(lctx));
  privateDir(spacesDir(lctx));
  privateDir(spaceDir(lctx, hash));
  privateDir(spacePartialDir(lctx, hash));
}

function listSpaceDirs(lctx) {
  let entries;
  try {
    entries = fs.readdirSync(spacesDir(lctx), { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((d) => d.isDirectory() && /^[0-9a-f]{16}$/.test(d.name))
    .map((d) => d.name)
    .sort();
}

function readSpaceVec(lctx, hash) {
  try {
    const doc = JSON.parse(fs.readFileSync(spaceVecPath(lctx, hash), 'utf8'));
    if (doc && typeof doc === 'object' && doc.rows && typeof doc.rows === 'object' && !Array.isArray(doc.rows)) {
      return doc;
    }
  } catch {
    /* no space vec.json yet */
  }
  return null;
}

function withLockFile(file, opts, fn) {
  if (typeof opts === 'function') {
    fn = opts;
    opts = {};
  }
  opts = opts || {};
  const waitMs = typeof opts.timeoutMs === 'number' && opts.timeoutMs >= 0 ? opts.timeoutMs : META_LOCK_WAIT_MS;
  const deadline = Date.now() + waitMs;
  const dir = path.dirname(file);
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch {
    /* best-effort */
  }
  const token = makeLockToken();
  const startedMs = Date.now();
  function lockText() {
    return JSON.stringify({ pid: process.pid, at: startedMs, updatedAt: Date.now(), token: token }) + '\n';
  }
  // The raw text of the lock while it is still ours, else null.
  function ownText() {
    const raw = _lockfile.readRaw(file);
    const cur = raw === null ? null : _lockfile.parseLock(raw);
    return cur && cur.token === token ? raw : null;
  }
  function refreshLock() {
    try {
      const raw = ownText();
      if (raw !== null) _lockfile.replaceLockFile(file, raw, lockText());
    } catch {
      /* best-effort */
    }
  }
  function isLive(cur) {
    return !!cur.pid && _lockowner.ownerLive(cur.pid, Number(cur.updatedAt || cur.at || 0));
  }
  let acquired = false;
  for (;;) {
    try {
      acquired = _lockfile.claimLockFile(file, lockText(), isLive).acquired;
    } catch {
      try {
        fs.mkdirSync(dir, { recursive: true });
      } catch {
        /* ignore */
      }
    }
    if (acquired || Date.now() >= deadline) break;
    sleepSync(Math.max(1, Math.min(20, deadline - Date.now())));
  }
  // Never run the critical section unlocked: if the lock could not be acquired within the
  // deadline, skip the write rather than risking a lockless overwrite.
  if (!acquired) return { acquired: false, skipped: true };
  try {
    return { acquired: true, value: fn(refreshLock) };
  } finally {
    try {
      const raw = ownText();
      if (raw !== null) _lockfile.removeLockFile(file, raw);
    } catch {
      /* ignore */
    }
  }
}

function withMetaLock(ctx, opts, fn) {
  return withLockFile(metaLockPath(ctx), opts, fn);
}

function withSpaceVecLock(lctx, hash, opts, fn) {
  privateDir(dirOf(lctx));
  privateDir(spacesDir(lctx));
  privateDir(spaceDir(lctx, hash));
  return withLockFile(spaceVecLockPath(lctx, hash), opts, fn);
}

function countStats(sources) {
  const stats = { sources: 0, chunks: 0, messages: 0, bytes: 0, byApp: Object.create(null) };
  Object.keys(sources).forEach((id) => {
    const s = sources[id];
    stats.sources++;
    stats.chunks += s.chunks || 0;
    stats.messages += (s.counts && s.counts.messages) || 0;
    stats.bytes += s.bytes || 0;
    const isSub = s.surface === 'subagent';
    const app = isSub ? (s.app || 'other') + ' (subagent)' : s.app || 'other';
    const a =
      stats.byApp[app] ||
      (stats.byApp[app] = isSub
        ? { sources: 0, chunks: 0, messages: 0, bytes: 0, surface: 'subagent' }
        : { sources: 0, chunks: 0, messages: 0, bytes: 0 });
    a.sources++;
    a.chunks += s.chunks || 0;
    a.messages += (s.counts && s.counts.messages) || 0;
    a.bytes += s.bytes || 0;
  });
  return stats;
}

function countProfanityMasked(sources) {
  let n = 0;
  Object.keys(sources || {}).forEach((id) => {
    n += (sources[id] && sources[id].profanityMasked) || 0;
  });
  return n;
}

function countProfanityModelMasked(sources) {
  let n = 0;
  Object.keys(sources || {}).forEach((id) => {
    n += (sources[id] && sources[id].profanityModelMasked) || 0;
  });
  return n;
}

// Write `meta.json` under `meta.lock` and reconcile concurrent updates from disk:
//   * Never writes unlocked if `meta.lock` cannot be acquired within the wait window.
//   * Any source added on disk by a concurrent lexical build while an embedding worker was running
//     is preserved (unless this build explicitly removed it in `opts.removedIds`).
//   * Any source deleted by a concurrent full lexical build (present in `opts.baseline`, now absent
//     from `onDisk.sources` or missing its chunk file on disk) is dropped so a worker checkpoint
//     never resurrects a deleted conversation.
//   * Any source whose on-disk row is newer (`mtimeMs` greater, or different `hash`/`chunkBytes`
//     written by a concurrent lexical pass while this writer held an older snapshot) wins over the
//     stale in-memory row so a worker checkpoint never reverts newly re-parsed chunks.
//   * Any source whose hash/chunks match on disk and in memory preserves completed `vec` progress.
function writeMeta(ctx, meta, opts) {
  opts = opts || {};
  const removedIds = opts.removedIds instanceof Set ? opts.removedIds : null;
  const baseline = opts.baseline instanceof Map ? opts.baseline : null;
  const ownedShard = opts.shard ? parseShard(opts.shard) : null;
  const lockRes = withMetaLock(ctx, { timeoutMs: opts.metaLockTimeoutMs }, function (refreshMetaLock) {
    if (typeof opts.beforeMerge === 'function') opts.beforeMerge(refreshMetaLock);
    const onDisk = readMeta(ctx);
    if (onDisk && onDisk.sources && meta && meta.sources) {
      if (opts.checkpoint === true) {
        // Drop any source from the worker snapshot that a concurrent full lexical build removed.
        Object.keys(meta.sources).forEach((id) => {
          const inOnDisk = !!onDisk.sources[id];
          const wasInBaseline = baseline ? baseline.has(id) : true;
          if (
            !inOnDisk &&
            ((ownedShard && !sourceInShard(id, ownedShard)) || wasInBaseline || !fs.existsSync(chunkPath(ctx, id)))
          ) {
            delete meta.sources[id];
          }
        });
      }
      const seen = new Map(); // id -> both rows: either one can know which chunks the vector file holds
      Object.keys(onDisk.sources).forEach((id) => {
        const diskRow = onDisk.sources[id];
        if (!diskRow) return;
        const memRow = meta.sources[id];
        seen.set(id, [memRow, diskRow]);
        if (!memRow) {
          // A source absent from `meta.sources` was either explicitly removed during this scan
          // (its file is gone) or added by a concurrent lexical build after our scan started.
          if (removedIds && removedIds.has(id)) return;
          if ((ownedShard && !sourceInShard(id, ownedShard)) || fs.existsSync(chunkPath(ctx, id))) {
            meta.sources[id] = diskRow;
          }
          return;
        }
        // A shard writer owns only sources mapped to its shard; on-disk rows for every other
        // shard are authoritative so concurrent shard checkpoints never clobber each other.
        if (ownedShard && !sourceInShard(id, ownedShard)) {
          meta.sources[id] = diskRow;
          return;
        }
        const diskNewerMtime =
          typeof diskRow.mtimeMs === 'number' && typeof memRow.mtimeMs === 'number' && diskRow.mtimeMs > memRow.mtimeMs;
        // If this write is an embedding checkpoint (`opts.checkpoint === true`) and a concurrent
        // lexical build rewrote the source on disk (different hash or chunkBytes), the on-disk
        // lexical state is authoritative — never overwrite it with the worker's start-time snapshot.
        const diskSig = String(diskRow.hash || '') + ':' + String(diskRow.chunkBytes || 0);
        const diskRewrittenDuringCheckpoint =
          opts.checkpoint === true &&
          diskRow.hash &&
          (baseline
            ? baseline.get(id) !== diskSig
            : !!memRow.hash && (diskRow.hash !== memRow.hash || diskRow.chunkBytes !== memRow.chunkBytes));
        if (diskNewerMtime || diskRewrittenDuringCheckpoint) {
          meta.sources[id] = diskRow;
          return;
        }
        const sameContent =
          (diskRow.hash
            ? diskRow.hash === memRow.hash
            : !memRow.hash && (diskRow.key || null) === (memRow.key || null)) &&
          diskRow.chunks === memRow.chunks &&
          diskRow.chunkBytes === memRow.chunkBytes &&
          (diskRow.redacted || 0) === (memRow.redacted || 0) &&
          (diskRow.profanitySig || null) === (memRow.profanitySig || null);
        if (!opts.force && diskRow.vec && sameContent) {
          const diskVecBetter =
            !memRow.vec ||
            (meta.embedding &&
              diskRow.vec.space === meta.embedding.space &&
              memRow.vec.space !== meta.embedding.space) ||
            (diskRow.vec.space === memRow.vec.space &&
              ((diskRow.vec.count || 0) > (memRow.vec.count || 0) || (diskRow.vec.off || 0) > (memRow.vec.off || 0)));
          if (diskVecBetter) {
            memRow.vec = diskRow.vec;
            delete memRow.oldVec;
          }
        }
      });
      if (!meta.embedding && onDisk.embedding) meta.embedding = onDisk.embedding;
      Object.keys(meta.sources).forEach((id) => settleOldVec(ctx, id, meta.sources[id], seen.get(id)));
      meta.stats = countStats(meta.sources);
      meta.profanityMasked = countProfanityMasked(meta.sources);
      meta.profanityModelMasked = countProfanityModelMasked(meta.sources);
    }
    const doWrite = () => writeMetaFile(ctx, meta, opts.keepPrevious === true && !(removedIds && removedIds.size));
    if (typeof opts.metaWriter === 'function') opts.metaWriter(metaPath(ctx), meta, doWrite);
    else doWrite();
  });
  return lockRes.acquired;
}

// meta.json and the search summary made from it, both under meta.lock. An index run keeps the file it replaces as
// meta.json.prev (a second name, no copy). Every other writer removes that: what was forgotten or masked must not stand
// in it.
function writeMetaFile(ctx, meta, keepPrevious) {
  const file = metaPath(ctx);
  const prev = prevMetaPath(ctx);
  try {
    if (!keepPrevious) fs.rmSync(prev, { force: true });
    else if (looksWhole(file)) {
      const tmp = prev + '.' + process.pid + '.tmp';
      fs.rmSync(tmp, { force: true });
      fs.linkSync(file, tmp);
      fs.renameSync(tmp, prev);
    }
  } catch {
    /* a disk without hard links keeps none */
  }
  _fsutil.atomicWriteChunks(metaPath(ctx), metaPieces(meta), 0o600);
  _convsummary.writeMeta(metaPath(ctx), _convsummary.stampOf(metaPath(ctx)), meta, keyOf);
}

// Does a meta.json look whole? A look at its first and last bytes: a cut or emptied one must not replace a good copy.
function looksWhole(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
  } catch {
    return false;
  }
  try {
    const size = fs.fstatSync(fd).size;
    const part = (from, n) => {
      const buf = Buffer.alloc(Math.min(n, size));
      fs.readSync(fd, buf, 0, buf.length, from);
      return buf.toString('latin1');
    };
    return part(0, 200).includes('"schemaVersion"') && /\}\s*$/.test(part(Math.max(0, size - 8), 8));
  } finally {
    fs.closeSync(fd);
  }
}

function metaReplacer(k, v) {
  if (k === '_embeddedChunks') return undefined;
  return v;
}

// meta.json as `JSON.stringify(meta, replacer, 2) + '\n'` would write it, byte for byte, but one
// source row at a time: with tens of thousands of rows the one-shot stringify allocated several
// times the file's size at once, which is exactly the spike the memory guard trips over.
function* streamMapFieldPieces(doc, mapKey, replacer) {
  const indent = (text, pad) => text.replace(/\n/g, '\n' + pad);
  const useReplacer = typeof replacer === 'function' ? replacer : null;
  let first = true;
  yield '{';
  for (const k of Object.keys(doc)) {
    const v = useReplacer ? useReplacer(k, doc[k]) : doc[k];
    if (v === undefined || typeof v === 'function' || typeof v === 'symbol') continue;
    yield (first ? '\n  ' : ',\n  ') + JSON.stringify(k) + ': ';
    first = false;
    if (k !== mapKey || !v || typeof v !== 'object' || Array.isArray(v)) {
      yield indent(JSON.stringify(v, useReplacer, 2), '  ');
      continue;
    }
    let opened = false;
    for (const id of Object.keys(v)) {
      const val = useReplacer ? useReplacer(id, v[id]) : v[id];
      const rowText = JSON.stringify(val, useReplacer, 2);
      if (rowText === undefined) continue;
      yield (opened ? ',\n    ' : '{\n    ') + JSON.stringify(id) + ': ' + indent(rowText, '    ');
      opened = true;
    }
    yield opened ? '\n  }' : '{}';
  }
  yield first ? '}\n' : '\n}\n';
}

function metaPieces(meta) {
  return streamMapFieldPieces(meta, 'sources', metaReplacer);
}

function spaceVecPieces(doc) {
  return streamMapFieldPieces(doc, 'rows', null);
}

function writeSpaceVec(lctx, hash, spaceInfo, updates, opts) {
  opts = opts || {};
  ensureSpaceDirs(lctx, hash);
  const lockRes = withSpaceVecLock(lctx, hash, { timeoutMs: opts.timeoutMs }, function () {
    const existing = readSpaceVec(lctx, hash);
    const doc = existing || {
      space: hash,
      model: (spaceInfo && spaceInfo.model) || '',
      host: (spaceInfo && spaceInfo.host) || '',
      url: (spaceInfo && spaceInfo.url) || '',
      dims: (spaceInfo && spaceInfo.dims) || 0,
      remote: !!(spaceInfo && spaceInfo.remote),
      rows: Object.create(null),
    };
    if (spaceInfo) {
      if (spaceInfo.model) doc.model = spaceInfo.model;
      if (spaceInfo.host) doc.host = spaceInfo.host;
      if (spaceInfo.url) doc.url = spaceInfo.url;
      if (typeof spaceInfo.dims === 'number') doc.dims = spaceInfo.dims;
      if (typeof spaceInfo.remote === 'boolean') doc.remote = spaceInfo.remote;
      if (spaceInfo.dtype) doc.dtype = spaceInfo.dtype;
    }
    if (updates instanceof Map) {
      updates.forEach((val, id) => {
        if (val === null) delete doc.rows[id];
        else if (val !== undefined) doc.rows[id] = val;
      });
    } else if (updates && typeof updates === 'object') {
      Object.keys(updates).forEach((id) => {
        const val = updates[id];
        if (val === null) delete doc.rows[id];
        else if (val !== undefined) doc.rows[id] = val;
      });
    }
    const file = spaceVecPath(lctx, hash);
    _fsutil.atomicWriteChunks(file, spaceVecPieces(doc), 0o600);
    _convsummary.writeSpace(file, _convsummary.stampOf(file), hash, doc);
  });
  return lockRes.acquired;
}

// Drop the vectors of these sources from every space store of the layer: files and vec.json rows, one vec.json
// write per space (rescrub drops a batch at a time). One space that cannot be changed does not stop the others.
// -> the files that still hold something of these sources: [{ file, what: 'search bits' | 'vector list', reason }]
function dropSourcesVectorsAllSpaces(lctx, ids) {
  const left = [];
  if (!ids || !ids.length) return left;
  for (const hash of listSpaceDirs(lctx)) {
    for (const id of ids) {
      try {
        fs.rmSync(spaceVectorPath(lctx, hash, id, 'f32'), { force: true });
        fs.rmSync(spaceVectorPath(lctx, hash, id, 'f16'), { force: true });
        fs.rmSync(spacePartialVectorPath(lctx, hash, id), { force: true });
        fs.rmSync(spacePartialMetaPath(lctx, hash, id), { force: true });
      } catch {
        /* best-effort */
      }
    }
    // The sign bits must go too: no vector file is opened, the other records
    // are copied into the same file. A missing bits file is fine.
    const bits = _convbits.dropSources(bitsFile(lctx, hash), ids);
    if (!bits.ok) left.push({ file: bitsFile(lctx, hash), what: 'search bits', reason: bits.detail || bits.reason });
    const doc = readSpaceVec(lctx, hash);
    const drop = new Map();
    ids.forEach(function (id) {
      if (doc && Object.prototype.hasOwnProperty.call(doc.rows, id)) drop.set(id, null);
    });
    // A summary of the present list without these sources names none of them; any other goes.
    if (drop.size || !_convsummary.isCurrent(spaceVecPath(lctx, hash))) {
      left.push(...dropSearchSummary(spaceVecPath(lctx, hash)));
    }
    if (!drop.size) continue;
    try {
      writeSpaceVec(lctx, hash, null, drop);
    } catch (e) {
      left.push({ file: spaceVecPath(lctx, hash), what: 'vector list', reason: (e && e.code) || 'write-failed' });
    }
  }
  return left;
}

// -> [] or the summary that is still on disk, in the form of dropSourcesVectorsAllSpaces()
function dropSearchSummary(sourceFile) {
  if (_convsummary.drop(_convsummary.fileFor(sourceFile))) return [];
  return [{ file: _convsummary.fileFor(sourceFile), what: 'index file', reason: 'delete-failed' }];
}

// One line for a person about a file dropSourcesVectorsAllSpaces() could not clean.
function leftOnDiskText(left, whose) {
  if (left.what === 'copy')
    return (
      "keyflip's own copy of " +
      whose +
      ' is still there: ' +
      left.file +
      ' (' +
      left.reason +
      '); no answer shows it, and if it is not yours to keep, remove it yourself'
    );
  if (left.what === 'index file') {
    return (
      'a file of ' +
      whose +
      ' is still on disk: ' +
      left.file +
      ' (' +
      left.reason +
      '); remove it yourself, the next build rewrites the rest'
    );
  }
  return left.what === 'search bits'
    ? 'the search bits of ' +
        whose +
        ' are still on disk: ' +
        left.file +
        ' (' +
        left.reason +
        '); delete that file, the next `keyflip conv index --embed` builds it again'
    : 'the entry of ' + whose + ' is still in the vector list: ' + left.file + ' (' + left.reason + ')';
}

function dropSourceVectorsAllSpaces(lctx, id) {
  return dropSourcesVectorsAllSpaces(lctx, [id]);
}

function emptyMeta() {
  return {
    schemaVersion: SCHEMA_VERSION,
    builtAt: null,
    embedding: null,
    stats: { sources: 0, chunks: 0, messages: 0, bytes: 0 },
    sources: Object.create(null),
  };
}

// ---- background embedding lock & worker ----------------------------------------------------

function embedLockBeat(raw) {
  return typeof raw.updatedAt === 'number' ? raw.updatedAt : raw.startedAt ? Date.parse(raw.startedAt) : 0;
}

// `checkProcess: true` may run `ps`. `display: true` is for a report: see EMBED_LOCK_STALE_MS.
function embedLockHolderAlive(raw, opts) {
  if (!raw) return false;
  const pid = Number(raw.pid);
  // PID 1 is init/launchd/systemd and can never be a detached keyflip worker.
  if (!(pid > 1)) return false;
  const beat = embedLockBeat(raw);
  const state = _lockowner.ownerState(pid, beat, { look: !!(opts && opts.checkProcess === true) });
  if (state === 'dead') return false;
  if (state === 'unknown' && opts && opts.display && beat > 0 && Date.now() - beat > EMBED_LOCK_STALE_MS) return false;
  if (pid === process.pid || pid === process.ppid) return true;
  if (opts && opts.checkProcess === true && process.platform !== 'win32') {
    try {
      const ps = childProcess.spawnSync('ps', ['-p', String(pid), '-o', 'comm='], {
        encoding: 'utf8',
        timeout: 500,
      });
      if (ps && ps.status === 0 && ps.stdout) {
        const comm = path.basename(ps.stdout.trim()).toLowerCase();
        const selfComm = path.basename(process.execPath || 'node').toLowerCase();
        if (comm && comm !== selfComm && !comm.includes('node')) {
          return false;
        }
      }
    } catch {
      /* the owner's start time has answered already */
    }
  }
  return true;
}

// Purely read-only enumeration of `embed.lock` and `embed-<k>of<n>.lock`: never creates
// directories/lock files, never deletes stale locks on disk, and never spawns a child process.
function listEmbedLockEntries(lctx) {
  const dir = dirOf(lctx);
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const entries = [];
  for (const name of names) {
    let shard = null;
    if (name === 'embed.lock') shard = null;
    else {
      shard = parseShardLockFilename(name);
      if (!shard) continue;
    }
    const file = path.join(dir, name);
    let rawText = null;
    let data = null;
    try {
      rawText = fs.readFileSync(file, 'utf8');
      data = JSON.parse(rawText);
    } catch {
      data = null;
    }
    entries.push({ file: file, name: name, shard: shard, rawText: rawText, data: data });
  }
  return entries;
}

function embedShardStatuses(lctx, opts) {
  const out = [];
  const judge = opts || { display: true };
  for (const entry of listEmbedLockEntries(lctx)) {
    if (!entry.shard || !entry.data || !embedLockHolderAlive(entry.data, judge)) continue;
    out.push({
      shard: entry.shard.label,
      k: entry.shard.k,
      n: entry.shard.n,
      running: true,
      pid: entry.data.pid,
      startedAt: entry.data.startedAt || null,
      model: entry.data.model || null,
      space: entry.data.space || null,
      done: entry.data.done || 0,
      total: entry.data.total || 0,
      duty: entry.data.duty || null,
    });
  }
  out.sort((a, b) => a.n - b.n || a.k - b.k);
  return out;
}

function locksConflict(a, b) {
  if (!a && !b) return false;
  if (!a || !b) return true;
  return a.n !== b.n || a.k === b.k;
}

function conflictReason(targetShard, otherShard) {
  if (!targetShard) return 'shard-running';
  if (!otherShard) return 'unsharded-running';
  return 'shard-n-mismatch';
}

// Purely read-only inspection of `embed.lock`: never creates directories/lock files, never
// deletes stale locks on disk, and never spawns a child process. Cleanup belongs to writers.
function backgroundStatus(ctx) {
  const file = embedLockPath(ctx);
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return { running: false };
  }
  if (!embedLockHolderAlive(raw, { display: true })) {
    return { running: false, stale: true };
  }
  return {
    running: true,
    pid: raw.pid,
    startedAt: raw.startedAt || null,
    model: raw.model || null,
    space: raw.space || null,
    done: raw.done || 0,
    total: raw.total || 0,
    duty: raw.duty || null,
  };
}

// The heartbeat of a run that holds the lock. It never creates one: a lock that is gone was released, or cleared as
// dead by a conflicting run while this process slept. Only acquireEmbedLock creates, after it looked for conflicts.
function writeEmbedLock(ctx, info, shard) {
  try {
    const targetShard = parseShard(shard || (info && info.shard) || null);
    const payload = Object.assign({ updatedAt: Date.now() }, info);
    if (targetShard) payload.shard = { k: targetShard.k, n: targetShard.n };
    const text = JSON.stringify(payload) + '\n';
    const file = embedLockPath(ctx, targetShard);
    const raw = _lockfile.readRaw(file);
    if (raw === null) return;
    const cur = _lockfile.parseLock(raw);
    // A run whose lock was taken over (by an older keyflip, which goes by its age) leaves the new holder's lock alone.
    const ours = cur && (cur.token ? cur.token === payload.token : cur.pid === process.pid);
    if (ours) _lockfile.replaceLockFile(file, raw, text);
  } catch {
    /* best-effort */
  }
}

// Clear a conflicting lock that was judged dead. Its owner may have refreshed it since the look (heartbeats do not
// take meta.lock), and an empty one may be an older keyflip about to fill it: such a lock stays and is in the way.
// -> null (gone) | { holder } (holder null: not readable)
function clearDeadEmbedLock(entry) {
  try {
    if (entry.rawText !== null && _lockfile.removeLockFile(entry.file, entry.rawText) === 'removed') return null;
    const raw = _lockfile.readRaw(entry.file);
    return raw === null ? null : { holder: _lockfile.parseLock(raw) };
  } catch {
    return { holder: null };
  }
}

// Atomically claim `embed.lock` (or `embed-<k>of<n>.lock` for a shard) through lockfile.js
// so two concurrent workers never duplicate work or overwrite each other's lock. Unsharded runs
// refuse while any shard lock is live; shard runs refuse while an unsharded lock or a different `n`
// is live. A stale lock is taken over by exactly one process, and any `ps`
// identity check happens outside `meta.lock`.
function acquireEmbedLock(ctx, info, shard) {
  const targetShard = parseShard(shard || (info && info.shard) || null);
  const file = embedLockPath(ctx, targetShard);
  try {
    fs.mkdirSync(dirOf(ctx), { recursive: true });
  } catch {
    /* best-effort */
  }
  // Check liveness + `ps` identity OUTSIDE meta.lock so we never hold meta.lock during spawnSync.
  for (const entry of listEmbedLockEntries(ctx)) {
    if (entry.file === file) {
      if (entry.data && entry.data.pid !== process.pid && embedLockHolderAlive(entry.data, { checkProcess: true })) {
        return {
          acquired: false,
          holder: entry.data,
          reason: targetShard ? 'shard-running' : 'unsharded-running',
        };
      }
      continue;
    }
    if (!locksConflict(targetShard, entry.shard)) continue;
    if (entry.data && embedLockHolderAlive(entry.data, { checkProcess: true })) {
      return {
        acquired: false,
        holder: entry.data,
        reason: conflictReason(targetShard, entry.shard),
      };
    }
  }

  const token = (info && info.token) || makeLockToken();
  const payload = Object.assign({ updatedAt: Date.now() }, info, { token: token });
  if (targetShard) payload.shard = { k: targetShard.k, n: targetShard.n };

  const res = withMetaLock(ctx, function () {
    if (!(info && info.updatedAt)) payload.updatedAt = Date.now(); // the wait for meta.lock may have been long
    for (const entry of listEmbedLockEntries(ctx)) {
      if (entry.file === file) continue;
      if (!locksConflict(targetShard, entry.shard)) continue;
      if (entry.data && embedLockHolderAlive(entry.data, { checkProcess: false })) {
        return {
          acquired: false,
          holder: entry.data,
          reason: conflictReason(targetShard, entry.shard),
        };
      }
      const still = clearDeadEmbedLock(entry);
      if (still) return { acquired: false, holder: still.holder, reason: conflictReason(targetShard, entry.shard) };
    }
    let claim;
    try {
      claim = _lockfile.claimLockFile(file, JSON.stringify(payload) + '\n', function (cur) {
        return cur.pid === process.pid || embedLockHolderAlive(cur, { checkProcess: false });
      });
    } catch (e) {
      return { acquired: false, error: e };
    }
    if (claim.acquired) return { acquired: true, token: token };
    const cur = claim.holder;
    if (cur && cur.pid === process.pid) {
      const keepToken = cur.token || token;
      writeEmbedLock(ctx, Object.assign({}, payload, { token: keepToken }), targetShard);
      return { acquired: true, token: keepToken };
    }
    return {
      acquired: false,
      holder: cur,
      reason: targetShard ? 'shard-running' : 'unsharded-running',
    };
  });
  return res.acquired && res.value ? res.value : { acquired: false };
}

function releaseEmbedLock(ctx, expectedToken, shard) {
  const file = embedLockPath(ctx, shard);
  try {
    const rawText = fs.readFileSync(file, 'utf8');
    const cur = JSON.parse(rawText);
    if (!cur) return;
    if (expectedToken ? cur.token === expectedToken || cur.pid === process.pid : cur.pid === process.pid) {
      _lockfile.removeLockFile(file, rawText);
    }
  } catch {
    /* best-effort */
  }
}

function peekLiveBuildLock(ctx) {
  try {
    const cur = JSON.parse(fs.readFileSync(buildLockPath(ctx), 'utf8'));
    if (
      cur &&
      Number.isInteger(cur.pid) &&
      cur.pid > 1 &&
      cur.pid !== process.pid &&
      pidAlive(cur.pid) &&
      !buildLockPredatesBoot(cur, Date.now(), os.uptime())
    ) {
      return cur;
    }
  } catch {
    /* no build lock */
  }
  return null;
}

// One main index build at a time (`build.lock` next to `meta.json`). Re-entrant calls in the same
// process (e.g. `background: true` lexical pass or nested builds) share the held lock without
// releasing it early; a lock whose PID is dead is taken over.
function acquireBuildLock(ctx) {
  const file = buildLockPath(ctx);
  try {
    fs.mkdirSync(dirOf(ctx), { recursive: true });
  } catch {
    /* best-effort */
  }
  const token = makeLockToken();
  const startedAt = (ctx && ctx.now && ctx.now()) || new Date().toISOString();
  const payload = { pid: process.pid, startedAt: startedAt, token: token };
  let claim;
  try {
    claim = _lockfile.claimLockFile(file, JSON.stringify(payload) + '\n', function (cur) {
      if (cur.pid === process.pid) return true;
      return (
        Number.isInteger(cur.pid) &&
        cur.pid > 1 &&
        pidAlive(cur.pid) &&
        !buildLockPredatesBoot(cur, Date.now(), os.uptime())
      );
    });
  } catch (e) {
    return { acquired: false, error: e };
  }
  if (claim.acquired) return { acquired: true, owned: true, token: token };
  const cur = claim.holder;
  if (cur && cur.pid === process.pid) return { acquired: true, owned: false, token: cur.token || null };
  if (cur) return { acquired: false, holder: cur };
  let holder = null;
  try {
    holder = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    /* best-effort */
  }
  return { acquired: false, holder: holder };
}

// A full disk or a folder that may not be written is no other run: a scheduled index would do nothing for days and say
// that somebody else is at it.
function notWritable(e) {
  return new Error('the conversation index could not be written, nothing was indexed: ' + ((e && e.message) || e));
}

// A lock written before the machine last booted is stale even when its pid is alive again: after a restart the
// pid may belong to an unrelated process, and the index would never run. Pure: (lock, now ms, uptime s) -> bool.
function buildLockPredatesBoot(cur, nowMs, uptimeSec) {
  const v = cur ? cur.startedAt : null;
  const started = typeof v === 'number' ? v : typeof v === 'string' ? Date.parse(v) : NaN;
  if (!Number.isFinite(started) || !Number.isFinite(uptimeSec) || uptimeSec <= 0) return false;
  return started < nowMs - uptimeSec * 1000 - 60 * 1000;
}

function releaseBuildLock(ctx, expectedToken) {
  const file = buildLockPath(ctx);
  try {
    const rawText = fs.readFileSync(file, 'utf8');
    const cur = JSON.parse(rawText);
    if (cur && expectedToken && cur.token === expectedToken) {
      _lockfile.removeLockFile(file, rawText);
    }
  } catch {
    /* best-effort */
  }
}

function recordEmbedBatch(ctx, count, nowMs, spaceHash) {
  if (!(count > 0)) return;
  const t = typeof nowMs === 'number' && Number.isFinite(nowMs) ? Math.floor(nowMs) : Date.now();
  const n = Math.floor(count);
  const line = JSON.stringify({ t: t, n: n }) + '\n';
  const file = embedRatePath(ctx, spaceHash);
  try {
    let size = -1;
    try {
      size = fs.statSync(file).size;
    } catch {
      size = -1;
    }
    if (size < 0 || size + Buffer.byteLength(line) <= EMBED_RATE_MAX_BYTES) {
      if (spaceHash) ensureSpaceDirs(ctx, spaceHash);
      else fs.mkdirSync(dirOf(ctx), { recursive: true });
      fs.appendFileSync(file, line, { encoding: 'utf8', mode: 0o600 });
      return;
    }
    const cutoff = t - EMBED_RATE_WINDOW_MS;
    const kept = [];
    const lines = fs.readFileSync(file, 'utf8').split('\n');
    for (let i = 0; i < lines.length; i++) {
      if (!lines[i]) continue;
      try {
        const rec = JSON.parse(lines[i]);
        if (rec && typeof rec.t === 'number' && typeof rec.n === 'number' && rec.n > 0 && rec.t >= cutoff) {
          kept.push(JSON.stringify({ t: rec.t, n: rec.n }) + '\n');
        }
      } catch {
        /* skip torn line */
      }
    }
    kept.push(line);
    let out = kept.join('');
    while (Buffer.byteLength(out) > EMBED_RATE_MAX_BYTES && kept.length > 1) {
      kept.shift();
      out = kept.join('');
    }
    _fsutil.atomicWrite(file, out, 0o600);
  } catch {
    /* best-effort */
  }
}

function readEmbedRate(ctx, nowMs, spaceHash) {
  const now = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now();
  const cutoff = now - EMBED_RATE_WINDOW_MS;
  let raw;
  try {
    raw = fs.readFileSync(embedRatePath(ctx, spaceHash), 'utf8');
  } catch {
    return 0;
  }
  let total = 0;
  const lines = raw.split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i]) continue;
    try {
      const rec = JSON.parse(lines[i]);
      if (rec && typeof rec.t === 'number' && typeof rec.n === 'number' && rec.n > 0 && rec.t >= cutoff) {
        total += rec.n;
      }
    } catch {
      /* skip torn line */
    }
  }
  return total;
}

// Spawn a detached `keyflip conv index --embed --foreground` worker when explicitly requested
// (`keyflip conv index --embed --background`). Never spawns inside node:test unless an explicit
// injectable `opts.spawn` stub is supplied.
function spawnBackgroundEmbed(ctx, opts) {
  opts = opts || {};
  const shard = parseShard(opts.shard);
  const embedUrl = validateEmbedUrl(opts.embedUrl);
  const embedUrlFallback = !!opts.embedUrlFallback;
  if (embedUrlFallback && !embedUrl) {
    throw new Error('--embed-url-fallback requires --embed-url');
  }
  const holdFiles = normalizeHoldFiles(opts.holdFiles);
  if (embedPaused(ctx, holdFiles)) {
    return { started: false, paused: true, reason: 'paused' };
  }
  const spawnFn = typeof opts.spawn === 'function' ? opts.spawn : null;
  if (
    !spawnFn &&
    (opts.post || process.env.NODE_TEST_CONTEXT || (ctx && ctx.env && ctx.env.KEYFLIP_NO_BG_EMBED === '1'))
  ) {
    return { started: false, reason: 'disabled-in-test' };
  }
  const space = spaceOf(opts, ctx);
  const startedAt = (ctx && ctx.now && ctx.now()) || new Date().toISOString();
  // Atomically reserve embed.lock BEFORE spawning so two concurrent callers cannot both start a worker.
  const lockRes = acquireEmbedLock(
    ctx,
    {
      pid: process.pid,
      startedAt: startedAt,
      model: space.model,
      space: space.hash,
      shard: shard ? { k: shard.k, n: shard.n } : null,
      done: 0,
      total: 0,
    },
    shard,
  );
  if (!lockRes.acquired) {
    const holder = lockRes.holder || {};
    return {
      started: false,
      alreadyRunning: true,
      pid: holder.pid || null,
      model: holder.model || null,
      reason: lockRes.reason || null,
    };
  }
  const binPath = path.resolve(__dirname, '..', 'bin', 'keyflip.js');
  const args = [binPath, 'conv', 'index', opts.embedOnly ? '--embed-only' : '--embed', '--foreground'];
  if (opts.apps && opts.apps.length) args.push('--app', opts.apps.join(','));
  if (opts.limitSources) args.push('--limit-sources', String(opts.limitSources));
  if (opts.embedPauseMs != null) args.push('--embed-pause-ms', String(opts.embedPauseMs));
  if (opts.embedBatch != null) args.push('--embed-batch', String(opts.embedBatch));
  if (opts.maxEmbedSources != null) args.push('--max-embed', String(opts.maxEmbedSources));
  if (opts.force) args.push('--force');
  if (opts.rebuildProfanity) args.push('--rebuild-profanity');
  if (embedUrl) args.push('--embed-url', embedUrl);
  if (opts.embedUrlFallback && embedUrl) args.push('--embed-url-fallback');
  if (shard) args.push('--shard', shard.label);
  for (const hf of holdFiles) args.push('--hold-file', hf);
  const env = Object.assign({}, process.env, (ctx && ctx.env) || {});
  if (ctx && ctx.configDir) {
    env.KEYFLIP_CONFIG_DIR = ctx.configDir;
    env.KEYFLIP_DIR = ctx.configDir;
  }
  if (opts.model) env.KEYFLIP_EMBED_MODEL = opts.model;
  if (opts.url) env.KEYFLIP_EMBED_URL = opts.url;
  try {
    const child = (spawnFn || childProcess.spawn)(process.execPath, args, {
      detached: true,
      stdio: 'ignore',
      env: env,
    });
    if (child && typeof child.unref === 'function') child.unref();
    writeEmbedLock(
      ctx,
      {
        pid: child.pid,
        token: lockRes.token,
        startedAt: startedAt,
        model: space.model,
        space: space.hash,
        shard: shard ? { k: shard.k, n: shard.n } : null,
        done: 0,
        total: 0,
      },
      shard,
    );
    return {
      started: true,
      pid: child.pid,
      model: space.model,
      space: space.hash,
      shard: shard ? shard.label : null,
    };
  } catch (e) {
    releaseEmbedLock(ctx, lockRes.token, shard);
    return { started: false, reason: (e && e.message) || String(e) };
  }
}

// ---- chunking ------------------------------------------------------------------------------

function splitLong(text) {
  const out = [];
  const step = CHUNK_TARGET - CHUNK_OVERLAP;
  for (let i = 0; i < text.length; i += step) {
    out.push(text.slice(i, i + CHUNK_TARGET));
    if (i + CHUNK_TARGET >= text.length) break;
  }
  return out;
}

// A chunk should be a question and the answer it got, not a 1400-character window that can
// start in the middle of an answer. The window packer used to place "Assistant: …" alone in a
// chunk whenever the user's question filled the previous one: on the live index 15,392 of
// 122,611 chunks (12.6%) began with an answer whose question was nowhere in the chunk, so a
// cosine/BM25 match had no question terms to lean on and the retrieved text lost its context.
//
// v2 groups messages into TURNS (a user message plus everything said before the next user
// message) and only ever breaks BETWEEN turns. A turn that is itself too long is split with
// overlap, and every continuation keeps a short copy of its question so the middle of a long
// answer is still findable by what was asked.
// What a message contributes to the index. A tool's output (marked `machine` by the one adapter
// that keeps it in the message text) is kept — an error string or a path is exactly what someone
// searches for — but only its head, labelled, so one `cat` cannot fill several chunks with bytes
// nobody meant to search. The full text stays in the transcript and every export.
function maskMainSecrets(text) {
  return _secretscan.maskSecrets(text, { marker: _secretscan.SECRET_MARKER });
}

function chunkBody(m, maskFn) {
  const raw = String(m.text || '').trim();
  if (!raw) return { text: '', masked: false, modelMasked: false, secretsMasked: 0 };
  const maskedRes = maskFn ? maskFn(raw) : { text: raw, count: 0 };
  const secRes = maskMainSecrets(maskedRes.text);
  const body = secRes.text;
  const masked = maskedRes.count > 0;
  const modelMasked = (maskedRes.modelCount || 0) > 0;
  const secretsMasked = secRes.count || 0;
  if (!body || m.machine !== true) {
    return { text: body, masked: masked, modelMasked: modelMasked, secretsMasked: secretsMasked };
  }
  const head = body.length > MACHINE_CAP ? cutShown(body, MACHINE_CAP).trimEnd() + ' …' : body;
  return { text: 'Tool output: ' + head, masked: masked, modelMasked: modelMasked, secretsMasked: secretsMasked };
}

const shifted = (ranges, by) => ranges.map((r) => [r[0] + by, r[1] + by]);
const within = (ranges, from, to) =>
  ranges.filter((r) => r[1] > from && r[0] < to).map((r) => [Math.max(r[0], from), Math.min(r[1], to)]);

// Two optional functions, used only by contrib/chunk-race to compare ways of cutting:
//   opts.split(text) -> string[]   cuts a turn that is too long, instead of splitLong()
//   opts.header(conv) -> string    goes in front of every chunk's text, after the same masks as a message
// The masks see the header alone: a header that shortens a text must shorten one that is masked already, because half
// a secret matches no pattern.
function chunkConversation(conv, opts) {
  const maskFn = opts && typeof opts.mask === 'function' ? opts.mask : null;
  // A long conversation is classified in windows of messages; each message then carries its own window's mask.
  const maskOf = opts && opts.maskOf instanceof Map ? opts.maskOf : null;
  const split = opts && typeof opts.split === 'function' ? opts.split : splitLong;
  const labelOf = (role) => (role === 'assistant' ? 'Assistant: ' : role === 'user' ? 'User: ' : '');
  const turns = [];
  let cur = null;
  let secretsMasked = 0;
  let header = '';
  if (opts && typeof opts.header === 'function') {
    // With one mask per window, the first window's is the one that has seen the title (see prepareMasks).
    const headerMask = maskFn || (maskOf && maskOf.size ? maskOf.values().next().value : null);
    const res = chunkBody({ text: opts.header(conv) }, headerMask);
    secretsMasked += res.secretsMasked;
    if (res.text) header = res.text + '\n\n';
  }
  for (const m of conv.messages || []) {
    const res = chunkBody(m, (maskOf && maskOf.get(m)) || maskFn);
    secretsMasked += res.secretsMasked || 0;
    if (!res.text) continue;
    const label = labelOf(m.role);
    const text = label + res.text;
    const ranges = shifted(_remoteview.toolRanges(m, res.text), label.length);
    // A user message always starts a turn; so does any message with no turn open (a transcript
    // can begin with an assistant message, and tool/system lines sometimes lead).
    if (!cur || m.role === 'user') {
      cur = {
        role: m.role,
        ts: m.ts || null,
        head: text,
        headRanges: ranges,
        parts: [text],
        length: text.length,
        ranges: ranges,
        masked: res.masked,
        modelMasked: res.modelMasked,
      };
      turns.push(cur);
    } else {
      cur.parts.push(text);
      cur.ranges = cur.ranges.concat(shifted(ranges, cur.length + 2));
      cur.length += 2 + text.length;
      if (res.masked) cur.masked = true;
      if (res.modelMasked) cur.modelMasked = true;
    }
  }
  const out = [];
  let buf = null;
  const flush = () => {
    if (!buf) return;
    out.push(buf);
    buf = null;
  };
  for (const t of turns) {
    const text = t.parts.join('\n\n');
    // A turn up to 1.5x the target stays whole even when it is bigger than a window: the
    // question and its answer belong together.
    if (text.length <= CHUNK_TARGET * 1.5) {
      if (buf && buf.text.length + 2 + text.length > CHUNK_TARGET) flush();
      if (!buf)
        buf = { role: t.role, ts: t.ts, text: text, masked: t.masked, modelMasked: t.modelMasked, ranges: t.ranges };
      else {
        buf.ranges = buf.ranges.concat(shifted(t.ranges, buf.text.length + 2));
        buf.text += '\n\n' + text;
        if (t.masked) buf.masked = true;
        if (t.modelMasked) buf.modelMasked = true;
      }
      continue;
    }
    flush();
    const head = t.head.length > 220 ? t.head.slice(0, 220).trimEnd() + ' …' : t.head;
    let from = 0; // where this piece begins in the turn
    split(text).forEach((part, i) => {
      from = Math.max(0, text.indexOf(part, from));
      const chunkText = i === 0 ? part : head + '\n\n' + part;
      const lead = chunkText.length - part.length;
      const ranges = (i === 0 ? [] : within(t.headRanges, 0, head.length)).concat(
        shifted(within(t.ranges, from, from + part.length), lead - from),
      );
      const partMasked = !!(t.masked && chunkText.includes(_profanity.MASK_TOKEN));
      const partModelMasked = !!(t.modelMasked && chunkText.includes(_profanity.MASK_TOKEN));
      out.push({ role: t.role, ts: t.ts, text: chunkText, masked: partMasked, modelMasked: partModelMasked, ranges });
    });
  }
  flush();
  let maskedChunks = 0;
  let modelMaskedChunks = 0;
  // FAB-2914 D1: each chunk names the images its labels point at ({hash, mediaType, bytes, w, h}),
  // so a hit resolves to the stored file without reading the source. Text-only chunks keep their shape.
  const byLabel = new Map();
  for (const m of conv.messages || []) {
    for (const im of m.images || []) {
      if (im && im.hash) byLabel.set(im.hash.slice(0, _images.LABEL_HASH), im);
    }
  }
  const mapped = out.map((c, i) => {
    if (c.masked) maskedChunks++;
    if (c.modelMasked) modelMaskedChunks++;
    const text = header + c.text;
    const row = {
      n: i,
      role: c.role,
      ts: c.ts,
      h: hashText(text),
      len: _bm25.tokenize(text).length,
      text: text,
    };
    if (c.ranges.length) row.tr = shifted(c.ranges, header.length);
    if (byLabel.size) {
      const imgs = _images
        .labelHashes(c.text)
        .map((h16) => byLabel.get(h16))
        .filter(Boolean)
        .map(_images.compact);
      if (imgs.length) row.images = imgs;
    }
    return row;
  });
  Object.defineProperty(mapped, 'maskedChunks', { value: maskedChunks, enumerable: false });
  Object.defineProperty(mapped, 'modelMaskedChunks', { value: modelMaskedChunks, enumerable: false });
  Object.defineProperty(mapped, 'secretsMasked', { value: secretsMasked, enumerable: false });
  return mapped;
}

// Does anything of this conversation become a chunk? A turn that only calls tools has no text; a conversation made of
// such turns alone gets no row (the build counts it as empty).
function hasChunkText(conv) {
  return (conv.messages || []).some((m) => !!chunkBody(m).text);
}

function readChunks(file) {
  const out = [];
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return out;
  }
  raw.split('\n').forEach((line) => {
    if (!line.trim()) return;
    try {
      const c = JSON.parse(line);
      if (c && typeof c.text === 'string') out.push(c);
    } catch {
      /* torn line (interrupted write) — the next build replaces it */
    }
  });
  return out;
}

// The chunk file must be the one this entry describes. Another source can write to the same
// path when two transcripts claim one id, so the byte size is fingerprinted: a file with a
// different size is not ours, and the entry must be re-chunked instead of reused.
function chunkBytesOk(ctx, entry) {
  if (!entry || !entry.chunkBytes) return false;
  try {
    return fs.statSync(chunkPath(ctx, entry.id)).size === entry.chunkBytes;
  } catch {
    return false;
  }
}

// ---- lexical sidecar -----------------------------------------------------------------------
//
// BM25 used to re-tokenize every chunk that matched a raw prefilter, per query: ~4 s on a
// 120k-chunk index. Tokens are already computed when a chunk is built, so store them next to
// the chunks: per chunk `uint32 len, uint16 uniqueTokens, [uint32 tokenHash, uint16 tf]*`.
// A query then compares 32-bit hashes instead of running the tokenizer over transcript text,
// and reads the text only for the handful of hits it returns. Exact same tokenizer (bm25.js),
// so rankings do not change; a 32-bit collision can only add a small tf to a chunk.
function tokenHash(t) {
  let h = 0x811c9dc5;
  for (let i = 0; i < t.length; i++) {
    h ^= t.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

function tokensForChunk(text) {
  const toks = _bm25.tokenize(text);
  const tf = new Map();
  for (const t of toks) {
    const h = tokenHash(t);
    tf.set(h, (tf.get(h) || 0) + 1);
  }
  return { len: toks.length, tf: tf, toks: toks };
}

// The vocabulary of one source: its distinct stemmed terms that are plain letters, 4..30 long.
// Typo expansion looks terms up here (query hashes alone cannot be turned back into words).
const VOCAB_MIN = 4;
const VOCAB_MAX = 30;
function vocabTerm(t) {
  return t.length >= VOCAB_MIN && t.length <= VOCAB_MAX && /^[a-z]+$/.test(t);
}

// One chunk's sidecar record; its vocabulary terms go into `vocab`. Records are independent, so a sidecar
// can be appended to (the raw layer does).
function encodeChunkTokens(text, vocab) {
  const { len, tf, toks } = tokensForChunk(text);
  for (const t of toks) if (vocabTerm(t)) vocab.add(t);
  const buf = Buffer.alloc(6 + tf.size * 6);
  buf.writeUInt32LE(Math.min(len, 0xffffffff), 0);
  buf.writeUInt16LE(Math.min(tf.size, 0xffff), 4);
  let off = 6;
  for (const [h, n] of tf) {
    buf.writeUInt32LE(h, off);
    buf.writeUInt16LE(Math.min(n, 0xffff), off + 4);
    off += 6;
  }
  return { buf: buf, len: len };
}

function encodeTokenFiles(chunks) {
  const parts = [];
  const vocab = new Set();
  for (const c of chunks) parts.push(encodeChunkTokens(c.text, vocab).buf);
  return { tok: Buffer.concat(parts), voc: Array.from(vocab).join('\n') };
}

function writeTokens(ctx, id, chunks) {
  const f = encodeTokenFiles(chunks);
  _fsutil.atomicWrite(vocPath(ctx, id), f.voc, 0o600);
  _fsutil.atomicWrite(tokenPath(ctx, id), f.tok, 0o600);
}

function dropTokens(ctx, id) {
  for (const f of [tokenPath(ctx, id), vocPath(ctx, id)]) {
    try {
      fs.rmSync(f, { force: true });
    } catch {
      /* best-effort */
    }
  }
}

// Sidecars hold hashes of tokenize() output. When the tokenizer changes (v2: Turkish folding)
// the old hashes no longer describe the text, so every sidecar and vocabulary file is rebuilt
// from the chunk files (no transcript parse) and the version is recorded LAST: a run that dies
// half way is simply repeated. Silent and one-time.
function ensureTokenVersion(ctx) {
  const want = String(_bm25.TOKEN_VERSION);
  let have = null;
  try {
    have = fs.readFileSync(tokenVersionPath(ctx), 'utf8').trim();
  } catch {
    /* no version file */
  }
  if (have === want) return false;
  if (!fs.existsSync(tokensDir(ctx))) return false;
  const meta = readMeta(ctx);
  if (!meta) return false;
  for (const id of Object.keys(meta.sources)) {
    const chunks = readChunks(chunkPath(ctx, id));
    if (chunks.length) writeTokens(ctx, id, chunks);
    else dropTokens(ctx, id);
  }
  try {
    fs.rmSync(vocabCachePath(ctx), { force: true });
  } catch {
    /* best-effort */
  }
  _fsutil.atomicWrite(tokenVersionPath(ctx), want, 0o600);
  return true;
}

function stampFreshTokens(ctx) {
  if (!fs.existsSync(tokensDir(ctx)) || fs.existsSync(tokenVersionPath(ctx))) return;
  _fsutil.atomicWrite(tokenVersionPath(ctx), String(_bm25.TOKEN_VERSION), 0o600);
}

// ---- vocabulary (for typo tolerance) ---------------------------------------------------------

const vocabMemo = new Map(); // `<index dir>\0<stamp>` -> Map(term -> number of sources)

function vocabStamp(ctx) {
  try {
    const st = fs.statSync(metaPath(ctx));
    return st.size + ':' + st.mtimeMs;
  } catch {
    return null;
  }
}

// term -> number of sources containing it. Cached in memory and in `vocab.cache` (first line is
// the stamp of meta.json it was built from); a stale or missing cache is rebuilt from the .voc
// files of the sources meta.json lists.
function loadVocab(ctx) {
  const stamp = vocabStamp(ctx);
  if (!stamp) return new Map();
  const dir = dirOf(ctx);
  const memoKey = dir + '\0' + stamp;
  const hit = vocabMemo.get(memoKey);
  if (hit) return hit;
  let vocab = null;
  try {
    const lines = fs.readFileSync(vocabCachePath(ctx), 'utf8').split('\n');
    if (lines[0] === stamp) {
      vocab = new Map();
      for (let i = 1; i < lines.length; i++) {
        const tab = lines[i].indexOf('\t');
        if (tab > 0) vocab.set(lines[i].slice(0, tab), Number(lines[i].slice(tab + 1)) || 0);
      }
    }
  } catch {
    /* no cache */
  }
  if (!vocab) {
    const meta = searchMeta(ctx, searchReads(null));
    vocab = new Map();
    for (const id of meta ? Object.keys(meta.sources) : []) {
      let raw = '';
      try {
        raw = fs.readFileSync(vocPath(ctx, id), 'utf8');
      } catch {
        continue;
      }
      for (const t of raw.split('\n')) if (t) vocab.set(t, (vocab.get(t) || 0) + 1);
    }
    const out = [stamp];
    for (const [t, n] of vocab) out.push(t + '\t' + n);
    try {
      _fsutil.atomicWrite(vocabCachePath(ctx), out.join('\n') + '\n', 0o600);
    } catch {
      /* a read-only index still answers; it just rebuilds next time */
    }
  }
  for (const k of Array.from(vocabMemo.keys())) if (k.startsWith(dir + '\0')) vocabMemo.delete(k);
  vocabMemo.set(memoKey, vocab);
  return vocab;
}

// ---- embedding space & safety --------------------------------------------------------------

function isLoopback(url) {
  try {
    const h = new URL(url).hostname;
    return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h.endsWith('.localhost');
  } catch {
    return false;
  }
}

function cfgGet(ctx, key, fallback) {
  if (!ctx || !ctx.configDir) return fallback;
  try {
    return _config.get(ctx, key);
  } catch {
    return fallback;
  }
}

function isQwenEmbedModel(model) {
  return String(model || '').indexOf('Qwen3-VL-Embedding') !== -1;
}

function rrfWeightsFor(model) {
  return isQwenEmbedModel(model) ? RRF_WEIGHTS_QWEN : RRF_WEIGHTS;
}

function queryInstructionFor(ctx, model, opts) {
  if (opts && typeof opts.queryInstruction === 'string' && opts.queryInstruction.length > 0) {
    return opts.queryInstruction;
  }
  const cfgInst = cfgGet(ctx, 'conv.queryInstruction', '');
  if (typeof cfgInst === 'string' && cfgInst.length > 0) return cfgInst;
  if (isQwenEmbedModel(model)) return DEFAULT_QWEN_QUERY_INSTRUCTION;
  return '';
}

function spaceHashFor(url, model, dims) {
  const hashInput =
    dims > 0 ? String(url) + '\0' + String(model) + '\0' + String(dims) : String(url) + '\0' + String(model);
  return crypto.createHash('sha1').update(hashInput).digest('hex').slice(0, 16);
}

function hostOfUrl(url) {
  try {
    return new URL(url).host;
  } catch {
    return 'invalid';
  }
}

function buildSpaceOf(ctx, opts) {
  const hasCtxEnv = !!(ctx && ctx.env);
  const env = hasCtxEnv ? ctx.env : process.env || {};
  const url =
    (opts && opts.url) ||
    env.KEYFLIP_EMBED_URL ||
    cfgGet(ctx, 'conv.embedUrl', '') ||
    (hasCtxEnv ? _embed.DEFAULT_URL : _embed.defaultUrl());
  const model =
    (opts && opts.model) ||
    env.KEYFLIP_EMBED_MODEL ||
    cfgGet(ctx, 'conv.embedModel', '') ||
    (hasCtxEnv ? _embed.DEFAULT_MODEL : _embed.defaultModel());
  const rawDims =
    opts && typeof opts.dims === 'number'
      ? opts.dims
      : opts && typeof opts.dimensions === 'number'
        ? opts.dimensions
        : cfgGet(ctx, 'conv.embedDims', 0);
  const dims = Number.isInteger(rawDims) && rawDims > 0 ? rawDims : 0;
  return {
    hash: spaceHashFor(url, model, dims),
    url: url,
    urlHash: crypto.createHash('sha1').update(url).digest('hex').slice(0, 12),
    host: hostOfUrl(url),
    model: model,
    dims: dims,
    remote: !isLoopback(url),
    queryInstruction: queryInstructionFor(ctx, model, opts),
  };
}

function spaceOf(opts, ctx) {
  return buildSpaceOf(ctx, opts);
}

// Is there a vector file in this folder? Another file, like the one the Finder leaves in it, is none.
function hasFiles(dir) {
  try {
    const d = fs.opendirSync(dir);
    try {
      for (let e = d.readSync(); e; e = d.readSync()) if (/\.f(32|16)$/.test(e.name)) return true;
      return false;
    } finally {
      d.closeSync();
    }
  } catch {
    return false;
  }
}

// Nobody named a model, the default one has no vector file in this layer, and another model has: its files were deleted
// on purpose (FAB-3638), so filling the index with it again must be asked for. -> { model, message }, or null.
function deletedDefaultModel(ctx, lctx, opts) {
  const env = (ctx && ctx.env) || process.env || {};
  const named =
    (opts && (opts.model || opts.url)) ||
    env.KEYFLIP_EMBED_MODEL ||
    env.KEYFLIP_EMBED_URL ||
    cfgGet(ctx, 'conv.embedModel', '') ||
    cfgGet(ctx, 'conv.embedUrl', '');
  if (named || hasFiles(vectorsDir(lctx))) return null;
  const space = buildSpaceOf(ctx, opts);
  const filled = listSpaceDirs(lctx).filter((h) => hasFiles(spaceVectorsDir(lctx, h)));
  if (!filled.length || filled.includes(space.hash)) return null;
  const doc = readSpaceVec(lctx, filled[0]);
  const other = (doc && doc.model) || 'another model';
  return {
    model: space.model,
    message:
      'nothing was embedded: no model is set, the default ' +
      space.model +
      ' has no vectors here and ' +
      other +
      ' has. Set conv.embedUrl and conv.embedModel to the model you use; to fill the index with the default again, ' +
      'set conv.embedModel to ' +
      space.model,
  };
}

function legacySpaceHashOf(lctx, meta, fallbackMeta) {
  if (meta && meta.embedding && meta.embedding.space) return meta.embedding.space;
  if (meta && meta.sources) {
    for (const id of Object.keys(meta.sources)) {
      const s = meta.sources[id];
      if (s && s.vec && s.vec.space) return s.vec.space;
    }
  }
  if (fallbackMeta && fallbackMeta.embedding && fallbackMeta.embedding.space) return fallbackMeta.embedding.space;
  return null;
}

function isLegacyBuildTarget(lctx, meta, space, fallbackMeta) {
  if (fs.existsSync(spaceVecPath(lctx, space.hash))) return false;
  const leg = legacySpaceHashOf(lctx, meta, fallbackMeta);
  return !leg || leg === space.hash;
}

function resolveLegacySpaceUrl(emb, buildSpace) {
  if (emb && emb.url) return emb.url;
  if (emb && buildSpace && emb.space === buildSpace.hash && buildSpace.url) return buildSpace.url;
  const model = (emb && emb.model) || _embed.DEFAULT_MODEL;
  const dims = (emb && emb.dims) || 0;
  const candidates = [_embed.DEFAULT_URL];
  if (emb && emb.host && emb.host !== 'invalid') {
    candidates.push('http://' + emb.host + '/api/embed', 'https://' + emb.host + '/api/embed');
  }
  for (const cand of candidates) {
    if (emb && emb.space && spaceHashFor(cand, model, dims) === emb.space) return cand;
  }
  if (emb && emb.host && emb.host !== 'invalid') {
    return (emb.remote ? 'https://' : 'http://') + emb.host + '/api/embed';
  }
  return _embed.DEFAULT_URL;
}

function parseListOption(raw) {
  if (Array.isArray(raw)) {
    return raw.map((x) => (x == null ? '' : String(x).trim())).filter(Boolean);
  }
  if (typeof raw === 'string') {
    return raw
      .split(',')
      .map((x) => x.trim())
      .filter(Boolean);
  }
  return [];
}

function resolveEmbedMaskConfig(space, opts) {
  const o = opts || {};
  const isRemote =
    space && typeof space.remote === 'boolean' ? space.remote : space && space.url ? !isLoopback(space.url) : false;
  let mode = o.embedMaskPii !== undefined ? o.embedMaskPii : o.maskPii;
  if (mode === undefined) mode = cfgGet(o.ctx, 'conv.embedMaskPii', 'auto');
  if (mode !== 'auto' && mode !== 'on' && mode !== 'off') mode = 'auto';
  const maskPii = mode === 'on' || (mode === 'auto' && isRemote);

  let categories;
  if (o.embedPiiCategories !== undefined) categories = parseListOption(o.embedPiiCategories);
  else if (o.piiCategories !== undefined) categories = parseListOption(o.piiCategories);
  else {
    const cfgCats = cfgGet(o.ctx, 'conv.embedPiiCategories', null);
    categories = cfgCats != null ? parseListOption(cfgCats) : _pii.DEFAULT_CATEGORIES.concat(['address']);
  }

  const rawCustom = o.piiCustom !== undefined ? o.piiCustom : cfgGet(o.ctx, 'conv.piiCustom', '');
  const custom = _pii.customTerms(rawCustom);
  if (Array.isArray(o.custom)) {
    for (const c of o.custom) {
      if (c && c.re && typeof c.label === 'string') custom.push(c);
    }
  }

  return { isRemote: isRemote, mode: mode, maskPii: maskPii, categories: categories, custom: custom };
}

function extractResidualCategories(resCheck) {
  const out = {};
  if (resCheck && resCheck.byCategory && typeof resCheck.byCategory === 'object') {
    for (const k of Object.keys(resCheck.byCategory)) {
      const n = Number(resCheck.byCategory[k]) || 0;
      if (n > 0) out[k] = n;
    }
  }
  if (Object.keys(out).length === 0) {
    out.residual = Math.max(1, Number(resCheck && resCheck.count) || 1);
  }
  return out;
}

function addRefusedCounts(target, residual) {
  if (!target || !residual) return;
  for (const k of Object.keys(residual)) {
    if ((Number(residual[k]) || 0) > 0) {
      target[k] = (target[k] || 0) + 1;
    }
  }
}

function prepareEmbedInput(text, space, opts) {
  const o = opts || {};
  let out = String(text == null ? '' : text);
  const masked = {};
  const sec = _secretscan.maskSecrets(out, { includeGenericHex: false, patterns: _secretscan.EMBED_PATTERNS });
  out = sec.text;
  const lined = _secretscan.redactLines(out, { marker: _secretscan.SECRET_MARKER });
  out = lined.text;
  masked.secret = sec.count + lined.count;

  const cfg = resolveEmbedMaskConfig(space, o);
  // Lines of a key's body are counted before the wide rules mask some of them (FAB-4806).
  const bodyRun = cfg.isRemote && _secretscan.hasBase64BodyRun(out);
  if (cfg.isRemote) {
    // The text leaves this machine: the wide rules too, before the personal data (an address can hold a password).
    const wide = maskOutbound(out, o.piece);
    out = wide.text;
    masked.secret += wide.count;
  }
  if (cfg.maskPii) {
    const piiRes = _pii.scrub(out, {
      categories: cfg.categories,
      custom: cfg.custom,
      includeGenericHex: false,
      marker: _pii.embedMarker,
    });
    out = piiRes.text;
    for (const k of Object.keys(piiRes.counts || {})) {
      const n = piiRes.counts[k] || 0;
      if (n > 0) masked[k] = (masked[k] || 0) + n;
    }
  }

  const checkFn = typeof o.residualCheck === 'function' ? o.residualCheck : _convscrub.residualCheck;
  const checkOpts = {
    categories: cfg.maskPii ? cfg.categories : ['secret'],
    custom: cfg.maskPii ? cfg.custom : [],
    includeGenericHex: false,
    remote: cfg.isRemote,
    embedInput: true,
  };
  const resCheck = checkFn(out, checkOpts);
  const clean = !!(resCheck && resCheck.clean) && !bodyRun;
  const residual = clean ? {} : bodyRun ? { 'base64-body': 1 } : extractResidualCategories(resCheck);

  return { text: out, masked: masked, clean: clean, residual: residual, maskPii: cfg.maskPii, mode: cfg.mode };
}

function embedInput(text, space, opts) {
  const r = prepareEmbedInput(text, space, opts);
  return { text: r.text, masked: r.masked, clean: r.clean };
}

function safeForEmbedding(text, space, opts) {
  return embedInput(text, space, opts).text;
}

function readVectorFile(file, dim, count) {
  let buf;
  try {
    buf = fs.readFileSync(file);
  } catch {
    return null;
  }
  if (!dim || buf.length !== dim * count * 4) return null;
  return buf;
}

// A conversation whose text changed has no current vectors (`vec: null`), but its vector file still
// holds those of the unchanged chunks. `oldVec` keeps what is needed to use them again, on disk: the
// text may be committed by a run that embeds nothing (paused, no --embed, stopped), and then a later
// run must embed only the new chunks (FAB-4935). It names the file's mtime, because a run that died
// between writing a new vector file and recording it leaves a file these hashes do not describe.
function keepOldVec(ctx, id, had, oldHashes) {
  if (!had.vec) return had.oldVec || null;
  const at = vectorFileAt(ctx, id);
  if (at === null || (had.vec.fileMs && had.vec.fileMs !== at)) return null;
  return { vec: had.vec, chunkHashes: oldHashes, mtimeMs: at };
}

function vectorFileAt(ctx, id) {
  try {
    return fs.statSync(vectorPath(ctx, id)).mtimeMs;
  } catch {
    return null;
  }
}

// A text pass and an embedding run write at the same time: the row that wins can lack the link to the vector file
// that the other one wrote or knew. Take the link that describes the file as it is now (`vec.fileMs` is its mtime when
// the vectors were recorded), and drop one that describes no file: nothing can use it any more.
function settleOldVec(ctx, id, row, rows) {
  if (!row) return;
  if (row.vec) {
    delete row.oldVec;
    return;
  }
  const links = [row.oldVec];
  (rows || []).forEach(function (r) {
    if (!r) return;
    links.push(r.oldVec);
    if (r.vec && r.vec.fileMs && Array.isArray(r.chunkHashes))
      links.push({ vec: r.vec, chunkHashes: r.chunkHashes, mtimeMs: r.vec.fileMs });
  });
  if (!links.some(Boolean)) return;
  const at = vectorFileAt(ctx, id);
  const link = at === null ? null : links.find((l) => l && l.vec && l.mtimeMs === at);
  if (link) row.oldVec = link;
  else delete row.oldVec;
}

function usableOldVec(ctx, id, entry) {
  const old = entry.vec ? null : entry.oldVec;
  if (!old || !old.vec || !(Array.isArray(old.chunkHashes) || old.usable > 0)) return null;
  return vectorFileAt(ctx, id) === old.mtimeMs ? old : null;
}

// The vectors the legacy store holds of this source, and how many of them belong to its present text: all of them, or
// after a change of the text those of its unchanged beginning. -> { row, usable } or null
function legacyRowOf(ctx, id, src) {
  if (src.vec) return src.vec.dim && src.vec.count ? { row: src.vec, usable: src.vec.count } : null;
  const old = usableOldVec(ctx, id, src);
  if (!old || !old.vec.dim || !old.vec.count) return null;
  // The search summary has the number ready, in place of the hashes.
  if (old.usable) return { row: old.vec, usable: Math.min(old.usable, old.vec.count) };
  const row = Object.assign({}, old.vec, { chunkHashes: old.chunkHashes });
  const usable = _convsummary.usableOf(row, src);
  return usable ? { row: row, usable: usable } : null;
}

function removePartialFiles(vecFile, metaFile) {
  try {
    fs.rmSync(vecFile, { force: true });
  } catch {
    /* best-effort */
  }
  try {
    fs.rmSync(metaFile, { force: true });
  } catch {
    /* best-effort */
  }
}

function encodeFloat32Vectors(vectors, startIdx, endIdx, dim) {
  const buf = Buffer.alloc((endIdx - startIdx) * dim * 4);
  let off = 0;
  for (let k = startIdx; k < endIdx; k++) {
    const v = vectors[k];
    for (let j = 0; j < dim; j++) {
      buf.writeFloatLE(Number(v[j]) || 0, off);
      off += 4;
    }
  }
  return buf;
}

function loadPartialCheckpoint(vecFile, metaFile, expectedDim) {
  const hasVec = fs.existsSync(vecFile);
  const hasMeta = fs.existsSync(metaFile);
  if (!hasVec && !hasMeta) return null;
  if (!hasVec || !hasMeta) {
    removePartialFiles(vecFile, metaFile);
    return null;
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      removePartialFiles(vecFile, metaFile);
      return null;
    }
    if (!Number.isInteger(parsed.dim) || parsed.dim <= 0) {
      removePartialFiles(vecFile, metaFile);
      return null;
    }
    if (expectedDim > 0 && parsed.dim !== expectedDim) {
      removePartialFiles(vecFile, metaFile);
      return null;
    }
    if (
      !Array.isArray(parsed.hashes) ||
      !parsed.hashes.length ||
      !parsed.hashes.every((h) => typeof h === 'string' && h.length > 0)
    ) {
      removePartialFiles(vecFile, metaFile);
      return null;
    }
    const expectedBytes = parsed.hashes.length * parsed.dim * 4;
    if (!Number.isSafeInteger(expectedBytes) || expectedBytes <= 0) {
      removePartialFiles(vecFile, metaFile);
      return null;
    }
    const buf = fs.readFileSync(vecFile);
    if (buf.length !== expectedBytes) {
      removePartialFiles(vecFile, metaFile);
      return null;
    }
    return { dim: parsed.dim, hashes: parsed.hashes, buf: buf };
  } catch {
    removePartialFiles(vecFile, metaFile);
    return null;
  }
}

function appendPartialVectors(vecFile, prevBytes, deltaBuf) {
  const fd = fs.openSync(vecFile, 'r+');
  try {
    if (fs.fstatSync(fd).size !== prevBytes) {
      throw new Error('partial vector file size mismatch');
    }
    let written = 0;
    while (written < deltaBuf.length) {
      const n = fs.writeSync(fd, deltaBuf, written, deltaBuf.length - written, prevBytes + written);
      if (n <= 0) throw new Error('short write to partial vector file');
      written += n;
    }
  } catch (e) {
    try {
      fs.ftruncateSync(fd, prevBytes);
    } catch {
      /* best-effort */
    }
    fs.closeSync(fd);
    throw e;
  }
  fs.closeSync(fd);
  try {
    fs.chmodSync(vecFile, 0o600);
  } catch {
    /* best-effort (Windows) */
  }
}

// ---- float16 (FAB-2914 D3: the raw layer's vectors) ------------------------------------------------
// IEEE 754 half precision, little-endian, two bytes per value: half the disk of float32 for the largest vector
// store keyflip keeps. Hand-written (Float16Array is not in Node 20): round to nearest, ties to even; overflow
// saturates to infinity; values under half the smallest subnormal become zero.
const F16_F32 = new Float32Array(1);
const F16_U32 = new Uint32Array(F16_F32.buffer);
let f16Table = null; // the 65 536 half values as float32, built on first decode

function f16Bits(v) {
  F16_F32[0] = v;
  const x = F16_U32[0];
  const sign = (x >>> 16) & 0x8000;
  const exp = (x >>> 23) & 0xff;
  let mant = x & 0x7fffff;
  if (exp === 0xff) return sign | 0x7c00 | (mant ? 0x200 : 0);
  const e = exp - 112; // rebias 127 -> 15
  if (e >= 0x1f) return sign | 0x7c00;
  if (e <= 0) {
    if (e < -10) return sign;
    mant |= 0x800000;
    const shift = 14 - e;
    let h = mant >>> shift;
    const rem = mant & ((1 << shift) - 1);
    const half = 1 << (shift - 1);
    if (rem > half || (rem === half && h & 1)) h++;
    return sign | h;
  }
  let h = (e << 10) | (mant >>> 13);
  const rem = mant & 0x1fff;
  if (rem > 0x1000 || (rem === 0x1000 && h & 1)) h++; // a carry into the exponent is still the right value
  return sign | h;
}

function f16Value(h) {
  const s = h & 0x8000 ? -1 : 1;
  const e = (h >>> 10) & 0x1f;
  const m = h & 0x3ff;
  if (e === 0) return s * m * Math.pow(2, -24);
  if (e === 0x1f) return m ? NaN : s * Infinity;
  return s * (1 + m / 1024) * Math.pow(2, e - 15);
}

// Numbers -> a Buffer of half values.
function encodeF16(values) {
  const n = values.length;
  const buf = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) buf.writeUInt16LE(f16Bits(Number(values[i])), i * 2);
  return buf;
}

// A Buffer of half values -> Float32Array (every half value is exact in float32).
function decodeF16(buf) {
  if (!f16Table) {
    f16Table = new Float32Array(65536);
    for (let h = 0; h < 65536; h++) f16Table[h] = f16Value(h);
  }
  const n = buf.length >> 1;
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = f16Table[buf[i * 2] | (buf[i * 2 + 1] << 8)];
  return out;
}

// The vector file of a row: float32 `.f32` (main layer) or float16 `.f16` (raw layer, `vec.dtype: 'f16'`).
function vecFileOf(ctx, id, vec) {
  return vec && vec.dtype === 'f16' ? rawVectorPath(ctx, id) : vectorPath(ctx, id);
}
function rawVectorPath(ctx, id) {
  return path.join(vectorsDir(ctx), keyOf(id) + '.f16');
}

// A row's vectors as one Float32Array (dim x count), or null when the file is missing or the wrong size. A float32
// file is viewed in place (the same bytes, the same scores as before); a float16 file is decoded.
function loadVectors(ctx, id, vec) {
  if (!vec || !vec.dim) return null;
  if (vec.dtype === 'f16') {
    let buf;
    try {
      buf = fs.readFileSync(rawVectorPath(ctx, id));
    } catch {
      return null;
    }
    if (buf.length < vec.dim * vec.count * 2) return null;
    return decodeF16(buf.subarray(0, vec.dim * vec.count * 2));
  }
  const buf = readVectorFile(vectorPath(ctx, id), vec.dim, vec.count);
  if (!buf) return null;
  return buf.byteOffset % 4 === 0
    ? new Float32Array(buf.buffer, buf.byteOffset, vec.dim * vec.count)
    : new Float32Array(buf);
}

// Cheap (stat-only) check that a recorded vector really is on disk at the expected size.
function vectorFileOk(ctx, id, vec) {
  if (!vec || !vec.dim || !vec.count) return false;
  try {
    return fs.statSync(vectorPath(ctx, id)).size === vec.dim * vec.count * 4;
  } catch {
    return false;
  }
}

function spaceVectorFileOk(lctx, hash, id, row, dtype) {
  if (!row || !row.dim || !row.count) return false;
  const bpe = dtype === 'f16' ? 2 : 4;
  try {
    const sz = fs.statSync(spaceVectorPath(lctx, hash, id, dtype)).size;
    return dtype === 'f16' ? sz >= row.dim * row.count * bpe : sz === row.dim * row.count * bpe;
  } catch {
    return false;
  }
}

function loadSpaceVectors(lctx, hash, id, row, dtype) {
  if (!row || !row.dim || !row.count) return null;
  const file = spaceVectorPath(lctx, hash, id, dtype);
  if (dtype === 'f16') {
    let buf;
    try {
      buf = fs.readFileSync(file);
    } catch {
      return null;
    }
    if (buf.length < row.dim * row.count * 2) return null;
    return decodeF16(buf.subarray(0, row.dim * row.count * 2));
  }
  const buf = readVectorFile(file, row.dim, row.count);
  if (!buf) return null;
  return buf.byteOffset % 4 === 0
    ? new Float32Array(buf.buffer, buf.byteOffset, row.dim * row.count)
    : new Float32Array(buf);
}

async function pauseAtLeast(ms) {
  const wallStart = Date.now();
  const monoTarget = performance.now() + ms;
  for (;;) {
    const remMono = monoTarget - performance.now();
    const remWall = ms - (Date.now() - wallStart);
    const rem = Math.max(remMono, remWall);
    if (rem <= 0) break;
    await new Promise((r) => setTimeout(r, Math.ceil(rem) + 1));
  }
}

// The fixed pause after each embedding batch (ms), 0 when none is configured.
function embedPauseOf(opts) {
  return opts && opts.embedPauseMs > 0 ? Math.max(0, Math.min(60000, Math.floor(Number(opts.embedPauseMs)))) : 0;
}

function medianOf(values) {
  if (!values || !values.length) return 1;
  const sorted = values.slice().sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

const UNREACHABLE_CODES = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ECONNRESET',
  'ETIMEDOUT',
  'EPIPE',
  'EAI_AGAIN',
  'UND_ERR_CONNECT_TIMEOUT',
]);

function isUnreachableError(err) {
  let cur = err;
  for (let depth = 0; cur && depth < 5; depth++) {
    if (cur.code && UNREACHABLE_CODES.has(String(cur.code))) return true;
    cur = cur.cause;
  }
  const msg = String((err && err.message) || err || '');
  return (
    /embed endpoint unreachable/i.test(msg) ||
    /\b(ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|ECONNRESET|ETIMEDOUT|EPIPE|EAI_AGAIN)\b/i.test(msg) ||
    /\b(unreachable|timed out|timeout|socket hang up|connect failed|connection refused)\b/i.test(msg)
  );
}

function recordAneFallback(ctx, info, opts) {
  try {
    const parts = ['cause=' + ((info && info.cause) || 'transport-error')];
    if (info && info.detail) parts.push('why=' + String(info.detail).replace(/ /g, '-'));
    if (info && typeof info.n === 'number' && Number.isFinite(info.n)) parts.push('n=' + Math.floor(info.n));
    if (info && typeof info.median === 'number' && Number.isFinite(info.median)) {
      parts.push('median=' + Number(info.median.toFixed(6)));
    }
    if (info && typeof info.min === 'number' && Number.isFinite(info.min)) {
      parts.push('min=' + Number(info.min.toFixed(6)));
    }
    if (info && info.shard && info.shard.label) parts.push('shard=' + info.shard.label);
    const nowOpts = opts && typeof opts.clock === 'function' ? { nowMs: opts.clock() } : undefined;
    _ledger.append(
      ctx,
      {
        kind: 'ane.fallback',
        tool: 'keyflip',
        surface: info && info.layer === 'raw' ? 'conv-embed-raw' : 'conv-embed',
        pid: process.pid,
        result: 'fallback',
        reason: parts.join(' '),
      },
      nowOpts,
    );
  } catch {
    /* ledger write must never break embedding */
  }
}

function readEmbedUrlStats(ctx) {
  try {
    const raw = JSON.parse(fs.readFileSync(embedUrlStatsPath(ctx), 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const validResults = ['passed', 'refused', 'fallback'];
    const out = {
      checks: Number.isFinite(Number(raw.checks)) ? Math.max(0, Math.floor(Number(raw.checks))) : 0,
      passed: Number.isFinite(Number(raw.passed)) ? Math.max(0, Math.floor(Number(raw.passed))) : 0,
      refused: Number.isFinite(Number(raw.refused)) ? Math.max(0, Math.floor(Number(raw.refused))) : 0,
      fallbacks: Number.isFinite(Number(raw.fallbacks)) ? Math.max(0, Math.floor(Number(raw.fallbacks))) : 0,
      lastCheckAt: typeof raw.lastCheckAt === 'string' ? raw.lastCheckAt : null,
      lastResult: validResults.indexOf(raw.lastResult) !== -1 ? raw.lastResult : null,
      lastMedian: typeof raw.lastMedian === 'number' && Number.isFinite(raw.lastMedian) ? raw.lastMedian : null,
      lastMin: typeof raw.lastMin === 'number' && Number.isFinite(raw.lastMin) ? raw.lastMin : null,
    };
    // Which part failed, for the runs since FAB-4924 that left the fast path or were refused.
    const by = raw.failures && typeof raw.failures === 'object' ? raw.failures : {};
    const failures = {};
    for (const part of ['check', 'transport', 'space']) {
      const n = Math.floor(Number(by[part]));
      if (n > 0) failures[part] = n;
    }
    if (Object.keys(failures).length) {
      out.failures = failures;
      const last = raw.lastFailure || {};
      out.lastFailure = { part: String(last.part || ''), detail: String(last.detail || ''), at: last.at || null };
    }
    return out;
  } catch {
    return null;
  }
}

function recordEmbedUrlStats(ctx, link, opts) {
  const outcome = link.outcome;
  const check = link.lastCheck;
  try {
    if (!ctx || !ctx.configDir) return;
    privateDir(dirOf(ctx));
    const statsFile = embedUrlStatsPath(ctx);
    const at =
      opts && typeof opts.clock === 'function'
        ? new Date(opts.clock()).toISOString()
        : ctx && typeof ctx.now === 'function'
          ? ctx.now()
          : new Date().toISOString();
    const writeOnce = () => {
      const prev = readEmbedUrlStats(ctx) || { checks: 0, passed: 0, refused: 0, fallbacks: 0 };
      const next = {
        checks: prev.checks + 1,
        passed: prev.passed + (outcome === 'passed' ? 1 : 0),
        refused: prev.refused + (outcome === 'refused' ? 1 : 0),
        fallbacks: prev.fallbacks + (outcome === 'fallback' ? 1 : 0),
        lastCheckAt: at,
        lastResult: outcome,
        lastMedian:
          check && typeof check.median === 'number' && Number.isFinite(check.median)
            ? Number(check.median.toFixed(7))
            : null,
        lastMin:
          check && typeof check.min === 'number' && Number.isFinite(check.min) ? Number(check.min.toFixed(7)) : null,
      };
      if (link.why) {
        next.failures = Object.assign({}, prev.failures);
        next.failures[link.why.part] = (next.failures[link.why.part] || 0) + 1;
        next.lastFailure = Object.assign({}, link.why, { at: at });
      } else if (prev.failures) {
        next.failures = prev.failures;
        next.lastFailure = prev.lastFailure;
      }
      _fsutil.atomicWrite(statsFile, JSON.stringify(next) + '\n', 0o600);
    };
    const res = withLockFile(statsFile + '.lock', { timeoutMs: 2000 }, writeOnce);
    if (!res.acquired) writeOnce();
  } catch {
    /* pulse stats must never fail an index run */
  }
}

async function verifySameSpace(sampleTexts, space, opts) {
  if (!sampleTexts || !sampleTexts.length) {
    return {
      ok: true,
      n: 0,
      median: 1,
      min: 1,
      mean: 1,
      samples: 0,
      medianCosine: 1,
      minCosine: 1,
      meanCosine: 1,
      medianThreshold: SAME_SPACE_MEDIAN_MIN,
      minThreshold: SAME_SPACE_MIN_COSINE,
      threshold: SAME_SPACE_MIN_COSINE,
    };
  }
  const refOpts = {
    url: space.url,
    model: space.model,
    post: opts && opts.post,
    timeoutMs: opts && opts.timeoutMs,
  };
  if (space.dims > 0) refOpts.dimensions = space.dims;
  const trOpts = {
    url: opts.embedUrl,
    model: space.model,
    post: opts && opts.post,
    timeoutMs: opts && opts.timeoutMs,
  };
  if (space.dims > 0) trOpts.dimensions = space.dims;

  let refVecs;
  try {
    refVecs = await _embed.embed(sampleTexts, refOpts);
  } catch (e) {
    return {
      ok: false,
      reason: 'space-unreachable',
      detail: _embed.failureKind(e),
      n: sampleTexts.length,
      median: null,
      min: null,
      mean: null,
      samples: sampleTexts.length,
      error:
        'same-space check failed: space URL (' + space.url + ') is not reachable: ' + ((e && e.message) || String(e)),
    };
  }
  if (!Array.isArray(refVecs) || refVecs.length !== sampleTexts.length) {
    return {
      ok: false,
      reason: 'space-unreachable',
      n: sampleTexts.length,
      median: null,
      min: null,
      mean: null,
      samples: sampleTexts.length,
      error: 'same-space check failed: space URL returned unexpected vector count',
    };
  }

  let trVecs;
  try {
    trVecs = await _embed.embed(sampleTexts, trOpts);
  } catch (e) {
    return {
      ok: false,
      reason: isUnreachableError(e) ? 'transport-unreachable' : 'transport-error',
      detail: _embed.failureKind(e),
      n: sampleTexts.length,
      median: null,
      min: null,
      mean: null,
      samples: sampleTexts.length,
      error:
        'same-space check failed: transport URL (' + opts.embedUrl + ') failed: ' + ((e && e.message) || String(e)),
    };
  }
  if (!Array.isArray(trVecs) || trVecs.length !== sampleTexts.length) {
    return {
      ok: false,
      reason: 'transport-error',
      n: sampleTexts.length,
      median: null,
      min: null,
      mean: null,
      samples: sampleTexts.length,
      error: 'same-space check failed: transport URL returned unexpected vector count',
    };
  }

  const cosines = [];
  let minCosine = Infinity;
  let sumCosine = 0;
  for (let i = 0; i < sampleTexts.length; i++) {
    const a = refVecs[i];
    const b = trVecs[i];
    if (!Array.isArray(a) || !a.length || !Array.isArray(b) || !b.length) {
      return {
        ok: false,
        reason: 'empty-vector',
        n: sampleTexts.length,
        median: null,
        min: null,
        mean: null,
        samples: sampleTexts.length,
        error: 'same-space check failed: empty vector returned for sample ' + i,
      };
    }
    if (a.length !== b.length) {
      return {
        ok: false,
        reason: 'dim-mismatch',
        n: sampleTexts.length,
        median: null,
        min: null,
        mean: null,
        samples: sampleTexts.length,
        refDim: a.length,
        transportDim: b.length,
        error: 'same-space check failed: dimension mismatch (transport ' + b.length + ' vs space ' + a.length + ')',
      };
    }
    const c = _embed.cosine(a, b);
    if (!Number.isFinite(c)) {
      return {
        ok: false,
        reason: 'non-finite',
        n: sampleTexts.length,
        median: null,
        min: null,
        mean: null,
        samples: sampleTexts.length,
        error: 'same-space check failed: non-finite cosine for sample ' + i,
      };
    }
    cosines.push(c);
    if (c < minCosine) minCosine = c;
    sumCosine += c;
  }
  const meanCosine = sumCosine / sampleTexts.length;
  const medianCosine = medianOf(cosines);
  if (medianCosine < SAME_SPACE_MEDIAN_MIN || minCosine < SAME_SPACE_MIN_COSINE) {
    return {
      ok: false,
      reason: 'cosine-too-low',
      n: sampleTexts.length,
      median: medianCosine,
      min: minCosine,
      mean: meanCosine,
      samples: sampleTexts.length,
      medianCosine: medianCosine,
      minCosine: minCosine,
      meanCosine: meanCosine,
      medianThreshold: SAME_SPACE_MEDIAN_MIN,
      minThreshold: SAME_SPACE_MIN_COSINE,
      threshold: SAME_SPACE_MIN_COSINE,
      error:
        'same-space check failed: median ' +
        medianCosine.toFixed(6) +
        ' (min required ' +
        SAME_SPACE_MEDIAN_MIN +
        '), min ' +
        minCosine.toFixed(6) +
        ' (min required ' +
        SAME_SPACE_MIN_COSINE +
        ') across ' +
        sampleTexts.length +
        ' sample chunk(s)',
    };
  }
  return {
    ok: true,
    n: sampleTexts.length,
    median: medianCosine,
    min: minCosine,
    mean: meanCosine,
    samples: sampleTexts.length,
    medianCosine: medianCosine,
    minCosine: minCosine,
    meanCosine: meanCosine,
    medianThreshold: SAME_SPACE_MEDIAN_MIN,
    minThreshold: SAME_SPACE_MIN_COSINE,
    threshold: SAME_SPACE_MIN_COSINE,
  };
}

const EMBED_PROBE_TEXT = 'The quick brown fox jumps over the lazy dog.';

// Mark an error as the endpoint's own failure (a refused, missing or useless answer), as opposed to a local one
// (disk, changed vector size, a bug). Only the first kind is worth a probe.
function endpointFailure(e) {
  const err = e instanceof Error ? e : new Error(String(e));
  err.endpointFailure = true;
  return err;
}

// One request with a fixed plain sentence: does the endpoint still embed anything at all?
async function probeEmbedEndpoint(space, opts, url, expectedDim) {
  const probeOpts = { url: url || space.url, model: space.model, post: opts.post, timeoutMs: opts.timeoutMs };
  if (space.dims > 0) probeOpts.dimensions = space.dims;
  try {
    const got = await _embed.embed([EMBED_PROBE_TEXT], probeOpts);
    const vec = Array.isArray(got) && got.length === 1 ? got[0] : null;
    return Array.isArray(vec) && vec.length > 0 && (!expectedDim || vec.length === expectedDim);
  } catch {
    return false;
  }
}

function embedBatchOf(opts) {
  return opts && opts.embedBatch > 0 ? Math.max(1, Math.min(512, Math.floor(Number(opts.embedBatch)))) : EMBED_BATCH;
}

async function embedSource(ctx, id, chunks, prev, space, opts, guard, pacer, target) {
  const isLegacy = !target || target.isLegacy !== false;
  const spaceHash = isLegacy ? null : target.spaceHash || space.hash;
  const partialSpaceHash = spaceHash || space.hash;
  const partialVecFile = spacePartialVectorPath(ctx, partialSpaceHash, id);
  const partialMetaFile = spacePartialMetaPath(ctx, partialSpaceHash, id);
  // A source with no chunks on disk has nothing to embed. Never record it as vectorized:
  // doing so used to leave a 0-byte vector file and a meta row claiming "embedded", which
  // hid the real problem (missing/torn chunk file) behind a healthy-looking count.
  if (!chunks.length) {
    removePartialFiles(partialVecFile, partialMetaFile);
    return null;
  }
  if (!isLegacy) ensureSpaceDirs(ctx, spaceHash);
  const file = isLegacy ? vectorPath(ctx, id) : spaceVectorPath(ctx, spaceHash, id, 'f32');
  const slotBufs = new Array(chunks.length);
  let needIndices = [];
  let dim = (prev && prev.vec && prev.vec.dim) || 0;
  let exactOrderMatch = false;
  const canReuse = prev && prev.vec && prev.vec.space === space.hash && prev.vec.dim && Array.isArray(prev.chunkHashes);
  if (canReuse) {
    const oldHashes = prev.chunkHashes;
    const old = readVectorFile(file, prev.vec.dim, oldHashes.length);
    if (old) {
      dim = prev.vec.dim;
      const oldByHash = new Map();
      for (let k = 0; k < oldHashes.length; k++) {
        if (!oldByHash.has(oldHashes[k])) {
          oldByHash.set(oldHashes[k], old.subarray(k * dim * 4, (k + 1) * dim * 4));
        }
      }
      for (let i = 0; i < chunks.length; i++) {
        const hit = oldByHash.get(chunks[i].h);
        if (hit) slotBufs[i] = hit;
        else needIndices.push(i);
      }
      exactOrderMatch =
        needIndices.length === 0 &&
        oldHashes.length === chunks.length &&
        oldHashes.every((h, idx) => h === chunks[idx].h);
    } else {
      dim = 0;
      for (let i = 0; i < chunks.length; i++) needIndices.push(i);
    }
  } else {
    // Switching models (e.g. nomic-embed-text 768d -> bge-m3 1024d) starts a new vector space:
    // never seed `dim` from the previous model's vector metadata.
    dim = 0;
    for (let i = 0; i < chunks.length; i++) needIndices.push(i);
  }
  if (!needIndices.length && dim) {
    removePartialFiles(partialVecFile, partialMetaFile);
    if (!exactOrderMatch) {
      _fsutil.atomicWrite(file, Buffer.concat(slotBufs), 0o600);
    }
    return {
      space: space.hash,
      dim: dim,
      count: chunks.length,
      model: space.model,
      host: space.host,
      remote: space.remote,
      _embeddedChunks: 0,
    };
  }
  const expectedDim =
    dim || (space.dims > 0 ? space.dims : 0) || (target && target.expectedDim > 0 ? target.expectedDim : 0);
  let savedPartialHashes = [];
  let dimFromPartialOnly = false;
  const partial = loadPartialCheckpoint(partialVecFile, partialMetaFile, expectedDim);
  if (partial) {
    const partialByHash = new Map();
    for (let k = 0; k < partial.hashes.length; k++) {
      if (!partialByHash.has(partial.hashes[k])) {
        partialByHash.set(partial.hashes[k], partial.buf.subarray(k * partial.dim * 4, (k + 1) * partial.dim * 4));
      }
    }
    const stillNeedIndices = [];
    let partialHits = 0;
    for (let k = 0; k < needIndices.length; k++) {
      const idx = needIndices[k];
      const hit = partialByHash.get(chunks[idx].h);
      if (hit) {
        slotBufs[idx] = hit;
        partialHits++;
      } else {
        stillNeedIndices.push(idx);
      }
    }
    if (partialHits > 0) {
      needIndices = stillNeedIndices;
      if (!dim) {
        dim = partial.dim;
        dimFromPartialOnly = true;
      }
      savedPartialHashes = partial.hashes.slice();
    } else {
      removePartialFiles(partialVecFile, partialMetaFile);
    }
  }
  if (!needIndices.length && dim) {
    _fsutil.atomicWrite(file, Buffer.concat(slotBufs), 0o600);
    removePartialFiles(partialVecFile, partialMetaFile);
    return {
      space: space.hash,
      dim: dim,
      count: chunks.length,
      model: space.model,
      host: space.host,
      remote: space.remote,
      _embeddedChunks: 0,
    };
  }
  const need = needIndices.map((idx) => chunks[idx]);
  const holdFiles = opts && opts.holdFiles;
  const embedUrl = opts && opts.embedUrl ? validateEmbedUrl(opts.embedUrl) : null;
  const targetSpace = embedUrl ? Object.assign({}, space, { url: embedUrl, remote: !isLoopback(embedUrl) }) : space;
  const embedInOpts = {
    ctx: ctx,
    embedMaskPii: opts && opts.embedMaskPii,
    embedPiiCategories: opts && opts.embedPiiCategories,
    piiCustom: opts && opts.piiCustom,
    residualCheck: opts && opts.residualCheck,
  };
  const preparedNeed = [];
  let anyRefused = false;
  for (const c of need) {
    const prep = prepareEmbedInput(c.text, targetSpace, embedInOpts);
    if (targetSpace.remote && !prep.clean) {
      anyRefused = true;
      if (target && target.embedRefused) addRefusedCounts(target.embedRefused, prep.residual);
    } else {
      preparedNeed.push(prep.text.slice(0, EMBED_MAX_CHARS));
    }
  }
  if (anyRefused) return null;
  const reusedCount = chunks.length - need.length;
  const batchSize = embedBatchOf(opts);
  const pauseMs = embedPauseOf(opts);
  const pausedStop = () => ({
    reason: 'paused',
    phase: 'embed',
    message: 'embedding paused (keyflip conv index --resume)',
  });
  const docEmbedOpts = {
    url: embedUrl || space.url,
    model: space.model,
    post: opts && opts.post,
    timeoutMs: opts && opts.timeoutMs,
  };
  if (space.dims > 0) docEmbedOpts.dimensions = space.dims;
  const nowMs = () => (opts && typeof opts.clock === 'function' ? opts.clock() : Date.now());
  const size = (target && target.size) || { max: batchSize };
  const embedHooks = {
    beforeTry: function () {
      if (embedPaused(ctx, holdFiles)) throw new GuardStop(pausedStop());
    },
    sleep: opts && typeof opts.sleep === 'function' ? opts.sleep : (ms) => new Promise((r) => setTimeout(r, ms)),
  };
  const fresh = [];
  let savedFreshCount = 0;
  let batchesSinceCheckpoint = 0;
  let lastCheckpointMs = nowMs();
  let loopCompleted = false;
  let checkpointFailed = false;
  function flushPartialCheckpoint() {
    if (fresh.length <= savedFreshCount || !dim) return;
    const deltaBuf = encodeFloat32Vectors(fresh, savedFreshCount, fresh.length, dim);
    const nextHashes = savedPartialHashes.concat(need.slice(savedFreshCount, fresh.length).map((c) => c.h));
    const prevCount = savedPartialHashes.length;
    const prevBytes = prevCount * dim * 4;
    ensureSpacePartialDir(ctx, partialSpaceHash);
    if (prevCount === 0) {
      _fsutil.atomicWrite(partialVecFile, deltaBuf, 0o600);
      try {
        _fsutil.atomicWrite(partialMetaFile, JSON.stringify({ dim: dim, hashes: nextHashes }), 0o600);
      } catch (e) {
        try {
          fs.rmSync(partialVecFile, { force: true });
        } catch {
          /* best-effort */
        }
        throw e;
      }
    } else {
      try {
        appendPartialVectors(partialVecFile, prevBytes, deltaBuf);
      } catch (e) {
        if (e && e.message === 'partial vector file size mismatch') {
          removePartialFiles(partialVecFile, partialMetaFile);
        }
        throw e;
      }
      try {
        _fsutil.atomicWrite(partialMetaFile, JSON.stringify({ dim: dim, hashes: nextHashes }), 0o600);
      } catch (e) {
        try {
          fs.truncateSync(partialVecFile, prevBytes);
        } catch {
          /* best-effort */
        }
        throw e;
      }
    }
    savedPartialHashes = nextHashes;
    savedFreshCount = fresh.length;
  }
  try {
    while (fresh.length < preparedNeed.length) {
      const i = fresh.length;
      if (guard) guard.assertOk();
      if (embedPaused(ctx, holdFiles)) throw new GuardStop(pausedStop());
      if (i > 0 && target && target.handBack && target.handBack()) throw new FastPathDue();
      if (pacer) await pacer.beforeBatch();
      // embedSource throws only after 3 tries, and the caller skips just this source.
      let answer;
      try {
        answer = await _embed.embedSome(preparedNeed.slice(i, i + batchSize), docEmbedOpts, size, embedHooks);
      } catch (e) {
        throw e instanceof GuardStop ? e : endpointFailure(e);
      }
      const got = answer.vectors;
      const batch = preparedNeed.slice(i, i + answer.count);
      if (!Array.isArray(got) || got.length !== batch.length)
        throw endpointFailure(
          'embedding endpoint returned ' + (got ? got.length : 0) + ' vectors for ' + batch.length + ' inputs',
        );
      for (const v of got) {
        if (!Array.isArray(v) || !v.length) throw endpointFailure('embedding endpoint returned an empty vector');
      }
      const batchDim = got[0].length;
      for (const v of got) {
        if (v.length !== batchDim)
          throw new Error('embedding dimension changed mid-build (' + v.length + ' vs ' + batchDim + ')');
      }
      if (dim && batchDim !== dim) {
        if (dimFromPartialOnly && i === 0 && !(target && target._partialRetried)) {
          loopCompleted = true;
          removePartialFiles(partialVecFile, partialMetaFile);
          return embedSource(
            ctx,
            id,
            chunks,
            prev,
            space,
            opts,
            guard,
            pacer,
            Object.assign({}, target || {}, { expectedDim: batchDim, _partialRetried: true }),
          );
        }
        throw new Error('embedding dimension changed mid-build (' + batchDim + ' vs ' + dim + ')');
      }
      if (!dim) dim = batchDim;
      dimFromPartialOnly = false;
      for (const v of got) fresh.push(v);
      const batchNowMs = nowMs();
      recordEmbedBatch(ctx, batch.length, batchNowMs, isLegacy ? null : spaceHash);
      batchesSinceCheckpoint++;
      if (
        batchesSinceCheckpoint >= PARTIAL_CHECKPOINT_BATCHES ||
        batchNowMs - lastCheckpointMs >= PARTIAL_CHECKPOINT_MS
      ) {
        try {
          flushPartialCheckpoint();
        } catch (e) {
          checkpointFailed = true;
          throw e;
        }
        batchesSinceCheckpoint = 0;
        lastCheckpointMs = nowMs();
      }
      if (opts && opts.onProgress)
        opts.onProgress({
          phase: 'embed-chunks',
          done: reusedCount + fresh.length,
          total: chunks.length,
        });
      if (pauseMs > 0 && !embedPaused(ctx, holdFiles)) await pauseAtLeast(pauseMs);
    }
    loopCompleted = true;
  } finally {
    if (!loopCompleted && !checkpointFailed && fresh.length > savedFreshCount && dim > 0) {
      try {
        flushPartialCheckpoint();
      } catch {
        /* never mask GuardStop or batch error */
      }
    }
  }
  if (!dim || fresh.length !== needIndices.length) return null;
  const outBuf = Buffer.alloc(chunks.length * dim * 4);
  for (let i = 0; i < chunks.length; i++) {
    if (slotBufs[i]) slotBufs[i].copy(outBuf, i * dim * 4);
  }
  for (let k = 0; k < needIndices.length; k++) {
    const v = fresh[k];
    let off = needIndices[k] * dim * 4;
    for (let j = 0; j < dim; j++) {
      outBuf.writeFloatLE(Number(v[j]) || 0, off);
      off += 4;
    }
  }
  _fsutil.atomicWrite(file, outBuf, 0o600);
  removePartialFiles(partialVecFile, partialMetaFile);
  return {
    space: space.hash,
    dim: dim,
    count: chunks.length,
    model: space.model,
    host: space.host,
    remote: space.remote,
    _embeddedChunks: need.length,
  };
}

// ---- show from the index, forget -----------------------------------------------------------

// Rebuild a conversation from the stored row and chunk text, for a source whose file is gone.
// Lossy by nature (tool results are not in this layer, the time is kept per chunk, secrets and profanity stay masked), so
// the result carries `fromIndex: true` and every renderer says "shown from the index".
function loadFromIndex(ctx, id, opts) {
  if (isForgotten(id, forgottenKeysOf(ctx))) {
    const e = new Error('no conversation in the index with id ' + id);
    e.code = 'CONV_NOT_FOUND';
    throw e;
  }
  const meta = (opts && opts.meta) || readMeta(ctx);
  const row = meta && meta.sources && meta.sources[id];
  if (!row) {
    const e = new Error('no conversation in the index with id ' + id);
    e.code = 'CONV_NOT_FOUND';
    throw e;
  }
  // For a remote client: the messages without what tools wrote.
  const noTools = !!(opts && opts.noTools);
  if (noTools && row.chunkScheme !== CHUNK_SCHEME) {
    const e = new Error('the source file is gone, and its index row is of an older keyflip: read it on the machine');
    e.code = 'CONV_SOURCE_GONE';
    throw e;
  }
  const chunks = readChunks(chunkPath(ctx, id));
  if (!chunks.length) {
    const e = new Error('the source file is gone and the index holds no text for ' + id);
    e.code = 'CONV_SOURCE_GONE';
    throw e;
  }
  const messages = [];
  // FAB-2914 D1: image labels resolve to the image store, so a conversation whose source is gone
  // still shows and exports its images.
  const known = new Map();
  chunks.forEach((c) => {
    (c.images || []).forEach((im) => {
      if (im && im.hash) known.set(im.hash.slice(0, _images.LABEL_HASH), im);
    });
  });
  const storeDir = _images.storeDir(ctx.configDir);
  const imagesOf = (text) => {
    const out = [];
    _images.labelHashes(text).forEach((h16) => {
      let im = known.get(h16);
      if (!im) {
        const f = _images.storeFind(storeDir, h16);
        if (!f) return;
        const ext = path.extname(f).slice(1);
        im = { hash: path.basename(f, '.' + ext), mediaType: _images.typeOfExt(ext) };
      }
      const meta = { mediaType: im.mediaType || 'image/unknown', hash: im.hash };
      if (im.bytes != null) meta.bytes = im.bytes;
      if (im.w) meta.width = im.w;
      if (im.h) meta.height = im.h;
      out.push(meta);
    });
    return out;
  };
  const view = noTools ? (c) => _remoteview.filled(String(c.text || ''), c.tr) : undefined;
  _convmine.joinPieces(chunks, CHUNK_OVERLAP, view).forEach((c) => {
    c.text.split(/\n\n(?=(?:User|Assistant): )/).forEach((part, i) => {
      let role = c.role || 'system';
      let text = part;
      const m = /^(User|Assistant): ([\s\S]*)$/.exec(part);
      if (m) {
        role = m[1] === 'User' ? 'user' : 'assistant';
        text = m[2];
      }
      if (noTools) text = _remoteview.showNotes(text);
      const msg = { role: role, ts: i === 0 ? c.ts || null : null, text: text, tools: [] };
      const imgs = imagesOf(text);
      if (imgs.length) msg.images = imgs;
      messages.push(msg);
    });
  });
  const conv = {
    id: row.id,
    app: row.app,
    surface: row.surface,
    title: noTools ? titleFor(row, { maskText: true }) : row.title,
    cwd: row.cwd || null,
    createdAt: row.createdAt || null,
    updatedAt: row.updatedAt || null,
    counts: row.counts || { messages: messages.length },
    messages: messages,
    fromIndex: true,
  };
  ['parentId', 'account', 'accountSource', 'accountConfidence', 'accountWhy', 'parserAccount'].forEach((k) => {
    if (row[k] != null) conv[k] = row[k];
  });
  const masked = _convmask.maskConversation(conv);
  if (opts && opts.stats) opts.stats.masked = (opts.stats.masked || 0) + masked.count;
  return masked.conv;
}

function forgetCore() {
  return {
    dirOf: dirOf,
    rawCtx: rawCtx,
    keyOf: keyOf,
    readMeta: readMeta,
    writeMeta: writeMeta,
    metaPath: metaPath,
    chunkPath: chunkPath,
    tokenPath: tokenPath,
    vocPath: vocPath,
    vectorPath: vectorPath,
    rawRefsPath: rawRefsPath,
    rawVectorPath: rawVectorPath,
    acquireBuildLock: acquireBuildLock,
    releaseBuildLock: releaseBuildLock,
    acquireRawLock: acquireRawLock,
    releaseRawLock: releaseRawLock,
    withMetaLock: withMetaLock,
    dropSourcesVectorsAllSpaces: dropSourcesVectorsAllSpaces,
    dropSearchSummary: dropSearchSummary,
    encodeChunkTokens: encodeChunkTokens,
    readChunks: readChunks,
    readScanState: readScanState,
    writeScanState: writeScanState,
    classifyCachePath: classifyCachePath,
    writes: _writeindex,
  };
}

function forgottenKeysOf(ctx) {
  try {
    // The store lives in the main layer; a raw ctx (convIndexDir ends in raw/) must read the same file.
    const dir =
      ctx && ctx.convIndexDir && path.basename(ctx.convIndexDir) === RAW_DIR
        ? path.dirname(ctx.convIndexDir)
        : dirOf(ctx);
    return _convforget.readForgotten(ctx, dir);
  } catch (e) {
    throw new Error(
      'conv-index/forgotten.json is unreadable (' +
        ((e && e.message) || 'parse-failed') +
        '); refusing to build so forgotten conversations do not come back',
    );
  }
}

function isForgotten(id, keys) {
  return !!id && !!keys && keys.has(keyOf(id));
}

// The only way to remove an indexed conversation on purpose: it writes conv-index/forgotten.json
// first, drops the conversation from both index layers, puts what `conv pull` copied of it aside, and never touches the source.
// Without `confirm` it changes nothing and returns the plan. `--undo` un-hides it; a later build
// brings it back from the still-present source.
function forget(ctx, ref, opts) {
  return _convforget.forget(ctx, ref, opts || {}, forgetCore());
}

// What `conv pull` asks before it copies a chat (see forgottenChats in convforget.js).
function forgottenChats(ctx) {
  return _convforget.forgottenChats(ctx, forgetCore());
}

// ---- run guard -------------------------------------------------------------------------------

// A scan over tens of thousands of transcripts must never be able to eat the machine. The run
// guard watches the process' resident memory and wall clock; when either limit is crossed the
// build writes what it has and returns cleanly (`report.stopped`), so the next scheduled run
// resumes from the saved rows instead of starting over. It also writes a progress line at least
// every few minutes, so a stalled run shows in the log instead of looking like silence.
const DEFAULT_MAX_RSS_MB = 2048;
const DEFAULT_MAX_RUN_MIN = 120;
const DEFAULT_PROGRESS_MS = 5 * 60 * 1000;
// While scanning, finished conversations are staged on disk at once and committed to meta.json in
// batches: a stop (or a crash) loses at most one batch of progress, and memory holds no chunk text.
const SCAN_FLUSH_SOURCES = 1000;
const SCAN_FLUSH_MS = 120 * 1000;
// Per-source errors and warnings are kept for the report, but never without bound.
const MAX_REPORT_ENTRIES = 1000;
const CLASSIFY_GUARD_BATCH = 64;

class GuardStop extends Error {
  constructor(stop) {
    super(stop && stop.message ? stop.message : 'conv index stopped by the run guard');
    this.name = 'GuardStop';
    this.stop = stop;
  }
}

function guardNumber(v, dflt) {
  const n = Number(v);
  return v === undefined || v === null || v === '' || !Number.isFinite(n) || n < 0 ? dflt : n;
}

function fmtMb(bytes) {
  return Math.round(bytes / 1048576) + ' MB';
}

function makeRunGuard(opts) {
  opts = opts || {};
  const clock = typeof opts.clock === 'function' ? opts.clock : Date.now;
  const rssProbe = typeof opts.rssProbe === 'function' ? opts.rssProbe : () => process.memoryUsage.rss();
  const maxRssMb = guardNumber(opts.maxRssMb, DEFAULT_MAX_RSS_MB); // 0 = no memory limit
  const maxRunMin = guardNumber(opts.maxRunMinutes, DEFAULT_MAX_RUN_MIN); // 0 = no time limit
  const progressMs = guardNumber(opts.progressEveryMs, DEFAULT_PROGRESS_MS);
  const log = typeof opts.log === 'function' ? opts.log : null;
  // SIGTERM (the daemon's timeout) or Ctrl-C: stop like the other limits, so what was scanned is committed.
  const signalled = typeof opts.signalled === 'function' ? opts.signalled : null;
  const startedAt = clock();
  const state = { phase: 'scan', done: 0, total: 0 };
  let lastLogAt = startedAt;
  let lastProgressAt = startedAt;
  let timer = null;
  let stopped = null;
  let peakRss = 0;
  let noteFn = null; // the load brake adds its load and pause to every progress line

  function where() {
    return state.phase + ' ' + state.done + '/' + state.total;
  }
  function say(line) {
    if (!log) return;
    try {
      log(line);
    } catch {
      /* a broken logger must never stop the build */
    }
  }
  function heartbeat(now) {
    if (progressMs <= 0 || now - lastLogAt < progressMs) return;
    lastLogAt = now;
    const rss = rssProbe();
    const idle = Math.round((now - lastProgressAt) / 1000);
    say(
      'progress ' +
        where() +
        ' · rss ' +
        fmtMb(rss) +
        ' · ' +
        Math.round((now - startedAt) / 1000) +
        's elapsed' +
        (idle >= 60 ? ' · no step finished for ' + idle + 's' : '') +
        progressNote(),
    );
  }
  function progressNote() {
    if (!noteFn) return '';
    try {
      const n = noteFn();
      return n ? ' · ' + n : '';
    } catch {
      return '';
    }
  }
  function check() {
    if (stopped) return stopped;
    const now = clock();
    const rss = rssProbe();
    if (rss > peakRss) peakRss = rss;
    const sig = signalled ? signalled() : null;
    if (sig) {
      stopped = {
        reason: 'signal',
        signal: String(sig),
        phase: state.phase,
        done: state.done,
        total: state.total,
        rssBytes: rss,
        elapsedMs: now - startedAt,
        message: 'stopped by ' + sig + ' at ' + where() + '; progress saved, the next run resumes',
      };
    } else if (maxRssMb > 0 && rss > maxRssMb * 1048576) {
      stopped = {
        reason: 'memory',
        phase: state.phase,
        done: state.done,
        total: state.total,
        rssBytes: rss,
        limitBytes: maxRssMb * 1048576,
        elapsedMs: now - startedAt,
        message:
          'memory guard: rss ' +
          fmtMb(rss) +
          ' is over the ' +
          maxRssMb +
          ' MB limit at ' +
          where() +
          '; progress saved, the next run resumes',
      };
    } else if (maxRunMin > 0 && now - startedAt > maxRunMin * 60000) {
      stopped = {
        reason: 'time',
        phase: state.phase,
        done: state.done,
        total: state.total,
        rssBytes: rss,
        limitMs: maxRunMin * 60000,
        elapsedMs: now - startedAt,
        message: 'time limit: ' + maxRunMin + ' min reached at ' + where() + '; progress saved, the next run resumes',
      };
    }
    if (!stopped) heartbeat(now);
    return stopped;
  }
  return {
    check: check,
    where: where,
    setNote: function (fn) {
      noteFn = typeof fn === 'function' ? fn : null;
    },
    assertOk: function () {
      const s = check();
      if (s) throw new GuardStop(s);
    },
    step: function (phase, done, total) {
      state.phase = phase;
      state.done = done;
      state.total = total;
      lastProgressAt = clock();
    },
    log: say,
    peakRss: function () {
      return peakRss;
    },
    // A timer beside the loop: it logs even when the loop is stuck inside one slow await.
    start: function () {
      if (!log || progressMs <= 0 || timer) return;
      timer = setInterval(
        function () {
          if (!stopped) heartbeat(clock());
        },
        Math.max(10, Math.min(progressMs, 30000)),
      );
      if (timer.unref) timer.unref();
    },
    end: function () {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}

// ---- load brake ------------------------------------------------------------------------------
// The fixed `--embed-pause-ms` does not slow down when the machine is already overloaded, so a job started
// during a boot storm kept a GPU and several cores busy at the worst time. The brake reads the 1-minute load
// average once per embedding batch:
//   - above conv.maxLoadFactor x cores: sleep before the batch, twice the fixed pause, then doubling for each
//     further batch under load, up to conv.maxBackoffMs; one calm reading starts the sequence over;
//   - above twice that limit for conv.loadGiveUpMin minutes in a row: stop like the memory and time guards do
//     (progress saved, `report.stopped`, exit 0); the next scheduled run resumes;
//   - the machine booted less than conv.minUptimeMin minutes ago: do not start at all, same clean stop.
// Tests inject opts.loadavg / opts.uptime (and opts.cores, opts.sleep, opts.clock). Without an injection a test
// process reads neither (a loaded test machine must not slow the suite); a real run reads `os`.
const LOAD_FALLBACK_BASE_MS = 500;
const GATE_TIMEOUT_MS = 30 * 1000;
const GATE_STDERR_MAX = 4096;
const GATE_SLEEP_STEP_MS = 1000;

function inTestProcess() {
  return process.env.KEYFLIP_TEST_OFFLINE === '1' || !!process.env.NODE_TEST_CONTEXT;
}

function cfgNumber(ctx, over, key) {
  if (over !== undefined && over !== null && over !== '' && Number.isFinite(Number(over)) && Number(over) >= 0) {
    return Number(over);
  }
  return Number(_config.get(ctx, key));
}

function fmtLoad(n) {
  return n == null ? 'n/a' : (Math.round(n * 10) / 10).toFixed(1);
}

function fmtUptime(sec) {
  return sec == null ? 'n/a' : Math.round(sec) < 120 ? Math.round(sec) + ' s' : Math.round(sec / 60) + ' min';
}

function firstStderrLine(stderr) {
  if (!stderr) return '';
  const lines = String(stderr).split(/\r?\n/);
  for (const raw of lines) {
    // eslint-disable-next-line no-control-regex
    const clean = raw.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
    if (clean) return clean.slice(0, 300);
  }
  return '';
}

function gateFailWhy(res, code) {
  const detail = firstStderrLine(res && res.stderr);
  if (res && res.timedOut) return 'timed out after 30 s' + (detail ? ': ' + detail : '');
  if (res && res.error) return ((res.error && res.error.message) || String(res.error)).slice(0, 300);
  if (res && res.signal) return 'signal ' + res.signal + (detail ? ': ' + detail : '');
  if (code !== null) return 'exit ' + code + (detail ? ': ' + detail : '');
  return 'exit unknown' + (detail ? ': ' + detail : '');
}

function spawnGateCmd(cmd) {
  return new Promise(function (resolve) {
    const shell = process.platform === 'win32' ? 'cmd' : '/bin/sh';
    const args = process.platform === 'win32' ? ['/c', cmd] : ['-c', cmd];
    let settled = false;
    let timedOut = false;
    const chunks = [];
    let bytes = 0;
    let child = null;
    let timer = null;
    let killTimer = null;

    function finish(res) {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      resolve(res);
    }

    try {
      child = childProcess.spawn(shell, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    } catch (e) {
      finish({ code: null, stderr: '', signal: null, timedOut: false, error: e });
      return;
    }

    if (child.stderr) {
      child.stderr.on('data', function (buf) {
        if (bytes >= GATE_STDERR_MAX) return;
        const b = Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf));
        const take = b.subarray(0, GATE_STDERR_MAX - bytes);
        chunks.push(take);
        bytes += take.length;
      });
    }

    timer = setTimeout(function () {
      timedOut = true;
      try {
        child.kill('SIGTERM');
      } catch {
        /* process may already have exited */
      }
      killTimer = setTimeout(function () {
        try {
          child.kill('SIGKILL');
        } catch {
          /* best-effort */
        }
        finish({
          code: null,
          stderr: Buffer.concat(chunks).toString('utf8'),
          signal: null,
          timedOut: true,
          error: null,
        });
      }, 2000);
      if (killTimer.unref) killTimer.unref();
    }, GATE_TIMEOUT_MS);
    if (timer.unref) timer.unref();

    child.on('error', function (e) {
      finish({
        code: null,
        stderr: Buffer.concat(chunks).toString('utf8'),
        signal: null,
        timedOut: timedOut,
        error: e,
      });
    });
    child.on('close', function (code, signal) {
      finish({
        code: typeof code === 'number' ? code : null,
        stderr: Buffer.concat(chunks).toString('utf8'),
        signal: signal || null,
        timedOut: timedOut,
        error: null,
      });
    });
  });
}

function makeLoadPacer(ctx, opts, guard, pauseMs) {
  opts = opts || {};
  const clock = typeof opts.clock === 'function' ? opts.clock : Date.now;
  const sleep = typeof opts.sleep === 'function' ? opts.sleep : pauseAtLeast;
  const num = function (v) {
    const n = Array.isArray(v) ? Number(v[0]) : Number(v);
    return Number.isFinite(n) && n >= 0 ? n : null;
  };
  const readLoad =
    typeof opts.loadavg === 'function' ? () => num(opts.loadavg()) : inTestProcess() ? null : () => num(os.loadavg());
  const readUptime =
    typeof opts.uptime === 'function' ? () => num(opts.uptime()) : inTestProcess() ? null : () => num(os.uptime());
  const cores =
    opts.cores > 0
      ? Number(opts.cores)
      : Math.max(
          1,
          typeof os.availableParallelism === 'function' ? os.availableParallelism() : (os.cpus() || []).length,
        );
  const factor = cfgNumber(ctx, opts.maxLoadFactor, 'conv.maxLoadFactor');
  const maxBackoffMs = cfgNumber(ctx, opts.maxBackoffMs, 'conv.maxBackoffMs');
  const giveUpMin = cfgNumber(ctx, opts.loadGiveUpMin, 'conv.loadGiveUpMin');
  const minUptimeMin = cfgNumber(ctx, opts.minUptimeMin, 'conv.minUptimeMin');
  const rawGateCmd =
    typeof opts.embedGateCmd === 'string' ? opts.embedGateCmd : String(_config.get(ctx, 'conv.embedGateCmd') || '');
  const gateCmd = rawGateCmd.trim();
  const gateEveryS =
    opts.embedGateEveryS !== undefined &&
    opts.embedGateEveryS !== null &&
    opts.embedGateEveryS !== '' &&
    Number.isFinite(Number(opts.embedGateEveryS)) &&
    Number(opts.embedGateEveryS) > 0
      ? Number(opts.embedGateEveryS)
      : Number(_config.get(ctx, 'conv.embedGateEveryS'));
  const gateEveryMs = Math.round(gateEveryS * 1000);
  const runGate = !gateCmd
    ? null
    : typeof opts.gateRun === 'function'
      ? opts.gateRun
      : inTestProcess()
        ? null
        : spawnGateCmd;
  const limit = factor * cores;
  const baseMs = pauseMs > 0 ? pauseMs : LOAD_FALLBACK_BASE_MS;
  let step = 0; // consecutive batches that met a load above the limit
  let highSince = null; // when the load first went above twice the limit, in this unbroken stretch
  let lastLoad = null;
  let lastSleepMs = 0;
  let lastGateCheckAt = null;
  let gateWarned = false;
  const warnings = [];
  const holdFiles = opts.holdFiles;

  function logLine(line) {
    if (guard && typeof guard.log === 'function') {
      guard.log(line);
    } else if (typeof opts.log === 'function') {
      try {
        opts.log(line);
      } catch {
        /* a broken logger must never stop the build */
      }
    }
  }

  function warnGateOnce(why) {
    if (gateWarned) return;
    gateWarned = true;
    const msg = 'embedding gate command failed (' + why + '); not waiting';
    warnings.push(msg);
    logLine(msg);
    if (guard && typeof guard.warn === 'function') {
      guard.warn(msg);
    } else if (typeof opts.onWarn === 'function') {
      try {
        opts.onWarn(msg);
      } catch {
        /* best-effort */
      }
    }
  }

  function pausedStop() {
    return {
      reason: 'paused',
      phase: 'embed',
      message: 'embedding paused (keyflip conv index --resume)',
    };
  }

  async function sleepGate(ms) {
    if (!(ms > 0)) return;
    if (typeof opts.sleep === 'function') {
      await opts.sleep(ms);
      return;
    }
    let left = ms;
    while (left > 0) {
      const chunk = Math.min(left, GATE_SLEEP_STEP_MS);
      await pauseAtLeast(chunk);
      left -= chunk;
      guard.assertOk();
      if (embedPaused(ctx, holdFiles)) throw new GuardStop(pausedStop());
    }
  }

  async function checkGate() {
    if (!runGate) return;
    const now0 = clock();
    if (lastGateCheckAt !== null && now0 >= lastGateCheckAt && now0 - lastGateCheckAt < gateEveryMs) return;
    let waitedSince = null;
    let lastWaitReason = null;
    for (;;) {
      guard.assertOk();
      if (embedPaused(ctx, holdFiles)) throw new GuardStop(pausedStop());
      let res = null;
      try {
        res = await runGate(gateCmd);
      } catch (e) {
        res = { code: null, stderr: '', error: e, timedOut: false };
      }
      guard.assertOk();
      if (embedPaused(ctx, holdFiles)) throw new GuardStop(pausedStop());
      const code = res && typeof res.code === 'number' ? res.code : null;
      const failed = !!(res && (res.timedOut || res.error)) || (code !== 0 && code !== 1);
      if (code === 0 && !failed) {
        const now = clock();
        lastGateCheckAt = now;
        if (waitedSince !== null) {
          logLine('embedding resumes after ' + Math.max(0, Math.round((now - waitedSince) / 1000)) + ' s');
        }
        return;
      }
      if (code === 1 && !failed) {
        const reason = firstStderrLine(res && res.stderr) || 'gate command exited 1';
        if (waitedSince === null) waitedSince = clock();
        if (reason !== lastWaitReason) {
          logLine('embedding waits: ' + reason);
          lastWaitReason = reason;
        }
        await sleepGate(gateEveryMs);
        guard.assertOk();
        if (embedPaused(ctx, holdFiles)) throw new GuardStop(pausedStop());
        continue;
      }
      lastGateCheckAt = clock();
      warnGateOnce(gateFailWhy(res, code));
      return;
    }
  }

  function stopObj(load, uptimeSec, extra) {
    return Object.assign(
      {
        reason: 'load',
        load: load,
        uptimeSec: uptimeSec,
        message: 'backing off: load ' + fmtLoad(load) + ', uptime ' + fmtUptime(uptimeSec) + '; next interval resumes',
      },
      extra || {},
    );
  }
  return {
    limit: limit,
    warnings: warnings,
    // The boot-storm check, once, before any work: a stop object or null.
    startupStop: function () {
      if (!(minUptimeMin > 0) || !readUptime) return null;
      const up = readUptime();
      if (up == null || up >= minUptimeMin * 60) return null;
      return stopObj(readLoad ? readLoad() : null, up, { minUptimeMin: minUptimeMin });
    },
    // Called before each embedding batch.
    beforeBatch: async function () {
      await checkGate();
      if (!(factor > 0) || !readLoad) return;
      const load = readLoad();
      if (load == null) return;
      lastLoad = load;
      const now = clock();
      if (load > 2 * limit) {
        if (highSince === null) highSince = now;
        if (giveUpMin > 0 && now - highSince >= giveUpMin * 60000) {
          throw new GuardStop(
            stopObj(load, readUptime ? readUptime() : null, { giveUpMin: giveUpMin, limit: limit, phase: 'embed' }),
          );
        }
      } else {
        highSince = null;
      }
      if (load > limit) {
        step++;
        lastSleepMs = Math.min(maxBackoffMs, baseMs * Math.pow(2, Math.min(step, 30)));
        if (lastSleepMs > 0) await sleep(lastSleepMs);
        guard.assertOk();
      } else {
        step = 0;
        lastSleepMs = 0;
      }
    },
    // The load and pause part of a progress line.
    note: function () {
      if (!(factor > 0) || lastLoad == null) return '';
      return 'load ' + fmtLoad(lastLoad) + ' (limit ' + fmtLoad(limit) + ') · pause ' + (pauseMs + lastSleepMs) + ' ms';
    },
  };
}

// Remove stage files a killed run left behind (the pid is in the name, so a live run's are kept).
function sweepStaleStageFiles(ctx) {
  for (const dir of [chunksDir(ctx), tokensDir(ctx)]) {
    let names = [];
    try {
      names = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const n of names) {
      const m = /\.stage-(\d+)-\d+-[0-9a-f]+$/.exec(n);
      if (!m || pidAlive(Number(m[1]))) continue;
      try {
        fs.rmSync(path.join(dir, n), { force: true });
      } catch {
        /* best-effort */
      }
    }
  }
}

function pushCapped(arr, item, report, key) {
  if (arr.length < MAX_REPORT_ENTRIES) arr.push(item);
  else report[key] = (report[key] || 0) + 1;
}

// ---- scan state: what a scan put off, kept between runs -------------------------------------
// The hourly scan used to start from the newest transcripts, which are the big ones still being written. One of
// them could hold the scan for the whole run (a local profanity model classifying 40 000 sentences of one chat
// again every time it grew), the daemon killed the run, and the next run started at the same file: thousands of
// older transcripts were never reached and nothing said so. Now:
//   - the scan order is: never indexed (oldest first), then changed, then the ones an earlier run put off, then
//     the unchanged ones (one stat each);
//   - a big transcript written in the last minutes (conv.liveSkipMb / conv.liveSkipMinutes) is indexed up to its
//     stable prefix (last complete line within size) and counted as `live`, never deferred;
//   - a conversation still being classified after conv.maxSourceMinutes is put off, and the verdicts it already
//     has are kept on disk (`classify/`), so the next run carries on from there instead of starting again;
//   - the heavy source being parsed is written down first; a run that finds the note of a dead process knows
//     that source was the one in hand when the run died, moves it to the back and, after KILLED_GIVE_UP deaths
//     on the same unchanged file, leaves it out until the file changes;
//   - a source over the size limit (conv.maxSourceMb) keeps its row and is named with the time it is indexed up to;
//   - every run records how many discovered sources are in the index and why the rest are not.
const SCAN_STATE_FILE = 'scan-state.json';
const HEAVY_SOURCE_BYTES = 8 * 1048576;
const KILLED_GIVE_UP = 3;
const CLASSIFY_CACHE_MIN = 1000; // a conversation with this many classified sentences keeps its verdicts
const CLASSIFY_SAVE_MS = 30 * 1000;
const PREPARE_WINDOW = 400; // messages per classifier window
const MAX_DEFERRED_LIST = 200;
const DEFERRED_REASONS = ['live', 'slow', 'killed', 'too-large'];

class SourceDeferred extends Error {
  constructor(reason, message) {
    super(message || 'source deferred (' + reason + ')');
    this.name = 'SourceDeferred';
    this.reason = reason;
  }
}

function scanStatePath(ctx) {
  return path.join(dirOf(ctx), SCAN_STATE_FILE);
}

function readScanState(ctx) {
  const empty = { deferred: Object.create(null), current: null, lastRun: null };
  let j;
  try {
    j = JSON.parse(fs.readFileSync(scanStatePath(ctx), 'utf8'));
  } catch {
    return empty;
  }
  if (!j || typeof j !== 'object') return empty;
  const deferred = Object.create(null);
  if (j.deferred && typeof j.deferred === 'object') {
    Object.keys(j.deferred).forEach((k) => {
      const d = j.deferred[k];
      if (d && typeof d === 'object' && DEFERRED_REASONS.indexOf(d.reason) !== -1) deferred[k] = d;
    });
  }
  return {
    deferred: deferred,
    current: j.current && typeof j.current === 'object' && j.current.key ? j.current : null,
    lastRun: j.lastRun && typeof j.lastRun === 'object' ? j.lastRun : null,
  };
}

function writeScanState(ctx, state) {
  try {
    _fsutil.atomicWrite(
      scanStatePath(ctx),
      JSON.stringify({ version: 1, deferred: state.deferred, current: state.current, lastRun: state.lastRun }),
      0o600,
    );
    return true;
  } catch {
    return false; // the index itself is fine; only the bookkeeping of what was put off is lost
  }
}

function classifyCachePath(ctx, srcKey) {
  return path.join(dirOf(ctx), 'classify', keyOf('src:' + srcKey) + '.json');
}

function sentenceHash(text) {
  return crypto.createHash('sha1').update(String(text)).digest('hex').slice(0, 16);
}

// Verdicts of the local profanity model for one conversation, by sentence hash (no text is stored).
function readClassifyCache(file, model, modelHash) {
  const cache = new Map();
  let j;
  try {
    j = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return cache;
  }
  if (!j || j.model !== model || j.modelHash !== modelHash || !j.scores || typeof j.scores !== 'object') return cache;
  Object.keys(j.scores).forEach((h) => {
    const v = Number(j.scores[h]);
    if (Number.isFinite(v)) cache.set(h, v);
  });
  return cache;
}

function writeClassifyCache(file, model, modelHash, cache) {
  const scores = Object.create(null);
  cache.forEach((v, h) => {
    scores[h] = v;
  });
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    _fsutil.atomicWrite(file, JSON.stringify({ model: model, modelHash: modelHash, scores: scores }), 0o600);
  } catch {
    /* only a speed-up for the next run */
  }
}

// The profanity filter's sentence classification for a long conversation, a window of messages at a time: the
// classifier never holds every sentence of a 20 000-message chat at once, and the time budget is checked between
// windows as well as between classifier batches. A short conversation is prepared in one call, as before.
async function prepareMasks(filter, conv, windowed) {
  const msgs = conv.messages || [];
  if (!windowed || msgs.length <= PREPARE_WINDOW) {
    const p = await filter.prepare(conv);
    return { title: p.mask, of: null, mask: p.mask };
  }
  const of = new Map();
  let title = null;
  for (let i = 0; i < msgs.length; i += PREPARE_WINDOW) {
    const part = msgs.slice(i, i + PREPARE_WINDOW);
    const p = await filter.prepare({ title: i === 0 ? conv.title : null, messages: part });
    if (i === 0) title = p.mask;
    for (const m of part) of.set(m, p.mask);
  }
  return { title: title, of: of, mask: null };
}

// The order a scan takes the discovered sources in (see above), oldest first within a rank. One exception keeps
// the id rule of a collision (two transcripts that parse to one id: the newer one owns it, the other gets a derived
// id): never-indexed sources that will likely share an id (same kind and id hint) are taken together, at the place
// of the oldest of them, newest first.
function scanOrder(sources, byKey, deferredLedger) {
  const rows = sources.map((src, i) => {
    const k = conversations.sourceKey(src);
    const prev = byKey[k];
    let r;
    if (deferredLedger[k]) r = 2;
    else if (!prev) r = 0;
    else if (prev.mtimeMs === src.mtimeMs && prev.size === src.size) r = 3;
    else r = 1;
    return { src: src, r: r, i: i, m: src.mtimeMs || 0, g: r === 0 && src.idHint ? src.kind + '|' + src.idHint : null };
  });
  const groupAt = new Map();
  rows.forEach((x) => {
    if (x.g === null) return;
    const at = groupAt.get(x.g);
    if (at === undefined || x.m < at) groupAt.set(x.g, x.m);
  });
  rows.forEach((x) => {
    x.at = x.g === null ? x.m : groupAt.get(x.g);
  });
  return rows
    .sort((a, b) => {
      if (a.r !== b.r) return a.r - b.r;
      if (a.at !== b.at) return a.at - b.at;
      if (a.g !== null && a.g === b.g) return b.m - a.m || a.i - b.i;
      if (a.g !== b.g) return String(a.g) < String(b.g) ? -1 : 1;
      return a.m - b.m || a.i - b.i;
    })
    .map((x) => x.src);
}

// ---- build ---------------------------------------------------------------------------------

// Parse every source, compare mtime/size (+ content hash after parse), write changed chunk
// files, and optionally embed them. Returns a report; never mutates a tool's own store.
async function build(ctx, opts) {
  opts = opts || {};
  if (opts.embedOnly && opts.embed === false) {
    throw new Error('--embed-only cannot be combined with --no-embed');
  }
  const shard = parseShard(opts.shard);
  const embedUrl = validateEmbedUrl(opts.embedUrl);
  const embedUrlFallback = !!opts.embedUrlFallback;
  const holdFiles = normalizeHoldFiles(opts.holdFiles);
  if ((shard || embedUrl) && !opts.embedOnly) {
    throw new Error('--embed-url and --shard require --embed-only');
  }
  if (embedUrlFallback && !embedUrl) {
    throw new Error('--embed-url-fallback requires --embed-url');
  }
  opts = Object.assign({}, opts, {
    shard: shard,
    embedUrl: embedUrl,
    embedUrlFallback: embedUrlFallback,
    holdFiles: holdFiles,
  });
  let buildLock = null;
  if (opts.embedOnly && shard) {
    const holder = peekLiveBuildLock(ctx);
    if (holder) {
      return {
        ok: true,
        busy: true,
        busyPid: holder.pid || null,
        busyStartedAt: holder.startedAt || null,
        message: 'another conv index run is in progress (pid ' + (holder.pid || '?') + '); this one did nothing',
        candidateSources: 0,
        totalCandidates: 0,
        truncated: 0,
        indexed: 0,
        reused: 0,
        changed: 0,
        removed: 0,
        skipped: 0,
        empty: 0,
        live: 0,
        rechunk: 0,
        duplicates: 0,
        duplicateIds: [],
        errors: [],
        warnings: [],
        deferred: 0,
        deferredReasons: {},
        deferredSources: [],
        embedded: 0,
        embedding: null,
        secretsMasked: 0,
      };
    }
    buildLock = { acquired: true, owned: false, token: null };
  } else {
    buildLock = acquireBuildLock(ctx);
    // A `--background` worker is spawned by a run that still holds the lock for a moment: wait for the parent
    // to let go (up to 15 s) instead of doing nothing.
    for (let i = 0; i < 30 && !buildLock.acquired && buildLock.holder && buildLock.holder.pid === process.ppid; i++) {
      await new Promise(function (r) {
        setTimeout(r, 500);
      });
      buildLock = acquireBuildLock(ctx);
    }
  }
  if (buildLock.error) throw notWritable(buildLock.error);
  if (!buildLock.acquired) {
    const holder = buildLock.holder || {};
    const holderPid = holder.pid || '?';
    return {
      ok: true,
      busy: true,
      busyPid: holder.pid || null,
      busyStartedAt: holder.startedAt || null,
      message: 'another conv index run is in progress (pid ' + holderPid + '); this one did nothing',
      candidateSources: 0,
      totalCandidates: 0,
      truncated: 0,
      indexed: 0,
      reused: 0,
      changed: 0,
      removed: 0,
      skipped: 0,
      empty: 0,
      live: 0,
      rechunk: 0,
      duplicates: 0,
      duplicateIds: [],
      errors: [],
      warnings: [],
      deferred: 0,
      deferredReasons: {},
      deferredSources: [],
      embedded: 0,
      embedding: null,
      embedRefused: {},
      secretsMasked: 0,
    };
  }
  let embedSkipped = null;
  if (!opts.embedOnly && (opts.embed || opts.semantic)) {
    const liveShards = embedShardStatuses(ctx, { checkProcess: true });
    if (liveShards.length > 0) {
      const shardLabels = liveShards.map(function (s) {
        return s.shard;
      });
      embedSkipped = { reason: 'shards-running', shards: shardLabels };
      opts = Object.assign({}, opts, { embed: false, semantic: false, background: false });
      if (typeof opts.log === 'function') {
        opts.log(
          'embedding skipped: sharded embedding is running (' + shardLabels.join(', ') + '); this run only indexes',
        );
      }
    }
  }
  if (opts.embed || opts.semantic || opts.embedOnly) {
    const gone = deletedDefaultModel(ctx, ctx, opts);
    if (gone && opts.embedOnly) {
      if (buildLock.owned) releaseBuildLock(ctx, buildLock.token);
      throw new Error(gone.message);
    }
    if (gone) {
      embedSkipped = { reason: 'default-model-deleted', message: gone.message };
      opts = Object.assign({}, opts, { embed: false, semantic: false, background: false });
      if (typeof opts.log === 'function') opts.log(gone.message);
    }
  }
  const box = {};
  // The CLI asks for this: SIGTERM (the daemon's timeout) or Ctrl-C stops the run like its own limits do, so the
  // conversations scanned so far are committed instead of lost. A second signal exits at once.
  let onSignal = null;
  if (opts.stopOnSignal) {
    onSignal = function (sig) {
      if (box.signalled) process.exit(sig === 'SIGINT' ? 130 : 143);
      box.signalled = sig;
    };
    process.on('SIGTERM', onSignal);
    process.on('SIGINT', onSignal);
    opts = Object.assign({}, opts, {
      signalled: function () {
        return box.signalled || null;
      },
    });
  }
  try {
    // Sidecars written by an older tokenizer must not be trusted by a reuse decision below. A
    // brand-new index has none, so what this run writes is current and gets the version stamp.
    const fresh = !opts.embedOnly && !readMeta(ctx);
    if (!opts.embedOnly) ensureTokenVersion(ctx);
    const report = await buildRun(ctx, opts, box);
    if (embedSkipped) report.embedSkipped = embedSkipped;
    if (fresh) stampFreshTokens(ctx);
    return report;
  } finally {
    // Raw sessions of a run that ended before buildRaw() took them: dropped, and the raw lock released.
    if (box.rawJoint) box.rawJoint.close();
    if (box.guard) box.guard.end();
    if (onSignal) {
      process.removeListener('SIGTERM', onSignal);
      process.removeListener('SIGINT', onSignal);
    }
    if (buildLock.owned) releaseBuildLock(ctx, buildLock.token);
  }
}

async function runEmbedPhase({
  ctx,
  opts,
  next,
  baselineSources,
  space,
  isLegacy,
  guard,
  pacer,
  report,
  snapshotMeta,
  removedIds,
  oldestFirst,
  writeScanPaused,
}) {
  let didEmbedPass = false;
  let embedBaseline = null;
  report.embedRefused = report.embedRefused || {};
  const shard = opts && opts.shard ? parseShard(opts.shard) : null;
  const embedUrl = opts && opts.embedUrl ? validateEmbedUrl(opts.embedUrl) : null;
  const holdFiles = normalizeHoldFiles(opts && opts.holdFiles);
  report.embedding = {
    space: space.hash,
    model: space.model,
    host: space.host,
    remote: space.remote,
    dims: space.dims || 0,
    isLegacy: !!isLegacy,
    shard: shard ? shard.label : null,
    error: null,
    sources: 0,
    chunks: 0,
    reembeddedChunks: 0,
    remainingSources: 0,
  };
  const spaceDoc = isLegacy ? null : readSpaceVec(ctx, space.hash);
  const spaceRows = spaceDoc && spaceDoc.rows ? spaceDoc.rows : Object.create(null);
  const pendingSpaceUpdates = new Map();
  function flushSpaceUpdates() {
    if (isLegacy || !pendingSpaceUpdates.size) return true;
    const ok = writeSpaceVec(ctx, space.hash, space, pendingSpaceUpdates, {
      timeoutMs: opts.metaLockTimeoutMs,
    });
    if (ok) pendingSpaceUpdates.clear();
    return ok;
  }
  // Normal builds embed newest first so active chats become searchable right away; `--embed-only`
  // works through existing pending rows oldest first.
  const forgotten = forgottenKeysOf(ctx);
  const candidates = Object.keys(next)
    .filter((id) => {
      const entry = next[id];
      if (!entry || isForgotten(id, forgotten)) return false;
      if (shard && !sourceInShard(id, shard)) return false;
      if (oldestFirst) {
        if (!(entry.chunks > 0)) return false;
        if (opts.apps && opts.apps.length && !matchesApps(entry, opts.apps)) return false;
      }
      if (isLegacy) {
        const needVec = !entry.vec || entry.vec.space !== space.hash || entry.vec.count !== entry.chunks;
        return needVec || !vectorFileOk(ctx, id, entry.vec);
      }
      const sRow = spaceRows[id];
      const needVec = !sRow || sRow.count !== entry.chunks || _convsummary.usableOf(sRow, entry) !== entry.chunks;
      return needVec || !spaceVectorFileOk(ctx, space.hash, id, sRow, 'f32');
    })
    .sort((a, b) => {
      if (oldestFirst) {
        return (
          String((next[a] && next[a].updatedAt) || '').localeCompare(String((next[b] && next[b].updatedAt) || '')) ||
          a.localeCompare(b)
        );
      }
      return String((next[b] && next[b].updatedAt) || '').localeCompare(String((next[a] && next[a].updatedAt) || ''));
    });
  const maxEmbed = opts.maxEmbedSources ? Math.max(1, Number(opts.maxEmbedSources)) : candidates.length;
  const toEmbed = candidates.slice(0, maxEmbed);
  report.embedding.remainingSources = Math.max(0, candidates.length - toEmbed.length);

  if (opts.embedUrlFallback && !embedUrl) {
    throw new Error('--embed-url-fallback requires --embed-url');
  }
  if (embedPaused(ctx, holdFiles)) {
    releaseEmbedLock(ctx, null, shard);
    report.embedding.paused = true;
    const heldBy = activeHoldFile(holdFiles);
    if (heldBy) report.embedding.holdFile = heldBy;
    report.embedding.remainingSources = candidates.length;
    guard.log(heldBy ? 'embedding paused (hold file present)' : 'embedding paused (keyflip conv index --resume)');
  } else {
    const lockStartedAt = (ctx.now && ctx.now()) || new Date().toISOString();
    const lockRes =
      toEmbed.length > 0
        ? acquireEmbedLock(
            ctx,
            {
              pid: process.pid,
              startedAt: lockStartedAt,
              model: space.model,
              space: space.hash,
              shard: shard ? { k: shard.k, n: shard.n } : null,
              done: 0,
              total: candidates.length,
            },
            shard,
          )
        : { acquired: false, skipped: true };
    if (toEmbed.length > 0 && !lockRes.acquired) {
      // Another embed writer (background worker or concurrent tick) holds a conflicting lock:
      // do not duplicate embedding work, and never overwrite or delete its lock.
      report.embedding.busy = true;
      report.embedding.busyPid = (lockRes.holder && lockRes.holder.pid) || null;
      if (lockRes.reason) report.embedding.busyReason = lockRes.reason;
      report.embedding.remainingSources = candidates.length;
    } else if (toEmbed.length > 0) {
      let preflightOk = true;
      const link = makeEmbedLink({
        embedUrl: embedUrl,
        spaceUrl: space.url,
        fallback: !!opts.embedUrlFallback,
        batchSize: embedBatchOf(opts),
        clock: opts.clock,
        check: (texts) => verifySameSpace(texts, space, Object.assign({}, opts, { embedUrl: embedUrl })),
        onFallback: function (info) {
          recordAneFallback(ctx, Object.assign({ shard: shard, layer: 'main' }, info), opts);
          const f = { reason: info.cause, detail: info.detail, phase: info.phase };
          report.embedding.fallback = Object.assign(f, { n: info.n, median: info.median, min: info.min });
          guard.log(
            info.phase === 'check'
              ? 'same-space check failed (' + info.cause + '); falling back to space URL'
              : 'transport failed mid-run (' + info.detail + '); falling back to space URL',
          );
        },
        log: guard.log,
      });
      try {
        if (embedUrl) {
          const sampleSpace = Object.assign({}, space, { remote: space.remote || !isLoopback(embedUrl) });
          const sampleEmbedInOpts = {
            ctx: ctx,
            embedMaskPii: opts && opts.embedMaskPii,
            embedPiiCategories: opts && opts.embedPiiCategories,
            piiCustom: opts && opts.piiCustom,
            residualCheck: opts && opts.residualCheck,
          };
          const sampleTexts = [];
          for (let si = 0; si < toEmbed.length && sampleTexts.length < SAME_SPACE_SAMPLE_MAX; si++) {
            const chs = readChunks(chunkPath(ctx, toEmbed[si]));
            for (let ci = 0; ci < chs.length && sampleTexts.length < SAME_SPACE_SAMPLE_MAX; ci++) {
              const t = chs[ci] && typeof chs[ci].text === 'string' ? chs[ci].text : '';
              if (!t) continue;
              const prep = prepareEmbedInput(t, sampleSpace, sampleEmbedInOpts);
              if (sampleSpace.remote && !prep.clean) continue;
              if (prep.text) sampleTexts.push(prep.text.slice(0, EMBED_MAX_CHARS));
            }
          }
          const go = await link.start(sampleTexts);
          const check = link.lastCheck;
          report.embedding.sameSpaceCheck = check;
          if (!go) {
            preflightOk = false;
            report.ok = false;
            report.embedding.error = check.error;
            report.embedding.remainingSources = candidates.length;
            guard.log(check.error);
            releaseEmbedLock(ctx, lockRes.token, shard);
          } else if (check.ok && check.samples > 0) {
            guard.log(
              'same-space check passed (' +
                check.samples +
                ' chunks, median ' +
                check.median.toFixed(6) +
                ', min ' +
                check.min.toFixed(6) +
                ')',
            );
          }
        }
        if (preflightOk) {
          didEmbedPass = true;
          embedBaseline = new Map();
          Object.keys(baselineSources || {}).forEach((id) => {
            const s = baselineSources[id];
            if (s) embedBaseline.set(id, String(s.hash || '') + ':' + String(s.chunkBytes || 0));
          });
          let embedDone = 0;
          // The sources that failed in a row, since the endpoint last answered.
          let failed = [];
          // The endpoint proved healthy, or the list is through: these sources were passed over. A run that a pause or a
          // stop ends early records none: its failed sources stay in remainingSources.
          const recordSkipped = () => {
            if (failed.length) {
              report.embedding.skipped = (report.embedding.skipped || []).concat(
                failed.map((f) => ({ id: f.id, chunks: f.chunks })),
              );
            }
            failed = [];
          };
          const recordPaused = () => {
            report.embedding.paused = true;
            const heldBy = activeHoldFile(holdFiles);
            if (heldBy) report.embedding.holdFile = heldBy;
            report.embedding.remainingSources = Math.max(0, candidates.length - report.embedding.sources);
            return heldBy ? 'embedding paused (hold file present)' : 'embedding paused (keyflip conv index --resume)';
          };
          let sinceFlush = 0;
          let lastFlushMs = Date.now();
          let lastLockMs = Date.now();
          let knownSpaceDim = space.dims > 0 ? space.dims : 0;
          if (!knownSpaceDim) {
            if (isLegacy) {
              for (const sid of Object.keys(next)) {
                const s = next[sid];
                if (s && s.vec && s.vec.space === space.hash && s.vec.dim > 0) {
                  knownSpaceDim = s.vec.dim;
                  break;
                }
              }
            } else {
              if (spaceDoc && spaceDoc.dims > 0) {
                knownSpaceDim = spaceDoc.dims;
              } else {
                for (const sid of Object.keys(spaceRows)) {
                  const r = spaceRows[sid];
                  if (r && r.dim > 0) {
                    knownSpaceDim = r.dim;
                    break;
                  }
                }
              }
            }
          }
          const ckSourcesCfg = cfgNumber(ctx, opts.embedCheckpointSources, 'conv.embedCheckpointSources');
          const ckSecCfg = cfgNumber(ctx, opts.embedCheckpointSec, 'conv.embedCheckpointSec');
          const ckSources = Number.isFinite(ckSourcesCfg) && ckSourcesCfg >= 1 ? Math.floor(ckSourcesCfg) : 200;
          const ckMs = (Number.isFinite(ckSecCfg) && ckSecCfg >= 1 ? ckSecCfg : 300) * 1000;
          guard.log(
            'embed start' +
              (shard ? ' [shard ' + shard.label + ']' : '') +
              ': ' +
              toEmbed.length +
              ' of ' +
              candidates.length +
              ' conversations',
          );
          try {
            for (const id of toEmbed) {
              if (embedPaused(ctx, holdFiles)) {
                guard.log(recordPaused());
                break;
              }
              if (opts.embedOnly && shard) {
                const buildHolder = peekLiveBuildLock(ctx);
                if (buildHolder) {
                  report.stopped = {
                    reason: 'build-lock',
                    pid: buildHolder.pid || null,
                    message: 'yielding to conv index build/rescrub (pid ' + buildHolder.pid + ')',
                  };
                  guard.log(report.stopped.message);
                  break;
                }
              }
              const entry = next[id];
              embedDone++;
              guard.step('embed', embedDone, toEmbed.length);
              const embedHalt = guard.check();
              if (embedHalt) {
                report.stopped = embedHalt;
                guard.log(embedHalt.message);
                break;
              }
              if (opts.onProgress) opts.onProgress({ phase: 'embed', done: embedDone, total: toEmbed.length, id: id });
              const chunks = readChunks(chunkPath(ctx, id));
              const diskHashes = chunks.map((c) => c.h);
              const hashesMatch =
                chunks.length === (entry.chunks || 0) &&
                Array.isArray(entry.chunkHashes) &&
                entry.chunkHashes.length === diskHashes.length &&
                diskHashes.every((h, idx) => h === entry.chunkHashes[idx]);
              // Metadata must never outrun the disk. A missing/torn chunk file — or a chunk file
              // rewritten by a concurrent lexical build while this embed pass was running — must
              // reconcile to the actual chunks on disk before embedding.
              if (!hashesMatch) {
                const diskMeta = readMeta(ctx);
                const diskEntry = diskMeta && diskMeta.sources && diskMeta.sources[id];
                if (diskEntry && diskEntry.hash && diskEntry.hash !== entry.hash) {
                  // A concurrent lexical build updated this conversation on disk: adopt its row
                  // and skip embedding stale hashes so prefix reuse can never mismatch.
                  next[id] = diskEntry;
                  continue;
                }
                entry.chunks = chunks.length;
                entry.chunkHashes = diskHashes;
                entry.hash = null;
                if (isLegacy) {
                  entry.vec = null;
                  delete entry.oldVec;
                  try {
                    fs.rmSync(vectorPath(ctx, id), { force: true }); // stale: it described other chunks
                  } catch {
                    /* best-effort */
                  }
                } else {
                  try {
                    fs.rmSync(spaceVectorPath(ctx, space.hash, id, 'f32'), { force: true });
                  } catch {
                    /* best-effort */
                  }
                  delete spaceRows[id];
                  pendingSpaceUpdates.set(id, null);
                }
                if (chunks.length) writeTokens(ctx, id, chunks);
                else dropTokens(ctx, id);
                report.rechunk = (report.rechunk || 0) + 1;
              }
              let answered = false; // did the endpoint embed something for this source?
              try {
                const sRow = isLegacy ? null : spaceRows[id];
                const prev = isLegacy
                  ? usableOldVec(ctx, id, entry) || entry
                  : {
                      vec: sRow ? { space: space.hash, dim: sRow.dim, count: sRow.count } : null,
                      chunkHashes: sRow ? sRow.chunkHashes : null,
                    };
                let vec;
                for (;;) {
                  if (await link.recheck()) report.embedding.fastPathResumed = link.resumed;
                  const linkOpts = Object.assign({}, opts, { embedUrl: link.url });
                  try {
                    vec = await embedSource(ctx, id, chunks, prev, space, linkOpts, guard, pacer, {
                      isLegacy: isLegacy,
                      spaceHash: space.hash,
                      expectedDim: knownSpaceDim,
                      embedRefused: report.embedRefused,
                      size: link.size(),
                      handBack: link.due,
                    });
                    break;
                  } catch (embedErr) {
                    // What this source has so far is in its partial checkpoint: the next round goes on from there.
                    if (embedErr instanceof FastPathDue) continue;
                    if (embedErr instanceof GuardStop || !link.failed(embedErr)) throw embedErr;
                  }
                }
                if (vec) {
                  if (vec.dim > 0 && !knownSpaceDim) knownSpaceDim = vec.dim;
                  const newlyEmbedded = typeof vec._embeddedChunks === 'number' ? vec._embeddedChunks : chunks.length;
                  answered = newlyEmbedded > 0;
                  delete vec._embeddedChunks;
                  // Re-check that a concurrent lexical build did not rewrite the chunk file while
                  // the HTTP embedding call was awaiting. If the chunk hashes on disk changed mid-call,
                  // discard this vector so it is never paired with mismatched chunkHashes.
                  const afterChunks = readChunks(chunkPath(ctx, id));
                  const stillMatches =
                    afterChunks.length === diskHashes.length && afterChunks.every((c, idx) => c.h === diskHashes[idx]);
                  if (!stillMatches) {
                    if (isLegacy) {
                      // Text was only added: the file still holds the vectors of what was there, and the next round
                      // needs the new chunks. After any other rewrite (masking, say) the old vectors go.
                      const grown =
                        afterChunks.length > diskHashes.length &&
                        diskHashes.every((h, idx) => h === afterChunks[idx].h || idx === diskHashes.length - 1);
                      const old = grown ? keepOldVec(ctx, id, { vec: vec }, diskHashes) : null;
                      if (!old) {
                        try {
                          fs.rmSync(vectorPath(ctx, id), { force: true });
                        } catch {
                          /* best-effort */
                        }
                      }
                      const diskMeta = readMeta(ctx);
                      const row = (diskMeta && diskMeta.sources && diskMeta.sources[id]) || entry;
                      row.vec = null;
                      if (old) row.oldVec = old;
                      else delete row.oldVec;
                      next[id] = row;
                    } else {
                      try {
                        fs.rmSync(spaceVectorPath(ctx, space.hash, id, 'f32'), { force: true });
                      } catch {
                        /* best-effort */
                      }
                    }
                    continue;
                  }
                  if (isLegacy) {
                    vec.fileMs = vectorFileAt(ctx, id);
                    entry.vec = vec;
                    delete entry.oldVec;
                  } else {
                    const spaceRow = {
                      dim: vec.dim,
                      count: vec.count,
                      chunkHashes: diskHashes,
                      at: (ctx.now && ctx.now()) || new Date().toISOString(),
                    };
                    spaceRows[id] = spaceRow;
                    pendingSpaceUpdates.set(id, spaceRow);
                  }
                  report.embedded++;
                  report.embedding.sources++;
                  report.embedding.chunks += chunks.length;
                  report.embedding.reembeddedChunks += newlyEmbedded;
                  sinceFlush++;
                  let flushed = false;
                  if (sinceFlush >= ckSources || Date.now() - lastFlushMs >= ckMs) {
                    if (isLegacy) {
                      writeMeta(ctx, snapshotMeta(), {
                        keepPrevious: true,
                        checkpoint: true,
                        baseline: embedBaseline,
                        removedIds: removedIds,
                        shard: shard,
                        metaLockTimeoutMs: opts.metaLockTimeoutMs,
                      });
                    } else {
                      flushSpaceUpdates();
                    }
                    if (opts.onCheckpoint) opts.onCheckpoint(); // test seam: runs as part of the write
                    sinceFlush = 0;
                    // Count the interval from the END of the write: a write slower than the interval must not make
                    // the very next conversation due again (that rewrote meta.json after every conversation).
                    lastFlushMs = Date.now();
                    flushed = true;
                  }
                  if (flushed || Date.now() - lastLockMs >= EMBED_LOCK_REFRESH_MS) {
                    writeEmbedLock(
                      ctx,
                      {
                        pid: process.pid,
                        token: lockRes.token,
                        startedAt: lockStartedAt,
                        model: space.model,
                        space: space.hash,
                        shard: shard ? { k: shard.k, n: shard.n } : null,
                        done: embedDone,
                        total: candidates.length,
                      },
                      shard,
                    );
                    lastLockMs = Date.now();
                  }
                }
              } catch (e) {
                if (e instanceof GuardStop) {
                  if (e.stop && e.stop.reason === 'paused') {
                    recordPaused();
                    guard.log(e.stop.message);
                  } else {
                    report.stopped = e.stop;
                    guard.log(e.stop.message);
                  }
                  break;
                }
                // One unreadable source must not abandon the sources behind it, but an endpoint that answers
                // nothing must not be asked about every source either. After three failures in a row one probe
                // tells the two apart. A local error (disk, vector size) needs no probe: three failures with one
                // of those among them end the run.
                report.embedding.errors = (report.embedding.errors || 0) + 1;
                report.embedding.error = (e && e.message) || String(e);
                report.ok = false; // embedding is incomplete even if the chunks are fine
                failed.push({ id: id, chunks: chunks.length, endpoint: !!(e && e.endpointFailure) });
                if (embedPaused(ctx, holdFiles)) {
                  guard.log(recordPaused()); // no request, so nobody knows whether the endpoint or the sources are bad
                  break;
                }
                if (failed.length < 3) continue;
                if (
                  failed.every((f) => f.endpoint) &&
                  (await probeEmbedEndpoint(space, opts, link.url, knownSpaceDim))
                ) {
                  recordSkipped();
                  continue;
                }
                report.embedding.stoppedOnErrors = true;
                failed = [];
                break;
              }
              if (answered) recordSkipped();
            }
            // With nothing left over the run is complete, whatever the pause says.
            if (failed.length && !report.embedding.paused && !report.stopped) {
              if (embedPaused(ctx, holdFiles)) guard.log(recordPaused());
              else recordSkipped();
            }
          } finally {
            if (!isLegacy && pendingSpaceUpdates.size && !flushSpaceUpdates()) {
              report.ok = false;
              const lockErr = 'vec.json write skipped (vec.lock busy)';
              report.errors.push({ path: spaceVecPath(ctx, space.hash), app: 'conv-index', error: lockErr });
              if (report.embedding && !report.embedding.error) report.embedding.error = lockErr;
            }
            releaseEmbedLock(ctx, lockRes.token, shard);
          }
          if (!report.embedding.paused) {
            report.embedding.remainingSources = Math.max(0, candidates.length - report.embedding.sources);
          }
        }
      } finally {
        if (link.outcome) recordEmbedUrlStats(ctx, link, opts);
      }
    }
  }
  if (report.embedding && report.embedding.paused && typeof writeScanPaused === 'function') {
    writeScanPaused();
  }
  return { didEmbedPass: didEmbedPass, embedBaseline: embedBaseline, isLegacy: isLegacy };
}

async function buildRun(ctx, opts, box) {
  const embedOnly = !!opts.embedOnly;
  const wantEmbed = embedOnly || !!(opts.embed || opts.semantic);
  // The load brake. Its boot-storm check comes first of all: a run right after boot must not even load the local
  // profanity model (the heaviest start-up step), so the answer is known before anything else is done.
  const pacer =
    wantEmbed && !opts.background
      ? makeLoadPacer(
          ctx,
          opts,
          {
            assertOk: function () {
              if (box.guard) box.guard.assertOk();
            },
            log: function (line) {
              if (box.guard) box.guard.log(line);
            },
            warn: function (msg) {
              if (box.report && Array.isArray(box.report.warnings)) {
                box.report.warnings.push({ app: 'embed-gate', error: msg });
              }
            },
          },
          embedPauseOf(opts),
        )
      : null;
  const earlyStop = pacer ? pacer.startupStop() : null;
  if (embedOnly) {
    const guard = makeRunGuard(Object.assign({}, opts, { log: typeof opts.log === 'function' ? opts.log : null }));
    box.guard = guard;
    if (pacer) guard.setNote(pacer.note);
    const space = spaceOf(opts, ctx);
    if (opts.background) {
      const bg = spawnBackgroundEmbed(ctx, opts);
      const out = {
        ok: true,
        embedOnly: true,
        candidateSources: 0,
        totalCandidates: 0,
        truncated: 0,
        indexed: 0,
        reused: 0,
        changed: 0,
        removed: 0,
        skipped: 0,
        empty: 0,
        live: 0,
        rechunk: 0,
        duplicates: 0,
        duplicateIds: [],
        errors: [],
        warnings: [],
        deferred: 0,
        deferredReasons: {},
        deferredSources: [],
        embedded: 0,
        embedding: null,
        backgroundEmbed: bg,
        secretsMasked: 0,
      };
      if (bg && bg.paused) {
        const st = status(ctx, opts);
        out.embedding = {
          space: space.hash,
          model: space.model,
          host: space.host,
          remote: space.remote,
          error: null,
          sources: 0,
          chunks: 0,
          reembeddedChunks: 0,
          remainingSources: st.pendingSources || 0,
          paused: true,
        };
        const curScan = readScanState(ctx);
        if (curScan.lastRun) {
          curScan.lastRun.embedPaused = true;
          writeScanState(ctx, curScan);
        }
      }
      out.peakRssBytes = guard.peakRss();
      return out;
    }
    const meta = readMeta(ctx);
    const report = {
      ok: true,
      embedOnly: true,
      candidateSources: 0,
      totalCandidates: 0,
      truncated: 0,
      indexed: 0,
      reused: 0,
      changed: 0,
      removed: 0,
      skipped: 0,
      empty: 0,
      live: 0,
      rechunk: 0,
      duplicates: 0,
      duplicateIds: [],
      errors: [],
      warnings: [],
      deferred: 0,
      deferredReasons: {},
      deferredSources: [],
      embedded: 0,
      embedding: null,
      embedRefused: {},
      profanityFilter: _config.get(ctx, 'conv.profanityFilter') ? 'on' : 'off',
      profanityModel: _profanity.normalizeModelId(_config.get(ctx, 'conv.profanityModel')),
      profanityMasked: meta ? countProfanityMasked(meta.sources) : 0,
      profanityModelMasked: meta ? countProfanityModelMasked(meta.sources) : 0,
      secretsMasked: 0,
      stats: (meta && meta.stats) || emptyMeta().stats,
    };
    box.report = report;
    if (earlyStop) {
      report.stopped = earlyStop;
      guard.log(earlyStop.message);
      report.peakRssBytes = guard.peakRss();
      return report;
    }
    if (!meta || !meta.sources) {
      report.embedding = {
        space: space.hash,
        model: space.model,
        host: space.host,
        remote: space.remote,
        error: null,
        sources: 0,
        chunks: 0,
        reembeddedChunks: 0,
        remainingSources: 0,
      };
      report.peakRssBytes = guard.peakRss();
      return report;
    }
    const next = Object.create(null);
    Object.keys(meta.sources).forEach((id) => {
      if (meta.sources[id]) next[id] = Object.assign({}, meta.sources[id]);
    });
    const isLegacy = isLegacyBuildTarget(ctx, meta, space);
    const removedIds = new Set();
    const snapshotMeta = () => ({
      schemaVersion: SCHEMA_VERSION,
      builtAt: meta.builtAt || (ctx.now && ctx.now()) || new Date().toISOString(),
      embedding:
        isLegacy && report.embedding
          ? {
              space: report.embedding.space,
              model: report.embedding.model,
              host: report.embedding.host,
              remote: report.embedding.remote,
              url: space.url,
              dims: space.dims || 0,
            }
          : meta.embedding || null,
      candidateSources: meta.candidateSources != null ? meta.candidateSources : Object.keys(next).length,
      truncated: meta.truncated || 0,
      profanitySig: meta.profanitySig || null,
      profanityModel: meta.profanityModel || report.profanityModel,
      profanityMasked: countProfanityMasked(next),
      profanityModelMasked: countProfanityModelMasked(next),
      stats: countStats(next),
      sources: next,
    });
    guard.start();
    const { didEmbedPass, embedBaseline } = await runEmbedPhase({
      ctx: ctx,
      opts: opts,
      next: next,
      baselineSources: meta.sources,
      space: space,
      isLegacy: isLegacy,
      guard: guard,
      pacer: pacer,
      report: report,
      snapshotMeta: snapshotMeta,
      removedIds: removedIds,
      oldestFirst: true,
      writeScanPaused: function () {
        const curScan = readScanState(ctx);
        if (curScan.lastRun) {
          curScan.lastRun.embedPaused = true;
          writeScanState(ctx, curScan);
        }
      },
    });
    const built = snapshotMeta();
    if (didEmbedPass && isLegacy) {
      const finalWrote = writeMeta(ctx, built, {
        keepPrevious: true,
        checkpoint: true,
        baseline: embedBaseline,
        removedIds: removedIds,
        shard: opts.shard || null,
        metaLockTimeoutMs: opts.metaLockTimeoutMs,
      });
      if (!finalWrote) {
        report.ok = false;
        report.errors.push({
          path: metaPath(ctx),
          app: 'conv-index',
          error: 'meta.json write skipped (meta.lock busy)',
        });
        if (report.embedding && !report.embedding.error) {
          report.embedding.error = 'meta.json write skipped (meta.lock busy)';
        }
      }
      report.stats = built.stats;
    }
    if (!opts.dryRun && bitsBuildAllowed(report)) {
      try {
        report.bits = await buildBitsNow(ctx, opts);
      } catch (e) {
        report.bits = { main: { ok: false, reason: 'build-failed', detail: (e && e.message) || String(e) }, raw: null };
      }
    }
    report.peakRssBytes = guard.peakRss();
    return report;
  }
  const profanityEnabled =
    typeof opts.profanityFilter === 'boolean' ? opts.profanityFilter : _config.get(ctx, 'conv.profanityFilter');
  const configuredModel = profanityEnabled
    ? _profanity.normalizeModelId(_config.get(ctx, 'conv.profanityModel'))
    : 'off';
  const profanityThreshold = _config.get(ctx, 'conv.profanityThreshold');
  let activeModelId = configuredModel;
  let activeModelHash = '';
  let activeClassifier = null;
  let modelFallback = false;
  let modelWarning = null;
  if (profanityEnabled && configuredModel !== 'off') {
    if (typeof opts.profanityClassifier === 'function') {
      activeClassifier = opts.profanityClassifier;
      activeModelHash = 'injected';
    } else {
      const installed = _profanityModel.getInstalledModel(ctx, configuredModel);
      if (!installed) {
        modelFallback = true;
        activeModelId = 'off';
        modelWarning = {
          path: _profanityModel.modelsRootDir(ctx) || '',
          app: 'profanity-model',
          error:
            'profanity model "' +
            configuredModel +
            '" is not installed locally — falling back to word list (install with `keyflip conv profanity-model install ' +
            configuredModel +
            '`)',
        };
      } else {
        try {
          // On an early stop nothing is scanned, so the model is not loaded; its id and hash still go into the
          // signature, so the index rows keep describing the model they were written with.
          activeClassifier = earlyStop ? null : await _profanityModel.loadLocalClassifier(ctx, configuredModel);
          activeModelHash = installed.hash || installed.version || '1';
        } catch (e) {
          modelFallback = true;
          activeModelId = 'off';
          modelWarning = {
            path: installed.dir || '',
            app: 'profanity-model',
            error:
              'failed to load local profanity model "' +
              configuredModel +
              '" (' +
              ((e && e.message) || String(e)) +
              ') — falling back to word list',
          };
        }
      }
    }
  }
  const curProfanitySig = _profanity.profanitySignature(ctx, profanityEnabled, {
    model: activeModelId,
    modelHash: activeModelHash,
    threshold: profanityThreshold,
    fallback: modelFallback,
  });
  const guard = makeRunGuard(Object.assign({}, opts, { log: typeof opts.log === 'function' ? opts.log : null }));
  // The classifier works through every sentence of a conversation in one call, which can take
  // minutes on a long chat: let the run guard speak between small batches, not only between sources.
  box.guard = guard;
  const clock = typeof opts.clock === 'function' ? opts.clock : Date.now;
  // The conversation being classified: its time budget and the verdicts it already has (by sentence hash), so a
  // sentence classified once - in this run or an earlier one that was stopped - is never sent to the model again.
  let cur = null;
  const sourceBudgetMs =
    opts.maxSourceMs != null
      ? guardNumber(opts.maxSourceMs, 0)
      : guardNumber(
          opts.maxSourceMinutes != null ? opts.maxSourceMinutes : _config.get(ctx, 'conv.maxSourceMinutes'),
          0,
        ) * 60000;
  function saveClassify(force) {
    if (!cur || !cur.dirty || !cur.file) return;
    if (!force && cur.cache.size < CLASSIFY_CACHE_MIN) return;
    writeClassifyCache(cur.file, activeModelId, activeModelHash, cur.cache);
    cur.dirty = false;
    cur.savedAt = clock();
  }
  function checkSourceBudget() {
    if (!cur || !(sourceBudgetMs > 0)) return;
    const spent = clock() - cur.startedAt;
    if (spent > sourceBudgetMs) {
      throw new SourceDeferred(
        'slow',
        'still classifying after ' +
          Math.round(spent / 1000) +
          's (' +
          cur.cache.size +
          ' sentences kept for the next run)',
      );
    }
  }
  const guardedClassifier = activeClassifier
    ? async function (texts) {
        const list = Array.isArray(texts) ? texts : [];
        const out = new Array(list.length);
        const hashes = cur ? new Array(list.length) : null;
        const todo = [];
        for (let i = 0; i < list.length; i++) {
          if (cur) {
            const h = sentenceHash(list[i]);
            hashes[i] = h;
            if (cur.cache.has(h)) {
              out[i] = { score: cur.cache.get(h) };
              continue;
            }
          }
          todo.push(i);
        }
        for (let i = 0; i < todo.length; i += CLASSIFY_GUARD_BATCH) {
          guard.assertOk();
          checkSourceBudget();
          const idx = todo.slice(i, i + CLASSIFY_GUARD_BATCH);
          const part = await activeClassifier(idx.map((j) => list[j]));
          idx.forEach((j, k) => {
            const r = part && part[k];
            out[j] = r;
            if (cur) {
              cur.cache.set(hashes[j], r && typeof r.score === 'number' && Number.isFinite(r.score) ? r.score : 0);
              cur.dirty = true;
            }
          });
          if (cur && clock() - cur.savedAt >= CLASSIFY_SAVE_MS) saveClassify(true);
        }
        return out;
      }
    : null;
  const profanityFilterObj = profanityEnabled
    ? _profanity.createFilter({
        configDir: ctx.configDir,
        model: activeModelId,
        threshold: profanityThreshold,
        classifier: guardedClassifier,
      })
    : null;
  const profanityMask = profanityFilterObj ? profanityFilterObj.mask : null;
  const rebuildProfanity = !!opts.rebuildProfanity;
  // A conversation whose source file was deleted stays in the index (row, chunks, vectors) unless
  // the user turned conv.keepDeleted off. Off only affects sources that vanish from then on.
  const keepDeleted = typeof opts.keepDeleted === 'boolean' ? opts.keepDeleted : _config.get(ctx, 'conv.keepDeleted');
  const dsOpts = { apps: opts.apps, foreign: opts.foreign, limitSources: opts.limitSources };
  const discoverStartedAt = Date.now();
  const discoverFn = typeof opts.discover === 'function' ? opts.discover : conversations.discover;
  const sources = discoverFn(ctx, dsOpts);
  const discoverMs = Date.now() - discoverStartedAt;
  let meta = readMeta(ctx) || emptyMeta();
  let forgotten = forgottenKeysOf(ctx);
  const forgets =
    forgotten.size && !earlyStop
      ? _convforget.finishPending(ctx, meta, { toTrash: opts.toTrash }, forgetCore())
      : { finished: [], pending: [] };
  if (forgets.finished.length) {
    meta = readMeta(ctx) || emptyMeta();
    forgotten = forgottenKeysOf(ctx); // the entries say now which source each of them was
  }
  // Not finished in this run: both rows stay as they are (hidden from every answer), so the next run can finish it.
  const unfinishedForgets = new Set(forgets.pending.map((p) => p.id));
  // A source is looked up by its sourceKey (`path#subId` for multi-chat DBs, `path` otherwise),
  // not by a computed id: the id is assigned by the parser (Codex may take it from session_meta
  // rather than the filename), so guessing it here would miss and re-parse every file on every run.
  const byKey = Object.create(null);
  Object.keys(meta.sources).forEach((id) => {
    const s = meta.sources[id];
    const k = conversations.sourceKey(s);
    if (k) byKey[k] = s;
  });
  const next = Object.create(null);
  const removedIds = new Set();
  const discoveredKeys = new Set();
  for (const s of sources) {
    const k = conversations.sourceKey(s);
    if (k) discoveredKeys.add(k);
  }
  const pendingDeletes = [];
  const pendingBlankIds = [];
  const pendingEnsureTokens = [];
  // What earlier runs put off, and the heavy source a dead run had in hand (see "scan state" above).
  const scanState = readScanState(ctx);
  const left = scanState.current;
  if (left && Number(left.pid) !== process.pid && !pidAlive(left.pid)) {
    const old = scanState.deferred[left.key];
    scanState.deferred[left.key] = {
      reason: 'killed',
      size: left.size || 0,
      mtimeMs: left.mtimeMs || 0,
      app: left.app || null,
      at: left.startedAt || null,
      attempts: ((old && old.reason === 'killed' && old.attempts) || 0) + 1,
    };
    scanState.current = null;
  }
  const liveSkipBytes =
    guardNumber(opts.liveSkipMb != null ? opts.liveSkipMb : _config.get(ctx, 'conv.liveSkipMb'), 0) * 1048576;
  const liveSkipMs =
    guardNumber(opts.liveSkipMinutes != null ? opts.liveSkipMinutes : _config.get(ctx, 'conv.liveSkipMinutes'), 0) *
    60000;
  const isLiveSource = (src) =>
    liveSkipBytes > 0 && (src.size || 0) > liveSkipBytes && clock() - (src.mtimeMs || 0) < liveSkipMs;
  const deferredKeys = new Set();
  const unreadableKeys = new Set();
  const emptyKeys = new Set();
  const report = {
    ok: true,
    candidateSources: sources.length,
    totalCandidates: sources.totalCandidates != null ? sources.totalCandidates : sources.length,
    truncated: sources.truncated || 0,
    indexed: 0,
    reused: 0,
    changed: 0,
    removed: 0,
    skipped: 0,
    unreadable: 0,
    empty: 0,
    live: 0,
    rechunk: 0,
    duplicates: 0,
    duplicateIds: [],
    errors: [],
    warnings: [],
    deferred: 0,
    deferredReasons: {},
    deferredSources: [],
    embedded: 0,
    embedding: null,
    embedRefused: {},
    profanityFilter: profanityEnabled ? 'on' : 'off',
    profanityModel: activeModelId,
    profanityMasked: 0,
    profanityModelMasked: 0,
    secretsMasked: 0,
  };
  box.report = report;
  const cappedWarning = (file, app, count) => ({
    path: file,
    app: app,
    error: 'kept the first ' + count + ' messages; the rest are only in the raw layer',
  });
  if (modelWarning) report.warnings.push(modelWarning);
  if (forgets.finished.length) guard.log('finished ' + forgets.finished.length + ' interrupted `conv forget`');
  if (forgets.finished.length || forgets.pending.length) report.forgets = forgets;
  forgets.finished.forEach((f) =>
    f.leftOnDisk.forEach((l) =>
      report.warnings.push({ path: l.file, app: 'conv-index', error: leftOnDiskText(l, 'a forgotten conversation') }),
    ),
  );
  forgets.pending.forEach((p) =>
    report.warnings.push({
      path: metaPath(ctx),
      app: 'conv-index',
      error:
        'an interrupted `conv forget` is not finished: ' +
        p.error +
        '. Until then raw text that other conversations share with it is not found; the next run tries again',
    }),
  );
  // FAB-2914 D1: every image decoded while a source is read is copied once into the image store,
  // so its label keeps resolving to the bytes after the source is gone.
  const imageStore = opts.imageStore === false ? null : _images.openStore(_images.storeDir(ctx.configDir));
  const imageFields = (conv) => {
    const n = _images.wanted(conv.messages).length;
    return n ? { imageScheme: IMAGE_SCHEME, images: n } : { imageScheme: IMAGE_SCHEME };
  };
  const mayHaveImages = _images.makeImageProbe();
  // A store an adapter refused outright contributes no sources at all, so it can never reach the
  // per-source `catch` below. Fold its reason in here: a database past the read budget counts as a
  // skipped source, while a store that still yielded chats from an unreadable -wal is a warning —
  // an unreadable history and an empty one must not print the same line.
  (sources.storeIssues || []).forEach((issue) => {
    report.skipped++;
    if (issue.noMessage) report.unreadable++;
    report.errors.push(issue);
  });
  (sources.storeWarnings || []).forEach((w) => report.warnings.push(w));
  // One id, one conversation. If two DIFFERENT transcripts resolve to the same id, the second
  // one would overwrite the first one's chunk file while the manifest keeps a single row — the
  // counts then disagree with the disk. The newcomer gets a stable, path-derived id instead and
  // the collision is reported, never swallowed.
  const claimed = new Map(); // id -> sourceKey that owns it in this build
  const counted = new Set(); // "id|sourceKey" pairs already reported
  const preClaimed = new Map(); // id -> sourceKey of the row that already has it (see below)
  // A forgotten id stays taken: a second transcript with that id never becomes the conversation the user forgot.
  function claimId(id, srcKey) {
    const owner = claimed.get(id) || preClaimed.get(id);
    const taken = !!owner && owner !== srcKey;
    if (taken || isForgotten(id, forgotten)) {
      const alt = _convforget.secondId(id, srcKey);
      claimed.set(alt, srcKey);
      const key = id + '|' + srcKey;
      if (taken && !counted.has(key)) {
        counted.add(key);
        report.duplicates++;
        if (report.duplicateIds.length < 5) {
          report.duplicateIds.push({ id: id, path: srcKey, keptFor: owner, as: alt });
        }
      }
      return alt;
    }
    claimed.set(id, srcKey);
    return id;
  }
  // The app emptied a chat, cut it short, or went back in it: like the row of a file that is gone, the index may be the
  // last copy of the words that are missing. Only a source that changed on disk counts: words that this version of
  // keyflip reads in another way are no loss. A row that was kept once stays so. `held` in a row tells how many messages
  // its source has now (conv verify asks). What tools wrote is in the raw layer, which only grows.
  const mayHaveLost = (src, prev) =>
    keepDeleted &&
    !!prev &&
    !!prev.id &&
    prev.chunks > 0 &&
    (!!prev.held || prev.mtimeMs !== src.mtimeMs || prev.size !== src.size) &&
    chunkBytesOk(ctx, prev);
  // Nothing is left in the source: the row stays with all it has.
  function holdRow(src, srcKey, prev, conv) {
    if (!mayHaveLost(src, prev) || next[prev.id] || claimId(prev.id, srcKey) !== prev.id) return false;
    next[prev.id] = Object.assign({}, prev, {
      mtimeMs: src.mtimeMs,
      size: src.size,
      path: src.path,
      hash: conv.hash,
      held: { messages: conv.counts.messages },
    });
    report.held = (report.held || 0) + 1;
    pendingEnsureTokens.push(prev.id);
    return true;
  }
  // The chunks to store: those of the source as it is now, and the ones that hold what it lost.
  function keepLost(src, srcKey, had, chunks) {
    const mine = !!had && conversations.sourceKey(had) === srcKey;
    if (!mine || !mayHaveLost(src, had) || (!had.held && had.chunkScheme !== CHUNK_SCHEME)) return null;
    // One that went bad is kept under the hash of what is left of it, so that it does not pass for the one it was.
    // What today's rules mask is masked in the kept ones too: a secret alone in its line would pass for a lost one.
    let old = readChunks(chunkPath(ctx, had.id)).map((c) => {
      const text = maskMainSecrets(profanityMask ? profanityMask(c.text).text : c.text).text;
      const moved = text === c.text ? {} : { text, len: _bm25.tokenize(text).length };
      if (moved.text && c.tr) moved.tr = [[0, text.length]]; // where the words of a tool stood is not known any more
      return Object.assign(c, moved, { h: hashText(text) });
    });
    // An older keyflip did not note which words a tool wrote: a remote client gets none of them.
    if (had.chunkScheme !== CHUNK_SCHEME) old = old.map((c) => Object.assign({}, c, { tr: [[0, c.text.length]] }));
    const got = _convkeep.withLost(old, chunks, CHUNK_OVERLAP);
    if (!got.kept) return null;
    report.held = (report.held || 0) + 1;
    return got.chunks;
  }
  // An unchanged conversation in the index keeps its id although the scan now reaches it last: those sources claim
  // their ids up front, so a newcomer with the same id gets the derived one (and is reported), not them. A changed
  // one does not (it may turn out empty, and its id then goes to the other transcript, as before).
  for (const src of sources) {
    const k = conversations.sourceKey(src);
    const prev = byKey[k];
    if (prev && prev.id && prev.mtimeMs === src.mtimeMs && prev.size === src.size && !preClaimed.has(prev.id)) {
      preClaimed.set(prev.id, k);
    }
  }
  // Is this source, which no row answers for, a conversation the user forgot? Asked BEFORE it is read for the index:
  // that read copies its images into the image store and its tool outputs into the raw layer. Where the id is not
  // known without the file's text, the file is read once for its id alone (only when something was forgotten).
  const known = forgotten.size ? _convforget.forgottenSources(ctx, forgotten) : null;
  const idsRead = new Map(); // sourceKey -> the id the source has by itself, null when it cannot be read
  const foundForgotten = new Map(); // id of an entry that names no source -> the source it means
  function ownIdOf(src) {
    const k = conversations.sourceKey(src);
    if (!idsRead.has(k)) {
      let id = conversations.idBeforeRead(src);
      if (!id) {
        try {
          id = conversations.load(ctx, src, opts).id;
        } catch {
          id = null; // the real read reports it
        }
      }
      idsRead.set(k, id);
    }
    return idsRead.get(k);
  }
  function forgottenSource(src, srcKey, prev) {
    if (!known || (prev && prev.id && prev.scheme === ID_SCHEME)) return false;
    if (known.has(src)) return true;
    const id = ownIdOf(src);
    return !!id && forgottenAs(src, srcKey, id);
  }
  // The same with the id in hand. An entry that names no source means the only one that can be it (see convforget.js).
  function forgottenAs(src, srcKey, id) {
    if (!known) return false;
    const gone = known.is(src, id);
    if (gone !== null) return gone;
    if (byKey[srcKey] || meta.sources[id]) return false;
    for (const other of sources) {
      const k = conversations.sourceKey(other);
      if (k === srcKey || byKey[k] || other.app !== src.app) continue;
      guard.assertOk();
      if (ownIdOf(other) === id) return false;
    }
    foundForgotten.set(id, src);
    return true;
  }
  // A source put off in this run keeps the row the index already has for it: deferred is not removed.
  function deferSource(src, srcKey, prev, reason, detail) {
    const id = (prev && prev.id) || conversations.idBeforeRead(src);
    const indexedTo = (prev && prev.updatedAt) || null;
    report.deferred++;
    report.deferredReasons[reason] = (report.deferredReasons[reason] || 0) + 1;
    if (report.deferredSources.length < MAX_DEFERRED_LIST) {
      report.deferredSources.push({
        path: src.path,
        app: src.app || null,
        surface: src.surface || null,
        bytes: src.size || 0,
        reason: reason,
        detail: detail || null,
        hasOlderCopy: !!(prev && prev.id),
        id: id,
        indexedTo: indexedTo,
      });
    }
    deferredKeys.add(srcKey);
    const old = scanState.deferred[srcKey];
    scanState.deferred[srcKey] = {
      reason: reason,
      size: src.size || 0,
      mtimeMs: src.mtimeMs || 0,
      app: src.app || null,
      at: new Date(clock()).toISOString(),
      attempts: reason === 'slow' ? ((old && old.attempts) || 0) + 1 : (old && old.attempts) || 0,
    };
    // `conv status` names it from here.
    if (reason === 'too-large')
      Object.assign(scanState.deferred[srcKey], { id: id, indexedTo: indexedTo, detail: detail });
    if (prev && prev.id && !next[prev.id] && claimId(prev.id, srcKey) === prev.id) {
      next[prev.id] = Object.assign({}, prev, accounts.fields(prev));
    }
  }
  const space = wantEmbed ? buildSpaceOf(ctx, opts) : null;
  const isLegacy = space ? isLegacyBuildTarget(ctx, meta, space) : false;
  if (pacer) guard.setNote(pacer.note);
  if (wantEmbed && opts.background) {
    // Write lexical chunks synchronously first, then kick off a detached background worker to
    // generate or migrate embeddings incrementally without blocking the terminal.
    const lexReport = await build(ctx, Object.assign({}, opts, { embed: false, semantic: false, background: false }));
    const bg = spawnBackgroundEmbed(ctx, opts);
    lexReport.backgroundEmbed = bg;
    if (bg && bg.paused) {
      const st = status(ctx, opts);
      lexReport.embedding = {
        space: space.hash,
        model: space.model,
        host: space.host,
        remote: space.remote,
        error: null,
        sources: 0,
        chunks: 0,
        reembeddedChunks: 0,
        remainingSources: st.pendingSources || 0,
        paused: true,
      };
      const curScan = readScanState(ctx);
      if (curScan.lastRun) {
        curScan.lastRun.embedPaused = true;
        writeScanState(ctx, curScan);
      }
    }
    return lexReport;
  }
  // WHICH ACCOUNT worked on each conversation. The switch timelines and the account lists are
  // read ONCE for the whole pass: placing a row on a timeline is cheap, but re-reading the
  // action log ~1900 times would not be. A reused row is re-attributed too — the transcript
  // did not change, but the account that was live when it was written may have been learned
  // since the last pass.
  const accounts = _convaccounts.attributor(ctx);
  sweepStaleStageFiles(ctx);
  // Finished conversations are written to stage files at once (chunk text never piles up in
  // memory) and renamed into place, together with meta.json, every SCAN_FLUSH_SOURCES sources.
  const stageSuffix = '.stage-' + process.pid + '-' + Date.now() + '-' + crypto.randomBytes(4).toString('hex');
  const stagedRenames = [];
  function stageConversation(id, chunks, entry) {
    const body = chunks.map((c) => JSON.stringify(c)).join('\n') + '\n';
    entry.chunkBytes = Buffer.byteLength(body);
    const targetChunk = chunkPath(ctx, id);
    const tmpChunk = targetChunk + stageSuffix;
    _fsutil.atomicWrite(tmpChunk, body, 0o600);
    stagedRenames.push({ tmp: tmpChunk, dest: targetChunk });
    const targetTok = tokenPath(ctx, id);
    const tmpTok = targetTok + stageSuffix;
    const tokFiles = encodeTokenFiles(chunks);
    _fsutil.atomicWrite(tmpTok, tokFiles.tok, 0o600);
    stagedRenames.push({ tmp: tmpTok, dest: targetTok });
    const targetVoc = vocPath(ctx, id);
    const tmpVoc = targetVoc + stageSuffix;
    _fsutil.atomicWrite(tmpVoc, tokFiles.voc, 0o600);
    stagedRenames.push({ tmp: tmpVoc, dest: targetVoc });
  }
  function applyStagedRenames(refreshMetaLock) {
    let ops = 0;
    while (stagedRenames.length) {
      const r = stagedRenames[0];
      fs.mkdirSync(path.dirname(r.dest), { recursive: true });
      fs.renameSync(r.tmp, r.dest);
      stagedRenames.shift();
      ops++;
      if (ops % 200 === 0 && typeof refreshMetaLock === 'function') refreshMetaLock();
    }
  }
  // Mid-scan commit: the rows scanned so far plus the untouched rows of the previous index. Nothing
  // is removed here (that waits for a finished scan), so a stop at any moment leaves a whole index.
  const scanFlushSources = opts.scanFlushSources > 0 ? Math.floor(opts.scanFlushSources) : SCAN_FLUSH_SOURCES;
  let sinceScanFlush = 0;
  let lastScanFlushMs = Date.now();
  function flushScan() {
    if (!stagedRenames.length) return;
    const rows = Object.create(null);
    Object.assign(rows, meta.sources, next);
    const snap = {
      schemaVersion: SCHEMA_VERSION,
      builtAt: (ctx.now && ctx.now()) || new Date().toISOString(),
      embedding: meta.embedding || null,
      candidateSources: meta.candidateSources != null ? meta.candidateSources : Object.keys(rows).length,
      truncated: meta.truncated || 0,
      profanitySig: meta.profanitySig || curProfanitySig,
      profanityModel: activeModelId,
      profanityMasked: countProfanityMasked(rows),
      profanityModelMasked: countProfanityModelMasked(rows),
      stats: countStats(rows),
      sources: rows,
    };
    const ok = writeMeta(ctx, snap, {
      keepPrevious: true,
      force: !!opts.force,
      beforeMerge: applyStagedRenames,
      removedIds: new Set(),
      metaLockTimeoutMs: opts.metaLockTimeoutMs,
    });
    // A busy meta.lock only postpones the commit: the staged files stay and go in with the next one.
    if (ok) {
      sinceScanFlush = 0;
      lastScanFlushMs = Date.now();
    }
  }
  const knownBefore = Object.keys(meta.sources).length;
  const ordered = scanOrder(sources, byKey, scanState.deferred);
  const notIndexedBefore = sources.filter((src) => !byKey[conversations.sourceKey(src)]).length;
  guard.log('discover: ' + sources.length + ' sources in ' + Math.round(discoverMs / 1000) + 's');
  guard.log(
    'scan start: ' +
      sources.length +
      ' sources, ' +
      knownBefore +
      ' already indexed' +
      (knownBefore ? ' (resuming)' : '') +
      ', ' +
      notIndexedBefore +
      ' never indexed (oldest first)' +
      (Object.keys(scanState.deferred).length
        ? ', ' + Object.keys(scanState.deferred).length + ' put off by earlier runs'
        : ''),
  );
  // FAB-2914 D2: a source this pass reads hands its raw items over in the same read (see makeRawJoint).
  const rawOn = typeof opts.raw === 'boolean' ? opts.raw : _config.get(ctx, 'conv.raw') !== false;
  const rawJoint = rawOn ? makeRawJoint(ctx, opts, guard, profanityMask) : null;
  box.rawJoint = rawJoint;
  guard.start();
  let done = 0;
  let scanStop = null;
  try {
    // A boot storm: the machine came up minutes ago. Nothing is scanned or embedded; the rows stay as they were.
    if (earlyStop) throw new GuardStop(earlyStop);
    let lastYieldMs = Date.now();
    for (const src of ordered) {
      done++;
      guard.step('scan', done, sources.length);
      // A stretch of unchanged rows (or of `--force-images` probes) never awaits, and a signal handler only
      // runs on the event loop: give it a turn about once a second so SIGTERM/Ctrl-C can stop the run.
      if (Date.now() - lastYieldMs >= 1000) {
        await new Promise((resolve) => setImmediate(resolve));
        lastYieldMs = Date.now();
      }
      guard.assertOk();
      if (opts.onProgress) opts.onProgress({ phase: 'scan', done: done, total: sources.length, id: src.path });
      const srcKey = conversations.sourceKey(src);
      const prev = byKey[srcKey];
      if (prev && prev.id && isForgotten(prev.id, forgotten)) {
        if (unfinishedForgets.has(prev.id)) {
          claimed.set(prev.id, srcKey);
          next[prev.id] = prev;
          report.skipped++;
          continue;
        }
        removedIds.add(prev.id);
        pendingDeletes.push(prev.id);
        report.skipped++;
        continue;
      }
      const live = isLiveSource(src);
      let outcome = 'done';
      let marked = false;
      try {
        // The index has this Slack day from its .jsonl, which is still there but gives no message now (a store issue
        // says so). The .json may hold less, so it does not replace the indexed day.
        if (src.passedOver && byKey[path.resolve(src.passedOver)]) {
          unreadableKeys.add(srcKey);
          continue;
        }
        // Fast path BEFORE parsing: an unchanged file keeps its id and hash by definition, so a
        // no-op build is a stat() per source instead of re-reading every transcript. A row from
        // an older id scheme is re-parsed once, so the id is re-derived under the current one.
        const prevSigOk = ((prev && prev.profanitySig) || null) === curProfanitySig;
        // `--force-images`: a row written before images and attached files were labelled is re-read once when its
        // source holds one (or words that were left out then); every other row keeps the fast path.
        // A row read under the image store (imageScheme) is not read again for it: the flag costs
        // one pass per source, not one per run.
        const imageChecked = !!opts.forceImages && !!prev && prev.imageScheme === IMAGE_SCHEME;
        // Read lazily (it streams the file up to its first image line): only a row that could take
        // the fast path pays for it.
        let staleMemo = null;
        const isImageStale = () => {
          if (staleMemo === null) staleMemo = !!opts.forceImages && !imageChecked && mayHaveImages(src.path);
          return staleMemo;
        };
        if (
          !opts.force &&
          !rebuildProfanity &&
          prevSigOk &&
          prev &&
          prev.id &&
          prev.hash &&
          prev.scheme === ID_SCHEME &&
          prev.chunkScheme === CHUNK_SCHEME &&
          prev.mtimeMs === src.mtimeMs &&
          prev.size === src.size &&
          chunkBytesOk(ctx, prev) &&
          !isImageStale()
        ) {
          const id = claimId(prev.id, srcKey);
          if (id === prev.id) {
            next[prev.id] = Object.assign(
              {},
              prev,
              accounts.fields(prev),
              opts.forceImages && !imageChecked ? { imageScheme: IMAGE_SCHEME } : {},
            );
            report.reused++;
            if (live) report.live++;
            if (prev.capped) {
              pushCapped(
                report.warnings,
                cappedWarning(prev.path || src.path, prev.app || src.app, (prev.counts && prev.counts.messages) || 0),
                report,
                'warningsDropped',
              );
            }
            report.profanityMasked += prev.profanityMasked || 0;
            report.profanityModelMasked += prev.profanityModelMasked || 0;
            pendingEnsureTokens.push(prev.id);
            continue;
          }
          // A collision: reusing the row would point two paths at ONE chunk file. Fall through
          // to the full parse so this source gets its own chunk file under the new id.
        }
        // The same unchanged file was in hand when KILLED_GIVE_UP runs died: leave it out until it changes.
        const led = scanState.deferred[srcKey];
        if (
          led &&
          led.reason === 'killed' &&
          led.attempts >= KILLED_GIVE_UP &&
          led.size === src.size &&
          led.mtimeMs === src.mtimeMs
        ) {
          outcome = 'deferred';
          deferSource(src, srcKey, prev, 'killed', led.attempts + ' runs died while reading it');
          continue;
        }
        if ((src.size || 0) >= HEAVY_SOURCE_BYTES) {
          scanState.current = {
            key: srcKey,
            pid: process.pid,
            startedAt: new Date(clock()).toISOString(),
            size: src.size,
            mtimeMs: src.mtimeMs,
            app: src.app || null,
          };
          marked = writeScanState(ctx, scanState);
        }
        if (forgottenSource(src, srcKey, prev)) {
          report.skipped++;
          continue;
        }
        const rawSess = rawJoint ? rawJoint.open(src, srcKey, isImageStale()) : null;
        let conv;
        try {
          conv = _images.withStore(imageStore, () =>
            conversations.load(ctx, src, rawSess ? Object.assign({}, opts, { rawSink: rawSess.sink }) : opts),
          );
        } catch (e) {
          if (rawSess) rawSess.abort();
          throw e;
        }
        if (rawSess) {
          try {
            rawJoint.keep(srcKey, rawSess.finish());
          } catch (e) {
            // The raw part failed (finish() put its files back): the raw-only pass reads this source again.
            pushCapped(
              report.warnings,
              { path: src.path, app: src.app, error: 'raw layer: ' + ((e && e.message) || String(e)) },
              report,
              'warningsDropped',
            );
          }
        }
        if (Array.isArray(conv.warnings) && conv.warnings.length) {
          conv.warnings.forEach((w) => pushCapped(report.warnings, w, report, 'warningsDropped'));
        }
        const bytes = conv.messages.reduce((n, m) => n + Buffer.byteLength(m.text || ''), 0);
        if (!conv.messages.length) {
          report.empty++;
          if (holdRow(src, srcKey, prev, conv)) continue;
          emptyKeys.add(srcKey);
          if (prev && prev.id && !next[prev.id]) {
            removedIds.add(prev.id);
            pendingDeletes.push(prev.id);
            report.removed++;
          }
          continue;
        }
        if (conv.capped) {
          pushCapped(
            report.warnings,
            cappedWarning(src.path, conv.app, (conv.counts && conv.counts.messages) || conv.messages.length),
            report,
            'warningsDropped',
          );
        }
        // Only a row that changed its id in this read can be found here; forgottenSource() has seen the others.
        if (forgottenAs(src, srcKey, conv.id)) {
          if (rawJoint) rawJoint.drop(srcKey);
          if (prev && prev.id) {
            removedIds.add(prev.id);
            pendingDeletes.push(prev.id);
          }
          report.skipped++;
          continue;
        }
        const id = claimId(conv.id, srcKey);
        const had = meta.sources[id] || prev;
        // Reuse is only safe when the entry really belongs to THIS id and its chunk file is
        // still on disk. Checking the id matters: entries are looked up by sourceKey, and before the
        // Codex id fix several rollouts shared one id, so reusing `had` blind could copy a
        // neighbour's chunk count onto a source whose own chunk file was never written.
        // An entry with hash null asked to be re-chunked (see the embed loop's disk check).
        // The chunk file must also still be the one this entry describes: two transcripts that
        // claimed one id could have overwritten it, and a reused count would then describe a
        // conversation that is not on disk.
        const sameEntry =
          !!had &&
          had.id === id &&
          had.hash &&
          had.chunkScheme === CHUNK_SCHEME &&
          fs.existsSync(chunkPath(ctx, id)) &&
          chunkBytesOk(ctx, had);
        const hadSigOk = ((had && had.profanitySig) || null) === curProfanitySig;
        if (
          !isImageStale() &&
          !opts.force &&
          !rebuildProfanity &&
          hadSigOk &&
          sameEntry &&
          had.mtimeMs === src.mtimeMs &&
          had.size === src.size
        ) {
          // Re-attributed even though the row is reused: the account that was live when it was
          // written may have been learned (or deleted) since the last pass.
          next[id] = Object.assign(
            {},
            had,
            // The same chat can be read from another place than before, like keyflip's copy of Warp's.
            { path: src.path },
            conv.parentId ? { parentId: conv.parentId } : {},
            src.subId ? { subId: src.subId } : {},
            src.cloudId ? { cloudId: src.cloudId } : {},
            accounts.fields(conv),
            had.held ? {} : imageFields(conv),
          );
          if (conv.capped) next[id].capped = true;
          else delete next[id].capped;
          report.reused++;
          if (live) report.live++;
          report.profanityMasked += had.profanityMasked || 0;
          report.profanityModelMasked += had.profanityModelMasked || 0;
          pendingEnsureTokens.push(id);
          continue;
        }
        const rawReusedTitle =
          had && had.title != null
            ? had.title
            : profanityMask && conv.title
              ? profanityMask(conv.title).text
              : conv.title;
        const reusedTitle = rawReusedTitle ? maskMainSecrets(rawReusedTitle).text : rawReusedTitle;
        if (!opts.force && !rebuildProfanity && hadSigOk && sameEntry && had.hash === conv.hash) {
          next[id] = Object.assign(
            {},
            had,
            {
              scheme: ID_SCHEME,
              mtimeMs: src.mtimeMs,
              size: src.size,
              path: src.path,
              updatedAt: conv.updatedAt,
              title: reusedTitle,
              cwd: conv.cwd,
            },
            conv.parentId ? { parentId: conv.parentId } : {},
            src.subId ? { subId: src.subId } : {},
            src.cloudId ? { cloudId: src.cloudId } : {},
            accounts.fields(conv),
            had && had.title != null ? {} : { remoteTitle: conv.remoteTitle },
            had.held ? {} : imageFields(conv),
          );
          if (conv.capped) next[id].capped = true;
          else delete next[id].capped;
          report.reused++;
          if (live) report.live++;
          report.profanityMasked += had.profanityMasked || 0;
          report.profanityModelMasked += had.profanityModelMasked || 0;
          pendingEnsureTokens.push(id);
          continue;
        }
        if (activeClassifier) {
          const file = classifyCachePath(ctx, srcKey);
          cur = {
            startedAt: clock(),
            savedAt: clock(),
            file: file,
            cache: fs.existsSync(file) ? readClassifyCache(file, activeModelId, activeModelHash) : new Map(),
            dirty: false,
          };
        }
        const prepared = profanityFilterObj ? await prepareMasks(profanityFilterObj, conv, !!activeClassifier) : null;
        const convMask = prepared ? prepared.mask : profanityMask;
        const titleMask = prepared ? prepared.title : profanityMask;
        const rawMaskedTitle = titleMask && conv.title ? titleMask(conv.title).text : conv.title;
        const maskedTitle = rawMaskedTitle ? maskMainSecrets(rawMaskedTitle).text : rawMaskedTitle;
        const maskedRemoteTitle = conv.remoteTitle
          ? maskMainSecrets(titleMask ? titleMask(conv.remoteTitle).text : conv.remoteTitle).text
          : conv.remoteTitle;
        const read = chunkConversation(conv, prepared && prepared.of ? { maskOf: prepared.of } : { mask: convMask });
        if (!read.length) {
          report.empty++;
          if (holdRow(src, srcKey, prev, conv)) continue;
          emptyKeys.add(srcKey);
          continue;
        }
        const withKept = keepLost(src, srcKey, had, read);
        const chunks = withKept || read;
        const heldFields = withKept ? { held: { messages: conv.counts.messages } } : { held: undefined };
        if (withKept) {
          heldFields.images = imageCount(withKept);
          const messages = Math.max(conv.counts.messages, (had.counts && had.counts.messages) || 0);
          heldFields.counts = Object.assign({}, conv.counts, { messages: messages });
          if (had.updatedAt > conv.updatedAt) heldFields.updatedAt = had.updatedAt;
        }
        const maskedChunks = read.maskedChunks || 0;
        const modelMaskedChunks = read.modelMaskedChunks || 0;
        // Old hashes/vectors may only seed prefix reuse when they belong to this same id —
        // a path that changed id (or an entry copied from a colliding id) must start clean.
        const sameOwner = !!had && had.id === id;
        const oldHashes = sameOwner ? had.chunkHashes || readChunks(chunkPath(ctx, id)).map((c) => c.h) : [];
        const newHashes = chunks.map((c) => c.h);
        // The same text can come from someone else now, and then the chunks say so.
        const parts = chunks.filter((c) => c.tr).map((c) => [c.n, c.tr]);
        const toolParts = parts.length ? hashText(JSON.stringify(parts)) : undefined;
        const chunksIdentical =
          !opts.force &&
          had?.toolParts === toolParts &&
          sameEntry &&
          oldHashes.length === newHashes.length &&
          oldHashes.every((h, idx) => h === newHashes[idx]);
        if (chunksIdentical) {
          next[id] = Object.assign(
            {},
            had,
            {
              scheme: ID_SCHEME,
              chunkScheme: CHUNK_SCHEME,
              mtimeMs: src.mtimeMs,
              size: src.size,
              path: src.path,
              updatedAt: conv.updatedAt,
              title: maskedTitle,
              cwd: conv.cwd,
              hash: conv.hash,
              counts: conv.counts,
              bytes: bytes,
              profanitySig: curProfanitySig,
              profanityMasked: maskedChunks,
              profanityModelMasked: modelMaskedChunks,
            },
            conv.parentId ? { parentId: conv.parentId } : {},
            src.subId ? { subId: src.subId } : {},
            src.cloudId ? { cloudId: src.cloudId } : {},
            accounts.fields(conv),
            { remoteTitle: maskedRemoteTitle, toolParts: toolParts },
            imageFields(conv),
            heldFields,
          );
          if (conv.capped) next[id].capped = true;
          else delete next[id].capped;
          report.reused++;
          if (live) report.live++;
          report.profanityMasked += maskedChunks;
          report.profanityModelMasked += modelMaskedChunks;
          pendingEnsureTokens.push(id);
          continue;
        }
        const entry = {
          id: id,
          scheme: ID_SCHEME,
          chunkScheme: CHUNK_SCHEME,
          app: conv.app,
          surface: conv.surface,
          title: maskedTitle,
          remoteTitle: maskedRemoteTitle,
          toolParts: toolParts,
          cwd: conv.cwd,
          createdAt: conv.createdAt,
          updatedAt: conv.updatedAt,
          counts: conv.counts,
          path: src.path,
          mtimeMs: src.mtimeMs,
          size: src.size,
          hash: conv.hash,
          // The account the SOURCE names, kept apart from the resolved `account` below: the
          // resolved value is this pass's answer and changes, the source's own fact does not.
          parserAccount: conv.account || null,
          chunks: chunks.length,
          bytes: bytes,
          chunkHashes: newHashes,
          profanitySig: curProfanitySig,
          profanityMasked: maskedChunks,
          profanityModelMasked: modelMaskedChunks,
          // Changed text invalidates the vector alignment (see keepOldVec).
          vec: null,
        };
        const oldVec = sameOwner ? keepOldVec(ctx, id, had, oldHashes) : null;
        if (oldVec) entry.oldVec = oldVec;
        if (conv.parentId) entry.parentId = conv.parentId;
        if (src.subId) entry.subId = src.subId;
        if (src.cloudId) entry.cloudId = src.cloudId;
        if (conv.capped) entry.capped = true;
        // Which account worked on it — stated if the user said so, inferred from the switch
        // timeline otherwise (and labelled as an inference).
        Object.assign(entry, accounts.fields(conv), imageFields(conv), heldFields);
        stageConversation(id, chunks, entry);
        next[id] = entry;
        report.changed++;
        report.indexed++;
        if (live) report.live++;
        report.profanityMasked += maskedChunks;
        report.profanityModelMasked += modelMaskedChunks;
        report.secretsMasked += read.secretsMasked || 0;
        sinceScanFlush++;
        if (sinceScanFlush >= scanFlushSources || Date.now() - lastScanFlushMs >= SCAN_FLUSH_MS) flushScan();
      } catch (e) {
        if (e instanceof GuardStop) {
          outcome = 'stopped';
          throw e;
        }
        if (e instanceof SourceDeferred) {
          outcome = 'deferred';
          deferSource(src, srcKey, prev, e.reason, e.message);
          continue;
        }
        if (e && e.code === 'CONV_TOO_LARGE') {
          outcome = 'deferred';
          deferSource(src, srcKey, prev, 'too-large', e.message);
          continue;
        }
        report.skipped++;
        report.unreadable++;
        unreadableKeys.add(srcKey);
        pushCapped(
          report.errors,
          { path: src.path, app: src.app, error: (e && e.message) || String(e) },
          report,
          'errorsDropped',
        );
      } finally {
        // Verdicts of a conversation that was put off or stopped are always kept; a finished one keeps them when
        // it is long enough to be classified again soon (it grows).
        if (cur) {
          saveClassify(outcome !== 'done');
          cur = null;
        }
        if (outcome === 'done') delete scanState.deferred[srcKey];
        if (marked) {
          scanState.current = null;
          writeScanState(ctx, scanState);
        }
      }
    }
  } catch (e) {
    if (!(e instanceof GuardStop)) throw e;
    scanStop = e.stop;
  } finally {
    if (activeClassifier && typeof activeClassifier.dispose === 'function') {
      await activeClassifier.dispose();
    }
  }
  if (imageStore) report.images = imageStore.stats();
  if (scanStop) {
    // Stopped half way: the scanned rows are committed below and the unscanned ones are kept as
    // they were, exactly like a filtered build. Nothing is removed and nothing is embedded.
    report.stopped = scanStop;
    guard.log(scanStop.message);
  } else {
    guard.log(
      'scan done: ' +
        sources.length +
        ' sources · ' +
        report.indexed +
        ' parsed · ' +
        report.reused +
        ' reused' +
        (report.live ? ' · ' + report.live + ' live' : ''),
    );
  }

  // An empty source scanned earlier in this pass may have queued its previous id in
  // `pendingDeletes` before a colliding transcript later in the same scan wrote to that id.
  // Reconcile `pendingDeletes` and `removedIds` against `next` before committing.
  for (let i = pendingDeletes.length - 1; i >= 0; i--) {
    const id = pendingDeletes[i];
    if (next[id]) {
      pendingDeletes.splice(i, 1);
      if (removedIds.delete(id) && report.removed > 0) report.removed--;
    }
  }

  // A source that came back (same sourceKey) was re-matched above; it is no longer gone.
  Object.keys(next).forEach((id) => {
    const row = next[id];
    if (row && row.sourceGoneAt && discoveredKeys.has(conversations.sourceKey(row))) {
      next[id] = Object.assign({}, row);
      delete next[id].sourceGoneAt;
    }
  });

  // Full discovery means anything absent is gone. Filtered builds must not delete the rest.
  // An empty app list is NO filter (the CLI passes []), so it must still count as a full build:
  // otherwise a deleted conversation keeps its row, chunk file and vector forever.
  // A folder that could not be read says nothing about the files in it.
  const unread = (sources.storeIssues || []).filter((i) => i.unread).map((i) => path.resolve(i.path) + path.sep);
  const full = !scanStop && !(opts.apps && opts.apps.length) && !opts.limitSources && !sources.truncated;
  const nowIsoForGone = () => (ctx.now && ctx.now()) || new Date().toISOString();
  if (full) {
    foundForgotten.forEach((src, id) => _convforget.nameForgotten(ctx, id, src, forgetCore()));
    const claimedKeys = new Set(claimed.values());
    // Chats whose words are now read, all of them, from a copy that is in the index under its own id.
    const standsIn = new Set();
    sources.forEach((src) => {
      if (src.insteadOf && claimedKeys.has(conversations.sourceKey(src)))
        src.insteadOf.forEach((o) => standsIn.add(o.id));
    });
    Object.keys(meta.sources).forEach((id) => {
      if (!next[id]) {
        const s = meta.sources[id];
        if (unfinishedForgets.has(id)) {
          next[id] = s;
          return;
        }
        const sk = conversations.sourceKey(s);
        // In a full build, any row from our initial meta snapshot that was not produced by this
        // scan is removed: either its sourceKey was discovered and claimed by a newer id (e.g. an
        // ID_SCHEME bump or collision resolution), or it was not in the discovery snapshot
        // at all. Rows added on disk by a concurrent build after our initial readMeta() are not in
        // `meta.sources` (and not in `removedIds`), so writeMeta() still preserves them.
        const supersededOrGone = !s || !sk || claimedKeys.has(sk) || !discoveredKeys.has(sk);
        // A source whose file merely vanished keeps its row, chunk file and vectors: the owner
        // deletes chat files on purpose and reads the history from the index. Superseded rows
        // (id scheme bump, collision re-claim) and rows with no chunks on disk are still removed.
        const goneOnly = !!s && !!sk && !claimedKeys.has(sk) && !discoveredKeys.has(sk);
        // A Slack day can be missing from the discovery while its file is there: empty, or passed over for the day's
        // other file. It is not gone.
        if (goneOnly && s.app === 'slack' && fs.existsSync(s.path) && fs.existsSync(chunkPath(ctx, id))) {
          next[id] = s;
          return;
        }
        if (goneOnly && !standsIn.has(id) && (keepDeleted || s.sourceGoneAt) && fs.existsSync(chunkPath(ctx, id))) {
          const row = rowOfFile(ctx, s);
          next[id] = row.sourceGoneAt ? row : Object.assign({}, row, { sourceGoneAt: nowIsoForGone() });
          return;
        }
        if (goneOnly && unread.some((dir) => sk.startsWith(dir)) && fs.existsSync(chunkPath(ctx, id))) {
          next[id] = s;
          return;
        }
        if (supersededOrGone) {
          removedIds.add(id);
          report.removed++;
          pendingDeletes.push(id);
        }
      }
    });
  } else {
    // Keep sources outside this filtered build untouched — but never keep a count the disk
    // cannot back: a row whose chunk file vanished is blanked and flagged (hash null) for the
    // next full build instead of inflating stats and coverage.
    Object.keys(meta.sources).forEach((id) => {
      if (next[id]) return;
      const s = meta.sources[id];
      if (s && !fs.existsSync(chunkPath(ctx, id))) {
        report.rechunk = (report.rechunk || 0) + 1;
        pendingBlankIds.push(id);
        next[id] = Object.assign({}, s, { chunks: 0, chunkHashes: [], hash: null, vec: null, oldVec: undefined });
        return;
      }
      next[id] = s;
    });
  }

  // How much of what was discovered is in the index, and why the rest is not. A source counts as in the index when
  // a row points at it (an older copy of a deferred source counts too; `deferred` says it is behind).
  const rowKeys = new Set();
  Object.keys(next).forEach((id) => {
    const k = conversations.sourceKey(next[id]);
    if (k) rowKeys.add(k);
  });
  const coverage = {
    discovered: report.totalCandidates,
    scanned: sources.length,
    inIndex: 0,
    deferred: deferredKeys.size,
    missing: 0,
    missingDeferred: 0,
    unreadable: 0,
    empty: 0,
    notReached: 0,
    truncated: sources.truncated || 0,
    byApp: {},
  };
  for (const src of sources) {
    const k = conversations.sourceKey(src);
    if (rowKeys.has(k)) {
      coverage.inIndex++;
      continue;
    }
    const why = deferredKeys.has(k)
      ? 'missingDeferred'
      : unreadableKeys.has(k)
        ? 'unreadable'
        : emptyKeys.has(k)
          ? 'empty'
          : 'notReached';
    coverage[why]++;
    coverage.missing++;
    const app = src.surface === 'subagent' ? (src.app || 'other') + ' (subagent)' : src.app || 'other';
    const row = coverage.byApp[app] || (coverage.byApp[app] = { missing: 0 });
    row.missing++;
    row[why] = (row[why] || 0) + 1;
  }
  report.coverage = coverage;
  if (coverage.missing) {
    guard.log(
      'not in the index: ' +
        coverage.missing +
        ' of ' +
        sources.length +
        ' (' +
        coverage.missingDeferred +
        ' deferred, ' +
        coverage.unreadable +
        ' unreadable, ' +
        coverage.empty +
        ' empty, ' +
        coverage.notReached +
        ' not reached yet)',
    );
  }
  if (report.deferred) {
    guard.log(
      'deferred: ' +
        report.deferred +
        ' (' +
        Object.keys(report.deferredReasons)
          .map((r) => r + ' ' + report.deferredReasons[r])
          .join(', ') +
        ')',
    );
  }
  // Ledger entries of sources that are no longer there go with a full discovery; a filtered one cannot tell.
  if (!(opts.apps && opts.apps.length) && !opts.limitSources && !sources.truncated) {
    Object.keys(scanState.deferred).forEach((k) => {
      if (!discoveredKeys.has(k)) delete scanState.deferred[k];
    });
  }
  scanState.lastRun = {
    at: new Date(clock()).toISOString(),
    filter: opts.apps && opts.apps.length ? opts.apps.slice() : null,
    stopped: scanStop ? scanStop.reason : null,
    parsed: report.indexed,
    reused: report.reused,
    live: report.live,
    deferredReasons: Object.assign({}, report.deferredReasons),
    coverage: coverage,
  };

  // Changed conversations were staged while scanning. Stage the missing token sidecars of reused
  // ones now, BEFORE acquiring meta.lock, so that tokenization and disk writes do not hold it; the
  // locked section only performs fast atomic renames, unlinks, and the meta.json merge.
  for (const id of scanStop ? [] : pendingEnsureTokens) {
    const targetTok = tokenPath(ctx, id);
    const targetVoc = vocPath(ctx, id);
    if (!fs.existsSync(targetTok) || !fs.existsSync(targetVoc)) {
      const existingChunks = readChunks(chunkPath(ctx, id));
      if (existingChunks.length) {
        const tokFiles = encodeTokenFiles(existingChunks);
        const tmpTok = targetTok + stageSuffix;
        _fsutil.atomicWrite(tmpTok, tokFiles.tok, 0o600);
        stagedRenames.push({ tmp: tmpTok, dest: targetTok });
        const tmpVoc = targetVoc + stageSuffix;
        _fsutil.atomicWrite(tmpVoc, tokFiles.voc, 0o600);
        stagedRenames.push({ tmp: tmpVoc, dest: targetVoc });
      }
    }
  }

  function cleanupStagedFiles() {
    for (const r of stagedRenames) {
      try {
        fs.rmSync(r.tmp, { force: true });
      } catch {
        /* best-effort */
      }
    }
  }

  let lexicalCommitted = false;
  function applyPendingLexicalMutations(refreshMetaLock) {
    if (lexicalCommitted) return;
    lexicalCommitted = true;
    applyStagedRenames(refreshMetaLock);
    for (const id of pendingDeletes) {
      if (next[id]) continue;
      try {
        fs.rmSync(chunkPath(ctx, id), { force: true });
        fs.rmSync(vectorPath(ctx, id), { force: true });
      } catch {
        /* best-effort */
      }
      dropTokens(ctx, id);
    }
    for (const id of pendingBlankIds) {
      try {
        fs.rmSync(vectorPath(ctx, id), { force: true });
      } catch {
        /* best-effort */
      }
      dropTokens(ctx, id);
    }
  }

  function snapshotMeta() {
    return {
      schemaVersion: SCHEMA_VERSION,
      builtAt: (ctx.now && ctx.now()) || new Date().toISOString(),
      embedding:
        isLegacy && report.embedding
          ? {
              space: report.embedding.space,
              model: report.embedding.model,
              host: report.embedding.host,
              remote: report.embedding.remote,
              url: space.url,
              dims: space.dims || 0,
            }
          : meta.embedding || null,
      candidateSources:
        !(opts.apps && opts.apps.length) && !opts.limitSources
          ? sources.length
          : meta.candidateSources != null
            ? meta.candidateSources
            : Object.keys(next).length,
      truncated: !(opts.apps && opts.apps.length) && !opts.limitSources ? sources.truncated || 0 : meta.truncated || 0,
      profanitySig: full ? curProfanitySig : meta.profanitySig || curProfanitySig,
      profanityModel: activeModelId,
      profanityMasked: countProfanityMasked(next),
      profanityModelMasked: countProfanityModelMasked(next),
      stats: countStats(next),
      sources: next,
    };
  }

  // FAB-2914 D2: the raw layer is committed last, after the main layer is committed (and embedded): it only holds
  // sources the main layer already holds, and a stop leaves the main layer whole. After a stopped main pass only
  // the sessions it finished are committed (nothing is read).
  const runRaw = async function () {
    if (!rawOn) report.raw = { skipped: true };
    else if (!report.stopped || (rawJoint && rawJoint.results.size)) {
      report.raw = await buildRaw(ctx, {
        sources: sources,
        rows: next,
        skipKeys: deferredKeys,
        forgotten: forgotten,
        guard: guard,
        opts: opts,
        // The word-list mask of this run's filter (the local model, if any, only adds its own verdicts in prepare()).
        mask: profanityMask,
        joint: rawJoint,
        noParse: !!report.stopped,
      });
      if (report.raw.stopped) guard.log(report.raw.stopped.message);
    }
  };

  // Commit all lexical chunk/token writes, removals, and meta.json under meta.lock BEFORE any
  // embedding pass. If meta.lock cannot be acquired within the timeout, abort cleanly without
  // having modified or deleted a single chunk, token, or vector file on disk.
  const initialMeta = snapshotMeta();
  const initialWrote = writeMeta(ctx, initialMeta, {
    keepPrevious: true,
    force: !!opts.force,
    beforeMerge: applyPendingLexicalMutations,
    removedIds: removedIds,
    metaLockTimeoutMs: opts.metaLockTimeoutMs,
  });
  // The ledger of what was put off goes to disk with the index it describes (a failed commit keeps the old one).
  if (initialWrote) {
    writeScanState(ctx, scanState);
    for (const id of pendingDeletes) {
      if (!next[id]) dropSourceVectorsAllSpaces(ctx, id);
    }
    for (const id of pendingBlankIds) {
      dropSourceVectorsAllSpaces(ctx, id);
    }
  }
  if (!initialWrote) {
    cleanupStagedFiles();
    report.ok = false;
    report.errors.push({ path: metaPath(ctx), app: 'conv-index', error: 'meta.json write skipped (meta.lock busy)' });
    report.stats = meta.stats || countStats(meta.sources || {});
    return report;
  }
  if (scanStop) {
    report.stats = initialMeta.stats;
    await runRaw();
    if (wantEmbed && !opts.dryRun && bitsBuildAllowed(report)) {
      try {
        report.bits = await buildBitsNow(ctx, opts);
      } catch (e) {
        report.bits = { main: { ok: false, reason: 'build-failed', detail: (e && e.message) || String(e) }, raw: null };
      }
    }
    report.peakRssBytes = guard.peakRss();
    return report;
  }

  let didEmbedPass = false;
  let embedBaseline = null;
  if (space && wantEmbed) {
    const embedRes = await runEmbedPhase({
      ctx: ctx,
      opts: opts,
      next: next,
      baselineSources: initialMeta.sources,
      space: space,
      isLegacy: isLegacy,
      guard: guard,
      pacer: pacer,
      report: report,
      snapshotMeta: snapshotMeta,
      removedIds: removedIds,
      oldestFirst: false,
      writeScanPaused: function () {
        scanState.lastRun.embedPaused = true;
        writeScanState(ctx, scanState);
      },
    });
    didEmbedPass = embedRes.didEmbedPass;
    embedBaseline = embedRes.embedBaseline;
  }
  const built = snapshotMeta();
  if (didEmbedPass && isLegacy) {
    const finalWrote = writeMeta(ctx, built, {
      keepPrevious: true,
      checkpoint: true,
      baseline: embedBaseline,
      removedIds: removedIds,
      metaLockTimeoutMs: opts.metaLockTimeoutMs,
    });
    if (!finalWrote) {
      report.ok = false;
      report.errors.push({ path: metaPath(ctx), app: 'conv-index', error: 'meta.json write skipped (meta.lock busy)' });
      if (report.embedding && !report.embedding.error) {
        report.embedding.error = 'meta.json write skipped (meta.lock busy)';
      }
    }
    report.stats = built.stats;
  } else {
    report.stats = initialMeta.stats;
  }
  const claudeIncluded = !(opts.apps && opts.apps.length) || opts.apps.indexOf('claude') !== -1;
  if (claudeIncluded && !report.stopped && _writeindex.isEnabled(ctx, opts)) {
    const wr = _writeindex.build(ctx, {
      force: !!opts.force,
      exclude: opts.writesExclude,
      warnBytes: opts.writesWarnBytes,
      onProgress: opts.onProgress,
    });
    report.writes = wr;
    if (Array.isArray(wr.warnings) && wr.warnings.length) {
      wr.warnings.forEach((w) => report.warnings.push({ path: _writeindex.dirOf(ctx), app: 'claude', error: w }));
    }
  }
  await runRaw();
  if (wantEmbed && !opts.dryRun && bitsBuildAllowed(report)) {
    try {
      report.bits = await buildBitsNow(ctx, opts);
    } catch (e) {
      report.bits = { main: { ok: false, reason: 'build-failed', detail: (e && e.message) || String(e) }, raw: null };
    }
  }
  report.peakRssBytes = guard.peakRss();
  return report;
}

// ---- raw layer (FAB-2914 D2) ---------------------------------------------------------------------
//
// What the main layer leaves out of a conversation — tool inputs and outputs, thinking text, the tail cut from a
// message over 200k characters, messages past the 20k message cap, a Claude session's `tool-results/` files, Kiro
// tool results, Codex and Gemini tool steps — is kept in a second index of the same shape, `conv-index/raw/`
// (its own meta.json, chunks, token sidecars and, from D3 on, its own vectors). The parsers hand those items to a
// sink (src/convraw.js); here each item is
//   * fingerprinted by the sha256 of its text and stored ONCE: the first conversation that holds it owns its
//     chunks, every conversation lists it in `refs/<key>.jsonl` (`o: 1` where the chunks are);
//   * scrubbed like a scrubbed export (src/convscrub.js: secrets and personal data) and word-list profanity
//     masked before anything is written (the local profanity model is not run here: at ~15 sentences/s it
//     cannot read 3 G characters);
//   * cut into ~1400-character chunks of that item only, appended to the owner's chunk and token files.
// A conversation's raw files only grow (nothing is ever removed: an item that leaves a transcript keeps its
// chunks), so a growing transcript appends its new items. Appends happen before the commit; meta.json records the
// committed sizes and the next run cuts anything past them first, so a stopped or killed run never leaves a row
// that disagrees with its files. `items.idx` (16 bytes per stored item) is the de-duplication set; it is appended
// only after a commit, so a crash can at worst store an item twice, never lose one.
const RAW_DIR = 'raw';
const RAW_SCHEME = 1;
const RAW_COMMIT_SOURCES = 50;
const RAW_COMMIT_MS = 30 * 1000;
const RAW_FLUSH_BYTES = 1048576;
const RAW_LOCK_POLL_MS = 200;
// How long a raw build waits for a raw-embedding slice to hand the lock back (a slice is at most
// RAW_EMBED_SLICE_MS of work and duty sleep, plus one batch in flight).
const RAW_EMBED_YIELD_MS = 120 * 1000;
// A saved tool output is read whole up to this size; a bigger one keeps its head (and says so in a warning).
const RAW_TOOL_RESULT_FILE_MAX = 64 * 1048576;

function rawCtx(ctx) {
  const c = Object.create(ctx);
  c.convIndexDir = path.join(ctx.configDir, INDEX_DIR, RAW_DIR);
  return c;
}
function rawRefsPath(rctx, id) {
  return path.join(dirOf(rctx), 'refs', keyOf(id) + '.jsonl');
}
function rawStoredPath(rctx) {
  return path.join(dirOf(rctx), 'items.idx');
}
function rawLockPath(rctx) {
  return path.join(dirOf(rctx), 'build.lock');
}
function rawShardSliceLockPath(rctx, shard) {
  const s = parseShard(shard);
  return path.join(dirOf(rctx), 'build.shard-' + s.k + 'of' + s.n + '.lock');
}
function listRawShardSliceLocks(rctx) {
  let names = [];
  try {
    names = fs.readdirSync(dirOf(rctx));
  } catch {
    return [];
  }
  const out = [];
  for (const name of names) {
    const m = /^build\.shard-(\d+)of(\d+)\.lock$/.exec(name);
    if (!m) continue;
    const file = path.join(dirOf(rctx), name);
    let rawText = null;
    let data = null;
    try {
      rawText = fs.readFileSync(file, 'utf8');
      data = JSON.parse(rawText);
    } catch {
      data = null;
    }
    out.push({ file: file, name: name, rawText: rawText, data: data });
  }
  return out;
}
// The holder of a raw lock (build or shard slice) is at work. Its age does not count: a build that slept with the
// Mac goes on, and a second writer would append to the same chunk files.
function rawLockLive(cur) {
  const written = cur && cur.startedAt ? Date.parse(cur.startedAt) : NaN;
  return Number.isFinite(written) && _lockowner.ownerLive(cur.pid, written);
}
function rawBuildLockState(rctx) {
  let cur = null;
  try {
    cur = JSON.parse(fs.readFileSync(rawLockPath(rctx), 'utf8'));
  } catch {
    cur = null;
  }
  const live = rawLockLive(cur);
  return { live: live, exclusive: live && cur.purpose !== 'embed-raw', data: cur };
}
function acquireRawShardSliceLock(rctx, shard) {
  const s = parseShard(shard);
  const file = rawShardSliceLockPath(rctx, s);
  const token = makeLockToken();
  const payload = {
    pid: process.pid,
    startedAt: new Date().toISOString(),
    token: token,
    purpose: 'embed-raw',
    shard: s.label,
  };
  const body = JSON.stringify(payload) + '\n';
  if (rawBuildLockState(rctx).live) return null;
  if (!_lockfile.claimLockFile(file, body, rawLockLive).acquired) return null;
  // Dekker re-check: if a raw build/rescrub claimed raw/build.lock concurrently, yield immediately.
  if (rawBuildLockState(rctx).live) {
    releaseRawShardSliceLock(rctx, s, token);
    return null;
  }
  return token;
}
function releaseRawShardSliceLock(rctx, shard, token) {
  const file = rawShardSliceLockPath(rctx, shard);
  try {
    const rawText = fs.readFileSync(file, 'utf8');
    const cur = JSON.parse(rawText);
    if (cur && cur.token === token) _lockfile.removeLockFile(file, rawText);
  } catch {
    /* gone already */
  }
}

function sleepSync(ms) {
  try {
    _lockfile.pause(ms);
  } catch {
    /* no Atomics.wait: spin is not worth it, the caller just retries sooner */
  }
}

// privateDir is defined above with the space/lock helpers.

function fileSize(file) {
  try {
    return fs.statSync(file).size;
  } catch {
    return -1;
  }
}

// One raw build at a time: two writers appending to one chunk file would interleave. The raw embedding (FAB-2914 D3)
// takes the same lock for one work slice at a time (`purpose: 'embed-raw'`, at most RAW_EMBED_SLICE_MS plus one
// batch); a build that meets such a holder in another process waits for it (`opts.waitEmbedMs`) instead of
// leaving the raw layer for the next run, so a days-long low-priority fill never starves the hourly raw update.
function acquireRawLock(rctx, opts) {
  opts = opts || {};
  const file = rawLockPath(rctx);
  const token = makeLockToken();
  const waitUntil = opts.waitEmbedMs > 0 ? Date.now() + opts.waitEmbedMs : 0;
  for (;;) {
    // The time of this try: a lock that carries the time the wait began can be born stale (a Mac that slept).
    const info = { pid: process.pid, startedAt: new Date().toISOString(), token: token };
    if (opts.purpose) info.purpose = opts.purpose;
    const claim = _lockfile.claimLockFile(file, JSON.stringify(info) + '\n', rawLockLive);
    if (claim.acquired) break;
    const cur = claim.holder;
    // The slice of a raw embedding in another process ends soon: wait for it.
    const slice = cur && cur.purpose === 'embed-raw' && cur.pid !== process.pid;
    if (!slice || Date.now() >= waitUntil) return null;
    sleepSync(RAW_LOCK_POLL_MS);
  }
  // Wait for any live raw shard embedding slice locks to yield before returning the exclusive raw lock.
  while (rawSliceInTheWay(rctx)) {
    if (Date.now() >= waitUntil) {
      releaseRawLock(rctx, token);
      return null;
    }
    sleepSync(RAW_LOCK_POLL_MS);
  }
  return token;
}

// Does another process hold a raw shard slice? Dead slice locks are cleared on the way.
function rawSliceInTheWay(rctx) {
  for (const entry of listRawShardSliceLocks(rctx)) {
    if (rawLockLive(entry.data)) {
      if (entry.data.pid !== process.pid) return true;
    } else if (entry.rawText !== null) {
      try {
        _lockfile.removeLockFile(entry.file, entry.rawText);
      } catch {
        /* a dead lock that cannot be deleted blocks nobody */
      }
    }
  }
  return false;
}

function releaseRawLock(rctx, token) {
  const file = rawLockPath(rctx);
  try {
    const rawText = fs.readFileSync(file, 'utf8');
    const cur = JSON.parse(rawText);
    if (cur && cur.token === token) _lockfile.removeLockFile(file, rawText);
  } catch {
    /* gone already */
  }
}

// The de-duplication set: the first 16 bytes of each stored item's sha256, as latin1 strings.
function loadRawStored(rctx) {
  const set = new Set();
  let buf;
  try {
    buf = fs.readFileSync(rawStoredPath(rctx));
  } catch {
    return set;
  }
  for (let i = 0; i + 16 <= buf.length; i += 16) set.add(buf.toString('latin1', i, i + 16));
  return set;
}

// The raw rows and items.idx from the files themselves, for when raw/meta.json cannot be read. Taking the layer for an
// empty one would lose it: items.idx still says that every item is stored, so no run would write one again.
// Each source is read once more after this (its time is unknown), and only what is missing is written. Under the raw
// lock. -> the meta, or null when there is nothing to recover.
function rawFromFiles(ctx, rctx) {
  const main = readMeta(ctx);
  if (!main) return null;
  const sources = Object.create(null);
  const stored = new Set();
  for (const id of Object.keys(main.sources)) {
    const row = main.sources[id];
    const cFile = chunkPath(rctx, id);
    const rFile = rawRefsPath(rctx, id);
    if (!row || (!fs.existsSync(cFile) && !fs.existsSync(rFile))) continue;
    const seen = rawChunksOf(cFile);
    for (const k16 of seen.held) stored.add(k16);
    const listed = fs.existsSync(rFile);
    const items = listed ? rawRefCount(rFile) : seen.items;
    // The end of the file is lost, also where it was cut between two lines: the list of its items names more then. The row
    // of another scheme makes the next read of the source start the file over; without a source, what is left stays.
    // A long item has many lines: cut inside it, its hash is still held, but the token file then counts other lines.
    const short =
      seen.torn ||
      !listed ||
      [...rawOwned(rFile)].some((h) => !seen.held.has(k16Of(h))) ||
      tokenRecords(tokenPath(rctx, id)) !== seen.chunks;
    sources[id] = Object.assign(
      {
        id: id,
        key: conversations.sourceKey(row),
        rawScheme: short ? 0 : RAW_SCHEME,
        path: row.path,
        mtimeMs: 0,
        size: 0,
        chunks: seen.chunks,
        chunkBytes: seen.bytes,
        tokBytes: seen.chunks ? Math.max(0, fileSize(tokenPath(rctx, id))) : 0,
        bytes: seen.bytes,
        counts: { messages: items },
        items: items,
        owned: seen.items,
        duplicates: Math.max(0, items - seen.items),
        chars: seen.chars,
        redacted: 0,
        patternVersion: 0,
        hash: 'raw:' + seen.chunks + ':' + seen.bytes,
      },
      rawDisplay(row),
    );
  }
  if (!Object.keys(sources).length) return null;
  const idx = Buffer.alloc(stored.size * 16);
  let at = 0;
  for (const k16 of stored) at += idx.write(k16, at, 16, 'latin1');
  _fsutil.atomicWrite(rawStoredPath(rctx), idx, 0o600);
  const meta = Object.assign(emptyMeta(), { layer: 'raw', rawScheme: RAW_SCHEME, sources: sources });
  meta.stats = countStats(sources);
  writeMeta(rctx, meta, {});
  return meta;
}

// One raw chunk file: whole lines, their bytes, items and characters, and which items it holds. The last one of a file that
// is cut (`torn`) is not among them: a part of it can be missing, so a conversation that has it writes it again.
function rawChunksOf(file) {
  const out = { chunks: 0, bytes: 0, items: 0, chars: 0, torn: false, held: new Set() };
  let fd;
  try {
    fd = fs.openSync(file, 'r');
  } catch {
    return out;
  }
  let last = null;
  const onLine = (line) => {
    const c = JSON.parse(line);
    if (c.ih !== last) {
      last = c.ih;
      out.items++;
      out.held.add(k16Of(String(c.ih)));
    }
    out.chars += String(c.text || '').length;
  };
  try {
    const buf = Buffer.alloc(1024 * 1024);
    let carry = Buffer.alloc(0);
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (!n) break;
      let part = Buffer.concat([carry, buf.subarray(0, n)]);
      for (let nl = part.indexOf(10); nl !== -1; nl = part.indexOf(10)) {
        if (nl) onLine(part.toString('utf8', 0, nl));
        out.chunks++;
        out.bytes += nl + 1;
        part = part.subarray(nl + 1);
      }
      carry = Buffer.from(part);
    }
    out.torn = carry.length > 0;
  } catch {
    out.torn = true; // a line that cannot be read ends the file here
  } finally {
    fs.closeSync(fd);
  }
  if (out.torn && last !== null) out.held.delete(k16Of(String(last)));
  return out;
}

// How many chunks a token file describes, or -1 when its last record is cut.
function tokenRecords(file) {
  let buf;
  try {
    buf = fs.readFileSync(file);
  } catch {
    return 0;
  }
  let n = 0;
  let at = 0;
  while (at + 6 <= buf.length) {
    at += 6 + buf.readUInt16LE(at + 4) * 6;
    n++;
  }
  return at === buf.length ? n : -1;
}

const k16Of = (hex) => Buffer.from(hex.slice(0, 32), 'hex').toString('latin1');
const rawRefCount = (file) => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).length;

// The items a conversation holds the chunks of: hash -> its line in the list of references.
function rawOwnedRefs(file) {
  const out = new Map();
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return out;
  }
  for (const line of raw.split('\n')) {
    if (!line) continue;
    try {
      const r = JSON.parse(line);
      if (r && r.o === 1 && typeof r.h === 'string') out.set(r.h, r);
    } catch {
      /* torn line */
    }
  }
  return out;
}

const rawOwned = (file) => new Set(rawOwnedRefs(file).keys());

// An item's text as chunks: whole up to 1.5x the target, else overlapping windows.
function rawParts(text) {
  const t = String(text || '').trim();
  if (!t) return [];
  return t.length <= CHUNK_TARGET * 1.5 ? [t] : splitLong(t);
}

// Is the raw row of this source current? Same file, same scheme, and the files at least as long as committed.
function rawFresh(rctx, rr, src, srcKey) {
  if (!rr || rr.rawScheme !== RAW_SCHEME || rr.key !== srcKey) return false;
  if (rr.mtimeMs !== src.mtimeMs || rr.size !== src.size) return false;
  if (!rr.chunks) return true;
  return fileSize(chunkPath(rctx, rr.id)) >= rr.chunkBytes && fileSize(tokenPath(rctx, rr.id)) >= (rr.tokBytes || 0);
}

// The fields a hit shows, taken from the main row (title and account can change while the raw part does not).
function rawDisplay(row) {
  const out = {
    app: row.app,
    surface: row.surface || null,
    title: row.title,
    cwd: row.cwd || null,
    updatedAt: row.updatedAt || null,
    account: row.account || null,
  };
  if (row.accountConfidence) out.accountConfidence = row.accountConfidence;
  if (row.parentId) out.parentId = row.parentId;
  return out;
}

// A Claude session keeps big tool outputs beside its transcript: `<session>/tool-results/*`.
// An archived session (FAB-2914 D4) keeps them gzipped one by one: `<session>/tool-results/<name>.gz`.
function rawToolResultFiles(src, sink, warnings) {
  const archived = src.kind === 'claude-archive' && src.surface !== 'subagent' && /\.jsonl\.gz$/i.test(src.path || '');
  if (!archived && (src.kind !== 'claude-local' || !/\.jsonl$/i.test(src.path || ''))) return;
  const dir = path.join(src.path.replace(/\.jsonl(\.gz)?$/i, ''), 'tool-results');
  let names;
  try {
    names = fs.readdirSync(dir).sort();
  } catch {
    return;
  }
  for (const name of names) {
    const file = path.join(dir, name);
    let st;
    try {
      st = fs.statSync(file);
    } catch {
      continue;
    }
    if (!st.isFile()) continue;
    let text;
    try {
      if (archived) {
        if (!/\.gz$/i.test(name)) continue;
        const buf = _gzlines.gunzipSmall(file, RAW_TOOL_RESULT_FILE_MAX);
        if (!buf) {
          warnings.push({ path: file, error: 'archived tool output over 64 MB: not in the raw layer' });
          continue;
        }
        text = buf.toString('utf8');
      } else if (st.size > RAW_TOOL_RESULT_FILE_MAX) {
        const fd = fs.openSync(file, 'r');
        try {
          const buf = Buffer.alloc(RAW_TOOL_RESULT_FILE_MAX);
          const n = fs.readSync(fd, buf, 0, buf.length, 0);
          text = buf.subarray(0, n).toString('utf8');
        } finally {
          fs.closeSync(fd);
        }
        warnings.push({ path: file, error: 'saved tool output over 64 MB: only its head is in the raw layer' });
      } else {
        text = fs.readFileSync(file, 'utf8');
      }
    } catch {
      continue;
    }
    if (text.indexOf('\u0000') !== -1) continue; // binary, not text
    _convraw.emit(
      sink,
      'tool-result-file',
      text,
      new Date(st.mtimeMs).toISOString(),
      archived ? name.slice(0, -3) : name,
    );
  }
}

// Read one source into the raw layer. Appends to the owner's chunk and token files; returns the new row and the
// staged refs file. Anything thrown (a guard stop, an unreadable source) cuts the files back to the committed size.
// One source's raw items as a session: `sink` takes the items (from a raw-only read, or from the main pass's own
// read of the same file), `finish()` appends the rest and stages the refs, `abort()` puts the files back as they
// were committed. The files are written under `t.fileId` (the committed row's id, or a provisional one for a
// source with no raw row yet); rawAdopt() moves them under the main row's id.
function rawOpen(ctx, rctx, t, env) {
  const { src, rr, key } = t;
  const id = t.fileId;
  const cFile = chunkPath(rctx, id);
  const tFile = tokenPath(rctx, id);
  const vFile = vocPath(rctx, id);
  const rFile = rawRefsPath(rctx, id);
  // FAB-2914 D3: the row's float16 vectors cover a prefix of its chunks; they stay valid while the files only grow.
  const xFile = rawVectorPath(rctx, id);
  let base = { chunks: 0, chunkBytes: 0, tokBytes: 0, chars: 0, redacted: 0 };
  let keptVec = null;
  let present = new Set();
  let rewritable = new Set();
  let ownedLost = false;
  const sameRow = !!rr && rr.key === key && rr.rawScheme === RAW_SCHEME;
  // A row of this id written for another source key (the conversation moved: archived, restored) still owns its
  // items: they are written again below, not counted as held elsewhere.
  const ownedRefs = rr ? rawOwnedRefs(rFile) : new Map();
  const owned = new Set(ownedRefs.keys());
  const cSize = fileSize(cFile);
  const tSize = fileSize(tFile);
  if (sameRow && cSize >= (rr.chunkBytes || 0) && tSize >= (rr.tokBytes || 0)) {
    if (cSize > rr.chunkBytes) fs.truncateSync(cFile, rr.chunkBytes);
    if (tSize > (rr.tokBytes || 0)) fs.truncateSync(tFile, rr.tokBytes || 0);
    base = {
      chunks: rr.chunks || 0,
      chunkBytes: rr.chunkBytes || 0,
      tokBytes: rr.tokBytes || 0,
      chars: rr.chars || 0,
      redacted: rr.redacted || 0,
    };
    present = owned;
    if (rr.vec && rr.vec.dtype === 'f16' && (rr.vec.count || 0) <= base.chunks) keptVec = rr.vec;
  } else {
    // No committed row for this source, or its files are shorter than committed (lost): start the files over,
    // writing again every item this conversation owned. Its vectors described the old files: they go too.
    rewritable = owned;
    // The list of what it owned is gone too: then nothing tells which items another conversation holds, so all are written.
    ownedLost = !!rr && owned.size < (rr.owned || 0);
    for (const f of [cFile, tFile, vFile, xFile]) fs.rmSync(f, { force: true });
    dropSourceVectorsAllSpaces(rctx, id);
  }
  const vocab = new Set();
  if (base.chunks) {
    try {
      for (const w of fs.readFileSync(vFile, 'utf8').split('\n')) if (w) vocab.add(w);
    } catch {
      /* rebuilt from what is appended */
    }
  }
  const vocabBefore = vocab.size;
  let n = base.chunks;
  let chunkBytes = base.chunkBytes;
  let tokBytes = base.tokBytes;
  let chars = base.chars;
  let redacted = base.redacted;
  let items = 0;
  let newItems = 0;
  let duplicates = 0;
  let ownedCount = 0;
  const kinds = Object.create(null);
  const refs = [];
  const seen = new Map();
  const mine = [];
  let cFd = null;
  let tFd = null;
  let lines = [];
  let toks = [];
  let pending = 0;
  const flush = () => {
    if (!lines.length) return;
    if (cFd === null) {
      cFd = fs.openSync(cFile, 'a', 0o600);
      tFd = fs.openSync(tFile, 'a', 0o600);
    }
    fs.writeSync(cFd, lines.join(''));
    fs.writeSync(tFd, Buffer.concat(toks));
    lines = [];
    toks = [];
    pending = 0;
  };
  let lastCheck = Date.now();
  const sink = (it) => {
    items++;
    if (env.guard && Date.now() - lastCheck >= 1000) {
      lastCheck = Date.now();
      env.guard.assertOk();
    }
    kinds[it.kind] = (kinds[it.kind] || 0) + 1;
    const full = crypto.createHash('sha256').update(it.text).digest('hex');
    const k16 = k16Of(full);
    const ref = { h: full, k: it.kind };
    if (it.tool) ref.t = it.tool;
    if (it.ts) ref.ts = it.ts;
    refs.push(ref);
    if (seen.has(k16)) {
      ref.o = seen.get(k16);
      return;
    }
    let o = 0;
    if (present.has(full)) o = 1;
    else if (env.stored.has(k16) && !ownedLost && !rewritable.has(full)) duplicates++;
    else {
      const sc = env.scrub(it.text);
      redacted += sc.redacted;
      rawParts(sc.text).forEach((part, p) => {
        const enc = encodeChunkTokens(part, vocab);
        const chunk = { n: n++, ih: full, k: it.kind, p: p, role: it.kind, ts: it.ts || null, h: hashText(part) };
        if (it.tool) chunk.t = it.tool;
        chunk.len = enc.len;
        chunk.text = part;
        const line = JSON.stringify(chunk) + '\n';
        const lb = Buffer.byteLength(line);
        lines.push(line);
        toks.push(enc.buf);
        chunkBytes += lb;
        tokBytes += enc.buf.length;
        pending += lb;
      });
      chars += it.text.length;
      env.stored.add(k16);
      mine.push(k16);
      newItems++;
      o = 1;
      if (pending >= RAW_FLUSH_BYTES) flush();
    }
    if (o === 1) ownedCount++;
    ref.o = o;
    seen.set(k16, o);
  };
  const warnings = [];
  let closed = false;
  const closeFds = () => {
    if (cFd !== null) {
      fs.closeSync(cFd);
      fs.closeSync(tFd);
      cFd = null;
      tFd = null;
    }
  };
  const tmpRefs = rFile + env.stageSuffix;
  // Back to the committed state: the appended lines cut, the items this source stored forgotten.
  const rollback = () => {
    lines = [];
    toks = [];
    for (const k16 of mine) env.stored.delete(k16);
    closeFds();
    if (base.chunks) {
      if (fileSize(cFile) > base.chunkBytes) fs.truncateSync(cFile, base.chunkBytes);
      if (fileSize(tFile) > base.tokBytes) fs.truncateSync(tFile, base.tokBytes);
    } else {
      for (const f of [cFile, tFile, vFile, xFile]) fs.rmSync(f, { force: true });
    }
    fs.rmSync(tmpRefs, { force: true });
  };
  const abort = () => {
    if (closed) return;
    closed = true;
    rollback();
  };
  const priorPatternVersion = base.chunks > 0 ? (rr && rr.patternVersion) || 0 : _secretscan.PATTERN_VERSION;
  const finish = () => {
    if (closed) throw new Error('raw session already closed');
    try {
      rawToolResultFiles(src, sink, warnings);
      flush();
      closeFds();
      // What the source lost is still in the chunk file, and the list goes on naming it: another chat may share it.
      for (const h of present) if (!seen.has(k16Of(h))) refs.push(ownedRefs.get(h));
      if (vocab.size !== vocabBefore) _fsutil.atomicWrite(vFile, Array.from(vocab).join('\n'), 0o600);
      _fsutil.atomicWrite(tmpRefs, refs.length ? refs.map((r) => JSON.stringify(r)).join('\n') + '\n' : '', 0o600);
    } catch (e) {
      abort();
      throw e;
    }
    closed = true;
    let dropped = false;
    return {
      fileId: id,
      fromRow: !!t.fromRow,
      key: key,
      src: src,
      fields: {
        chunks: n,
        chunkBytes: chunkBytes,
        tokBytes: tokBytes,
        bytes: chunkBytes,
        // The source's items, how many this conversation holds the chunks of, and how many it shares with an owner.
        counts: { messages: items },
        items: items,
        owned: ownedCount,
        duplicates: duplicates,
        kinds: kinds,
        chars: chars,
        redacted: redacted,
        patternVersion: priorPatternVersion,
        hash: 'raw:' + n + ':' + chunkBytes,
        // FAB-2914 D3: vectors made for the committed chunks this session appended to (undefined when none).
        vec: keptVec || undefined,
      },
      refs: { tmp: tmpRefs, dest: rFile },
      newItems: newItems,
      mine: mine,
      warnings: warnings,
      // A finished read that is not committed after all (its conversation has no main row, or the run stopped).
      discard: function () {
        if (dropped) return;
        dropped = true;
        rollback();
      },
    };
  };
  return { sink: sink, finish: finish, abort: abort };
}

const imageCount = (chunks) => new Set(chunks.flatMap((c) => (c.images || []).map((im) => im.hash))).size || undefined;

// The row of a chat whose source is gone, after meta.json was read from the copy from before the last write: its chunk
// file can be the newer one. A file that is whole tells its own size.
function rowOfFile(ctx, row) {
  if (chunkBytesOk(ctx, row)) return row;
  const file = chunkPath(ctx, row.id);
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  const chunks = readChunks(file);
  const whole = lines.pop() === '' && lines.length === chunks.length && chunks.length > 0;
  if (!whole || !chunks.every((c, i) => c.n === i && c.h === hashText(c.text))) return row;
  return Object.assign({}, row, {
    chunks: chunks.length,
    chunkBytes: fileSize(file),
    chunkHashes: chunks.map((c) => c.h),
    images: imageCount(chunks),
    vec: null,
  });
}

// Write the files of one main row from its chunks, outside a build: for an index that is not in use (src/convloss.js).
function writeChunkFiles(ctx, id, chunks) {
  const body = chunks.map((c) => JSON.stringify(c)).join('\n') + '\n';
  fs.mkdirSync(chunksDir(ctx), { recursive: true, mode: 0o700 });
  _fsutil.atomicWrite(chunkPath(ctx, id), body, 0o600);
  writeTokenFiles(ctx, id, chunks);
  return Buffer.byteLength(body);
}

function writeTokenFiles(ctx, id, chunks) {
  const made = encodeTokenFiles(chunks);
  fs.mkdirSync(tokensDir(ctx), { recursive: true, mode: 0o700 });
  _fsutil.atomicWrite(tokenPath(ctx, id), made.tok, 0o600);
  _fsutil.atomicWrite(vocPath(ctx, id), made.voc, 0o600);
}

// The committed row of a finished session, its files moved under the main row's id when they were written under
// another one.
function rawAdopt(rctx, res, row) {
  if (res.fileId !== row.id) {
    for (const f of [chunkPath, tokenPath, vocPath, rawVectorPath]) {
      const from = f(rctx, res.fileId);
      const to = f(rctx, row.id);
      if (fs.existsSync(from)) fs.renameSync(from, to);
      else fs.rmSync(to, { force: true });
    }
    res.refs.dest = rawRefsPath(rctx, row.id);
  }
  const next = Object.assign(
    {
      id: row.id,
      key: res.key,
      rawScheme: RAW_SCHEME,
      path: res.src.path,
      mtimeMs: res.src.mtimeMs,
      size: res.src.size,
    },
    res.fields,
    rawDisplay(row),
  );
  if (res.src.subId) next.subId = res.src.subId;
  return next;
}

// A raw-only read of one source.
function rawSource(ctx, rctx, t, env) {
  const sess = rawOpen(ctx, rctx, t, env);
  try {
    conversations.load(ctx, t.src, Object.assign({}, env.loadOpts, { rawSink: sess.sink }));
  } catch (e) {
    sess.abort();
    throw e;
  }
  return sess.finish();
}

// The setup every raw writer needs first: private dirs, and the token version stamped before the first append
// (otherwise the first search would rebuild every sidecar from the chunk files).
function rawPrepare(rctx) {
  privateDir(dirOf(rctx));
  for (const sub of ['chunks', 'tokens', 'refs']) privateDir(path.join(dirOf(rctx), sub));
  if (!fs.existsSync(metaPath(rctx))) stampFreshTokens(rctx);
  else ensureTokenVersion(rctx);
}

function rawEnv(opts, guard, mask) {
  return {
    guard: guard,
    stored: null,
    stageSuffix: '.stage-' + process.pid + '-' + Date.now() + '-' + crypto.randomBytes(4).toString('hex'),
    loadOpts: {
      maxLineChars: opts.maxLineChars,
      maxMessages: opts.maxMessages,
      maxTextBytes: opts.maxTextBytes,
      rawOnly: true,
    },
    scrub: function (text) {
      const sc = _convscrub.scrubText(text);
      let redactedHere = 0;
      Object.keys(sc.counts).forEach((k) => (redactedHere += sc.counts[k]));
      const masked = typeof mask === 'function' ? mask(sc.text).text : sc.text;
      return { text: masked, redacted: redactedHere };
    },
  };
}

// The raw layer riding on the main pass: a source the main pass reads anyway hands its raw items to a session in
// that same read, so the file is read once (half the I/O and no second memory peak). The raw lock is taken at the
// first such source and held until buildRaw() commits the finished sessions (or close() drops them).
function makeRawJoint(ctx, opts, guard, mask) {
  const j = {
    rctx: rawCtx(ctx),
    // No guard checks inside the main pass's read: it stops between sources, as it always has.
    env: Object.assign(rawEnv(opts, guard, mask), { guard: null }),
    lock: null,
    busy: false,
    ready: false,
    byKey: null,
    results: new Map(),
  };
  // `again`: the row looks current, but the source is read once more for what an older version did not take from it.
  j.open = function (src, key, again) {
    if (j.busy || !key) return null;
    if (!j.ready) {
      rawPrepare(j.rctx);
      j.lock = acquireRawLock(j.rctx, { waitEmbedMs: RAW_EMBED_YIELD_MS });
      if (!j.lock) {
        j.busy = true;
        return null;
      }
      const meta = readMeta(j.rctx) || rawFromFiles(ctx, j.rctx) || emptyMeta();
      j.byKey = new Map();
      for (const rid of Object.keys(meta.sources)) {
        const rr = meta.sources[rid];
        if (rr && rr.key && rr.id === rid) j.byKey.set(rr.key, rr);
      }
      j.ready = true;
    }
    const rr = j.byKey.get(key) || null;
    if (!again && rawFresh(j.rctx, rr, src, key)) return null;
    if (!j.env.stored) j.env.stored = loadRawStored(j.rctx);
    return rawOpen(
      ctx,
      j.rctx,
      { src: src, rr: rr, key: key, fileId: rr ? rr.id : 'raw-pending:' + key, fromRow: !!rr },
      j.env,
    );
  };
  j.keep = function (key, res) {
    const old = j.results.get(key);
    if (old) old.discard();
    j.results.set(key, res);
  };
  // Now and not at the end: a source read later must not count this one's items as stored.
  j.drop = function (key) {
    const res = j.results.get(key);
    if (!res) return;
    j.results.delete(key);
    res.discard();
  };
  j.discardAll = function () {
    for (const res of j.results.values()) res.discard();
    j.results.clear();
  };
  j.close = function () {
    try {
      j.discardAll();
    } finally {
      if (j.lock) releaseRawLock(j.rctx, j.lock);
      j.lock = null;
    }
  };
  return j;
}

async function buildRaw(ctx, a) {
  const opts = a.opts || {};
  const guard = a.guard;
  const rctx = rawCtx(ctx);
  const out = {
    sources: 0,
    parsed: 0,
    reused: 0,
    deferred: 0,
    errors: 0,
    items: 0,
    newItems: 0,
    chunks: 0,
    bytes: 0,
    rows: 0,
  };
  // Sessions the main pass finished (it read those sources anyway): committed here, never read again.
  const joint = a.joint && a.joint.ready ? a.joint : null;
  out.shared = 0;
  let lock;
  if (joint) {
    lock = joint.lock;
    joint.lock = null;
  } else {
    rawPrepare(rctx);
    lock = acquireRawLock(rctx, { waitEmbedMs: RAW_EMBED_YIELD_MS });
  }
  if (!lock) {
    out.busy = true;
    return out;
  }
  const meta = readMeta(rctx) || rawFromFiles(ctx, rctx) || emptyMeta();
  // A forgotten row that is still here belongs to a forget that could not be finished (finishPending). It stays: its
  // chunk file holds the only copy of what other conversations share with it, and only the forget moves that over.
  const forgotten = a.forgotten || new Set();
  const removedIds = new Set();
  const next = Object.assign(Object.create(null), meta.sources);
  const byKey = new Map();
  Object.keys(a.rows || {}).forEach((id) => {
    const k = conversations.sourceKey(a.rows[id]);
    if (k) byKey.set(k, a.rows[id]);
  });
  const todo = [];
  const adopt = [];
  for (const src of a.sources || []) {
    const key = conversations.sourceKey(src);
    const row = key && byKey.get(key);
    if (!row || !row.id || forgotten.has(keyOf(row.id))) continue;
    out.sources++;
    if (joint && joint.results.has(key)) {
      adopt.push({ src: src, row: row, key: key });
      continue;
    }
    const rr = meta.sources[row.id];
    if (rawFresh(rctx, rr, src, key)) {
      next[row.id] = Object.assign({}, rr, rawDisplay(row));
      out.reused++;
      continue;
    }
    if (a.skipKeys && a.skipKeys.has(key)) {
      out.deferred++;
      continue;
    }
    if (a.noParse) continue;
    todo.push({ src: src, row: row, rr: rr, key: key, fileId: row.id });
  }
  // Never-read sources first, oldest first: the same order the main scan uses for its backlog.
  todo.sort((x, y) => (x.rr ? 1 : 0) - (y.rr ? 1 : 0) || (x.src.mtimeMs || 0) - (y.src.mtimeMs || 0));
  const env = joint ? Object.assign(joint.env, { guard: guard }) : rawEnv(opts, guard, a.mask);
  let staged = [];
  let pendingStored = [];
  let dirty = false;
  let sinceCommit = 0;
  let lastCommitMs = Date.now();
  const snapshot = () => {
    const stats = countStats(next);
    return {
      schemaVersion: SCHEMA_VERSION,
      builtAt: (ctx.now && ctx.now()) || new Date().toISOString(),
      layer: 'raw',
      rawScheme: RAW_SCHEME,
      embedding: meta.embedding || null,
      stats: stats,
      sources: next,
    };
  };
  const commit = () => {
    if (!dirty) return true;
    const moves = staged;
    const ok = writeMeta(rctx, snapshot(), {
      beforeMerge: function () {
        for (const r of moves) fs.renameSync(r.tmp, r.dest);
      },
      removedIds: removedIds,
      metaLockTimeoutMs: opts.metaLockTimeoutMs,
    });
    if (!ok) return false;
    if (pendingStored.length) {
      const buf = Buffer.alloc(pendingStored.length * 16);
      pendingStored.forEach((k16, i) => buf.write(k16, i * 16, 16, 'latin1'));
      fs.appendFileSync(rawStoredPath(rctx), buf, { mode: 0o600 });
    }
    staged = [];
    pendingStored = [];
    dirty = false;
    sinceCommit = 0;
    lastCommitMs = Date.now();
    return true;
  };
  let done = 0;
  const total = adopt.length + todo.length;
  const record = (res, row) => {
    next[row.id] = row;
    staged.push(res.refs);
    for (const k16 of res.mine) pendingStored.push(k16);
    out.parsed++;
    out.items += row.items;
    out.newItems += res.newItems;
    if (res.warnings.length) (out.warnings = out.warnings || []).push(...res.warnings.slice(0, 5));
    dirty = true;
    sinceCommit++;
    if (sinceCommit >= RAW_COMMIT_SOURCES || Date.now() - lastCommitMs >= RAW_COMMIT_MS) {
      if (!commit()) throw new Error('raw meta.json write skipped (meta.lock busy)');
    }
  };
  try {
    for (const t of adopt) {
      // After a stopped main pass the guard says stop: the finished sessions are committed all the same (no read).
      if (!a.noParse) {
        done++;
        guard.step('raw', done, total);
        if (opts.onProgress) opts.onProgress({ phase: 'raw', done: done, total: total, id: t.src.path });
        guard.assertOk();
      }
      const res = joint.results.get(t.key);
      joint.results.delete(t.key);
      // The conversation moved (archived, restored): its raw row is under the same id with the old source key.
      // The pending session counted that row's items as held elsewhere, and adopting it would replace the
      // files that hold them. Read it again the raw-only way, which rewrites the items that row owned.
      const byId = meta.sources[t.row.id];
      if (!res.fromRow && byId && byId.key !== t.key) {
        res.discard();
        if (!a.noParse) todo.push({ src: t.src, row: t.row, rr: byId, key: t.key, fileId: t.row.id });
        continue;
      }
      let row;
      try {
        row = rawAdopt(rctx, res, t.row);
      } catch (e) {
        res.discard();
        throw e;
      }
      // Written under the id the source had before: that row's files moved with it.
      if (res.fromRow && res.fileId !== t.row.id) delete next[res.fileId];
      out.shared++;
      record(res, row);
    }
    for (const t of todo) {
      done++;
      guard.step('raw', done, total);
      if (opts.onProgress) opts.onProgress({ phase: 'raw', done: done, total: total, id: t.src.path });
      // Let a signal handler run between sources (the sink itself is synchronous).
      await new Promise((resolve) => setImmediate(resolve));
      guard.assertOk();
      if (!env.stored) env.stored = loadRawStored(rctx);
      let res;
      try {
        res = rawSource(ctx, rctx, t, env);
      } catch (e) {
        if (e instanceof GuardStop) throw e;
        out.errors++;
        pushCapped(
          (out.errorList = out.errorList || []),
          { path: t.src.path, app: t.src.app, error: (e && e.message) || String(e) },
          out,
          'errorsDropped',
        );
        continue;
      }
      record(res, rawAdopt(rctx, res, t.row));
    }
  } catch (e) {
    if (e instanceof GuardStop) out.stopped = e.stop;
    else out.error = (e && e.message) || String(e);
  } finally {
    try {
      if (!commit()) {
        out.error = out.error || 'raw meta.json write skipped (meta.lock busy)';
        for (const r of staged) fs.rmSync(r.tmp, { force: true });
      }
    } finally {
      try {
        // Sessions not committed (no main row, or a stop): back to their committed state while the lock is held.
        if (joint) joint.discardAll();
      } finally {
        releaseRawLock(rctx, lock);
      }
    }
  }
  const stats = countStats(next);
  out.rows = stats.sources;
  out.chunks = stats.chunks;
  out.bytes = stats.bytes;
  return out;
}

function dirFilesBytes(dir) {
  let total = 0;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const e of entries) {
    if (!e.isFile()) continue;
    try {
      total += fs.statSync(path.join(dir, e.name)).size;
    } catch {
      /* best-effort */
    }
  }
  return total;
}

function spaceDiskBytes(lctx, hash) {
  let total = dirFilesBytes(spaceVectorsDir(lctx, hash)) + dirFilesBytes(spacePartialDir(lctx, hash));
  for (const f of [spaceVecPath(lctx, hash), spaceRatePath(lctx, hash), spaceRawJournalPath(lctx, hash)]) {
    try {
      total += fs.statSync(f).size;
    } catch {
      /* optional file */
    }
  }
  return total;
}

function inspectLayerSpaces(lctx, meta, buildSpace, opts) {
  opts = opts || {};
  const isRaw = opts.layer === 'raw';
  const includeBytes = opts.includeBytes !== false;
  const nowMs = typeof opts.nowMs === 'number' ? opts.nowMs : Date.now();
  const sources = (meta && meta.sources) || {};
  const sourceIds = Object.keys(sources);
  let totalChunks = 0;
  let totalBytes = 0;
  for (const id of sourceIds) {
    const s = sources[id];
    totalChunks += (s && s.chunks) || 0;
    totalBytes += (s && s.bytes) || 0;
  }

  function pendingFor(coveredById) {
    let pendingSources = 0;
    let pendingChunks = 0;
    let pendingTokensEstimate = 0;
    for (const id of sourceIds) {
      const s = sources[id];
      const n = (s && s.chunks) || 0;
      const cov = coveredById.get(id) || 0;
      const missing = Math.max(0, n - cov);
      if (missing > 0) {
        pendingSources++;
        pendingChunks += missing;
        const sb = isRaw ? s.chunkBytes || 0 : s.bytes || 0;
        const pb = cov === 0 ? sb : n > 0 ? Math.round((sb * missing) / n) : 0;
        pendingTokensEstimate += isRaw ? Math.ceil(pb / 4) : Math.max(missing, Math.ceil(pb / 4));
      }
    }
    return { pendingSources, pendingChunks, pendingTokensEstimate };
  }

  const list = [];
  const byHash = new Map();
  let legacyEntry = null;
  let staleLegacySources = 0;
  let staleLegacyChunks = 0;
  let staleLegacyModel = null;

  // 1) Legacy store (`vectors/` + `meta.sources[id].vec`)
  const legEmb = meta && meta.embedding && meta.embedding.space ? meta.embedding : null;
  const legJournal = isRaw ? readRawJournal(lctx) : null;
  let legSources = 0;
  let legChunks = 0;
  let legDim = 0;
  let legVecBytes = 0;
  let legFirstVec = null;
  const legCov = new Map();
  for (const id of sourceIds) {
    const s = sources[id];
    const n = (s && s.chunks) || 0;
    if (isRaw) {
      const v = legJournal && legJournal.has(id) ? legJournal.get(id) : s && s.vec;
      if (v && v.dtype === 'f16' && v.dim) {
        if (!legEmb || v.space === legEmb.space) {
          const cov = Math.min(n, v.count || 0);
          legSources++;
          legChunks += cov;
          legCov.set(id, cov);
          if (!legDim) legDim = v.dim;
          legVecBytes += (v.count || 0) * v.dim * 2;
          if (!legFirstVec) legFirstVec = v;
        } else {
          staleLegacySources++;
          staleLegacyChunks += v.count || 0;
          if (!staleLegacyModel && v.model) staleLegacyModel = v.model;
        }
      }
    } else {
      const own = s && legacyRowOf(lctx, id, s);
      if (!own || !vectorFileOk(lctx, id, own.row)) continue;
      const v = own.row;
      if (!legEmb || v.space === legEmb.space) {
        legSources++;
        legChunks += own.usable;
        legCov.set(id, Math.min(n, own.usable));
        if (!legDim) legDim = v.dim;
        legVecBytes += v.count * v.dim * 4;
        if (!legFirstVec) legFirstVec = v;
      } else if (s.vec) {
        staleLegacySources++;
        staleLegacyChunks += v.count;
        if (!staleLegacyModel && v.model) staleLegacyModel = v.model;
      }
    }
  }
  const legRef = legEmb || legFirstVec;
  if (legRef) {
    const legHash = legRef.space;
    const legIsBuild = !!buildSpace && legHash === buildSpace.hash && !fs.existsSync(spaceVecPath(lctx, legHash));
    const legUrl = resolveLegacySpaceUrl(legRef, legIsBuild ? buildSpace : null);
    const legPend = pendingFor(legCov);
    const legRate = !isRaw && legIsBuild ? readEmbedRate(lctx, nowMs, null) : 0;
    let legEta = null;
    if (legIsBuild && legPend.pendingChunks > 0 && legRate > 0) {
      const etaMs = nowMs + Math.round((legPend.pendingChunks / legRate) * EMBED_RATE_WINDOW_MS);
      if (Number.isFinite(etaMs) && etaMs < 8.64e15) legEta = new Date(etaMs).toISOString();
    }
    legacyEntry = {
      space: legHash,
      kind: 'legacy',
      store: isRaw ? 'raw/vectors/' : 'vectors/',
      model: legRef.model || (legIsBuild ? buildSpace.model : null),
      host: legRef.host || hostOfUrl(legUrl),
      url: legUrl,
      remote: typeof legRef.remote === 'boolean' ? legRef.remote : !isLoopback(legUrl),
      dims: legDim || legRef.dims || (legIsBuild ? buildSpace.dims : 0) || null,
      requestedDims: legRef.dims || (legIsBuild ? buildSpace.dims : 0) || 0,
      embeddedSources: legSources,
      embeddedChunks: legChunks,
      totalChunks: totalChunks,
      coverage: totalChunks ? Math.round((legChunks / totalChunks) * 1000) / 10 : 0,
      pendingSources: legPend.pendingSources,
      pendingChunks: legPend.pendingChunks,
      pendingTokensEstimate: legPend.pendingTokensEstimate,
      bytes: includeBytes ? dirFilesBytes(vectorsDir(lctx)) : legVecBytes,
      vectorBytes: legVecBytes,
      isLegacy: true,
      isBuild: legIsBuild,
      ...(isRaw ? { dtype: 'f16' } : {}),
    };
    if (!isRaw && legIsBuild) {
      legacyEntry.embedRate = legRate;
      legacyEntry.embedEta = legEta;
    }
    list.push(legacyEntry);
    byHash.set(legHash, legacyEntry);
  }

  // 2) Named per-space stores (`spaces/<hash16>/`)
  for (const hash of listSpaceDirs(lctx)) {
    const doc = readSpaceVec(lctx, hash);
    const spJournal = isRaw ? readRawJournal(lctx, hash) : null;
    if (!doc && (!spJournal || !spJournal.size)) continue;
    const spRows = Object.assign(Object.create(null), (doc && doc.rows) || {});
    if (spJournal) {
      spJournal.forEach((v, id) => {
        if (v) spRows[id] = v;
        else delete spRows[id];
      });
    }
    let spSources = 0;
    let spChunks = 0;
    let spDim = 0;
    let spVecBytes = 0;
    const spCov = new Map();
    for (const id of sourceIds) {
      const s = sources[id];
      const n = (s && s.chunks) || 0;
      const r = spRows[id];
      if (!r || !r.dim) continue;
      if (isRaw) {
        const hasLive = spJournal && spJournal.has(id);
        if (!hasLive && !spaceVectorFileOk(lctx, hash, id, r, 'f16')) continue;
        const cov = Math.min(n, r.count || 0);
        spSources++;
        spChunks += cov;
        spCov.set(id, cov);
        if (!spDim) spDim = r.dim;
        spVecBytes += (r.count || 0) * r.dim * 2;
      } else {
        if (!spaceVectorFileOk(lctx, hash, id, r, 'f32')) continue;
        const usable = _convsummary.usableOf(r, s);
        if (!usable) continue;
        spSources++;
        spChunks += usable;
        spCov.set(id, Math.min(n, usable));
        if (!spDim) spDim = r.dim;
        spVecBytes += (r.count || 0) * r.dim * 4;
      }
    }
    const isBuild = !!buildSpace && hash === buildSpace.hash;
    const spUrl = (doc && doc.url) || (isBuild ? buildSpace.url : '');
    const spModel = (doc && doc.model) || (isBuild ? buildSpace.model : null);
    const spHost = (doc && doc.host) || (spUrl ? hostOfUrl(spUrl) : null);
    const spPend = pendingFor(spCov);
    const spRate = !isRaw && isBuild ? readEmbedRate(lctx, nowMs, hash) : 0;
    let spEta = null;
    if (isBuild && spPend.pendingChunks > 0 && spRate > 0) {
      const etaMs = nowMs + Math.round((spPend.pendingChunks / spRate) * EMBED_RATE_WINDOW_MS);
      if (Number.isFinite(etaMs) && etaMs < 8.64e15) spEta = new Date(etaMs).toISOString();
    }
    const entry = {
      space: hash,
      kind: 'space',
      store: (isRaw ? 'raw/spaces/' : 'spaces/') + hash + '/',
      model: spModel,
      host: spHost,
      url: spUrl,
      remote: doc && typeof doc.remote === 'boolean' ? doc.remote : spUrl ? !isLoopback(spUrl) : false,
      dims: spDim || (doc && doc.dims) || (isBuild ? buildSpace.dims : 0) || null,
      requestedDims: (doc && doc.dims) || (isBuild ? buildSpace.dims : 0) || 0,
      embeddedSources: spSources,
      embeddedChunks: spChunks,
      totalChunks: totalChunks,
      coverage: totalChunks ? Math.round((spChunks / totalChunks) * 1000) / 10 : 0,
      pendingSources: spPend.pendingSources,
      pendingChunks: spPend.pendingChunks,
      pendingTokensEstimate: spPend.pendingTokensEstimate,
      bytes: includeBytes ? spaceDiskBytes(lctx, hash) : spVecBytes,
      vectorBytes: spVecBytes,
      isLegacy: false,
      isBuild: isBuild,
      ...(isRaw ? { dtype: 'f16' } : {}),
    };
    if (!isRaw && isBuild) {
      entry.embedRate = spRate;
      entry.embedEta = spEta;
    }
    list.push(entry);
    byHash.set(hash, entry);
  }

  // 3) Include the configured build space if it has no files yet and another space exists (or caller asked).
  let buildEntry = buildSpace ? byHash.get(buildSpace.hash) || null : null;
  if (buildSpace && !buildEntry && (list.length > 0 || opts.includeEmptyBuild)) {
    const emptyCov = new Map();
    const pend = pendingFor(emptyCov);
    const rate = !isRaw ? readEmbedRate(lctx, nowMs, legacyEntry ? buildSpace.hash : null) : 0;
    let eta = null;
    if (pend.pendingChunks > 0 && rate > 0) {
      const etaMs = nowMs + Math.round((pend.pendingChunks / rate) * EMBED_RATE_WINDOW_MS);
      if (Number.isFinite(etaMs) && etaMs < 8.64e15) eta = new Date(etaMs).toISOString();
    }
    buildEntry = {
      space: buildSpace.hash,
      kind: legacyEntry ? 'space' : 'legacy',
      store: legacyEntry
        ? (isRaw ? 'raw/spaces/' : 'spaces/') + buildSpace.hash + '/'
        : isRaw
          ? 'raw/vectors/'
          : 'vectors/',
      model: buildSpace.model,
      host: buildSpace.host,
      url: buildSpace.url,
      remote: buildSpace.remote,
      dims: buildSpace.dims || null,
      requestedDims: buildSpace.dims || 0,
      embeddedSources: 0,
      embeddedChunks: 0,
      totalChunks: totalChunks,
      coverage: 0,
      pendingSources: pend.pendingSources,
      pendingChunks: pend.pendingChunks,
      pendingTokensEstimate: pend.pendingTokensEstimate,
      bytes: 0,
      vectorBytes: 0,
      isLegacy: !legacyEntry,
      isBuild: true,
      ...(isRaw ? { dtype: 'f16' } : { embedRate: rate, embedEta: eta }),
    };
    if (list.length > 0 || opts.includeEmptyBuild) {
      list.push(buildEntry);
      byHash.set(buildSpace.hash, buildEntry);
    }
  }

  return {
    legacy: legacyEntry,
    build: buildEntry,
    list: list,
    totalChunks: totalChunks,
    totalBytes: totalBytes,
    totalSources: sourceIds.length,
    staleLegacySources: staleLegacySources,
    staleLegacyChunks: staleLegacyChunks,
    staleLegacyModel: staleLegacyModel,
  };
}

// The two stores resolveSearchSpace() chooses between, as inspectLayerSpaces() describes them, counted from the lists
// alone: no look at the disk for each vector file. semantic() notices when the files are not what the lists say and
// asks again with `reads.full`; what that look found is kept in the summary (`checked`), so it happens once.
// Null: a case this does not know, inspect the layer.
function listedSpaces(ctx, meta, build, reads) {
  const emb = meta.embedding && meta.embedding.space ? meta.embedding : null;
  const ids = Object.keys(meta.sources);
  const buildFile = spaceVecPath(ctx, build.hash);
  const hasBuildFile = fs.existsSync(buildFile);
  const doc = hasBuildFile ? searchSpaceVec(ctx, build.hash, reads) : null;
  if (!emb && (!doc || ids.some((id) => meta.sources[id].vec))) return null;
  const seen = (meta.summary && meta.summary.checked) || null;
  const checked = seen && seen.build === build.hash && seen.vecStamp === _convsummary.stampOf(buildFile) ? seen : null;
  reads.unchecked = !checked;
  let legacy = null;
  if (emb) {
    const isBuild = emb.space === build.hash && !hasBuildFile;
    let n = { chunks: 0, dims: 0 };
    if (checked) n = checked.legacy;
    else {
      for (const id of ids) {
        const own = legacyRowOf(ctx, id, meta.sources[id]);
        if (!own || own.row.space !== emb.space) continue;
        n.chunks += own.usable;
        if (!n.dims) n.dims = own.row.dim;
      }
    }
    const url = resolveLegacySpaceUrl(emb, isBuild ? build : null);
    legacy = {
      space: emb.space,
      url: url,
      model: emb.model || (isBuild ? build.model : null),
      host: emb.host || hostOfUrl(url),
      remote: typeof emb.remote === 'boolean' ? emb.remote : !isLoopback(url),
      dims: n.dims || emb.dims || (isBuild ? build.dims : 0) || null,
      requestedDims: emb.dims || (isBuild ? build.dims : 0) || 0,
      embeddedChunks: n.chunks,
      isLegacy: true,
    };
  }
  let n = { chunks: 0, dims: 0 };
  if (checked) n = checked.space;
  else if (doc) {
    for (const id of ids) {
      const r = doc.rows[id];
      if (!r || !r.dim || !r.count) continue;
      const usable = _convsummary.usableOf(r, meta.sources[id]);
      if (!usable) continue;
      n.chunks += usable;
      if (!n.dims) n.dims = r.dim;
    }
  }
  const url = (doc && doc.url) || build.url;
  return {
    legacy: legacy,
    build: {
      space: build.hash,
      url: url,
      model: (doc && doc.model) || build.model,
      host: doc ? doc.host || hostOfUrl(url) : build.host,
      remote: doc ? (typeof doc.remote === 'boolean' ? doc.remote : !isLoopback(url)) : build.remote,
      dims: n.dims || (doc && doc.dims) || build.dims || null,
      requestedDims: (doc && doc.dims) || build.dims || 0,
      embeddedChunks: n.chunks,
      isLegacy: false,
    },
  };
}

// The look at every vector file, for a search. It comes after a search that found files missing, and its counts go
// into the summary.
function inspectedForSearch(ctx, meta, build, reads) {
  const insp = inspectLayerSpaces(ctx, meta, build, { layer: 'main', includeBytes: false });
  const count = (e) => ({ chunks: (e && e.embeddedChunks) || 0, dims: (e && e.vectorBytes && e.dims) || 0 });
  if (reads.recheck) {
    saveMetaSummary(ctx, reads.recheck, meta, {
      build: build.hash,
      vecStamp: _convsummary.stampOf(spaceVecPath(ctx, build.hash)),
      legacy: count(insp.legacy),
      space: count(insp.build),
    });
  }
  return insp;
}

// Without `opts._read` this looks at the vector files on disk (`conv status`, the builds); a search passes it.
function resolveSearchSpace(ctx, opts) {
  opts = opts || {};
  const reads = opts._read || null;
  let meta = reads ? searchMeta(ctx, reads) : readMeta(ctx);
  // An index of before meta.embedding describes its space in the vector rows, more fully than a summary keeps them.
  if (meta && meta.summary && !(meta.embedding && meta.embedding.space) && legacySpaceHashOf(ctx, meta)) {
    meta = readMeta(ctx);
  }
  const build = buildSpaceOf(ctx, opts);
  const policy = opts.searchSpace || cfgGet(ctx, 'conv.searchSpace', 'auto');
  if (!meta) {
    return Object.assign({}, build, {
      requestedDims: build.dims || 0,
      isLegacy: true,
      policy: policy,
      embeddedChunks: 0,
    });
  }
  // With no per-space vec.json there is only one store, so there is nothing to
  // compare and no reason to count every chunk before answering.
  let insp;
  const hasNamedSpace = listSpaceDirs(ctx).some((h) => fs.existsSync(spaceVecPath(ctx, h)));
  if (!hasNamedSpace) {
    const legHash = legacySpaceHashOf(ctx, meta);
    let leg = null;
    if (legHash) {
      let ref = null;
      if (meta.embedding && meta.embedding.space === legHash) ref = meta.embedding;
      if (!ref) {
        for (const id of Object.keys(meta.sources)) {
          const v = meta.sources[id] && meta.sources[id].vec;
          if (v && v.space === legHash) {
            ref = v;
            break;
          }
        }
      }
      ref = ref || { space: legHash };
      const isBuild = legHash === build.hash;
      const url = isBuild ? build.url : resolveLegacySpaceUrl(ref, null);
      leg = {
        space: legHash,
        url: url,
        host: isBuild ? build.host : hostOfUrl(url),
        model: ref.model || (isBuild ? build.model : _embed.DEFAULT_MODEL),
        remote: typeof ref.remote === 'boolean' ? ref.remote : !isLoopback(url),
        dims: ref.dims || (isBuild ? build.dims : 0) || 0,
        requestedDims: ref.dims || (isBuild ? build.dims : 0) || 0,
        isLegacy: true,
        embeddedChunks: 0,
      };
    }
    insp = { legacy: leg, build: null };
  } else {
    insp = reads && !reads.full ? listedSpaces(ctx, meta, build, reads) : null;
    if (!insp) {
      const whole = (meta.summary && readMeta(ctx)) || meta;
      insp = reads
        ? inspectedForSearch(ctx, whole, build, reads)
        : inspectLayerSpaces(ctx, whole, build, { layer: 'main', includeBytes: false });
    }
  }
  const leg = insp.legacy;
  const bld = insp.build;
  let picked = null;
  if (leg && leg.space === build.hash) {
    picked = Object.assign({}, leg, {
      url: build.url,
      model: build.model,
      host: build.host,
      remote: build.remote,
      dims: leg.dims || build.dims || 0,
      requestedDims: build.dims || 0,
      isLegacy: true,
    });
  } else if (policy === 'legacy') {
    picked = leg;
  } else if (policy === 'build') {
    picked =
      bld ||
      Object.assign({}, build, {
        requestedDims: build.dims || 0,
        isLegacy: !leg,
        embeddedChunks: 0,
      });
  } else {
    // 'auto': pick whichever store has more embedded main-layer chunks; ties go to legacy.
    const legChunks = leg ? leg.embeddedChunks : 0;
    const bldChunks = bld ? bld.embeddedChunks : 0;
    if (bld && bldChunks > legChunks) {
      picked = bld;
    } else if (leg) {
      picked = leg;
    } else {
      picked =
        bld ||
        Object.assign({}, build, {
          requestedDims: build.dims || 0,
          isLegacy: true,
          embeddedChunks: 0,
        });
    }
  }
  if (!picked) return null;
  const out = searchSpaceOf(ctx, picked, build, policy, opts);
  // The store that semantic() asks when the server of this one gives no query vector.
  if (policy === 'auto' && leg && bld && leg.space !== bld.space) {
    const other = searchSpaceOf(ctx, picked === bld ? leg : bld, build, policy, opts);
    if (mayFallBack(out, other, meta)) out.fallback = other;
  }
  return out;
}

// Counted from what the choice read already. A query that a local server was to get never goes to another computer.
function mayFallBack(first, other, meta) {
  let chunks = 0;
  for (const id of Object.keys(meta.sources)) chunks += meta.sources[id].chunks || 0;
  if (!other.embeddedChunks || other.embeddedChunks < chunks * FALLBACK_COVERAGE) return false;
  if (!isLoopback(other.url)) other.remote = true; // the address decides, not an old note in the store
  return !other.remote || !isLoopback(first.url);
}

// One of the two stores as a search uses it.
function searchSpaceOf(ctx, picked, build, policy, opts) {
  const model = picked.model || build.model;
  const url = picked.url || build.url;
  return {
    hash: picked.space || picked.hash || build.hash,
    url: url,
    host: picked.host || hostOfUrl(url),
    model: model,
    remote: typeof picked.remote === 'boolean' ? picked.remote : !isLoopback(url),
    dims: picked.dims || 0,
    requestedDims: picked.requestedDims || 0,
    queryInstruction: queryInstructionFor(ctx, model, opts),
    isLegacy: !!picked.isLegacy,
    policy: policy,
    embeddedChunks: picked.embeddedChunks || 0,
  };
}

// What `conv status` says about the raw layer; null before the first raw build. `space` (the active build
// embedding space) decides which raw vectors belong to the build space (FAB-2914 D3 / FAB-3634).
function rawStatus(ctx, space, searchSpace) {
  const rctx = rawCtx(ctx);
  const meta = readMeta(rctx);
  if (!meta) return null;
  const build = space || buildSpaceOf(ctx, {});
  const insp = inspectLayerSpaces(rctx, meta, build, {
    layer: 'raw',
    includeBytes: true,
    includeEmptyBuild: true,
  });
  let items = 0;
  let owned = 0;
  let chars = 0;
  let redacted = 0;
  Object.keys(meta.sources).forEach((id) => {
    const s = meta.sources[id];
    items += s.items || 0;
    owned += s.owned || 0;
    chars += s.chars || 0;
    redacted += s.redacted || 0;
  });
  const activeRaw = insp.build;
  const chunks = insp.totalChunks;
  const vectorChunks = activeRaw ? activeRaw.embeddedChunks : 0;
  const vectorBytes = activeRaw ? activeRaw.vectorBytes || 0 : 0;
  const pendingChunks = Math.max(0, chunks - vectorChunks);
  const pendingTokensEstimate = activeRaw ? activeRaw.pendingTokensEstimate : 0;
  const bg = backgroundStatus(rctx);
  const shards = embedShardStatuses(rctx);
  const activeSearchHash = searchSpace ? searchSpace.hash : null;
  const rawAnyOnDisk = insp.list.some((sp) => sp.embeddedChunks > 0 || sp.bytes > 0) || !!meta.embedding;
  const spacesOut = rawAnyOnDisk
    ? insp.list.map((sp) => ({
        space: sp.space,
        kind: sp.kind,
        store: sp.store,
        dtype: 'f16',
        model: sp.model,
        host: sp.host,
        dims: sp.dims,
        embeddedSources: sp.embeddedSources,
        embeddedChunks: sp.embeddedChunks,
        totalChunks: sp.totalChunks,
        coverage: sp.coverage,
        bytes: sp.bytes,
        isBuild: sp.isBuild,
        isLegacy: sp.isLegacy,
        searchActive: !!(activeSearchHash && sp.space === activeSearchHash),
      }))
    : [];
  return {
    dir: dirOf(rctx),
    builtAt: meta.builtAt || null,
    sources: meta.stats ? meta.stats.sources : Object.keys(meta.sources).length,
    chunks: meta.stats ? meta.stats.chunks : 0,
    bytes: meta.stats ? meta.stats.bytes : 0,
    items: items,
    owned: owned,
    chars: chars,
    redacted: redacted,
    spaces: spacesOut,
    // FAB-2914 D3: the raw layer's own vectors (float16), filled by `conv index --embed-raw`.
    embedding: {
      dtype: 'f16',
      space: build.hash,
      model: (activeRaw && activeRaw.model) || build.model,
      host: (activeRaw && activeRaw.host) || build.host,
      dims: (activeRaw && activeRaw.dims) || build.dims || null,
      chunks: chunks,
      vectorChunks: vectorChunks,
      pendingChunks: pendingChunks,
      pendingTokensEstimate: pendingTokensEstimate,
      coverage: chunks ? Math.round((vectorChunks / chunks) * 1000) / 10 : 0,
      vectorBytes: vectorBytes,
      paused: rawEmbedPaused(ctx),
      running: bg.running
        ? {
            pid: bg.pid,
            startedAt: bg.startedAt,
            duty: bg.duty || null,
            done: bg.done || 0,
            total: bg.total || 0,
          }
        : null,
      shards: shards,
      last: readRawEmbedState(ctx),
    },
  };
}

// ---- raw-layer embedding (FAB-2914 D3) -------------------------------------------------------------
//
// `conv index --embed-raw` gives the raw layer its own vectors without starving the machine (the GPU is shared by
// every job on it, and the raw layer is the biggest text keyflip holds):
//   * it does not start while the main layer has a chunk without a current vector: the main layer goes first;
//     a long run checks that again every few minutes and stops cleanly when new main chunks are waiting;
//   * a duty cycle: after each embedding request it sleeps (100 - duty) / duty times the time the request took
//     (`--duty 25`: at most a quarter of the wall clock on the endpoint), never less than `--embed-pause-ms`; the
//     load brake (makeLoadPacer: back-off under load, give-up, boot storm) applies on top;
//   * a pause flag (`conv index --pause` writes both `embed.pause` and `raw/embed.pause`, `--resume` removes both) is checked before every
//     request and during every sleep: the batch in flight is kept, nothing more is sent, and the run exits 0;
//   * vectors are float16, appended per conversation in chunk order (`vectors/<key>.f16`, 2 bytes x dim per
//     chunk); a row's `vec.count` and `vec.off` (the chunk-file offset after that many chunks) say where to go on,
//     so a stopped or killed run resumes at its next chunk, and vectors past the committed count are cut first;
//   * it holds the raw build lock one slice at a time (RAW_EMBED_SLICE_MS), commits, and lets go, so the hourly
//     raw update is never shut out by a fill that takes days.
const RAW_EMBED_DUTY = 25;
const RAW_EMBED_SLICE_MS = 30 * 1000;
const RAW_EMBED_COMMIT_MS = 10 * 60 * 1000;
const RAW_EMBED_YIELD_GAP_MS = 500;
const RAW_EMBED_MAIN_CHECK_MS = 5 * 60 * 1000;
const RAW_EMBED_LOCK_RETRY_MS = 5 * 1000;
const RAW_EMBED_SLEEP_STEP_MS = 250;
const RAW_EMBED_READ_BLOCK = 256 * 1024;

function embedPausePath(ctx) {
  return path.join(dirOf(ctx), 'embed.pause');
}
function rawEmbedPausePath(ctx) {
  return path.join(dirOf(rawCtx(ctx)), 'embed.pause');
}
function rawEmbedStatePath(ctx) {
  return path.join(dirOf(rawCtx(ctx)), 'embed-state.json');
}
function embedPaused(ctx, holdFiles) {
  return fs.existsSync(embedPausePath(ctx)) || fs.existsSync(rawEmbedPausePath(ctx)) || !!activeHoldFile(holdFiles);
}
function rawEmbedPaused(ctx, holdFiles) {
  return embedPaused(ctx, holdFiles);
}

// `conv index --pause` (on) / `--resume` (off): one flag for all GPU embedding (main and raw layers).
function embedPause(ctx, on) {
  const files = [embedPausePath(ctx), rawEmbedPausePath(ctx)];
  const body = on ? JSON.stringify({ at: new Date().toISOString(), pid: process.pid }) + '\n' : null;
  let changed = false;
  for (const file of files) {
    const was = fs.existsSync(file);
    if (on && !was) {
      privateDir(path.dirname(file));
      _fsutil.atomicWrite(file, body, 0o600);
      changed = true;
    } else if (!on && was) {
      fs.rmSync(file, { force: true });
      changed = true;
    }
  }
  return { paused: !!on, changed: changed, files: files };
}
function rawEmbedPause(ctx, on) {
  const r = embedPause(ctx, on);
  return { paused: r.paused, changed: r.changed, file: rawEmbedPausePath(ctx), files: r.files };
}

function rawJournalPath(rctx, shard) {
  const s = shard ? parseShard(shard) : null;
  return path.join(dirOf(rctx), s ? 'vectors-' + s.k + 'of' + s.n + '.journal.json' : 'vectors.journal.json');
}
function listRawJournalPaths(rctx) {
  const out = [rawJournalPath(rctx)];
  try {
    for (const name of fs.readdirSync(dirOf(rctx))) {
      if (/^vectors-\d+of\d+\.journal\.json$/.test(name)) {
        out.push(path.join(dirOf(rctx), name));
      }
    }
  } catch {
    /* best-effort */
  }
  return out;
}
// The raw vectors made since the last meta.json commit: id -> vec (null = dropped). Empty when there is none.
function readRawJournal(rctx, spaceHash, shard) {
  const out = new Map();
  const files = [];
  if (shard) {
    files.push(spaceHash ? spaceRawJournalPath(rctx, spaceHash, shard) : rawJournalPath(rctx, shard));
  } else if (spaceHash) {
    files.push(spaceRawJournalPath(rctx, spaceHash));
    try {
      for (const name of fs.readdirSync(spaceDir(rctx, spaceHash))) {
        if (/^embed-\d+of\d+\.journal$/.test(name)) files.push(path.join(spaceDir(rctx, spaceHash), name));
      }
    } catch {
      /* no space dir yet */
    }
  } else {
    for (const f of listRawJournalPaths(rctx)) files.push(f);
  }
  for (const file of files) {
    try {
      const j = JSON.parse(fs.readFileSync(file, 'utf8'));
      Object.keys((j && j.rows) || {}).forEach((id) => out.set(id, j.rows[id] || null));
    } catch {
      /* none, or torn: the vectors past the committed count are cut and made again */
    }
  }
  return out;
}

function readRawEmbedState(ctx) {
  try {
    return JSON.parse(fs.readFileSync(rawEmbedStatePath(ctx), 'utf8'));
  } catch {
    return null;
  }
}

function rawDutyOf(v) {
  const n = Number(v);
  if (v === undefined || v === null || v === '' || !Number.isFinite(n)) return RAW_EMBED_DUTY;
  return Math.max(1, Math.min(100, Math.round(n)));
}

// Up to `max` chunk lines of a raw chunk file from byte `off` (a line start) to `end` (the committed size), each
// with the offset just past it. Null when the file cannot be read.
function readRawChunks(file, off, end, max) {
  const out = [];
  if (off >= end || max <= 0) return out;
  let fd;
  try {
    fd = fs.openSync(file, 'r');
  } catch {
    return null;
  }
  try {
    let pos = off;
    let carry = null;
    while (out.length < max && pos < end) {
      const len = Math.min(RAW_EMBED_READ_BLOCK, end - pos);
      const buf = Buffer.alloc(len);
      const got = fs.readSync(fd, buf, 0, len, pos);
      if (got <= 0) break;
      const data = carry ? Buffer.concat([carry, buf.subarray(0, got)]) : buf.subarray(0, got);
      const dataStart = pos - (carry ? carry.length : 0);
      pos += got;
      carry = null;
      let from = 0;
      while (out.length < max) {
        const nl = data.indexOf(10, from);
        if (nl === -1) break;
        let c = null;
        try {
          c = JSON.parse(data.toString('utf8', from, nl));
        } catch {
          c = null;
        }
        out.push({ c: c, end: dataStart + nl + 1 });
        from = nl + 1;
      }
      if (out.length < max && from < data.length) carry = Buffer.from(data.subarray(from));
    }
  } finally {
    fs.closeSync(fd);
  }
  return out;
}

async function embedRaw(ctx, opts) {
  opts = opts || {};
  const box = {};
  // Same signal contract as build(): SIGTERM or Ctrl-C ends the run at the next check, progress committed.
  let onSignal = null;
  if (opts.stopOnSignal) {
    onSignal = function (sig) {
      if (box.signalled) process.exit(sig === 'SIGINT' ? 130 : 143);
      box.signalled = sig;
    };
    process.on('SIGTERM', onSignal);
    process.on('SIGINT', onSignal);
    opts = Object.assign({}, opts, {
      signalled: function () {
        return box.signalled || null;
      },
    });
  }
  try {
    return await embedRawRun(ctx, opts);
  } finally {
    if (onSignal) {
      process.removeListener('SIGTERM', onSignal);
      process.removeListener('SIGINT', onSignal);
    }
  }
}

async function embedRawRun(ctx, opts) {
  const clock = typeof opts.clock === 'function' ? opts.clock : Date.now;
  const shard = parseShard(opts.shard);
  const embedUrl = validateEmbedUrl(opts.embedUrl);
  if (opts.embedUrlFallback && !embedUrl) {
    throw new Error('--embed-url-fallback requires --embed-url');
  }
  const holdFiles = normalizeHoldFiles(opts.holdFiles);
  const duty = rawDutyOf(opts.duty);
  const space = buildSpaceOf(ctx, opts);
  const rctx = rawCtx(ctx);
  const startedAt = clock();
  const report = {
    ok: true,
    layer: 'raw',
    duty: duty,
    space: space.hash,
    model: space.model,
    host: space.host,
    dims: space.dims || 0,
    dtype: 'f16',
    shard: shard ? shard.label : null,
    embeddedChunks: 0,
    embeddedChars: 0,
    requests: 0,
    workMs: 0,
    wallMs: 0,
    complete: false,
    embedRefused: {},
  };
  const end = function (message) {
    report.wallMs = clock() - startedAt;
    report.tokensEstimate = Math.round(report.embeddedChars / 4);
    if (report.workMs > 0) {
      report.rate = {
        tokensPerSecWork: Math.round((report.tokensEstimate / report.workMs) * 1000),
        tokensPerSecWall: report.wallMs > 0 ? Math.round((report.tokensEstimate / report.wallMs) * 1000) : null,
      };
    }
    if (message) report.message = message;
    if (fs.existsSync(dirOf(rctx))) {
      try {
        _fsutil.atomicWrite(
          rawEmbedStatePath(ctx),
          JSON.stringify({
            at: new Date().toISOString(),
            duty: duty,
            model: space.model,
            embeddedChunks: report.embeddedChunks,
            requests: report.requests,
            workMs: report.workMs,
            wallMs: report.wallMs,
            complete: report.complete,
            stopped: report.stopped ? report.stopped.reason : null,
            waiting: report.waiting ? report.waiting.reason : null,
            error: report.error || null,
          }) + '\n',
          0o600,
        );
      } catch {
        /* the state line in `conv status` is best-effort */
      }
    }
    return report;
  };
  if (rawEmbedPaused(ctx, holdFiles)) {
    const heldBy = activeHoldFile(holdFiles);
    report.paused = true;
    if (heldBy) report.holdFile = heldBy;
    report.stopped = {
      reason: 'paused',
      message: heldBy ? 'paused (hold file present)' : 'paused (`keyflip conv index --resume` lifts it)',
    };
    return end(
      heldBy
        ? 'raw embedding is paused (hold file present): nothing sent'
        : 'raw embedding is paused: nothing sent (`keyflip conv index --resume` lifts it)',
    );
  }
  const rawMetaInit = readMeta(rctx);
  if (!rawMetaInit) {
    report.reason = 'no-raw-layer';
    return end('no raw layer yet: `keyflip conv index` fills it first');
  }
  const gone = deletedDefaultModel(ctx, rctx, opts) || deletedDefaultModel(ctx, ctx, opts);
  if (gone) {
    report.stopped = { reason: 'default-model-deleted', message: gone.message };
    return end(gone.message);
  }
  const isLegacy = isLegacyBuildTarget(rctx, rawMetaInit, space, readMeta(ctx));
  report.isLegacy = isLegacy;
  // conv.rawWaitsForMain (default on) or `--alongside-main` for one run: the raw layer may embed while the main
  // layer still has pending chunks (separate locks and stores; the owner wants both layers at once).
  const alongsideMain =
    opts.alongsideMain === true ||
    (opts.alongsideMain !== false &&
      (function () {
        try {
          return _config.get(ctx, 'conv.rawWaitsForMain') === false;
        } catch {
          return false;
        }
      })());
  const mainFirst = function () {
    if (alongsideMain) return null;
    const st = status(ctx, opts);
    if (!(st.pendingChunks > 0)) return null;
    return {
      reason: 'main-first',
      pendingChunks: st.pendingChunks,
      pendingSources: st.pendingSources,
      message:
        'main layer first: ' +
        st.pendingChunks +
        ' main chunk(s) in ' +
        st.pendingSources +
        ' conversation(s) still need vectors (`keyflip conv index --embed`); the raw layer waits',
    };
  };
  const waiting = mainFirst();
  if (waiting) {
    report.waiting = waiting;
    return end(waiting.message);
  }
  const runLock = acquireEmbedLock(
    rctx,
    {
      pid: process.pid,
      startedAt: new Date().toISOString(),
      purpose: 'embed-raw',
      model: space.model,
      space: space.hash,
      shard: shard ? { k: shard.k, n: shard.n } : null,
      duty: duty,
    },
    shard,
  );
  if (!runLock.acquired) {
    report.busy = true;
    if (runLock.holder && runLock.holder.pid) report.busyPid = runLock.holder.pid;
    if (runLock.reason) report.busyReason = runLock.reason;
    return end('another raw embedding is running' + (report.busyPid ? ' (pid ' + report.busyPid + ')' : ''));
  }
  const guard = makeRunGuard(opts);
  guard.start();
  const injectedSleep = typeof opts.sleep === 'function' ? opts.sleep : null;
  const stopping = () => rawEmbedPaused(ctx, holdFiles) || !!guard.check();
  // A sleep the pause flag (or a guard stop) cuts short. An injected test sleep is called once with the whole span.
  const nap = async function (ms) {
    if (!(ms > 0) || stopping()) return;
    if (injectedSleep) return injectedSleep(ms);
    let left = ms;
    while (left > 0 && !stopping()) {
      const step = Math.min(left, RAW_EMBED_SLEEP_STEP_MS);
      await pauseAtLeast(step);
      left -= step;
    }
  };
  const pauseMs = embedPauseOf(opts);
  const pacer = makeLoadPacer(
    ctx,
    Object.assign({}, opts, { sleep: nap, holdFiles: holdFiles }),
    Object.assign({}, guard, {
      warn: function (msg) {
        (report.warnings = report.warnings || []).push({ app: 'embed-gate', error: msg });
      },
    }),
    pauseMs,
  );
  guard.setNote(pacer.note);
  const batchSize = embedBatchOf(opts);
  const maxChunks = opts.maxChunks > 0 ? Math.floor(Number(opts.maxChunks)) : Infinity;
  const ckSourcesCfg = cfgNumber(ctx, opts.embedCheckpointSources, 'conv.embedCheckpointSources');
  const ckSecCfg = cfgNumber(ctx, opts.embedCheckpointSec, 'conv.embedCheckpointSec');
  const ckSources = Number.isFinite(ckSourcesCfg) && ckSourcesCfg >= 1 ? Math.floor(ckSourcesCfg) : 200;
  const ckMs = (Number.isFinite(ckSecCfg) && ckSecCfg >= 1 ? ckSecCfg : 300) * 1000;
  const lockRetryMs =
    opts.lockRetryMs > 0
      ? Math.min(RAW_EMBED_LOCK_RETRY_MS, Math.floor(Number(opts.lockRetryMs)))
      : RAW_EMBED_LOCK_RETRY_MS;
  let rlock = null;
  let meta = null; // the raw meta.json as read, with this run's vector progress applied; kept between slices
  let metaSig = null; // meta.json's size and mtime when read or written here: another writer changes it
  let rawBaseline = null; // id -> "hash:chunkBytes" snapshot at last read/write for writeMeta() checkpoint merge
  const pendingRescrub = new Map(); // id -> { baselineSig, info }
  let rescrubSinceFlush = 0;
  let lastMetaFlush = clock();
  let dirty = false;
  let sliceStart = 0;
  let lastCommit = clock();
  let lastLockMs = clock();
  let lastMainCheck = clock();
  let sameSpaceChecked = !embedUrl;
  let queue = [];
  let qi = 0;
  let total = 0;
  let done = 0;
  // Vector progress since the last commit (id -> vec, null = dropped), written to a small journal at every slice
  // end and folded into meta.json (legacy) or spaces/<hash>/vec.json (non-legacy) only every RAW_EMBED_COMMIT_MS.
  const journalFile = isLegacy ? rawJournalPath(rctx, shard) : spaceRawJournalPath(rctx, space.hash, shard);
  const journal = readRawJournal(rctx, isLegacy ? null : space.hash, shard);
  let spaceRows = null;
  const pausedStop = () => {
    const heldBy = activeHoldFile(holdFiles);
    if (heldBy) report.holdFile = heldBy;
    return {
      reason: 'paused',
      message: heldBy
        ? 'paused by hold file at ' + done + '/' + total + ' raw chunks'
        : 'paused by `keyflip conv index --pause` at ' + done + '/' + total + ' raw chunks; `--resume` continues',
    };
  };
  const sigOf = function () {
    try {
      const st = fs.statSync(metaPath(rctx));
      return st.size + ':' + st.mtimeMs;
    } catch {
      return null;
    }
  };
  const refreshBaselineFromMeta = function (m) {
    rawBaseline = new Map();
    if (m && m.sources) {
      Object.keys(m.sources).forEach((id) => {
        const s = m.sources[id];
        if (s) rawBaseline.set(id, String(s.hash || '') + ':' + String(s.chunkBytes || 0));
      });
    }
  };
  const saveJournal = function () {
    if (!journal.size) return;
    const obj = {};
    journal.forEach((v, id) => (obj[id] = v));
    if (!isLegacy) ensureSpaceDirs(rctx, space.hash);
    _fsutil.atomicWrite(journalFile, JSON.stringify({ space: space.hash, rows: obj }) + '\n', 0o600);
  };
  const flushRescrubMeta = function () {
    if (!pendingRescrub.size || !meta) return true;
    const foldedLegacyVec = isLegacy && dirty;
    if (foldedLegacyVec) {
      meta.embedding = {
        space: space.hash,
        model: space.model,
        host: space.host,
        remote: space.remote,
        url: space.url,
        dims: space.dims || 0,
        dtype: 'f16',
      };
    }
    const ok = writeMeta(rctx, meta, {
      checkpoint: true,
      baseline: rawBaseline,
      shard: shard,
      metaLockTimeoutMs: opts.metaLockTimeoutMs,
      metaWriter: opts.metaWriter,
    });
    if (!ok) return false;
    metaSig = sigOf();
    refreshBaselineFromMeta(meta);
    pendingRescrub.clear();
    rescrubSinceFlush = 0;
    if (foldedLegacyVec) {
      fs.rmSync(journalFile, { force: true });
      journal.clear();
      dirty = false;
      lastCommit = clock();
      report.commits = (report.commits || 0) + 1;
    }
    if (opts.onCheckpoint) opts.onCheckpoint();
    lastMetaFlush = clock();
    return true;
  };
  const commit = function () {
    if ((!dirty && !pendingRescrub.size) || !meta) return true;
    const hadMeta = pendingRescrub.size > 0;
    const hadVec = dirty;
    if (isLegacy) {
      if (hadVec) {
        meta.embedding = {
          space: space.hash,
          model: space.model,
          host: space.host,
          remote: space.remote,
          url: space.url,
          dims: space.dims || 0,
          dtype: 'f16',
        };
      }
      if (
        !writeMeta(rctx, meta, {
          checkpoint: true,
          baseline: rawBaseline,
          shard: shard,
          metaLockTimeoutMs: opts.metaLockTimeoutMs,
          metaWriter: opts.metaWriter,
        })
      ) {
        return false;
      }
      metaSig = sigOf();
      refreshBaselineFromMeta(meta);
      if (hadMeta) {
        pendingRescrub.clear();
        rescrubSinceFlush = 0;
        lastMetaFlush = clock();
      }
    } else {
      if (hadMeta && !flushRescrubMeta()) return false;
      if (hadVec) {
        const ok = writeSpaceVec(rctx, space.hash, Object.assign({}, space, { dtype: 'f16' }), journal, {
          timeoutMs: opts.metaLockTimeoutMs,
        });
        if (!ok) return false;
      }
    }
    if (hadVec) {
      fs.rmSync(journalFile, { force: true });
      journal.clear();
      dirty = false;
      lastCommit = clock();
      report.commits = (report.commits || 0) + 1;
    }
    return true;
  };
  // The end of a slice: progress to the journal (and every RAW_EMBED_COMMIT_MS, or at the end, into meta/vec.json),
  // plus any batched patternVersion/rescrub metadata updates on the FAB-3657 checkpoint cadence,
  // then the raw build lock is let go.
  const letGo = function (final) {
    if (!rlock) return;
    try {
      saveJournal();
      const vecDue = dirty && (final || clock() - lastCommit >= RAW_EMBED_COMMIT_MS);
      const metaDue =
        pendingRescrub.size > 0 && (final || rescrubSinceFlush >= ckSources || clock() - lastMetaFlush >= ckMs);
      if (vecDue) {
        if (!commit()) {
          report.error =
            report.error ||
            (isLegacy ? 'raw meta.json' : 'raw space vec.json') +
              ' write skipped (lock busy); progress kept in the journal';
        }
      } else if (metaDue) {
        if (!flushRescrubMeta()) {
          report.error = report.error || 'raw meta.json write skipped (lock busy)';
        }
      }
    } finally {
      if (shard) releaseRawShardSliceLock(rctx, shard, rlock);
      else releaseRawLock(rctx, rlock);
      rlock = null;
    }
  };
  const setVec = function (id, vec) {
    if (isLegacy) {
      const s = meta.sources[id];
      if (vec) s.vec = vec;
      else delete s.vec;
    } else if (spaceRows) {
      if (vec) spaceRows[id] = vec;
      else delete spaceRows[id];
    }
    journal.set(id, vec);
    dirty = true;
  };
  // One row's state for this slice: re-scrubs older PATTERN_VERSION rows in memory/chunk files first,
  // batching meta.json writes on the checkpoint cadence, then checks vectors against disk.
  const rowState = function (id) {
    const s = meta.sources[id];
    if (s && (s.patternVersion || 0) < _secretscan.PATTERN_VERSION) {
      const baselineSig =
        rawBaseline && rawBaseline.has(id)
          ? rawBaseline.get(id)
          : String(s.hash || '') + ':' + String(s.chunkBytes || 0);
      const rs = rescrubRawRowInPlace(rctx, id, s);
      if (rs && rs.ok) {
        if (!pendingRescrub.size) lastMetaFlush = clock();
        pendingRescrub.set(id, { baselineSig: baselineSig, info: rs.info });
        rescrubSinceFlush++;
        report.rescrubbedRows = (report.rescrubbedRows || 0) + 1;
        if (rs.fileMasked > 0) {
          journal.delete(id);
          if (!journal.size) {
            try {
              fs.rmSync(journalFile, { force: true });
            } catch {
              /* best-effort */
            }
            dirty = false;
          }
          if (!isLegacy && spaceRows) delete spaceRows[id];
          report.rescrubbedSecrets = (report.rescrubbedSecrets || 0) + rs.fileMasked;
          for (const left of rs.leftOnDisk) {
            (report.warnings = report.warnings || []).push({
              app: 'rescrub',
              path: left.file,
              error: leftOnDiskText(left, 're-masked conversations'),
            });
          }
        }
        if (rescrubSinceFlush >= ckSources || clock() - lastMetaFlush >= ckMs) {
          if (!flushRescrubMeta()) {
            rescrubSinceFlush = 0;
            lastMetaFlush = clock();
          }
        }
      }
    }
    const xf = isLegacy ? rawVectorPath(rctx, id) : spaceVectorPath(rctx, space.hash, id, 'f16');
    const curVec = isLegacy ? s.vec : spaceRows && spaceRows[id];
    let v =
      curVec &&
      (isLegacy
        ? curVec.dtype === 'f16' && curVec.space === space.hash
        : !curVec.space || curVec.space === space.hash) &&
      curVec.dim
        ? curVec
        : null;
    if (v) {
      const want = v.dim * (v.count || 0) * 2;
      const size = fileSize(xf);
      if (size < want || (v.count || 0) > (s.chunks || 0) || !(v.off >= 0) || v.off > (s.chunkBytes || 0)) v = null;
      else if (size > want) fs.truncateSync(xf, want);
    }
    if (!v) {
      fs.rmSync(xf, { force: true });
      if (curVec) setVec(id, null);
    }
    const count = v ? v.count || 0 : 0;
    const off = v ? v.off || 0 : 0;
    return { id: id, s: s, file: xf, dim: v ? v.dim : 0, count: count, off: off, readCount: count, readOff: off };
  };
  const takeLock = async function () {
    while (!stopping()) {
      const l = shard ? acquireRawShardSliceLock(rctx, shard) : acquireRawLock(rctx, { purpose: 'embed-raw' });
      if (l) {
        const sig = sigOf();
        if (!meta || sig !== metaSig) {
          // First slice, or the raw build wrote meta.json since: read it again, this run's progress on top.
          meta = readMeta(rctx);
          metaSig = sig;
          if (!meta) {
            if (shard) releaseRawShardSliceLock(rctx, shard, l);
            else releaseRawLock(rctx, l);
            throw new Error('the raw layer meta.json is gone');
          }
          refreshBaselineFromMeta(meta);
          if (pendingRescrub.size) {
            for (const [pid, pend] of Array.from(pendingRescrub.entries())) {
              const s = meta.sources[pid];
              if (!s) {
                pendingRescrub.delete(pid);
                continue;
              }
              const diskSig = String(s.hash || '') + ':' + String(s.chunkBytes || 0);
              if (diskSig === pend.baselineSig) applyRawRowRescrubMeta(s, pend.info, null, pid);
              else pendingRescrub.delete(pid);
            }
          }
          if (isLegacy) {
            journal.forEach((v, id) => {
              const s = meta.sources[id];
              if (!s) return;
              if (v) s.vec = v;
              else delete s.vec;
            });
          } else {
            const spDoc = readSpaceVec(rctx, space.hash);
            spaceRows = Object.assign(Object.create(null), (spDoc && spDoc.rows) || {});
            journal.forEach((v, id) => {
              if (!meta.sources[id]) return;
              if (v) spaceRows[id] = v;
              else delete spaceRows[id];
            });
          }
          if (journal.size) dirty = true;
        }
        rlock = l;
        sliceStart = clock();
        queue = [];
        qi = 0;
        total = 0;
        done = 0;
        for (const id of Object.keys(meta.sources)) {
          if (shard && !sourceInShard(id, shard)) continue;
          const s = meta.sources[id];
          const n = s && s.chunks ? s.chunks : 0;
          if (!n) continue;
          total += n;
          const v = isLegacy ? s.vec : spaceRows && spaceRows[id];
          const have =
            v && (!isLegacy || v.dtype === 'f16') && (!v.space || v.space === space.hash)
              ? Math.min(n, v.count || 0)
              : 0;
          done += have;
          const needsRescrub = (s.patternVersion || 0) < _secretscan.PATTERN_VERSION;
          if ((have < n || needsRescrub) && !skipped.has(id)) queue.push(id);
        }
        writeEmbedLock(
          rctx,
          {
            pid: process.pid,
            startedAt: new Date(startedAt).toISOString(),
            purpose: 'embed-raw',
            model: space.model,
            space: space.hash,
            shard: shard ? { k: shard.k, n: shard.n } : null,
            duty: duty,
            token: runLock.token,
            done: done,
            total: total,
          },
          shard,
        );
        lastLockMs = clock();
        return true;
      }
      report.lockWaits = (report.lockWaits || 0) + 1;
      await nap(lockRetryMs);
    }
    return false;
  };
  let cur = null;
  // Rows whose chunk file could not be read, does not line up, or had a chunk refused for remote embedding.
  const skipped = new Set();
  let misalignedSkipped = 0;
  let refusedChunks = 0;
  const embedInOpts = {
    ctx: ctx,
    embedMaskPii: opts.embedMaskPii,
    embedPiiCategories: opts.embedPiiCategories,
    piiCustom: opts.piiCustom,
    residualCheck: opts.residualCheck,
  };
  const fastSpace = embedUrl ? Object.assign({}, space, { url: embedUrl, remote: !isLoopback(embedUrl) }) : null;
  const link = makeEmbedLink({
    embedUrl: embedUrl,
    spaceUrl: space.url,
    fallback: !!opts.embedUrlFallback,
    batchSize: batchSize,
    clock: clock,
    check: (texts) => verifySameSpace(texts, space, Object.assign({}, opts, { embedUrl: embedUrl })),
    onFallback: function (info) {
      recordAneFallback(ctx, Object.assign({ shard: shard, layer: 'raw' }, info), opts);
      const f = { reason: info.cause, detail: info.detail, phase: info.phase };
      report.fallback = Object.assign(f, { n: info.n, median: info.median, min: info.min });
    },
    log: guard.log,
  });
  // The endpoint of the next request, as a space: text for a remote one is masked and checked first.
  const targetSpaceNow = () => (link.url ? fastSpace : space);
  const sampleSpace = embedUrl ? Object.assign({}, space, { remote: space.remote || !isLoopback(embedUrl) }) : space;
  // Taken from the chunk files, not embedded yet: what is left of a batch that went out in smaller requests.
  let leftItems = [];
  // The next batch: chunks in row order, a batch may span rows.
  const nextBatch = function (want) {
    const items = [];
    const activeTargetSpace = targetSpaceNow();
    while (items.length < want) {
      if (!cur) {
        if (qi >= queue.length) break;
        cur = rowState(queue[qi++]);
      }
      if (cur.readCount >= (cur.s.chunks || 0)) {
        cur = null;
        continue;
      }
      const got = readRawChunks(chunkPath(rctx, cur.id), cur.readOff, cur.s.chunkBytes || 0, want - items.length);
      if (!got || !got.length) {
        report.errors = (report.errors || 0) + 1;
        misalignedSkipped++;
        skipped.add(cur.id);
        cur = null;
        continue;
      }
      let misaligned = false;
      let refused = false;
      for (const g of got) {
        if (!g.c || g.c.n !== cur.readCount || typeof g.c.text !== 'string') {
          misaligned = true;
          break;
        }
        const prep = prepareEmbedInput(g.c.text, activeTargetSpace, embedInOpts);
        if (activeTargetSpace.remote && !prep.clean) {
          addRefusedCounts(report.embedRefused, prep.residual);
          refusedChunks++;
          skipped.add(cur.id);
          cur = null;
          refused = true;
          break;
        }
        items.push({ st: cur, text: g.c.text, end: g.end });
        cur.readCount++;
        cur.readOff = g.end;
      }
      if (misaligned) {
        // The chunk file does not line up with its row (a torn or foreign file): leave the row for the raw build
        // to repair; the items already taken from it are still embedded.
        report.errors = (report.errors || 0) + 1;
        pushCapped(
          (report.errorList = report.errorList || []),
          { id: cur.id, error: 'chunk file misaligned' },
          report,
          'errorsDropped',
        );
        misalignedSkipped++;
        skipped.add(cur.id);
        cur = null;
      } else if (refused && items.length > 0) {
        break;
      }
    }
    return items;
  };
  const append = function (items, vecs) {
    let i = 0;
    while (i < items.length) {
      const st = items[i].st;
      const bufs = [];
      let j = i;
      for (; j < items.length && items[j].st === st; j++) {
        const v = vecs[j];
        if (!st.dim) st.dim = v.length;
        else if (v.length !== st.dim)
          throw new Error('embedding dimension changed mid-build (' + v.length + ' vs ' + st.dim + ')');
        // As the float32 writer does: a value that is not a number is stored as 0.
        bufs.push(encodeF16(v.map((x) => Number(x) || 0)));
      }
      privateDir(path.dirname(st.file));
      fs.appendFileSync(st.file, Buffer.concat(bufs), { mode: 0o600 });
      st.count += j - i;
      st.off = items[j - 1].end;
      const vecRec = {
        space: space.hash,
        dim: st.dim,
        count: st.count,
        off: st.off,
        model: space.model,
        host: space.host,
        remote: space.remote,
        dtype: 'f16',
      };
      if (!isLegacy) vecRec.at = new Date().toISOString();
      setVec(st.id, vecRec);
      i = j;
    }
  };
  try {
    const early = pacer.startupStop();
    if (early) throw new GuardStop(early);
    for (;;) {
      if (rawEmbedPaused(ctx, holdFiles)) {
        report.stopped = pausedStop();
        break;
      }
      guard.assertOk();
      if (report.embeddedChunks >= maxChunks) {
        report.stopped = {
          reason: 'limit',
          message: 'stopped after ' + report.embeddedChunks + ' chunks (--max-chunks)',
        };
        break;
      }
      if (!rlock) {
        // Before the lock is taken: two slow endpoints must not keep the raw build waiting.
        if (await link.recheck()) report.fastPathResumed = link.resumed;
        if (clock() - lastMainCheck >= RAW_EMBED_MAIN_CHECK_MS) {
          lastMainCheck = clock();
          const w = mainFirst();
          if (w) {
            report.waiting = w;
            report.stopped = { reason: 'main-first', message: w.message };
            break;
          }
        }
        if (!(await takeLock())) continue;
        cur = null;
        leftItems = []; // the queue starts again at the first chunk without a vector
        if (!sameSpaceChecked && queue.length > 0) {
          const sampleTexts = [];
          for (let qi0 = 0; qi0 < queue.length && sampleTexts.length < SAME_SPACE_SAMPLE_MAX; qi0++) {
            const sid = queue[qi0];
            const s = meta.sources[sid];
            const xf = isLegacy ? rawVectorPath(rctx, sid) : spaceVectorPath(rctx, space.hash, sid, 'f16');
            const curVec = isLegacy ? s.vec : spaceRows && spaceRows[sid];
            const validVec =
              curVec &&
              (isLegacy
                ? curVec.dtype === 'f16' && curVec.space === space.hash
                : !curVec.space || curVec.space === space.hash) &&
              curVec.dim &&
              fileSize(xf) >= curVec.dim * (curVec.count || 0) * 2 &&
              (curVec.count || 0) <= (s.chunks || 0) &&
              curVec.off >= 0 &&
              curVec.off <= (s.chunkBytes || 0);
            const startOff = validVec && (curVec.off || 0) < (s.chunkBytes || 0) ? curVec.off || 0 : 0;
            const got = readRawChunks(
              chunkPath(rctx, sid),
              startOff,
              s.chunkBytes || 0,
              SAME_SPACE_SAMPLE_MAX - sampleTexts.length,
            );
            if (got && got.length) {
              for (const g of got) {
                if (g && g.c && typeof g.c.text === 'string' && g.c.text) {
                  const prep = prepareEmbedInput(g.c.text, sampleSpace, embedInOpts);
                  if (sampleSpace.remote && !prep.clean) continue;
                  if (prep.text) sampleTexts.push(prep.text.slice(0, EMBED_MAX_CHARS));
                }
              }
            }
          }
          const go = await link.start(sampleTexts);
          report.sameSpaceCheck = link.lastCheck;
          if (!go) {
            report.ok = false;
            report.error = link.lastCheck.error;
            break;
          }
          sameSpaceChecked = true;
        }
      }
      const items = leftItems.length ? leftItems : nextBatch(Math.min(batchSize, maxChunks - report.embeddedChunks));
      if (!items.length) {
        report.complete = skipped.size === 0;
        if (misalignedSkipped) report.skippedSources = misalignedSkipped;
        break;
      }
      await pacer.beforeBatch();
      if (rawEmbedPaused(ctx, holdFiles)) {
        report.stopped = pausedStop();
        break;
      }
      guard.step('embed-raw', done, total);
      const embedBatchVia = async function (targetSpace) {
        const sendItems = [];
        const texts = [];
        const refusedRows = new Set();
        for (const it of items) {
          if (refusedRows.has(it.st.id)) continue;
          const prep = prepareEmbedInput(it.text, targetSpace, embedInOpts);
          if (targetSpace.remote && !prep.clean) {
            addRefusedCounts(report.embedRefused, prep.residual);
            refusedChunks++;
            skipped.add(it.st.id);
            refusedRows.add(it.st.id);
            if (cur && cur.id === it.st.id) cur = null;
            continue;
          }
          sendItems.push(it);
          texts.push(prep.text.slice(0, EMBED_MAX_CHARS));
        }
        if (!sendItems.length) return { items: [], left: [], vecs: [], work: 0 };
        const w0 = clock();
        let res = null;
        let lastErr = null;
        const rawEmbedOpts = {
          url: targetSpace.url,
          model: space.model,
          post: opts.post,
          timeoutMs: opts.timeoutMs,
        };
        if (space.dims > 0) rawEmbedOpts.dimensions = space.dims;
        try {
          res = await _embed.embedSome(texts, rawEmbedOpts, link.size(), { sleep: nap });
        } catch (e) {
          lastErr = e;
        }
        const work = Math.max(0, clock() - w0);
        report.requests++;
        report.workMs += work;
        if (lastErr) throw lastErr;
        const vecs = res.vectors;
        if (!Array.isArray(vecs) || vecs.length !== res.count)
          throw new Error(
            'embedding endpoint returned ' + (vecs ? vecs.length : 0) + ' vectors for ' + res.count + ' inputs',
          );
        vecs.forEach((v) => {
          if (!Array.isArray(v) || !v.length) throw new Error('embedding endpoint returned an empty vector');
        });
        return { items: sendItems.slice(0, res.count), left: sendItems.slice(res.count), vecs: vecs, work: work };
      };
      let batchResult;
      try {
        batchResult = await embedBatchVia(targetSpaceNow());
      } catch (e) {
        if (!link.failed(e)) throw e;
        batchResult = await embedBatchVia(targetSpaceNow());
      }
      leftItems = batchResult.left;
      const sentItems = batchResult.items;
      const got = batchResult.vecs;
      const work = batchResult.work;
      if (sentItems.length) {
        append(sentItems, got);
        report.embeddedChunks += sentItems.length;
        sentItems.forEach((it) => (report.embeddedChars += it.text.length));
        done += sentItems.length;
      }
      if (clock() - lastLockMs >= EMBED_LOCK_REFRESH_MS) {
        writeEmbedLock(
          rctx,
          {
            pid: process.pid,
            startedAt: new Date(startedAt).toISOString(),
            purpose: 'embed-raw',
            model: space.model,
            space: space.hash,
            shard: shard ? { k: shard.k, n: shard.n } : null,
            duty: duty,
            token: runLock.token,
            done: done,
            total: total,
          },
          shard,
        );
        lastLockMs = clock();
      }
      if (opts.onProgress) opts.onProgress({ phase: 'embed-raw', done: done, total: total });
      // The duty share: asleep (100 - duty) / duty times the work, never shorter than the fixed pause.
      const rest = Math.max(pauseMs, Math.round((work * (100 - duty)) / duty));
      if ((shard && rawBuildLockState(rctx).exclusive) || clock() - sliceStart >= RAW_EMBED_SLICE_MS) {
        letGo(false);
        await nap(Math.max(rest, RAW_EMBED_YIELD_GAP_MS));
      } else {
        await nap(rest);
      }
    }
  } catch (e) {
    if (e instanceof GuardStop) report.stopped = e.stop;
    else {
      report.ok = false;
      report.error = (e && e.message) || String(e);
    }
  } finally {
    if (link.outcome) recordEmbedUrlStats(ctx, link, opts);
    try {
      letGo(true);
    } finally {
      guard.end();
      releaseEmbedLock(rctx, runLock.token, shard);
    }
  }
  const st = rawStatus(ctx, space);
  if (st) {
    report.vectorChunks = st.embedding.vectorChunks;
    report.chunks = st.embedding.chunks;
    report.remainingChunks = st.embedding.pendingChunks;
  }
  if (report.stopped && report.stopped.reason === 'paused') report.paused = true;
  return end(
    report.complete
      ? 'raw layer fully embedded'
      : report.skippedSources
        ? report.skippedSources +
          ' conversation(s) skipped: their raw chunk file is unreadable or out of line (the raw build repairs it)'
        : refusedChunks
          ? refusedChunks + ' raw chunk(s) refused for remote embedding (dirty after masking)'
          : report.stopped
            ? report.stopped.message
            : report.error
              ? 'raw embedding failed: ' + report.error
              : null,
  );
}

// ---- catalog / status ----------------------------------------------------------------------

// Does this row belong to the asked-for account? The account is the keyflip account name
// (a Claude profile, a Kiro slug, a ChatGPT/Codex slug) — case-insensitive, because these
// names are typed by hand. A row with no account (a tool keyflip does not manage accounts
// for) never matches: it is not "the account you asked for", it is "unknown".
function matchesAccount(row, wanted) {
  const have = String((row && row.account) || '').toLowerCase();
  const want = String(wanted || '').toLowerCase();
  if (!want) return true;
  return !!have && have === want;
}

function matchesApps(row, apps) {
  if (!apps || !apps.length) return true;
  if (apps.indexOf(row.app) !== -1) return true;
  if (row.surface === 'subagent') {
    return apps.indexOf(row.app + '-subagent') !== -1 || apps.indexOf(row.app + ' (subagent)') !== -1;
  }
  return false;
}

// Metadata rows for every conversation. When the index exists this is a manifest read (no
// transcript parsing); otherwise it falls back to a full discovery pass. Both branches return
// the same row shape so callers (CLI, MCP) never branch on which source produced it.
// `sourceGoneAt` is keyflip's own bookkeeping: it never leaves the index as a label.
function stripInternal(row) {
  if (!row || !row.sourceGoneAt) return row;
  const c = Object.assign({}, row);
  delete c.sourceGoneAt;
  return c;
}

function catalog(ctx, opts) {
  opts = opts || {};
  const meta = readMeta(ctx);
  const forgotten = forgottenKeysOf(ctx);
  if (meta && !opts.refresh) {
    const rows = Object.keys(meta.sources)
      .filter((id) => !isForgotten(id, forgotten))
      .map((id) => meta.sources[id])
      .map(stripInternal)
      // For a remote client: the title of an older row can be the first line of an output. See CHUNK_SCHEME.
      .map((s) => (opts.noTools ? Object.assign({}, s, { title: titleFor(s, { maskText: true }) }) : s))
      .filter((s) => !(opts.excludeSubagents && s.surface === 'subagent'))
      .filter((s) => matchesApps(s, opts.apps))
      .filter((s) => !opts.sinceMs || Date.parse(s.updatedAt || '') >= opts.sinceMs)
      .filter(
        (s) =>
          !opts.cwd ||
          String(s.cwd || '')
            .toLowerCase()
            .indexOf(String(opts.cwd).toLowerCase()) !== -1,
      )
      .filter(
        (s) =>
          !opts.q ||
          String(s.title || '')
            .toLowerCase()
            .indexOf(String(opts.q).toLowerCase()) !== -1,
      )
      .filter((s) => !opts.account || matchesAccount(s, opts.account))
      .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
    return { indexed: true, builtAt: meta.builtAt, conversations: rows, stats: meta.stats, errors: [] };
  }
  const r = conversations.list(ctx, opts);
  // The fallback branch has no manifest, so the account is resolved here — the same
  // attributor the build uses, so both paths answer identically.
  const accounts = _convaccounts.attributor(ctx);
  const listed = r.conversations
    .map((c) =>
      Object.assign(
        {},
        c,
        {
          path: c.source && c.source.path,
          mtimeMs: c.source && c.source.mtimeMs,
          size: c.source && c.source.size,
        },
        c.source && c.source.subId ? { subId: c.source.subId } : {},
      ),
    )
    .map((s) =>
      Object.assign(
        {},
        s,
        accounts.fields(s),
        opts.noTools ? { title: titleFor(Object.assign({ chunkScheme: CHUNK_SCHEME }, s), { maskText: true }) } : {},
      ),
    );
  const rows = _convforget
    .withoutForgotten(ctx, forgotten, listed, (s) => s.id, meta)
    .map((s) =>
      isForgotten(s.id, forgotten)
        ? Object.assign({}, s, { id: _convforget.secondId(s.id, conversations.sourceKey(s)) })
        : s,
    )
    .filter((s) => !opts.sinceMs || Date.parse(s.updatedAt || '') >= opts.sinceMs)
    .filter(
      (s) =>
        !opts.cwd ||
        String(s.cwd || '')
          .toLowerCase()
          .indexOf(String(opts.cwd).toLowerCase()) !== -1,
    )
    .filter(
      (s) =>
        !opts.q ||
        String(s.title || '')
          .toLowerCase()
          .indexOf(String(opts.q).toLowerCase()) !== -1,
    )
    .filter((s) => !opts.account || matchesAccount(s, opts.account));
  return { indexed: false, builtAt: null, conversations: rows, stats: null, errors: r.errors };
}

function rescrubStatePath(ctx) {
  return path.join(dirOf(ctx), 'rescrub-state.json');
}

function readRescrubState(ctx) {
  try {
    const raw = JSON.parse(fs.readFileSync(rescrubStatePath(ctx), 'utf8'));
    if (raw && typeof raw === 'object') return raw;
  } catch {
    /* no rescrub state */
  }
  return null;
}

function clearVocabMemo(ctx) {
  const prefix = dirOf(ctx) + '\0';
  for (const k of Array.from(vocabMemo.keys())) {
    if (k.startsWith(prefix)) vocabMemo.delete(k);
  }
}

function rescrubChunkList(chunks) {
  let fileMasked = 0;
  let fileChunksChanged = 0;
  const fileByLabel = Object.create(null);
  for (const c of chunks) {
    const res = maskMainSecrets(c.text);
    if (res.count > 0 && res.text !== c.text) {
      c.text = res.text;
      if (c.tr) c.tr = [[0, res.text.length]]; // nothing says any more where they are
      c.h = hashText(res.text);
      c.len = _bm25.tokenize(res.text).length;
      fileMasked += res.count;
      fileChunksChanged++;
      for (const lbl of Object.keys(res.byLabel)) {
        fileByLabel[lbl] = (fileByLabel[lbl] || 0) + res.byLabel[lbl];
      }
    }
  }
  return { fileMasked: fileMasked, fileChunksChanged: fileChunksChanged, fileByLabel: fileByLabel };
}

function applyRawRowRescrubMeta(diskRow, info, rawJournals, id) {
  diskRow.patternVersion = _secretscan.PATTERN_VERSION;
  if (diskRow.title) diskRow.title = maskMainSecrets(diskRow.title).text;
  if (diskRow.remoteTitle) diskRow.remoteTitle = maskMainSecrets(diskRow.remoteTitle).text;
  if (info.fileMasked > 0) {
    diskRow.chunks = info.newChunkCount;
    diskRow.chunkBytes = info.newChunkBytes;
    diskRow.tokBytes = info.newTokBytes;
    diskRow.bytes = info.newChunkBytes;
    diskRow.hash = 'raw:' + info.newChunkCount + ':' + info.newChunkBytes;
    diskRow.redacted = (diskRow.redacted || 0) + info.fileMasked;
    delete diskRow.vec;
    if (Array.isArray(rawJournals)) {
      for (const rj of rawJournals) {
        if (rj.data && rj.data.rows && Object.prototype.hasOwnProperty.call(rj.data.rows, id)) {
          delete rj.data.rows[id];
          rj.dirty = true;
        }
      }
    }
  }
}

function rescrubRawRowInPlace(rctx, id, row) {
  const cFile = chunkPath(rctx, id);
  const chunks = readChunks(cFile);
  const scan = rescrubChunkList(chunks);
  const fileMasked = scan.fileMasked;
  let newChunkBytes = 0;
  let newTokBytes = 0;
  let left = [];
  if (fileMasked > 0) {
    const newBody = chunks.map((c) => JSON.stringify(c)).join('\n') + '\n';
    newChunkBytes = Buffer.byteLength(newBody);
    const tokFiles = encodeTokenFiles(chunks);
    newTokBytes = tokFiles.tok.length;
    fs.mkdirSync(tokensDir(rctx), { recursive: true, mode: 0o700 });
    _fsutil.atomicWrite(cFile, newBody, 0o600);
    _fsutil.atomicWrite(tokenPath(rctx, id), tokFiles.tok, 0o600);
    _fsutil.atomicWrite(vocPath(rctx, id), tokFiles.voc, 0o600);
    try {
      fs.rmSync(rawVectorPath(rctx, id), { force: true });
    } catch {
      /* best-effort */
    }
    left = dropSourcesVectorsAllSpaces(rctx, [id]);
    try {
      fs.rmSync(vocabCachePath(rctx), { force: true });
    } catch {
      /* best-effort */
    }
    clearVocabMemo(rctx);
  }
  const info = {
    fileMasked: fileMasked,
    newChunkCount: chunks.length,
    newChunkBytes: newChunkBytes,
    newTokBytes: newTokBytes,
  };
  if (row) applyRawRowRescrubMeta(row, info, null, id);
  return {
    ok: true,
    row: row || null,
    info: info,
    fileMasked: fileMasked,
    fileChunksChanged: scan.fileChunksChanged,
    leftOnDisk: left,
  };
}

const RESCRUB_BATCH_FILES = 200;
const RESCRUB_BATCH_MS = 60 * 1000;
const RESCRUB_BATCH_MAX_BYTES = 256 * 1024 * 1024;

// Re-mask already-indexed main and raw chunk files using the current secret patterns.
// Holds the main build lock; collects changed files in memory and flushes in batches under
// meta.lock (every 200 files, 60 s, or 256 MB) so chunk files, sidecars, vector drops, and
// meta.json updates commit together without rewriting meta.json per file.
async function rescrub(ctx, opts) {
  opts = opts || {};
  const dryRun = !!opts.dryRun;
  const clock = typeof opts.clock === 'function' ? opts.clock : Date.now;
  const batchFiles = opts.batchFiles > 0 ? Math.floor(opts.batchFiles) : RESCRUB_BATCH_FILES;
  const batchMs =
    opts.batchMs != null && Number.isFinite(Number(opts.batchMs)) && Number(opts.batchMs) >= 0
      ? Number(opts.batchMs)
      : RESCRUB_BATCH_MS;
  const batchMaxBytes = opts.batchMaxBytes > 0 ? Math.floor(opts.batchMaxBytes) : RESCRUB_BATCH_MAX_BYTES;
  const metaWriter = typeof opts.metaWriter === 'function' ? opts.metaWriter : null;
  let buildLock = acquireBuildLock(ctx);
  for (let i = 0; i < 30 && !buildLock.acquired && buildLock.holder && buildLock.holder.pid === process.ppid; i++) {
    await new Promise(function (r) {
      setTimeout(r, 500);
    });
    buildLock = acquireBuildLock(ctx);
  }
  const makeLayerReport = () => ({
    filesScanned: 0,
    filesChanged: 0,
    chunksChanged: 0,
    valuesMasked: 0,
    vectorsDropped: 0,
  });
  const report = {
    ok: true,
    rescrub: true,
    dryRun: dryRun,
    filesScanned: 0,
    filesChanged: 0,
    chunksChanged: 0,
    valuesMasked: 0,
    byLabel: {},
    vectorsDropped: 0,
    layers: {
      main: makeLayerReport(),
      raw: makeLayerReport(),
    },
    stopped: null,
    errors: [],
  };
  if (buildLock.error) throw notWritable(buildLock.error);
  if (!buildLock.acquired) {
    const holder = buildLock.holder || {};
    const holderPid = holder.pid || '?';
    report.busy = true;
    report.busyPid = holder.pid || null;
    report.busyStartedAt = holder.startedAt || null;
    report.message = 'another conv index run is in progress (pid ' + holderPid + '); this one did nothing';
    return report;
  }
  const box = {};
  let onSignal = null;
  if (opts.stopOnSignal) {
    onSignal = function (sig) {
      if (box.signalled) process.exit(sig === 'SIGINT' ? 130 : 143);
      box.signalled = sig;
    };
    process.on('SIGTERM', onSignal);
    process.on('SIGINT', onSignal);
    opts = Object.assign({}, opts, {
      signalled: function () {
        return box.signalled || null;
      },
    });
  }
  const guard = makeRunGuard(Object.assign({}, opts, { log: typeof opts.log === 'function' ? opts.log : null }));
  box.guard = guard;
  guard.start();

  const addLabel = (lbl, n) => {
    report.byLabel[lbl] = (report.byLabel[lbl] || 0) + n;
  };

  async function rescrubLayer(layerCtx, isRaw) {
    const cDir = chunksDir(layerCtx);
    if (!fs.existsSync(cDir)) return;
    const layerReport = isRaw ? report.layers.raw : report.layers.main;
    let names;
    try {
      names = fs
        .readdirSync(cDir)
        .filter((f) => f.endsWith('.jsonl'))
        .sort();
    } catch {
      return;
    }
    if (!names.length) return;
    let rlock = null;
    if (isRaw && !dryRun) {
      rlock = acquireRawLock(layerCtx, { waitEmbedMs: RAW_EMBED_YIELD_MS });
      if (!rlock) {
        report.ok = false;
        report.errors.push({ layer: 'raw', error: 'another raw build or embedding is running' });
        return;
      }
    }
    try {
      const meta = readMeta(layerCtx);
      const idByStem = new Map();
      if (meta && meta.sources) {
        for (const id of Object.keys(meta.sources)) {
          idByStem.set(keyOf(id), id);
        }
      }
      const journal = isRaw ? readRawJournal(layerCtx) : null;
      let pending = [];
      let pendingBytes = 0;
      let batchStartedAt = 0;

      function flushBatch() {
        if (dryRun || pending.length === 0) {
          pending = [];
          pendingBytes = 0;
          batchStartedAt = 0;
          return true;
        }
        const batch = pending;
        pending = [];
        pendingBytes = 0;
        batchStartedAt = 0;
        const lockRes = withMetaLock(layerCtx, { timeoutMs: opts.metaLockTimeoutMs }, function (refreshMetaLock) {
          const anyFileMasked = batch.some((it) => it.fileMasked > 0);
          if (anyFileMasked) {
            fs.mkdirSync(tokensDir(layerCtx), { recursive: true, mode: 0o700 });
          }
          const maskedIds = [];
          for (let bi = 0; bi < batch.length; bi++) {
            if (bi > 0 && bi % 50 === 0) refreshMetaLock();
            const item = batch[bi];
            if (item.fileMasked > 0 && item.newBody != null && item.tokFiles) {
              _fsutil.atomicWrite(item.filePath, item.newBody, 0o600);
              _fsutil.atomicWrite(item.tokFile, item.tokFiles.tok, 0o600);
              _fsutil.atomicWrite(item.vocFile, item.tokFiles.voc, 0o600);
              try {
                fs.rmSync(item.vecFile, { force: true });
              } catch {
                /* best-effort */
              }
              maskedIds.push(item.id);
            }
          }
          // Vectors of the re-masked text in every other space store (FAB-3634) go too: they embed the old text.
          for (const left of dropSourcesVectorsAllSpaces(layerCtx, maskedIds)) {
            report.ok = false;
            report.errors.push({
              layer: isRaw ? 'raw' : 'main',
              path: left.file,
              error: leftOnDiskText(left, 're-masked conversations'),
            });
          }
          const diskMeta = readMeta(layerCtx);
          const rawJournals = [];
          if (isRaw) {
            for (const jfPath of listRawJournalPaths(layerCtx)) {
              if (!fs.existsSync(jfPath)) continue;
              try {
                const parsed = JSON.parse(fs.readFileSync(jfPath, 'utf8'));
                if (parsed) rawJournals.push({ file: jfPath, data: parsed, dirty: false });
              } catch {
                /* ignore torn journal */
              }
            }
          }
          let metaDirty = false;
          if (diskMeta && diskMeta.sources) {
            for (const item of batch) {
              if (!item.id || !diskMeta.sources[item.id]) continue;
              const diskRow = diskMeta.sources[item.id];
              if (!isRaw) {
                if (diskRow.title) diskRow.title = maskMainSecrets(diskRow.title).text;
                if (diskRow.remoteTitle) diskRow.remoteTitle = maskMainSecrets(diskRow.remoteTitle).text;
                if (item.fileMasked > 0) {
                  diskRow.chunks = item.newChunkCount;
                  diskRow.chunkBytes = item.newChunkBytes;
                  diskRow.chunkHashes = item.newChunkHashes;
                  diskRow.vec = null;
                  delete diskRow.oldVec;
                }
              } else {
                applyRawRowRescrubMeta(diskRow, item, rawJournals, item.id);
              }
              metaDirty = true;
            }
          }
          if (isRaw) {
            for (const rj of rawJournals) {
              if (!rj.dirty) continue;
              try {
                if (Object.keys(rj.data.rows).length)
                  _fsutil.atomicWrite(rj.file, JSON.stringify(rj.data) + '\n', 0o600);
                else fs.rmSync(rj.file, { force: true });
              } catch {
                /* best-effort */
              }
            }
          }
          if (diskMeta && metaDirty) {
            diskMeta.stats = countStats(diskMeta.sources);
            const doWrite = () => writeMetaFile(layerCtx, diskMeta);
            if (metaWriter) metaWriter(metaPath(layerCtx), diskMeta, doWrite);
            else doWrite();
          }
          try {
            fs.rmSync(vocabCachePath(layerCtx), { force: true });
          } catch {
            /* best-effort */
          }
          return { anyFileMasked: anyFileMasked };
        });
        if (!lockRes.acquired) {
          report.ok = false;
          report.errors.push({
            layer: isRaw ? 'raw' : 'main',
            error: 'meta.json write skipped (meta.lock busy)',
            count: batch.length,
          });
          return false;
        }
        if (lockRes.value && lockRes.value.anyFileMasked) clearVocabMemo(layerCtx);
        for (const item of batch) {
          if (item.stampPatternVersionOnly) continue;
          layerReport.filesChanged++;
          layerReport.chunksChanged += item.fileChunksChanged;
          layerReport.valuesMasked += item.maskedHere;
          layerReport.vectorsDropped += item.dropCount;
          for (const lbl of Object.keys(item.labelCounts)) addLabel(lbl, item.labelCounts[lbl]);
        }
        return true;
      }

      let lastYieldMs = Date.now();
      for (let idx = 0; idx < names.length; idx++) {
        if (idx > 0 && (idx % 50 === 0 || Date.now() - lastYieldMs >= 200)) {
          await new Promise((resolve) => setImmediate(resolve));
          lastYieldMs = Date.now();
        }
        if (!dryRun && pending.length > 0 && batchMs > 0 && clock() - batchStartedAt >= batchMs) {
          flushBatch();
        }
        guard.step(isRaw ? 'rescrub-raw' : 'rescrub', idx + 1, names.length);
        const halt = guard.check();
        if (halt) {
          report.stopped = halt;
          guard.log(halt.message);
          break;
        }
        const name = names[idx];
        const stem = name.slice(0, -6);
        const filePath = path.join(cDir, name);
        const id = idByStem.get(stem) || null;
        const row = id && meta && meta.sources ? meta.sources[id] : null;
        report.filesScanned++;
        layerReport.filesScanned++;
        const chunks = readChunks(filePath);
        const scan = rescrubChunkList(chunks);
        const fileMasked = scan.fileMasked;
        const fileChunksChanged = scan.fileChunksChanged;
        const fileByLabel = scan.fileByLabel;
        const titleMasked = row && row.title ? maskMainSecrets(row.title) : null;
        const titleChanged = !!(titleMasked && titleMasked.count > 0 && titleMasked.text !== row.title);
        const needsRawVersionStamp = isRaw && !dryRun && row && (row.patternVersion || 0) < _secretscan.PATTERN_VERSION;
        if (fileMasked === 0 && !titleChanged) {
          if (needsRawVersionStamp) {
            if (pending.length === 0) batchStartedAt = clock();
            pending.push({
              id: id,
              fileMasked: 0,
              stampPatternVersionOnly: true,
              bytes: 0,
            });
            if (pending.length >= batchFiles || (batchMs > 0 && clock() - batchStartedAt >= batchMs)) {
              flushBatch();
            }
          }
          continue;
        }

        const vecFile = path.join(vectorsDir(layerCtx), stem + (isRaw ? '.f16' : '.f32'));
        let vecFileBytes = 0;
        try {
          vecFileBytes = fs.statSync(vecFile).size;
        } catch {
          vecFileBytes = 0;
        }
        const jVec = isRaw && journal && id && journal.has(id) ? journal.get(id) : null;
        const effVec = jVec || (row && row.vec) || null;
        const dropCount = fileMasked > 0 ? (effVec && effVec.count > 0 ? effVec.count : vecFileBytes > 0 ? 1 : 0) : 0;
        const maskedHere = fileMasked > 0 ? fileMasked : titleMasked ? titleMasked.count : 0;
        const labelCounts = fileMasked > 0 ? fileByLabel : titleMasked ? titleMasked.byLabel : Object.create(null);

        if (dryRun) {
          layerReport.filesChanged++;
          layerReport.chunksChanged += fileChunksChanged;
          layerReport.valuesMasked += maskedHere;
          layerReport.vectorsDropped += dropCount;
          for (const lbl of Object.keys(labelCounts)) addLabel(lbl, labelCounts[lbl]);
          continue;
        }

        const newBody = fileMasked > 0 ? chunks.map((c) => JSON.stringify(c)).join('\n') + '\n' : null;
        const newChunkBytes = newBody != null ? Buffer.byteLength(newBody) : 0;
        const tokFiles = fileMasked > 0 ? encodeTokenFiles(chunks) : null;
        const newTokBytes = tokFiles ? tokFiles.tok.length : 0;
        const newChunkHashes = !isRaw && fileMasked > 0 ? chunks.map((c) => c.h) : null;
        const itemBytes = newChunkBytes + (tokFiles ? tokFiles.tok.length + tokFiles.voc.length : 0);
        const item = {
          id: id,
          filePath: filePath,
          tokFile: path.join(tokensDir(layerCtx), stem + '.t32'),
          vocFile: path.join(tokensDir(layerCtx), stem + '.voc'),
          vecFile: vecFile,
          newBody: newBody,
          tokFiles: tokFiles,
          newChunkCount: chunks.length,
          newChunkBytes: newChunkBytes,
          newTokBytes: newTokBytes,
          newChunkHashes: newChunkHashes,
          fileMasked: fileMasked,
          fileChunksChanged: fileChunksChanged,
          maskedHere: maskedHere,
          dropCount: dropCount,
          labelCounts: labelCounts,
          bytes: itemBytes,
        };
        if (pending.length > 0 && pendingBytes + item.bytes > batchMaxBytes) {
          flushBatch();
        }
        if (pending.length === 0) batchStartedAt = clock();
        pending.push(item);
        pendingBytes += item.bytes;
        if (
          pending.length >= batchFiles ||
          pendingBytes >= batchMaxBytes ||
          (batchMs > 0 && clock() - batchStartedAt >= batchMs)
        ) {
          flushBatch();
        }
      }
      if (!dryRun && pending.length > 0) {
        flushBatch();
      }
    } finally {
      if (rlock) releaseRawLock(layerCtx, rlock);
    }
  }

  try {
    await rescrubLayer(ctx, false);
    if (!report.stopped) {
      await rescrubLayer(rawCtx(ctx), true);
    }
    report.filesChanged = report.layers.main.filesChanged + report.layers.raw.filesChanged;
    report.chunksChanged = report.layers.main.chunksChanged + report.layers.raw.chunksChanged;
    report.valuesMasked = report.layers.main.valuesMasked + report.layers.raw.valuesMasked;
    report.vectorsDropped = report.layers.main.vectorsDropped + report.layers.raw.vectorsDropped;
    const sortedLabels = {};
    for (const k of Object.keys(report.byLabel).sort()) sortedLabels[k] = report.byLabel[k];
    report.byLabel = sortedLabels;
    if (!dryRun && fs.existsSync(dirOf(ctx))) {
      try {
        _fsutil.atomicWrite(
          rescrubStatePath(ctx),
          JSON.stringify({
            status: report.stopped ? 'partial' : 'done',
            at: (ctx.now && ctx.now()) || new Date().toISOString(),
            stopped: report.stopped ? report.stopped.reason : null,
            filesScanned: report.filesScanned,
            filesChanged: report.filesChanged,
            valuesMasked: report.valuesMasked,
            vectorsDropped: report.vectorsDropped,
          }) + '\n',
          0o600,
        );
      } catch {
        /* best-effort */
      }
    }
    report.peakRssBytes = guard.peakRss();
    return report;
  } finally {
    guard.end();
    if (onSignal) {
      process.removeListener('SIGTERM', onSignal);
      process.removeListener('SIGINT', onSignal);
    }
    if (buildLock.owned) releaseBuildLock(ctx, buildLock.token);
  }
}

function hasIndex(ctx) {
  try {
    return fs.statSync(metaPath(ctx)).isFile();
  } catch {
    return false;
  }
}

// Image-vector status is its own small store; a broken one must never make `conv status` fail.
function imageVectorStatus(ctx) {
  try {
    return _imagevec.status(ctx);
  } catch (e) {
    return {
      exists: false,
      stored: 0,
      embedded: 0,
      refused: 0,
      quarantined: 0,
      waiting: 0,
      bytes: 0,
      error: (e && e.message) || String(e),
    };
  }
}

function status(ctx, opts) {
  const clockMs =
    opts && typeof opts.clock === 'function'
      ? opts.clock()
      : ctx && typeof ctx.now === 'function'
        ? Date.parse(ctx.now())
        : Date.now();
  const nowMs = Number.isFinite(clockMs) ? clockMs : Date.now();
  const profanityFilter = _config.get(ctx, 'conv.profanityFilter') ? 'on' : 'off';
  const profanityModel =
    profanityFilter === 'on' ? _profanity.normalizeModelId(_config.get(ctx, 'conv.profanityModel')) : 'off';
  const meta = readMeta(ctx);
  const scan = scanSummary(ctx);
  const policy = (opts && opts.searchSpace) || cfgGet(ctx, 'conv.searchSpace', 'auto');
  const rescrubState = readRescrubState(ctx);
  const pendingRescrub = rescrubState && rescrubState.status === 'partial' ? rescrubState : null;
  if (!meta)
    return {
      exists: false,
      dir: dirOf(ctx),
      embedPaused: embedPaused(ctx),
      scan: scan,
      localCopies: _warpcopy.status(ctx),
      rescrub: pendingRescrub,
      sources: 0,
      chunks: 0,
      candidateSources: 0,
      truncated: 0,
      pendingSources: 0,
      pendingChunks: 0,
      pendingTokensEstimate: 0,
      embedRate: 0,
      embedEta: null,
      searchSpace: { policy: policy, active: null, model: null, host: null, dims: null, kind: null },
      spaces: [],
      embedShards: embedShardStatuses(ctx),
      embedUrlStats: readEmbedUrlStats(ctx),
      profanityFilter: profanityFilter,
      profanityModel: profanityModel,
      profanityMasked: 0,
      profanityModelMasked: 0,
      imageVectors: imageVectorStatus(ctx),
    };
  const activeSpace = buildSpaceOf(ctx, opts);
  const chosenSearch = resolveSearchSpace(ctx, opts);
  const insp = inspectLayerSpaces(ctx, meta, activeSpace, {
    layer: 'main',
    includeBytes: true,
    includeEmptyBuild: true,
    nowMs: nowMs,
  });
  const buildEntry = insp.build;
  const vectorSources = buildEntry ? buildEntry.embeddedSources : 0;
  const vectorChunks = buildEntry ? buildEntry.embeddedChunks : 0;
  const pendingSources = buildEntry ? buildEntry.pendingSources : insp.totalSources;
  const pendingChunks = buildEntry ? buildEntry.pendingChunks : insp.totalChunks;
  const pendingTokensEstimate = buildEntry ? buildEntry.pendingTokensEstimate : 0;
  const leg = insp.legacy;
  const legacyDiffers = !!leg && leg.space !== activeSpace.hash;
  const staleVectorSources = legacyDiffers ? leg.embeddedSources : insp.staleLegacySources;
  const staleVectorChunks = legacyDiffers ? leg.embeddedChunks : insp.staleLegacyChunks;
  const staleModel = legacyDiffers
    ? leg.model
    : insp.staleLegacyModel ||
      (meta.embedding && meta.embedding.space !== activeSpace.hash ? meta.embedding.model : null);

  const bg = backgroundStatus(ctx);
  const anyOnDisk = insp.list.some((sp) => sp.embeddedChunks > 0 || sp.bytes > 0) || !!meta.embedding;
  const effectiveEmbedding = anyOnDisk
    ? {
        space: activeSpace.hash,
        model: activeSpace.model,
        host: activeSpace.host,
        remote: activeSpace.remote,
        dims: activeSpace.dims || (buildEntry && buildEntry.dims) || 0,
      }
    : null;
  const embedRate = buildEntry && typeof buildEntry.embedRate === 'number' ? buildEntry.embedRate : 0;
  const embedEta = buildEntry ? buildEntry.embedEta || null : null;
  const activeSearchHash = chosenSearch ? chosenSearch.hash : null;
  const spacesOut = anyOnDisk
    ? insp.list.map((sp) => {
        const row = {
          space: sp.space,
          kind: sp.kind,
          store: sp.store,
          model: sp.model,
          host: sp.host,
          dims: sp.dims,
          embeddedSources: sp.embeddedSources,
          embeddedChunks: sp.embeddedChunks,
          totalChunks: sp.totalChunks,
          coverage: sp.coverage,
          bytes: sp.bytes,
          isBuild: sp.isBuild,
          isLegacy: sp.isLegacy,
          searchActive: !!(activeSearchHash && sp.space === activeSearchHash),
        };
        if (sp.isBuild) {
          row.embedRate = sp.embedRate != null ? sp.embedRate : 0;
          row.embedEta = sp.embedEta || null;
        }
        return row;
      })
    : [];
  const activeRow = spacesOut.find((sp) => sp.searchActive) || null;
  return {
    exists: true,
    dir: dirOf(ctx),
    builtAt: meta.builtAt,
    embedPaused: embedPaused(ctx),
    candidateSources: meta.candidateSources != null ? meta.candidateSources : meta.stats ? meta.stats.sources : 0,
    truncated: meta.truncated || 0,
    stats: meta.stats,
    embedding: effectiveEmbedding,
    vectorSources: vectorSources,
    vectorChunks: vectorChunks,
    pendingSources: pendingSources,
    pendingChunks: pendingChunks,
    pendingTokensEstimate: pendingTokensEstimate,
    embedRate: embedRate,
    embedEta: embedEta,
    coverage: meta.stats && meta.stats.chunks ? Math.round((vectorChunks / meta.stats.chunks) * 1000) / 10 : 0,
    staleVectorSources: staleVectorSources,
    staleVectorChunks: staleVectorChunks,
    staleModel: staleModel,
    searchSpace: {
      policy: policy,
      active: activeRow ? activeRow.space : chosenSearch ? chosenSearch.hash : null,
      model: activeRow ? activeRow.model : chosenSearch ? chosenSearch.model : null,
      host: activeRow ? activeRow.host : chosenSearch ? chosenSearch.host : null,
      dims: activeRow ? activeRow.dims : chosenSearch && chosenSearch.dims ? chosenSearch.dims : null,
      kind: activeRow ? activeRow.kind : chosenSearch ? (chosenSearch.isLegacy ? 'legacy' : 'space') : null,
      ...(chosenSearch && chosenSearch.fallback ? { fallback: chosenSearch.fallback.model } : {}),
    },
    spaces: spacesOut,
    backgroundEmbed: bg.running ? bg : null,
    embedShards: embedShardStatuses(ctx),
    embedUrlStats: readEmbedUrlStats(ctx),
    profanityFilter: profanityFilter,
    profanityModel: profanityModel,
    profanityMasked: countProfanityMasked(meta.sources),
    profanityModelMasked: countProfanityModelMasked(meta.sources),
    rescrub: pendingRescrub,
    scan: scan,
    // Warp files on this Mac and whether keyflip's copy of each is up to date (stat only).
    localCopies: _warpcopy.status(ctx),
    raw: rawStatus(ctx, activeSpace, chosenSearch),
    imageVectors: imageVectorStatus(ctx),
  };
}

function listSpaces(ctx, opts) {
  const st = status(ctx, opts);
  const main = st.spaces || [];
  const raw = (st.raw && st.raw.spaces) || [];
  let totalBytes = 0;
  for (const s of main) totalBytes += s.bytes || 0;
  for (const s of raw) totalBytes += s.bytes || 0;
  return {
    exists: st.exists,
    dir: st.dir,
    searchSpace: st.searchSpace,
    main: main,
    raw: raw,
    totalBytes: totalBytes,
  };
}

// The last scan's coverage and what is still put off, for `conv status`: discovered sources, how many are in the
// index, and why the others are not. Null before the first scan that wrote it.
function scanSummary(ctx) {
  const st = readScanState(ctx);
  if (!st.lastRun && !Object.keys(st.deferred).length) return null;
  const pending = { total: 0 };
  const tooLarge = [];
  Object.keys(st.deferred).forEach((k) => {
    const d = st.deferred[k];
    const r = d.reason;
    if (r === 'too-large')
      tooLarge.push({
        id: d.id || path.basename(k),
        bytes: d.size || 0,
        detail: d.detail || null,
        indexedTo: d.indexedTo || null,
      });
    pending.total++;
    pending[r] = (pending[r] || 0) + 1;
  });
  const run = st.lastRun || {};
  const cov = run.coverage || {};
  return {
    at: run.at || null,
    filter: run.filter || null,
    stopped: run.stopped || null,
    embedPaused: !!run.embedPaused,
    discovered: cov.discovered || 0,
    scanned: cov.scanned || 0,
    inIndex: cov.inIndex || 0,
    live: run.live || 0,
    missing: cov.missing || 0,
    deferred: cov.deferred || 0,
    missingDeferred: cov.missingDeferred || 0,
    unreadable: cov.unreadable || 0,
    empty: cov.empty || 0,
    notReached: cov.notReached || 0,
    truncated: cov.truncated || 0,
    byApp: cov.byApp || {},
    deferredReasons: run.deferredReasons || {},
    pending: pending,
    tooLarge: tooLarge,
  };
}

// Parse a user duration (`7d`, `12h`, `2026-10-01`) into epoch ms. Returns null when absent.
function parseSince(s, nowMs) {
  if (s == null || s === '') return null;
  const str = String(s).trim();
  const rel = /^(\d+)\s*([hdwmy])$/i.exec(str);
  if (rel) {
    const n = parseInt(rel[1], 10);
    const unit = { h: 3600e3, d: 86400e3, w: 7 * 86400e3, m: 30 * 86400e3, y: 365 * 86400e3 }[rel[2].toLowerCase()];
    return (nowMs == null ? Date.now() : nowMs) - n * unit;
  }
  const t = Date.parse(str);
  return Number.isNaN(t) ? null : t;
}

function activeSources(ctx, meta, opts) {
  opts = opts || {};
  const forgotten = forgottenKeysOf(ctx);
  const keys = [];
  Object.keys(meta.sources).forEach((id) => {
    const s = meta.sources[id];
    if (isForgotten(id, forgotten)) return;
    // A subagent's "user" is the agent that started it, never the owner.
    if ((opts.excludeSubagents || opts.mine) && s.surface === 'subagent') return;
    if (!matchesApps(s, opts.apps)) return;
    if (opts.sinceMs && Date.parse(s.updatedAt || '') < opts.sinceMs) return;
    if (
      opts.cwd &&
      String(opts.maskText ? opts.maskText(s.cwd || '') : s.cwd || '')
        .toLowerCase()
        .indexOf(String(opts.cwd).toLowerCase()) === -1
    )
      return;
    if (opts.ids && opts.ids.length && opts.ids.indexOf(id) === -1) return;
    if (opts.account && !matchesAccount(s, opts.account)) return;
    keys.push(id);
  });
  return keys;
}

// ---- lexical search ------------------------------------------------------------------------

function needles(qterms, rawQuery) {
  // Prefix (>=4 chars) so "retry" matches "retries"/"retrying"; short words stay exact.
  // Text and query are both folded (ı->i, ğ->g, …), so a query typed without Turkish letters
  // lands on the Turkish spelling and the other way around.
  const set = Object.create(null);
  const add = (w) => {
    if (!w) return;
    set[w.length >= 5 ? w.slice(0, 4) : w] = 1;
  };
  qterms.forEach(add);
  _bm25
    .fold(rawQuery)
    .split(/[^a-z0-9]+/)
    .forEach((w) => {
      if (w.length > 1 && !_bm25.STOP.has(w)) add(w);
    });
  return Object.keys(set);
}

// opts.maskText of a search: a wider mask for a remote client, before the text is cut (a hint can stand outside the cut).
function makeSnippet(text, terms) {
  // fold() keeps the length, so a position in `low` is a position in `text`.
  const low = _bm25.fold(text);
  let at = -1;
  for (const t of terms) {
    const p = low.indexOf(t);
    if (p !== -1 && (at === -1 || p < at)) at = p;
  }
  if (at === -1) at = 0;
  const start = Math.max(0, at - 80);
  const end = Math.min(low.length, at + 220);
  return (
    (start > 0 ? '…' : '') + String(text).slice(start, end).replace(/\s+/g, ' ').trim() + (end < low.length ? '…' : '')
  );
}

// The title of a hit, masked. For a remote client its end is masked before another mask makes the title shorter.
function shownTitle(src, opts) {
  const masked = _convmask.maskConvOutput(src.title || '');
  if (!opts.maskText) return masked;
  const title = titleFor(src, opts);
  return title === null ? { text: null, count: 0 } : { text: maskTitle(title || ''), count: masked.count };
}

// Same text, another conversation: the duplicate is dropped from the page, so keep a pointer
// to where else it lives.
function foldTwin(twin, id) {
  if (!twin || twin.id === id) return;
  const list = twin.alsoIn || (twin.alsoIn = []);
  if (list.length < 10 && list.indexOf(id) === -1) list.push(id);
}

// Top chunks often all come from the same long session. A result list should answer "which
// conversations discuss this", so keep at most `perConv` chunks per conversation (default 1)
// while preserving rank order. Context packs may ask for more.
function diversify(hits, perConv) {
  const cap = perConv == null ? 1 : Math.max(1, perConv);
  const seen = Object.create(null);
  const out = [];
  for (const h of hits) {
    const n = seen[h.id] || 0;
    if (n >= cap) continue;
    seen[h.id] = n + 1;
    out.push(h);
  }
  return out;
}

// `--mine` (FAB-5087): the token sidecar counts a whole chunk, so a term that only the answer holds would
// count as the owner's. The matching chunks are read again and scored on the owner's own words; a chunk
// where none of the terms is theirs drops out. Best matches first, and at most MINE_MAX_CONVS
// conversations are read: how many were left unread is reported, never hidden.
const MINE_MAX_CONVS = 5000;
function rescoreMine(ctx, scored, scoreOf) {
  const byConv = new Map();
  scored.forEach((h) => {
    const list = byConv.get(h.id);
    if (list) list.push(h);
    else byConv.set(h.id, [h]);
  });
  const out = [];
  let read = 0;
  for (const [id, list] of byConv) {
    if (++read > MINE_MAX_CONVS) break;
    const own = _convmine.ownerTexts(readChunks(chunkPath(ctx, id)), CHUNK_OVERLAP);
    list.forEach((h) => {
      const toks = own[h.chunk] ? _bm25.tokenize(own[h.chunk]) : [];
      if (!toks.length) return;
      const count = new Map();
      toks.forEach((t) => count.set(tokenHash(t), (count.get(tokenHash(t)) || 0) + 1));
      const tf = h.tf.map((pair) => [pair[0], count.get(tokenHash(pair[0])) || 0]).filter((pair) => pair[1]);
      if (tf.length) out.push({ id: id, chunk: h.chunk, score: scoreOf(tf, toks.length), tf: tf });
    });
  }
  out.sort((a, b) => b.score - a.score);
  return { scored: out, unread: Math.max(0, byConv.size - MINE_MAX_CONVS) };
}

// What a hit shows of its chunk: the whole text, or under `--mine` only the owner's words ('' = no hit).
function hitText(chunks, i, opts, ownCache, id) {
  if (!opts.mine) return chunks[i].text;
  if (!ownCache.has(id)) ownCache.set(id, _convmine.ownerTexts(chunks, CHUNK_OVERLAP));
  return ownCache.get(id)[i];
}

// How many pieces of a long turn on each side are masked together with the one that is shown (some 10 000 characters).
const SHOWN_SPAN = 8;
// How many chunks a lexical search for a remote client masks beyond one page (see rescoreShown).
const MAX_UNSHOWN = 200;

// For a remote client (opts.maskText): the part [from, to) of chunk `i`, masked. A long turn is stored as overlapping pieces,
// and one can hold half a value, or a value without the word that names it. So the pieces around it are put together,
// masked as one text, and the part is taken out of that.
function shownPart(chunks, i, from, to, opts) {
  const maskText = opts.maskText;
  const textOf = (k) => String(chunks[k].text || '');
  const seamAt = (k) => {
    if (k < 1 || k >= chunks.length) return null;
    const s = _convmine.seam(textOf(k - 1), textOf(k), CHUNK_OVERLAP);
    if (s) return s;
    return chunks[k].ih && chunks[k].ih === chunks[k - 1].ih ? { body: 0, exact: false } : null;
  };
  // The pieces are matched by what they hold, and shown without what tools wrote.
  const viewOf = (k) => (opts.toolContent ? textOf(k) : _remoteview.filled(textOf(k), chunks[k].tr));
  const own = textOf(i);
  const here = seamAt(i);
  const body = here ? here.body : 0;
  let out = '';
  if (from < body) {
    // The copy of the question is a cut text too: it is taken out of the first piece of the turn.
    let first = i;
    while (seamAt(first)) first--;
    const end = own.startsWith(' …\n\n', body - 4) ? body - 4 : body - 2;
    const until = Math.min(to, end);
    if (from < until)
      out = textOf(first).startsWith(own.slice(0, end))
        ? partOf(viewOf(first), maskText(viewOf(first)), from, until)
        : maskText(viewOf(i).slice(from, until));
    out += viewOf(i).slice(Math.max(from, end), Math.min(to, body));
    if (to <= body) return out;
  }
  let a = i;
  for (let s = here; s && s.exact && i - a < SHOWN_SPAN; s = seamAt(a)) a--;
  let full = viewOf(a);
  let at = body; // where the own text of chunk `i` starts in `full`
  for (let k = a + 1; k <= i + SHOWN_SPAN; k++) {
    const s = seamAt(k);
    if (!s || !s.exact) break;
    if (k === i) at = full.length - CHUNK_OVERLAP;
    full += viewOf(k).slice(s.body + CHUNK_OVERLAP);
  }
  let part = partOf(full, maskText(full), at + Math.max(from, body) - body, at + to - body);
  // Where a piece cannot be put together with its neighbour, the word at the cut is left out.
  const cutStart = here ? !here.exact : chunks[i].k === 'overflow' && !chunks[i].p;
  if (cutStart && from <= body) part = part.replace(/^\s*\S+/, '…');
  const next = seamAt(i + 1);
  if (next && !next.exact && to === own.length) part = part.replace(/(?<!\S)\S+\s*$/, '…');
  return out + part;
}

// hitText() for a remote client.
function filledText(chunks, i, opts) {
  if (!opts.mine) return shownPart(chunks, i, 0, String(chunks[i].text || '').length, opts);
  const part = (k, from, to) => (k === i ? shownPart(chunks, k, from, to, opts) : '');
  return _convmine.ownerTexts(chunks, CHUNK_OVERLAP, part)[i];
}

const shownText = (chunks, i, opts) => _remoteview.showNotes(filledText(chunks, i, opts));

// Has a chunk something to show besides what tools wrote?
const hasShown = (text) =>
  !!text
    .replaceAll(_remoteview.FILL, '')
    .replace(/(^|\n\n)(?:User|Assistant):/g, '')
    .trim();

// May a remote client get text of this row? See CHUNK_SCHEME.
const isShown = (src, opts) => !opts.maskText || !!opts.toolContent || (src && src.chunkScheme === CHUNK_SCHEME);
// The title of a row as it is shown: null when it can hold what a tool wrote and nothing else is known.
function titleFor(src, opts) {
  if (!opts.maskText || opts.toolContent) return src.title;
  if (!isShown(src, opts)) return null;
  return src.remoteTitle === undefined ? src.title : src.remoteTitle || null;
}

// The [term, count] pairs that `text` holds, and its length in words.
function termsIn(text, tf) {
  const toks = _bm25.tokenize(text);
  const count = new Map();
  toks.forEach((t) => count.set(t, (count.get(t) || 0) + 1));
  return { tf: tf.map((pair) => [pair[0], count.get(pair[0]) || 0]).filter((pair) => pair[1]), len: toks.length };
}

// The index holds the unmasked words. For a remote client the best chunks are scored again on the text it is shown, so a
// hit, its score and its place come only from words it can see; a chunk without any drops out. A mask takes words away, so
// a chunk hardly gains by it: the reading ends when a full page scores at least as well as the next chunk did unmasked.
// -> { scored, partial }; `partial`: MAX_UNSHOWN ended the reading before that. How common a word is (`df`) still counts
// the unmasked text, so the order can tell that a guessed word is there (docs/REMOTE-MCP.md says so).
function rescoreShown(scored, sources, chunksOf, scoreOf, opts, page, cap) {
  const out = [];
  let left = page + MAX_UNSHOWN;
  let partial = false;
  // How many of the chunks read so far keep their place before `score`: at most `cap` of a conversation, no text twice.
  const ahead = (score, id) => {
    const used = Object.create(null);
    const texts = new Set();
    let n = 0;
    for (const o of out) {
      if (o.score < score || (id && o.id !== id) || (o.hash && texts.has(o.hash))) continue;
      if ((used[o.id] || 0) >= cap) continue;
      used[o.id] = (used[o.id] || 0) + 1;
      texts.add(o.hash);
      n++;
    }
    return n;
  };
  const full = new Set(); // conversations that have their `cap`: every later chunk scores less
  for (const h of scored) {
    if (out.length >= page && ahead(h.score) >= page) break;
    if (full.has(h.id)) continue;
    if (ahead(h.score, h.id) >= cap) {
      full.add(h.id);
      continue;
    }
    if (!left) {
      partial = true;
      break;
    }
    if (!isShown(sources[h.id], opts)) continue;
    const chunks = chunksOf(h.id);
    if (!chunks[h.chunk]) continue;
    left--;
    const text = filledText(chunks, h.chunk, opts);
    const seen = termsIn(text, h.tf); // without the words of the notes
    if (!seen.tf.length) continue;
    out.push({
      id: h.id,
      chunk: h.chunk,
      score: scoreOf(seen.tf, seen.len),
      text: _remoteview.showNotes(text),
      hash: chunks[h.chunk].h,
    });
  }
  return { scored: out.sort((a, b) => b.score - a.score), partial: partial };
}

// ---- typo tolerance ------------------------------------------------------------------------

// Optimal string alignment distance (Damerau-Levenshtein where a transposition of two
// neighbours costs 1). Returns max + 1 as soon as no alignment can stay within `max`.
const OSA_ROWS = [new Int32Array(64), new Int32Array(64), new Int32Array(64)];
function osaWithin(a, b, max) {
  const al = a.length;
  const bl = b.length;
  if (Math.abs(al - bl) > max) return max + 1;
  let r2 = OSA_ROWS[0];
  let r1 = OSA_ROWS[1];
  let r0 = OSA_ROWS[2];
  for (let j = 0; j <= bl; j++) r1[j] = j;
  let min1 = 0; // smallest value of the previous row
  for (let i = 1; i <= al; i++) {
    r0[0] = i;
    let min0 = i;
    const ac = a.charCodeAt(i - 1);
    for (let j = 1; j <= bl; j++) {
      const bc = b.charCodeAt(j - 1);
      let v = r1[j - 1] + (ac === bc ? 0 : 1);
      const del = r1[j] + 1;
      if (del < v) v = del;
      const ins = r0[j - 1] + 1;
      if (ins < v) v = ins;
      if (i > 1 && j > 1 && ac === b.charCodeAt(j - 2) && a.charCodeAt(i - 2) === bc) {
        const tr = r2[j - 2] + 1;
        if (tr < v) v = tr;
      }
      r0[j] = v;
      if (v < min0) min0 = v;
    }
    // A later row reads this one and the one before it (transposition), so both must be over.
    if (min0 > max && (i === 1 || min1 > max)) return max + 1;
    min1 = min0;
    const t = r2;
    r2 = r1;
    r1 = r0;
    r0 = t;
  }
  return r1[bl] > max ? max + 1 : r1[bl];
}

// Vocabulary grouped by term length, so a query term only meets the lengths within reach.
const vocabByLen = new WeakMap();
function vocabBuckets(vocab) {
  let b = vocabByLen.get(vocab);
  if (!b) {
    b = new Map();
    for (const t of vocab.keys()) {
      let list = b.get(t.length);
      if (!list) b.set(t.length, (list = []));
      list.push(t);
    }
    vocabByLen.set(vocab, b);
  }
  return b;
}

const FUZZY_PER_TERM = 8;
const FUZZY_MIN_LEN = 4;
const FUZZY_MAX_LEN = 32;
// Distance 1 for 4..6 letters, 2 from 7: a short word with two edits is another word.
function fuzzyBound(len) {
  return len >= 7 ? 2 : 1;
}

// Vocabulary terms within the bound of `term`, nearest first, then most widespread first.
function nearTerms(vocab, term, skip) {
  const bound = fuzzyBound(term.length);
  const buckets = vocabBuckets(vocab);
  const first = term.charCodeAt(0);
  const last = term.charCodeAt(term.length - 1);
  const found = [];
  for (let len = term.length - bound; len <= term.length + bound; len++) {
    const list = buckets.get(len);
    if (!list) continue;
    for (const t of list) {
      if (t.charCodeAt(0) !== first && t.charCodeAt(len - 1) !== last) continue;
      if (t === term || skip.has(t)) continue;
      const d = osaWithin(term, t, bound);
      if (d <= bound) found.push({ term: t, dist: d, count: vocab.get(t) || 0 });
    }
  }
  found.sort((x, y) => x.dist - y.dist || y.count - x.count || (x.term < y.term ? -1 : 1));
  return found.slice(0, FUZZY_PER_TERM);
}

// Read the token sidecars once and collect, per chunk, the (term, tf) pairs whose hash is in
// `qhash` (hash -> term). A source without a usable sidecar is tokenized from its text instead.
function scanTokens(ctx, meta, keys, qhash) {
  const docs = [];
  let totalLen = 0;
  let totalDocs = 0;
  const wanted = new Set(qhash.values());
  // Which low halves of a hash can be a query term at all. One byte looked up here answers for all but a few of the
  // tens of millions of records of a large index, and only those few reach the Map.
  const maybe = new Uint8Array(65536);
  for (const h of qhash.keys()) maybe[h & 0xffff] = 1;
  // A source without a token sidecar (older index, torn file) is still searchable: tokenize
  // its text directly. Same tokenizer, same result — just slower.
  const textFallback = function (id) {
    const chunks = readChunks(chunkPath(ctx, id));
    for (const c of chunks) {
      totalDocs++;
      const toks = _bm25.tokenize(c.text);
      totalLen += typeof c.len === 'number' ? c.len : toks.length;
      const tf = Object.create(null);
      toks.forEach((t) => {
        tf[t] = (tf[t] || 0) + 1;
      });
      const hit = [];
      wanted.forEach((q) => {
        if (tf[q]) hit.push([q, tf[q]]);
      });
      if (hit.length) docs.push({ id: id, n: c.n, len: toks.length, tf: hit });
    }
  };
  for (const id of keys) {
    let buf = null;
    try {
      buf = fs.readFileSync(tokenPath(ctx, id));
    } catch {
      /* no sidecar yet */
    }
    if (!buf || !buf.length) {
      textFallback(id);
      continue;
    }
    const local = [];
    const expect = (meta.sources[id] && meta.sources[id].chunks) || 0;
    let localLen = 0;
    let off = 0;
    let n = 0;
    let ok = true;
    while (off + 6 <= buf.length) {
      const len = buf.readUInt32LE(off);
      const count = buf.readUInt16LE(off + 4);
      const end = off + 6 + count * 6;
      if (end > buf.length) {
        ok = false; // torn sidecar — do not trust a partial scan
        break;
      }
      localLen += len;
      let hit = null;
      for (let p = off + 6; p < end; p += 6) {
        if (maybe[buf[p] | (buf[p + 1] << 8)] === 0) continue;
        const term = qhash.get(buf.readUInt32LE(p));
        if (term !== undefined) (hit || (hit = [])).push([term, buf.readUInt16LE(p + 4)]);
      }
      if (hit) local.push({ id: id, n: n, len: len, tf: hit });
      n++;
      off = end;
    }
    if (!ok || n !== expect) {
      textFallback(id);
      continue;
    }
    totalDocs += n;
    totalLen += localLen;
    for (const d of local) docs.push(d);
  }
  return { docs: docs, totalDocs: totalDocs, totalLen: totalLen };
}

function lexical(ctx, query, opts) {
  opts = opts || {};
  ensureTokenVersion(ctx);
  const meta = searchMeta(ctx, searchReads(opts));
  const qterms = _bm25.tokenize(query);
  if (!meta) return { ok: false, reason: 'no-index', hits: [] };
  if (!qterms.length) return { ok: true, hits: [], scanned: 0 };
  const keys = activeSources(ctx, meta, opts);
  let need = needles(qterms, query);
  const qhash = new Map();
  qterms.forEach((t) => qhash.set(tokenHash(t), t));
  // Pass 1: the query terms exactly as written (after folding and stemming).
  const pass1 = scanTokens(ctx, meta, keys, qhash);
  const docs = pass1.docs;
  const totalDocs = pass1.totalDocs;
  const totalLen = pass1.totalLen;
  const page = opts.limit || 10;
  // Pass 2, only when the exact search is weak: a long term nobody wrote (a typo), or fewer
  // matching chunks than a page. Terms within a small edit distance of the query term, taken
  // from the index vocabulary, are scanned as extra terms that count for less than the real one.
  // Not for a remote client: the counts and the vocabulary are those of the unmasked text, so what a near spelling brings
  // would tell about a word that is masked.
  const df1 = Object.create(null);
  docs.forEach((d) => d.tf.forEach((pair) => (df1[pair[0]] = (df1[pair[0]] || 0) + 1)));
  const longTerms = Array.from(new Set(qterms)).filter((t) => t.length >= FUZZY_MIN_LEN && t.length <= FUZZY_MAX_LEN);
  const missing = longTerms.filter((t) => !df1[t]);
  const targets = opts.maskText ? [] : missing.length ? missing : docs.length < page ? longTerms : [];
  const weight = Object.create(null);
  let fuzzy = null;
  if (targets.length) {
    const vocab = loadVocab(ctx);
    const skip = new Set(qterms);
    const qhash2 = new Map();
    const expansion = Object.create(null);
    for (const t of targets) {
      for (const c of nearTerms(vocab, t, skip)) {
        const h = tokenHash(c.term);
        if (qhash.has(h)) continue;
        qhash2.set(h, c.term);
        const w = c.dist === 1 ? 0.5 : 0.3;
        if (!(weight[c.term] >= w)) weight[c.term] = w;
        (expansion[t] || (expansion[t] = [])).push(c.term);
      }
    }
    if (qhash2.size) {
      const pass2 = scanTokens(ctx, meta, keys, qhash2);
      const byKey = new Map();
      docs.forEach((d) => byKey.set(d.id + '\0' + d.n, d));
      pass2.docs.forEach((d) => {
        const k = d.id + '\0' + d.n;
        const have = byKey.get(k);
        if (have) have.tf = have.tf.concat(d.tf);
        else {
          byKey.set(k, d);
          docs.push(d);
        }
      });
      const matched = new Set();
      pass2.docs.forEach((d) => d.tf.forEach((pair) => matched.add(pair[0])));
      for (const t of Object.keys(expansion)) {
        const list = expansion[t].filter((x) => matched.has(x));
        if (list.length) (fuzzy || (fuzzy = {}))[t] = list;
      }
      if (fuzzy) need = needles(qterms.concat(...Object.values(fuzzy)), query);
    }
  }
  if (!docs.length) return { ok: true, hits: [], scanned: totalDocs };
  const avgdl = totalLen / (totalDocs || 1);
  const df = Object.create(null);
  docs.forEach((d) => {
    d.tf.forEach((pair) => {
      df[pair[0]] = (df[pair[0]] || 0) + 1;
    });
  });
  const N = totalDocs;
  const scoreOf = (tf, len) => {
    let score = 0;
    tf.forEach((pair) => {
      const q = pair[0];
      const f = pair[1];
      const n = df[q] || 1;
      const idf = Math.log(1 + (N - n + 0.5) / (n + 0.5));
      const part = (idf * (f * (_bm25.K1 + 1))) / (f + _bm25.K1 * (1 - _bm25.B + (_bm25.B * len) / (avgdl || 1)));
      score += weight[q] === undefined ? part : part * weight[q];
    });
    return score;
  };
  let scored = docs.map((d) => ({ id: d.id, chunk: d.n, score: scoreOf(d.tf, d.len), tf: d.tf }));
  scored.sort((a, b) => b.score - a.score);
  let mineUnread = 0;
  if (opts.mine) {
    const own = rescoreMine(ctx, scored, scoreOf);
    scored = own.scored;
    mineUnread = own.unread;
  }
  // Hydrate only what can reach the page: text, role and ts come from the chunk file. Reading a
  // chunk file costs a file read plus a JSON parse per line, and most of the top candidates
  // belong to a conversation that is already on the page.
  const cap = opts.perConv == null ? 1 : Math.max(1, opts.perConv);
  const chunkCache = new Map();
  const chunksOf = (id) => {
    let chunks = chunkCache.get(id);
    if (!chunks) {
      chunks = readChunks(chunkPath(ctx, id));
      chunkCache.set(id, chunks);
    }
    return chunks;
  };
  let partial = false; // a remote client is told when not every match was read
  if (opts.maskText) {
    const read = rescoreShown(scored, meta.sources, chunksOf, scoreOf, opts, page, cap);
    scored = read.scored;
    partial = read.partial || mineUnread > 0;
  }
  const ownCache = new Map();
  const hits = [];
  const seen = Object.create(null);
  // Forked and resumed sessions contain the very same turns, so the best hits for a query are
  // often byte-identical text in different conversation ids (19,779 duplicate chunk hashes
  // across 2,613 source pairs on the live index). A page that shows the same paragraph twice
  // wastes a slot: the duplicate is folded into the first hit's `alsoIn` instead of printed.
  const seenHash = new Map();
  let collapsed = 0;
  let totalMasked = 0;
  for (const h of scored) {
    if (hits.length >= page) break;
    const used = seen[h.id] || 0;
    if (used >= cap) continue;
    const chunks = chunksOf(h.id);
    const c = chunks[h.chunk];
    if (!c) continue;
    const shown = hitText(chunks, h.chunk, opts, ownCache, h.id);
    if (!shown) continue;
    const twin = c.h && seenHash.get(c.h);
    if (twin) {
      foldTwin(twin, h.id);
      collapsed++;
      continue;
    }
    const src = meta.sources[h.id];
    seen[h.id] = used + 1;
    const maskedBody = _convmask.maskConvOutput(shown);
    const maskedTitle = shownTitle(src, opts);
    const hitMasked = maskedBody.count + maskedTitle.count;
    totalMasked += hitMasked;
    if (opts._maskMap instanceof Map) opts._maskMap.set((opts._layer || 'main') + '\0' + h.id + '\0' + c.n, hitMasked);
    const hit = {
      id: h.id,
      app: src.app,
      surface: src.surface || null,
      title: maskedTitle.text,
      cwd: src.cwd,
      updatedAt: src.updatedAt,
      account: src.account || null,
      accountConfidence: src.accountConfidence || null,
      chunk: c.n,
      role: opts.mine ? 'user' : c.role,
      ts: c.ts,
      score: h.score,
      chunkHash: c.h || null,
      alsoIn: [],
      snippet: makeSnippet(opts.maskText ? h.text : maskedBody.text, need),
    };
    if (src.parentId) hit.parentId = src.parentId;
    // A raw-layer chunk (FAB-2914 D2) names the tool its item came from.
    if (c.t) hit.tool = c.t;
    const imgFiles = chunkImageFiles(ctx, opts.maskText && !opts.toolContent ? shownChunk(c) : c);
    if (imgFiles) hit.imageFiles = imgFiles;
    if (c.h) seenHash.set(c.h, hit);
    hits.push(hit);
  }
  const result = { ok: true, hits: hits, scanned: totalDocs, collapsed: collapsed, masked: totalMasked };
  if (fuzzy) result.fuzzy = fuzzy;
  if (mineUnread) result.mineUnread = mineUnread;
  if (partial) result.partial = true;
  return result;
}

// ---- semantic search -----------------------------------------------------------------------

// A bounded min-heap of the best candidates. The semantic scan touches every chunk in the
// index, so it must not allocate one object per chunk nor sort the whole list: the heap keeps
// only the `cap` best and costs O(log cap) per candidate that beats the current worst.
//
// The order is (score desc, source place asc, row asc) — the same order a stable
// sort over the full scan's list (`keys`) produces. Two conversations can hold
// the very same text and therefore score identically, and the earlier one has to
// stay in front.
function heapWorse(a, b) {
  if (a.score !== b.score) return a.score < b.score;
  if (a.place !== b.place) return a.place > b.place;
  return a.row > b.row;
}

function heapPush(heap, item) {
  heap.push(item);
  let i = heap.length - 1;
  while (i > 0) {
    const parent = (i - 1) >> 1;
    if (!heapWorse(heap[i], heap[parent])) break;
    const swap = heap[parent];
    heap[parent] = heap[i];
    heap[i] = swap;
    i = parent;
  }
}

function heapPop(heap) {
  const top = heap[0];
  const last = heap.pop();
  if (heap.length) {
    heap[0] = last;
    let i = 0;
    for (;;) {
      const left = i * 2 + 1;
      const right = left + 1;
      let worst = i;
      if (left < heap.length && heapWorse(heap[left], heap[worst])) worst = left;
      if (right < heap.length && heapWorse(heap[right], heap[worst])) worst = right;
      if (worst === i) break;
      const swap = heap[worst];
      heap[worst] = heap[i];
      heap[i] = swap;
      i = worst;
    }
  }
  return top;
}

function bitsFile(lctx, hash) {
  return path.join(spaceDir(lctx, hash), 'bits.bin');
}

// The configured candidate budget. A positive `conv.bitsCandidates` is used as
// given; the 0.5% / at least 3,000 rule belongs to the default only.
function bitsWantOf(ctx, records) {
  const cfg = Number(cfgGet(ctx, 'conv.bitsCandidates', 0)) || 0;
  const max = Math.max(1, records);
  if (cfg > 0) return Math.min(cfg, max);
  let want = Math.ceil(records * 0.005);
  want = Math.max(3000, want);
  return Math.min(want, max);
}

function bitsOf(ctx, chosen, isRaw) {
  const parsed = _convbits.read(bitsFile(ctx, chosen.hash));
  if (!parsed) return null;
  if (parsed.spaceHash !== chosen.hash || parsed.layer !== (isRaw ? 'raw' : 'main')) return null;
  return parsed;
}

function spaceRowsOf(ctx, chosen, isRaw, inLegacy) {
  if (inLegacy) return null;
  const spaceDoc = readSpaceVec(ctx, chosen.hash);
  const rows = Object.assign(Object.create(null), (spaceDoc && spaceDoc.rows) || {});
  if (isRaw) {
    const journal = readRawJournal(ctx, chosen.hash);
    if (journal) {
      journal.forEach((v, id) => {
        if (v) rows[id] = v;
        else delete rows[id];
      });
    }
  }
  return rows;
}

// The row behind a source's vectors in the chosen space, and how many of these belong to the present chunks: only an
// index below `usable` may be scored or shown, one after it stands for another text. -> { row, usable } or null
function presentRowOf(ctx, meta, id, isRaw, inLegacy, spRows, chosenHash) {
  const src = meta.sources[id];
  if (!src) return null;
  if (inLegacy) {
    const own = legacyRowOf(ctx, id, src);
    return own && own.row.space === chosenHash ? own : null;
  }
  const r = spRows && spRows[id];
  if (!r || !r.dim || !r.count) return null;
  // The raw layer keeps no chunk hashes: its rows are only added to, and `count` is what they hold.
  const usable = isRaw ? null : _convsummary.usableOf(r, src);
  if (usable === 0) return null;
  return { row: r, usable: usable === null ? r.count : usable };
}

function chunkHashesOf(meta, id, row) {
  const src = meta.sources[id];
  return (row && row.chunkHashes) || (src && src.chunkHashes) || [];
}

// The present sources of the chosen space, with the values that decide a bits
// entry's validity. This reads meta and the space rows only, never a vector file.
function presentOf(ctx, meta, keys, isRaw, inLegacy, spRows, chosenHash) {
  const out = [];
  for (let place = 0; place < keys.length; place++) {
    const id = keys[place];
    const own = presentRowOf(ctx, meta, id, isRaw, inLegacy, spRows, chosenHash);
    if (!own) continue;
    const row = own.row;
    out.push({
      id: id,
      dim: row.dim,
      count: row.count, // of the vector file, like the sig: an entry of the bits file stays valid when the text grows
      usable: own.usable,
      chunkHashes: chunkHashesOf(meta, id, row),
      sig: sigInSummary(meta.sources[id], row),
      place: place, // in the order of the search list, which decides between equal scores
    });
  }
  return out;
}

// The sig a summary holds ready; undefined: make it from the hashes; null: the hashes are known only to a file this
// search did not read, so the source counts as changed and is scanned exactly.
function sigInSummary(src, row) {
  if (row.sig) return row.sig;
  if (Array.isArray(row.chunkHashes) || Array.isArray(src.chunkHashes)) return undefined;
  return row.hashesSum || src.hashesSum ? null : undefined;
}

function presentSig(entry, chosenHash) {
  if (entry.sig !== undefined) return entry.sig;
  return _convbits.sigOf({
    spaceHash: chosenHash,
    dim: entry.dim,
    count: entry.count,
    chunkHashes: entry.chunkHashes,
  });
}

function buildBitsForLayer(ctx, meta, chosen, isRaw, inLegacy, eqOpts) {
  const file = bitsFile(ctx, chosen.hash);
  const spRows = spaceRowsOf(ctx, chosen, isRaw, inLegacy);
  const present = presentOf(ctx, meta, Object.keys(meta.sources), isRaw, inLegacy, spRows, chosen.hash);
  const want = {
    spaceHash: chosen.hash,
    layer: isRaw ? 'raw' : 'main',
    dims: chosen.dims || 0,
    present: present,
    summary: {
      model: chosen.model || null,
      host: chosen.host || null,
      staleModel: (meta.embedding && meta.embedding.space !== chosen.hash && meta.embedding.model) || null,
    },
    now: (eqOpts && eqOpts.now) || (ctx.now && ctx.now()) || new Date().toISOString(),
    readSource: function (id) {
      const own = presentRowOf(ctx, meta, id, isRaw, inLegacy, spRows, chosen.hash);
      if (!own) return null;
      const r = own.row;
      if (inLegacy) {
        const vecs = loadVectors(ctx, id, r);
        return vecs ? { dim: r.dim, vectors: vecs } : null;
      }
      const vecs = loadSpaceVectors(ctx, chosen.hash, id, r, isRaw ? 'f16' : 'f32');
      return vecs ? { dim: r.dim, vectors: vecs } : null;
    },
  };
  return _convbits.build(file, want);
}

// A bits build happens at the end of a normal or an --embed-only run, also when
// the run stopped on its time limit. It never runs after a memory stop or while
// embedding is paused: those leave the old file in place for the next run.
function bitsBuildAllowed(report) {
  if (!report) return true;
  if (report.paused) return false;
  if (report.embedding && report.embedding.paused) return false;
  if (report.stopped && (report.stopped.reason === 'memory' || report.stopped.reason === 'paused')) return false;
  return true;
}

async function buildBitsNow(ctx, opts) {
  const out = { main: null, raw: null };
  for (const layer of ['main', 'raw']) {
    const lctx = layer === 'raw' ? rawCtx(ctx) : ctx;
    const meta = readMeta(lctx);
    if (!meta) continue;
    const chosen = resolveSearchSpace(lctx, opts);
    if (!chosen) continue;
    const legHash = legacySpaceHashOf(lctx, meta);
    const inLegacy = !!legHash && legHash === chosen.hash && !fs.existsSync(spaceVecPath(lctx, chosen.hash));
    try {
      out[layer] = buildBitsForLayer(lctx, meta, chosen, layer === 'raw', inLegacy, opts);
    } catch (e) {
      out[layer] = { ok: false, reason: 'build-failed', detail: (e && e.message) || String(e) };
    }
  }
  return out;
}

function scoreFullScan(ctx, meta, keys, chosen, qv, inLegacy, isRaw, spRows, want) {
  const heap = [];
  let covered = 0;
  let observedDim = 0;
  let scanned = 0;
  let qCache = null;
  for (let k = 0; k < keys.length; k++) {
    const entry = keys[k];
    const id = typeof entry === 'string' ? entry : entry && entry.id;
    const place = typeof entry === 'string' ? k : entry && entry.place != null ? entry.place : k;
    if (!id) continue;
    const own = presentRowOf(ctx, meta, id, isRaw, inLegacy, spRows, chosen.hash);
    if (!own) continue;
    const vecs = inLegacy
      ? loadVectors(ctx, id, own.row)
      : loadSpaceVectors(ctx, chosen.hash, id, own.row, isRaw ? 'f16' : 'f32');
    if (!vecs) continue;
    const dim = own.row.dim;
    const count = own.usable;
    if (!observedDim) observedDim = dim;
    covered++;
    scanned += count;
    if (!qCache || qCache.dim !== dim) {
      const q = new Float64Array(dim);
      let nn = 0;
      for (let j = 0; j < dim; j++) {
        const b = qv[j] || 0;
        q[j] = b;
        nn += b * b;
      }
      qCache = { dim: dim, q: q, norm: Math.sqrt(nn) };
    }
    const q = qCache.q;
    const qn = qCache.norm;
    for (let i = 0; i < count; i++) {
      let dot = 0,
        na = 0;
      const base = i * dim;
      for (let j = 0; j < dim; j++) {
        const a = vecs[base + j];
        dot += a * q[j];
        na += a * a;
      }
      const score = na && qn ? dot / (Math.sqrt(na) * qn) : 0;
      if (score > 0) {
        const item = { id: id, i: i, row: i, score: score, place: place };
        if (heap.length < want) heapPush(heap, item);
        else if (heapWorse(heap[0], item)) {
          heapPop(heap);
          heapPush(heap, item);
        }
      }
    }
  }
  const scored = [];
  while (heap.length) scored.push(heapPop(heap));
  scored.reverse();
  return { scored: scored, covered: covered, observedDim: observedDim, scanned: scanned };
}

function vecSpecOf(ctx, meta, chosen, id, isRaw, inLegacy, spRows) {
  const own = presentRowOf(ctx, meta, id, isRaw, inLegacy, spRows, chosen.hash);
  if (!own) return null;
  const r = own.row;
  if (inLegacy) {
    return { file: vecFileOf(ctx, id, r), dim: r.dim, count: own.usable, dtype: r.dtype === 'f16' ? 'f16' : 'f32' };
  }
  return {
    file: spaceVectorPath(ctx, chosen.hash, id, isRaw ? 'f16' : 'f32'),
    dim: r.dim,
    count: own.usable,
    dtype: isRaw ? 'f16' : 'f32',
  };
}

// The wanted rows of one source, one read each. A missing file, a short row or a read error leaves rows out, like a
// missing vector file in the full scan.
function rowPlan(spec, rowList) {
  const size = spec.dim * (spec.dtype === 'f16' ? 2 : 4);
  return rowList.filter((row) => row >= 0 && row < spec.count).map((row) => ({ row: row, at: row * size, size: size }));
}

function rowOf(spec, ab) {
  return spec.dtype === 'f16' ? decodeF16(Buffer.from(ab)) : new Float32Array(ab);
}

function readRowsSync(spec, rowList) {
  const out = new Map();
  let fd = null;
  try {
    fd = fs.openSync(spec.file, 'r');
    for (const p of rowPlan(spec, rowList)) {
      const ab = new ArrayBuffer(p.size);
      if (fs.readSync(fd, new Uint8Array(ab), 0, p.size, p.at) === p.size) out.set(p.row, rowOf(spec, ab));
    }
  } catch {
    /* the rest of this source is left out */
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
  return out;
}

async function readRowsAsync(spec, rowList) {
  const out = new Map();
  let fd = null;
  try {
    fd = await fsOpen(spec.file, 'r');
    for (const p of rowPlan(spec, rowList)) {
      const ab = new ArrayBuffer(p.size);
      const got = await fsRead(fd, new Uint8Array(ab), 0, p.size, p.at);
      if (got.bytesRead === p.size) out.set(p.row, rowOf(spec, ab));
    }
  } catch {
    /* the rest of this source is left out */
  } finally {
    if (fd !== null) fs.close(fd, () => {});
  }
  return out;
}

const ROWS_SYNC_MS = 100;
const ROWS_AT_ONCE = 32;

// A few thousand rows from nearly as many files. When the files are in memory, one plain read after the other is ten
// times faster than handing each to the thread pool; when they come from a slow disk, the pool reads several at once.
// So: plain reads for a tenth of a second, and the pool for whatever is left then.
async function loadCandidateVectors(ctx, meta, chosen, cands, isRaw, inLegacy, spRows, syncMs) {
  const grouped = new Map();
  for (const c of cands) {
    let list = grouped.get(c.id);
    if (!list) {
      list = [];
      grouped.set(c.id, list);
    }
    list.push(c.row);
  }
  const ids = Array.from(grouped.keys());
  const results = new Map();
  const specOf = (id) => vecSpecOf(ctx, meta, chosen, id, isRaw, inLegacy, spRows);
  const keep = function (id, spec, rows) {
    if (rows.size) results.set(id, { dim: spec.dim, rows: rows });
  };
  let next = 0;
  const until = performance.now() + (syncMs === undefined ? ROWS_SYNC_MS : syncMs);
  while (next < ids.length && performance.now() < until) {
    const id = ids[next++];
    const spec = specOf(id);
    if (spec) keep(id, spec, readRowsSync(spec, grouped.get(id)));
  }
  async function worker() {
    while (next < ids.length) {
      const id = ids[next++];
      const spec = specOf(id);
      if (spec) keep(id, spec, await readRowsAsync(spec, grouped.get(id)));
    }
  }
  const running = [];
  for (let k = Math.min(ROWS_AT_ONCE, ids.length - next); k > 0; k--) running.push(worker());
  await Promise.all(running);
  return results;
}

async function scoreCandidates(ctx, meta, chosen, cands, qv, isRaw, inLegacy, spRows, want, syncMs) {
  const t0 = Date.now();
  const loaded = await loadCandidateVectors(ctx, meta, chosen, cands, isRaw, inLegacy, spRows, syncMs);
  const scored = [];
  const covered = new Set();
  const unreadIds = new Set();
  let unread = 0;
  let observedDim = 0;
  let qCache = null;
  for (const c of cands) {
    const got = loaded.get(c.id);
    if (!got) {
      unread++;
      unreadIds.add(c.id);
      continue;
    }
    const vec = got.rows.get(c.row);
    if (!vec) {
      unread++;
      unreadIds.add(c.id);
      continue;
    }
    covered.add(c.id);
    if (!observedDim) observedDim = got.dim;
    if (!qCache || qCache.dim !== got.dim) {
      const q = new Float64Array(got.dim);
      let nn = 0;
      for (let j = 0; j < got.dim; j++) {
        const b = qv[j] || 0;
        q[j] = b;
        nn += b * b;
      }
      qCache = { dim: got.dim, q: q, norm: Math.sqrt(nn) };
    }
    const q = qCache.q;
    const qn = qCache.norm;
    let dot = 0;
    let na = 0;
    for (let j = 0; j < got.dim; j++) {
      const a = vec[j];
      dot += a * q[j];
      na += a * a;
    }
    const score = na && qn ? dot / (Math.sqrt(na) * qn) : 0;
    if (score > 0) scored.push({ id: c.id, i: c.row, row: c.row, score: score, place: c.place });
  }
  scored.sort((a, b) => b.score - a.score || a.place - b.place || a.row - b.row);
  if (scored.length > want) scored.length = want;
  return {
    scored: scored,
    covered: covered.size,
    unread: unread,
    unreadSources: unreadIds.size,
    observedDim: observedDim,
    ms: Date.now() - t0,
  };
}

function mergeScored(a, b, want) {
  const merged = (a || []).concat(b || []);
  merged.sort((x, y) => y.score - x.score || x.place - y.place || x.row - y.row);
  if (merged.length > want) merged.length = want;
  return merged;
}

// The vector of the query from the server of `chosen`: { qv } or { reason, detail? }. One search asks a server once,
// whatever it answers: `reads.asked` keeps that for the raw layer and for a search that starts over.
async function queryVector(ctx, query, chosen, opts, reads) {
  if (!reads.asked) reads.asked = new Map();
  if (reads.asked.has(chosen.hash)) return reads.asked.get(chosen.hash);
  let got;
  try {
    const qEmbedOpts = {
      url: chosen.url,
      model: chosen.model,
      post: opts.post,
      timeoutMs: opts.timeoutMs,
    };
    if (chosen.requestedDims > 0) qEmbedOpts.dimensions = chosen.requestedDims;
    if (chosen.queryInstruction) qEmbedOpts.instruction = chosen.queryInstruction;
    const qIn = prepareEmbedInput(query, chosen, { ctx: ctx, residualCheck: opts.residualCheck });
    if (chosen.remote && !qIn.clean) {
      got = { reason: 'embed-refused' };
    } else {
      const vectors = await _embed.embed([qIn.text], qEmbedOpts);
      const qv = vectors && vectors[0];
      got = Array.isArray(qv) && qv.length ? { qv: qv } : { reason: 'no-query-vector' };
    }
  } catch (e) {
    got = {
      reason: 'embed-failed',
      detail: (e && e.message) || String(e),
      silent: _embed.failureKind(e) === 'timeout',
    };
  }
  reads.asked.set(chosen.hash, got);
  return got;
}

async function semantic(ctx, query, opts) {
  opts = opts || {};
  const clock = typeof opts._now === 'function' ? opts._now : () => Math.round(performance.now());
  const readClock = () => {
    const t = clock();
    return typeof t === 'number' && Number.isFinite(t) ? t : null;
  };
  let lastT = readClock();
  let tStart = lastT;
  function tick() {
    const t = readClock();
    if (t === null) return 0;
    if (lastT === null) {
      tStart = lastT = t;
      return 0;
    }
    if (t <= lastT) return 0;
    const dt = t - lastT;
    lastT = t;
    return dt;
  }
  const reads = searchReads(opts);
  const meta = searchMeta(ctx, reads);
  if (!meta) return { ok: false, reason: 'no-index', hits: [] };
  const metaMs = tick();
  if (reads.chosen === undefined) reads.chosen = resolveSearchSpace(ctx, Object.assign({}, opts, { _read: reads }));
  const chosen = reads.chosen;
  if (!chosen) return { ok: false, reason: 'no-vectors', hits: [] };
  const isRaw = meta.layer === 'raw';
  const keys = activeSources(ctx, meta, opts);
  const legHash = legacySpaceHashOf(ctx, meta);
  const inLegacy = !!legHash && legHash === chosen.hash && !fs.existsSync(spaceVecPath(ctx, chosen.hash));
  const spaceDoc = inLegacy ? null : searchSpaceVec(ctx, chosen.hash, reads);
  const spJournal = !inLegacy && isRaw ? readRawJournal(ctx, chosen.hash) : null;
  let spRows = inLegacy ? null : (spaceDoc && spaceDoc.rows) || Object.create(null);
  if (spJournal && spJournal.size) {
    spRows = Object.assign(Object.create(null), spRows); // the shared copy stays as the file has it
    spJournal.forEach((v, id) => {
      if (v) spRows[id] = v;
      else delete spRows[id];
    });
  }
  const present = presentOf(ctx, meta, keys, isRaw, inLegacy, spRows, chosen.hash);
  if (!present.length) return { ok: false, reason: 'no-vectors', hits: [] };
  let totalVectors = 0;
  for (const p of present) totalVectors += p.usable;
  if (!totalVectors) return { ok: false, reason: 'no-vectors', hits: [] };
  let totalChunks = 0; // of the searched sources, with or without a vector
  for (const id of keys) totalChunks += meta.sources[id].chunks || 0;
  const spaceMs = tick();

  // Which sources the bits file still describes. A source whose present sig no
  // longer matches is not trusted: it is scanned exactly into the same result.
  // Only a missing or cut file, or more than a tenth of the vectors without a
  // valid entry, means the full scan.
  let bits = null;
  let validIds = null;
  let invalid = present;
  let validVectors = 0;
  let bitsMs = 0;
  if (!opts.exact && !opts.fullScan) {
    bits = bitsOf(ctx, chosen, isRaw);
    if (bits) {
      validIds = [];
      invalid = [];
      for (const p of present) {
        const e = bits.byId.get(p.id);
        if (e && e.count === p.count && e.sig === presentSig(p, chosen.hash)) {
          validIds.push({ id: p.id, place: p.place, rows: p.usable });
          validVectors += p.usable;
        } else {
          invalid.push(p);
        }
      }
      const invalidVectors = totalVectors - validVectors;
      if (!validIds.length || invalidVectors / totalVectors > 0.1) {
        bits = null;
        validIds = null;
        invalid = present;
      }
    }
    bitsMs += tick();
  }

  // Do not ask the embedding endpoint for a query vector when no source has one: hybrid search
  // used to spend a network round-trip on every call and then silently rank by BM25 only.
  const asked = await queryVector(ctx, query, chosen, opts, reads);
  const queryMs = tick();
  if (!asked.qv) {
    const failed = { ok: false, reason: asked.reason, ...(asked.detail ? { detail: asked.detail } : {}), hits: [] };
    if (!chosen.fallback || reads.fallbackFailed || asked.reason === 'embed-refused') return failed;
    // One server can serve both models. If it said nothing until the time limit, a second try only doubles the wait.
    if (asked.silent && chosen.fallback.url === chosen.url) return failed;
    reads.chosen = chosen.fallback; // for the rest of this search, the raw layer too
    const r = await semantic(ctx, query, Object.assign({}, opts, { _read: reads }));
    if (!r.ok) {
      reads.chosen = chosen;
      reads.fallbackFailed = true;
      return failed;
    }
    const spent = { meta: metaMs, space: spaceMs, bits: bitsMs, query: queryMs };
    for (const k of Object.keys(spent)) {
      r.ms[k] += spent[k];
      r.ms.total += spent[k];
    }
    return Object.assign(r, { semanticFallback: { from: chosen.model, to: r.model, reason: asked.reason } });
  }
  const qv = asked.qv;
  // Score first, hydrate later. Building a snippet (and reading the chunk file) for every one of
  // ~120k chunks — almost all of which score > 0 on cosine — made one query take minutes. The
  // ranking only needs id/index/score; text is read for the top candidates that can reach the page.
  //
  // The sign-bit prefilter scores every row from its bytes, then only its best candidates get an
  // exact cosine. It is never trusted blindly: a missing, cut or outdated entry falls back to the
  // full scan, and `--exact` always does. More than 1% unreadable candidates also mean the full
  // scan, so a deleted vector file cannot quietly shrink the answer.
  const want = Math.max(50, (opts.limit || 10) * 20) * (opts.mine ? 5 : 1); // enough to survive diversify (and `mine`)
  let scored = null;
  let covered = 0;
  let observedDim = 0;
  let scanned = 0;
  let scan = 'full';
  let rowsMs = 0;
  let missing = false; // more than 1% of the listed vectors cannot be read
  let left = false; // the prefilter handed on only a part of the vectors
  if (bits) {
    const select = typeof opts._selectBits === 'function' ? opts._selectBits : _convbits.select; // a test's own ranking
    const cands = select(bits, qv, validIds, bitsWantOf(ctx, totalVectors));
    bitsMs += tick();
    left = cands.length < validVectors;
    let unreadSources = 0;
    let fallback = false;
    if (cands.length) {
      const ex = await scoreCandidates(
        ctx,
        meta,
        chosen,
        cands,
        qv,
        isRaw,
        inLegacy,
        spRows,
        want,
        opts._rowsSyncMs, // a test's own limit
      );
      if (ex.unread / cands.length > 0.01) {
        fallback = true;
        missing = true;
      } else {
        scored = ex.scored;
        unreadSources = ex.unreadSources;
        observedDim = ex.observedDim;
        scanned = validVectors;
      }
    } else {
      fallback = true; // valid sources but no candidate: the other sources alone are not the answer
    }
    if (!fallback) {
      if (invalid.length) {
        const inv = scoreFullScan(
          ctx,
          meta,
          invalid.map((p) => ({ id: p.id, place: p.place })),
          chosen,
          qv,
          inLegacy,
          isRaw,
          spRows,
          want,
        );
        scored = mergeScored(scored, inv.scored, want);
        if (!observedDim) observedDim = inv.observedDim;
        scanned += inv.scanned;
        covered = present.length - unreadSources - (invalid.length - inv.covered);
      } else {
        covered = present.length - unreadSources;
      }
      if (scored) scan = 'bits';
    } else {
      scored = null;
      covered = 0;
      observedDim = 0;
      scanned = 0;
      scan = 'full';
    }
    rowsMs += tick();
  }
  if (!scored) {
    const full = scoreFullScan(ctx, meta, keys, chosen, qv, inLegacy, isRaw, spRows, want);
    if (present.length - full.covered > present.length / 100) missing = true;
    scored = full.scored;
    covered = full.covered;
    observedDim = full.observedDim;
    scanned = full.scanned;
    scan = 'full';
    left = false;
    rowsMs += tick();
  }
  // The space was chosen from the lists. When the vectors they name are not on disk, look at the files and choose again.
  if (missing && !isRaw && reads.unchecked) {
    freshReads(reads, { full: true, recheck: true });
    return semantic(ctx, query, Object.assign({}, opts, { _read: reads }));
  }
  const needlesForQuery = needles(_bm25.tokenize(query), query);
  const chunkCache = new Map();
  const ownCache = new Map();
  const hits = [];
  // Hydrate only what can reach the page: one chunk per conversation until the page is full.
  // Reading a chunk file costs a file read plus a JSON parse per line, and most of the top
  // candidates belong to a conversation that is already on the page.
  const cap = opts.perConv == null ? 1 : Math.max(1, opts.perConv);
  const page = opts.limit || 10;
  const seen = Object.create(null);
  // Same duplicate collapse as the lexical side: identical chunk text in a forked session
  // scores identically, so the page would otherwise repeat itself.
  const seenHash = new Map();
  let collapsed = 0;
  let totalMasked = 0;
  for (const h of scored) {
    if (hits.length >= page) break;
    const used = seen[h.id] || 0;
    if (used >= cap || !isShown(meta.sources[h.id], opts)) continue;
    let chunks = chunkCache.get(h.id);
    if (!chunks) {
      chunks = readChunks(chunkPath(ctx, h.id));
      chunkCache.set(h.id, chunks);
    }
    const c = chunks[h.i];
    if (!c) continue;
    const shown = hitText(chunks, h.i, opts, ownCache, h.id);
    if (!shown) continue;
    const away = opts.maskText ? filledText(chunks, h.i, opts) : '';
    if (opts.maskText && !hasShown(away)) continue;
    const twin = c.h && seenHash.get(c.h);
    if (twin) {
      foldTwin(twin, h.id);
      collapsed++;
      continue;
    }
    const src = meta.sources[h.id];
    seen[h.id] = used + 1;
    const maskedBody = _convmask.maskConvOutput(shown);
    const maskedTitle = shownTitle(src, opts);
    const hitMasked = maskedBody.count + maskedTitle.count;
    totalMasked += hitMasked;
    if (opts._maskMap instanceof Map) opts._maskMap.set((opts._layer || 'main') + '\0' + h.id + '\0' + c.n, hitMasked);
    const hit = {
      id: h.id,
      app: src.app,
      surface: src.surface || null,
      title: maskedTitle.text,
      cwd: src.cwd,
      updatedAt: src.updatedAt,
      account: src.account || null,
      accountConfidence: src.accountConfidence || null,
      chunk: c.n,
      role: opts.mine ? 'user' : c.role,
      ts: c.ts,
      score: h.score,
      chunkHash: c.h || null,
      alsoIn: [],
      snippet: makeSnippet(opts.maskText ? _remoteview.showNotes(away) : maskedBody.text, needlesForQuery),
    };
    if (src.parentId) hit.parentId = src.parentId;
    // A raw-layer chunk names the tool its item came from (FAB-2914 D3: raw vectors).
    if (c.t) hit.tool = c.t;
    const imgFiles = chunkImageFiles(ctx, opts.maskText && !opts.toolContent ? shownChunk(c) : c);
    if (imgFiles) hit.imageFiles = imgFiles;
    if (c.h) seenHash.set(c.h, hit);
    hits.push(hit);
  }
  const textMs = tick();
  // Only the nearest chunks were read. With `mine`, or when a few long conversations hold them all, they can leave the page
  // short although more would match. `_page`: how many hits the caller shows of a wider list.
  const partial = hits.length < (opts._page || page) && (left || scored.length >= want);
  return {
    ok: true,
    mode: 'semantic',
    hits: hits,
    ...(partial ? { partial: true } : {}),
    collapsed: collapsed,
    masked: totalMasked,
    coverage: { sources: covered, total: keys.length, chunks: totalChunks },
    model: chosen.model,
    space: { model: chosen.model, dims: observedDim || qv.length || chosen.dims || null },
    scan: scan,
    vectors: scanned,
    ms: {
      meta: metaMs,
      space: spaceMs,
      query: queryMs,
      bits: bitsMs,
      rows: rowsMs,
      text: textMs,
      total: lastT !== null && tStart !== null ? lastT - tStart : 0,
    },
  };
}

// Reciprocal Rank Fusion: independent rankings are combined by position, so scores from
// BM25 and cosine (different scales) never have to be comparable.
//
// The weight per list decides who leads. By default (RRF_WEIGHTS) the semantic list is deliberately
// lighter than the lexical one: on a real corpus of 1856 conversations BM25 is the sharper
// retriever, and a vector-only hit must never push a BM25 hit off the page. A hybrid search passes
// the weights of the model it searched with (rrfWeightsFor).
function rrf(lists, limit, perConv, weights) {
  const byId = Object.create(null);
  lists.forEach((hits, li) => {
    const w = weights && weights[li] != null ? weights[li] : RRF_WEIGHTS[li] != null ? RRF_WEIGHTS[li] : 1;
    (hits || []).forEach((h, i) => {
      const key = h.id + '#' + h.chunk;
      const cur = byId[key];
      const add = w / (RRF_K + i + 1);
      if (cur) {
        cur.rrf += add;
        cur.sources[li] = true;
        if (h.score > cur.score) Object.assign(cur, { score: h.score, snippet: h.snippet || cur.snippet });
      } else {
        byId[key] = Object.assign({}, h, { rrf: add, sources: { [li]: true } });
      }
    });
  });
  const out = Object.keys(byId).map((k) => byId[k]);
  out.sort((a, b) => b.rrf - a.rrf);
  // The two lists collapse duplicates inside themselves, but the same text can still arrive
  // once from each list. Fold it here too, before `perConv` spends page slots on it.
  const seenHash = new Map();
  const unique = [];
  let collapsed = 0;
  for (const h of out) {
    if (h.chunkHash) {
      const twin = seenHash.get(h.chunkHash);
      if (twin) {
        foldTwin(twin, h.id);
        collapsed++;
        continue;
      }
      seenHash.set(h.chunkHash, h);
    }
    unique.push(h);
  }
  return {
    hits: diversify(unique, perConv)
      .slice(0, limit || 10)
      .map((h) => Object.assign(h, { score: h.rrf })),
    collapsed: collapsed,
  };
}

// A chunk without the labels that stand in what a tool wrote.
function shownChunk(c) {
  const text = _remoteview.filled(String(c.text || ''), c.tr);
  const seen = new Set(_images.labelHashes(text));
  const images = (c.images || []).filter((im) => im && im.hash && seen.has(im.hash.slice(0, _images.LABEL_HASH)));
  return { text: text, images: images };
}

// FAB-2914 D1: the stored file behind every image a chunk labels. A chunk written with `images`
// names the full hashes; an older chunk only has labels, resolved by their 16-character prefix.
// `path` is null when the store does not hold the image (not read under the store yet).
function chunkImageFiles(ctx, c) {
  if (!c) return null;
  const dir = _images.storeDir(ctx.configDir);
  if (Array.isArray(c.images) && c.images.length)
    return c.images.map((im) => Object.assign({}, im, { path: _images.storeFind(dir, im.hash, im.mediaType) }));
  const hs = _images.labelHashes(c.text);
  if (!hs.length) return null;
  return hs.map((h16) => {
    const f = _images.storeFind(dir, h16);
    return f ? { hash: path.basename(f).split('.')[0], path: f } : { hash: null, prefix: h16, path: null };
  });
}

async function search(ctx, query, opts) {
  opts = opts || {};
  const mode = opts.mode || (opts.semantic ? 'semantic' : 'lexical');
  const maskMap = opts._maskMap instanceof Map ? opts._maskMap : new Map();
  const iopts = Object.assign({}, opts, { _maskMap: maskMap, _read: searchReads(opts) });
  if (iopts.hasImage) return searchImages(ctx, query, iopts, mode);
  iopts._read.keyed = true;
  let r;
  try {
    // The raw layer holds what tools and models wrote: with `mine` there is nothing of it to search.
    r =
      iopts.raw && !iopts.mine
        ? await searchLayers(ctx, query, iopts, mode)
        : await searchMode(ctx, query, iopts, mode);
  } finally {
    keyedSources = null;
  }
  if (!r || !r.hits) return r;
  if (iopts.account) {
    // activeSources() already narrows candidate sources to opts.account so the page fills up to
    // opts.limit; keep the hit-level filter and accountFiltered marker for callers.
    r.hits = r.hits.filter((h) => matchesAccount(h, iopts.account));
    r.accountFiltered = iopts.account;
  }
  return _convmask.maskSearchResult(r, maskMap);
}

// The raw layer's own ranking: lexical, or (FAB-2914 D3) the asked-for mode once raw vectors exist; a semantic ask
// with no raw vectors yet falls back to lexical, as the raw layer ranked before it had vectors.
async function rawRanking(rctx, query, opts, mode) {
  if (mode === 'lexical') return lexical(rctx, query, opts);
  const r = await searchMode(rctx, query, opts, mode);
  if (r.ok) return r;
  return lexical(rctx, query, opts);
}

// FAB-2914 D2: `raw` searches the raw layer too. The main layer ranks as it always does; the raw layer is ranked
// lexically (its vectors come with D3); the two lists are fused by rank (the same RRF constant, equal weights),
// and every hit names its layer. A conversation may appear once per layer.
async function searchLayers(ctx, query, opts, mode) {
  const page = opts.limit || 10;
  const reads = opts._read;
  if (mode !== 'lexical') reads.chosen = resolveSearchSpace(ctx, opts); // the main layer's choice holds for the raw one
  const wide = Object.assign({}, opts, {
    raw: false,
    limit: Math.max(page, 50),
    _page: opts._page || page,
  });
  const main = await searchMode(ctx, query, Object.assign({}, wide, { _layer: 'main' }), mode);
  const rctx = rawCtx(ctx);
  const raw = searchMeta(rctx, reads)
    ? await rawRanking(rctx, query, Object.assign({}, wide, { _layer: 'raw' }), mode)
    : { ok: true, hits: [], scanned: 0, reason: 'no-raw-layer' };
  if (!main.ok && main.reason !== 'no-index') return main;
  const scored = new Map();
  const add = (hits, layer) =>
    (hits || []).forEach((h, i) => {
      const k = layer + '\0' + h.id + '\0' + h.chunk;
      const cur = scored.get(k);
      const w = 1 / (RRF_K + i + 1);
      if (cur) cur.rrf += w;
      else scored.set(k, Object.assign({}, h, { layer: layer, rrf: w }));
    });
  add(main.ok ? main.hits : [], 'main');
  add(raw.ok ? raw.hits : [], 'raw');
  const all = Array.from(scored.values()).sort((x, y) => y.rrf - x.rrf);
  const cap = opts.perConv == null ? 1 : Math.max(1, opts.perConv);
  const used = new Map();
  const hits = [];
  for (const h of all) {
    if (hits.length >= page) break;
    const k = h.layer + '\0' + h.id;
    const n = used.get(k) || 0;
    if (n >= cap) continue;
    used.set(k, n + 1);
    hits.push(Object.assign(h, { score: h.rrf }));
  }
  hits.forEach((h) => delete h.rrf);
  const out = Object.assign({}, main.ok ? main : { ok: true, hits: [] }, {
    ok: true,
    hits: hits,
    layers: ['main', 'raw'],
    raw: {
      scanned: raw.scanned || 0,
      hits: (raw.hits || []).length,
      reason: raw.reason || null,
      ...(raw.weights ? { weights: raw.weights } : {}),
    },
  });
  if (!out.space && raw.space) {
    out.space = raw.space;
    if (raw.semanticFallback) out.semanticFallback = raw.semanticFallback;
  }
  if (raw.partial) out.partial = true;
  if (!main.ok) out.mainReason = main.reason;
  return out;
}

// `--has-image`: the same ranking over a wider page, kept to chunks whose text carries an image
// label (FAB-665), each hit naming the labels it holds. The index stores only labels, so this
// reads chunk text, never image bytes.
async function searchImages(ctx, query, opts, mode) {
  const limit = opts.limit || 10;
  const wide = Object.assign({}, opts, { hasImage: false, limit: Math.max(limit * 10, 100), _page: null });
  const r = await search(ctx, query, wide);
  if (!r || !r.ok || !r.hits) return r;
  const cache = new Map();
  const kept = [];
  for (const h of r.hits) {
    if (!cache.has(h.id)) cache.set(h.id, readChunks(chunkPath(ctx, h.id)));
    const c = cache.get(h.id)[h.chunk];
    const ls = c ? _images.labels((opts.maskText && !opts.toolContent ? shownChunk(c) : c).text) : [];
    if (!ls.length) continue;
    kept.push(Object.assign({}, h, { images: ls }));
    if (kept.length >= limit) break;
  }
  const out = Object.assign({}, r, { hits: kept, hasImage: true, mode: r.mode || mode });
  // The labels are looked for after the wide page was filled, so behind a full one there can be more.
  if (kept.length >= (opts._page || limit)) delete out.partial;
  else if (r.hits.length >= wide.limit) out.partial = true;
  return _convmask.maskSearchResult(out, opts._maskMap);
}

async function searchMode(ctx, query, opts, mode) {
  if (mode === 'lexical') return lexical(ctx, query, opts);
  if (mode === 'semantic') return semantic(ctx, query, opts);
  if (mode === 'hybrid') {
    // Independent retrievers: run them together so a hybrid is not the sum of both latencies.
    const page = opts.limit || 10;
    const wide = Object.assign({}, opts, { limit: Math.max(page, 50), _page: opts._page || page });
    const both = await Promise.all([lexical(ctx, query, wide), semantic(ctx, query, wide)]);
    const lex = both[0];
    const sem = both[1];
    if (!sem.ok) {
      // `lex` ran wide (max(limit,50)) so that fusion would have enough candidates to survive
      // diversify. With no semantic list there is nothing to fuse, so cut back to the page the
      // caller asked for — otherwise `--limit 3` silently printed 50 results.
      const hits = lex.hits.slice(0, page);
      // Each kept hit already carries the twins folded into it, so counting them here stays
      // honest about this page (twins folded into hits beyond the cut are not claimed).
      let collapsed = 0;
      for (const h of hits) collapsed += h.alsoIn ? h.alsoIn.length : 0;
      // Say what actually ranked: an agent/user reading `mode` must not believe vectors were used
      // when the endpoint was never asked (no-vectors) or failed.
      return Object.assign({}, lex, {
        mode: 'lexical',
        hits: hits,
        collapsed: collapsed,
        semanticError: sem.reason,
        semanticDetail: sem.detail || null,
      });
    }
    // `vectors` counts what was really scored; a file missing on disk is left out of it by the full scan.
    const complete = sem.coverage.chunks > 0 && sem.vectors / sem.coverage.chunks >= RRF_LEAD_COVERAGE;
    const weights = complete ? rrfWeightsFor(sem.space.model) : RRF_WEIGHTS;
    const fused = rrf([lex.hits, sem.hits], opts.limit || 10, opts.perConv, weights);
    const out = {
      ok: true,
      hits: fused.hits,
      mode: 'hybrid',
      collapsed: (lex.collapsed || 0) + (sem.collapsed || 0) + (fused.collapsed || 0),
      semanticCoverage: sem.coverage,
      space: sem.space || null,
      scan: sem.scan || null,
      vectors: sem.vectors || 0,
      ms: sem.ms || null,
    };
    if (sem.space) out.semanticSpace = sem.space;
    if (sem.semanticFallback) out.semanticFallback = sem.semanticFallback;
    out.weights = weights.slice();
    if (lex.fuzzy) out.fuzzy = lex.fuzzy;
    if (lex.mineUnread) out.mineUnread = lex.mineUnread;
    if (lex.partial || sem.partial) out.partial = true;
    return out;
  }
  return { ok: false, reason: 'bad-mode', hits: [] };
}

// ---- context pack --------------------------------------------------------------------------

function expandHit(ctx, hit, opts) {
  // A raw-layer hit reads the raw layer, and its neighbours only within the same item (FAB-2914 D2).
  const raw = hit.layer === 'raw';
  const lctx = raw ? rawCtx(ctx) : ctx;
  const meta = opts && opts._read ? searchMeta(lctx, opts._read) : readMeta(lctx);
  if (!meta || !meta.sources[hit.id] || !isShown(meta.sources[hit.id], opts || {})) return null;
  const chunks = readChunks(chunkPath(lctx, hit.id));
  const span = Math.max(0, Number(opts && opts.expand) || 0);
  let from = Math.max(0, hit.chunk - span);
  let to = Math.min(chunks.length - 1, hit.chunk + span);
  if (from > to || !chunks[hit.chunk]) return null;
  if (raw) {
    const ih = chunks[hit.chunk].ih;
    while (from < hit.chunk && chunks[from].ih !== ih) from++;
    while (to > hit.chunk && chunks[to].ih !== ih) to--;
  }
  const parts = [];
  let maskedCount = 0;
  for (let i = from; i <= to; i++) {
    const mr = _convmask.maskConvOutput(chunks[i].text);
    maskedCount += mr.count;
    parts.push(
      opts && opts.maskText
        ? shownText(chunks, i, { maskText: opts.maskText, toolContent: opts.toolContent })
        : mr.text,
    );
  }
  const src = meta.sources[hit.id];
  const titleRes = shownTitle(src, opts || {});
  maskedCount += titleRes.count;
  if (opts && opts.stats) opts.stats.masked = (opts.stats.masked || 0) + maskedCount;
  const out = {
    source: Object.assign({}, src, { title: titleRes.text }),
    text: parts.join('\n\n'),
    from: from,
    to: to,
  };
  if (raw) {
    out.layer = 'raw';
    out.kind = chunks[hit.chunk].k || null;
    out.tool = chunks[hit.chunk].t || null;
  }
  return out;
}

// A portable RAG context block: stable headings, source ids, paths and dates, char-budgeted.
function contextPack(ctx, query, hits, opts) {
  opts = opts || {};
  const budget = Number(opts.budget) || 12000;
  const expand = opts.expand == null ? 1 : Number(opts.expand);
  const stats = opts.stats || { masked: 0 };
  const qRes = _convmask.maskConvOutput(query);
  stats.masked = (stats.masked || 0) + qRes.count;
  const lines = [
    '# Conversation context',
    '',
    'Query: ' + qRes.text,
    'Retrieved from ' + (hits.length || 0) + ' local conversation chunks. Read-only; no conversation was uploaded.',
    ...(opts.orderLine ? [opts.orderLine] : []),
    '',
  ];
  let used = lines.join('\n').length;
  let n = 0;
  const reads = searchReads(null); // one copy of the index list for all hits
  for (const hit of hits) {
    const ex = expandHit(ctx, hit, {
      expand: expand,
      stats: stats,
      _read: reads,
      maskText: opts.maskText,
      toolContent: opts.toolContent,
    });
    if (!ex) continue;
    const s = ex.source;
    const appLabel = s.app + (s.surface === 'subagent' ? ' (subagent)' : '');
    // A raw-layer block says what it is: machine output or the agent's own notes, not something a person said.
    const rawLabel = ex.layer === 'raw' ? ' (raw: ' + (ex.kind || 'item') + (ex.tool ? ' ' + ex.tool : '') + ')' : '';
    const head = [
      '## ' + (n + 1) + '. [' + appLabel + '] ' + s.title + rawLabel,
      'source: `' + s.id + '` · updated: ' + (s.updatedAt || '?') + (s.cwd ? ' · cwd: ' + s.cwd : ''),
      '',
    ].join('\n');
    let body = opts.maskText ? opts.maskText(ex.text) : ex.text; // before the cut below, see makeSnippet
    const room = budget - used - head.length;
    // Count the source only once it is actually included: `n` drives the "no chunks" line.
    if (room < 200) break;
    n++;
    if (body.length > room) body = body.slice(0, room) + '\n…[trimmed by keyflip]';
    lines.push(head + body + '\n');
    used += head.length + body.length + 1;
    if (used >= budget) break;
  }
  if (!n) lines.push('_No matching chunks._');
  return lines.join('\n');
}

function findBinaryOnPath(binName, env) {
  const pathStr = String((env && env.PATH) || '');
  if (!pathStr) return null;
  const exts = process.platform === 'win32' ? ['', '.exe', '.cmd', '.bat'] : [''];
  for (const dir of pathStr.split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = path.join(dir, binName + ext);
      try {
        if (!fs.statSync(candidate).isFile()) continue;
        fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      } catch {
        /* keep searching PATH */
      }
    }
  }
  return null;
}

function sortCountsObject(obj) {
  const out = {};
  for (const k of Object.keys(obj || {}).sort()) {
    out[k] = obj[k];
  }
  return out;
}

// Between two chunks of a gitleaks batch, so that no rule matches from one into the next. Rules cross a few blanks, up to
// five newlines (curl) or 300 characters (a Kubernetes secret); a private key goes on to the next `KEY-----` after 64 or
// more characters, so it ends in here and is dropped. The blank lines are where gitleaks itself may cut a long input.
const AUDIT_SEPARATOR = '\n\n' + '#'.repeat(300) + '\nKEY-----\n' + '#\n'.repeat(5) + '\n';
const AUDIT_SEPARATOR_LINES = AUDIT_SEPARATOR.split('\n').length - 1;

// Counts-only audit of the exact text embedInput() would send for a layer (main or raw).
// Never returns or logs chunk text, masked values, or digests.
async function auditEmbedInput(ctx, opts) {
  opts = opts || {};
  const layer = opts.layer == null ? 'main' : String(opts.layer).trim().toLowerCase();
  if (layer !== 'main' && layer !== 'raw') {
    throw new Error("unknown --layer '" + layer + "' (expected main or raw)");
  }
  let sample = null;
  if (opts.sample != null) {
    const n = Number(opts.sample);
    if (!Number.isInteger(n) || n < 1) {
      throw new Error('--sample needs a positive integer');
    }
    sample = n;
  }
  const baseSpace = buildSpaceOf(ctx, opts);
  const space = typeof opts.remote === 'boolean' ? Object.assign({}, baseSpace, { remote: opts.remote }) : baseSpace;
  const layerCtx = layer === 'raw' ? rawCtx(ctx) : ctx;
  const cDir = chunksDir(layerCtx);
  const embedInOpts = {
    ctx: ctx,
    embedMaskPii: opts.embedMaskPii,
    embedPiiCategories: opts.embedPiiCategories,
    piiCustom: opts.piiCustom,
    residualCheck: opts.residualCheck,
  };
  const cfg = resolveEmbedMaskConfig(space, embedInOpts);
  const env = opts.env || (ctx && ctx.env) || process.env;
  const gitleaksBin = opts.gitleaksBin || findBinaryOnPath('gitleaks', env);

  const maskedTotals = Object.create(null);
  const dirtyByCategory = Object.create(null);
  let chunksChecked = 0;
  let dirty = 0;

  // FAB-4806: gitleaks reads each batch from standard input, so the text never reaches the disk and a run stopped at any
  // point leaves nothing behind. A finding is reduced to safe fields (leakclass) before the next batch. No raw report is
  // kept; gitleaks runs with --redact.
  const wantFindings = !!opts.gitleaksFindings;
  const batchLimit = opts.gitleaksBatchBytes || 8 * 1024 * 1024;
  const progressEvery = opts.progressEveryMs || 5 * 60 * 1000;
  const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : null;
  let lastProgress = Date.now();
  let batchChunks = [];
  let batchIndex = [];
  let batchBytes = 0;
  let batchLine = 1;
  let glTotal = 0;
  let glError = null;
  let glMissing = false;
  const glByRule = Object.create(null);
  const glSummary = _leakclass.createSummary(opts.findingsMax);

  const runGitleaksBatch = () => {
    if (!batchChunks.length || glMissing) {
      batchChunks = [];
      batchIndex = [];
      batchBytes = 0;
      batchLine = 1;
      return;
    }
    const body = batchChunks.join(AUDIT_SEPARATOR) + '\n';
    const index = batchIndex;
    batchChunks = [];
    batchIndex = [];
    batchBytes = 0;
    batchLine = 1;
    // From the root folder, so no .gitleaks.toml or .gitleaksignore of the caller's folder applies.
    const res = childProcess.spawnSync(
      gitleaksBin,
      ['stdin', '--redact', '--no-banner', '--ignore-gitleaks-allow', '--report-format', 'json', '--report-path', '-'],
      {
        input: body,
        cwd: path.parse(process.cwd()).root,
        env: env,
        encoding: 'utf8',
        maxBuffer: 256 * 1024 * 1024,
        timeout: opts.gitleaksTimeoutMs || 600000,
      },
    );
    if (res.error && res.error.code === 'ENOENT') {
      glMissing = true;
      return;
    }
    if (res.error) {
      glError = 'gitleaks failed (' + (res.error.code || 'error') + ')';
      return;
    }
    if (res.status !== 0 && res.status !== 1) {
      glError = 'gitleaks failed (exit ' + res.status + ')';
      return;
    }
    // gitleaks ends with 1 both when it found something and when it could not start (a bad config). It prints `[]` for a
    // clean text, so no report means the batch was not scanned.
    let parsed = null;
    try {
      parsed = JSON.parse(String(res.stdout || ''));
    } catch {
      parsed = null;
    }
    if (!Array.isArray(parsed)) {
      glError = 'gitleaks gave no valid report (exit ' + res.status + ')';
      return;
    }
    let lines = null;
    for (const f of parsed) {
      if (!f || typeof f !== 'object') continue;
      const ruleId = String(f.RuleID || f.ruleID || f.ruleId || f.rule || 'unknown');
      const startLine = Number(f.StartLine);
      const hasLine = Number.isInteger(startLine) && startLine >= 1;
      let chunkId = 'unknown';
      if (hasLine) {
        // A match can start at the newline before its chunk and end at the one after it.
        const endLine = Math.max(startLine, Number(f.EndLine) || startLine);
        const at = Math.max(_leakclass.chunkAt(index, startLine), _leakclass.chunkAt(index, startLine + 1));
        if (at < 0 || endLine > index[at].end + 1) continue; // not in the text of one chunk
        chunkId = index[at].id;
      }
      glTotal++;
      glByRule[ruleId] = (glByRule[ruleId] || 0) + 1;
      if (!wantFindings) continue;
      let row;
      if (hasLine) {
        if (!lines) lines = body.split('\n');
        const region = _leakclass.findingRegion(lines, f);
        row = _leakclass.classifyFinding(region.text, region.startCol, region.endCol, ruleId);
      } else {
        row = _leakclass.classifyFinding('', NaN, NaN, ruleId);
      }
      glSummary.add(Object.assign({ chunkId: chunkId }, row));
    }
  };

  let gitleaksResult = null;
  let names = [];
  if (fs.existsSync(cDir)) {
    try {
      names = fs
        .readdirSync(cDir)
        .filter((f) => f.endsWith('.jsonl'))
        .sort();
    } catch {
      names = [];
    }
  }
  for (const [nameIdx, name] of names.entries()) {
    if (sample != null && chunksChecked >= sample) break;
    const chunks = readChunks(path.join(cDir, name));
    let ci = 0;
    for (const c of chunks) {
      if (sample != null && chunksChecked >= sample) break;
      ci++;
      const prep = prepareEmbedInput(c.text, space, embedInOpts);
      const maskedText = prep.text.slice(0, EMBED_MAX_CHARS);
      chunksChecked++;
      for (const k of Object.keys(prep.masked || {})) {
        const cnt = prep.masked[k] || 0;
        if (cnt > 0) maskedTotals[k] = (maskedTotals[k] || 0) + cnt;
      }
      if (!prep.clean) {
        dirty++;
        addRefusedCounts(dirtyByCategory, prep.residual);
      }
      if (gitleaksBin && !glMissing) {
        const nLines = maskedText.split('\n').length;
        const rawId = name.replace(/\.jsonl$/, '') + '#' + (Number.isInteger(c.n) ? c.n : ci);
        batchIndex.push({
          // `~` is in no safe name, so the fallback id of a file can never be the id of another one.
          id: /^[A-Za-z0-9._:#@-]{1,120}$/.test(rawId) ? rawId : '~file' + String(nameIdx + 1) + '#' + ci,
          start: batchLine,
          end: batchLine + nLines - 1,
        });
        batchLine += nLines - 1 + AUDIT_SEPARATOR_LINES;
        batchChunks.push(maskedText);
        batchBytes += Buffer.byteLength(maskedText, 'utf8') + AUDIT_SEPARATOR.length;
        if (batchBytes >= batchLimit) runGitleaksBatch();
      }
      if (onProgress && Date.now() - lastProgress >= progressEvery) {
        lastProgress = Date.now();
        onProgress({ chunksChecked: chunksChecked, dirty: dirty, gitleaks: glTotal });
      }
    }
  }
  if (gitleaksBin && chunksChecked > 0) runGitleaksBatch();
  if (gitleaksBin && !glMissing) {
    gitleaksResult = { total: glTotal, byRule: sortCountsObject(glByRule) };
    if (glError) gitleaksResult.error = glError;
    if (wantFindings) {
      gitleaksResult.findings = glSummary.rows();
      if (glSummary.dropped() > 0) gitleaksResult.findingsDropped = glSummary.dropped();
    }
  }

  return {
    ok: true,
    audit: true,
    layer: layer,
    remote: !!space.remote,
    embedMaskPii: cfg.mode,
    maskPiiActive: cfg.maskPii,
    sample: sample,
    chunksChecked: chunksChecked,
    masked: sortCountsObject(maskedTotals),
    dirty: dirty,
    dirtyByCategory: sortCountsObject(dirtyByCategory),
    gitleaks: gitleaksResult,
  };
}

// ---- FAB-4805: an external embedding run, local halves only ---------------------------------------------------
// `conv index --export-embed-input` writes the masked, clean, not yet embedded raw chunks as numbered files; a
// vector set made elsewhere (same model, float16 or float32) comes back through `--import-vectors`, which checks
// the files, then re-embeds a random sample locally and writes only when the sample agrees (parity gate). Both
// halves are local files: nothing here talks to a network host except the raw space's own embedding endpoint.
const EXTERNAL_LINES_PER_FILE = 50000;
const EXTERNAL_READ_CHUNKS = 2000; // chunks read at once from one source: a raw source can hold over 100000
// float16 keeps a vector only when its largest component is in this range: above it becomes Infinity, below it fades to 0.
const EXTERNAL_F16_MAX = 65504;
const EXTERNAL_F16_MIN = 1e-3;
const EXTERNAL_PARITY_SAMPLE = 64;
const EXTERNAL_PARITY_MEDIAN_MIN = 0.9999;
const EXTERNAL_PARITY_MIN_COS = 0.999;
const EXTERNAL_PARITY_BATCH = 16;
const EXTERNAL_LOCK_WAIT_MS = 10 * 60 * 1000; // an export is a long scan: it waits for a raw build rather than fail

function externalChunkId(sourceId, n) {
  return sourceId + '#' + n;
}

function parseExternalChunkId(id) {
  const s = String(id);
  const at = s.lastIndexOf('#');
  if (at <= 0) return null;
  const n = Number(s.slice(at + 1));
  if (!Number.isInteger(n) || n < 0 || String(n) !== s.slice(at + 1)) return null;
  return { source: s.slice(0, at), n: n };
}

function externalFileName(prefix, i, ext) {
  return prefix + '-' + String(i).padStart(4, '0') + '.' + ext;
}

// The raw layer's vector state for one space: committed rows with the pending journals folded in refused when any.
function externalRawState(ctx, space) {
  const rctx = rawCtx(ctx);
  const meta = readMeta(rctx);
  if (!meta) return { rctx: rctx, meta: null };
  const isLegacy = isLegacyBuildTarget(rctx, meta, space, readMeta(ctx));
  const spaceDoc = isLegacy ? null : readSpaceVec(rctx, space.hash);
  const pending = readRawJournal(rctx, isLegacy ? null : space.hash, null);
  const rowOf = function (id) {
    const s = meta.sources[id];
    if (!s || !s.chunks) return { count: 0, off: 0, dim: 0 };
    const v = isLegacy ? s.vec : spaceDoc && spaceDoc.rows && spaceDoc.rows[id];
    if (!v || !v.dim) return { count: 0, off: 0, dim: 0 };
    if (isLegacy ? v.dtype !== 'f16' || v.space !== space.hash : v.space && v.space !== space.hash) {
      return { count: 0, off: 0, dim: 0 };
    }
    const xf = isLegacy ? rawVectorPath(rctx, id) : spaceVectorPath(rctx, space.hash, id, 'f16');
    const count = v.count || 0;
    if (fileSize(xf) < v.dim * count * 2 || count > s.chunks || !(v.off >= 0) || v.off > (s.chunkBytes || 0)) {
      return { count: 0, off: 0, dim: 0 };
    }
    return { count: count, off: v.off || 0, dim: v.dim };
  };
  return { rctx: rctx, meta: meta, isLegacy: isLegacy, rowOf: rowOf, pending: pending };
}

// What a source looked like when the import read it: its chunk file and its committed vector row.
function externalSourceSnap(state, source) {
  const s = state.meta.sources[source];
  let mtime = 0;
  try {
    mtime = fs.statSync(chunkPath(state.rctx, source)).mtimeMs;
  } catch {
    /* no chunk file: the checks that read it say so */
  }
  return JSON.stringify([
    s && s.hash,
    s && s.chunks,
    s && s.chunkBytes,
    s && s.patternVersion,
    mtime,
    state.rowOf(source),
  ]);
}

// Walk a source's raw chunks from byte `off`, holding at most `batch` of them. `fn(g, i)` returns false to stop.
// Returns how many chunks `fn` saw, or null when the file cannot be read.
function walkRawChunks(file, off, end, max, batch, fn) {
  let seen = 0;
  let pos = off;
  while (seen < max) {
    const got = readRawChunks(file, pos, end, Math.min(batch, max - seen));
    if (!got) return null;
    if (!got.length) break;
    for (const g of got) {
      if (fn(g, seen++) === false) return seen;
    }
    pos = got[got.length - 1].end;
  }
  return seen;
}

// Scan plain text with gitleaks on standard input: the text never reaches the disk. gitleaks ends with 1 both when it
// found something and when it could not start (a bad config); only its report tells them apart, and it prints `[]` for
// a clean text, so no report is a failure.
function gitleaksFindings(text, bin, opts) {
  if (typeof opts.gitleaksRun === 'function') return opts.gitleaksRun(text);
  const res = childProcess.spawnSync(
    bin,
    ['stdin', '--redact', '--no-banner', '--ignore-gitleaks-allow', '--report-format', 'json', '--report-path', '-'],
    {
      input: text,
      cwd: path.parse(process.cwd()).root, // no .gitleaks.toml or .gitleaksignore of the caller's folder
      env: opts.env || process.env,
      encoding: 'utf8',
      maxBuffer: 256 * 1024 * 1024,
      timeout: opts.gitleaksTimeoutMs || 600000,
    },
  );
  if (res.error) throw new Error('gitleaks failed (' + (res.error.code || 'error') + '); nothing was exported');
  if (res.status !== 0 && res.status !== 1) throw new Error('gitleaks failed (exit ' + res.status + ')');
  let parsed = null;
  try {
    parsed = JSON.parse(String(res.stdout || ''));
  } catch {
    parsed = null;
  }
  if (!Array.isArray(parsed)) {
    throw new Error('gitleaks gave no valid report (exit ' + res.status + '); nothing was exported');
  }
  return parsed.map(function (f) {
    return {
      line: Number(f && (f.StartLine || f.startLine)) || 0,
      endLine: Number(f && (f.EndLine ?? f.endLine)),
      rule: String((f && (f.RuleID || f.ruleID)) || 'unknown'),
    };
  });
}

function keyflipVersion() {
  try {
    return JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
  } catch {
    return '0.0.0';
  }
}

function sha256Of(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function sha256File(file) {
  return sha256Of(fs.readFileSync(file));
}

function writePrivateFile(file, data) {
  fs.writeFileSync(file, data, { mode: 0o600 });
  fs.chmodSync(file, 0o600);
}

// Local export record: source digests detect raw index changes, and file digests bind the package to this export.
function exportSumsPath(rctx, exportId) {
  if (!/^[0-9a-f]{24}$/.test(String(exportId || ''))) return null;
  return path.join(dirOf(rctx), 'exports', exportId + '.json');
}

const chainSum = (prev, text) => sha256Of((prev || '') + sha256Of(String(text)));

function readExportRecord(rctx, exportId) {
  const file = exportSumsPath(rctx, exportId);
  if (!file) return null;
  try {
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    return doc && doc.sources && typeof doc.sources === 'object' && Array.isArray(doc.manifestFiles) ? doc : null;
  } catch {
    return null;
  }
}

// How `text` stands behind the window before it, for maskOutbound(). Stored text can be shorter than it was cut (a mask
// is shorter than what it hides), so a long enough text counts as cut; that costs at most its first and last word.
function pieceOf(prev, text) {
  const long = (s) => s.length >= CHUNK_TARGET - 400;
  if (prev === null) return { before: 'password: ', cutStart: true, cutEnd: long(text) };
  if (!long(prev)) return { cutEnd: long(text) };
  const overlap = prev.endsWith(text.slice(0, CHUNK_OVERLAP)) ? Math.min(CHUNK_OVERLAP, text.length) : 0;
  return { before: prev.slice(0, prev.length - overlap).slice(-400), cutStart: true, cutEnd: long(text) };
}

// The raw lock, waiting up to `waitMs` for whoever holds it. Returns the token, or null.
function waitForRawLock(rctx, waitMs) {
  const until = Date.now() + waitMs;
  for (;;) {
    const token = acquireRawLock(rctx, { purpose: 'embed-raw' });
    if (token || Date.now() >= until) return token;
    sleepSync(RAW_LOCK_POLL_MS);
  }
}

function exportEmbedInput(ctx, opts) {
  opts = opts || {};
  if (opts.layer !== 'raw') throw new Error('--export-embed-input needs --layer raw');
  if (!opts.out) throw new Error('--export-embed-input needs --out <dir>');
  const shard = parseShard(opts.shard);
  const limit = opts.limit > 0 ? Math.floor(Number(opts.limit)) : Infinity;
  const space = buildSpaceOf(ctx, opts);
  const env = opts.env || (ctx && ctx.env) || process.env;
  const useGitleaks = opts.gitleaks !== false;
  const gitleaksBin =
    useGitleaks && typeof opts.gitleaksRun !== 'function'
      ? opts.gitleaksBin || findBinaryOnPath('gitleaks', env)
      : null;
  if (useGitleaks && !gitleaksBin && typeof opts.gitleaksRun !== 'function') {
    throw new Error(
      'gitleaks is not on PATH: install it, or pass --no-gitleaks to export with the built-in masking only',
    );
  }
  const st = externalRawState(ctx, space);
  if (!st.meta) throw new Error('no raw layer yet: `keyflip conv index` fills it first');
  // A forget that was stopped half way leaves its rows in the raw layer: their text must not go into the package.
  let forgotten = forgottenKeysOf(ctx);
  const gone = new Set(); // sources forgotten while the export ran: they stay out, also when the forget is undone
  const out = path.resolve(String(opts.out));
  if (fs.existsSync(out) && fs.readdirSync(out).length > 0) throw new Error('--out directory is not empty');
  if (st.pending.size > 0) {
    throw new Error('raw vector progress is pending in a journal: let `--embed-raw` commit it first');
  }

  const linesPerFile = opts.linesPerFile > 0 ? Math.floor(Number(opts.linesPerFile)) : EXTERNAL_LINES_PER_FILE;
  const readChunksAtOnce = opts.readChunks > 0 ? Math.floor(Number(opts.readChunks)) : EXTERNAL_READ_CHUNKS;
  fs.mkdirSync(out, { recursive: true, mode: 0o700 });
  fs.chmodSync(out, 0o700);
  const exportId = crypto.randomBytes(12).toString('hex');
  const sums = Object.create(null); // source -> chained digest of the chunks that were kept
  const refused = Object.create(null);
  const gitleaksDropped = Object.create(null);
  const blocked = new Set(); // sources with a dropped chunk: nothing after it can come back (vectors are a prefix)
  const manifestFiles = [];
  let blockedTail = 0;
  let blockedByGitleaks = 0;
  let count = 0;
  let produced = 0;
  let peakHeld = 0;
  let cur = []; // the lines of the one chunk file being filled: the only chunk text held in memory
  const progress = function (phase) {
    if (typeof opts.onProgress === 'function') {
      opts.onProgress({ phase: phase, files: manifestFiles.length, count: count, produced: produced });
    }
  };
  // gitleaks reads unescaped plain text. A finding can span multiple chunks at a boundary.
  const scanPlain = function (lines) {
    const starts = [];
    const parts = [];
    let ln = 1;
    for (const l of lines) {
      starts.push(ln);
      ln += l.text.split('\n').length;
      parts.push(l.text + '\n');
    }
    const found = gitleaksFindings(parts.join(''), gitleaksBin, Object.assign({ env: env }, opts));
    const bad = new Map(); // chunk index -> rule
    for (const x of found) {
      const end = x.endLine ?? x.line;
      if (!Number.isInteger(x.line) || x.line < 1 || !Number.isInteger(end) || end < x.line || end >= ln) {
        throw new Error('gitleaks reported a finding without a usable line; nothing was exported');
      }
      let lo = 0;
      let hi = starts.length - 1;
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (starts[mid] <= x.line) lo = mid;
        else hi = mid - 1;
      }
      for (let i = lo; i < starts.length && starts[i] <= end; i++) {
        if (!bad.has(i)) bad.set(i, x.rule);
      }
    }
    return bad;
  };
  // `rows`: { id, text }. The file takes the next number.
  const writeChunkFile = function (rows) {
    const name = externalFileName('chunks', manifestFiles.length + 1, 'jsonl');
    const file = path.join(out, name);
    writePrivateFile(file, rows.map((l) => JSON.stringify({ id: l.id, text: l.text })).join('\n') + '\n');
    manifestFiles.push({ name: name, sha256: sha256File(file), lines: rows.length });
    count += rows.length;
  };
  // Read the forget list again and note which of `sources` are on it now.
  const noteForgotten = function (sources) {
    forgotten = forgottenKeysOf(ctx);
    for (const source of sources) if (isForgotten(source, forgotten)) gone.add(source);
  };
  // Take the conversations forgotten since their file was written out of the package. The files that stay are numbered
  // again without a gap; a new number is never above the old one, so no file is overwritten before it is read.
  const dropForgotten = function () {
    noteForgotten(Object.keys(sums));
    const stale = Object.keys(sums).filter((source) => gone.has(source));
    if (!stale.length) return;
    for (const source of stale) delete sums[source];
    count = 0;
    for (const f of manifestFiles.splice(0)) {
      const file = path.join(out, f.name);
      const rows = parseJsonLines(fs.readFileSync(file, 'utf8'));
      fs.rmSync(file, { force: true });
      const kept = rows.filter((r) => !gone.has(parseExternalChunkId(r.id).source));
      if (kept.length) writeChunkFile(kept);
    }
  };
  const finishFile = function () {
    if (!cur.length) return;
    const lines = cur;
    cur = [];
    const bad = useGitleaks ? scanPlain(lines) : new Map();
    // The masking and the scan take minutes: what was forgotten meanwhile is not written at all.
    noteForgotten(new Set(lines.map((l) => l.source)));
    const kept = [];
    lines.forEach(function (l, i) {
      if (gone.has(l.source)) return;
      if (bad.has(i)) {
        gitleaksDropped[bad.get(i)] = (gitleaksDropped[bad.get(i)] || 0) + 1;
        blocked.add(l.source);
        return;
      }
      if (blocked.has(l.source)) {
        blockedByGitleaks++;
        return;
      }
      kept.push(l);
      sums[l.source] = sha256Of((sums[l.source] || '') + l.sum);
    });
    if (!kept.length) return; // a file with nothing left takes no number: the kept files stay 0001, 0002, ...
    writeChunkFile(kept);
    progress('file');
  };
  const maskSpace = { remote: true };
  const maskOpts = {
    ctx: ctx,
    embedMaskPii: opts.embedMaskPii,
    embedPiiCategories: opts.embedPiiCategories,
    piiCustom: opts.piiCustom,
    residualCheck: opts.residualCheck,
  };
  const sumsFile = exportSumsPath(st.rctx, exportId);
  let manifest;
  try {
    for (const id of Object.keys(st.meta.sources)) {
      if (produced >= limit) break;
      if (isForgotten(id, forgotten)) continue;
      if (shard && !sourceInShard(id, shard)) continue;
      const s = st.meta.sources[id];
      const n = s && s.chunks ? s.chunks : 0;
      if (!n) continue;
      const row = st.rowOf(id);
      if (row.count >= n) continue;
      let expect = row.count;
      // A long text is stored in windows. The window before this one is read along, because a name can end it and the
      // value start here; when it was not read (its vector exists), a password's name is assumed.
      let prev = row.count > 0 ? null : '';
      const step = function (g) {
        if (produced >= limit) return false;
        if (!g.c || g.c.n !== expect || typeof g.c.text !== 'string') return false; // misaligned: the raw build repairs it
        const prep = prepareEmbedInput(
          g.c.text,
          maskSpace,
          Object.assign({ piece: pieceOf(prev, g.c.text) }, maskOpts),
        );
        prev = g.c.text;
        if (!prep.clean) {
          // vectors are a prefix of a source's chunks: nothing after a refused chunk can come back
          addRefusedCounts(refused, prep.residual);
          blockedTail += Math.max(0, n - expect - 1);
          return false;
        }
        cur.push({
          id: externalChunkId(id, g.c.n),
          source: id,
          text: prep.text.slice(0, EMBED_MAX_CHARS),
          sum: sha256Of(g.c.text),
        });
        if (cur.length > peakHeld) peakHeld = cur.length;
        produced++;
        expect++;
        if (cur.length >= linesPerFile) {
          finishFile();
          if (blocked.has(id)) {
            blockedByGitleaks += n - expect;
            return false;
          }
        } else if (produced % 10000 === 0) progress('masking');
        return produced < limit;
      };
      const batch = Math.min(readChunksAtOnce, linesPerFile);
      walkRawChunks(chunkPath(st.rctx, id), row.off, s.chunkBytes || 0, n - row.count, batch, step);
    }
    finishFile();
    // A forget holds the raw lock while it works. With the lock held here, the list read now is the one the package
    // is completed with.
    const waitMs = opts.rawLockWaitMs != null ? Number(opts.rawLockWaitMs) : EXTERNAL_LOCK_WAIT_MS;
    const rlock = waitForRawLock(st.rctx, waitMs);
    if (!rlock) throw new Error('the raw layer is locked by another run; nothing was exported, try again');
    try {
      dropForgotten();
      privateDir(path.dirname(sumsFile));
      writePrivateFile(
        sumsFile,
        JSON.stringify({ createdAt: new Date().toISOString(), sources: sums, manifestFiles: manifestFiles }) + '\n',
      );
      manifest = {
        layer: 'raw',
        exportId: exportId,
        model: space.model,
        dims: space.dims || 0,
        patternVersion: _secretscan.PATTERN_VERSION,
        count: count,
        refused: refused,
        files: manifestFiles,
        gitleaks: useGitleaks,
        gitleaksDropped: gitleaksDropped,
        blockedAfterRefusal: blockedTail,
        blockedAfterGitleaks: blockedByGitleaks,
        createdAt: new Date().toISOString(),
        keyflipVersion: keyflipVersion(),
      };
      writePrivateFile(path.join(out, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
    } finally {
      releaseRawLock(st.rctx, rlock);
    }
  } catch (e) {
    for (const n of fs.readdirSync(out)) fs.rmSync(path.join(out, n), { force: true });
    fs.rmSync(sumsFile, { force: true });
    throw e;
  }
  return Object.assign({ ok: true, out: out, peakHeldLines: peakHeld }, manifest);
}

// NumPy .npy: float16 ('<f2') or float32 ('<f4'), C order, shape [rows, dims].
function parseNpy(buf) {
  if (buf.length < 10 || buf[0] !== 0x93 || buf.toString('latin1', 1, 6) !== 'NUMPY')
    throw new Error('not a .npy file');
  const major = buf[6];
  const hlen = major === 1 ? buf.readUInt16LE(8) : buf.readUInt32LE(8);
  const start = (major === 1 ? 10 : 12) + hlen;
  const header = buf.toString('latin1', major === 1 ? 10 : 12, start);
  const descr = /'descr'\s*:\s*'([^']+)'/.exec(header);
  const fortran = /'fortran_order'\s*:\s*(True|False)/.exec(header);
  const shape = /'shape'\s*:\s*\(\s*(\d+)\s*,\s*(\d+)\s*,?\s*\)/.exec(header);
  if (!descr || !fortran || !shape) throw new Error('unsupported .npy header');
  if (fortran[1] !== 'False') throw new Error('.npy must be C order');
  const isF16 = descr[1] === '<f2';
  if (!isF16 && descr[1] !== '<f4') throw new Error('.npy dtype must be float16 or float32 (got ' + descr[1] + ')');
  const rows = Number(shape[1]);
  const dims = Number(shape[2]);
  const width = isF16 ? 2 : 4;
  if (buf.length - start !== rows * dims * width) throw new Error('.npy size does not match its shape');
  const data = buf.subarray(start);
  return {
    rows: rows,
    dims: dims,
    rowAt: function (i) {
      const part = data.subarray(i * dims * width, (i + 1) * dims * width);
      if (isF16) return decodeF16(part);
      const out = new Float32Array(dims);
      for (let j = 0; j < dims; j++) out[j] = part.readFloatLE(j * 4);
      return out;
    },
  };
}

function parseJsonLines(text) {
  const out = [];
  for (const l of text.split('\n')) {
    if (l.trim()) out.push(JSON.parse(l));
  }
  return out;
}

function readExternalChunks(dir, f, mismatch) {
  const buf = fs.readFileSync(path.join(dir, f.name));
  if (sha256Of(buf) !== f.sha256) throw new Error(f.name + mismatch);
  try {
    return parseJsonLines(buf.toString('utf8'));
  } catch {
    throw new Error(f.name + ' is not valid JSON lines');
  }
}

// The vector rows of one file: { rows, dims, rowAt(i), idAt(i) | null }.
function openExternalVectors(dir, index) {
  const npy = path.join(dir, externalFileName('vectors', index, 'npy'));
  if (fs.existsSync(npy)) {
    const buf = fs.readFileSync(npy);
    const a = parseNpy(buf);
    return { rows: a.rows, dims: a.dims, rowAt: a.rowAt, idAt: null, sha256: sha256Of(buf) };
  }
  const jl = path.join(dir, externalFileName('vectors', index, 'jsonl'));
  if (!fs.existsSync(jl)) throw new Error('vectors for ' + externalFileName('chunks', index, 'jsonl') + ' are missing');
  const buf = fs.readFileSync(jl);
  const rows = parseJsonLines(buf.toString('utf8'));
  const dims = Array.isArray(rows[0]?.v) ? rows[0].v.length : 0;
  return {
    rows: rows.length,
    dims: dims,
    rowAt: (i) => {
      const v = rows[i]?.v;
      if (!Array.isArray(v) || v.length !== dims) throw new Error('vector length differs inside ' + jl);
      if (!v.every(Number.isFinite)) throw new Error('vector component is not a finite number inside ' + jl);
      return Float32Array.from(v);
    },
    idAt: (i) => rows[i]?.id,
    sha256: sha256Of(buf),
  };
}

// Open a vector file again and refuse it when it is not the one that was checked: the parity gate takes minutes, and
// a file replaced meanwhile would be stored unchecked.
function reopenExternalVectors(dir, p) {
  const vec = openExternalVectors(dir, p.index);
  if (vec.sha256 !== p.sha256) {
    throw new Error(
      'the vectors of ' + externalFileName('chunks', p.index, 'jsonl') + ' changed during the import; run it again',
    );
  }
  return vec;
}

function median(sorted) {
  const n = sorted.length;
  if (!n) return 0;
  return n % 2 ? sorted[(n - 1) / 2] : (sorted[n / 2 - 1] + sorted[n / 2]) / 2;
}

async function importVectors(ctx, opts) {
  opts = opts || {};
  if (opts.layer !== 'raw') throw new Error('--import-vectors needs --layer raw');
  if (!opts.dir || !String(opts.dir).trim()) throw new Error('--import-vectors needs a directory');
  const dir = path.resolve(String(opts.dir));
  const dryRun = !!opts.dryRun;
  const sampleN = opts.paritySample != null ? Math.floor(Number(opts.paritySample)) : EXTERNAL_PARITY_SAMPLE;
  const minCos = opts.minCos != null ? Number(opts.minCos) : EXTERNAL_PARITY_MIN_COS;
  if (!(sampleN >= 1)) throw new Error('--parity-sample must be at least 1');
  if (!(minCos > 0 && minCos <= 1)) throw new Error('--min-cos must be in (0, 1]');
  const space = buildSpaceOf(ctx, opts);
  const report = { ok: false, layer: 'raw', dryRun: dryRun, space: space.hash, model: space.model, written: false };
  const fail = function (message, extra) {
    return Object.assign(report, { error: message }, extra || {});
  };
  // The parity gate sends exported text to the space's endpoint: only one on this machine may receive it.
  if (!isLoopback(space.url)) {
    return fail(
      'the parity gate needs an embedding endpoint on this machine, but the raw space uses ' +
        space.host +
        '; nothing was sent',
    );
  }
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  } catch {
    return fail('manifest.json is missing or not valid JSON');
  }
  if (!manifest || manifest.layer !== 'raw' || !Array.isArray(manifest.files))
    return fail('manifest is not a raw export');
  if (manifest.model !== space.model) {
    return fail('manifest model ' + manifest.model + ' differs from the raw space model ' + space.model);
  }
  if (space.dims > 0 && manifest.dims > 0 && manifest.dims !== space.dims) {
    return fail('manifest dims ' + manifest.dims + ' differ from the raw space dims ' + space.dims);
  }
  let st = externalRawState(ctx, space);
  if (!st.meta) return fail('no raw layer yet');
  if (st.pending.size > 0)
    return fail('raw vector progress is pending in a journal: let `--embed-raw` commit it first');
  const record = readExportRecord(st.rctx, manifest.exportId);
  if (!record) {
    return fail(
      'this package was not exported from this index (or its record is missing file digests); export it again',
    );
  }
  const pinned = record.manifestFiles;
  if (
    manifest.files.length !== pinned.length ||
    manifest.files.some((f, i) => {
      const p = pinned[i];
      return !f || !p || f.name !== p.name || f.lines !== p.lines || f.sha256 !== p.sha256;
    })
  ) {
    return fail('manifest chunk files differ from the local export record; export the package again');
  }

  const expectDims = space.dims > 0 ? space.dims : manifest.dims > 0 ? manifest.dims : 0;
  const next = new Map();
  // Conversations forgotten since the export are left out before anything is asked of the index: a finished forget took
  // their rows away, one that was stopped half way did not.
  const forgottenAtStart = forgottenKeysOf(ctx);
  const skipped = new Set();
  let forgottenChunks = 0;
  const plan = [];
  const chunkChanged = ' changed during the import; run it again';
  let totalRows = 0;
  let dims = expectDims;
  const fileStart = []; // global row number of each file's first row, for the parity sample
  for (let fi = 0; fi < manifest.files.length; fi++) {
    const f = manifest.files[fi];
    const index = fi + 1;
    if (!f || f.name !== externalFileName('chunks', index, 'jsonl'))
      return fail('chunk file ' + (f && f.name) + ' is out of order');
    const file = path.join(dir, f.name);
    if (!fs.existsSync(file)) return fail(f.name + ' is missing');
    let lines;
    try {
      lines = readExternalChunks(dir, f, ': sha256 does not match the manifest');
    } catch (e) {
      return fail(e.message);
    }
    if (lines.length !== f.lines) return fail(f.name + ': line count differs from the manifest');
    let vec;
    try {
      vec = openExternalVectors(dir, index);
    } catch (e) {
      return fail(e.message);
    }
    if (vec.rows !== lines.length) {
      return fail(f.name + ': ' + lines.length + ' chunks but ' + vec.rows + ' vector rows');
    }
    if (vec.rows && vec.dims <= 0) return fail('vectors of ' + f.name + ' have no dimensions');
    if (dims && vec.rows && vec.dims !== dims)
      return fail('vectors of ' + f.name + ' have ' + vec.dims + ' dims, expected ' + dims);
    if (vec.rows) dims = vec.dims;
    for (let i = 0; i < lines.length; i++) {
      const id = lines[i] && lines[i].id;
      const p = parseExternalChunkId(id);
      if (!p) return fail(f.name + ' line ' + (i + 1) + ': bad chunk id');
      if (vec.idAt && vec.idAt(i) !== id)
        return fail(f.name + ' line ' + (i + 1) + ': vector id differs from chunk id');
      if (isForgotten(p.source, forgottenAtStart)) {
        skipped.add(p.source);
        forgottenChunks++;
        continue;
      }
      const s = st.meta.sources[p.source];
      if (!s || !s.chunks) return fail(f.name + ' line ' + (i + 1) + ': chunk id ' + id + ' no longer exists');
      let t = next.get(p.source);
      if (!t) {
        const row = st.rowOf(p.source);
        t = {
          count: row.count,
          off: row.off,
          dim: row.dim,
          end: row.off,
          base: row.count,
          snap: externalSourceSnap(st, p.source),
        };
        next.set(p.source, t);
      }
      if (p.n < t.count) return fail('chunk id ' + id + ' already has a vector');
      if (p.n !== t.count || p.n >= s.chunks) return fail('chunk id ' + id + ' does not continue its source');
      if (t.dim && t.dim !== vec.dims) return fail('chunk id ' + id + ': dims differ from its existing vectors');
      t.count++;
    }
    for (let i = 0; i < vec.rows; i++) {
      let r;
      try {
        r = vec.rowAt(i);
      } catch (e) {
        return fail(f.name + ' row ' + (i + 1) + ': ' + e.message);
      }
      let top = 0;
      for (let j = 0; j < r.length; j++) {
        if (!Number.isFinite(r[j])) return fail(f.name + ' row ' + (i + 1) + ': NaN or Infinity in the vectors');
        top = Math.max(top, Math.abs(r[j]));
      }
      if (top > EXTERNAL_F16_MAX || top < EXTERNAL_F16_MIN) {
        return fail(
          f.name +
            ' row ' +
            (i + 1) +
            ': the vector does not fit float16 (largest component ' +
            top.toPrecision(3) +
            '); normalise the vectors first',
        );
      }
    }
    fileStart.push(totalRows);
    totalRows += vec.rows;
    plan.push({ index: index, lines: lines.length, sha256: vec.sha256 });
  }
  if (manifest.count != null && manifest.count !== totalRows) return fail('manifest count differs from the files');
  report.chunks = totalRows;
  report.sources = next.size;
  report.dims = dims;
  if (!totalRows) return Object.assign(report, { ok: true, message: 'nothing to import' });

  // The final chunk offset marks where each source's vectors reach. The same read checks that the index still
  // holds the text that was exported: a source rebuilt or re-scrubbed since then is left out, its vectors are stale.
  // So is a conversation that was forgotten while the files above were read.
  const forgotten = forgottenKeysOf(ctx);
  const changed = new Set();
  let changedChunks = 0;
  let forgottenSources = skipped.size;
  for (const [source, t] of next) {
    const s = st.meta.sources[source];
    const need = t.count - t.base;
    if (isForgotten(source, forgotten)) {
      forgottenSources++;
      forgottenChunks += need;
      next.delete(source);
      continue;
    }
    let aligned = true;
    let sum = '';
    const seen = walkRawChunks(
      chunkPath(st.rctx, source),
      t.off,
      s.chunkBytes || 0,
      need,
      EXTERNAL_READ_CHUNKS,
      (g, k) => {
        aligned = !!g.c && g.c.n === t.base + k;
        t.end = g.end;
        if (aligned) sum = chainSum(sum, g.c.text);
        return aligned;
      },
    );
    if (!aligned) return fail('the raw chunk file of ' + source + ' is misaligned');
    if (seen === null || seen < need) return fail('the raw chunk file of ' + source + ' cannot be read');
    if (sum !== record.sources[source]) {
      changed.add(source);
      changedChunks += need;
      next.delete(source);
      continue;
    }
  }
  report.chunks = totalRows - changedChunks - forgottenChunks;
  report.sources = next.size;
  report.changed = { sources: changed.size, chunks: changedChunks };
  report.forgotten = { sources: forgottenSources, chunks: forgottenChunks };
  if (!next.size) {
    return fail('every conversation in the package changed or was forgotten since the export; nothing was written');
  }

  // parity gate: the same masked text, embedded by the raw space's own endpoint, against the imported vector.
  // Every chunk file gets at least 4 sampled rows (its first and last included), so a file whose rows are shifted
  // cannot hide among the others; on top of that the total reaches --parity-sample.
  const rnd = typeof opts.random === 'function' ? opts.random : () => crypto.randomInt(0, 0x100000000) / 0x100000000;
  const picked = new Set();
  const pickFree = function (set, lo, n) {
    let k = Math.floor(rnd() * n) % n;
    while (set.has(lo + k)) k = (k + 1) % n;
    set.add(lo + k);
  };
  for (let fi = 0; fi < plan.length; fi++) {
    const n = plan[fi].lines;
    if (!n) continue;
    const lo = fileStart[fi];
    const own = new Set([lo, lo + n - 1]);
    while (own.size < Math.min(4, n)) pickFree(own, lo, n);
    for (const g of own) picked.add(g);
  }
  const want = Math.max(Math.min(sampleN, totalRows), picked.size);
  while (picked.size < want) pickFree(picked, 0, totalRows);
  const fileOf = function (g) {
    let lo = 0;
    let hi = fileStart.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (fileStart[mid] <= g) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  };
  const byFile = new Map();
  for (const g of Array.from(picked).sort((a, b) => a - b)) {
    const fi = fileOf(g);
    if (!byFile.has(fi)) byFile.set(fi, []);
    byFile.get(fi).push(g - fileStart[fi]);
  }
  const embOpts = { url: space.url, model: space.model, post: opts.post, timeoutMs: opts.timeoutMs };
  if (space.dims > 0) embOpts.dimensions = space.dims;
  const cos = [];
  let worst = null; // the file with the lowest sampled cosine
  for (const [fi, idxs] of byFile) {
    const f = manifest.files[fi];
    let lines;
    let vec;
    try {
      lines = readExternalChunks(dir, f, chunkChanged);
      vec = reopenExternalVectors(dir, plan[fi]);
    } catch (e) {
      return fail(e.message + '; nothing was written');
    }
    for (let b = 0; b < idxs.length; b += EXTERNAL_PARITY_BATCH) {
      const part = idxs.slice(b, b + EXTERNAL_PARITY_BATCH);
      let local;
      try {
        local = await _embed.embed(
          part.map((i) => String(lines[i].text).slice(0, EMBED_MAX_CHARS)),
          embOpts,
        );
      } catch (e) {
        return fail('parity gate: the local embedding endpoint failed: ' + ((e && e.message) || String(e)));
      }
      if (!Array.isArray(local) || local.length !== part.length)
        return fail('parity gate: the local endpoint returned the wrong vector count');
      for (let k = 0; k < part.length; k++) {
        const i = part[k];
        const v = local[k];
        const row = 'parity gate: ' + f.name + ' row ' + (i + 1);
        if (!Array.isArray(v) || v.length !== dims) return fail(row + ': invalid local vector dimensions');
        const c = _embed.cosine(
          Array.from(vec.rowAt(i)),
          v.map((x) => Number(x) || 0),
        );
        if (!Number.isFinite(c)) return fail(row + ': non-finite cosine');
        cos.push(c);
        if (!worst || c < worst.min) worst = { file: f.name, row: i + 1, min: c };
      }
    }
  }
  cos.sort((a, b) => a - b);
  const stats = {
    n: cos.length,
    files: byFile.size,
    median: median(cos),
    min: cos[0],
    worstFile: worst,
    minThreshold: minCos,
    medianThreshold: EXTERNAL_PARITY_MEDIAN_MIN,
  };
  report.parity = stats;
  if (!(stats.median >= EXTERNAL_PARITY_MEDIAN_MIN) || !(stats.min >= minCos)) {
    return fail(
      'parity gate failed: median cosine ' +
        stats.median.toFixed(5) +
        ' (need ' +
        EXTERNAL_PARITY_MEDIAN_MIN +
        '), min ' +
        stats.min.toFixed(5) +
        ' (need ' +
        minCos +
        ', lowest in ' +
        worst.file +
        ' row ' +
        worst.row +
        '); nothing was written',
      { parity: stats },
    );
  }
  if (dryRun)
    return Object.assign(report, {
      ok: true,
      message: 'dry run: every check and the parity gate passed; nothing was written',
    });

  // write: same store path and space id as `--embed-raw`
  const runLock = acquireEmbedLock(st.rctx, {
    pid: process.pid,
    startedAt: new Date().toISOString(),
    purpose: 'import-vectors',
    model: space.model,
    space: space.hash,
    shard: null,
  });
  if (!runLock.acquired) return fail('another raw embedding is running');
  try {
    const rlock = acquireRawLock(st.rctx, { purpose: 'embed-raw' });
    if (!rlock) return fail('the raw layer is locked by a build; try again');
    try {
      // The parity gate took minutes without a lock. A concurrent `--embed-raw` may have committed vectors for these
      // sources meanwhile; truncating to the old count would destroy them. With both locks held, read the state
      // again and write nothing when anything this import touches (or the journal) changed.
      const fresh = externalRawState(ctx, space);
      if (!fresh.meta || fresh.isLegacy !== st.isLegacy || fresh.pending.size > 0) {
        return fail('the raw layer changed while the parity gate ran; nothing was written, run the import again');
      }
      const forgottenNow = forgottenKeysOf(ctx);
      for (const [source, t] of next) {
        if (isForgotten(source, forgottenNow)) {
          return fail(
            'a conversation in the package was forgotten while the parity gate ran; nothing was written, run the import again',
          );
        }
        if (!fresh.meta.sources[source] || externalSourceSnap(fresh, source) !== t.snap) {
          return fail(
            'the raw vectors of ' +
              source +
              ' changed while the parity gate ran; nothing was written, run the import again',
          );
        }
      }
      st = fresh; // the legacy meta is written back whole: write the fresh one, not the copy read before the gate
      // The package files can change while the gate runs. Check them again before writing any vectors.
      for (const p of plan) {
        try {
          const f = manifest.files[p.index - 1];
          if (sha256File(path.join(dir, f.name)) !== f.sha256) throw new Error(f.name + chunkChanged);
          reopenExternalVectors(dir, p);
        } catch (e) {
          return fail(e.message + '; nothing was written');
        }
      }
      const updates = new Map();
      for (const p of plan) {
        let vec;
        let lines;
        try {
          vec = reopenExternalVectors(dir, p);
          lines = readExternalChunks(dir, manifest.files[p.index - 1], chunkChanged);
        } catch (e) {
          return fail(e.message + '; nothing was committed');
        }
        const perSource = new Map();
        lines.forEach((l, i) => {
          const { source } = parseExternalChunkId(l.id);
          if (!next.has(source)) return; // changed or forgotten since the export
          if (!perSource.has(source)) perSource.set(source, []);
          perSource.get(source).push(i);
        });
        for (const [source, rows] of perSource) {
          const t = next.get(source);
          const xf = st.isLegacy ? rawVectorPath(st.rctx, source) : spaceVectorPath(st.rctx, space.hash, source, 'f16');
          privateDir(path.dirname(xf));
          const keep = t.dim * t.base * 2;
          if (t.base === 0) fs.rmSync(xf, { force: true });
          else if (fileSize(xf) > keep) fs.truncateSync(xf, keep);
          const bufs = rows.map((i) => encodeF16(Array.from(vec.rowAt(i))));
          fs.appendFileSync(xf, Buffer.concat(bufs), { mode: 0o600 });
          t.dim = dims;
          t.base += rows.length;
          // t.base now counts the rows already on disk; the row record is built once at the end
        }
      }
      for (const [source, t] of next) {
        const rec = {
          space: space.hash,
          dim: dims,
          count: t.count,
          off: t.end,
          model: space.model,
          host: space.host,
          remote: space.remote,
          dtype: 'f16',
        };
        if (!st.isLegacy) rec.at = new Date().toISOString();
        updates.set(source, rec);
      }
      if (st.isLegacy) {
        for (const [source, rec] of updates) st.meta.sources[source].vec = rec;
        st.meta.embedding = {
          space: space.hash,
          model: space.model,
          host: space.host,
          remote: space.remote,
          url: space.url,
          dims: dims,
          dtype: 'f16',
        };
        const baseline = new Map();
        for (const id of Object.keys(st.meta.sources)) {
          const s = st.meta.sources[id];
          baseline.set(id, String(s.hash || '') + ':' + String(s.chunkBytes || 0));
        }
        if (
          !writeMeta(st.rctx, st.meta, {
            checkpoint: true,
            baseline: baseline,
            metaLockTimeoutMs: opts.metaLockTimeoutMs,
          })
        ) {
          return fail('raw meta.json write skipped (lock busy); nothing was committed');
        }
      } else if (
        !writeSpaceVec(st.rctx, space.hash, Object.assign({}, space, { dtype: 'f16', dims: dims }), updates, {
          timeoutMs: opts.metaLockTimeoutMs,
        })
      ) {
        return fail('raw space vec.json write skipped (lock busy); nothing was committed');
      }
    } finally {
      releaseRawLock(st.rctx, rlock);
    }
  } finally {
    releaseEmbedLock(st.rctx, runLock.token, null);
  }
  fs.rmSync(exportSumsPath(st.rctx, manifest.exportId), { force: true });
  report.written = true;
  report.ok = true;
  return report;
}

const maskConvOutput = _convmask.maskConvOutput;
const imageRun = _imagevec.run;
// Narrow image hits by the same filters the text search uses (cwd, subagents, apps, since,
// account): activeSources decides which conversation ids may be named, and the image search
// only keeps refs to those ids.
async function imageSearch(ctx, query, opts) {
  const o = opts || {};
  const meta = readMeta(ctx);
  if (!meta) {
    // With no readable index there is nothing to narrow: a filtered search would name
    // conversations the caller explicitly excluded, so it names none at all.
    const filtered = !!o.cwd || !!o.excludeSubagents || !!(o.apps && o.apps.length) || !!o.sinceMs || !!o.account;
    if (filtered) return _imagevec.search(ctx, query, Object.assign({}, o, { ids: [] }));
  }
  const ids = meta ? activeSources(ctx, meta, o) : null;
  const found = await _imagevec.search(ctx, query, Object.assign({}, o, { ids: ids }));
  if (o.maskText && meta)
    for (const h of found.hits || [])
      for (const c of h.conversations || []) c.title = shownTitle(meta.sources[c.id] || {}, o).text;
  return found;
}
const imageBuildRefs = _imagevec.buildRefs;
const imageRefsPath = _imagevec.refsPath;
const imageValidateUrl = _imagevec.validateUrl;
const IMAGE_DEFAULT_URL = _imagevec.DEFAULT_URL;
const IMAGE_DEFAULT_MODEL = _imagevec.DEFAULT_MODEL;
const IMAGE_SEARCH_INSTRUCTION = _imagevec.SEARCH_INSTRUCTION;

const forgottenPath = _convforget.forgottenPath;
const readForgotten = _convforget.readForgotten;
const writeForgotten = _convforget.writeForgotten;

export {
  exportEmbedInput,
  importVectors,
  metaPieces,
  SCHEMA_VERSION,
  IMAGE_SCHEME,
  RAW_SCHEME,
  readMeta,
  chunkBytesOk,
  rawRefsPath,
  rawStoredPath as _rawStoredPath,
  loadRawStored,
  rawToolResultFiles,
  INDEX_DIR,
  CHUNK_SCHEME,
  CHUNK_TARGET,
  RRF_K,
  RRF_WEIGHTS,
  rrfWeightsFor,
  dirOf,
  rawCtx,
  rawStatus,
  embedRaw,
  embedPause,
  embedPaused,
  embedPausePath,
  rawEmbedPause,
  rawEmbedPaused,
  rawEmbedPausePath,
  rawVectorPath,
  encodeF16,
  decodeF16,
  RAW_EMBED_DUTY,
  metaPath,
  metaLockPath,
  buildLockPath,
  peekLiveBuildLock,
  embedLockPath,
  embedRatePath,
  buildLockPredatesBoot as _buildLockPredatesBoot,
  chunkPath,
  vectorPath,
  tokenPath,
  keyOf,
  chunkConversation,
  hasChunkText,
  hashText,
  chunkSound,
  imageCount,
  readChunks,
  loadFromIndex,
  CHUNK_OVERLAP,
  countStats as _countStats,
  writeChunkFiles as _writeChunkFiles,
  writeTokenFiles as _writeTokenFiles,
  writeMetaFile as _writeMetaFile,
  forget,
  forgottenPath,
  readForgotten,
  writeForgotten,
  forgottenKeysOf,
  forgottenChats,
  leftOnDiskText,
  build,
  rescrub,
  rescrubStatePath,
  makeLoadPacer,
  scanStatePath,
  readScanState,
  classifyCachePath,
  catalog,
  status,
  hasIndex,
  buildBitsNow,
  backgroundStatus,
  acquireEmbedLock,
  writeEmbedLock as _writeEmbedLock,
  acquireBuildLock as _acquireBuildLock,
  releaseBuildLock as _releaseBuildLock,
  releaseEmbedLock as _releaseEmbedLock,
  releaseRawLock as _releaseRawLock,
  acquireRawLock as _acquireRawLock,
  acquireRawShardSliceLock as _acquireRawShardSliceLock,
  withLockFile as _withLockFile,
  spawnBackgroundEmbed,
  parseSince,
  lexical,
  ensureTokenVersion,
  loadVocab,
  vocPath,
  semantic,
  search,
  rrf,
  contextPack,
  expandHit,
  spaceOf,
  buildSpaceOf,
  queryInstructionFor,
  DEFAULT_QWEN_QUERY_INSTRUCTION,
  resolveSearchSpace,
  listSpaces,
  spacesDir,
  spaceDir,
  spaceVecPath,
  spaceVectorPath,
  spacePartialDir,
  spacePartialVectorPath,
  spacePartialMetaPath,
  PARTIAL_CHECKPOINT_BATCHES,
  PARTIAL_CHECKPOINT_MS,
  spaceVecLockPath,
  readSpaceVec,
  dropSourceVectorsAllSpaces,
  embedInput,
  safeForEmbedding,
  auditEmbedInput,
  isLoopback,
  maskConvOutput,
  parseShard,
  shardIndexOf,
  sourceInShard,
  validateEmbedUrl,
  embedShardStatuses,
  embedUrlStatsPath,
  readEmbedUrlStats,
  verifySameSpace,
  SAME_SPACE_MEDIAN_MIN,
  SAME_SPACE_MIN_COSINE,
  SAME_SPACE_SAMPLE_MAX,
  imageRun,
  imageSearch,
  hasShown as _hasShown,
  imageVectorStatus as imageStatus,
  imageBuildRefs,
  imageRefsPath,
  imageValidateUrl,
  IMAGE_DEFAULT_URL,
  IMAGE_DEFAULT_MODEL,
  IMAGE_SEARCH_INSTRUCTION,
};
