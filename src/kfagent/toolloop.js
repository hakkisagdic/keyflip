// The keyflip agent's tool loop: a task skill, a model from the agent's own chain (agentmodel.js) and
// a small tool registry behind a permission model.
//
// Permission model (fixed here; a skill or a model cannot widen it):
//   read       allowed when the skill lists the tool          quota, pace, notices, ledger_today
//   recommend  allowed when the skill lists the tool          desktop_recommend (writes a recommendation
//                                                              and a "needs human" notice; moves nothing)
//   renew      allowed when the skill lists the tool          renew_logins (the guarded renewal path)
//   switch     only in an answer to a person (`keyflip agent ask`), when the skill lists the tool and
//              mcp.accountSwitch is open: switch_account (through keyflip's own MCP tool, agentswitch.js)
//   money      does not exist: no tool can spend money, buy, top up or switch to a paid failover
// A tool call outside the skill's list, or to an unknown tool, is answered "denied" and recorded; the
// loop goes on. The loop runs at most MAX_TURNS model turns.
import * as agentmodel from '../agentmodel.js';
import * as needshuman from '../needshuman.js';
import * as ledger from '../ledger.js';

const MAX_TURNS = 4;
const MAX_RESULT = 6000;

function clip(v) {
  const s = typeof v === 'string' ? v : JSON.stringify(v);
  return String(s === undefined ? 'null' : s).slice(0, MAX_RESULT);
}

/** The registry. deps lets tests (and the daemon) supply the readers; each defaults to keyflip's own. */
function registry(ctx, deps) {
  deps = deps || {};
  return {
    quota: {
      risk: 'read',
      description: 'The quota table: per account and provider, used %, reset time and source (cached readings).',
      run: async function () {
        if (deps.quota) return deps.quota(ctx);
        const qt = await import('../quotatable.js');
        const rows = await qt.buildRows(ctx, {});
        return (rows || []).map(function (r) {
          return {
            tool: r.tool,
            account: r.account,
            pool: r.pool,
            used: r.used,
            resetsAt: r.resetsAt,
            source: r.source,
          };
        });
      },
    },
    pace: {
      risk: 'read',
      description: 'The pace table: per Claude account used %, hours to reset, burn rate and recommendation.',
      run: async function () {
        if (deps.pace) return deps.pace(ctx);
        const pace = await import('../pace.js');
        const p = await pace.pace(ctx, { cached: true });
        return { accounts: p.accounts, next: p.next, desktop: p.desktop };
      },
    },
    notices: {
      risk: 'read',
      description: 'The open "needs human" notices.',
      run: async function () {
        return needshuman.list(ctx).map(function (n) {
          return { kind: n.kind, account: n.account, text: n.text, since: n.firstAt };
        });
      },
    },
    ledger_today: {
      risk: 'read',
      description: "Today's ledger events (kind, account, result), newest last, at most 200.",
      run: async function () {
        const since = new Date(new Date().toISOString().slice(0, 10) + 'T00:00:00Z').toISOString();
        return ledger
          .query(ctx, { since: since })
          .slice(-200)
          .map(function (e) {
            return { ts: e.ts, kind: e.kind, account: e.account, result: e.result };
          });
      },
    },
    desktop_recommend: {
      risk: 'recommend',
      description:
        'Recommend that the Claude desktop app move to another account. This only records the recommendation ' +
        'and raises a notice; the move itself goes through `keyflip switch` and its gate, by a person or the ' +
        'autoswitch service.',
      parameters: {
        type: 'object',
        properties: { to: { type: 'string' }, reason: { type: 'string' } },
        required: ['to', 'reason'],
      },
      run: async function (args) {
        const to = String((args && args.to) || '').slice(0, 64);
        if (!to) return { ok: false, reason: 'no target account' };
        needshuman.raise(ctx, {
          key: 'agent/desktop-move',
          source: 'agent',
          kind: 'desktop-move',
          account: to,
          text: 'The agent recommends moving the desktop app to ' + to + ': ' + String((args && args.reason) || ''),
          fix: 'keyflip switch ' + to + ' (the switch gate waits for running work)',
        });
        return { ok: true, recorded: true };
      },
    },
    switch_account: {
      risk: 'switch',
      description:
        'Change the Claude account now, because the person asked for it. Leave `to` out for the account with the most ' +
        'room. surface: cli (Claude Code), app (the desktop app) or all.',
      parameters: {
        type: 'object',
        properties: { to: { type: 'string' }, surface: { type: 'string', enum: ['cli', 'app', 'all'] } },
      },
      run: async function (args) {
        args = args || {};
        const to = args.to ? String(args.to).slice(0, 64) : undefined;
        const surface = ['cli', 'app', 'all'].indexOf(args.surface) === -1 ? 'all' : args.surface;
        if (deps.switchAccount) return deps.switchAccount(ctx, { name: to, surface: surface });
        const as = await import('../agentswitch.js');
        return as.asked(ctx, { name: to, surface: surface });
      },
    },
    renew_logins: {
      risk: 'renew',
      description: 'Renew every login that can be renewed without a person (the guarded renewal path).',
      run: async function () {
        if (deps.renew) return deps.renew(ctx);
        const lh = await import('../loginhealth.js');
        const r = await lh.renewTick(ctx, { app: false });
        return { renewals: ((r && r.renewals) || []).length };
      },
    },
  };
}

