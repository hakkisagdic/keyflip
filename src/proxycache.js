// ANSWER CACHE of the failover proxy (FAB-3372), off unless `proxy.cache` is on: a request that was answered
// before is answered from disk instead of being paid for again. The entries live in router.js's response cache
// (<configDir>/cache, see `keyflip cache status|purge`); this module decides what may go in, what counts as the
// same request, and what a hit saved.
//
// "The same request" is an exact match after normalisation: key order, the `stream` flag, the caller's id,
// cache_control marks, CRLF and outer blanks of a prompt do not change the question. Anything else does. There is
// no similarity matching on purpose: "delete file 1" and "delete file 2" are 95% alike, and a cache cannot know
// which differences matter. A wrong answer costs more than a paid one.
//
// Only answers of API-key and local providers are cached. An answer is stored whole or not at all: one that holds
// personal data or a secret is not stored, because a masked copy would be a different answer.
import fs from 'fs';
import net from 'net';
import path from 'path';
import crypto from 'crypto';
import * as config from './config.js';
import * as cost from './cost.js';
import * as pii from './pii.js';
import * as prices from './prices.js';
import * as router from './router.js';
import * as proxybody from './proxybody.js';
import * as proxytranslate from './proxytranslate.js';
import * as virtualkeys from './virtualkeys.js';
import { sortKeys } from './fsutil.js';

const MAX_ANSWER = 256 * 1024;
const SWEEP_MS = 60 * 60 * 1000;
const FINISHED = ['end_turn', 'stop_sequence', 'tool_use'];

function savingsPath(ctx) {
  return path.join(ctx.configDir, 'cache-savings.jsonl');
}

// ---- what counts as the same request ------------------------------------------------

function tidy(text) {
  return String(text).replace(/\r\n?/g, '\n').trim();
}

// Content as blocks, without the marks that only steer the provider's own cache. `loose` text (what a person or
// a program typed) is tidied; an assistant's turn is compared to the letter.
function blocks(content, loose) {
  const list = typeof content === 'string' ? [{ type: 'text', text: content }] : content;
  if (!Array.isArray(list)) return content;
  return list.map(function (b) {
    if (!b || typeof b !== 'object') return b;
    const out = Object.assign({}, b);
    delete out.cache_control;
    if (loose && out.type === 'text') out.text = tidy(out.text);
    if (out.type === 'tool_result') out.content = blocks(out.content, false);
    return out;
  });
}

function canonical(body) {
  const out = Object.assign({}, body);
  delete out.stream;
  delete out.metadata;
  delete out.cache_control;
  if (out.system !== undefined) out.system = blocks(out.system, true);
  out.messages = body.messages.map(function (m) {
    return Object.assign({}, m, { content: blocks(m.content, m.role !== 'assistant') });
  });
  if (Array.isArray(out.tools))
    out.tools = out.tools.map(function (t) {
      const tool = Object.assign({}, t);
      delete tool.cache_control;
      return tool;
    });
  return out;
}

// A tool the provider runs itself (web search, code execution) answers from the state of the world.
function asksTheWorld(body) {
  if (body.mcp_servers || body.container) return true;
  return (Array.isArray(body.tools) ? body.tools : []).some(function (t) {
    return !t || (t.type && t.type !== 'custom');
  });
}

// plan(ctx, { method, path, headers, body, provider, base, vkeyId }) -> the key of this request, or null when
// it must not be answered from the cache. Two providers, or two virtual keys, never share an entry: one key's
// holder could otherwise find out what another one asked.
function plan(ctx, req) {
  if (config.get(ctx, 'proxy.cache') !== true) return null;
  if (req.method !== 'POST' || proxytranslate.plainPath(req.path) !== '/v1/messages') return null;
  if (/no-cache|no-store/i.test(String(proxybody.headerOf(req.headers, 'cache-control') || ''))) return null;
  const body = proxybody.jsonOf(req.body);
  if (!body || !router.isValidModel(body.model) || !Array.isArray(body.messages) || asksTheWorld(body)) return null;
  const question = {
    provider: req.provider,
    base: req.base,
    key: req.vkeyId || null,
    beta: proxybody.headerOf(req.headers, 'anthropic-beta') || null,
    body: canonical(body),
  };
  return {
    model: body.model,
    prompt: JSON.stringify(sortKeys(question)),
    stream: body.stream === true,
    base: req.base,
  };
}

// ---- entries ------------------------------------------------------------------------

function ttlMs(ctx) {
  return config.get(ctx, 'proxy.cacheTtlSeconds') * 1000;
}
function clock(nowMs) {
  return { now: new Date(nowMs).toISOString() };
}

// Old answers are deleted, not only ignored. Looking at every entry is not free, so once an hour is enough.
const swept = new Map();
function sweep(ctx, nowMs) {
  const last = swept.get(ctx.configDir);
  if (last !== undefined && nowMs - last < SWEEP_MS) return;
  swept.set(ctx.configDir, nowMs);
  router.cachePurge(ctx, { olderThanMs: ttlMs(ctx) }, clock(nowMs));
}

