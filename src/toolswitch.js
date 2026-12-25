// The keyflip agent at exhaustion, for the tools that have a switch path of their own but no automatic
// one (FAB-2224, owner 4 Dec 2026: "tüm eklenti geçişlerini sen otomatik yaptırmalısın"): Kiro and
// Codex/ChatGPT, and Antigravity (`agy`, FAB-2262: its Google account; the signed-in e-mail picks the saved
// capture, the Gemini pool is the one that counts, the move is read back and rolled back on a miss). Claude (CLI, desktop app, the editor extensions that share the CLI login) is autoswitch.js,
// Antigravity is surfacesteps.js (`autoswitch.surfaces`); this is the same rule for the rest:
//
//   a fresh reading says the tool's ACTIVE account is spent (used >= 100 %)  ->  move the tool to the next
//   saved account that is not itself resting, when the tool is not running; log a `switch` event.
//
// Never on a guess: no reading, an old reading, or a reading whose window already reset moves nothing.
// A tool that is running is never switched under its feet: the move is logged as `deferred` and tried on
// the next tick. Never the paid API: only saved subscription captures are candidates.
import fs from 'fs';
import path from 'path';
import { atomicWrite } from './fsutil.js';
import * as ledger from './ledger.js';
import * as _config from './config.js';
import * as lock from './lock.js';
import { run as execRun } from './exec.js';
import { hasKeychainConsent } from './keychainconsent.js';
import { tellKept } from './savedlogin.js';

const STATE_FILE = 'toolswitch-state.json';
const MAX_READING_AGE_S = 30 * 60;
const DEFAULT_TOOLS = ['kiro', 'codex', 'copilot', 'antigravity'];
const ALIAS = { agy: 'antigravity' };
// The longest that a switch with its check of the new login takes; a command that waits for the lock is told so.
const SWITCH_MS = 3 * 60 * 1000;
const MAX_REASON = 300; // what the ledger keeps of a reason

function statePath(ctx) {
  return path.join(ctx.configDir, STATE_FILE);
}
function readState(ctx) {
  try {
    const j = JSON.parse(fs.readFileSync(statePath(ctx), 'utf8'));
    return j && typeof j === 'object' && !Array.isArray(j) ? j : {};
  } catch {
    return {};
  }
}
function writeState(ctx, st) {
  try {
    atomicWrite(statePath(ctx), JSON.stringify(st) + '\n', 0o600);
  } catch {
    /* best effort */
  }
}

function toolsOf(ctx, opts) {
  if (Array.isArray(opts && opts.tools)) return opts.tools.map((s) => ALIAS[s] || s);
  try {
    const raw = _config.get(ctx, 'agent.switchTools');
    if (raw === false || raw === 'off' || raw === '') return [];
    if (typeof raw === 'string')
      return raw
        .split(',')
        .map((s) => s.trim().toLowerCase())
        .map((s) => ALIAS[s] || s)
        .filter(Boolean);
  } catch {
    /* default */
  }
  return DEFAULT_TOOLS;
}

function platformOf(ctx, opts) {
  return (opts && opts.platform) || (ctx && ctx.platform) || process.platform;
}

