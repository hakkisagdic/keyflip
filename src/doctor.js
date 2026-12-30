// Connectivity + config diagnostics (#13).
//   probe(url)     — cheap reachability: ANY HTTP status = reachable; only DNS/
//                    connect/TLS/timeout = failure.
//   diagnose(ctx)  — a `keyflip doctor` report over config + providers + creds.
//   test(provider) — one minimal REAL request to a provider endpoint (auth check).
import fs from 'fs';
import os from 'os';
import path from 'path';
import * as provider from './provider.js';
import * as _vcs from './vcs.js';
import * as _secretpaths from './secretpaths.js';
import * as _sessions from './sessions.js';
import * as _appauth from './appauth.js';
import * as _llm from './llm.js';
import * as _schedule from './schedule.js';
import * as _autosvc from './autoswitchservice.js';
import * as _convindex from './convindex.js';
import * as _leakscan from './leakscan.js';
import * as _chains from './chains.js';
import * as _memory from './memory.js';
import * as _profiles from './profiles.js';
import * as _retention from './retention.js';
import * as _convbackup from './convbackup.js';
import * as _threads from './threads.js';
import * as _sessionage from './sessionage.js';
import * as _instances from './instances.js';
import * as _codex from './codex.js';
import * as _oauth from './oauth.js';
import * as _selfbin from './selfbin.js';
import * as _failover from './failover.js';
import * as _config from './config.js';
import * as _agentUi from './kfagent/ui.js';
import * as _keyflipd from './keyflipd.js';
import * as _notify from './notify.js';
import { redact } from './redact.js';

async function probe(url, opts) {
  opts = opts || {};
  const doFetch = opts.fetch || (typeof fetch !== 'undefined' ? fetch : null);
  const clock =
    opts.clock ||
    function () {
      return Date.now();
    };
  if (!doFetch) return { url: url, ok: null, reason: 'no fetch' };
  const t0 = clock();
  try {
    const res = await doFetch(url, {
      method: 'GET',
      signal:
        typeof AbortSignal !== 'undefined' && AbortSignal.timeout
          ? AbortSignal.timeout(opts.timeoutMs || 8000)
          : undefined,
    });
    return { url: url, ok: true, ms: clock() - t0, httpStatus: (res && res.status) || null };
  } catch (e) {
    const kind = /timeout|aborted/i.test((e && e.message) || '') ? 'timeout' : 'network';
    return { url: url, ok: false, ms: clock() - t0, reason: kind };
  }
}

// Structured health checks. Returns { checks: [{name, ok, detail}], ok }.
async function diagnose(ctx, opts) {
  opts = opts || {};
  const checks = [];
  // ok: true | false (problem) | 'warn' (advisory). fix: optional remediation hint.
  // extra: optional structured fields merged into the check, so `--json` and the MCP tool can carry
  // a whole inventory while the printed line stays one line.
  const add = function (name, ok, detail, fix, extra) {
    checks.push(Object.assign({ name: name, ok: ok, detail: detail || '', fix: fix || undefined }, extra || {}));
  };

  add('claude config dir', fs.existsSync(ctx.claudeDir), ctx.claudeDir);
  let hasLogin = false;
  try {
    hasLogin = !!ctx.store.getLive();
  } catch (e) {
    hasLogin = null;
  }
  add(
    'claude code login',
    hasLogin === true,
    hasLogin === null ? 'credential store unreadable (keychain locked?)' : hasLogin ? 'present' : 'not logged in',
  );
  if (ctx.appDataDir) add('desktop app data', fs.existsSync(ctx.appDataDir), ctx.appDataDir);

  // --- state-hygiene checks (local, no network) ---
  secretsInGit(ctx, add);
  versioningState(ctx, add);
  appSession(ctx, add, opts);
  autoUpdates(ctx, add);
  signInAge(ctx, add, opts);
  codexCaptures(ctx, add);
  orphanSessions(ctx, add);
  rebindBackups(ctx, add);
  threadsCheck(ctx, add);
  keepsakeCopiesCheck(ctx, add);
  chainsCheck(ctx, add);
  emptyProjectsCheck(ctx, add);
  retentionCheck(ctx, add);
  conversationBackup(ctx, add);
  quotaPressure(ctx, add);
  choreProvider(ctx, add);
  tokenRenewalCheck(ctx, add, opts);
  backgroundServices(ctx, add, opts);
  daemonCheck(ctx, add, opts);
  runnerPriority(ctx, add, opts);
  autoswitchService(ctx, add, opts);
  keyflipOnPath(ctx, add, opts);
  failoverLeftovers(ctx, add);
  desktopAgentUi(ctx, add, opts);
  notificationApp(ctx, add, opts);
  settingsJson(ctx, add);

  const active = provider.readActive(ctx);
  add('active endpoint', true, active ? 'provider "' + active.name + '"' : 'official (subscription)');

  // Reachability of each provider's base URL (skipped when no fetch available).
  const names = provider.list(ctx);
  for (let i = 0; i < names.length; i++) {
    const m = provider.read(ctx, names[i]);
    if (!m) continue;
    const r = await probe(m.baseUrl, opts);
    add(
      'provider ' + names[i],
      r.ok !== false,
      r.ok === null
        ? 'not probed'
        : r.ok
          ? 'reachable (' + r.ms + 'ms, http ' + r.httpStatus + ')'
          : 'UNREACHABLE (' + r.reason + ')',
    );
  }
  return {
    checks: checks,
    ok: checks.every(function (c) {
      return c.ok !== false;
    }),
  };
}

// Fire one minimal real streaming request against a provider endpoint to verify
// auth + reachability end to end. Returns { ok, httpStatus, ms, category }.
async function testProvider(ctx, name, opts) {
  opts = opts || {};
  const meta = provider.read(ctx, name);
  if (!meta) throw new Error("no such provider: '" + name + "'");
  const doFetch = opts.fetch || (typeof fetch !== 'undefined' ? fetch : null);
  const clock =
    opts.clock ||
    function () {
      return Date.now();
    };
  if (!doFetch) return { ok: null, category: 'no-fetch' };
  let key = null;
  try {
    key = ctx.store.getProfile('provider__' + name);
  } catch (e) {
    key = null;
  }
  const headers = { 'content-type': 'application/json', 'anthropic-version': '2023-06-01' };
  if (key)
    headers[meta.authScheme === 'api-key' ? 'x-api-key' : 'authorization'] =
      meta.authScheme === 'api-key' ? key : 'Bearer ' + key;
  const body = JSON.stringify({
    model: (meta.models && meta.models.default) || 'claude-haiku-5-5',
    max_tokens: 1,
    messages: [{ role: 'user', content: 'ping' }],
  });
  const url = meta.baseUrl.replace(/\/$/, '') + '/v1/messages';
  const t0 = clock();
  try {
    const res = await doFetch(url, {
      method: 'POST',
      headers: headers,
      body: body,
      signal:
        typeof AbortSignal !== 'undefined' && AbortSignal.timeout
          ? AbortSignal.timeout(opts.timeoutMs || 15000)
          : undefined,
    });
    const s = (res && res.status) || 0;
    const category = s === 401 || s === 403 ? 'auth' : s >= 500 ? 'server-5xx' : s >= 400 ? 'client-4xx' : 'ok';
    return { ok: s >= 200 && s < 300, httpStatus: s, ms: clock() - t0, category: category };
  } catch (e) {
    return { ok: false, ms: clock() - t0, category: 'network', reason: (e && e.message) || 'error' };
  }
}

