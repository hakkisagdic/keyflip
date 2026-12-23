// The Claude desktop app's own sign-in after a switch and after a person signed in by hand (FAB-4800).
//
// A claude.ai session cookie cannot be renewed without a person, and the server may refuse a saved one:
// then the app drops it and shows its sign-in screen, although the switch put every file in place. This
// module answers three questions, none of which opens a Keychain window by itself:
//   watch()    did the app keep the sign-in it was opened with, or was it refused?
//   sameAs()   which saved account is this sign-in, when it is one keyflip saved or put there itself?
//   saveNew()  a sign-in made by hand since then: save it to its account, when it is certain whose it is.
// Read: cookie names and times, the app's dated organization list, status codes and organization ids of its
// log. Never read or printed: a cookie value or a token.
import fs from 'fs';
import * as appauth from './appauth.js';
import * as profiles from './profiles.js';
import * as sessionage from './sessionage.js';

// Chromium writes a dropped cookie to disk up to 30 s later.
const WATCH_STEPS = 35;
const STEP_MS = 1000;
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

// Did the server refuse the session itself? One refused request can be a hiccup; the account AND its
// organizations refused means that the app is about to show its sign-in screen.
function refusedInLog(ctx, since, opts) {
  const seen = {};
  logLines(ctx, since, opts).forEach(function (line) {
    if (!/\b40[13]\b/.test(line)) return;
    const m = /\/api\/(account|organizations)\b/.exec(line);
    if (m) seen[m[1]] = true;
  });
  return !!(seen.account && seen.organizations);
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
// signed in to the account again after it was saved. null = none saved, or not readable.
function savedAge(ctx, name) {
  try {
    const t = savedTimes(ctx, name);
    if (!t) return null;
    const age = sessionage.describe(t, { staleAfterDays: sessionage.staleAfterDays(ctx.configDir) });
    const used = usedSinceSaved(ctx, name);
    return used === null ? age : Object.assign({}, age, { usedSince: new Date(used).toISOString() });
  } catch {
    return null;
  }
}

// Whose sign-in is it, without the Keychain? Every organization the app used SINCE it was made, in its dated
// list and in its log, must be the same one, and exactly one saved account may have it. Older dates say nothing:
// they can name the account before this one.
function ownerByUse(ctx, signedInAt, opts) {
  const orgs = new Set();
  const dates = orgDates(ctx);
  Object.keys(dates).forEach(function (org) {
    if (Date.parse(dates[org]) >= signedInAt) orgs.add(org.toLowerCase());
  });
  const re = new RegExp('(?:orgId=|/api/organizations/)(' + UUID + ')', 'gi');
  logLines(ctx, signedInAt, opts).forEach(function (line) {
    for (const m of line.matchAll(re)) orgs.add(m[1].toLowerCase());
  });
  if (orgs.size !== 1) return null;
  return appauth.soleProfileOfOrg(ctx, Array.from(orgs)[0]) || null;
}

// Save a sign-in a person made in the app. Nothing happens for one that is saved already.
// -> { result: 'none' | 'unchanged' | 'unknown' | 'not-saved' | 'refreshed' | 'incomplete' | 'refused' | 'failed',
//      account?, signedInAt?, reason? }
//   unknown: it is not certain whose it is (nothing was written); not-saved: an account keyflip does not have.
function saveNew(ctx, opts) {
  opts = opts || {};
  const live = ctx.appDataDir ? liveTimes(ctx) : null;
  if (!live || (opts.since && live.signedInAt < opts.since)) return { result: 'none' };
  if (sameAs(ctx)) return { result: 'unchanged' };
  let det = null;
  try {
    det = appauth.detectAppAccount(ctx);
  } catch {
    det = null;
  }
  const read = !!(det && det.org && !det.reason);
  const name = read ? appauth.ownerOfLogin(ctx, det) : ownerByUse(ctx, live.signedInAt, opts);
  if (!name) return { result: read && name === '' ? 'not-saved' : 'unknown', signedInAt: live.signedInAt };
  const saved = savedTimes(ctx, name);
  if (saved && saved.signedInAt >= live.signedInAt) return { result: 'unchanged', account: name };
  const r = appauth.snapshotToProfile(ctx, name, { run: ctx.run });
  if (r && r.ok) return { result: r.cookies === 'ok' ? 'refreshed' : 'incomplete', account: name };
  return { result: r && r.refused ? 'refused' : 'failed', account: name, reason: (r && r.reason) || null };
}

// Wait until a person has signed in in the app, then save it. opts.keyMemo: the Keychain key this command
// already asked for. Without one (the person refused) it goes on as the background pass does: it never asks here. -> saveNew()'s answer, or 'none' at the end.
async function waitAndSave(ctx, opts) {
  opts = opts || {};
  if (opts.keyMemo && opts.keyMemo.key)
    ctx = Object.assign({}, ctx, { allowKeychainPrompt: true, safeStorageMemo: opts.keyMemo });
  const sleep = opts.sleep || nap;
  const stepMs = opts.stepMs || 3000;
  let left = Math.ceil((opts.timeoutMs || 300000) / stepMs);
  let out = { result: 'none' };
  for (; left > 0; left--) {
    out = saveNew(ctx, opts);
    if (out.result !== 'none' && out.result !== 'unknown' && out.result !== 'incomplete') return out;
    await sleep(stepMs);
  }
  return out;
}

export { savedAge, watch, refusedInLog, sameAs, usedSinceSaved, ownerByUse, saveNew, waitAndSave, WATCH_STEPS };
