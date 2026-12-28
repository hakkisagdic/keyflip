// The Claude desktop app's own sign-in after a switch and after a person signed in by hand (FAB-4800).
//
// A claude.ai session cookie cannot be renewed without a person, and the server may refuse a saved one:
// then the app drops it and shows its sign-in screen, although the switch put every file in place. This
// module answers four questions, none of which opens a Keychain window by itself:
//   watch()    did the app keep the sign-in it was opened with, or was it refused?
//   sameAs()   which saved account is this sign-in, when it is one keyflip saved or put there itself?
//   saveNew()  a sign-in made by hand since then: save it to its account, when it is certain whose it is.
//   certainAccount()  which saved account is the app on, for a pass that may not ask for the Keychain key?
// Read: cookie names and times, the app's dated organization list, and the sign-in lines and account ids of its
// log. Never read or printed: a cookie value or a token.
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import * as appauth from './appauth.js';
import { atomicWrite } from './fsutil.js';
import * as profiles from './profiles.js';
import * as sessionage from './sessionage.js';

// Chromium writes a dropped cookie to disk up to 30 s later.
const WATCH_STEPS = 35;
const STEP_MS = 1000;
// The app writes its files this long after a sign-in, without a word about which one is done.
const SETTLE_MS = 60000;
// A sign-in and its line in the log are at most this far apart.
const NEAR_MS = 10000;
// The log has one-second stamps and the two are written on their own: the line may seem a moment older.
const SLACK_MS = 2000;
// A cookie file that is still behind the log after this long will not catch up by itself: the person is told.
const STALE_MS = 10 * 60000;
const LOG_BYTES = 2 * 1024 * 1024;
// To find the line of the last switch, which can be weeks old.
const WHOLE_LOG = 64 * 1024 * 1024;
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';

const nap = (ms) =>
  new Promise(function (resolve) {
    setTimeout(resolve, ms);
  });

// The lines the app logged from `since` (epoch ms) on. The log has one-second stamps.
function logLines(ctx, since, opts) {
  const file = sessionage.claudeLogPath(ctx);
  const text =
    opts && opts.log !== undefined ? opts.log : file ? sessionage.tail(file, (opts && opts.bytes) || LOG_BYTES) : '';
  const from = Math.floor(since / 1000) * 1000;
  let on = false;
  return String(text || '')
    .split('\n')
    .filter(function (line) {
      const at = sessionage.stampMs(line);
      if (at !== null) on = at >= from; // a line without a stamp belongs to the one before it
      return on;
    });
}

// Did the app drop the sign-in it was opened with? It writes a "[signin]" line when its session cookie is removed and
// one when a window reaches the login page. A single refused request is no such line, and neither is a cookie that is
// replaced by a newer one, or the page that asks a signed-in person to confirm who they are (stepUp).
function refusedInLog(ctx, since, opts) {
  return lastRefusal(ctx, since, opts) !== null;
}
// When the last of these lines was written (epoch ms), or null.
function lastRefusal(ctx, since, opts) {
  const line = logLines(ctx, since, opts).filter(isRefusal).pop();
  return line === undefined ? null : sessionage.stampMs(line) || since;
}
function isRefusal(line) {
  const m = /\[signin\] (?:cookie sessionKey removed\b(.*)|window \d+ at the login page\b(.*))/.exec(line);
  if (!m) return false;
  return m[1] !== undefined ? !/\bcause overwrite\b/.test(m[1]) : !/\bstepUp: yes\b/.test(m[2]);
}

// Did a person sign in to `target` in the app after its last refusal, and is the app still on it? Then it is where the
// switch wanted it. Only seen when the look comes late, as after a crash: watch() ends at a refusal at once.
function signedInAgain(ctx, since, target, opts) {
  const refused = lastRefusal(ctx, since, opts);
  const own = accountOf(ctx, target).accountUuid;
  if (refused === null || !own) return false;
  const last = accountLines(ctx, since, opts)
    .filter((l) => l.org === undefined && l.at > refused)
    .pop();
  return !!last && last.id === own.toLowerCase();
}