// Run an async provider test function across `names` with bounded concurrency (default 4).
// Results are returned in input order (not completion order), and per-provider throws are
// isolated into `{ ok: false, category: 'error', reason }` so one bad provider never aborts the batch.
async function runAll(names, testFn, limit) {
  const list = Array.isArray(names) ? names.slice() : [];
  if (!list.length) return [];
  const n = Number(limit);
  const cap = Math.max(1, Number.isFinite(n) && n > 0 ? Math.floor(n) : 4);
  const results = new Array(list.length);
  let next = 0;
  const workerCount = Math.min(cap, list.length);
  const workers = [];
  for (let w = 0; w < workerCount; w++) {
    workers.push(
      (async function () {
        while (next < list.length) {
          const i = next++;
          const name = list[i];
          try {
            const r = await testFn(name);
            results[i] = {
              provider: name,
              result: r && typeof r === 'object' ? r : { ok: false, category: 'error', reason: 'invalid result' },
            };
          } catch (e) {
            const msg = redact((e && e.message) || String(e || 'error'));
            results[i] = { provider: name, result: { ok: false, category: 'error', reason: msg } };
          }
        }
      })(),
    );
  }
  await Promise.all(workers);
  return results;
}

// The flagship hygiene check: NO secret-bearing file may be tracked by keyflip's git.
function secretsInGit(ctx, add) {
  const vcs = _vcs;
  if (!vcs.isEnabled(ctx) || !vcs.isRepo(ctx)) return; // nothing versioned → no risk to report
  const secretpaths = _secretpaths;
  const tracked = vcs.tracked(ctx);
  const leaked = tracked.filter((f) => secretpaths.isSecretFile(f));
  if (leaked.length)
    add(
      'secrets in git',
      false,
      leaked.length + ' secret file(s) tracked: ' + leaked.slice(0, 3).join(', '),
      'git -C "' +
        ctx.configDir +
        '" rm --cached ' +
        leaked[0] +
        ' (then any keyflip cmd re-commits; scrub history if pushed)',
    );
  else add('secrets in git', true, 'none tracked (' + tracked.length + ' non-secret file(s) versioned)');
}

function versioningState(ctx, add) {
  const vcs = _vcs;
  const on = vcs.isEnabled(ctx) && vcs.isRepo(ctx);
  if (!on) {
    add('config versioning', 'warn', 'off', 'keyflip versioning enable  (needs git)');
    return;
  }
  const newest = Date.parse((vcs.log(ctx, 1)[0] || { date: '' }).date);
  const age = isNaN(newest) ? 'no entry yet' : 'last entry ' + humanAge(Date.now() - newest) + ' ago';
  // A lock of a moment ago is a git at work, not one that was left behind.
  const lock = vcs.lockFiles(ctx).find((l) => Date.now() - l.since > 60 * 1000);
  const gap = vcs.missed(ctx);
  if (lock) {
    add(
      'config versioning',
      'warn',
      'stands still, ' +
        age +
        ": git's lock file is there since " +
        humanAge(Date.now() - lock.since) +
        ' and nothing new is recorded',
      vcs.isDead(ctx, lock)
        ? 'any keyflip command that changes something moves it aside: it is older than the last start of this computer'
        : 'if no git runs in ' + ctx.configDir + ', one that was killed left it: rm "' + lock.file + '"',
    );
  } else if (gap) add('config versioning', 'warn', 'stands still, ' + age + ': ' + gap.why, 'keyflip log');
  else add('config versioning', true, 'on (undo / history available), ' + age);
}

// The desktop app's REAL login is a claude.ai session cookie in its own jar, not the
// token cache in config.json — the app re-mints that cache from the cookie at launch.
// So a jar with no session cookie means the app will sit on its sign-in screen while
// every keyflip capture still reads "app ✓". Advisory only: it costs nothing to be
// signed out of the app while the CLI and browser work fine.
function appSession(ctx, add, opts) {
  if (!ctx.appDataDir) return; // no desktop app on this platform
  let s;
  try {
    s = _appauth.liveAppSession(ctx, opts || {});
  } catch (e) {
    return;
  }
  if (s.signedIn) {
    add(
      'desktop app session',
      true,
      'signed in' + (s.expiresAt ? ' (session cookie valid to ' + s.expiresAt.slice(0, 10) + ')' : ''),
    );
    return;
  }
  if (s.reason === 'no-cookie-db') return; // the app has never written a cookie jar — nothing to report
  // Why is the jar signed out while a capture exists? One honest, common cause: the app just
  // UPDATED itself (Squirrel/ShipIt swaps the bundle and relaunches), and on that relaunch Chromium
  // had not flushed the claude.ai session cookie back to disk yet. Dating the bundle turns a
  // confusing "why is my capture not working" into "the app updated <when> — sign in once".
  let updated = null;
  try {
    const info = _appauth.appInstallInfo(ctx);
    if (info.mtimeMs) {
      const days = (Date.now() - info.mtimeMs) / 86400000;
      if (days >= 0 && days < 3)
        updated = { when: new Date(info.mtimeMs).toISOString().slice(0, 10), version: info.version };
    }
  } catch (e) {
    /* dating is advisory */
  }
  if (updated) {
    add(
      'desktop app session',
      'warn',
      'the app was UPDATED ' +
        updated.when +
        (updated.version ? ' (v' + updated.version + ')' : '') +
        ' and its jar holds no claude.ai session cookie yet',
      'this is a post-update timing gap, not a broken capture — sign in once in Claude, then `keyflip add`',
    );
    return;
  }
  add(
    'desktop app session',
    'warn',
    "the app's cookie jar has no claude.ai session cookie — it opens on its sign-in screen " +
      'even though the saved capture is intact',
    'sign in once in Claude (a restore cannot mint that cookie), then `keyflip add` to refresh the capture',
  );
}

// An isolated clone only stays isolated if it does not replace its bundle underneath a signed-in
// account. There is no universal switch: Claude reads `disableAutoUpdates` from its own
// userData/config.json, ChatGPT's Sparkle reads the Info.plist keys keyflip inserts, and
// Kiro/Cursor expose neither. Report the LIVE state (never creation metadata), so a failed write
// cannot masquerade as "disabled". The base app updating is normal — only a clone that CAN update
// and still has its switch ON is a warning.
function autoUpdates(ctx, add) {
  const NAME = 'desktop auto-updates';
  const rows = [];
  const flagged = [];
  const label = function (u) {
    if (u.state === 'disabled') return 'updates off';
    if (u.state === 'enabled') return 'updates ON';
    if (u.state === 'uncontrollable') return 'uncontrollable (' + u.mechanism + ')';
    if (u.state === 'invalid') return 'config unreadable';
    return 'unknown';
  };
  if (ctx.appDataDir) {
    const baseApp = _instances.TOOL_ADAPTERS.claude.baseAppPath;
    const base = _instances.updateState('claude', ctx.appDataDir, baseApp);
    rows.push('Claude app: ' + label(base));
  }
  let instances = [];
  try {
    instances = ctx.instancesBase ? _instances.listAllInstances(ctx.instancesBase) : [];
  } catch (_) {
    instances = [];
  }
  instances.forEach(function (i) {
    const u = _instances.updateState(i.tool, i.userDataDir, i.appPath);
    rows.push(i.tool + '/' + i.slug + ': ' + label(u));
    // control===null means this updater has no switch keyflip can flip — report, never nag.
    if (u.control && u.state !== 'disabled') flagged.push({ tool: i.tool, slug: i.slug, state: u.state });
  });
  if (!rows.length) return;
  if (!flagged.length) {
    add(NAME, true, rows.join('; '));
    return;
  }
  const fixTarget = flagged.length === 1 ? ' ' + flagged[0].tool + ' ' + flagged[0].slug : '';
  add(
    NAME,
    'warn',
    rows.join('; ') +
      ' — ' +
      flagged
        .map(function (f) {
          return f.tool + '/' + f.slug + ' (' + f.state + ')';
        })
        .join(', ') +
      ' can replace its bundle under a signed-in account',
    'keyflip instance harden' +
      fixTarget +
      '  (Claude: "disableAutoUpdates": true in config.json; ChatGPT: empty Sparkle feed)',
  );
}

