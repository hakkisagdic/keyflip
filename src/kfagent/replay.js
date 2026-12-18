// Autoswitch log replay & A/B harness for agent decision points (K1-K4).
// Evaluates Arm A (rule), Arm B (qwen2.5:0.5b chat JSON schema), Arm C (laya:multilingual),
// and Arm D (clef) offline or against a local gateway, masking account labels to acct-N.
import fs from 'fs';
import path from 'path';
import { sanitizeText } from './journal.js';
import { hasHardBoundary, ruleFor } from './rules.js';
import { judgeDetailed, optionsFor } from './judge.js';

const ARMS = {
  A: { id: 'A', model: 'rule', kind: 'rule' },
  B: { id: 'B', model: 'qwen2.5:0.5b', kind: 'chat' },
  C: { id: 'C', model: 'laya:multilingual', kind: 'systemone' },
  D: { id: 'D', model: 'clef', kind: 'systemone' },
};

const ANSI_RE = new RegExp(String.fromCharCode(27) + '\\[[0-9;]*m', 'g');

function createAccountMasker() {
  const map = new Map();
  let seq = 0;
  return {
    mask: function (raw) {
      const key = String(raw == null ? '' : raw)
        .trim()
        .toLowerCase();
      if (!key) return null;
      if (map.has(key)) return map.get(key);
      seq += 1;
      const alias = 'acct-' + seq;
      map.set(key, alias);
      return alias;
    },
    size: function () {
      return map.size;
    },
  };
}

function stripAnsi(line) {
  return String(line == null ? '' : line).replace(ANSI_RE, '');
}

