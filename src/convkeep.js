// Which words of a chat the index holds that its source no longer has (FAB-3638). An app can cut a chat short, empty it,
// or go back in it and go on from there. The index then keeps what is gone beside what is new, because it may be the last
// copy. All of this works on the chunks of the index, so a kept chunk stays as it was made: masked, with its pictures.
import * as _convmine from './convmine.js';

const linesOf = (text) =>
  String(text || '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

// What stands in a line in place of a word or a secret (src/profanity.js, src/secretscan.js, src/redact.js).
const MARK = /\[…\]|\[REDACTED(?::[^\]]*)?\]|«keyflip_redacted»/;

// Is `masked` the line `plain` with something in it masked? Everything around the marks is the same, and that is a good
// part of it: a line that is little more than a mark could be any.
function isMasked(masked, plain) {
  const parts = masked.split(new RegExp(MARK.source, 'g'));
  if (parts.length < 2) return false;
  const last = parts.length - 1;
  let at = 0;
  let kept = 0;
  for (let i = 0; i <= last; i++) {
    const found = i === last ? plain.length - parts[i].length : plain.indexOf(parts[i], at);
    if (found < at || (i === 0 && found) || !plain.startsWith(parts[i], found)) return false;
    at = found + parts[i].length;
    kept += parts[i].length;
  }
  return kept * 5 >= plain.length * 2;
}

// The lines of `was` that are not in `now`. A line that is masked in one of the two is the same line. `all` is the text of
// `now` as one: a line that a chunk began or ended in the middle of is a part of it.
function missingLines(was, now, all) {
  const have = new Set(now);
  const gone = was.filter((l) => !have.has(l) && !(all && all.includes(l)));
  if (!gone.length) return gone;
  const had = new Set(was);
  const fresh = Array.from(have).filter((l) => !had.has(l));
  const masked = fresh.filter((l) => MARK.test(l));
  return gone.filter(
    (l) => !masked.some((m) => isMasked(m, l)) && !(MARK.test(l) && fresh.some((f) => isMasked(l, f))),
  );
}

// A label without bytes says that something was attached, not what: once the bytes are found it reads otherwise.
const EMPTY_LABEL = /^\[(?:image|file): [^\]]*not embedded\]$/;

// The chunks of `old` with a line that none of `now` has. `overlap`: CHUNK_OVERLAP of src/convindex.js
function lostChunks(old, now, overlap) {
  const same = new Set(now.map((c) => c.h));
  const open = old.filter((c) => !same.has(c.h));
  if (!open.length) return [];
  const whole = _convmine.joinPieces(now, overlap).map((p) => p.text);
  const lines = now.flatMap((c) => linesOf(c.text)).concat(whole.flatMap(linesOf));
  const all = whole.join('\n');
  return open.filter(
    (c) =>
      missingLines(
        linesOf(c.text).filter((l) => !EMPTY_LABEL.test(l)),
        lines,
        all,
      ).length,
  );
}

/**
 * The chunks to store for a source that is read again: `now`, and where words of `old` are gone, the chunks that hold
 * them, in their old places. When `now` has nothing new, `old` as it is.
 * @param {any[]} old
 * @param {any[]} now
 * @param {number} overlap
 * @returns {{ chunks: any[], kept: number }}
 */
function withLost(old, now, overlap) {
  const lost = lostChunks(old, now, overlap);
  if (!lost.length) return { chunks: now, kept: 0 };
  if (!lostChunks(now, old, overlap).length) return { chunks: old, kept: lost.length };
  // Each goes behind the chunk it stood behind: the pieces of one long message stay together.
  const isNow = new Set(now.map((c) => c.h));
  const isLost = new Set(lost);
  const behind = new Map(); // hash of a chunk of `now`, or null for the beginning -> what follows it
  let anchor = null;
  for (const c of old) {
    if (isLost.has(c)) behind.set(anchor, (behind.get(anchor) || []).concat(c));
    else if (isNow.has(c.h)) anchor = c.h;
  }
  const take = (h) => {
    const list = behind.get(h) || [];
    behind.delete(h);
    return list;
  };
  const chunks = take(null).concat(now.flatMap((c) => [c].concat(take(c.h))));
  return { chunks: chunks.map((c, n) => Object.assign({}, c, { n: n })), kept: lost.length };
}

export { withLost, lostChunks, missingLines };