// How OLD is each claude.ai sign-in keyflip would restore? The sessionKey cookie cannot be refreshed
// by anything but a human sign-in: it dies 28 days after it was minted, and the server refuses an old
// one earlier ("Sign in again" / session_stale_relogin). So the useful check is its AGE, read from the
// cookie's creation time (never its value), plus whether the app is latched on that refusal right now.
// Pure: reports only — `keyflip freshness` is what records a refusal for next time.
function signInAge(ctx, add, opts) {
  let r;
  try {
    r = _sessionage.report(ctx, opts || {});
  } catch (e) {
    return;
  }
  const NAME = 'claude.ai sign-in age';
  if (r.stale && r.stale.stale) {
    const who = r.stale.profile || 'the account it is on';
    add(
      NAME,
      'warn',
      'the desktop app is latched on session_stale_relogin — the server called ' +
        who +
        "'s sign-in too old (" +
        String(r.stale.at || '')
          .slice(0, 16)
          .replace('T', ' ') +
        'Z); that is the "Sign in again" banner',
      'sign in once in Claude' +
        (r.stale.profile ? ' as ' + r.stale.profile : '') +
        ', then `keyflip add ' +
        (r.stale.profile || '<name>') +
        ' --app` (a cookie cannot be refreshed without you)',
    );
    return;
  }
  const bad = [];
  let total = 0;
  let oldest = null;
  const look = function (label, e, fix) {
    if (!e || e.state === 'unreadable' || e.state === 'signed-out') return;
    total++;
    if (!oldest || e.ageDays > oldest.ageDays) oldest = e;
    if (e.state !== 'fresh') bad.push({ text: label + ' ' + e.state + ' (' + _sessionage.fmt(e) + ')', fix: fix });
  };
  r.accounts.forEach(function (a) {
    look(a.name + ' app', a.app, 'sign in as ' + a.name + ' in Claude, then `keyflip add ' + a.name + ' --app`');
    a.browsers.forEach(function (b) {
      look(
        a.name + ' ' + b.browser,
        b,
        'sign in as ' + a.name + ' on claude.ai in ' + b.browser + ', then `keyflip browser capture ' + a.name + '`',
      );
    });
  });
  if (!total) return; // nothing captured with a session — nothing to age
  const learned =
    r.staleAfterDays != null ? '; the server refused a ' + r.staleAfterDays + '-day-old sign-in before' : '';
  if (bad.length) {
    add(
      NAME,
      'warn',
      bad
        .map(function (b) {
          return b.text;
        })
        .join('; ') + learned,
      bad[0].fix + (bad.length > 1 ? '  (see `keyflip freshness` for the rest)' : ''),
    );
    return;
  }
  add(NAME, true, total + ' saved sign-in(s) fresh — oldest ' + _sessionage.fmt(oldest) + learned);
}

// ChatGPT/Codex captures: a stored login whose access token has expired AND cannot be
// refreshed is a capture that will NOT work at switch time — say so before the user plans
// around it. Refreshable-due captures are the daemon's job, not a warning here.
function codexCaptures(ctx, add) {
  let captures;
  try {
    captures = _codex.listCaptures(ctx);
  } catch {
    return; // no codex surface at all — nothing to report
  }
  const dead = [];
  const expiring = [];
  captures.forEach(function (c) {
    if (!c.usable) return; // never had a credential shape worth expiring
    const reason = c.refreshReason || '';
    const left = c.expiresAt ? Date.parse(c.expiresAt) - Date.now() : null;
    // "expired" = past expiry with no refresh token left; "not-refreshable" = past expiry
    // holding only an API key or a one-shot that cannot rotate.
    if (reason === 'expired' || reason === 'not-refreshable' || (left != null && left <= 0))
      dead.push({ c: c, why: reason || 'expired' });
    else if (c.needsRefresh || (left != null && left <= _codex.REFRESH_THRESHOLD_MS))
      expiring.push({ c: c, why: reason || 'expiring' });
  });
  const NAME = 'chatgpt/codex captures';
  if (dead.length) {
    const first = dead[0].c;
    add(
      NAME,
      false,
      dead
        .map(function (d) {
          return (
            d.c.slug +
            (d.c.email ? ' (' + d.c.email + ')' : '') +
            ' expired' +
            (d.c.expiresAt ? ' ' + String(d.c.expiresAt).slice(0, 16).replace('T', ' ') + 'Z' : '') +
            (d.why === 'not-refreshable' ? ' and not refreshable' : '')
          );
        })
        .join('; '),
      'sign in once as ' +
        (first.email || first.slug) +
        ' in ChatGPT/Codex, then `keyflip chatgpt capture ' +
        first.slug +
        '` (an expired capture cannot be renewed without you)',
    );
    return;
  }
  if (expiring.length) {
    const first = expiring[0].c;
    add(
      NAME,
      'warn',
      expiring
        .map(function (d) {
          return d.c.slug + ' due for refresh (' + d.why + ')';
        })
        .join('; ') + ' — the refresh daemon rotates these automatically while ChatGPT/Codex is not running',
      'keyflip chatgpt refresh ' + first.slug + ' (or wait for the daemon)',
    );
    return;
  }
  if (captures.length)
    add(
      NAME,
      true,
      captures.length +
        ' capture(s) usable — ' +
        (captures[0].expiresAt
          ? 'next expiry ' + String(captures[0].expiresAt).slice(0, 16).replace('T', ' ') + 'Z'
          : 'no expiry recorded'),
    );
}

function orphanSessions(ctx, add) {
  let rows;
  try {
    rows = _sessions.list(ctx, { limit: 2000 });
  } catch (e) {
    return;
  }
  const n = rows.filter(function (r) {
    return r.orphan;
  }).length;
  if (n)
    add(
      'orphaned sessions',
      'warn',
      n + ' session(s) point at a moved/renamed folder',
      'keyflip sessions rebind <old-path> <new-path>',
    );
  else if (rows.length) add('orphaned sessions', true, 'none (' + rows.length + ' session(s), folders present)');
  // A gone cwd on a session that a live process / the desktop app is still using is a path
  // mismatch, NOT an orphan. Reporting it separately keeps `doctor` from recommending deletion of
  // a conversation someone is in right now.
  const stale = rows.filter(function (r) {
    return r.staleCwd;
  });
  if (stale.length)
    add(
      'live sessions with a stale cwd',
      'warn',
      stale.length +
        ' session(s) record a folder that is gone but are still in use (' +
        stale
          .slice(0, 3)
          .map(function (r) {
            return r.sessionId.slice(0, 8) + ':' + r.liveReason;
          })
          .join(', ') +
        (stale.length > 3 ? ', …' : '') +
        ')',
      'not orphans — do not delete; rebind only if you want the path tidy',
    );
}

