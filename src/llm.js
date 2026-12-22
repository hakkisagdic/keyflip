// The headless-LLM seam used by distill / dream / recall --answer: send an instruction plus a
// (possibly huge) body of text, get the model's prose back.
//
// Two things live here, and the second is the reason this module exists at all:
//
//  1. `claude -p` — shells the Claude Code CLI. Zero-dep, uses whatever account the machine is on,
//     and it WORKS, but every call is billed against that subscription. Dreaming over 40 old
//     transcripts is a background chore; paying Max-plan quota for it is the wrong trade.
//  2. A provider layer — the same call routed to Ollama (local, free) or any OpenAI-compatible
//     endpoint (a gateway on an API key). Selected by config, so `keyflip dream --apply` spends
//     what the user chose, and `keyflip llm` says which that is before the first call.
//
// SECURITY: an endpoint key is NEVER stored by keyflip. `llm.key_env` holds the NAME of an
// environment variable, and the value is read from the process environment at call time only. It
// never appears in a return value, a log line, the state repo, or an error message — the keyflip
// state directory is a git repo, and a committed key is a leaked key.
// `llm.key_file` (FAB-5439) holds the PATH of a 0600 file instead: the key is read from it at
// every request (src/keyfile.js checks the opened file first) and kept nowhere. It wins over
// `llm.key_env` when both are set.
import { run } from './exec.js';
import * as keyfile from './keyfile.js';
import http from 'http';
import https from 'https';
import * as config from './config.js';

// The one instruction distill (CLI, MCP) and dream send. Four rules exist because unattended
// summaries once presented a reviewed diff as the session's own work and invented details. The
// language rule comes first on purpose: a Turkish session was once summarised in English when it was
// the last clause of a long instruction.
const DISTILL_INSTRUCTION =
  'Write the whole summary in the language the user wrote in during the session ' +
  '(a Turkish session gets a Turkish summary), whatever language the code, tool output or this instruction is in. ' +
  'Summarize this past coding-assistant conversation (a JSONL transcript) into a durable "keepsake" memory. ' +
  'Rules: (1) The first line is "Task and outcome:" in one line, even if the session did almost nothing. ' +
  'Then terse markdown bullets under: Goal, Decisions, Built/Changed, Gotchas/Learnings, Open TODOs. ' +
  '(2) Only list as Built/Changed what the assistant itself did in this session; a diff under review, a ticket or a pasted document is input, never work done. ' +
  '(3) Write no number, path, date, commit or name that is not in the transcript. ' +
  '(4) Be specific; skip trivia; no preamble.';

// Every provider keyflip can route a completion through. `cost` is what the CLI prints BEFORE the
// first call, because "which quota is this burning" is the question a background job must answer.
const PROVIDERS = {
  claude: {
    label: 'claude -p',
    cost: "spends the ACTIVE Claude account's quota",
    needsKey: false,
    model: '', // the CLI's own default model
    baseUrl: '',
  },
  ollama: {
    label: 'ollama',
    cost: 'runs locally — no subscription quota, nothing leaves the machine',
    needsKey: false,
    model: 'qwen2.5:7b-instruct',
    baseUrl: 'http://127.0.0.1:11434/v1',
  },
  openai: {
    label: 'openai-compatible',
    cost: 'spends the ENDPOINT account (keyflip stores only the env var NAME or the key file PATH, never the key)',
    needsKey: true,
    model: '',
    baseUrl: '',
  },
};