// Watch the app after it was opened. true = it kept its sign-in, false = refused, null = nothing to check.
// opts.target: the account it was opened for. A sign-in a person made there since the refusal counts as kept.
async function watch(ctx, opts) {
  opts = opts || {};
  if (!ctx.appDataDir) return null;
  const sleep = opts.sleep || nap;
  const probe =
    opts.session ||
    function () {
      try {
        return appauth.liveAppSession(ctx, { run: ctx.run }).signedIn;
      } catch {
        return null;
      }
    };
  const steps = typeof opts.polls === 'number' ? opts.polls : process.env.KEYFLIP_TEST_CLAUDE ? 1 : WATCH_STEPS;
  const stepMs = typeof opts.stepMs === 'number' ? opts.stepMs : STEP_MS;
  const again = () => !!(opts.since && opts.target) && signedInAgain(ctx, opts.since, opts.target, opts);
  let last = null;
  for (let i = 0; i < steps; i++) {
    await sleep(process.env.KEYFLIP_TEST_CLAUDE && opts.stepMs === undefined ? 1 : stepMs);
    last = probe();
    // The app dropped the cookie, or says that it was refused.
    if (last === false || (opts.since && refusedInLog(ctx, opts.since, opts))) return again();
  }
  return last === true;
}

function liveTimes(ctx) {
  return sessionage.jarTimes(appauth.cookiesPath(ctx), { run: ctx.run }) || null;
}
function savedTimes(ctx, name) {
  return sessionage.jarTimes(appauth.profileCookiesPath(ctx, name), { run: ctx.run }) || null;
}

// The saved account whose captured cookie is the very one the app holds (made at the same moment), or null.
function sameAs(ctx) {
  const live = liveTimes(ctx);
  if (!live) return null;
  const hits = profiles.list(ctx.configDir).filter(function (n) {
    const saved = savedTimes(ctx, n);
    return !!saved && saved.signedInAt === live.signedInAt;
  });
  return hits.length === 1 ? hits[0] : null;
}

// When the app last used an account's organization, from its dated list (epoch ms), or null.
function lastUsed(ctx, name) {
  const m = profiles.read(ctx.configDir, name);
  const org = m && m.oauthAccount && m.oauthAccount.organizationUuid;
  if (!org) return null;
  const at = Date.parse(orgDates(ctx)[org] || '');
  return isNaN(at) ? null : at;
}
function orgDates(ctx) {
  const out = {};
  try {
    const cfg = JSON.parse(fs.readFileSync(appauth.configPath(ctx), 'utf8'));
    Object.keys(cfg).forEach(function (k) {
      const m = /^dxt:allowlistLastUpdated:(.+)$/.exec(k);
      if (m) out[m[1]] = String(cfg[k]);
    });
  } catch {
    /* no list */
  }
  return out;
}

// Was the app signed in to this account after its sign-in was saved? Then that was another, newer sign-in,
// and signing out of it in the app usually ends the saved one too. -> the time it was last used, or null.
function usedSinceSaved(ctx, name) {
  const used = lastUsed(ctx, name);
  if (used === null || sameAs(ctx) === name) return null;
  try {
    const saved = fs.statSync(appauth.profileCookiesPath(ctx, name)).mtimeMs;
    return used > saved + 3600 * 1000 ? used : null;
  } catch {
    return null;
  }
}

// How old the account's saved desktop sign-in is (sessionage.describe()), with `usedSince` when the app was
// signed in to the account again after it was saved, and `refusedAt` when claude.ai refused it before. null = none saved, or not readable.
function savedAge(ctx, name) {
  try {
    const t = savedTimes(ctx, name);
    if (!t) return null;
    const age = sessionage.describe(t, { staleAfterDays: sessionage.staleAfterDays(ctx.configDir) });
    const used = usedSinceSaved(ctx, name);
    const refused = refusedAt(ctx, name);
    return Object.assign(
      {},
      age,
      used === null ? null : { usedSince: new Date(used).toISOString() },
      refused === null ? null : { refusedAt: refused },
    );
  } catch {
    return null;
  }
}