// rebind snapshots the old key into `<key>.keyflip-bak` and `sessions list` deliberately hides
// those backups — so before `sessions backups` existed they were invisible AND permanent (657 MiB
// of duplicates on a real machine). `doctor` surfaces them; the prune only removes proven duplicates.
function rebindBackups(ctx, add) {
  let r;
  try {
    r = _sessions.pruneBackups(ctx, {});
  } catch (e) {
    return;
  }
  if (!r.keys.length) return add('rebind backups', true, 'none');
  const mb = function (n) {
    return (n / 1048576).toFixed(1) + ' MB';
  };
  add(
    'rebind backups',
    r.removable ? 'warn' : true,
    r.keys.length +
      ' backup folder(s) — ' +
      r.removable +
      ' provably redundant, ' +
      mb(r.removableBytes) +
      (r.kept ? '; ' + r.kept + ' still holding unique content' : ''),
    r.removable ? 'keyflip sessions backups --apply' : undefined,
  );
}

// #35: a thread is a NAME over sessions, so a broken thread can never lose a conversation — but it can
// silently stop being useful. Three ways that happen: a file that no longer parses (`threads open`
// would throw), a member no account can be resolved for (the resume would run under whatever happens
// to be active — the exact wrong-account bug threads exist to prevent), and the opt-in mirror, which
// is the one place keyflip writes conversation TEXT into the state dir. stats() reads the threads dir
// and the session map only: no subprocess, no transcript scan, so it stays cheap on every `doctor`.
function threadsCheck(ctx, add) {
  let st;
  try {
    st = _threads.stats(ctx);
  } catch (e) {
    return add('threads', 'warn', 'could not be read (' + String((e && e.message) || e) + ')');
  }
  if (!st.threads)
    return add('threads', true, 'none named yet — keyflip threads suggest finds work already split over accounts');
  const bad = [];
  const fixes = [];
  if (st.corrupt.length) {
    bad.push(
      st.corrupt.length +
        ' file(s) unreadable or holding invalid members (' +
        st.corrupt.slice(0, 3).join(', ') +
        (st.corrupt.length > 3 ? ', …' : '') +
        ')',
    );
    fixes.push('keyflip threads show <slug> prints the path; the name is expendable: keyflip threads drop <slug>');
  }
  if (st.noAccount) {
    bad.push(
      st.noAccount +
        ' member(s) have no account (' +
        st.noAccountSlugs.slice(0, 3).join(', ') +
        (st.noAccountSlugs.length > 3 ? ', …' : '') +
        ')',
    );
    fixes.push('keyflip sessions assign <session-id> <account>');
  }
  if (bad.length)
    return add(
      'threads',
      'warn',
      // The mirror clause rides on the warning too: "you have conversation text on disk" is worth
      // saying whether or not something else is broken, and a warning that hides it is a leak the
      // user stops seeing.
      bad.join('; ') + mirrorClause(st, ctx),
      fixes.join('   ·   '),
    );
  add(
    'threads',
    true,
    st.threads +
      ' named task(s), ' +
      st.members +
      ' member(s) (' +
      st.sessions +
      ' session(s)' +
      (st.chats ? ', ' + st.chats + ' chat(s)' : '') +
      ')' +
      (st.spanning.length ? ', ' + st.spanning.length + ' spanning 2+ accounts' : '') +
      mirrorClause(st, ctx),
  );
}

// Spelled in dir NAMES, never absolute paths: these rows also reach `keyflip doctor --json` and the
// MCP tool, and a keyflip state path is a home path.
function mirrorClause(st, ctx) {
  return st.mirrorEnabled
    ? '; mirror ON — ' +
        st.mirrorFiles +
        ' text file(s) in ' +
        _threads.MIRROR_DIR_NAME +
        '/ (0600, never versioned or backed up)'
    : '; pointers only (mirror off)';
}

// #39: every state-hygiene row above looks at ONE thing (is a secret tracked? is this session an
// orphan?). None of them can see the RELATIONSHIPS between the pieces of a login: a capture older
// than the store it was copied from, four accounts sharing one browser cookie jar, a captured cookie
// DB sitting at mode 644. Stat-only and offline, so it is cheap enough to run on every `doctor`.
function chainsCheck(ctx, add) {
  let c;
  try {
    c = _chains.chains(ctx, {});
  } catch (e) {
    return add('credential chains', 'warn', 'could not be mapped (' + String((e && e.message) || e) + ')');
  }
  const counts = Object.create(null);
  c.risks.forEach(function (r) {
    counts[r.kind] = (counts[r.kind] || 0) + 1;
  });
  if (!c.risks.length)
    return add(
      'credential chains',
      true,
      c.summary.present +
        ' credential(s) mapped over ' +
        c.accounts.length +
        ' account(s); every capture is at least as fresh as what it was taken from',
    );
  const parts = Object.keys(counts)
    .sort()
    .map(function (k) {
      return counts[k] + ' ' + k;
    });
  // Only the FIXABLE exposure makes the report red: a world-readable secret in keyflip's own state
  // repo is one command away. An account sharing a browser profile with three others is structural
  // reality — a permanent ✗ over it would train the user to ignore the ✗.
  const fixable = counts['loose-mode'] || 0;
  add(
    'credential chains',
    fixable ? false : 'warn',
    parts.join(', ') + ' (' + c.summary.nodes + ' node(s), ' + c.summary.unprobed + ' in the Keychain unprobed)',
    fixable
      ? 'keyflip chains --tighten --apply   (chmod the state-repo secrets to 600); keyflip chains for the whole map'
      : 'keyflip chains                     — the per-account map, and why each capture can or cannot be renewed',
  );
}

// #41: `memory audit --apply` keeps each un-redacted original as `<key>.md.pre-scrub` so the edit is
// reversible — and `keyflip memory` deliberately lists only *.md, so nothing would ever show that a
// secret is still sitting on disk in plain sight. Same lesson as the rebind backups: an invisible
// leftover is a permanent leftover. Read-only fs scan; no subprocess.
function keepsakeCopiesCheck(ctx, add) {
  let r;
  try {
    r = _leakscan.keepsakeCopies(ctx, _memory);
  } catch (e) {
    return;
  }
  if (!r.files.length) return add('keepsake originals', true, 'none');
  const bytes = r.files.reduce(function (n, f) {
    return n + (f.bytes || 0);
  }, 0);
  add(
    'keepsake originals',
    'warn',
    r.files.length +
      ' redacted keepsake(s) still hold their UNREDACTED original as .pre-scrub (' +
      bytes +
      ' bytes, 0600, never versioned)',
    'read them once to confirm the redaction lost nothing you needed, then: keyflip memory audit --drop-copies',
  );
}