// The stored answer to this request in Anthropic's format, under an id of its own, or null.
function lookup(ctx, p, nowMs) {
  sweep(ctx, nowMs);
  const hit = router.cacheGet(ctx, p, Object.assign({ ttlMs: ttlMs(ctx) }, clock(nowMs)));
  if (!hit) return null;
  let message;
  try {
    message = JSON.parse(hit.response);
  } catch {
    return null;
  }
  if (!message || !Array.isArray(message.content)) return null;
  return {
    message: Object.assign({ id: 'msg_cache' + crypto.randomBytes(8).toString('hex') }, message),
    ageMs: hit.ageMs,
  };
}

// `std::io` is not an address. A real one has more to it than "::" and a word.
function isAddress(s) {
  return net.isIPv6(s) && s.split(':').filter(Boolean).length > 2;
}

function isPrivate(ctx, texts) {
  const custom = pii.loadCustom(ctx);
  return texts.some(function (t) {
    return pii.detect(t, { custom: custom }).some(function (m) {
      return m.label !== 'ipv6' || isAddress(m.match);
    });
  });
}

function stringsOf(v) {
  if (typeof v === 'string') return [v];
  if (typeof v === 'number') return [String(v)];
  if (!v || typeof v !== 'object') return [];
  return Object.keys(v).flatMap(function (k) {
    return (Array.isArray(v) ? [] : [k]).concat(stringsOf(v[k]));
  });
}

// store(ctx, plan, message, nowMs) -> true when the answer was kept. `message` is a finished answer.
function store(ctx, p, message, nowMs) {
  if (FINISHED.indexOf(message.stop_reason) === -1 || !message.content.length) return false;
  const plain = message.content.every(function (b) {
    return (b.type === 'text' && !(b.citations && b.citations.length)) || b.type === 'tool_use';
  });
  if (!plain) return false; // signed thinking and citations belong to the one answer they came with
  const entry = Object.assign({}, message);
  delete entry.id;
  const text = JSON.stringify(entry);
  if (Buffer.byteLength(text) > MAX_ANSWER) return false;
  if (isPrivate(ctx, stringsOf(message.content).concat([text]))) return false;
  // The cache strips secret shapes from everything it stores. Where that would change a byte, the entry would
  // no longer be the answer.
  if (router.stripSecretText(text) !== text) return false;
  const maxBytes = config.get(ctx, 'proxy.cacheMaxMegabytes') * 1024 * 1024;
  router.cachePut(ctx, Object.assign({}, p, { response: text }), Object.assign({ maxBytes: maxBytes }, clock(nowMs)));
  return true;
}

// ---- the savings ledger ---------------------------------------------------------------

function isLocal(base) {
  try {
    const h = new URL(base).hostname;
    return h === 'localhost' || h === '[::1]' || /^127\./.test(h);
  } catch {
    return false;
  }
}

// One line per hit: what the provider would have charged at list price, in USD, and in TRY at the user's own
// rate of that moment. A local server charges nothing, so a hit there saves tokens and no money.
function recordHit(ctx, p, message, nowMs) {
  const u = message.usage || {};
  const written1h = (u.cache_creation && u.cache_creation.ephemeral_1h_input_tokens) || 0;
  const table = prices.overlay(ctx);
  const local = isLocal(p.base);
  const usd = local
    ? 0
    : cost.costBreakdown({
        model: p.model,
        inputTokens: u.input_tokens,
        outputTokens: u.output_tokens,
        cacheReadTokens: u.cache_read_input_tokens,
        cacheCreationTokens: Math.max(0, (u.cache_creation_input_tokens || 0) - written1h),
        cacheCreation1hTokens: written1h,
        prices: table,
      }).totalUSD;
  const rate = virtualkeys.rateOf(ctx);
  const line = {
    at: new Date(nowMs).toISOString(),
    model: p.model,
    inputTokens: (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0),
    outputTokens: u.output_tokens || 0,
    usd: usd,
    try: rate ? usd * rate : null,
  };
  if (!local && cost.priceFor(p.model, table).fallback) line.estimated = true;
  try {
    fs.appendFileSync(savingsPath(ctx), JSON.stringify(line) + '\n', { mode: 0o600 });
  } catch {
    /* a full disk must not stop an answer that is already here */
  }
}

// Totals of the ledger. savedTry covers the hits made while a rate was set; `withoutRate` counts the others.
function savings(ctx) {
  const out = {
    hits: 0,
    inputTokens: 0,
    outputTokens: 0,
    savedUsd: 0,
    savedTry: null,
    withoutRate: 0,
    estimated: false,
  };
  let raw;
  try {
    raw = fs.readFileSync(savingsPath(ctx), 'utf8');
  } catch {
    return out;
  }
  raw.split('\n').forEach(function (l) {
    let r;
    try {
      r = JSON.parse(l);
    } catch {
      return;
    }
    if (!r || typeof r.usd !== 'number') return;
    out.hits++;
    out.inputTokens += r.inputTokens || 0;
    out.outputTokens += r.outputTokens || 0;
    out.savedUsd += r.usd;
    if (typeof r.try === 'number') out.savedTry = (out.savedTry || 0) + r.try;
    else if (r.usd > 0) out.withoutRate++;
    if (r.estimated) out.estimated = true;
  });
  return out;
}

export { plan, lookup, store, recordHit, savings, savingsPath, canonical, MAX_ANSWER };