// What the app logged about its account since `since`, in order: { at, id } for each "Login-state transition" (id null
// = signed out) and { at, id, org } for each session list it opened. Accounts and organizations only.
function accountLines(ctx, since, opts) {
  const move = /\[account\] Login-state transition \(loggedOut: \w+ \S+ (true|false), uuid: \S+ \S+ ([^)\s]+)\)/;
  const init = new RegExp('Initialization succeeded\\b.*\\baccountId=(' + UUID + '), orgId=(' + UUID + ')', 'i');
  const id = new RegExp('^' + UUID + '$', 'i');
  const out = [];
  logLines(ctx, since, opts).forEach(function (line) {
    const at = sessionage.stampMs(line);
    let m = move.exec(line);
    if (m) return void out.push({ at: at, id: m[1] === 'false' && id.test(m[2]) ? m[2].toLowerCase() : null });
    m = init.exec(line);
    if (m) out.push({ at: at, id: m[1].toLowerCase(), org: m[2].toLowerCase() });
  });
  return out;
}

// Whose sign-in is the one made at `signedInAt`? The app logs the change of account in the same second, so only a
// line within NEAR_MS of it speaks for it: the app writes its cookies up to 30 s late, and until then the file holds
// the sign-in of the account before. -> one of
//   { account, org, at }  the account (org may be null) and when the last change was logged
//   { stale, at }         the app changed its account since then: this cookie is not the one it uses
//   { clash }             two lines disagree
//   null                  the log says nothing
function loggedAccount(ctx, signedInAt, opts) {
  const all = accountLines(ctx, signedInAt - SLACK_MS, opts);
  const moves = all.filter((l) => l.org === undefined);
  if (!moves.length) return null;
  const last = moves[moves.length - 1];
  const near = moves.filter((l) => l.id && l.at <= signedInAt + NEAR_MS);
  if (!near.length || last.id !== near[near.length - 1].id) return { stale: true, at: last.at };
  const account = near[0].id;
  // A session list opened before the change still belongs to the account before it.
  const lists = all.slice(all.indexOf(near[0])).filter((l) => l.org !== undefined);
  const orgs = new Set(lists.map((l) => l.org));
  if (orgs.size > 1 || near.concat(lists).some((l) => l.id !== account)) return { clash: true };
  return { account: account, org: orgs.size ? Array.from(orgs)[0] : null, at: last.at };
}

// The saved account the app is on, told without the Keychain key, or why that is not certain. A switch saves the login it
// replaces under this name, so a guess is never good enough: every sign that keyflip can read has to name the same one.
//   the cookie    made at the very moment of exactly one saved sign-in
//   the app's log  its last line about an account names that one and its organization
//   the app's list of organizations  its newest one is that organization (one sign-in can use several)
// -> { account } or { why }, a few words without a name
function certainAccount(ctx, opts) {
  const live = ctx.appDataDir ? liveTimes(ctx) : null;
  const name = live ? sameAs(ctx) : null;
  if (!name) return { why: 'its sign-in is not exactly one that keyflip has saved' };
  const own = accountOf(ctx, name);
  if (!own.accountUuid || !own.organizationUuid) return { why: 'the saved account has no id to compare with' };
  // Only the last line counts: a switch by keyflip leaves no line of a sign-out, just the first one of the next account.
  // The last one written, whatever its time: after the clock was set back it is older than lines before it.
  const last = accountLines(ctx, 0, Object.assign({ bytes: WHOLE_LOG }, opts)).pop();
  if (!last || !(last.at >= Math.floor((live.signedInAt - SLACK_MS) / 1000) * 1000))
    return { why: "the app's log does not say which account it uses since its sign-in" };
  if (last.id !== own.accountUuid.toLowerCase()) return { why: "the app's log names another account than its sign-in" };
  if (last.org === undefined) return { why: "the app's log does not say which organization it uses yet" };
  if (last.org !== own.organizationUuid.toLowerCase()) return { why: 'the app uses another organization' };
  // The app keeps this list itself. Without it, or without a date in it, one sign is missing, and that is not certain.
  const dates = orgDates(ctx);
  const at = (org) => Date.parse(dates[org]) || 0;
  const orgs = Object.keys(dates).filter(at);
  if (!orgs.length) return { why: "the app's list of organizations is missing or cannot be read" };
  const newest = Math.max(...orgs.map(at));
  if (orgs.some((org) => at(org) === newest && org.toLowerCase() !== last.org))
    return { why: 'the app last used another organization' };
  if (hasTokenOfAnother(ctx, name)) return { why: "the app's token is the one of another saved account" };
  // The app writes its cookies later than its token. After a sign-in to another account the token can be that one's, while
  // the app was started again with the cookies it had.
  const doubt = hasTokenOf(ctx, name) ? null : otherSinceKnown(ctx, own.accountUuid.toLowerCase(), opts);
  if (doubt) return { why: doubt + ', and its token is not the saved one' };
  return { account: name };
}