// Project keys with no files anywhere inside: clutter that makes the store look like lost history.
function emptyProjectsCheck(ctx, add) {
  let r;
  try {
    r = _sessions.emptyProjects(ctx, {});
  } catch (e) {
    return;
  }
  if (r.empty)
    return add(
      'empty project folders',
      'warn',
      r.empty + ' folder(s) hold no files at all',
      'keyflip sessions empty --apply',
    );
  if (r.notesOnly.length || r.sidecarsOnly.length)
    return add(
      'empty project folders',
      true,
      'none (' +
        r.notesOnly.length +
        ' memory-only, ' +
        r.sidecarsOnly.length +
        ' sidecar-only key(s) kept — they hold content)',
    );
}

// An agent app that deletes its own transcripts leaves keyflip's index with text it can no longer
// reopen. Claude Code is the one app with a documented, fixable setting (src/retention.js).
function retentionCheck(ctx, add) {
  let r;
  try {
    r = _retention.inspect(ctx, {});
  } catch (e) {
    return;
  }
  const claude = r.apps.filter(function (a) {
    return a.id === 'claude-code';
  })[0];
  if (!claude || claude.state === 'unreadable' || !fs.existsSync(ctx.claudeDir)) return;
  const delArr = r.apps.filter(function (a) {
    return a.willDelete;
  });
  if (!delArr.length) return add('chat retention', true, claude.name + ' ' + claude.summary);
  add(
    'chat retention',
    'warn',
    delArr
      .map(function (a) {
        return a.name + ' ' + a.summary;
      })
      .join('; ') + ' (older transcripts are removed from disk and cannot be resumed)',
    claude.willDelete ? 'keyflip retention fix --confirm' : 'keyflip retention',
    {
      apps: r.apps.map(function (a) {
        return { id: a.id, state: a.state, days: a.days };
      }),
    },
  );
}

// Only when a folder is set (`conv.backupDir`): a backup that stopped days ago is found out when it is needed.
function conversationBackup(ctx, add) {
  let s;
  try {
    s = _convbackup.status(ctx);
  } catch {
    return;
  }
  if (!s) return;
  const last = s.lastOk ? 'last one ' + humanAge(Date.parse(ctx.now()) - Date.parse(s.lastOk)) + ' ago' : 'none yet';
  const why = s.error || (s.busy && 'something was writing the index each time');
  if (s.late) return add('conversation backup', 'warn', last + (why ? ' (' + why + ')' : ''), 'keyflip conv backup');
  if (s.lost) {
    const what = s.lost.chats + ' conversation(s) and ' + s.lost.files + ' file(s) of ' + s.lost.from.join(', ');
    return add('conversation backup', 'warn', what + ' are not in the last one', 'keyflip conv restore');
  }
  if (s.damagedHere)
    return add('conversation backup', 'warn', s.damagedHere + ' file(s) here are damaged', 'keyflip conv restore');
  add('conversation backup', true, last);
}

function quotaPressure(ctx, add) {
  let cache;
  try {
    cache = JSON.parse(fs.readFileSync(path.join(ctx.configDir, '.usage-cache.json'), 'utf8')) || {};
  } catch (e) {
    return;
  }
  const hot = Object.keys(cache).filter(function (n) {
    const u = cache[n] && cache[n].usage;
    return u && u.fiveHour && typeof u.fiveHour.pct === 'number' && u.fiveHour.pct >= 95;
  });
  if (hot.length)
    add(
      'quota headroom',
      'warn',
      hot.join(', ') + ' at ≥95% of the 5h limit',
      'keyflip next  (rotate to an account with headroom)',
    );
}

// A background chore's cost is invisible at the moment it is chosen, which is exactly when it goes
// wrong: a nightly `dream` on the subscription burns quota nobody decided to spend, and rerouting it
// later leaves a schedule that says one thing and does another. Both are pure config reads — no
// subprocess, because `keyflip doctor` must stay offline-safe (and never spawns `claude --version`).
function choreProvider(ctx, add) {
  const prov = _llm.resolve(ctx);
  let rec = null;
  try {
    rec = _schedule.readRecord(ctx);
  } catch (e) {
    rec = null;
  }
  const line = prov.display + ' — ' + prov.cost;
  if (rec && rec.provider && rec.provider !== prov.provider)
    return add(
      'chore provider',
      'warn',
      'now ' + line + ', but the nightly job was scheduled on "' + rec.provider + '"',
      'keyflip dream schedule <time> again so the receipt matches, or `keyflip llm set` it back',
    );
  if (rec && prov.provider === 'claude')
    return add(
      'chore provider',
      'warn',
      'the nightly dream distills via ' + line,
      'an unattended job need not spend the subscription: keyflip llm set --provider ollama',
    );
  add('chore provider', true, line + (rec ? ' (nightly job scheduled)' : ' (on demand only)'));
}