// The real adapters. Each: { accounts(), active(), busy(), switchTo(slug) } with plain data.
async function realAdapter(ctx, tool, opts) {
  if (tool === 'kiro') {
    const kiro = await import('./kiro.js');
    const kiroDeps = Object.assign(
      {},
      (opts && opts.run) || (ctx && ctx.run) ? { run: (opts && opts.run) || ctx.run } : {},
      (opts && opts.env) || (ctx && ctx.env) ? { env: (opts && opts.env) || ctx.env } : {},
      (opts && opts.kiro) || {},
      // Who is signed in is known only from the login itself: asked with the caller's consent, never without it.
      hasKeychainConsent(ctx, opts) ? { readKeychain: true } : {},
    );
    return {
      requiresKeychainConsent: true,
      accounts: () => kiro.listAccounts(ctx).map((a) => ({ slug: a.name, email: a.email })),
      active: () => {
        if (!hasKeychainConsent(ctx, opts)) return null;
        const st = kiro.status(ctx, kiroDeps);
        const email = st && st.live && st.live.email;
        const a = kiro.listAccounts(ctx).filter((x) => email && x.email === email)[0];
        return a ? a.name : null;
      },
      busy: () => kiro.running(ctx, kiroDeps),
      // a saved login that was refused after a switch is held back (24 h, or until captured again)
      usable: (slug, nowMs) => !kiro.loginFailed(ctx, slug, nowMs),
      switchTo: (slug, from, nowMs) => {
        if (!hasKeychainConsent(ctx, opts)) {
          throw new Error('kiro switch requires explicit Keychain consent on macOS');
        }
        // a refused login goes back and is held by the switch itself, by the clock of this pass
        const clock = typeof nowMs === 'number' ? { now: () => new Date(nowMs).toISOString() } : {};
        return kiro.switchAccount(ctx, slug, Object.assign(clock, kiroDeps));
      },
    };
  }
  if (tool === 'codex') {
    const codex = await import('./codex.js');
    const codexDeps = Object.assign(
      {},
      (opts && opts.run) || (ctx && ctx.run) ? { run: (opts && opts.run) || ctx.run } : {},
      (opts && opts.codex) || {},
    );
    return {
      accounts: () => codex.listCaptures(ctx).map((a) => ({ slug: a.slug, email: a.email })),
      active: () => {
        const st = codex.status(ctx, codexDeps);
        const email = st && st.live && st.live.email;
        const a = codex.listCaptures(ctx).filter((x) => email && x.email === email)[0];
        return a ? a.slug : null;
      },
      busy: () => codex.runningProcesses(ctx, codexDeps) || [],
      // a saved login the server refused is no target until it is captured again (a capture clears the mark)
      usable: (slug) => {
        const c = codex.listCaptures(ctx).filter((x) => x.slug === slug)[0];
        return !!c && c.usable && !c.refused;
      },
      switchTo: async (slug) => await codex.switchTo(ctx, slug, codexDeps),
    };
  }
  if (tool === 'qoder') {
    const qoder = await import('./qoder.js');
    const qd = (opts && opts.qoder) || {};
    return {
      accounts: () => qoder.listCaptures(ctx).map((a) => ({ slug: a.slug, email: a.email })),
      active: () => qoder.status(ctx, qd).slug,
      busy: () => (qd.busy ? qd.busy() : execRun('pgrep', ['-x', 'qodercli']).code === 0 ? ['qodercli'] : []),
      usable: () => true,
      switchTo: (slug) => qoder.switchTo(ctx, slug, qd),
    };
  }
  if (tool === 'antigravity') {
    const agy = await import('./antigravity.js');
    const agyusage = await import('./agyusage.js');
    const steps = await import('./surfacesteps.js');
    const cfg = (opts && opts.agy) || {};
    const kc = {
      keychain: cfg.keychain,
      platform: platformOf(ctx, opts),
      run: cfg.run || (opts && opts.run) || (ctx && ctx.run),
      env: (opts && opts.env) || (ctx && ctx.env),
      allowKeychainPrompt: hasKeychainConsent(ctx, opts),
    };
    const runner = cfg.runner;
    return {
      requiresKeychainConsent: !cfg.keychain,
      accounts: () => agy.listCaptures(ctx).map((a) => ({ slug: a.slug, email: a.email })),
      active: () => agy.liveSlug(ctx, kc),
      busy: async () =>
        (await steps.isAgyRunning(runner || ((c, a, o) => execRun(c, a, undefined, o)))) ? ['agy'] : [],
      // a saved account whose own last reading says its Gemini pool is spent and has not reset is not a target
      usable: (slug, nowMs) => {
        // a saved login that agy refused after a switch is held back (24 h, or until captured again)
        if (agy.loginFailed(ctx, slug, nowMs)) return false;
        const c = agy.listCaptures(ctx).filter((x) => x.slug === slug)[0];
        const g = c && c.lastUsage ? agyusage.poolStats(c.lastUsage, 'gemini') : null;
        return !(g && g.used !== null && g.used >= 100 && g.resetsAt && Date.parse(g.resetsAt) > nowMs);
      },
      switchTo: async (slug, from, nowMs) => {
        if (!cfg.keychain && !hasKeychainConsent(ctx, opts)) {
          throw new Error('antigravity switch requires explicit Keychain consent on macOS');
        }
        const moved = await agy.switchTo(ctx, slug, kc);
        const v = await agyusage.readUsage(ctx, {
          runner: runner,
          slug: slug,
          includeCredits: false,
          confirmRefusal: true,
        });
        if (v && v.status === 'ok') return moved;
        let backErr = null;
        if (from) {
          try {
            await agy.switchTo(ctx, from, kc);
          } catch (e) {
            backErr = e || new Error('unknown error');
          }
        }
        // after the rollback: it saves the live token back into this capture first
        let holdErr = '';
        if (v && v.refused === true) {
          try {
            agy.markLoginFailed(ctx, slug, typeof nowMs === 'number' ? nowMs : Date.now());
          } catch (e) {
            holdErr = '; the hold could not be written: ' + String((e && e.message) || e).slice(0, 80);
          }
        } else {
          // no answer says nothing about the login: it stays a target
          holdErr = ' (' + String((v && v.reason) || 'no answer').slice(0, 80) + '; not held back)';
        }
        const kept = [moved.aside, backErr && backErr.kept].filter(Boolean).join(' and ');
        if (backErr) {
          throw tellKept(
            new Error(
              'agy gave no reading as ' +
                slug +
                ' after the move, and going back to ' +
                from +
                ' failed: ' +
                String(backErr.message || backErr).slice(0, 120) +
                holdErr,
            ),
            kept,
          );
        }
        throw tellKept(
          new Error(
            'agy gave no reading as ' +
              slug +
              ' after the move; went back to ' +
              (from || 'the previous login') +
              holdErr,
          ),
          kept,
        );
      },
    };
  }
  return null;
}

