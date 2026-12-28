// keyflip's own agent: `keyflip agent run`, a supervision loop under launchd (dev.keyflip.agent).
// Every agent.intervalMinutes (10) it:
//   1. reads login health, quota and pace;
//   2. renews logins (the guarded Claude CLI OAuth renewal, the desktop session copy) and keeps every
//      account's own config directory and its saved login in step (accountdir.syncAll; never across
//      accounts);
//   3. reads the logs of runner jobs that ended since the last tick for a 429 and records its kind
//      (spent quota -> the account rests; per-minute rate -> pace on it);
//   4. decides the desktop-app recommendation (the app stays on one account; this only recommends);
//   5. writes a short state to the ledger (agent.tick) and to agent-state.json, which `keyflip state`
//      shows.
// Then, only then, it may ask a model for a one-line advice. The model runs on keysmith (agent.model,
// default the "cheap" alias) or on a Claude API key, through a keyflip provider profile
// (agent.provider). It NEVER runs on a subscription login: an OAuth token is refused. A model that
// cannot be reached changes nothing above: renewals and readings run without a model.
//
// SIGTERM / SIGINT drain: a running tick finishes, then the loop exits (launchd restarts it).
import fs from 'fs';
import os from 'os';
import path from 'path';
import * as _config from './config.js';
import * as ledger from './ledger.js';
import * as pace from './pace.js';
import * as accountdir from './accountdir.js';
import * as selfbin from './selfbin.js';
import * as _keyflipd from './keyflipd.js';
import { atomicWrite } from './fsutil.js';
import { run as execRun } from './exec.js';
import { pidAlive } from './pid.js';

const LABEL = 'dev.keyflip.agent';
const STATE_FILE = 'agent-state.json';
const LOOP_FILE = 'agent-loop.json';
const LOG_TAIL_BYTES = 16 * 1024;
const ADVICE_INSTRUCTION =
  'You supervise three Claude subscription accounts for one person. From the pace table, give ONE short ' +
  'line of advice (at most 200 characters): which account should take new work, and whether the desktop ' +
  'app should move. Use only the numbers given; invent nothing.';

function statePath(ctx) {
  return path.join(ctx.configDir, STATE_FILE);
}
function loopPath(ctx) {
  return path.join(ctx.configDir, LOOP_FILE);
}

function readJson(p) {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
}

function readState(ctx) {
  return readJson(statePath(ctx));
}

function cfg(ctx, key, def) {
  try {
    const v = _config.get(ctx, key);
    return v === undefined || v === null || v === '' ? def : v;
  } catch {
    return def;
  }
}

function errText(e) {
  return String((e && e.message) || e || 'failed').slice(0, 200);
}

// A subscription (claude.ai) OAuth token: the agent never runs on one.
function isSubscriptionToken(key) {
  return /^sk-ant-oat/i.test(String(key || '').trim());
}

// The model endpoint from the provider profile: { ok, baseUrl, key, model } | { ok:false, reason }.
async function modelEndpoint(ctx, deps) {
  deps = deps || {};
  const name = String(cfg(ctx, 'agent.provider', 'keysmith-agent'));
  const provider = deps.provider || (await import('./provider.js'));
  const meta = provider.read(ctx, name);
  if (!meta || !meta.baseUrl)
    return {
      ok: false,
      reason:
        "no provider profile '" +
        name +
        "' — add one with a keysmith key scoped to the agent alias: keyflip provider add " +
        name +
        ' --base-url http://127.0.0.1:8787 --key-file - (or set agent.provider)',
    };
  let key = null;
  try {
    key = ctx.store.getProfile(provider.keyStoreName(name));
  } catch {
    key = null;
  }
  if (!key) return { ok: false, reason: "provider '" + name + "' holds no key" };
  if (isSubscriptionToken(key))
    return { ok: false, reason: "provider '" + name + "' holds a subscription OAuth token; the agent never uses one" };
  let base = String(meta.baseUrl).replace(/\/+$/, '');
  if (!/\/v1$/.test(base)) base += '/v1';
  return { ok: true, baseUrl: base, key: key, model: String(cfg(ctx, 'agent.model', 'cheap')), provider: name };
}