// #36: a stored OAuth token dies on the CALENDAR, not on the day you happen to switch — and the
// proof is a switch that "succeeds" and opens an onboarding screen. `keyflip refresh --all` fixes
// that, but only if it runs while the tokens are still alive, which is precisely the moment nobody
// thinks about. So the honest diagnosis is "is anything renewing them?", asked of the install
// RECEIPT (written by `install`, inside the state dir) rather than of ~/Library — doctor must stay
// offline, hermetic and reproducible in a test, and a receipt-free schedule is not a schedule keyflip
// agreed to anyway.
function tokenRenewalCheck(ctx, add, opts) {
  opts = opts || {};
  let accounts = [];
  try {
    accounts = _profiles.list(ctx.configDir);
  } catch (e) {
    accounts = [];
  }
  const rState = _oauth.readRefreshState(ctx);
  const failedAccounts = [];
  Object.keys(rState).forEach(function (k) {
    if (k === '_meta') return;
    const st = rState[k];
    if (st && (st.lastResult === 'dead' || st.lastResult === 'persist-failed')) {
      failedAccounts.push({ account: k, result: st.lastResult, error: st.lastError });
    }
  });
  if (!accounts.length && !failedAccounts.length) return; // nothing stored, nothing to renew

  let rec = null;
  try {
    rec = _schedule.readRecord(ctx, { job: 'refresh' });
  } catch (e) {
    rec = null;
  }
  let schedSt = null;
  try {
    schedSt = _schedule.status(ctx, {
      job: 'refresh',
      home: opts.home || ctx.home,
      run: opts.run,
      askSystem: !!opts.run,
    });
  } catch (e) {
    schedSt = null;
  }

  const rawNow = opts.now ? opts.now() : ctx.now ? ctx.now() : Date.now();
  const now = typeof rawNow === 'string' ? Date.parse(rawNow) : Number(rawNow);
  const issues = [];
  const fixes = [];

  if (failedAccounts.length) {
    failedAccounts.forEach(function (f) {
      issues.push(f.account + ' refresh ' + f.result + (f.error ? ' (' + f.error + ')' : ''));
      fixes.push('keyflip login ' + f.account);
    });
  }

  // keyflipd's refresh-due part renews every 15 minutes in place of the separate job (which it unloaded).
  let daemonRenews = false;
  try {
    const ds = _keyflipd.status(ctx, {
      run:
        opts.run ||
        function () {
          return { code: 1, stdout: '' };
        },
      platform: opts.platform,
    });
    daemonRenews =
      ds.alive &&
      ds.parts.some(function (p) {
        return p.name === 'refresh-due' && (p.state === 'running' || p.state === 'waiting');
      });
  } catch (e) {
    daemonRenews = false;
  }
  // The separate refresh job is folded into a daemon that is not running: the fix is the daemon.
  let foldedRefresh = null;
  try {
    foldedRefresh = _keyflipd.foldedReason(ctx, _schedule.REFRESH_LABEL);
  } catch (e) {
    foldedRefresh = null;
  }
  if (!daemonRenews && foldedRefresh) {
    issues.push('the refresh job is folded into keyflipd, which is not running');
    fixes.push('keyflip daemon logs; keyflip daemon start');
    return add('token renewal', failedAccounts.length ? false : 'warn', issues.join('; '), fixes.join(' · '));
  }
  if (daemonRenews) {
    const last = _oauth.lastRefreshRunAt(ctx);
    const age = last ? now - Date.parse(last) : null;
    if (age !== null && Number.isFinite(age) && age > 3600 * 1000) {
      issues.push('last refresh run is ' + humanAge(age) + ' old (> 1 h)');
      fixes.push('keyflip daemon logs refresh-due');
    }
    if (issues.length)
      return add('token renewal', failedAccounts.length ? false : 'warn', issues.join('; '), fixes.join(' · '));
    return add('token renewal', true, accounts.length + ' account(s), renewed every 15 min (keyflipd)');
  }

  const installed = opts.run ? Boolean(schedSt && schedSt.installed) : Boolean(rec || (schedSt && schedSt.installed));
  const outdated = Boolean((schedSt && schedSt.outdated) || (rec && (!rec.interval || rec.at)));
  const interval = outdated ? null : (schedSt && schedSt.interval) || (rec && rec.interval) || null;
  if (!installed) {
    issues.push(accounts.length + ' saved account(s) and nothing renews their tokens');
    fixes.push(
      'keyflip refresh --schedule — an unused token expires (~8 h) and only a human sign-in revives it (or a one-year token: keyflip login <name> --long-lived); `keyflip verify` shows which are already dead',
    );
  } else if (outdated || !interval) {
    issues.push('refresh job is the old nightly schedule (tokens live ~8 h)');
    fixes.push('keyflip refresh --schedule -y');
  } else {
    if (schedSt && schedSt.kind === 'launchd' && schedSt.loaded === false) {
      issues.push('refresh job is installed but not loaded by launchd');
      fixes.push('keyflip refresh --schedule');
    }
    const lastRunIso = (schedSt && schedSt.lastRun) || _oauth.lastRefreshRunAt(ctx);
    if (lastRunIso) {
      const ageMs = now - Date.parse(lastRunIso);
      if (Number.isFinite(ageMs) && ageMs > 3600 * 1000) {
        issues.push('last refresh run is ' + humanAge(ageMs) + ' old (> 1 h)');
        if (fixes.indexOf('keyflip refresh --schedule') === -1) fixes.push('keyflip refresh --schedule');
      }
    }
  }

  if (issues.length) {
    const severity = failedAccounts.length ? false : 'warn';
    return add('token renewal', severity, issues.join('; '), fixes.join(' · '));
  }

  const kind = (rec && rec.kind) || (schedSt && schedSt.kind) || 'launchd';
  add('token renewal', true, accounts.length + ' account(s), renewed every ' + interval + ' min (' + kind + ')');
}

// WHICH BACKGROUND SERVICES EXIST, AND ARE THEY ACTUALLY RUNNING?
// A job nobody can see is a job that silently stops doing its work: launchd can drop a plist it never
// loaded, a logout can unload one, a laptop that sleeps at 04:30 never runs the nightly one, and every
// symptom is weeks late — a search answer from an index nobody refreshed, a token that died quietly.
// So doctor names each job, says whether the system is holding it, and says when it last produced
// output. The whole inventory rides along in `extra` so `--json` and the MCP tool get the structure,
// not just the line.
// The unattended autoswitch job. It once exited 127 on every run for days (an fnm shim exec'd
// without node) while every surface called it "installed", so doctor reads what launchd will run
// and what it last returned. launchd is asked only when the caller handed over a runner (the same
// hermetic-test rule as backgroundServices).
function autoswitchService(ctx, add, opts) {
  opts = opts || {};
  if (ctx.platform !== 'darwin' && ctx.platform !== 'linux') return;
  let st;
  try {
    st = _autosvc.status(ctx, {
      home: opts.home || ctx.home,
      run:
        opts.run ||
        function () {
          return { code: 1, stdout: '' };
        },
    });
  } catch (e) {
    return add('autoswitch service', 'warn', 'unreadable: ' + (e && e.message));
  }
  if (!st.installed)
    return add(
      'autoswitch service',
      'warn',
      'not installed — nothing rotates accounts at the threshold',
      'keyflip autoswitch install',
    );
  if (st.kind !== 'launchd') return add('autoswitch service', true, 'installed (' + st.kind + ')');
  // Without a runner, launchd's view is unknown: judge the plist alone.
  const problems = (st.problems || []).filter(function (p) {
    return opts.run || !/launchd has not loaded|last run failed/.test(p);
  });
  add(
    'autoswitch service',
    problems.length ? false : true,
    problems.length
      ? problems.join('; ')
      : 'ok' + (st.lastExit === 0 ? ' (last exit 0)' : '') + (st.threshold ? ', threshold ' + st.threshold + '%' : ''),
    problems.length ? 'keyflip autoswitch install' : undefined,
    { lastExit: st.lastExit, program: st.program },
  );
}

// The launchd class of the job that carries the runner. Every runner job inherits it with its whole
// tree, and an install from before runner.processType has Standard (PRI 20): CPU work ran 24-50 times
// slower on a loaded machine. Reads only the plist on disk, so it is hermetic.
function runnerPriority(ctx, add, opts) {
  opts = opts || {};
  if ((opts.platform || ctx.platform || process.platform) !== 'darwin') return;
  const home = opts.home || ctx.home;
  const daemonPlist = path.join(home || os.homedir(), 'Library', 'LaunchAgents', _keyflipd.LABEL + '.plist');
  const runnerPlist = path.join(home || os.homedir(), 'Library', 'LaunchAgents', 'dev.keyflip.runner.plist');
  let host = null;
  try {
    if (fs.existsSync(daemonPlist) && _keyflipd.partNames(ctx).indexOf('runner') !== -1)
      host = { label: _keyflipd.LABEL, plist: daemonPlist, fix: 'keyflip daemon start' };
    else if (fs.existsSync(runnerPlist))
      host = { label: 'dev.keyflip.runner', plist: runnerPlist, fix: 'keyflip run install' };
  } catch {
    host = null;
  }
  if (!host) return; // no runner installed: the daemon and background checks say so
  let text;
  try {
    text = fs.readFileSync(host.plist, 'utf8');
  } catch (e) {
    return add('runner priority', 'warn', host.label + ' plist unreadable: ' + ((e && e.message) || e));
  }
  const want = _keyflipd.plistProcessType(_keyflipd.processTypeOf(ctx));
  const have = _keyflipd.processTypeInPlist(text);
  const extra = { runnerPriority: { label: host.label, plist: host.plist, installed: have, expected: want } };
  if (have && have.toLowerCase() === want.toLowerCase())
    return add('runner priority', true, host.label + ' ProcessType ' + have, undefined, extra);
  add(
    'runner priority',
    'warn',
    host.label +
      ' ProcessType is ' +
      (have || 'unset (launchd default)') +
      ', runner.processType wants ' +
      want +
      ': runner jobs run in the installed class until it is reloaded',
    host.fix + ' (refuses while runner jobs are running; wait for them to finish or pass --force)',
    extra,
  );
}

