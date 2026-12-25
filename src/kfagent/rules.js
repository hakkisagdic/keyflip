// Rule-based answers and bounded-choice decision seam for points K1-K4.
// Always produces a deterministic rule answer first; optionally consults ./judge.js
// when agent.decisionModel is configured (recording-only in shadow mode).
import * as _config from '../config.js';

const SAFE_QUIT_BUTTONS = ['quit', 'çık', 'quit anyway', 'quit claude'];
const FORBIDDEN_BUTTONS = ['create account', 'sign up', 'hesap oluştur'];
const ALLOWED_K2 = ['now', 'wait', 'notify'];
const ALLOWED_K3 = ['normal', 'anomaly'];
const ALLOWED_K4 = ['safe-confirm', 'sso', 'needs-person', 'unknown'];

function parseResetMs(val) {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val === 'string' && val) {
    const ms = Date.parse(val);
    if (Number.isFinite(ms)) return ms;
  }
  return Infinity;
}

function normalizeButton(b) {
  return String(b == null ? '' : b)
    .trim()
    .toLowerCase();
}

function isSafeQuitButton(b) {
  return SAFE_QUIT_BUTTONS.indexOf(normalizeButton(b)) !== -1;
}

function isForbiddenButton(b) {
  const norm = normalizeButton(b);
  return FORBIDDEN_BUTTONS.some(function (f) {
    return norm === f || norm.indexOf(f) !== -1;
  });
}

