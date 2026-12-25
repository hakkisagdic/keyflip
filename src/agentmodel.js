// The keyflip agent's own model, never a subscription login.
//
// The agent asks a chain of OpenAI-compatible endpoints, in order (config agent.models, default
// "keysmith,ollama,claude-api"), and uses the first one that answers:
//   keysmith    the provider profile agent.provider (default keysmith-agent): the keysmith gateway and a
//               keysmith key; the model is the alias agent.model (keysmith decides what the alias
//               points at, e.g. the free TokenRouter DeepSeek model once its key is in keysmith);
//   ollama      a local Ollama (agent.ollamaUrl, default http://127.0.0.1:11434/v1) with the model
//               agent.ollamaModel; off while that key is empty, so nothing is guessed or pulled;
//   claude-api  the provider profile agent.apiProvider (default claude-api) holding a Claude API key
//               (or a keysmith key for its claude-api sources), with the model agent.apiModel.
// A candidate holding a subscription OAuth token (sk-ant-oat…) is refused, whatever its name.
// No candidate answering is a normal state: the caller's deterministic work has already run, and the
// judgement step waits for the next tick.
import * as _config from './config.js';
import * as ledger from './ledger.js';
import * as keyfile from './keyfile.js';

const DEFAULT_ORDER = 'keysmith,ollama,claude-api';
const KNOWN = ['keysmith', 'ollama', 'claude-api'];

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

// A subscription (claude.ai) OAuth access or refresh token, bare or inside a JSON credential blob.
function isSubscriptionToken(key) {
  const k = String(key || '').trim();
  return /^sk-ant-o(?:at|rt)/i.test(k) || /sk-ant-o(?:at|rt)\d/i.test(k) || /claudeAiOauth/.test(k);
}

function v1(base) {
  let b = String(base).replace(/\/+$/, '');
  if (!/\/v1$/.test(b)) b += '/v1';
  return b;
}

// A provider-profile candidate: { ok, name, baseUrl, key, model } | { ok:false, name, reason }.
async function profileCandidate(ctx, name, profileName, model, hint, deps) {
  const provider = deps.provider || (await import('./provider.js'));
  const meta = provider.read(ctx, profileName);
  if (!meta || !meta.baseUrl)
    return { ok: false, name: name, reason: "no provider profile '" + profileName + "'" + hint };
  let key = null;
  if (meta.keyFileRef) {
    // The file ref wins over a stored key and is read now, for this call only (FAB-5439); a file
    // that fails its checks makes this candidate unusable, it never falls back to the stored key.
    try {
      key = keyfile.read(meta.keyFileRef);
    } catch (e) {
      return { ok: false, name: name, reason: errText(e) };
    }
  } else {
    try {
      key = ctx.store.getProfile(provider.keyStoreName(profileName));
    } catch {
      key = null;
    }
  }
  if (!key) return { ok: false, name: name, reason: "provider '" + profileName + "' holds no key" };
  if (isSubscriptionToken(key))
    return {
      ok: false,
      name: name,
      reason: "provider '" + profileName + "' holds a subscription OAuth token; the agent never uses one",
    };
  return {
    ok: true,
    name: name,
    baseUrl: v1(meta.baseUrl),
    key: key,
    model: String(model),
    provider: profileName,
  };
}

function originOf(url) {
  try {
    return new URL(String(url)).origin;
  } catch {
    return null;
  }
}

/**
 * Where the decision model (agent.decisionModel, K1-K4) is asked, and with whose key: { ok:true, endpoint, key,
 * provider } | { ok:false, provider, reason }. agent.decisionProvider names the provider profile, so the account
 * that pays is chosen there. Empty: agent.endpoint, with the key of agent.provider when that profile is at the same
 * address (a key goes to no other). Never a subscription token.
 */
async function decisionEndpoint(ctx, deps) {
  const chosen = String(cfg(ctx, 'agent.decisionProvider', ''));
  const name = chosen || String(cfg(ctx, 'agent.provider', 'keysmith-agent'));
  let c;
  try {
    c = await profileCandidate(ctx, 'decision', name, '', ' (agent.decisionProvider)', deps || {});
  } catch (e) {
    c = { ok: false, reason: errText(e) };
  }
  if (chosen) {
    if (!c.ok) return { ok: false, provider: name, reason: c.reason };
    return { ok: true, endpoint: c.baseUrl.replace(/\/v1$/, ''), key: c.key, provider: name };
  }
  const endpoint = String(cfg(ctx, 'agent.endpoint', 'http://127.0.0.1:8787'));
  const same = c.ok && originOf(c.baseUrl) !== null && originOf(c.baseUrl) === originOf(endpoint);
  return { ok: true, endpoint: endpoint, key: same ? c.key : null, provider: same ? name : null };
}

