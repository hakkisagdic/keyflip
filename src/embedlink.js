// The fast path of one embedding run (`--embed-url`, a second server for the same vector space, FAB-4924): which of
// the two endpoints the next request goes to, how many texts it may carry, and why the fast one is not in use.
//
// A failed request only says that the server is busy, slow or restarting. With `--embed-url-fallback` the run goes
// on through the space's own endpoint and tries the fast path again after a while, with the same-space check in
// front: the server that comes back may hold another model. A failed check is final for the run: the vectors differ.
import { failureKind } from './embed.js';

const FIRST_RETRY_MS = 5 * 60 * 1000;
const MAX_RETRY_MS = 60 * 60 * 1000; // the wait doubles, so a server that stays away costs little

// embedSource() ends with this between two batches when the fast path is due for another try. Its vectors so far are
// in the partial checkpoint, so the caller asks again and goes on from there.
class FastPathDue extends Error {}

function causeOf(checkReason) {
  if (checkReason === 'cosine-too-low') return 'low-cosine';
  if (checkReason === 'transport-unreachable') return 'transport-unreachable';
  return 'transport-error';
}

// Which part failed: 'transport' (the fast path gave no answer), 'space' (the space's own endpoint gave none) or
// 'check' (both answered and the vectors are not the same).
function partOf(checkReason) {
  if (/^transport-/.test(checkReason)) return 'transport';
  return checkReason === 'space-unreachable' ? 'space' : 'check';
}

/**
 * @param {{
 *   embedUrl: string | null, spaceUrl: string, fallback: boolean, batchSize: number, clock?: () => number,
 *   check: (texts: string[]) => Promise<any>, onFallback: (info: any) => void, log?: (line: string) => void,
 * }} o check: the same-space check over sample texts; onFallback: every time the run leaves the fast path
 */
function makeEmbedLink(o) {
  const clock = o.clock || Date.now;
  const log = o.log || function () {};
  const sizes = new Map();
  let samples = [];
  let retryAt = Infinity;
  let waitMs = FIRST_RETRY_MS;

  const link = {
    url: o.embedUrl || null, // null: the space's own endpoint
    lastCheck: null,
    outcome: null, // of the run, for `conv status`: 'passed' | 'refused' | 'fallback'
    why: null, // { part, detail } of the last failure
    resumed: 0, // how often the run went back to the fast path
    start: start,
    failed: failed,
    due: due,
    recheck: recheck,
    size: size,
  };

  // The batch size of the endpoint in use. A request that timed out halves it for the rest of the run.
  function size() {
    const url = link.url || o.spaceUrl;
    if (!sizes.has(url)) sizes.set(url, { max: o.batchSize });
    return sizes.get(url);
  }

  function noteCheck(check) {
    link.lastCheck = check;
    if (!check.ok) link.why = { part: partOf(check.reason), detail: check.detail || check.reason };
  }

  function leave(phase, cause) {
    link.url = null;
    link.outcome = 'fallback';
    retryLater();
    const c = link.lastCheck || {};
    const num = (v) => (typeof v === 'number' ? v : null);
    const info = { cause: cause, phase: phase, detail: link.why.detail };
    o.onFallback(Object.assign(info, { n: num(c.n), median: num(c.median), min: num(c.min) }));
  }

  function retryLater() {
    retryAt = link.why.part === 'check' ? Infinity : clock() + waitMs;
    waitMs = Math.min(waitMs * 2, MAX_RETRY_MS);
  }

  // The check before the first request. -> true: go on (over whichever endpoint) | false: refused
  async function start(texts) {
    samples = texts;
    const check = await o.check(samples);
    noteCheck(check);
    if (check.ok) {
      link.outcome = 'passed';
      return true;
    }
    if (!o.fallback || check.reason === 'space-unreachable') {
      link.outcome = 'refused';
      return false;
    }
    leave('check', causeOf(check.reason));
    return true;
  }

  // A request over the fast path failed for good. -> true: go on through the space's own endpoint
  function failed(err) {
    if (!link.url) return false;
    link.why = { part: 'transport', detail: failureKind(err) };
    if (!o.fallback) return false;
    leave('mid-run', 'transport-error');
    return true;
  }

  function due() {
    return !!o.embedUrl && !link.url && clock() >= retryAt;
  }

  // Try the fast path again when its time has come. -> true: the run is back on it
  async function recheck() {
    if (!due()) return false;
    const check = await o.check(samples);
    noteCheck(check);
    if (check.ok) {
      link.url = o.embedUrl;
      link.resumed++;
      log('the --embed-url endpoint answers again; back to it');
      return true;
    }
    retryLater();
    log(
      retryAt === Infinity
        ? 'the --embed-url endpoint now gives other vectors (' + link.why.detail + '); not used again in this run'
        : 'the --embed-url endpoint is still not usable (' + link.why.detail + ')',
    );
    return false;
  }

  return link;
}

// One line of `conv status` on why runs left the fast path or were refused.
function embedUrlFailureText(stats) {
  const names = { transport: 'no answer', check: 'other vectors', space: 'the space URL gave no answer' };
  const counts = Object.keys(stats.failures).map((part) => part + ' ' + stats.failures[part]);
  const last = stats.lastFailure;
  return (
    'why not: ' +
    counts.join(', ') +
    ' · last: ' +
    (names[last.part] ? last.part + ', ' + names[last.part] : last.part) +
    (last.detail ? ' (' + last.detail + ')' : '') +
    (last.at ? ' at ' + last.at : '')
  );
}

export { embedUrlFailureText, makeEmbedLink, FastPathDue, FIRST_RETRY_MS, MAX_RETRY_MS };