// The ledger cuts a long reason at its end, and there stands where the login is that was put aside, which is what a
// person needs of it: the text before gives way instead.
function ledgerReason(reason, dirs) {
  const kept = (dirs || []).filter(Boolean);
  if (!kept.length || reason.length <= MAX_REASON) return reason;
  const tail = '…; kept in ' + kept.join(' and ');
  return reason.slice(0, Math.max(0, MAX_REASON - tail.length)) + tail;
}

// When a spent window ends. A reading without a time, or with one that is no date, counts for six hours.
const UNKNOWN_RESET_MS = 6 * 3600 * 1000;
function restUntil(row, nowMs) {
  const at = row && row.resetsAt ? Date.parse(row.resetsAt) : NaN;
  return Number.isFinite(at) ? at : nowMs + UNKNOWN_RESET_MS;
}

// A spent reading for the tool: the quota rows (quotatable.js shape) with used >= 100, fresh, not yet reset.
function spentRow(rows, tool, nowMs, only) {
  return (
    (rows || []).filter(function (r) {
      if (!r || r.tool !== tool || typeof r.used !== 'number' || r.used < 100) return false;
      if (only && !only(r)) return false;
      if (typeof r.ageSeconds === 'number' && r.ageSeconds > MAX_READING_AGE_S) return false;
      if (r.resetsAt && Date.parse(r.resetsAt) <= nowMs) return false;
      return true;
    })[0] || null
  );
}

/**
 * One pass. opts: { nowMs, rows (quota rows; default quotatable.buildRows), tools, adapters: { kiro, codex },
 * dryRun }. -> [{ tool, state, from, to, reason }] with state in
 * 'ok' (not spent) | 'no-reading' | 'route-around' (Copilot) | 'switched' | 'deferred' | 'no-target' | 'planned' | 'keychain-skipped' | 'error'.
 */