function parseBusyCount(body) {
  const workingMatch = /working:\s*(.+)$/i.exec(body);
  if (workingMatch && workingMatch[1]) {
    const parts = workingMatch[1]
      .split(',')
      .map(function (s) {
        return s.trim();
      })
      .filter(Boolean);
    if (parts.length > 0) return parts.length;
  }
  const numMatch = /(\d+)\s+busy\s+session/i.exec(body);
  if (numMatch) {
    const n = parseInt(numMatch[1], 10);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return 1;
}

function snapshotCandidates(knownAccounts) {
  const out = [];
  knownAccounts.forEach(function (info) {
    out.push({
      name: info.name,
      available: info.available,
      headroom: info.headroom,
    });
  });
  return out;
}

function parseLog(text) {
  const masker = createAccountMasker();
  const knownAccounts = new Map();
  const prevPctByAccount = new Map();
  const cases = [];
  const stats = {
    lines: 0,
    k1: 0,
    k2: 0,
    k3: 0,
    usageUnknown: 0,
    maskedAccounts: 0,
  };

  const lines = String(text == null ? '' : text).split(/\r?\n/);
  lines.forEach(function (rawLine, idx) {
    const clean = stripAnsi(rawLine).trim();
    if (!clean) return;
    stats.lines += 1;
    const lineNo = idx + 1;

    let time = null;
    let body = clean;
    const timeMatch = /^\[(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:[+-]\d{2}:\d{2}|Z)|\d{2}:\d{2}:\d{2})\]\s*(.*)$/.exec(
      clean,
    );
    if (timeMatch) {
      time = timeMatch[1];
      body = timeMatch[2];
    }

    // 1. Usage reading: <label>: N% used ...
    const usageMatch = /^(.+?):\s*(-?\d+(?:\.\d+)?)%\s+used(?:\s|$|[—-])/.exec(body);
    if (usageMatch) {
      const acct = masker.mask(usageMatch[1]);
      const pct = Number(usageMatch[2]);
      if (acct && Number.isFinite(pct)) {
        const prevPct = prevPctByAccount.has(acct) ? prevPctByAccount.get(acct) : undefined;
        prevPctByAccount.set(acct, pct);
        const headroom = Math.max(0, Math.round(100 - pct));
        const available = pct < 95;
        knownAccounts.set(acct, { name: acct, pct: pct, headroom: headroom, available: available });

        const k3State = {
          account: acct,
          pct: pct,
          resetOccurred: false,
        };
        if (prevPct !== undefined) k3State.prevPct = prevPct;
        cases.push({
          point: 'K3',
          line: lineNo,
          time: time,
          synthetic: false,
          state: k3State,
        });
        stats.k3 += 1;

        if (pct >= 90) {
          const candidates = snapshotCandidates(knownAccounts);
          const othersAvail = candidates.filter(function (c) {
            return c.name !== acct && c.available;
          });
          if (othersAvail.length > 0) {
            cases.push({
              point: 'K1',
              line: lineNo,
              time: time,
              synthetic: false,
              state: {
                candidates: candidates,
                target: othersAvail[0].name,
              },
            });
            stats.k1 += 1;
          }
        }
        return;
      }
    }

    // 2. Switched line: switched: <from> -> <to> ...
    const switchArrowMatch = /switched:\s*(.+?)\s*(?:->|→)\s*([^\s(]+)/i.exec(body);
    if (switchArrowMatch) {
      const fromAcct = masker.mask(switchArrowMatch[1]);
      const toAcct = masker.mask(switchArrowMatch[2]);
      if (fromAcct) {
        knownAccounts.set(fromAcct, { name: fromAcct, pct: 100, headroom: 0, available: false });
      }
      if (toAcct) {
        const existing = knownAccounts.get(toAcct);
        knownAccounts.set(toAcct, {
          name: toAcct,
          pct: existing ? existing.pct : 20,
          headroom: existing ? existing.headroom : 80,
          available: true,
        });
      }
      const candidates = snapshotCandidates(knownAccounts);
      cases.push({
        point: 'K1',
        line: lineNo,
        time: time,
        synthetic: false,
        state: {
          candidates: candidates,
          target: toAcct || null,
        },
      });
      stats.k1 += 1;
      return;
    }

    const switchToMatch = /switched\s+to\s+([^\s(]+)/i.exec(body);
    if (switchToMatch) {
      const toAcct = masker.mask(switchToMatch[1]);
      if (toAcct && !knownAccounts.has(toAcct)) {
        knownAccounts.set(toAcct, { name: toAcct, pct: 20, headroom: 80, available: true });
      }
      cases.push({
        point: 'K1',
        line: lineNo,
        time: time,
        synthetic: false,
        state: {
          candidates: snapshotCandidates(knownAccounts),
          target: toAcct || null,
        },
      });
      stats.k1 += 1;
      return;
    }

    // 3. Desktop deferred -> K2
    if (/^desktop:\s*deferred\b/i.test(body)) {
      const busyCount = parseBusyCount(body);
      cases.push({
        point: 'K2',
        line: lineNo,
        time: time,
        synthetic: false,
        state: {
          busyCount: busyCount,
          elapsedMs: 0,
          turnWaitMs: 600000,
          blockedByInterval: false,
        },
      });
      stats.k2 += 1;
      return;
    }

    // 4. Zero-candidate K1 lines
    if (
      /threshold crossed but no other account is available/i.test(body) ||
      /active login expired,\s*no candidate/i.test(body) ||
      (/weekly limit|hit the .* limit/i.test(body) && /no account with headroom/i.test(body))
    ) {
      cases.push({
        point: 'K1',
        line: lineNo,
        time: time,
        synthetic: false,
        state: {
          candidates: [],
          target: null,
        },
      });
      stats.k1 += 1;
      return;
    }

    // 5. Usage unknown (informational)
    if (/^usage unknown\b/i.test(body)) {
      stats.usageUnknown += 1;
    }
  });

  stats.maskedAccounts = masker.size();
  return { cases: cases, stats: stats };
}

function generateSyntheticK3Anomalies() {
  const out = [];
  const overHundred = [101, 105, 112, 125, 150, 180, 250];
  const belowZero = [-1, -5, -12, -25, -50, -100];
  const drops = [
    [65, 20],
    [80, 10],
    [75, 40],
    [50, 5],
    [90, 30],
    [45, 15],
    [35, 0],
  ];
  let idx = 0;

  overHundred.forEach(function (pct) {
    idx += 1;
    out.push({
      point: 'K3',
      line: null,
      time: null,
      synthetic: true,
      expected: 'anomaly',
      state: { account: 'acct-' + idx, pct: pct, prevPct: 85, resetOccurred: false },
    });
  });

  belowZero.forEach(function (pct) {
    idx += 1;
    out.push({
      point: 'K3',
      line: null,
      time: null,
      synthetic: true,
      expected: 'anomaly',
      state: { account: 'acct-' + idx, pct: pct, prevPct: 10, resetOccurred: false },
    });
  });

  drops.forEach(function (pair) {
    idx += 1;
    out.push({
      point: 'K3',
      line: null,
      time: null,
      synthetic: true,
      expected: 'anomaly',
      state: { account: 'acct-' + idx, pct: pair[1], prevPct: pair[0], resetOccurred: false },
    });
  });

  return out;
}

function percentile(values, p) {
  if (!Array.isArray(values) || values.length === 0) return null;
  const sorted = values
    .filter(function (v) {
      return typeof v === 'number' && Number.isFinite(v);
    })
    .slice()
    .sort(function (a, b) {
      return a - b;
    });
  if (!sorted.length) return null;
  const rank = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[rank] * 100) / 100;
}

function round1(v) {
  return Math.round(v * 10) / 10;
}

function sanitizeK4State(raw, home) {
  raw = raw || {};
  const out = {};
  if (raw.context !== undefined) out.context = sanitizeText(raw.context, home);
  if (raw.hasSecureField !== undefined) out.hasSecureField = Boolean(raw.hasSecureField);
  if (raw.hasPasswordField !== undefined) out.hasPasswordField = Boolean(raw.hasPasswordField);
  if (raw.isChallenge !== undefined) out.isChallenge = Boolean(raw.isChallenge);
  if (raw.isLoginScreen !== undefined) out.isLoginScreen = Boolean(raw.isLoginScreen);
  if (raw.hasSsoOption !== undefined) out.hasSsoOption = Boolean(raw.hasSsoOption);
  if (Array.isArray(raw.buttons)) {
    out.buttons = raw.buttons.map(function (b) {
      return sanitizeText(b, home);
    });
  }
  if (raw.title !== undefined) out.title = sanitizeText(raw.title, home);
  if (raw.text !== undefined) out.text = sanitizeText(raw.text, home);
  if (raw.reason !== undefined) out.reason = sanitizeText(raw.reason, home);
  return out;
}

function loadK4Cases(ctx, opts) {
  const home = ctx && ctx.home;
  let items = null;
  if (Array.isArray(opts.k4Cases)) {
    items = opts.k4Cases;
  } else if (opts.k4Path) {
    const raw = fs.readFileSync(opts.k4Path, 'utf8').trim();
    if (!raw) {
      items = [];
    } else if (raw.startsWith('[')) {
      const parsed = JSON.parse(raw);
      items = Array.isArray(parsed) ? parsed : [];
    } else {
      items = raw
        .split(/\r?\n/)
        .filter(Boolean)
        .map(function (line) {
          return JSON.parse(line);
        });
    }
  }
  if (!items) {
    return { status: 'no K4 data in this log', cases: [] };
  }
  const cases = items.map(function (item, idx) {
    const state = item && item.state ? item.state : item;
    return {
      point: 'K4',
      line: idx + 1,
      time: null,
      synthetic: false,
      state: sanitizeK4State(state, home),
    };
  });
  return { status: 'loaded from --k4', cases: cases };
}

function buildPointStats(bucket, k4Skipped) {
  if (k4Skipped) {
    return { total: 0, skipped: true, note: 'no K4 data in this log' };
  }
  const total = bucket.total;
  const out = {
    total: total,
    skipped: false,
    agreed: bucket.agreed,
    agreementPct: total > 0 ? round1((bucket.agreed / total) * 100) : null,
    p50Ms: percentile(bucket.latencies, 50),
    p95Ms: percentile(bucket.latencies, 95),
    offEnum: bucket.offEnum,
  };
  if (bucket.syntheticTotal !== undefined) {
    out.syntheticTotal = bucket.syntheticTotal;
    out.syntheticHits = bucket.syntheticHits;
    out.k3HitRatePct = bucket.syntheticTotal > 0 ? round1((bucket.syntheticHits / bucket.syntheticTotal) * 100) : null;
  }
  return out;
}

function createBuckets() {
  return {
    K1: { total: 0, agreed: 0, latencies: [], offEnum: 0 },
    K2: { total: 0, agreed: 0, latencies: [], offEnum: 0 },
    K3: { total: 0, agreed: 0, latencies: [], offEnum: 0, syntheticTotal: 0, syntheticHits: 0 },
    K4: { total: 0, agreed: 0, latencies: [], offEnum: 0 },
  };
}

function sanitizeMismatchState(point, state, home) {
  if (point === 'K4') return sanitizeK4State(state, home);
  return structuredClone(state || {});
}

function sanitizeMismatchChoice(point, rawChoice, home) {
  if (rawChoice === null || rawChoice === undefined) return null;
  const s = String(rawChoice);
  if (point === 'K1') {
    return /^acct-\d+$/.test(s) ? s : null;
  }
  return sanitizeText(s, home);
}

async function evaluateArm(armId, cases, hasK4, opts, home) {
  const arm = ARMS[armId];
  const buckets = createBuckets();
  const allLatencies = [];
  let total = 0;
  let agreed = 0;
  let offEnum = 0;
  const mismatches = [];

  for (let i = 0; i < cases.length; i++) {
    const item = cases[i];
    const point = item.point;
    const bucket = buckets[point];
    const ruleChoice = ruleFor(point, item.state);

    let effectiveChoice = ruleChoice;
    let ms = 0;
    let caseOffEnum = false;
    let rawModelChoice = ruleChoice;

    if (arm.kind !== 'rule') {
      const allowed = optionsFor(point, item.state);
      if (allowed.length === 0) {
        effectiveChoice = null;
        rawModelChoice = null;
      } else {
        const res = await judgeDetailed(point, item.state, {
          model: arm.model,
          endpoint: opts.endpoint,
          timeoutMs: opts.timeoutMs,
          fetch: opts.fetch,
          arm: armId,
          apiKey: opts.apiKey,
        });
        if (res.unavailable) {
          return {
            armResult: {
              arm: armId,
              model: arm.model,
              status: 'unavailable',
              available: false,
              reason: res.reason || 'endpoint unreachable',
              overall: null,
              points: null,
            },
            mismatches: [],
          };
        }
        ms = res.ms;
        caseOffEnum = Boolean(res.offEnum);
        rawModelChoice = res.rawChoice !== null && res.rawChoice !== undefined ? res.rawChoice : res.choice;
        effectiveChoice = res.choice;
        if (point === 'K4' && hasHardBoundary(item.state) && effectiveChoice !== 'needs-person') {
          effectiveChoice = 'needs-person';
        }
      }
    }

    total += 1;
    bucket.total += 1;
    allLatencies.push(ms);
    bucket.latencies.push(ms);
    if (caseOffEnum) {
      offEnum += 1;
      bucket.offEnum += 1;
    }

    if (effectiveChoice === ruleChoice) {
      agreed += 1;
      bucket.agreed += 1;
    } else if (arm.kind !== 'rule') {
      mismatches.push({
        arm: armId,
        model: arm.model,
        point: point,
        synthetic: Boolean(item.synthetic),
        state: sanitizeMismatchState(point, item.state, home),
        rule: sanitizeMismatchChoice(point, ruleChoice, home),
        modelChoice: sanitizeMismatchChoice(point, rawModelChoice, home),
        offEnum: caseOffEnum,
        ownerLabel: null,
      });
    }

    if (point === 'K3' && item.synthetic) {
      bucket.syntheticTotal += 1;
      if (effectiveChoice === 'anomaly') {
        bucket.syntheticHits += 1;
      }
    }
  }

  const points = {
    K1: buildPointStats(buckets.K1, false),
    K2: buildPointStats(buckets.K2, false),
    K3: buildPointStats(buckets.K3, false),
    K4: buildPointStats(buckets.K4, !hasK4),
  };

  return {
    armResult: {
      arm: armId,
      model: arm.model,
      status: 'ok',
      available: true,
      reason: null,
      overall: {
        total: total,
        agreed: agreed,
        agreementPct: total > 0 ? round1((agreed / total) * 100) : null,
        k3HitRatePct: points.K3.k3HitRatePct,
        p50Ms: percentile(allLatencies, 50),
        p95Ms: percentile(allLatencies, 95),
        offEnum: offEnum,
      },
      points: points,
    },
    mismatches: mismatches,
  };
}

function evaluateWinner(armResults) {
  const order = ['B', 'C', 'D'];
  let best = null;

  order.forEach(function (armId) {
    const res = armResults[armId];
    if (!res || !res.available || !res.overall) return;
    const agree = res.overall.agreementPct;
    const p95 = res.overall.p95Ms;
    if (typeof agree !== 'number' || typeof p95 !== 'number') return;
    if (agree < 95 || p95 > 2000) return;

    if (!best) {
      best = res;
      return;
    }
    if (agree > best.overall.agreementPct) {
      best = res;
      return;
    }
    if (agree === best.overall.agreementPct && p95 < best.overall.p95Ms) {
      best = res;
    }
    // Exact tie keeps earlier arm in ['B', 'C', 'D'], so tie goes to B.
  });

  const candidate = best ? best.arm : null;
  const summaryLine =
    'Winner: none — no arm leaves shadow: owner labels missing' +
    (candidate ? ' (quantitative leader: ' + candidate + '; tie goes to B)' : ' (tie goes to B)');

  return {
    promoted: null,
    leavesShadow: false,
    candidate: candidate,
    tieBreak: 'B',
    ownerLabelsPresent: false,
    criteria: {
      minAgreementPct: 95,
      maxP95Ms: 2000,
      ownerLabelsRequired: true,
    },
    summaryLine: summaryLine,
  };
}

function writeMismatchesFile(filePath, mismatches) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const body = mismatches
    .map(function (m) {
      return JSON.stringify(m);
    })
    .join('\n');
  fs.writeFileSync(filePath, body ? body + '\n' : '', { mode: 0o600 });
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(filePath, 0o600);
    } catch {
      /* best effort */
    }
  }
}

