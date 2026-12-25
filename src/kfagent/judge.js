// Bounded-choice model judge (K1-K4) and shadow decision logger.
// Calls the local keysmith gateway (/v1/chat/completions or /v1/systemone) with strict timeouts
// and returns a bare choice string (or null on any timeout, error, or off-enum response).
import fs from 'fs';
import path from 'path';
import { refuseFetch } from '../spawnguard.js';
import { sanitizeText } from './journal.js';
import { isForbiddenButton, isSafeQuitButton } from './rules.js';

const ALLOWED_K2 = ['now', 'wait', 'notify'];
const ALLOWED_K3 = ['normal', 'anomaly'];
const ALLOWED_K4 = ['safe-confirm', 'sso', 'needs-person', 'unknown'];
const UNAVAILABLE_STATUSES = new Set([401, 403, 404, 502, 503, 504]);

function optionsFor(point, state) {
  state = state || {};
  if (point === 'K1') {
    const candidates = Array.isArray(state.candidates) ? state.candidates : [];
    const seen = new Set();
    const out = [];
    candidates.forEach(function (c) {
      if (!c || c.available === false || typeof c.name !== 'string' || !c.name) return;
      if (seen.has(c.name)) return;
      seen.add(c.name);
      out.push(c.name);
    });
    return out;
  }
  if (point === 'K2') return ALLOWED_K2.slice();
  if (point === 'K3') return ALLOWED_K3.slice();
  if (point === 'K4') return ALLOWED_K4.slice();
  return [];
}

function isOllayaModel(modelId) {
  const norm = String(modelId || '')
    .trim()
    .toLowerCase();
  return norm.startsWith('laya') || norm === 'clef' || norm.startsWith('clef:');
}

function parseResetMs(val) {
  if (typeof val === 'number' && Number.isFinite(val)) return val;
  if (typeof val === 'string' && val) {
    const ms = Date.parse(val);
    if (Number.isFinite(ms)) return ms;
  }
  return Infinity;
}

function numOrNull(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function buildQuestion(point, state, options) {
  state = state || {};
  const opts = Array.isArray(options) ? options : optionsFor(point, state);
  const optText = opts.join(', ');

  if (point === 'K1') {
    const nowMs = typeof state.nowMs === 'number' && Number.isFinite(state.nowMs) ? state.nowMs : Date.now();
    const candidates = Array.isArray(state.candidates) ? state.candidates : [];
    const parts = [];
    candidates.forEach(function (c) {
      if (!c || c.available === false || typeof c.name !== 'string' || !c.name) return;
      const cleanName = sanitizeText(c.name);
      const hr = numOrNull(c.headroom);
      const rMs = parseResetMs(c.resetsAt);
      const resetsInMin = Number.isFinite(rMs) ? Math.round((rMs - nowMs) / 60000) : 'unknown';
      parts.push(cleanName + '(headroom=' + (hr !== null ? hr : 'unknown') + ',resetsInMin=' + resetsInMin + ')');
    });
    return 'K1 choose next account [' + parts.join('; ') + ']. Options: ' + optText;
  }

  if (point === 'K2') {
    const busyCount = numOrNull(state.busyCount) ?? 0;
    const elapsedSec = Math.round((numOrNull(state.elapsedMs) ?? 0) / 1000);
    const turnWaitSec = Math.round((numOrNull(state.turnWaitMs) ?? 600000) / 1000);
    const blockedByInterval = Boolean(state.blockedByInterval);
    return (
      'K2 turn-edge action: busyCount=' +
      busyCount +
      ', elapsedSec=' +
      elapsedSec +
      ', turnWaitSec=' +
      turnWaitSec +
      ', blockedByInterval=' +
      blockedByInterval +
      '. Options: ' +
      optText
    );
  }

  if (point === 'K3') {
    const pct = numOrNull(state.pct);
    const prevPct = numOrNull(state.prevPct);
    const resetOccurred = Boolean(state.resetOccurred);
    const prevR = parseResetMs(state.prevResetsAt);
    const curR = parseResetMs(state.resetsAt);
    const resetShiftMin =
      Number.isFinite(prevR) && Number.isFinite(curR) ? Math.round((curR - prevR) / 60000) : 'unknown';
    return (
      'K3 usage reading check: pct=' +
      (pct !== null ? pct : 'unknown') +
      ', prevPct=' +
      (prevPct !== null ? prevPct : 'unknown') +
      ', resetOccurred=' +
      resetOccurred +
      ', resetShiftMin=' +
      resetShiftMin +
      '. Options: ' +
      optText
    );
  }

  if (point === 'K4') {
    const rawCtx = String(state.context || '');
    const context = rawCtx === 'quit' || rawCtx === 'login' ? rawCtx : 'other';
    const buttons = Array.isArray(state.buttons) ? state.buttons : [];
    const hasSafeQuit = buttons.some(isSafeQuitButton);
    const hasForbidden = buttons.some(isForbiddenButton);
    return (
      'K4 dialog action: context=' +
      context +
      ', hasSecureField=' +
      Boolean(state.hasSecureField) +
      ', hasPasswordField=' +
      Boolean(state.hasPasswordField) +
      ', isChallenge=' +
      Boolean(state.isChallenge) +
      ', isLoginScreen=' +
      Boolean(state.isLoginScreen) +
      ', hasSsoOption=' +
      Boolean(state.hasSsoOption) +
      ', hasSafeQuitButton=' +
      hasSafeQuit +
      ', hasForbiddenButton=' +
      hasForbidden +
      ', buttonCount=' +
      buttons.length +
      '. Options: ' +
      optText
    );
  }

  return String(point || '') + ' Options: ' + optText;
}

function extractChoiceFromValue(val) {
  if (typeof val === 'string') {
    // A model without structured output often puts the JSON in a code fence.
    const trimmed = val
      .trim()
      .replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, '$1')
      .trim();
    if (!trimmed) return null;
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        return extractChoiceFromValue(JSON.parse(trimmed));
      } catch {
        return trimmed;
      }
    }
    return trimmed;
  }
  if (val && typeof val === 'object' && !Array.isArray(val)) {
    const keys = ['choice', 'answer', 'decision', 'selected', 'option', 'value', 'label', 'result', 'output', 'text'];
    for (let i = 0; i < keys.length; i++) {
      const candidate = val[keys[i]];
      if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
    }
    if (val.message && typeof val.message.content === 'string') {
      return extractChoiceFromValue(val.message.content);
    }
  }
  return null;
}