async function tick(ctx, opts) {
  opts = opts || {};
  const nowMs = typeof opts.nowMs === 'number' ? opts.nowMs : Date.now();
  const tools = toolsOf(ctx, opts);
  if (!tools.length) return [];
  let rows = opts.rows;
  if (!rows) {
    try {
      const qt = await import('./quotatable.js');
      rows = await qt.buildRows(ctx, { live: false });
    } catch {
      rows = [];
    }
  }
  const st = readState(ctx);
  st.resting = st.resting && typeof st.resting === 'object' ? st.resting : {};
  const out = [];
  // A spent tool that may not be moved without a person: said once per window, never a permission window.
  const skipForConsent = function (res, spent) {
    const tool = res.tool;
    res.state = 'keychain-skipped';
    res.reason =
      tool +
      (res.to
        ? ' switch from ' + res.from + ' to ' + res.to + ' skipped on macOS'
        : ' is spent and was not moved on macOS: which account is active is not known without reading its login') +
      ': Keychain consent required (set KEYFLIP_ALLOW_KEYCHAIN_PROMPT=1 or run `keyflip ' +
      tool +
      ' switch ' +
      (res.to || '<name>') +
      '`)';
    if (opts.dryRun) return;
    st.keychainNotice = st.keychainNotice && typeof st.keychainNotice === 'object' ? st.keychainNotice : {};
    if (st.keychainNotice[tool] && st.keychainNotice[tool].until > nowMs) return;
    ledger.append(
      ctx,
      {
        kind: 'limit.switch',
        tool: tool,
        surface: 'agent',
        account: res.to,
        result: 'keychain-skipped',
        reason: res.reason,
      },
      { nowMs },
    );
    st.keychainNotice[tool] = { until: restUntil(spent, nowMs) };
  };
  for (const tool of tools) {
    const res = { tool: tool, state: 'ok', from: null, to: null, reason: '' };
    out.push(res);
    try {
      if (tool === 'copilot') {
        // GitHub Copilot has no account switch on this machine (one GitHub login, kept by the editor and by
        // keysmith's `copilot` adapter). The agent reads its premium quota and, when it is spent, ROUTES AROUND
        // it: keysmith's circuit breaker already passes a refusing leg by; the exact step that takes the leg out
        // of every route at once (`keysmith disable copilot`, then a gateway restart that would cut every
        // in-flight request) is recorded for the owner, never run unasked.
        const spentC = spentRow(rows, 'copilot', nowMs);
        if (!spentC) {
          const any = (rows || []).some((r) => r && r.tool === 'copilot' && typeof r.used === 'number');
          res.state = any ? 'ok' : 'no-reading';
          res.reason = any ? 'premium quota not spent' : 'no reading';
          continue;
        }
        res.state = 'route-around';
        res.reason =
          'Copilot premium quota is spent (' +
          spentC.used +
          '% used): keysmith routes pass its leg by; to take it out of every route: keysmith disable copilot (then restart the gateway)';
        if (!opts.dryRun && !(st.copilotRoute && st.copilotRoute.until > nowMs)) {
          ledger.append(
            ctx,
            { kind: 'limit.switch', tool: 'copilot', surface: 'agent', result: 'route-around', reason: res.reason },
            { nowMs },
          );
          st.copilotRoute = { until: restUntil(spentC, nowMs) };
        }
        continue;
      }
      const ad = (opts.adapters && opts.adapters[tool]) || (await realAdapter(ctx, tool, opts));
      if (!ad) {
        res.state = 'error';
        res.reason = 'no switch path for ' + tool;
        continue;
      }
      const from = await ad.active();
      res.from = from;
      // Antigravity holds several accounts and every saved one has its own rows: only the ACTIVE account's
      // Gemini pool says whether to move (the Claude and GPT pool alone never does).
      const only = tool === 'antigravity' ? (r) => (!from || r.account === from) && r.pool === 'gemini' : null;
      const spent = spentRow(rows, tool, nowMs, only);
      if (spent && !from && only) {
        // Which account is active is not known: only when every saved one is spent is the active one spent too.
        // A saved one without a reading may be the active one, so it counts as not spent.
        const accounts = new Set(ad.accounts().map((a) => a.slug));
        (rows || []).forEach((r) => r && r.tool === tool && only(r) && accounts.add(r.account));
        const allSpent = Array.from(accounts).every((a) =>
          spentRow(rows, tool, nowMs, (r) => only(r) && r.account === a),
        );
        if (!allSpent) {
          res.state = 'no-reading';
          res.reason = 'which account is active is not known, and not every saved one is spent';
          continue;
        }
      }
      if (!spent) {
        const any = (rows || []).some((r) => r && r.tool === tool && (!only || only(r)) && typeof r.used === 'number');
        res.state = any ? 'ok' : 'no-reading';
        res.reason = any ? 'the active account is not spent' : 'no reading: nothing is moved on a guess';
        continue;
      }
      const noConsent = !!ad.requiresKeychainConsent && !hasKeychainConsent(ctx, opts);
      if (!from && noConsent) {
        skipForConsent(res, spent);
        continue;
      }
      if (!from) {
        res.state = 'no-reading';
        res.reason = 'the active account is not one of the saved captures';
        continue;
      }
      const rest = (st.resting[tool] = st.resting[tool] || {});
      rest[from] = restUntil(spent, nowMs);
      Object.keys(rest).forEach(function (k) {
        if (rest[k] <= nowMs) delete rest[k];
      });
      const slugs = ad.accounts().map((a) => a.slug);
      const after = slugs.slice(slugs.indexOf(from) + 1).concat(slugs.slice(0, Math.max(0, slugs.indexOf(from))));
      const to =
        after.filter(
          (s) =>
            s !== from && !(rest[s] && rest[s] > nowMs) && !(typeof ad.usable === 'function' && !ad.usable(s, nowMs)),
        )[0] || null;
      if (!to) {
        res.state = 'no-target';
        res.reason = 'every other saved account is resting too, or needs a new sign-in';
        continue;
      }
      res.to = to;
      if (noConsent) {
        skipForConsent(res, spent);
        continue;
      }
      if (opts.dryRun) {
        res.state = 'planned';
        res.reason =
          'would move ' + tool + ' from ' + from + ' to ' + to + ' (' + spent.pool + ' ' + spent.used + '% used)';
        continue;
      }
      const defer = function (why) {
        res.state = 'deferred';
        res.reason = why;
        ledger.append(
          ctx,
          { kind: 'limit.switch', tool: tool, surface: 'agent', account: to, result: 'deferred', reason: why },
          { nowMs },
        );
      };
      // As a switch that a person asks for: under keyflip's lock, or an account removed while the tool is asked who is
      // signed in would be written back.
      const held = lock.tryAcquire(ctx.configDir, { what: 'moving ' + tool + ' to another account', forMs: SWITCH_MS });
      if (!held) {
        defer('another keyflip is at work: ' + tool + ' is moved at the next tick');
        continue;
      }
      let done;
      try {
        const busy = await ad.busy();
        if (busy && busy.length) {
          defer(tool + ' is running (' + busy.join(', ') + '): moved at the next tick, never under its feet');
          continue;
        }
        // What was read before the lock may be old: another keyflip can have moved the tool or removed the account.
        const now = await ad.active();
        if (now !== from || !(await ad.accounts()).some((a) => a.slug === to)) {
          defer(
            (now
              ? 'the accounts changed meanwhile: '
              : 'which account is active could not be read again, or it is not saved any more: ') +
              tool +
              ' is looked at again at the next tick',
          );
          continue;
        }
        done = await ad.switchTo(to, from, nowMs);
      } finally {
        held.release();
      }
      res.state = 'switched';
      res.reason =
        'the active account was spent (' +
        spent.pool +
        ' ' +
        spent.used +
        '% used, ' +
        (spent.source || 'reading') +
        ')' +
        // Nobody is there to read what a switch says: the row and the ledger keep it.
        (done && done.ideAside ? '; the IDE login in place is of no saved account, kept in ' + done.ideAside : '') +
        (done && done.aside ? '; the login in place was in no saved copy, kept in ' + done.aside : '');
      ledger.append(
        ctx,
        {
          kind: 'limit.switch',
          tool: tool,
          surface: 'agent',
          account: to,
          result: 'ok',
          reason: ledgerReason(res.reason, done && [done.ideAside, done.aside]),
        },
        { nowMs },
      );
    } catch (e) {
      res.state = 'error';
      res.reason = String((e && e.message) || e).slice(0, 200);
      if (e && e.kept && !res.reason.includes(e.kept)) res.reason += '…; the login in place is kept in ' + e.kept;
      ledger.append(
        ctx,
        {
          kind: 'limit.switch',
          tool: tool,
          surface: 'agent',
          result: 'error',
          reason: ledgerReason(res.reason, [e && e.kept]),
        },
        { nowMs },
      );
    }
  }
  if (!opts.dryRun) writeState(ctx, st);
  return out;
}

export { STATE_FILE, DEFAULT_TOOLS, tick, spentRow, readState };