// One line of advice from the model, or { ok:false, reason }. Never throws. The model comes from the
// agent's own chain (agentmodel.js: keysmith, then a local Ollama, then a Claude API key), never from
// a subscription login.
async function askModel(ctx, text, deps) {
  deps = deps || {};
  try {
    const am = deps.agentmodel || (await import('./agentmodel.js'));
    const r = await am.complete(ctx, ADVICE_INSTRUCTION, text, {
      post: deps.post,
      provider: deps.provider,
      timeoutMs: deps.timeoutMs,
    });
    if (!r || !r.ok) return { ok: false, reason: (r && r.reason) || 'no answer' };
    return {
      ok: true,
      text: ledger.scrub(String(r.text).split('\n')[0], null, 300),
      model: r.model,
      via: r.via || null,
      provider: r.provider || null,
    };
  } catch (e) {
    return { ok: false, reason: errText(e) };
  }
}

function tailOf(file) {
  try {
    const st = fs.statSync(file);
    const fd = fs.openSync(file, 'r');
    try {
      const len = Math.min(st.size, LOG_TAIL_BYTES);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, st.size - len);
      return buf.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return '';
  }
}

// Runner jobs on an account that ended since the last tick: a 429 in the log tail is recorded.
async function scanEndedJobs(ctx, seen, jobs, nowMs) {
  const notes = [];
  const next = Object.assign({}, seen || {});
  for (const j of jobs || []) {
    if (!j || !j.account || j.state === 'running' || j.state === 'queued' || next[j.id]) continue;
    next[j.id] = true;
    if (j.exitCode === 0) continue;
    const tail = tailOf(j.log);
    const m = pace.limitMatch(tail);
    const kind = m ? m.kind : null;
    if (!kind) continue;
    try {
      const n = await pace.noteLimit(ctx, j.account, kind, {
        nowMs: nowMs,
        source: 'job ' + j.id,
        matched: pace.evidenceLine(tail, m.index, m.text),
      });
      ledger.append(ctx, {
        kind: 'pace.limit',
        tool: 'claude',
        account: j.account,
        job_id: j.id,
        result: kind,
        reason: pace.evidenceReason(
          kind === 'quota' ? 'spent pool: the next job goes elsewhere' : 'per-minute limit: pace on it',
          n,
        ),
      });
      notes.push(n);
    } catch {
      /* an unknown account name: ignore */
    }
  }
  // Keep the seen map small: only ids still on record.
  const ids = {};
  (jobs || []).forEach(function (j) {
    if (j && next[j.id]) ids[j.id] = true;
  });
  return { notes: notes, seen: ids };
}

function summaryText(p) {
  return p.accounts
    .map(function (r) {
      return (
        r.account +
        ': used ' +
        (r.used === null ? '?' : r.used + '%') +
        ', reset in ' +
        (r.hoursToReset === null ? '?' : r.hoursToReset + ' h') +
        ', burn ' +
        (r.burnPerHour === null ? '?' : r.burnPerHour + '%/h') +
        ', ' +
        r.recommendation
      );
    })
    .concat([
      'desktop on ' +
        (p.desktop.current || '?') +
        ': ' +
        p.desktop.action +
        (p.desktop.to ? ' to ' + p.desktop.to : ''),
    ])
    .join('\n');
}

/**
 * One supervision pass. Each step is independent: a failing step is recorded and the next one runs.
 * deps: health(ctx), syncBack(ctx), renew(ctx), syncForward(ctx), pace(ctx), jobs(ctx), ask(ctx, text), nowMs,
 * useModel.
 */
