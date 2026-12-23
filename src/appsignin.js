// The Claude desktop app's own sign-in after a switch and after a person signed in by hand (FAB-4800).
//
// A claude.ai session cookie cannot be renewed without a person, and the server may refuse a saved one:
// then the app drops it and shows its sign-in screen, although the switch put every file in place. This
// module answers three questions, none of which opens a Keychain window by itself:
//   watch()    did the app keep the sign-in it was opened with, or was it refused?
//   sameAs()   which saved account is this sign-in, when it is one keyflip saved or put there itself?
//   saveNew()  a sign-in made by hand since then: save it to its account, when it is certain whose it is.
// Read: cookie names and times, the app's dated organization list, and the sign-in lines and account ids of its
// log. Never read or printed: a cookie value or a token.
import fs from 'fs';
import path from 'path';
import * as appauth from './appauth.js';
import { atomicWrite } from './fsutil.js';
import * as profiles from './profiles.js';
import * as sessionage from './sessionage.js';

// Chromium writes a dropped cookie to disk up to 30 s later.
const WATCH_STEPS = 35;
const STEP_MS = 1000;
// The app writes its files this long after a sign-in, without a word about which one is done.
const SETTLE_MS = 60000;
const LOG_BYTES = 2 * 1024 * 1024;
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';

const nap = (ms) =>
  new Promise(function (resolve) {
    setTimeout(resolve, ms);
  });

// The lines the app logged from `since` (epoch ms) on. The log has one-second stamps.
function logLines(ctx, since, opts) {
  const file = sessionage.claudeLogPath(ctx);
  const text = opts && opts.log !== undefined ? opts.log : file ? sessionage.tail(file, LOG_BYTES) : '';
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
  return logLines(ctx, since, opts).some(function (line) {
    const m = /\[signin\] (?:cookie sessionKey removed\b(.*)|window \d+ at the login page\b(.*))/.exec(line);
    if (!m) return false;
    return m[1] !== undefined ? !/\bcause overwrite\b/.test(m[1]) : !/\bstepUp: yes\b/.test(m[2]);
  });
}

// Watch the app after it was opened. true = it kept its sign-in, false = refused, null = nothing to check.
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
  let last = null;
  for (let i = 0; i < steps; i++) {
    await sleep(process.env.KEYFLIP_TEST_CLAUDE && opts.stepMs === undefined ? 1 : stepMs);
    last = probe();
    if (last === false) return false; // the app dropped the cookie
    if (opts.since && refusedInLog(ctx, opts.since, opts)) return false;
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

// Whose sign-in is it? Only what the app logged AFTER it was made counts: the dated list and config.json can still
// name the account before it. -> { account, org } (org may be null), { clash: true } when two lines disagree, or null
// when no line says it.
function loggedAccount(ctx, signedInAt, opts) {
  const at = new RegExp(
    '\\[account\\] Login-state transition \\(loggedOut: \\w+ \\S+ (true|false), uuid: \\S+ \\S+ ([^)\\s]+)\\)',
  );
  const init = new RegExp('Initialization succeeded\\b.*\\baccountId=(' + UUID + '), orgId=(' + UUID + ')', 'i');
  let who = null;
  let clash = false;
  logLines(ctx, signedInAt, opts).forEach(function (line) {
    let m = at.exec(line);
    if (m) {
      const id = m[1] === 'false' && new RegExp('^' + UUID + '$', 'i').test(m[2]) ? m[2].toLowerCase() : null;
      if (who && who.account !== id) clash = true;
      if (!who && id) who = { account: id, org: null };
      return;
    }
    m = who && init.exec(line); // one before the transition still belongs to the account before it
    if (!m) return;
    if (m[1].toLowerCase() !== who.account || (who.org && who.org !== m[2].toLowerCase())) clash = true;
    who.org = m[2].toLowerCase();
  });
  return clash ? { clash: true } : who;
}

// The saved account a logged one is. '' = keyflip has not saved it, null = not certain.
function ownerOfLogged(ctx, who) {
  let unknownId = false;
  const hits = profiles.list(ctx.configDir).filter(function (n) {
    const oa = (profiles.read(ctx.configDir, n) || {}).oauthAccount || {};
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

// Save a sign-in a person made in the app. Nothing happens for one that is saved already.
// -> { result: 'none' | 'unchanged' | 'unknown' | 'not-saved' | 'refreshed' | 'incomplete' | 'refused' | 'failed',
//      account?, signedInAt?, reason? }
//   unknown: it is not certain whose it is (nothing was written). reason 'no-line': the app's log does not say it;
//   'conflict': it says two things;
//   'other-login': the app's files still hold another account's login; 'settling': made less than a minute ago.
//   not-saved: an account keyflip does not have.
function saveNew(ctx, opts) {
  opts = opts || {};
  const live = ctx.appDataDir ? liveTimes(ctx) : null;
  if (!live || (opts.since && live.signedInAt < opts.since)) return { result: 'none' };
  if (sameAs(ctx)) return { result: 'unchanged' };
  const unsure = (reason) => ({ result: 'unknown', signedInAt: live.signedInAt, reason: reason });
  const who = loggedAccount(ctx, live.signedInAt, opts);
  if (who && who.clash) return unsure('conflict');
  let written = 0;
  try {
    written = fs.statSync(appauth.configPath(ctx)).mtimeMs;
  } catch {
    /* no file */
  }
  const settling = (opts.now || Date.now()) - live.signedInAt < SETTLE_MS || written < live.signedInAt;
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
  if (det && det.org && !det.reason) {
    if (appauth.ownerOfLogin(ctx, det) !== name && !(det.tokenUuids || []).includes(who.account))
      return unsure('other-login');
  } else if (settling) return unsure('settling');
  const saved = savedTimes(ctx, name);
  if (saved && saved.signedInAt >= live.signedInAt) return { result: 'unchanged', account: name };
  const r = appauth.snapshotToProfile(ctx, name, {
    run: ctx.run,
    // The copy must hold the very sign-in that was looked at: another one may have been made meanwhile.
    accept: function (file) {
      const t = file && sessionage.jarTimes(file, { run: ctx.run });
      return !!t && t.signedInAt === live.signedInAt;
    },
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
// ok: what watch() said about the sign-in the app was opened with.
function noteVerdict(ctx, name, ok) {
  if (ok !== true && ok !== false) return;
  const all = readRefused(ctx);
  const t = ok ? null : savedTimes(ctx, name);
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
  usedSinceSaved,
  loggedAccount,
  isNew,
  saveNew,
  waitAndSave,
  noteVerdict,
  refusedAt,
  WATCH_STEPS,
};