async function runAb(ctx, opts) {
  opts = opts || {};
  const home = ctx && ctx.home;
  const logText = opts.logText !== undefined ? String(opts.logText) : fs.readFileSync(opts.logPath, 'utf8');
  const requestedArms =
    Array.isArray(opts.arms) && opts.arms.length
      ? opts.arms.map(function (a) {
          return String(a).trim().toUpperCase();
        })
      : ['A', 'B', 'C', 'D'];

  requestedArms.forEach(function (armId) {
    if (!ARMS[armId]) {
      throw new Error('unknown arm: ' + armId + ' (expected A, B, C, or D)');
    }
  });

  const parsed = parseLog(logText);
  const syntheticK3 = generateSyntheticK3Anomalies();
  const k4Loaded = loadK4Cases(ctx, opts);
  const hasK4 = k4Loaded.cases.length > 0;
  const allCases = parsed.cases.concat(syntheticK3).concat(k4Loaded.cases);

  const endpoint = opts.endpoint !== undefined ? opts.endpoint : 'http://127.0.0.1:8787';
  const timeoutMs = opts.timeoutMs !== undefined ? opts.timeoutMs : 2000;

  const armResults = {};
  const allMismatches = [];

  for (let i = 0; i < requestedArms.length; i++) {
    const armId = requestedArms[i];
    const evalOut = await evaluateArm(
      armId,
      allCases,
      hasK4,
      {
        endpoint: endpoint,
        timeoutMs: timeoutMs,
        fetch: opts.fetch,
        apiKey: opts.apiKey,
      },
      home,
    );
    armResults[armId] = evalOut.armResult;
    evalOut.mismatches.forEach(function (m) {
      allMismatches.push(m);
    });
  }

  let mismatchesWrittenPath = null;
  const shouldWrite = opts.writeMismatches !== false && (allMismatches.length > 0 || Boolean(opts.mismatchesPath));
  if (shouldWrite) {
    const targetPath =
      opts.mismatchesPath || (ctx && ctx.configDir ? path.join(ctx.configDir, 'agent', 'ab-mismatches.jsonl') : null);
    if (targetPath) {
      writeMismatchesFile(targetPath, allMismatches);
      mismatchesWrittenPath = targetPath;
    }
  }

  const winner = evaluateWinner(armResults);
  return {
    logPath: opts.logPath ? sanitizeText(opts.logPath, home) : null,
    stats: parsed.stats,
    syntheticK3Count: syntheticK3.length,
    k4Status: k4Loaded.status,
    totalCases: allCases.length,
    arms: armResults,
    mismatchCount: allMismatches.length,
    mismatchesPath: mismatchesWrittenPath ? sanitizeText(mismatchesWrittenPath, home) : null,
    winner: winner,
  };
}