function parseModelResponse(data, isSystemOne) {
  if (data === null || data === undefined) return null;
  if (typeof data === 'string') return extractChoiceFromValue(data);
  if (typeof data !== 'object') return null;

  if (!isSystemOne) {
    if (Array.isArray(data.choices) && data.choices.length > 0) {
      const fromChat = extractChoiceFromValue(data.choices[0]);
      if (fromChat) return fromChat;
    }
    return extractChoiceFromValue(data);
  }

  const direct = extractChoiceFromValue(data);
  if (direct) return direct;

  const listKeys = ['answers', 'decisions', 'results', 'choices'];
  for (let i = 0; i < listKeys.length; i++) {
    const arr = data[listKeys[i]];
    if (Array.isArray(arr) && arr.length > 0) {
      const extracted = extractChoiceFromValue(arr[0]);
      if (extracted) return extracted;
    }
  }
  return null;
}

function isTimeoutError(err) {
  if (!err) return false;
  if (err.name === 'TimeoutError' || err.name === 'AbortError' || err.code === 'ABORT_ERR') return true;
  const msg = String(err.message || err).toLowerCase();
  return msg.includes('timeout') || msg.includes('timed out') || msg.includes('aborted');
}

async function readJsonWithTimeout(res, timeoutMs) {
  let timer = null;
  const timeoutPromise = new Promise(function (_resolve, reject) {
    timer = setTimeout(function () {
      const err = new Error('judge timeout');
      err.name = 'TimeoutError';
      reject(err);
    }, timeoutMs);
  });
  try {
    const rawText = await Promise.race([
      typeof res.text === 'function'
        ? res.text()
        : typeof res.json === 'function'
          ? res.json().then(JSON.stringify)
          : Promise.resolve(''),
      timeoutPromise,
    ]);
    if (typeof rawText !== 'string' || !rawText.trim()) return null;
    try {
      return JSON.parse(rawText);
    } catch {
      return rawText.trim();
    }
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function judgeDetailed(point, state, opts) {
  opts = opts || {};
  const model = typeof opts.model === 'string' ? opts.model.trim() : '';
  const endpoint = typeof opts.endpoint === 'string' ? opts.endpoint.trim().replace(/\/+$/, '') : '';
  const timeoutMs = typeof opts.timeoutMs === 'number' && opts.timeoutMs > 0 ? opts.timeoutMs : 2000;
  const options = optionsFor(point, state);

  if (!model || !endpoint) {
    return {
      choice: null,
      rawChoice: null,
      ok: false,
      ms: 0,
      unavailable: true,
      timedOut: false,
      offEnum: false,
      reason: 'missing endpoint or model',
    };
  }
  if (!options.length) {
    return {
      choice: null,
      rawChoice: null,
      ok: true,
      ms: 0,
      unavailable: false,
      timedOut: false,
      offEnum: false,
      reason: 'no options',
    };
  }

  const isSystemOne = opts.arm === 'C' || opts.arm === 'D' || (!opts.arm && isOllayaModel(model));
  const url = endpoint + (isSystemOne ? '/v1/systemone' : '/v1/chat/completions');

  let fetchFn;
  if (typeof opts.fetch === 'function') {
    fetchFn = opts.fetch;
  } else if (process.env.KEYFLIP_TEST_OFFLINE === '1') {
    return {
      choice: null,
      rawChoice: null,
      ok: false,
      ms: 0,
      unavailable: true,
      timedOut: false,
      offEnum: false,
      reason: 'offline (KEYFLIP_TEST_OFFLINE)',
    };
  } else if (refuseFetch(false, url)) {
    return {
      choice: null,
      rawChoice: null,
      ok: false,
      ms: 0,
      unavailable: true,
      timedOut: false,
      offEnum: false,
      reason: 'test-offline',
    };
  } else if (typeof fetch === 'function') {
    fetchFn = fetch;
  } else {
    return {
      choice: null,
      rawChoice: null,
      ok: false,
      ms: 0,
      unavailable: true,
      timedOut: false,
      offEnum: false,
      reason: 'fetch unavailable',
    };
  }

  const questionText = buildQuestion(point, state, options);
  const body = isSystemOne
    ? {
        model: model,
        questions: [{ text: questionText, options: options }],
      }
    : {
        model: model,
        temperature: 0,
        messages: [
          {
            role: 'system',
            content: 'Choose exactly one allowed option and respond only with JSON {"choice":"<option>"}.',
          },
          { role: 'user', content: questionText },
        ],
        response_format: {
          type: 'json_schema',
          json_schema: {
            name: 'kfagent_' + String(point || '').toLowerCase(),
            strict: true,
            schema: {
              type: 'object',
              additionalProperties: false,
              properties: {
                choice: { type: 'string', enum: options },
              },
              required: ['choice'],
            },
          },
        },
      };

  const headers = { 'Content-Type': 'application/json' };
  const apiKey =
    typeof opts.apiKey === 'string' && opts.apiKey
      ? opts.apiKey
      : process.env.KEYFLIP_TEST_OFFLINE !== '1' && process.env.KEYSMITH_API_KEY
        ? process.env.KEYSMITH_API_KEY
        : '';
  if (apiKey) headers.Authorization = 'Bearer ' + apiKey;

  const t0 = Date.now();
  let timer = null;
  const timeoutPromise = new Promise(function (_resolve, reject) {
    timer = setTimeout(function () {
      const err = new Error('judge timeout after ' + timeoutMs + 'ms');
      err.name = 'TimeoutError';
      reject(err);
    }, timeoutMs);
  });

  let res;
  try {
    const signal =
      typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
        ? AbortSignal.timeout(timeoutMs)
        : undefined;
    res = await Promise.race([
      fetchFn(url, {
        method: 'POST',
        headers: headers,
        body: JSON.stringify(body),
        signal: signal,
      }),
      timeoutPromise,
    ]);
  } catch (err) {
    const ms = Math.max(0, Date.now() - t0);
    if (isTimeoutError(err)) {
      return {
        choice: null,
        rawChoice: null,
        ok: false,
        ms: ms,
        unavailable: false,
        timedOut: true,
        offEnum: false,
        reason: 'timeout',
      };
    }
    return {
      choice: null,
      rawChoice: null,
      ok: false,
      ms: ms,
      unavailable: true,
      timedOut: false,
      offEnum: false,
      reason: (err && err.code) || (err && err.message) || 'connection failed',
    };
  } finally {
    if (timer) clearTimeout(timer);
  }

  if (!res || !res.ok) {
    const ms = Math.max(0, Date.now() - t0);
    const status = res && typeof res.status === 'number' ? res.status : 0;
    return {
      choice: null,
      rawChoice: null,
      ok: false,
      ms: ms,
      unavailable: !status || UNAVAILABLE_STATUSES.has(status),
      timedOut: false,
      offEnum: false,
      reason: status ? 'HTTP ' + status : 'empty response',
    };
  }

  let parsed;
  try {
    const elapsed = Math.max(0, Date.now() - t0);
    const remaining = Math.max(1, timeoutMs - elapsed);
    parsed = await readJsonWithTimeout(res, remaining);
  } catch (err) {
    const ms = Math.max(0, Date.now() - t0);
    if (isTimeoutError(err)) {
      return {
        choice: null,
        rawChoice: null,
        ok: false,
        ms: ms,
        unavailable: false,
        timedOut: true,
        offEnum: false,
        reason: 'timeout',
      };
    }
    return {
      choice: null,
      rawChoice: null,
      ok: false,
      ms: ms,
      unavailable: false,
      timedOut: false,
      offEnum: true,
      reason: 'parse error',
    };
  }

  const ms = Math.max(0, Date.now() - t0);
  const rawChoice = parseModelResponse(parsed, isSystemOne);
  if (rawChoice && options.indexOf(rawChoice) !== -1) {
    return {
      choice: rawChoice,
      rawChoice: rawChoice,
      ok: true,
      ms: ms,
      unavailable: false,
      timedOut: false,
      offEnum: false,
      reason: null,
    };
  }

  return {
    choice: null,
    rawChoice: rawChoice,
    ok: false,
    ms: ms,
    unavailable: false,
    timedOut: false,
    offEnum: true,
    reason: 'off-enum',
  };
}

async function judge(point, state, opts) {
  try {
    const res = await judgeDetailed(point, state, opts);
    return res && typeof res.choice === 'string' ? res.choice : null;
  } catch {
    return null;
  }
}

function shadowPath(ctx) {
  return path.join(ctx.configDir, 'agent', 'shadow.jsonl');
}

function computeOutcome(entry) {
  if (entry.outcome) return entry.outcome;
  if (entry.choice === null || entry.choice === undefined || entry.choice === '') return 'fallback';
  if (entry.choice === entry.rule) return 'agree';
  if (entry.shadow === false && entry.source === 'model') return 'model-applied';
  if (entry.shadow === false && entry.source === 'rule') return 'boundary-blocked';
  return 'disagree';
}

function recordShadow(ctx, entry) {
  entry = entry || {};
  const home = ctx && ctx.home;
  const file = shadowPath(ctx);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });

  const cleanOrNull = function (v) {
    if (v === null || v === undefined || v === '') return null;
    return sanitizeText(v, home);
  };

  const rec = {
    at: entry.at !== undefined ? entry.at : new Date().toISOString(),
    point: cleanOrNull(entry.point),
    rule: cleanOrNull(entry.rule),
    modelId: cleanOrNull(entry.modelId),
    choice: cleanOrNull(entry.choice),
    applied: cleanOrNull(entry.applied),
    source: cleanOrNull(entry.source),
    shadow: entry.shadow !== undefined ? Boolean(entry.shadow) : true,
    ms: typeof entry.ms === 'number' && Number.isFinite(entry.ms) ? Math.max(0, Math.round(entry.ms)) : 0,
    provider: cleanOrNull(entry.provider), // the profile whose key was used (never the key)
    reason: cleanOrNull(entry.reason),
    outcome: sanitizeText(computeOutcome(entry), home),
  };

  fs.appendFileSync(file, JSON.stringify(rec) + '\n', { mode: 0o600 });
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(file, 0o600);
    } catch {
      /* best effort */
    }
  }
  return rec;
}

export { judge, judgeDetailed, recordShadow, shadowPath, optionsFor, buildQuestion, isOllayaModel, parseModelResponse };