// The last login that keyflip put into the app: { id, line }. line: the last one about an account that the app had logged
// before that (its key), or null. Told by that line and not by the time, because a clock can be set back.
function putFile(ctx) {
  return path.join(ctx.configDir, 'app', '.last-put');
}
const keyOf = (l) => crypto.createHash('sha256').update([l.at, l.id, l.org].join(' ')).digest('hex').slice(0, 16);
function lastPut(ctx) {
  try {
    const p = JSON.parse(fs.readFileSync(putFile(ctx), 'utf8'));
    return p && typeof p.id === 'string' ? p : null;
  } catch {
    return null;
  }
}
function notePut(ctx) {
  try {
    const last = accountLines(ctx, 0, { bytes: WHOLE_LOG }).pop();
    const put = { id: crypto.randomUUID(), line: last ? keyOf(last) : null };
    atomicWrite(putFile(ctx), JSON.stringify(put) + '\n', 0o600);
  } catch {
    /* without a note certainAccount() is more careful */
  }
}

// Can the app have been on another account than `own` since its sign-in was last known to be of that one: put there by
// keyflip, or made by a person (the log says so)? -> why, or null. The app cuts its log now and then, so one in which
// neither of the two is left proves nothing, whatever it names.
function otherSinceKnown(ctx, own, opts) {
  const lines = accountLines(ctx, 0, Object.assign({ bytes: WHOLE_LOG }, opts));
  const put = lastPut(ctx);
  const known = Math.max(
    put && put.line ? lines.map(keyOf).lastIndexOf(put.line) : -1,
    lines.findLastIndex((l) => l.org === undefined && l.id === own),
  );
  if (known === -1) return "the app's log does not reach back to its last known sign-in";
  return lines.slice(known + 1).some((l) => l.id !== own) ? 'the app was on another account since' : null;
}

// Does the app hold the saved login of this account already, just as a switch puts it there? Its cookies are the ones that
// were saved, and so are its tokens, or a switch was cut off between the two files.
function isPut(ctx, name) {
  return sameAs(ctx) === name && (hasTokenOf(ctx, name) || appauth.switchUnfinished(ctx));
}

// Is the token in the app byte for byte the saved one of another account? Its cookies are then not of the same sign-in.
function hasTokenOfAnother(ctx, name) {
  const live = tokensIn(appauth.configPath(ctx));
  return profiles
    .list(ctx.configDir)
    .some((n) => n !== name && tokensIn(appauth.profilePath(ctx, n)).some((v) => live.includes(v)));
}
// Are all tokens in the app byte for byte the saved ones of this account?
function hasTokenOf(ctx, name) {
  const saved = tokensIn(appauth.profilePath(ctx, name));
  const live = tokensIn(appauth.configPath(ctx));
  return live.length > 0 && live.every((v) => saved.includes(v));
}
function tokensIn(file) {
  try {
    const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
    return appauth.KEYS.map((k) => cfg[k]).filter((v) => typeof v === 'string' && v);
  } catch {
    return [];
  }
}

function accountOf(ctx, name) {
  return (profiles.read(ctx.configDir, name) || {}).oauthAccount || {};
}