const ALLOWED_RISKS = { read: 1, recommend: 1, renew: 1 };

function permitted(skill, reg, name, opts) {
  const t = reg[name];
  if (!t) return { ok: false, reason: 'unknown tool' };
  if (t.risk === 'switch') {
    if (!(opts && opts.person)) return { ok: false, reason: 'only in an answer to a person' };
    if (opts.done) return { ok: false, reason: 'one change for one request' };
  } else if (!ALLOWED_RISKS[t.risk]) return { ok: false, reason: 'tool class ' + t.risk + ' is never allowed' };
  if (skill.allowedTools.indexOf(name) === -1) return { ok: false, reason: 'not in the skill allowed-tools' };
  return { ok: true };
}

function toolDefs(skill, reg, opts) {
  return skill.allowedTools
    .filter(function (n) {
      return permitted(skill, reg, n, opts).ok;
    })
    .map(function (n) {
      return {
        type: 'function',
        function: {
          name: n,
          description: reg[n].description,
          parameters: reg[n].parameters || { type: 'object', properties: {} },
        },
      };
    });
}

/**
 * Run one task skill. opts: { skills (skills.load result), skill (name), input (string), deps, post }.
 * Returns { ok:true, text, model, via, calls } or { ok:false, reason, calls }. Never throws.
 */
async function runSkill(ctx, opts) {
  opts = opts || {};
  const skillsMod = await import('./skills.js');
  const skills = opts.skills || skillsMod.load(ctx);
  const skill = skills.tasks[opts.skill];
  if (!skill) return { ok: false, reason: 'no skill ' + opts.skill, calls: [] };
  const reg = registry(ctx, opts.deps);
  const may = { person: opts.person === true, done: false };
  const tools = toolDefs(skill, reg, may);
  const messages = [
    { role: 'system', content: skillsMod.systemPrompt(skills, opts.skill) },
    { role: 'user', content: String(opts.input || 'Do the task now.') },
  ];
  const calls = [];
  for (let turn = 0; turn < MAX_TURNS; turn++) {
    const r = await agentmodel.chat(ctx, messages, { tools: tools, post: opts.post, provider: opts.provider });
    if (!r.ok) return { ok: false, reason: r.reason, calls: calls };
    const m = r.message;
    const tc = Array.isArray(m.tool_calls) ? m.tool_calls : [];
    if (!tc.length) {
      const text = String(m.content || '').trim();
      if (!text) return { ok: false, reason: 'empty answer', calls: calls };
      return { ok: true, text: text, model: r.model, via: r.via, calls: calls };
    }
    messages.push({ role: 'assistant', content: m.content || null, tool_calls: tc });
    for (const c of tc) {
      const name = c && c.function ? String(c.function.name) : '';
      let args = {};
      try {
        args = c.function && c.function.arguments ? JSON.parse(c.function.arguments) : {};
      } catch {
        args = {};
      }
      const perm = permitted(skill, reg, name, may);
      let result;
      if (!perm.ok) {
        result = { denied: true, reason: perm.reason };
        calls.push({ tool: name, result: 'denied: ' + perm.reason });
      } else {
        try {
          if (reg[name].risk === 'switch') may.done = true;
          result = await reg[name].run(args);
          calls.push(
            Object.assign(
              { tool: name, result: 'ok' },
              result && result.line ? { line: result.line, ok: !!result.ok } : null,
            ),
          );
        } catch (e) {
          result = { error: String((e && e.message) || e).slice(0, 200) };
          calls.push({ tool: name, result: 'failed' });
        }
      }
      messages.push({ role: 'tool', tool_call_id: c.id || name, content: clip(result) });
    }
  }
  return { ok: false, reason: 'no final answer after ' + MAX_TURNS + ' turns', calls: calls };
}

export { MAX_TURNS, registry, permitted, toolDefs, runSkill };