async function tick(ctx, deps) {
  deps = deps || {};
  const nowMs = typeof deps.nowMs === 'number' ? deps.nowMs : Date.now();
  const prev = readState(ctx) || {};
  const out = {
    schemaVersion: 1,
    at: new Date(nowMs).toISOString(),
    steps: {},
    health: null,
    renewals: null,
    accountDirs: null,
    pace: null,
    desktop: null,
    limits: [],
    tools: [],
    switches: [],
    advice: null,
  };
  const step = async function (name, fn) {
    try {
      const v = await fn();
      out.steps[name] = 'ok';
      return v;
    } catch (e) {
      out.steps[name] = 'failed: ' + errText(e);
      return null;
    }
  };

  // In the background nothing asks the Keychain for the desktop app's key (no dialog, no wait on one).
  const quiet = Object.prototype.hasOwnProperty.call(ctx, 'safeStoragePassword')
    ? ctx
    : Object.assign({}, ctx, { safeStoragePassword: null });

  // 1. health (read)
  const health = await step('health', async function () {
    if (deps.health) return deps.health(quiet);
    const lh = await import('./loginhealth.js');
    return lh.collect(quiet, {});
  });
  if (health) {
    const rows = health.rows || [];
    out.health = {
      rows: rows.length,
      needsHuman: rows.filter(function (r) {
        return r && r.status === 'needs-human';
      }).length,
      notices: (health.notices || []).length,
    };
  }

  // 2. renewals, never needing a model. Order matters: a login a job renewed inside its directory is
  // saved first, so the renewal below never spends a refresh token the job already rotated; then the
  // saved logins are renewed (accounts with a running job are left alone); then directories no job is
  // using get the newer saved login.
  const back = await step('accountDirs', async function () {
    return deps.syncBack ? deps.syncBack(ctx) : accountdir.syncBackAll(ctx, { run: deps.run });
  });
  const ren = await step('renew', async function () {
    if (deps.renew) return deps.renew(ctx, { app: false });
    // The desktop app's session copy stays with the refresh daemon (it reads the Keychain with its own
    // timeout and back-off); this loop renews only what needs no Keychain dialog.
    const lh = await import('./loginhealth.js');
    return lh.renewTick(ctx, { app: false });
  });
  if (ren) out.renewals = (ren.renewals || []).length;
  const fwd = await step('accountDirsForward', async function () {
    if (deps.syncForward) return deps.syncForward(ctx);
    let busy = {};
    try {
      const identity = await import('./identity.js');
      busy = identity.inUseAccounts(quiet).why || {};
    } catch {
      busy = {};
    }
    return accountdir.syncForwardAll(ctx, { run: deps.run, busy: busy });
  });
  if (back || fwd) out.accountDirs = { back: back || [], forward: fwd || [] };

  // 3. 429s in jobs that ended
  const scanned = await step('limits', async function () {
    let jobs = [];
    if (deps.jobs) jobs = await deps.jobs(ctx);
    else {
      const runner = await import('./runner.js');
      jobs = runner.list(ctx, {}, { onUnreadable: () => {} });
    }
    return await scanEndedJobs(ctx, prev.seenJobs, jobs, nowMs);
  });
  if (scanned) out.limits = scanned.notes;

  // 4. quota, pace and the desktop recommendation
  const p = await step('pace', async function () {
    return deps.pace ? deps.pace(ctx) : pace.pace(ctx, { nowMs: nowMs });
  });
  if (p) {
    out.pace = p.accounts.map(function (r) {
      return {
        account: r.account,
        used: r.used,
        hoursToReset: r.hoursToReset,
        burnPerHour: r.burnPerHour,
        safeRatePerHour: r.safeRatePerHour,
        recommendation: r.recommendation,
      };
    });
    out.next = p.next ? { account: p.next.account, reason: p.next.reason } : null;
    out.desktop = p.desktop;
  }

  // 4a. an account over its threshold is left for one with room, through keyflip's own MCP tool; only when the owner
  // opened that (mcp.accountSwitch, agentswitch.js)
  const went = await step('switch', async function () {
    if (deps.switchAccount) return deps.switchAccount(ctx, p);
    return (await import('./agentswitch.js')).pass(ctx, p, { nowMs: nowMs });
  });
  out.switches = (went || []).map((s) => ({ ok: s.ok, line: s.line }));
  for (const s of (went || []).filter((x) => x.ok)) {
    await step('switchNotice', async function () {
      const send = deps.notify || (await import('./notify.js')).send;
      return send(ctx, 'switch', { message: 'keyflip: ' + s.line });
    });
  }

  // 4b. the tools that have a switch path but no automatic one (Kiro, Codex): at a fresh spent reading the
  // agent moves them to the next saved account, never while the tool runs (toolswitch.js, `switch` events)
  const moved = await step('tools', async function () {
    if (deps.tools) return deps.tools(ctx);
    const ts = await import('./toolswitch.js');
    return ts.tick(ctx, { nowMs: nowMs });
  });
  if (moved) out.tools = moved.filter((m) => m.state !== 'ok' && m.state !== 'no-reading');

  // 5. the model, last: its failure changes nothing above
  const useModel = deps.useModel !== undefined ? deps.useModel : cfg(ctx, 'agent.useModel', true) !== false;
  if (useModel && p) {
    const a = deps.ask ? await deps.ask(ctx, summaryText(p)) : await askModel(ctx, summaryText(p), deps);
    out.advice =
      a && a.ok
        ? { ok: true, text: a.text, model: a.model || null, via: a.via || null, provider: a.provider || null }
        : { ok: false, reason: (a && a.reason) || 'no answer' };
    out.steps.model = a && a.ok ? 'ok' : 'unreachable: ' + ((a && a.reason) || 'no answer');
  } else out.steps.model = useModel ? 'skipped: no pace' : 'off';

  // 6. the daily summary, once a day after agent.summaryHour: the facts are written at once; the
  // model's wording (the daily-summary skill, through the tool loop) waits for a reachable model and
  // is retried on the next ticks of the same day.
  out.summary = prev.summary || null;
  const today = localDay(nowMs);
  const hour = new Date(nowMs).getHours();
  const due = hour >= Number(cfg(ctx, 'agent.summaryHour', 21));
  const sumPrev = prev.summary && prev.summary.day === today ? prev.summary : null;
  if (p && due && (!sumPrev || (!sumPrev.model && useModel))) {
    const s = await step('summary', async function () {
      return writeSummary(ctx, p, out, { day: today, useModel: useModel, deps: deps });
    });
    if (s) out.summary = s;
  }

  out.seenJobs = scanned ? scanned.seen : prev.seenJobs || {};
  try {
    atomicWrite(statePath(ctx), JSON.stringify(out, null, 2) + '\n', 0o600);
  } catch {
    /* the ledger line below still records the tick */
  }
  const failed = Object.keys(out.steps).filter(function (k) {
    return out.steps[k] !== 'ok' && out.steps[k] !== 'off';
  });
  ledger.append(ctx, {
    kind: 'agent.tick',
    tool: 'keyflip',
    surface: 'agent',
    result: failed.length ? 'partial' : 'ok',
    reason:
      (out.next && out.next.account ? 'next job: ' + out.next.account : 'no account free') +
      (out.tools && out.tools.length ? '; tools: ' + out.tools.map((m) => m.tool + ' ' + m.state).join(', ') : '') +
      out.switches.map((s) => '; ' + s.line).join('') +
      (out.desktop ? '; desktop: ' + out.desktop.action + (out.desktop.to ? ' to ' + out.desktop.to : '') : '') +
      // whose key the model ran on: "ok" alone does not say which account paid
      (out.advice && out.advice.ok
        ? '; model: ' + [out.advice.provider || out.advice.via, out.advice.model].filter(Boolean).join(' ')
        : '') +
      (failed.length ? '; ' + failed.map((k) => k + ' ' + out.steps[k]).join('; ') : ''),
  });
  return out;
}