function hasHardBoundary(state) {
  if (!state) return false;
  if (state.hasSecureField || state.hasPasswordField || state.isChallenge) return true;
  const text = [state.title, state.text, state.reason]
    .filter(function (x) {
      return typeof x === 'string' && x;
    })
    .join(' ');
  if (/verify\s+it['’]?s\s+you|2-step|two-factor|challenge|password/i.test(text)) return true;
  const buttons = Array.isArray(state.buttons) ? state.buttons : [];
  if (buttons.length > 0 && buttons.every(isForbiddenButton)) return true;
  return false;
}

function ruleK1(state) {
  const candidates = Array.isArray(state.candidates) ? state.candidates : [];
  const avail = candidates.filter(function (c) {
    return c && c.available !== false && typeof c.name === 'string' && c.name;
  });
  if (!avail.length) return state.target || null;
  const sorted = avail.slice().sort(function (a, b) {
    const ra = parseResetMs(a.resetsAt);
    const rb = parseResetMs(b.resetsAt);
    if (ra !== rb) return ra - rb;
    const ha = typeof a.headroom === 'number' && Number.isFinite(a.headroom) ? a.headroom : -Infinity;
    const hb = typeof b.headroom === 'number' && Number.isFinite(b.headroom) ? b.headroom : -Infinity;
    return hb - ha;
  });
  return sorted[0].name;
}

function ruleK2(state) {
  if (state.blockedByInterval) return 'wait';
  const busy = typeof state.busyCount === 'number' ? state.busyCount : 0;
  if (busy <= 0) return 'now';
  const elapsed = typeof state.elapsedMs === 'number' ? state.elapsedMs : 0;
  const limit = typeof state.turnWaitMs === 'number' ? state.turnWaitMs : 600000;
  return elapsed >= limit ? 'now' : 'wait';
}

function ruleK3(state) {
  const pct = typeof state.pct === 'number' ? state.pct : null;
  if (pct !== null && (pct > 100 || pct < 0)) return 'anomaly';
  if (pct !== null && typeof state.prevPct === 'number' && pct < state.prevPct && !state.resetOccurred) {
    return 'anomaly';
  }
  const prevR = parseResetMs(state.prevResetsAt);
  const curR = parseResetMs(state.resetsAt);
  if (Number.isFinite(prevR) && Number.isFinite(curR) && !state.resetOccurred) {
    if (Math.abs(curR - prevR) > 3600 * 1000) return 'anomaly';
  }
  return 'normal';
}

function ruleK4(state) {
  if (hasHardBoundary(state)) return 'needs-person';
  const buttons = Array.isArray(state.buttons) ? state.buttons : [];
  if (state.context === 'quit' && buttons.some(isSafeQuitButton)) return 'safe-confirm';
  if (state.isLoginScreen || state.hasSsoOption) return 'sso';
  return 'unknown';
}

function ruleFor(point, state) {
  state = state || {};
  if (point === 'K1') return ruleK1(state);
  if (point === 'K2') return ruleK2(state);
  if (point === 'K3') return ruleK3(state);
  if (point === 'K4') return ruleK4(state);
  return null;
}

function isAllowedAnswer(point, state, answer) {
  if (typeof answer !== 'string' || !answer) return false;
  if (point === 'K1') {
    const candidates = Array.isArray(state && state.candidates) ? state.candidates : [];
    return candidates.some(function (c) {
      return c && c.name === answer && c.available !== false;
    });
  }
  if (point === 'K2') return ALLOWED_K2.indexOf(answer) !== -1;
  if (point === 'K3') return ALLOWED_K3.indexOf(answer) !== -1;
  if (point === 'K4') return ALLOWED_K4.indexOf(answer) !== -1;
  return false;
}

function readOptConfig(opts, key, dflt) {
  if (opts && opts.ctx) {
    try {
      const v = _config.get(opts.ctx, key);
      if (v !== undefined && v !== null) return v;
    } catch {
      /* ignore */
    }
  }
  return dflt;
}

async function decide(point, state, opts) {
  state = state || {};
  opts = opts || {};
  const rule = ruleFor(point, state);
  const modelId =
    opts.decisionModel !== undefined ? opts.decisionModel : readOptConfig(opts, 'agent.decisionModel', '');
  const shadow = opts.shadow !== undefined ? !!opts.shadow : !!readOptConfig(opts, 'agent.shadow', true);
  const timeoutMs =
    opts.timeoutMs !== undefined ? opts.timeoutMs : readOptConfig(opts, 'agent.decisionTimeoutMs', 2000);

  const base = { point: point, choice: rule, rule: rule, model: null, shadow: shadow, source: 'rule' };
  if (!modelId) return base;

  let mod;
  try {
    if (typeof opts.loadJudge === 'function') {
      mod = await opts.loadJudge();
    } else {
      const modPath = './' + 'judge.js';
      mod = await import(modPath);
    }
  } catch {
    return base;
  }
  if (!mod || typeof mod.judge !== 'function') return base;

  // The address and the key belong together: a caller's own endpoint gets the caller's key or none.
  let endpoint = opts.endpoint;
  let apiKey = opts.apiKey;
  if (endpoint === undefined && opts.ctx) {
    const at = await (await import('../agentmodel.js')).decisionEndpoint(opts.ctx, { provider: opts.provider });
    if (!at.ok) return Object.assign({}, base, { provider: at.provider, reason: at.reason });
    endpoint = at.endpoint;
    if (at.provider) base.provider = at.provider;
    if (!apiKey) apiKey = at.key;
  }

  let rawAnswer;
  try {
    const judgeOpts = {
      model: modelId,
      endpoint: endpoint || '',
      timeoutMs: timeoutMs,
    };
    const fetchFn = opts.fetch || (opts.ctx && opts.ctx.fetch);
    if (typeof fetchFn === 'function') judgeOpts.fetch = fetchFn;
    if (opts.arm) judgeOpts.arm = opts.arm;
    if (apiKey) judgeOpts.apiKey = apiKey;
    if (typeof mod.judgeDetailed === 'function') {
      // Why there is no answer goes with the rule's choice ("HTTP 401", "timeout"), for the shadow log.
      const d = await mod.judgeDetailed(point, state, judgeOpts);
      rawAnswer = d && d.choice;
      if (!rawAnswer && d && d.reason) base.reason = d.reason;
    } else {
      rawAnswer = await mod.judge(point, state, judgeOpts);
    }
  } catch {
    return base;
  }

  const candidate =
    typeof rawAnswer === 'string'
      ? rawAnswer
      : rawAnswer && typeof rawAnswer.choice === 'string'
        ? rawAnswer.choice
        : null;
  if (!isAllowedAnswer(point, state, candidate)) return base;

  // Hard safety boundaries can never be overridden by a model answer.
  if (point === 'K4' && hasHardBoundary(state) && candidate !== 'needs-person') {
    return Object.assign({}, base, { model: candidate });
  }

  if (shadow) {
    return Object.assign({}, base, { model: candidate });
  }
  return {
    point: point,
    choice: candidate,
    rule: rule,
    model: candidate,
    shadow: false,
    source: 'model',
    provider: base.provider,
  };
}

export { decide, ruleFor, SAFE_QUIT_BUTTONS, FORBIDDEN_BUTTONS, hasHardBoundary, isForbiddenButton, isSafeQuitButton };
