// One wait per stuck Keychain (FAB-5184).
//
// A Keychain that does not answer (securityd busy, a permission window nobody sees) used to stall every
// command that read it: some reads had no time limit at all, the store asked twice, and every module asked
// again. This module is the one place that remembers, per process, that the Keychain did not answer:
//   - every read gets a limit (READ_MS unless the caller chose one),
//   - after one read times out, the next reads are skipped at once for PAUSE_MS (a CLI run starts clean;
//     the daemon and the MCP server ask again after the pause),
//   - each read that timed out or was skipped is recorded, so the answer can name what it could not read.
// Only reads are covered (find-generic-password, find-internet-password); writes and deletes keep their own
// limits and are never skipped. A skipped read is a failure (code 1, timedOut), never "not found" (44).
import path from 'path';

const READ_MS = 5000; // a read with no limit of its own
const RETRY_MS = 3000; // the store's second ask; also the shortest wait that counts as "the Keychain did not answer"
const PAUSE_MS = 60000; // the same pause as HybridStore's RETRY_MS
const MAX_EVENTS = 500; // a long-lived process keeps at most this many records
const READ_CMDS = new Set(['find-generic-password', 'find-internet-password']);
// Options of `security find-*-password` that take a value (so the value is never mistaken for `-s`).
const VALUE_OPTS = new Set(['-a', '-c', '-C', '-D', '-G', '-j', '-l', '-r', '-s', '-d', '-p', '-P', '-t']);
const NOTE = 'The Keychain did not answer within 5 seconds; these items were not read, so this answer is incomplete.';

const state = { stuckUntil: 0, events: [], seq: 0 };

function isRead(cmd, args) {
  return path.basename(String(cmd || '')) === 'security' && Array.isArray(args) && READ_CMDS.has(args[0]);
}

function itemOf(args) {
  if (!Array.isArray(args)) return 'Keychain';
  for (let i = 1; i < args.length; i++) {
    const a = String(args[i]);
    if (a === '-s') return i + 1 < args.length && String(args[i + 1]) ? String(args[i + 1]) : 'Keychain';
    if (VALUE_OPTS.has(a)) i += 1;
  }
  return 'Keychain';
}

function record(item, why) {
  // A skip of the same item is kept once (moved to the end), so a locked Keychain in a long-lived process does
  // not grow the list; the moved record gets a new sequence number, so no mark taken before it misses it.
  if (why === 'skipped') {
    const i = state.events.findIndex(function (e) {
      return e.why === 'skipped' && e.item === item;
    });
    if (i !== -1) state.events.splice(i, 1);
  }
  state.events.push({ seq: state.seq++, item: item, why: why });
  while (state.events.length > MAX_EVENTS) state.events.shift();
}

// Before a call: null when it is not a Keychain read; a failed result when the read is skipped; otherwise
// `{ timeoutMs }`, the limit the read must run with.
function before(cmd, args, opts, nowMs) {
  if (!isRead(cmd, args)) return null;
  opts = opts || {};
  const now = typeof nowMs === 'number' ? nowMs : Date.now();
  const item = itemOf(args);
  if (now < state.stuckUntil && opts.keychainRetry !== true) {
    record(item, 'skipped');
    return {
      code: 1,
      stdout: '',
      stderr: 'keyflip: the Keychain did not answer earlier in this run; "' + item + '" was not asked',
      error: null,
      timedOut: true,
      skipped: true,
    };
  }
  return { timeoutMs: opts.timeoutMs > 0 ? opts.timeoutMs : READ_MS };
}

// After a call that really ran. `timeoutMs` is the limit it ran with: a read cut short by a caller's own time
// budget (below RETRY_MS) says nothing about the Keychain, so it neither pauses reads nor is recorded here.
function after(cmd, args, result, nowMs, timeoutMs) {
  if (!isRead(cmd, args) || !result || result.skipped || result.refused) return;
  const now = typeof nowMs === 'number' ? nowMs : Date.now();
  const item = itemOf(args);
  if (result.timedOut) {
    if (typeof timeoutMs === 'number' && timeoutMs > 0 && timeoutMs < RETRY_MS) return;
    state.stuckUntil = now + PAUSE_MS;
    record(item, 'timeout');
    return;
  }
  if (result.error) return; // `security` did not start: nothing is known about the Keychain
  // The Keychain answered (found, not found, refused): reads go on, and a timeout of this same item that came
  // right before (the store's first ask, then a second ask that worked) was not a miss after all.
  state.stuckUntil = 0;
  const last = state.events[state.events.length - 1];
  if (last && last.why === 'timeout' && last.item === item) state.events.pop();
}

function mark() {
  return state.seq;
}

function report(fromMark) {
  const from = typeof fromMark === 'number' ? fromMark : 0;
  const unread = [];
  state.events.forEach(function (e) {
    if (e.seq >= from && unread.indexOf(e.item) === -1) unread.push(e.item);
  });
  if (!unread.length) return null;
  return { answered: false, unread: unread, note: NOTE };
}

function _resetForTests() {
  state.stuckUntil = 0;
  state.events = [];
  state.seq = 0;
}

export { READ_MS, RETRY_MS, PAUSE_MS, isRead, itemOf, before, after, mark, report, _resetForTests };