// ---- the daily summary -----------------------------------------------------------------------------

function localDay(ms) {
  const d = new Date(ms);
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

function summaryDir(ctx) {
  return path.join(ctx.configDir, 'agent-summaries');
}

// The facts, with no model: what a person needs even when every model is down.
function factsText(p, out, notices) {
  const lines = ['# keyflip daily summary', ''];
  p.accounts.forEach(function (r) {
    lines.push(
      '- ' +
        r.account +
        ': used ' +
        (r.used === null ? '?' : r.used + '%') +
        ', reset in ' +
        (r.hoursToReset === null ? '?' : r.hoursToReset + ' h') +
        ', ' +
        r.recommendation,
    );
  });
  lines.push('- renewals this tick: ' + (out.renewals === null ? '?' : out.renewals));
  lines.push('- limits noted this tick: ' + (out.limits || []).length);
  if (notices.length) {
    lines.push('', '## Needs a person');
    notices.forEach(function (n) {
      lines.push('- ' + n.text + (n.fix ? ' — ' + n.fix : ''));
    });
  }
  lines.push('', 'Next work: ' + (p.next && p.next.account ? p.next.account : 'no account free'));
  return lines.join('\n') + '\n';
}

async function writeSummary(ctx, p, out, o) {
  const nh = await import('./needshuman.js');
  const notices = nh.list(ctx);
  let text = factsText(p, out, notices);
  let model = null;
  let wait = null;
  if (o.useModel) {
    let r;
    if (o.deps && o.deps.summarize) r = await o.deps.summarize(ctx, text);
    else {
      const tl = await import('./kfagent/toolloop.js');
      r = await tl.runSkill(ctx, {
        skill: 'daily-summary',
        input: "Write today's summary. The facts keyflip already collected:\n\n" + text,
        post: o.deps && o.deps.post,
      });
    }
    if (r && r.ok) {
      text = ledger.scrub(String(r.text), null, 6000) + '\n\n---\n' + text;
      model = r.model || null;
    } else wait = (r && r.reason) || 'no answer';
  }
  fs.mkdirSync(summaryDir(ctx), { recursive: true, mode: 0o700 });
  const file = path.join(summaryDir(ctx), o.day + '.md');
  atomicWrite(file, text, 0o600);
  ledger.append(ctx, {
    kind: 'agent.summary',
    tool: 'keyflip',
    surface: 'agent',
    result: model ? 'ok' : 'facts-only',
    reason: model ? 'summary by ' + model : 'model unreachable, the wording waits: ' + (wait || 'model off'),
  });
  return { day: o.day, file: file, model: model, waiting: model ? null : wait || 'model off' };
}

// ---- the loop ---------------------------------------------------------------------------------------

/**
 * The loop. opts: once (one tick), intervalMs, signal (AbortSignal, tests), tick (deps for tick).
 * One loop per config directory: a second one exits at once.
 */
async function loop(ctx, opts) {
  opts = opts || {};
  const lp = loopPath(ctx);
  const cur = readJson(lp);
  if (!opts.once && cur && cur.pid && cur.pid !== process.pid && pidAlive(cur.pid))
    return { ok: false, reason: 'already running', pid: cur.pid };
  if (!opts.once)
    atomicWrite(lp, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }) + '\n', 0o600);
  let stopping = false;
  let wake = null;
  const onStop = function () {
    stopping = true; // drain: the running tick finishes first
    if (wake) wake();
  };
  if (!opts.once) {
    process.on('SIGTERM', onStop);
    process.on('SIGINT', onStop);
  }
  if (opts.signal) opts.signal.addEventListener('abort', onStop);
  let ticks = 0;
  try {
    for (;;) {
      const t = await tick(ctx, opts.tick || {});
      ticks++;
      if (opts.onTick) opts.onTick(t);
      if (opts.once || stopping) break;
      const ms = opts.intervalMs || Number(cfg(ctx, 'agent.intervalMinutes', 10)) * 60000;
      await new Promise(function (r) {
        const h = setTimeout(r, ms);
        wake = function () {
          clearTimeout(h);
          r();
        };
      });
      wake = null;
      if (stopping) break;
    }
  } finally {
    if (!opts.once) {
      process.removeListener('SIGTERM', onStop);
      process.removeListener('SIGINT', onStop);
      const now = readJson(lp);
      if (now && now.pid === process.pid) {
        try {
          fs.rmSync(lp, { force: true });
        } catch {
          /* ignore */
        }
      }
    }
  }
  return { ok: true, ticks: ticks };
}