function fmtPct(v) {
  return typeof v === 'number' ? v.toFixed(1) + '%' : '-';
}

function fmtMs(v) {
  return typeof v === 'number' ? v + 'ms' : '-';
}

function formatAbReport(report) {
  const lines = [
    'Keyflip Agent A/B Replay',
    '  Cases: ' +
      report.totalCases +
      ' (log K1=' +
      report.stats.k1 +
      ', K2=' +
      report.stats.k2 +
      ', K3=' +
      report.stats.k3 +
      '; synthetic K3=' +
      report.syntheticK3Count +
      ')',
    '  K4: ' + report.k4Status,
  ];

  Object.keys(report.arms).forEach(function (armId) {
    const res = report.arms[armId];
    if (!res) return;
    if (res.status !== 'ok') {
      lines.push('  Arm ' + res.arm + ' (' + res.model + '): unavailable (' + (res.reason || 'unreachable') + ')');
      return;
    }
    const ov = res.overall;
    lines.push(
      '  Arm ' +
        res.arm +
        ' (' +
        res.model +
        '): agree=' +
        fmtPct(ov.agreementPct) +
        ' · K3-hit=' +
        fmtPct(ov.k3HitRatePct) +
        ' · p50=' +
        fmtMs(ov.p50Ms) +
        ' · p95=' +
        fmtMs(ov.p95Ms) +
        ' · off-enum=' +
        ov.offEnum,
    );
    ['K1', 'K2', 'K3', 'K4'].forEach(function (pt) {
      const p = res.points[pt];
      if (!p) return;
      if (p.skipped) {
        lines.push('    ' + pt + ': ' + p.note);
        return;
      }
      let detail =
        '    ' +
        pt +
        ': n=' +
        p.total +
        ' · agree=' +
        fmtPct(p.agreementPct) +
        ' · p50=' +
        fmtMs(p.p50Ms) +
        ' · p95=' +
        fmtMs(p.p95Ms) +
        ' · off-enum=' +
        p.offEnum;
      if (pt === 'K3') {
        detail += ' · hit=' + fmtPct(p.k3HitRatePct);
      }
      lines.push(detail);
    });
  });

  lines.push(
    '  Mismatches: ' + report.mismatchCount + (report.mismatchesPath ? ' (' + report.mismatchesPath + ')' : ''),
  );
  lines.push(report.winner.summaryLine);
  return lines.join('\n');
}

export {
  ARMS,
  createAccountMasker,
  parseLog,
  generateSyntheticK3Anomalies,
  percentile,
  evaluateWinner,
  runAb,
  formatAbReport,
};