// keyflipd (dev.keyflip.daemon): installed, alive, every part up, no legacy job running the same
// work next to it, and the open "needs human" notices. launchd is asked only when the caller handed a
// runner (a hermetic test does not).
function daemonCheck(ctx, add, opts) {
  opts = opts || {};
  let st;
  try {
    st = _keyflipd.status(ctx, {
      run:
        opts.run ||
        function () {
          return { code: 1, stdout: '' };
        },
      platform: opts.platform,
    });
  } catch (e) {
    return add('daemon', 'warn', 'keyflipd state unreadable: ' + ((e && e.message) || e));
  }
  const extra = {
    daemon: {
      installed: st.installed,
      loaded: st.loaded,
      alive: st.alive,
      parts: st.parts.map(function (p) {
        return { name: p.name, state: p.state, lastRunAt: p.lastRunAt, failed: p.failed };
      }),
      doubled: st.doubled,
      notices: st.notices,
    },
  };
  const partsText = st.parts
    .map(function (p) {
      return p.name + ' ' + p.state;
    })
    .join(', ');
  const nh = st.notices ? '; ' + st.notices + ' needs-human notice(s) (keyflip daemon status)' : '';
  if (!st.installed && !st.alive)
    return add(
      'daemon',
      null,
      'keyflipd is not installed: background work runs only as separate jobs' + nh,
      'keyflip daemon start',
      extra,
    );
  if (!st.alive)
    return add(
      'daemon',
      false,
      'dev.keyflip.daemon is installed but not running' + nh,
      'keyflip daemon logs; then keyflip daemon start',
      extra,
    );
  if (st.doubled.length)
    return add(
      'daemon',
      'warn',
      'running (' + partsText + '), but ' + st.doubled.join(', ') + ' also runs the same work' + nh,
      'keyflip daemon start (folds them in again)',
      extra,
    );
  if (!st.allRunning)
    return add(
      'daemon',
      'warn',
      'running, but not every part is up: ' + partsText + nh,
      'keyflip daemon logs <part>',
      extra,
    );
  // A periodic part waits between its runs whether the last one worked or not.
  const failed = st.parts.filter(function (p) {
    return p.failed;
  });
  if (failed.length)
    return add(
      'daemon',
      'warn',
      'running, but the last run failed: ' +
        failed
          .map(function (p) {
            return p.name + ' (' + p.failed + ')';
          })
          .join(', ') +
        nh,
      'keyflip daemon logs ' + failed[0].name,
      extra,
    );
  return add('daemon', st.notices ? 'warn' : true, 'running: ' + partsText + nh, undefined, extra);
}

function backgroundServices(ctx, add, opts) {
  opts = opts || {};
  // The clock contract in this project is an ISO STRING (ctx.now()), so it must be parsed before any
  // subtraction: `now - Date.parse(lastRun)` on a string is NaN, and a NaN age reads as "spoke NaN d
  // ago" in a report people trust to tell them whether their backups ran.
  const rawNow = opts.now ? opts.now() : ctx.now ? ctx.now() : Date.now();
  const now = typeof rawNow === 'string' ? Date.parse(rawNow) : Number(rawNow);
  let rows;
  try {
    rows = _schedule.inventory(ctx, {
      home: opts.home || ctx.home,
      run: opts.run,
      // Ask launchd/crontab only when the caller handed over a runner: `keyflip doctor` and the MCP
      // server do, a hermetic test does not — and spawning `crontab -l` inside a suite is how a
      // suite hangs. Without it, `loaded` is null and the check simply does not claim otherwise.
      askSystem: !!opts.run,
    });
  } catch (e) {
    return add('background services', 'warn', 'the job inventory is unreadable: ' + (e && e.message));
  }
  // A job keyflipd folded in is unloaded on purpose while the daemon runs it: not a fault here.
  let folded = [];
  try {
    const rec = _keyflipd.readRecord(ctx);
    folded = (rec && rec.folded) || [];
  } catch (e) {
    folded = [];
  }
  const scheduled = rows.filter(function (r) {
    return (
      r.installed &&
      !folded.some(function (f) {
        return f.label === r.label;
      })
    );
  });
  const problems = [];
  scheduled.forEach(function (r) {
    // launchd says a loaded job by name; a plist on disk that it does not know about is decoration.
    if (r.kind === 'launchd' && r.loaded === false)
      problems.push(
        r.job + ': the plist is on disk but launchd is not holding it — re-install with `' + r.install + '`',
      );
    if (r.lastExit)
      problems.push(
        r.job +
          ': its last run failed (' +
          (r.lastExit < 0 ? 'signal ' + -r.lastExit : 'exit ' + r.lastExit) +
          ')' +
          (r.log ? ' — read ' + r.log : ''),
      );
    if (!r.cadenceMs) return; // a KeepAlive daemon has no cadence to be silent against
    const due = r.installedAt ? Date.parse(r.installedAt) + 2 * r.cadenceMs : null;
    if (!r.lastRun) {
      if (due !== null && now > due)
        problems.push(
          r.job +
            ': scheduled since ' +
            r.installedAt.slice(0, 10) +
            ' and it has produced no output at all — check ' +
            (r.log || 'its log') +
            ', then re-install with `' +
            r.install +
            '`',
        );
      return;
    }
    const silent = now - Date.parse(r.lastRun);
    if (silent > 2 * r.cadenceMs)
      problems.push(
        r.job +
          ': silent for ' +
          humanAge(silent) +
          ' while it is scheduled every ' +
          humanAge(r.cadenceMs) +
          ' — the job fires and does nothing, or the machine is asleep when it is due',
      );
  });
  // An index nobody refreshes quietly stops answering about today's chats. Only blame the missing
  // schedule when the index is actually ageing; tokenRenewalCheck already owns that complaint for
  // `refresh`, so this check does not repeat it.
  if (
    !scheduled.some(function (r) {
      return r.job === 'conv';
    })
  ) {
    let builtAt = null;
    try {
      const m = JSON.parse(fs.readFileSync(_convindex.metaPath(ctx), 'utf8'));
      builtAt = m && m.builtAt ? Date.parse(m.builtAt) : null;
    } catch (e) {
      builtAt = null; // no index yet — nothing to be stale
    }
    if (builtAt !== null && now - builtAt > 24 * 3600 * 1000)
      problems.push(
        'the conversation index is ' +
          humanAge(now - builtAt) +
          ' old and nothing refreshes it — `keyflip conv index --schedule`',
      );
  }
  const detail =
    scheduled.length +
    ' of ' +
    rows.length +
    ' scheduled — ' +
    rows
      .map(function (r) {
        if (!r.installed) return r.job + ': off';
        const held = r.kind === 'launchd' ? (r.loaded ? '' : ' · NOT LOADED') : '';
        // Three different kinds of cadence, and one label that calls the always-on daemon "nightly"
        // is a wrong answer about a job the user is paying attention to.
        const cadence =
          r.mode === 'interval'
            ? 'every ' + r.everyMinutes + ' min'
            : r.mode === 'continuous'
              ? 'always-on'
              : 'nightly' + (r.atLabel ? ' at ' + r.atLabel : '');
        const spoke = r.lastRun ? 'spoke ' + humanAge(now - Date.parse(r.lastRun)) + ' ago' : 'no output yet';
        return r.job + ': ' + cadence + held + ' · ' + spoke;
      })
      .join(' · ');
  if (problems.length)
    return add(
      'background services',
      'warn',
      // The complaint first, the whole picture after: a warning that only names the broken job leaves
      // the user guessing whether the other three are fine, and "which ones do I have at all?" is
      // exactly the question this check exists to answer.
      problems.join('; ') + ' — ' + detail,
      'keyflip doctor --json reads the full inventory; each job also has its own --schedule-status',
      { services: rows },
    );
  add('background services', true, detail, undefined, { services: rows });
}

