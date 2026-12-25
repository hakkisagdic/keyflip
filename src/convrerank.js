// Reranking of conversation search hits (FAB-3635). A local cross-encoder (contrib/qwen3-vl/server.py serves
// Qwen3-VL-Reranker-8B at /api/rerank) reads the query with each candidate chunk and orders them better than the
// retrieval score does.
//
//   POST conv.rerankUrl { model?, query, documents: [text] } -> { model, results: [{ index, relevance_score }] }
//
// Off while conv.rerankUrl is empty. `conv context` reranks when the URL is set, `conv search` only when asked.
// The endpoint must be this machine: chunk text is what was said in private chats. The text sent is masked the way
// the context block masks it. Whatever goes wrong, the search answers in its own order and says why; a reason never
// holds the query, chunk text or what the server wrote.
import http from 'http';
import https from 'https';
import * as _config from './config.js';
import * as _convindex from './convindex.js';
import * as _convmask from './convmask.js';
import { wellFormed } from './embed.js';
import { isStrictLoopback } from './convimagevec.js';

const DOC_CHARS = 4000;
const MAX_REPLY_BYTES = 4 * 1024 * 1024;

function cfg(ctx, key) {
  try {
    return _config.get(ctx, key);
  } catch {
    return undefined;
  }
}

function settings(ctx) {
  return {
    url: String(cfg(ctx, 'conv.rerankUrl') || '').trim(),
    model: String(cfg(ctx, 'conv.rerankModel') || '').trim(),
    candidates: Number(cfg(ctx, 'conv.rerankCandidates')) || 50,
    timeoutMs: Number(cfg(ctx, 'conv.rerankTimeoutMs')) || 20000,
  };
}

// Why this URL is not asked, or null.
function refusal(url) {
  if (!url) return 'conv.rerankUrl is not set';
  let u;
  try {
    u = new URL(url);
  } catch {
    return 'conv.rerankUrl is not a valid URL';
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return 'conv.rerankUrl must be http:// or https://';
  if (!isStrictLoopback(url))
    return 'conv.rerankUrl is not on this machine (127.0.0.1, ::1 or localhost); nothing was sent';
  return null;
}

class RerankError extends Error {}

// One request with one deadline for all of it, a slow trickle included. Rejects with a RerankError only.
function post(url, body, timeoutMs) {
  return new Promise(function (resolve, reject) {
    const u = new URL(url);
    const payload = JSON.stringify(body);
    let timer = null;
    const end = function (fn, v) {
      clearTimeout(timer);
      fn(v);
    };
    const req = (u.protocol === 'https:' ? https : http).request(
      u,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) },
      },
      function (res) {
        const parts = [];
        let size = 0;
        res.on('error', () => end(reject, new RerankError('the reranker broke off its answer')));
        res.on('data', function (d) {
          size += d.length;
          if (size > MAX_REPLY_BYTES) {
            end(reject, new RerankError('the answer of the reranker is too large'));
            req.destroy();
          } else parts.push(d);
        });
        res.on('end', function () {
          if (res.statusCode !== 200)
            return end(reject, new RerankError('the reranker answered http ' + res.statusCode));
          try {
            end(resolve, JSON.parse(Buffer.concat(parts).toString('utf8')));
          } catch {
            end(reject, new RerankError('the reranker did not answer with JSON'));
          }
        });
      },
    );
    timer = setTimeout(function () {
      end(reject, new RerankError('the reranker did not answer within ' + timeoutMs + ' ms'));
      req.destroy();
    }, timeoutMs);
    req.on('error', () => end(reject, new RerankError('the reranker is not reachable')));
    req.end(payload);
  });
}

// The scores in document order. Every document needs exactly one: a short answer would drop hits without a word.
function scoresOf(reply, count) {
  const rows = reply && Array.isArray(reply.results) ? reply.results : null;
  if (!rows) throw new RerankError('the answer of the reranker holds no results');
  if (rows.length !== count)
    throw new RerankError('the reranker scored ' + rows.length + ' of ' + count + ' candidates');
  const scores = new Array(count).fill(null);
  for (const r of rows) {
    const i = r && r.index;
    if (!Number.isInteger(i) || i < 0 || i >= count || scores[i] !== null || !Number.isFinite(r.relevance_score))
      throw new RerankError('the answer of the reranker is malformed');
    scores[i] = r.relevance_score;
  }
  return scores;
}

// -> { hits, model } : the hits that still have their text, best first; ties keep the search order.
async function order(ctx, query, hits, set) {
  const kept = [];
  const documents = [];
  for (const h of hits) {
    const ex = _convindex.expandHit(ctx, h, { expand: 0 });
    if (!ex || !ex.text.trim()) continue;
    kept.push(h);
    documents.push(wellFormed(ex.text.slice(0, DOC_CHARS)));
  }
  if (!kept.length) return { hits: hits, model: set.model || null };
  const body = { query: wellFormed(_convmask.maskConvOutput(query).text), documents: documents };
  if (set.model) body.model = set.model;
  const reply = await post(set.url, body, set.timeoutMs);
  const scores = scoresOf(reply, documents.length);
  const ranked = kept.map((h, i) => ({ h: Object.assign({}, h, { rerankScore: scores[i] }), i: i, s: scores[i] }));
  ranked.sort((a, b) => b.s - a.s || a.i - b.i);
  return {
    hits: ranked.map((r) => r.h),
    model: set.model || (reply && typeof reply.model === 'string' ? reply.model.slice(0, 200) : null),
  };
}

// _convindex.search() with the reranker behind it. `asked`: the caller wants it named even when it is off.
// Adds `rerank` to the result: { used: true, model, candidates, ms } or { used: false, reason }.
async function search(ctx, query, opts, asked) {
  const set = settings(ctx);
  if (!set.url && !asked) return _convindex.search(ctx, query, opts);
  const no = refusal(set.url);
  const plain = async function (reason) {
    const r = await _convindex.search(ctx, query, opts);
    if (r && r.ok) r.rerank = { used: false, reason: reason };
    return r;
  };
  if (no) return plain(no);
  const page = opts.limit || 10;
  const wideOpts = Object.assign({}, opts, { limit: Math.max(page, set.candidates), _page: page });
  const wide = await _convindex.search(ctx, query, wideOpts);
  if (!wide || !wide.ok || !(wide.hits || []).length) return wide;
  const t0 = Date.now();
  let got;
  try {
    got = await order(ctx, query, wide.hits, set);
  } catch (e) {
    // Searched again at the asked size: a wide page is not always the short one with more behind it.
    return plain(e instanceof RerankError ? e.message : 'the candidates could not be reranked');
  }
  const hits = got.hits.slice(0, page);
  return Object.assign({}, wide, {
    hits: hits,
    collapsed: hits.reduce((n, h) => n + (h.alsoIn ? h.alsoIn.length : 0), 0),
    rerank: { used: true, model: got.model, candidates: wide.hits.length, ms: Date.now() - t0 },
  });
}

// One line for a text output, or null when reranking was neither set up nor asked for.
function line(rerank) {
  if (!rerank) return null;
  if (!rerank.used) return 'Order: search order, not reranked (' + rerank.reason + ').';
  return (
    'Order: reranked' + (rerank.model ? ' by ' + rerank.model : '') + ', best of ' + rerank.candidates + ' candidates.'
  );
}

export { search, line, settings, refusal, DOC_CHARS };