// The saved account a logged one is. '' = keyflip has not saved it, null = not certain.
function ownerOfLogged(ctx, who) {
  let unknownId = false;
  const hits = profiles.list(ctx.configDir).filter(function (n) {
    const oa = accountOf(ctx, n);
    if (!oa.accountUuid) unknownId = true;
    return String(oa.accountUuid || '').toLowerCase() === who.account && (!who.org || oa.organizationUuid === who.org);
  });
  if (hits.length === 1) return hits[0];
  return hits.length || unknownId ? null : '';
}

// Has a person signed in in the app since then, to something that is not saved yet?
function isNew(ctx, opts) {
  const live = ctx.appDataDir ? liveTimes(ctx) : null;
  return !!live && !((opts && opts.since) > live.signedInAt) && !sameAs(ctx);
}

// For snapshotToProfile's `accept`: does the copy hold the very sign-in that was looked at (`seen`: jarTimes() of the
// live file before)? Another one may have been made meanwhile.
function sameSignIn(ctx, seen) {
  return function (file) {
    const t = file && sessionage.jarTimes(file, { run: ctx.run });
    return (t ? t.signedInAt : null) === (seen ? seen.signedInAt : null);
  };
}

// Save a sign-in a person made in the app. Nothing happens for one that is saved already.
// -> { result: 'none' | 'unchanged' | 'unknown' | 'not-saved' | 'refreshed' | 'incomplete' | 'refused' | 'failed',
//      account?, signedInAt?, reason? }
//   unknown: it is not certain whose it is (nothing was written). reason 'no-line': the app's log does not say it;
//   'conflict': it says two things;
//   'other-login': the app's files still hold another account's login; 'settling': the app has not written its files
//   since the last change of account, or that was less than a minute ago.
//   not-saved: an account keyflip does not have.
function saveNew(ctx, opts) {
  opts = opts || {};
  const live = ctx.appDataDir ? liveTimes(ctx) : null;
  if (!live || (opts.since && live.signedInAt < opts.since)) return { result: 'none' };
  const unsure = (reason) => ({ result: 'unknown', signedInAt: live.signedInAt, reason: reason });
  const now = opts.now || Date.now();
  const same = sameAs(ctx);
  if (same) {
    // Saved already, unless the app is on another account by now and has not written its cookies yet.
    const last = accountLines(ctx, live.signedInAt - SLACK_MS, opts)
      .filter((l) => l.org === undefined && l.id)
      .pop();
    const own = accountOf(ctx, same).accountUuid;
    const behind = last && own && last.id !== own.toLowerCase() && now - last.at < STALE_MS;
    return behind ? unsure('settling') : { result: 'unchanged' };
  }
  const who = loggedAccount(ctx, live.signedInAt, opts);
  if (who && who.clash) return unsure('conflict');
  if (who && who.stale) return unsure(now - who.at < STALE_MS ? 'settling' : 'conflict');
  let written = 0;
  try {
    written = fs.statSync(appauth.configPath(ctx)).mtimeMs;
  } catch {
    /* no file */
  }
  const changed = who ? Math.max(who.at, live.signedInAt) : live.signedInAt;
  const settling = now - changed < SETTLE_MS || written < changed;
  if (!who) return unsure(settling ? 'settling' : 'no-line');
  const name = ownerOfLogged(ctx, who);
  if (name === '') return { result: 'not-saved', signedInAt: live.signedInAt };
  if (!name) return unsure('conflict');
  // The cookie is the new one, but config.json is written by itself and can still hold the login before it.
  let det = null;
  try {
    det = appauth.detectAppAccount(ctx);
  } catch {
    det = null;
  }
  const ids = (det && det.tokenUuids) || []; // empty when the login could not be read
  if (ids.length) {
    const owner = appauth.ownerOfLogin(ctx, det);
    const org = accountOf(ctx, name).organizationUuid;
    const sameOrg = det.org ? det.org === org : ids.includes(org);
    const its = owner === name || (!owner && ids.includes(who.account)); // no owner: several fit, or no organization read
    if (!sameOrg || !its) return unsure('other-login');
  } else if (settling) return unsure('settling');
  const saved = savedTimes(ctx, name);
  if (saved && saved.signedInAt >= live.signedInAt) return { result: 'unchanged', account: name };
  const r = appauth.snapshotToProfile(ctx, name, {
    run: ctx.run,
    accept: sameSignIn(ctx, live),
  });
  if (r && r.ok) return { result: r.cookies === 'ok' ? 'refreshed' : 'incomplete', account: name };
  if (r && r.changed) return unsure('settling');
  return { result: r && r.refused ? 'refused' : 'failed', account: name, reason: (r && r.reason) || null };
}