// A span of time in the one unit a human scans for: "3 d" not "259200000 ms".
function humanAge(ms) {
  const m = Math.max(0, Math.floor(ms / 60000));
  if (m < 60) return m + ' min';
  const h = Math.floor(m / 60);
  if (h < 48) return h + ' h';
  return Math.floor(h / 24) + ' d';
}

function realpathOr(p, fsx) {
  if (!p) return null;
  try {
    return (fsx.realpathSync.native || fsx.realpathSync)(p);
  } catch {
    return p;
  }
}

function parseCommandV(res) {
  if (!res || res.code !== 0) return null;
  const lines = String(res.stdout || '')
    .split('\n')
    .map(function (l) {
      return l.trim();
    })
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    if (lines[i].indexOf('/') !== -1) return lines[i];
  }
  return lines[0] || null;
}

// §11: Check whether `keyflip` is on PATH in both login (`-lc`) and interactive (`-ic`) shells
// under a clean `env -i`, and resolves to `selfbin.resolveSelf().script`.
// Only runs when `opts.run` is supplied (same hermetic-test contract as `backgroundServices`).
function keyflipOnPath(ctx, add, opts) {
  opts = opts || {};
  if (ctx.platform === 'win32' || !opts.run) return;
  const fsx = opts.fs || fs;
  const home = opts.home || ctx.home || process.env.HOME || '';
  const user = opts.user || process.env.USER || 'user';
  const shell = opts.shell || process.env.SHELL || (ctx.platform === 'darwin' ? '/bin/zsh' : '/bin/sh');
  const resolved = _selfbin.resolveSelf({
    run: opts.run,
    fs: fsx,
    selfScript: opts.selfScript,
    fallbackScript: opts.fallbackScript,
  });
  const expected = resolved.script || resolved.exec;

  const envPrefix = ['-i', 'HOME=' + home, 'USER=' + user, 'TERM=dumb', shell];
  const loginRes = opts.run('env', envPrefix.concat(['-lc', 'command -v keyflip']), undefined, { timeoutMs: 4000 });
  const interRes = opts.run('env', envPrefix.concat(['-ic', 'command -v keyflip']), undefined, { timeoutMs: 4000 });

  const loginHit = parseCommandV(loginRes);
  const interHit = parseCommandV(interRes);
  const loginReal = realpathOr(loginHit, fsx);
  const interReal = realpathOr(interHit, fsx);
  const fixHint = 'add /opt/homebrew/bin to PATH in ~/.zshrc (e.g. export PATH="/opt/homebrew/bin:$PATH")';
  const extra = { login: loginReal, interactive: interReal, expected: expected };

  if (!interHit && loginHit) {
    return add(
      'keyflip-on-path',
      'warn',
      'found in login shell (' + loginReal + '), missing in interactive shell (-ic)',
      fixHint,
      extra,
    );
  }
  if (!interHit && !loginHit) {
    return add(
      'keyflip-on-path',
      'warn',
      'keyflip not found on PATH in login (-lc) or interactive (-ic) shell',
      fixHint,
      extra,
    );
  }
  if (!loginHit && interHit) {
    return add(
      'keyflip-on-path',
      'warn',
      'found in interactive shell (' + interReal + '), missing in login shell (-lc)',
      fixHint,
      extra,
    );
  }
  if (expected && (interReal !== expected || loginReal !== expected)) {
    const mismatch = interReal !== expected ? interReal : loginReal;
    return add(
      'keyflip-on-path',
      'warn',
      'shell PATH resolves keyflip to ' + mismatch + ', expected ' + expected,
      fixHint,
      extra,
    );
  }
  add('keyflip-on-path', true, interReal, undefined, extra);
}

// Check for leftover failover state (managed ANTHROPIC_* in settings.json while not engaged,
// .failover-env.json while not engaged, Desktop deploymentMode "3p" / keyflip-gateway-*,
// .keyflip-gateway.json, pending gateway-* actions).
function failoverLeftovers(ctx, add) {
  let lo;
  try {
    lo = _failover.leftovers(ctx);
  } catch (e) {
    return add('failover-leftovers', 'warn', 'unreadable: ' + ((e && e.message) || String(e)), 'keyflip failover off');
  }
  if (lo.items && lo.items.length) {
    return add('failover-leftovers', 'warn', lo.items.join('; '), 'keyflip failover off', { items: lo.items });
  }
  add('failover-leftovers', true, 'none', undefined, { items: [] });
}

function desktopAgentUi(ctx, add, opts) {
  opts = opts || {};
  let enabled;
  try {
    enabled = !!_config.get(ctx, 'desktop.agent');
  } catch {
    enabled = false;
  }
  if (!enabled) return;
  const bin = _agentUi.findBinary({
    which: opts.which,
    bin: opts.agentDesktopBin,
    run: opts.run,
    platform: ctx.platform,
  });
  if (!bin) {
    add(
      'desktop agent ui',
      'info',
      'agent-desktop not found on PATH (UI automation skipped; accessibility permission: unknown)',
      'install agent-desktop to enable desktop quit/SSO UI steps',
      { available: false, accessibility: 'unknown' },
    );
    return;
  }
  add(
    'desktop agent ui',
    true,
    'agent-desktop found (' + path.basename(bin) + '); accessibility permission: unknown',
    undefined,
    { available: true, accessibility: 'unknown' },
  );
}

// Without its app every macOS banner is dropped (`keyflip notify send` exits 3), and nothing else says so.
function notificationApp(ctx, add, opts) {
  const st = _notify.appStatus(ctx, { env: opts.env });
  if (!st || !st.used) return;
  add(
    'notification app',
    st.installed ? true : 'warn',
    st.installed ? 'installed' : 'Keyflip.app is missing, desktop notifications are not shown',
    st.installed ? undefined : 'build it: ' + st.fix,
  );
}

function settingsJson(ctx, add) {
  const p = ctx.claudeSettingsPath || path.join(ctx.home || '', '.claude', 'settings.json');
  let raw;
  try {
    raw = fs.readFileSync(p, 'utf8');
  } catch (e) {
    return;
  } // absent is fine
  try {
    JSON.parse(raw);
  } catch (e) {
    add(
      'settings.json',
      false,
      '~/.claude/settings.json is not valid JSON',
      'fix or remove it — Claude Code ignores a broken settings file',
    );
  }
}

export { probe, diagnose, testProvider, runAll };