function loopState(ctx) {
  const cur = readJson(loopPath(ctx));
  const up = !!(cur && cur.pid && pidAlive(cur.pid));
  return {
    alive: up,
    pid: up ? cur.pid : null,
    startedAt: up ? cur.startedAt || null : null,
    label: LABEL,
    installed: process.platform === 'darwin' ? fs.existsSync(plistPath(ctx.home)) : null,
    last: readState(ctx),
  };
}

// ---- launchd ----------------------------------------------------------------------------------------

function plistPath(home) {
  return path.join(home || os.homedir(), 'Library', 'LaunchAgents', LABEL + '.plist');
}
function serviceLog(home) {
  return path.join(home || os.homedir(), 'Library', 'Logs', 'keyflip-agent.log');
}

function xmlEsc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function buildPlist(c, opts) {
  opts = opts || {};
  const prog = [c.exec]
    .concat(c.args)
    .map(function (a) {
      return '      <string>' + xmlEsc(a) + '</string>';
    })
    .join('\n');
  const env = { PATH: selfbin.jobPath(c.exec) };
  if (opts.configDir) env.KEYFLIP_CONFIG_DIR = opts.configDir;
  const envXml = Object.keys(env)
    .map(function (k) {
      return '      <key>' + k + '</key><string>' + xmlEsc(env[k]) + '</string>';
    })
    .join('\n');
  const log = xmlEsc(serviceLog(opts.home));
  return (
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n' +
    '<plist version="1.0">\n  <dict>\n' +
    '    <key>Label</key><string>' +
    LABEL +
    '</string>\n' +
    '    <key>ProgramArguments</key>\n    <array>\n' +
    prog +
    '\n    </array>\n' +
    '    <key>EnvironmentVariables</key>\n    <dict>\n' +
    envXml +
    '\n    </dict>\n' +
    '    <key>RunAtLoad</key><true/>\n' +
    '    <key>KeepAlive</key><true/>\n' +
    '    <key>ThrottleInterval</key><integer>60</integer>\n' +
    '    <key>ProcessType</key><string>Background</string>\n' +
    '    <key>StandardOutPath</key><string>' +
    log +
    '</string>\n' +
    '    <key>StandardErrorPath</key><string>' +
    log +
    '</string>\n' +
    '  </dict>\n</plist>\n'
  );
}