/** Every candidate in the configured order, each ready ({ok:true}) or with the reason it is not. */
async function candidates(ctx, deps) {
  deps = deps || {};
  const order = String(cfg(ctx, 'agent.models', DEFAULT_ORDER))
    .split(',')
    .map(function (s) {
      return s.trim();
    })
    .filter(function (s, i, a) {
      return s && a.indexOf(s) === i;
    });
  const out = [];
  for (const name of order) {
    if (KNOWN.indexOf(name) === -1) {
      out.push({ ok: false, name: name, reason: 'unknown model source (known: ' + KNOWN.join(', ') + ')' });
      continue;
    }
    try {
      if (name === 'keysmith') {
        const prof = String(cfg(ctx, 'agent.provider', 'keysmith-agent'));
        out.push(
          await profileCandidate(
            ctx,
            name,
            prof,
            cfg(ctx, 'agent.model', 'cheap'),
            ' — add one with a keysmith key scoped to the agent alias: keyflip provider add ' +
              prof +
              ' --base-url http://127.0.0.1:8787 --key-file - (or set agent.provider)',
            deps,
          ),
        );
      } else if (name === 'ollama') {
        const model = String(cfg(ctx, 'agent.ollamaModel', ''));
        if (!model) out.push({ ok: false, name: name, reason: 'agent.ollamaModel is not set' });
        else
          out.push({
            ok: true,
            name: name,
            baseUrl: v1(cfg(ctx, 'agent.ollamaUrl', 'http://127.0.0.1:11434/v1')),
            key: null,
            model: model,
            provider: 'ollama',
            local: true,
          });
      } else {
        const prof = String(cfg(ctx, 'agent.apiProvider', 'claude-api'));
        out.push(
          await profileCandidate(
            ctx,
            name,
            prof,
            cfg(ctx, 'agent.apiModel', 'claude-haiku-5-5'),
            ' (keyflip provider add ' + prof + ' --base-url https://api.anthropic.com --key-file -)',
            deps,
          ),
        );
      }
    } catch (e) {
      out.push({ ok: false, name: name, reason: errText(e) });
    }
  }
  return out;
}

/**
 * One chat turn on the first candidate that answers. messages: OpenAI chat messages; opts.tools:
 * OpenAI tool definitions. Returns { ok:true, message, model, via, provider } (via: the source's name in
 * agent.models; provider: the profile whose key paid) or { ok:false, reason, tried }.
 * Never throws.
 */
async function chat(ctx, messages, opts) {
  opts = opts || {};
  const tried = [];
  let list;
  try {
    list = await candidates(ctx, opts);
  } catch (e) {
    return { ok: false, reason: errText(e), tried: tried };
  }
  const post = opts.post || (await import('./llm.js')).postJson;
  for (const c of list) {
    if (!c.ok) {
      tried.push({ name: c.name, reason: c.reason });
      continue;
    }
    const body = { model: c.model, messages: messages };
    if (opts.tools && opts.tools.length) body.tools = opts.tools;
    if (c.local) body.reasoning_effort = 'none';
    const headers = {};
    if (c.key) headers.authorization = 'Bearer ' + c.key;
    try {
      const res = await post(
        c.baseUrl + '/chat/completions',
        body,
        headers,
        opts.timeoutMs || (c.local ? 300000 : 60000),
      );
      const choice = res && Array.isArray(res.choices) ? res.choices[0] : null;
      const message = choice && choice.message ? choice.message : null;
      if (!message || (!message.content && !(message.tool_calls && message.tool_calls.length))) {
        tried.push({ name: c.name, reason: 'empty answer' });
        continue;
      }
      return { ok: true, message: message, model: c.model, via: c.name, provider: c.provider || null, tried: tried };
    } catch (e) {
      tried.push({ name: c.name, reason: ledger.scrub(errText(e), null, 200) });
    }
  }
  return {
    ok: false,
    reason: tried.length
      ? tried
          .map(function (t) {
            return t.name + ': ' + t.reason;
          })
          .join('; ')
      : 'no model source configured (agent.models)',
    tried: tried,
  };
}

/** instruction + text -> { ok, text, model, via } | { ok:false, reason }. Never throws. */
async function complete(ctx, instruction, text, opts) {
  const r = await chat(
    ctx,
    [
      { role: 'system', content: String(instruction) },
      { role: 'user', content: String(text || '') },
    ],
    opts,
  );
  if (!r.ok) return r;
  const t = String(r.message.content || '').trim();
  if (!t) return { ok: false, reason: r.via + ': empty answer', tried: r.tried };
  return { ok: true, text: t, model: r.model, via: r.via, provider: r.provider };
}

export { DEFAULT_ORDER, KNOWN, isSubscriptionToken, candidates, decisionEndpoint, chat, complete };