// Wait until a person has signed in in the app, then save it. opts.keyMemo: the Keychain key this command
// already asked for. Without one (the person refused) it goes on as the background pass does: it never asks here.
// opts.guard(fn): runs the save under keyflip's lock, which is not held while waiting.
// -> saveNew()'s answer, or 'none' at the end.
async function waitAndSave(ctx, opts) {
  opts = opts || {};
  if (opts.keyMemo && opts.keyMemo.key)
    ctx = Object.assign({}, ctx, { allowKeychainPrompt: true, safeStorageMemo: opts.keyMemo });
  const sleep = opts.sleep || nap;
  const stepMs = opts.stepMs || 3000;
  let left = Math.ceil((opts.timeoutMs || 300000) / stepMs);
  let out = { result: 'none' };
  for (; left > 0; left--) {
    if (isNew(ctx, opts)) {
      try {
        const save = () => saveNew(ctx, opts);
        out = opts.guard ? await opts.guard(save) : save();
      } catch {
        out = { result: 'none' }; // another keyflip is at work: try again
      }
      if (out.result !== 'none' && out.result !== 'unknown' && out.result !== 'incomplete') return out;
    }
    await sleep(stepMs);
  }
  return out;
}

// ---- a saved sign-in that was refused ----
// Remembered by the moment it was made (no secret), so that it stops counting as soon as a newer one is saved. The
// automatic switch leaves such an account alone: it would close Claude for a sign-in screen again and again.
function refusedFile(ctx) {
  return path.join(ctx.configDir, 'freshness', 'app-refused.json');
}
function readRefused(ctx) {
  try {
    const j = JSON.parse(fs.readFileSync(refusedFile(ctx), 'utf8'));
    return j && typeof j === 'object' && !Array.isArray(j) ? j : {};
  } catch {
    return {};
  }
}
// ok: what watch() said about the sign-in the app was opened with, at `since` (when known). A refusal is one of the copy
// that was saved then, also when a person signed in again after it; a copy saved since holds another sign-in.
function noteVerdict(ctx, name, ok, since) {
  if (ok !== true && ok !== false) return;
  if (ok && since && refusedInLog(ctx, since)) ok = false;
  const all = readRefused(ctx);
  const t = ok ? null : savedTimes(ctx, name);
  if (t && since && t.signedInAt > since) return;
  if (!t && !Object.hasOwn(all, name)) return;
  if (t) all[name] = { signedInAt: t.signedInAt, at: new Date().toISOString() };
  else if (ok) delete all[name];
  try {
    fs.mkdirSync(path.dirname(refusedFile(ctx)), { recursive: true });
    atomicWrite(refusedFile(ctx), JSON.stringify(all, null, 2) + '\n', 0o600);
  } catch {
    /* best effort */
  }
}
// When claude.ai refused the account's saved sign-in (ISO time), or null: never, or a newer one is saved.
function refusedAt(ctx, name) {
  const all = readRefused(ctx);
  const r = Object.hasOwn(all, name) ? all[name] : null;
  if (!r || typeof r.signedInAt !== 'number') return null;
  const t = savedTimes(ctx, name);
  return t && t.signedInAt !== r.signedInAt ? null : r.at || null;
}

export {
  savedAge,
  watch,
  refusedInLog,
  sameAs,
  certainAccount,
  notePut,
  isPut,
  lastPut,
  usedSinceSaved,
  loggedAccount,
  isNew,
  sameSignIn,
  saveNew,
  waitAndSave,
  noteVerdict,
  refusedAt,
  WATCH_STEPS,
};