function install(ctx, opts) {
  opts = opts || {};
  const folded = _keyflipd.foldedReason(ctx, LABEL);
  if (folded) return { ok: false, reason: 'keyflipd', detail: folded };
  if ((opts.platform || ctx.platform || process.platform) !== 'darwin')
    return {
      ok: false,
      reason: 'unsupported',
      detail: 'launchd is macOS-only: run `keyflip agent run` under your service manager',
    };
  const runner = opts.run || execRun;
  const self = selfbin.resolveSelf({
    run: opts.run,
    fs: opts.fs,
    execPath: opts.execPath,
    fallbackScript: opts.script,
  });
  const c = selfbin.argvFor(self, ['agent', 'run']);
  const bad = selfbin.problems(c, { fs: opts.fs });
  if (bad.length) return { ok: false, reason: 'unrunnable', detail: bad.join('; ') };
  const p = plistPath(ctx.home);
  const defaultDir = path.join(ctx.home || os.homedir(), '.config', 'keyflip');
  try {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.mkdirSync(path.dirname(serviceLog(ctx.home)), { recursive: true });
    fs.writeFileSync(
      p,
      buildPlist(c, { home: ctx.home, configDir: ctx.configDir !== defaultDir ? ctx.configDir : null }),
    );
  } catch (e) {
    return { ok: false, reason: 'write-failed', detail: e.message };
  }
  runner('launchctl', ['unload', p]);
  const r = runner('launchctl', ['load', p]);
  return { ok: !r || r.code === 0, path: p, label: LABEL, log: serviceLog(ctx.home) };
}

function uninstall(ctx, opts) {
  opts = opts || {};
  const runner = opts.run || execRun;
  const p = plistPath(ctx.home);
  const existed = fs.existsSync(p);
  if (existed) runner('launchctl', ['unload', p]);
  try {
    fs.rmSync(p, { force: true });
  } catch {
    /* ignore */
  }
  return { ok: true, path: p, existed: existed };
}

export {
  LABEL,
  STATE_FILE,
  statePath,
  readState,
  isSubscriptionToken,
  modelEndpoint,
  askModel,
  scanEndedJobs,
  summaryText,
  tick,
  loop,
  loopState,
  buildPlist,
  install,
  uninstall,
  plistPath,
};
