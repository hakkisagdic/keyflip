// @ts-check
// Output-boundary secret masking for conversation search, show, and RAG context.
// Runs only on text leaving convindex/cli/mcp/convexport; never modifies files on disk.
import * as _secretscan from './secretscan.js';
import * as _namedsecrets from './namedsecrets.js';

const TOKEN_CANDIDATE_RE = /[A-Za-z0-9_+/.-]{30,}={0,2}/g;
const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const GIT_SHA_RE = /^(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64})$/;
const GIT_RANGE_RE = /^[0-9a-fA-F]{7,64}\.{2,3}[0-9a-fA-F]{7,64}$/;
const KEYFLIP_JOB_ID_RE = /^j-[A-Za-z0-9-]+$/;
const HEX_32_RE = /^(?:[0-9a-f]{32}|[0-9A-F]{32})$/;
const PURE_BASE64_RE = /^[A-Za-z0-9+/]{40,}={0,2}$/;
const MIN_ENTROPY = 3.5;

const HIT_TEXT_FIELDS = ['title', 'snippet', 'text', 'preview'];

/**
 * Determine whether a token containing `/` looks like a file path or URL path rather than base64.
 * @param {string} token
 * @returns {boolean}
 */
function looksLikePathOrUrl(token) {
  if (!token.includes('/')) return false;
  if (/^(?:\/|\.\.?\/|\/\/)/.test(token) || token.endsWith('/')) return true;
  if (!token.includes('+') && !token.includes('=')) {
    if (/[._-]/.test(token)) return true;
    if (!/[A-Z]/.test(token) || !/[0-9]/.test(token)) return true;
    const parts = token.split('/');
    if (
      parts.length >= 3 &&
      !parts.some((seg) => seg.length >= 20 && /[a-z]/.test(seg) && /[A-Z]/.test(seg) && /[0-9]/.test(seg))
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Return true if a candidate token is an exempt identifier, hash, path, or placeholder.
 * @param {string} core
 * @returns {boolean}
 */
function isExemptToken(core) {
  return (
    UUID_RE.test(core) ||
    GIT_SHA_RE.test(core) ||
    GIT_RANGE_RE.test(core) ||
    KEYFLIP_JOB_ID_RE.test(core) ||
    HEX_32_RE.test(core) ||
    looksLikePathOrUrl(core) ||
    _secretscan.isEnvRefOrEmpty(core)
  );
}

/**
 * Mask secrets that a name gives away, known secret shapes and long high-entropy / pure-base64 tokens in conversation output.
 * Preserves UUIDs, 40/64-hex git SHAs, file/URL paths, keyflip IDs, and low-entropy prose.
 * @param {string | null | undefined} text
 * @returns {{ text: string, count: number }}
 */
function maskConvOutput(text) {
  if (text == null || text === '') {
    return { text: text == null ? '' : String(text), count: 0 };
  }
  // By name first: a shape can take a part of a value, and the rest would stand there.
  const named = _namedsecrets.maskNamed(String(text));
  const first = _secretscan.maskSecrets(named.text, { includeGenericHex: false });
  let extraCount = 0;
  const out = first.text.replace(TOKEN_CANDIDATE_RE, function (match) {
    const leadMatch = /^(?!\.{1,2}\/)(\.+)/.exec(match);
    const prefix = leadMatch ? leadMatch[1] : '';
    const withoutLead = prefix ? match.slice(prefix.length) : match;
    const trailMatch = /(\.+)$/.exec(withoutLead);
    const suffix = trailMatch ? trailMatch[1] : '';
    const core = suffix ? withoutLead.slice(0, withoutLead.length - suffix.length) : withoutLead;
    if (core.length < 32 || isExemptToken(core)) return match;
    const classes =
      (/[a-z]/.test(core) ? 1 : 0) +
      (/[A-Z]/.test(core) ? 1 : 0) +
      (/[0-9]/.test(core) ? 1 : 0) +
      (/[_+/=.-]/.test(core) ? 1 : 0);
    const isMixedLong = core.length >= 32 && classes >= 3;
    const isPureBase64 = core.length >= 40 && PURE_BASE64_RE.test(core) && (classes >= 2 || core.endsWith('='));
    if ((isMixedLong || isPureBase64) && _secretscan.shannonEntropy(core) >= MIN_ENTROPY) {
      extraCount++;
      return prefix + _secretscan.SECRET_MARKER + suffix;
    }
    return match;
  });
  return { text: out, count: named.count + first.count + extraCount };
}

/**
 * Mask text fields on a single search hit without mutating the input or touching ids/paths/scores.
 * @param {Record<string, any>} hit
 * @returns {{ hit: Record<string, any>, count: number }}
 */
function maskHit(hit) {
  if (!hit || typeof hit !== 'object') return { hit: hit, count: 0 };
  const copy = Object.assign({}, hit);
  let count = 0;
  for (const field of HIT_TEXT_FIELDS) {
    if (typeof copy[field] === 'string') {
      const r = maskConvOutput(copy[field]);
      copy[field] = r.text;
      count += r.count;
    }
  }
  return { hit: copy, count: count };
}

/**
 * Mask text fields across a search result object and attach total `masked` count.
 * @param {Record<string, any> | null | undefined} result
 * @param {Map<string, number>} [preCounts]
 * @returns {Record<string, any> | null | undefined}
 */
function maskSearchResult(result, preCounts) {
  if (!result || !Array.isArray(result.hits)) return result;
  let total = 0;
  const maskedHits = result.hits.map(function (h) {
    const res = maskHit(h);
    let pre = 0;
    if (preCounts instanceof Map && h && h.id != null && h.chunk != null) {
      const key = (h.layer || 'main') + '\0' + h.id + '\0' + h.chunk;
      pre = preCounts.get(key) || 0;
    }
    total += pre + res.count;
    return res.hit;
  });
  return Object.assign({}, result, { hits: maskedHits, masked: total });
}

/**
 * Mask title and message text fields on a conversation object without mutating the input.
 * @param {Record<string, any> | null | undefined} conv
 * @returns {{ conv: Record<string, any> | null | undefined, count: number }}
 */
function maskConversation(conv) {
  if (!conv || typeof conv !== 'object') return { conv: conv, count: 0 };
  let count = 0;
  const copy = Object.assign({}, conv);
  if (typeof copy.title === 'string') {
    const t = maskConvOutput(copy.title);
    copy.title = t.text;
    count += t.count;
  }
  if (Array.isArray(copy.messages)) {
    copy.messages = copy.messages.map(function (m) {
      if (!m || typeof m !== 'object' || typeof m.text !== 'string') return m;
      const r = maskConvOutput(m.text);
      count += r.count;
      return Object.assign({}, m, { text: r.text });
    });
  }
  return { conv: copy, count: count };
}

export { maskConvOutput, maskHit, maskSearchResult, maskConversation };