// Resolve the provider to use. Precedence: explicit opt > KEYFLIP_LLM_* env > config.json — so a
// cron job or a one-off shell can reroute without editing shared state.
function resolve(ctx, opts) {
  opts = opts || {};
  const env = opts.env || process.env;
  const get = function (key, fallback) {
    if (opts[key] !== undefined && opts[key] !== null && opts[key] !== '') return String(opts[key]);
    return (
      env['KEYFLIP_LLM_' + key.toUpperCase()] ||
      (ctx && ctx.configDir ? String(config.get(ctx, 'llm.' + key) || '') : '') ||
      fallback ||
      ''
    );
  };
  let provider = (
    opts.provider ||
    env.KEYFLIP_LLM_PROVIDER ||
    (ctx && ctx.configDir ? String(config.get(ctx, 'llm.provider') || '') : '') ||
    'claude'
  ).toLowerCase();
  if (!PROVIDERS[provider]) provider = 'claude'; // an unknown/typo provider must not break a command
  const meta = PROVIDERS[provider];
  const model = get('model', meta.model);
  const baseUrl = get('base_url', meta.baseUrl);
  const keyEnv = get('key_env', '');
  const keyFile = get('key_file', '');
  return {
    provider: provider,
    model: model,
    baseUrl: baseUrl,
    keyEnv: keyEnv,
    // A PATH, never the key: the file is read at request time only.
    keyFile: keyFile,
    needsKey: meta.needsKey,
    label: meta.label,
    cost: meta.cost,
    // The CLI prints this instead of guessing from the provider name alone.
    display:
      provider +
      (model ? ' ' + model : '') +
      (baseUrl ? ' @ ' + baseUrl.replace(/^https?:\/\//, '').replace(/\/+$/, '') : ''),
  };
}

// Is the key present? Presence only — the value is never read into a return value. A key file is
// opened and checked, never read.
function hasKey(p, env) {
  if (!p.needsKey) return true;
  if (p.keyFile) return keyfile.check(p.keyFile).ok;
  if (!p.keyEnv) return false;
  return !!(env || process.env)[p.keyEnv];
}

// A config-level verdict, without touching the network: is this provider even usable as configured?
// Returns {ok:true} or {ok:false, reason, fix} so callers can `fail()` with an actionable line.
function availability(ctx, opts) {
  const p = resolve(ctx, opts);
  if (p.provider === 'claude') return { ok: true, provider: p };
  if (!p.baseUrl)
    return {
      ok: false,
      provider: p,
      reason: 'no-base-url',
      fix: 'keyflip llm set --base-url https://gateway.example.com/v1 (or --provider ollama for the local default)',
    };
  if (p.needsKey && p.keyFile) {
    const c = keyfile.check(p.keyFile);
    if (!c.ok)
      return {
        ok: false,
        provider: p,
        reason: 'key-file-unusable',
        fix: c.message + ' — fix the file, or `keyflip config unset llm.key_file`',
      };
    return { ok: true, provider: p };
  }
  if (p.needsKey && !p.keyEnv)
    return {
      ok: false,
      provider: p,
      reason: 'no-key-env',
      fix: 'keyflip llm set --key-env MY_KEY_NAME or --key-file ~/path/to/0600-file — keyflip stores the NAME or PATH, never the key',
    };
  if (p.needsKey && !hasKey(p, opts && opts.env))
    return {
      ok: false,
      provider: p,
      reason: 'key-env-unset',
      fix: 'export ' + p.keyEnv + '=<the key> (keyflip never stores it)',
    };
  return { ok: true, provider: p };
}

// Claude Code on PATH (or, for an HTTP provider, "usable as configured"). Sync, no network.
// `ctx` may be omitted — then this is exactly the pre-provider question, "is `claude` installed?",
// so an old call site keeps its meaning instead of silently guessing a provider.
function available(ctx, opts) {
  opts = opts || {};
  // A bare function argument is the LEGACY shape — available(runner) — so an old call site keeps
  // its meaning instead of being mistaken for a ctx (which would make the runner never run).
  const runner = typeof ctx === 'function' ? ctx : typeof opts.run === 'function' ? opts.run : undefined;
  const c = ctx && typeof ctx === 'object' ? ctx : undefined;
  const a = availability(c && c.configDir ? c : undefined, opts);
  if (!a.ok) return false;
  if (a.provider.provider === 'claude') return claudeInstalled(runner);
  return true;
}

function claudeInstalled(runner) {
  const r = runner || run;
  try {
    // Windows resolves a global npm bin through a `claude.cmd` shim, and Node refuses to spawn a
    // `.cmd` without a shell (CVE-2024-27980), so go through cmd — which also applies PATHEXT.
    if (process.platform === 'win32') {
      const w = r('cmd', ['/c', 'claude', '--version']);
      if (w && w.code === 0) return true;
    }
    const v = r('claude', ['--version']);
    return !!(v && v.code === 0);
  } catch (e) {
    return false;
  }
}

// Zero-dep JSON POST, with the ONE place an endpoint key is ever read. Injectable `post` for tests.
function postJson(url, body, headers, timeoutMs) {
  return new Promise(function (resolve_, reject) {
    let u;
    try {
      u = new URL(url);
    } catch (e) {
      return reject(new Error('bad llm URL: ' + url));
    }
    const lib = u.protocol === 'https:' ? https : http;
    const payload = JSON.stringify(body);
    const hdrs = Object.assign(
      { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) },
      headers || {},
    );
    const req = lib.request(
      {
        hostname: u.hostname,
        port: u.port || (u.protocol === 'https:' ? 443 : 80),
        path: u.pathname + (u.search || ''),
        method: 'POST',
        headers: hdrs,
        timeout: timeoutMs || 120000,
      },
      function (res) {
        let b = '';
        res.on('data', function (d) {
          b += d;
          if (b.length > 64 * 1024 * 1024) req.destroy(new Error('llm response too large'));
        });
        res.on('end', function () {
          if (res.statusCode >= 300) {
            // Never echo a server body blindly past a truncation: it can quote the request back,
            // and the request carries the Authorization header.
            return reject(new Error('http ' + res.statusCode + ' from the llm endpoint'));
          }
          try {
            resolve_(JSON.parse(b));
          } catch (e) {
            reject(new Error('llm endpoint returned invalid JSON'));
          }
        });
      },
    );
    req.on('timeout', function () {
      // Phrased so the `error` handler below wraps it once, not twice.
      req.destroy(new Error('timed out after ' + (timeoutMs || 120000) + 'ms'));
    });
    req.on('error', function (e) {
      reject(new Error('llm endpoint unreachable (' + ((e && e.message) || 'error') + ')'));
    });
    req.end(payload);
  });
}

// Pull the prose out of the shapes in the wild: OpenAI chat completions, OpenAI legacy text, and
// Ollama's native /api/generate (which Ollama also returns under /v1 when asked natively).
function extractText(res) {
  if (!res || typeof res !== 'object') return null;
  const choice = Array.isArray(res.choices) ? res.choices[0] : null;
  if (choice) {
    if (choice.message && typeof choice.message.content === 'string') return choice.message.content;
    if (typeof choice.text === 'string') return choice.text;
  }
  if (typeof res.response === 'string') return res.response;
  if (res.message && typeof res.message.content === 'string') return res.message.content;
  return null;
}

async function httpComplete(p, instruction, text, opts) {
  const post = opts.post || postJson;
  const base = String(p.baseUrl).replace(/\/+$/, '');
  const url = /\/(chat\/completions|completions|generate)$/.test(base)
    ? base
    : base + (p.provider === 'ollama' && /\/api$/.test(base) ? '/generate' : '/chat/completions');
  const headers = {};
  if (p.needsKey && p.keyFile) {
    // Read now, for this request only: a file the owner rotated is picked up by the next call, and
    // a file that stopped passing the checks refuses the call instead of falling back to another key.
    try {
      headers.authorization = 'Bearer ' + keyfile.read(p.keyFile);
    } catch (e) {
      return {
        ok: false,
        reason: 'key-file-unusable',
        detail: String((e && e.message) || e).slice(0, 300),
        provider: p.provider,
        model: p.model,
      };
    }
  } else if (p.needsKey && p.keyEnv) {
    const v = (opts.env || process.env)[p.keyEnv];
    if (v) headers.authorization = 'Bearer ' + v;
  }
  // OpenAI-style messages; the instruction leads as the system turn so the body is never mistaken
  // for the task. The transcript goes in the user turn, exactly as it went on claude's stdin.
  const body = p.model
    ? {
        model: p.model,
        messages: [
          { role: 'system', content: instruction },
          { role: 'user', content: String(text || '') },
        ],
      }
    : {
        messages: [
          { role: 'system', content: instruction },
          { role: 'user', content: String(text || '') },
        ],
      };
  // A local model's thinking tokens are wasted on a summary chore (and minutes slower on a shared
  // GPU): Ollama's OpenAI endpoint switches them off with reasoning_effort. Local runs are slow, so
  // the default wait is 15 minutes there; a remote endpoint keeps 2.
  const local = p.provider === 'ollama';
  if (local && /\/chat\/completions$/.test(url)) body.reasoning_effort = 'none';
  try {
    const res = await post(url, body, headers, opts.timeoutMs || (local ? 900000 : 120000));
    const out = String(extractText(res) || '').trim();
    if (!out) return { ok: false, reason: 'empty-output', provider: p.provider, model: p.model };
    return { ok: true, text: out, provider: p.provider, model: p.model, endpoint: url };
  } catch (e) {
    return {
      ok: false,
      reason: 'endpoint-failed',
      detail: String((e && e.message) || e).slice(0, 200),
      provider: p.provider,
      model: p.model,
    };
  }
}

// THE entry point every background/chore caller should use: route through the configured provider
// and always say which one ran. Returns {ok, text, provider, model, cost} or {ok:false, reason, fix}.
async function complete(ctx, instruction, text, opts) {
  opts = opts || {};
  const a = availability(ctx, opts);
  if (!a.ok) return { ok: false, reason: a.reason, fix: a.fix, provider: a.provider.provider };
  const p = a.provider;
  if (p.provider === 'claude') {
    const r = summarize(instruction, text, {
      run: opts.run,
      model: opts.model || p.model || undefined,
      skipCheck: !!opts.skipCheck,
      timeoutMs: opts.timeoutMs,
    });
    return {
      ok: r.ok,
      text: r.text,
      reason: r.reason,
      detail: r.detail,
      provider: 'claude',
      model: p.model,
      cost: p.cost,
    };
  }
  const r = await httpComplete(p, instruction, text, opts);
  return Object.assign({}, r, { cost: p.cost });
}

// Summarize `text` with `instruction` through the Claude Code CLI. Returns { ok:true, text } or
// { ok:false, reason }. NOTE: this spends the ACTIVE account's quota — callers must make that
// explicit and get consent. Runner is injectable for tests. The instruction is a non-secret
// positional arg; the (possibly huge) transcript goes on stdin so it never hits argv limits.
function summarize(instruction, text, opts) {
  opts = opts || {};
  const runner = opts.run || run;
  if (!opts.skipCheck && !claudeInstalled(runner)) return { ok: false, reason: 'claude-not-installed' };
  const args = ['-p', String(instruction)];
  if (opts.model) args.push('--model', String(opts.model));
  const r = runner('claude', args, String(text || ''), { timeoutMs: opts.timeoutMs || 180000 });
  if (!r || r.code !== 0) return { ok: false, reason: 'claude-failed', detail: r && r.stderr };
  const out = String(r.stdout || '').trim();
  if (!out) return { ok: false, reason: 'empty-output' };
  return { ok: true, text: out };
}

export {
  DISTILL_INSTRUCTION,
  PROVIDERS,
  resolve,
  availability,
  available,
  summarize,
  complete,
  postJson,
  extractText,
  claudeInstalled,
};
