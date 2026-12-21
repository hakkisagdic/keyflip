// G1: `keyflip panel` — a command-activated LOCAL web dashboard (loopback only, never a
// daemon; the user starts/stops it). Read-only v1: it aggregates keyflip state (accounts +
// cached quota, providers, CLI surfaces, conversation index, recent sessions, keepsakes) and
// renders it. Zero-dep (Node http + inline HTML/CSS/JS). No mutation surface → nothing
// dangerous is exposed over HTTP.
//
// What a page shows goes through viewState / viewFleet first: no e-mail address, home folder, phone number or
// other personal data (pii.js) reaches the browser, because a dashboard ends up in screenshots and screen
// shares. buildState itself keeps the raw values for its other caller, the menu bar. Look: DESIGN.md.
import http from 'http';
import fs from 'fs';
import path from 'path';
import * as _core from './core.js';
import * as _provider from './provider.js';
import * as _sessions from './sessions.js';
import * as _memory from './memory.js';
import * as _recall from './recall.js';
import * as _history from './history.js';
import * as _usage from './usage.js';
import * as _surface from './surface.js';
import * as _convindex from './convindex.js';
import * as _pii from './pii.js';
import * as _router from './router.js';
import * as _license from './license.js';

// Aggregate the dashboard state. FAST — reads the cached usage (no network fetch) and bounds
// the session/keepsake lists. Never throws (a panel must not crash on partial data).
function buildState(ctx) {
  const core = _core;
  const provider = _provider;
  const sessions = _sessions;
  const memory = _memory;

  let usageCache = {};
  try {
    usageCache = JSON.parse(fs.readFileSync(path.join(ctx.configDir, '.usage-cache.json'), 'utf8')) || {};
  } catch (e) {
    usageCache = {};
  }

  // G5: per-account 5h utilization trend (chronological) from the usage-history log.
  const trendByAccount = {};
  safe(function () {
    _history.readUsage(ctx, 1000).forEach(function (s) {
      if (s && s.account != null && typeof s.fiveHour === 'number') {
        (trendByAccount[s.account] = trendByAccount[s.account] || []).push(s.fiveHour);
      }
    });
  }, null);

  const accounts = safe(function () {
    return core.listProfiles(ctx).map(function (p) {
      const entry = usageCache[p.name] || {};
      const u = entry.usage || (entry.lastGood && entry.lastGood.usage) || null;
      let fiveHour = null,
        sevenDay = null,
        sevenDayOpus = null,
        sevenDaySonnet = null;
      if (u) {
        if (u.fiveHour && typeof u.fiveHour.pct === 'number') fiveHour = u.fiveHour.pct;
        if (u.sevenDay && typeof u.sevenDay.pct === 'number') sevenDay = u.sevenDay.pct;
        if (u.sevenDayOpus && typeof u.sevenDayOpus.pct === 'number') sevenDayOpus = u.sevenDayOpus.pct;
        if (u.sevenDaySonnet && typeof u.sevenDaySonnet.pct === 'number') sevenDaySonnet = u.sevenDaySonnet.pct;
      }
      return {
        name: p.name,
        email: p.email || null,
        active: !!p.active,
        enabled: p.enabled !== false,
        duplicateOf: p.duplicateOf || null,
        fiveHourPct: fiveHour,
        sevenDayPct: sevenDay,
        sevenDayOpusPct: sevenDayOpus,
        sevenDaySonnetPct: sevenDaySonnet,
        limitedScopes: u ? _usage.limitedScopes(u) : [],
        trend: (trendByAccount[p.name] || []).slice(-24),
      };
    });
  }, []);

  const active = safe(function () {
    return provider.readActive(ctx);
  }, null);
  const providers = safe(function () {
    return provider.list(ctx).map(function (n) {
      const m = provider.read(ctx, n) || {};
      return { name: n, baseUrl: m.baseUrl || null, active: !!(active && active.name === n) };
    });
  }, []);

  // One enumeration feeds both the recent list AND the activity calendar (G5).
  const allSessions = safe(function () {
    return sessions.list(ctx, { limit: 1500 });
  }, []);
  const recent = allSessions.slice(0, 12).map(function (r) {
    return {
      sessionId: r.sessionId,
      cwd: r.cwd || null,
      mtime: r.mtime,
      preview: r.preview || '',
      orphan: !!r.orphan,
      live: !!r.live,
      staleCwd: !!r.staleCwd,
      liveReason: r.liveReason || null,
    };
  });

  const keepsakes = safe(function () {
    return memory
      .list(ctx)
      .slice(0, 12)
      .map(function (m) {
        return { key: m.key, mtime: m.mtime, bytes: m.bytes };
      });
  }, []);

  const surfaces = safe(function () {
    return _surface.detectAll(ctx).map(function (s) {
      return {
        id: s.id,
        label: s.label,
        present: !!s.present,
        switchable: !!s.switchable,
        activeAccount: s.activeAccount || null,
      };
    });
  }, []);

  const convIndex = safe(
    function () {
      const st = _convindex.status(ctx);
      return {
        exists: !!st.exists,
        sources: (st.stats && st.stats.sources) || st.sources || 0,
        chunks: (st.stats && st.stats.chunks) || st.chunks || 0,
        vectorChunks: st.vectorChunks || 0,
        coverage: st.coverage || 0,
        model: (st.embedding && st.embedding.model) || null,
      };
    },
    { exists: false, sources: 0, chunks: 0, vectorChunks: 0, coverage: 0, model: null },
  );

  return {
    activeEmail: safe(function () {
      return core.currentEmail(ctx);
    }, null),
    activeProvider: active && active.name,
    accounts: accounts,
    providers: providers,
    surfaces: surfaces,
    convIndex: convIndex,
    cache: safe(
      function () {
        const c = _router.cacheStatus(ctx);
        return { count: c.count, bytes: c.bytes };
      },
      { count: 0, bytes: 0 },
    ),
    license: safe(function () {
      return _license.enforcementEnabled() ? _license.status(ctx) : null;
    }, null),
    sessions: recent,
    keepsakes: keepsakes,
    activity: safe(
      function () {
        return buildActivity(ctx, allSessions);
      },
      { days: [], max: 0, total: 0, weeks: 26 },
    ),
    memoryGraph: safe(
      function () {
        return buildMemoryGraph(ctx);
      },
      { nodes: [], edges: [] },
    ),
  };
}
function safe(fn, dflt) {
  try {
    return fn();
  } catch (e) {
    return dflt;
  }
}

// G5: GitHub-style session-activity calendar — session counts per UTC day over the last
// ~26 weeks, Sunday-aligned so the client can chunk the days array into 7-row week columns.
function buildActivity(ctx, sessionRows) {
  const DAY = 86400000,
    WEEKS = 26;
  const counts = {};
  (sessionRows || []).forEach(function (r) {
    if (!r || !r.mtime) return;
    const t = Date.parse(r.mtime);
    if (isNaN(t)) return;
    const k = new Date(t).toISOString().slice(0, 10);
    counts[k] = (counts[k] || 0) + 1;
  });
  let today = new Date(Date.parse(ctx.now()));
  if (isNaN(today.getTime())) today = new Date();
  today = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate()));
  let start = new Date(today.getTime() - (WEEKS * 7 - 1) * DAY);
  start = new Date(start.getTime() - start.getUTCDay() * DAY); // back up to Sunday
  const days = [];
  let max = 0,
    total = 0; // total = sessions WITHIN the shown window (matches the label)
  for (let t = start.getTime(); t <= today.getTime(); t += DAY) {
    const k = new Date(t).toISOString().slice(0, 10);
    const c = counts[k] || 0;
    if (c > max) max = c;
    total += c;
    days.push({ date: k, count: c });
  }
  return { days: days, max: max, total: total, weeks: WEEKS };
}

// G5: memory "constellation" — keepsakes are nodes; an edge joins two keepsakes that share
// >=2 of their top terms (ties into dreaming/distillation). Bounded + zero-dep (reuses the
// recall tokenizer). Layout (circle) is done client-side.
function buildMemoryGraph(ctx) {
  const memory = _memory;
  const recall = _recall;
  let list;
  try {
    list = memory.list(ctx).slice(0, 24);
  } catch (e) {
    return { nodes: [], edges: [] };
  }
  const nodes = list.map(function (m) {
    let text = '';
    try {
      // the terms are shown on hover, so personal data must not become one
      text = _pii.scrub(memory.read(ctx, m.key) || '', { marker: () => ' ' }).text;
    } catch (e) {
      text = '';
    }
    const freq = {};
    recall.tokenize(text).forEach(function (t) {
      freq[t] = (freq[t] || 0) + 1;
    });
    const top = Object.keys(freq)
      .sort(function (a, b) {
        return freq[b] - freq[a];
      })
      .slice(0, 6);
    return { key: m.key, terms: top };
  });
  const edges = [];
  for (let i = 0; i < nodes.length; i++) {
    for (let j = i + 1; j < nodes.length; j++) {
      const shared = nodes[i].terms.filter(function (t) {
        return t && nodes[j].terms.indexOf(t) !== -1;
      });
      if (shared.length >= 2) edges.push({ a: i, b: j, weight: shared.length });
    }
  }
  return { nodes: nodes, edges: edges };
}

// ---- what the pages may show ----
// `a…@b…`: enough to tell two accounts apart, not an address.
function hintEmail(e) {
  const at = String(e).indexOf('@');
  return at > 0 ? e[0] + '…@' + e.slice(at + 1, at + 2) + '…' : String(e).slice(0, 1) + '…';
}
function tidy(ctx, text) {
  if (text == null) return null;
  const s = String(text);
  // a field that IS an address (an account named by its e-mail) keeps the hint
  if (/^[^\s@]+@[^\s@]+$/.test(s)) return hintEmail(s);
  return _pii.scrub(_pii.maskPaths(s, ctx.home)).text;
}
function viewState(ctx, state) {
  const t = function (v) {
    return tidy(ctx, v);
  };
  return Object.assign({}, state, {
    activeEmail: t(state.activeEmail),
    accounts: (state.accounts || []).map(function (a) {
      return Object.assign({}, a, { name: t(a.name), email: t(a.email), duplicateOf: t(a.duplicateOf) });
    }),
    providers: (state.providers || []).map(function (p) {
      return Object.assign({}, p, { baseUrl: t(p.baseUrl) });
    }),
    surfaces: (state.surfaces || []).map(function (sf) {
      return Object.assign({}, sf, { activeAccount: t(sf.activeAccount) });
    }),
    sessions: (state.sessions || []).map(function (r) {
      return Object.assign({}, r, { cwd: t(r.cwd), preview: t(r.preview) });
    }),
    // the license carries an address; the plan figure is all a page needs of it
    license: undefined,
    kpis: buildKpis(state),
  });
}
// The fleet page: the same rule for every machine's accounts and chats. Unknown fields pass as they are.
function viewFleet(ctx, data) {
  const t = function (v) {
    return tidy(ctx, v);
  };
  const lastText = function (c) {
    return c && c.lastText != null ? Object.assign({}, c, { lastText: t(c.lastText) }) : c;
  };
  return Object.assign({}, data, {
    machines: ((data && data.machines) || []).map(function (m) {
      if (!m || typeof m !== 'object') return m;
      const out = Object.assign({}, m);
      if (m.activeEmail != null) out.activeEmail = t(m.activeEmail);
      if (Array.isArray(m.accounts))
        out.accounts = m.accounts.map(function (a) {
          return Object.assign({}, a, { name: t(a.name), email: t(a.email) });
        });
      if (Array.isArray(m.chats)) out.chats = m.chats.map(lastText);
      return out;
    }),
    newReplies: ((data && data.newReplies) || []).map(lastText),
  });
}

// The row of figures at the top. Only what keyflip measures; a figure that cannot be read is `—` and says
// why, never 0. tone: '' | 'hi' (from 70 %) | 'crit' (from 90 %), the thresholds of the quota bars.
const NEARLY_FULL = 90;
function toneOf(pct) {
  return pct == null ? '' : pct >= NEARLY_FULL ? 'crit' : pct >= 70 ? 'hi' : '';
}
function usedOf(a) {
  const v = [a.fiveHourPct, a.sevenDayPct].filter(function (p) {
    return typeof p === 'number';
  });
  return v.length ? Math.max.apply(null, v) : null;
}
function pctText(p) {
  return p == null ? '—' : Math.round(p) + '%';
}
function buildKpis(s) {
  const enabled = (s.accounts || []).filter(function (a) {
    return a.enabled !== false;
  });
  const active = (s.accounts || []).filter(function (a) {
    return a.active;
  })[0];
  const read = enabled.filter(function (a) {
    return usedOf(a) !== null;
  });
  const free = read.filter(function (a) {
    return usedOf(a) < NEARLY_FULL;
  });
  const unread = enabled.length - read.length;
  const days = (s.activity && s.activity.days) || [];
  const week = days.slice(-7).reduce(function (n, d) {
    return n + d.count;
  }, 0);
  const ci = s.convIndex || {};
  const cache = s.cache || {};
  const used = active ? usedOf(active) : null;
  return [
    {
      id: 'active',
      label: 'Active account used',
      value: pctText(used),
      sub: !active
        ? 'no saved account is active'
        : used === null
          ? 'no reading yet'
          : '5h ' + pctText(active.fiveHourPct) + ' · 7d ' + pctText(active.sevenDayPct),
      tone: toneOf(used),
    },
    {
      id: 'room',
      label: 'Accounts with room',
      value: read.length ? free.length + ' / ' + enabled.length : '—',
      sub: 'under ' + NEARLY_FULL + '% used' + (unread ? ' · ' + unread + ' without a reading' : ''),
      tone: read.length && !free.length ? 'crit' : '',
    },
    {
      id: 'sessions',
      label: 'Sessions, last 7 days',
      value: String(week),
      sub: ((s.activity && s.activity.total) || 0) + ' in ' + ((s.activity && s.activity.weeks) || 26) + ' weeks',
      tone: '',
    },
    {
      id: 'index',
      label: 'Conversations indexed',
      value: ci.exists ? String(ci.sources || 0) : '—',
      sub: ci.exists ? pctText(ci.coverage || 0) + ' with vectors' : 'not built yet',
      tone: '',
    },
    {
      id: 'cache',
      label: 'Cached responses',
      value: String(cache.count || 0),
      sub: Math.round((cache.bytes || 0) / 1024) + ' KB',
      tone: '',
    },
  ].concat(planKpi(s.license));
}
// Only while the paywall is on: until then there is no plan to speak of.
function planKpi(lic) {
  if (!lic) return [];
  const inForce = lic.valid || lic.graceEndsAt;
  const sub = lic.graceEndsAt
    ? 'expired; works until ' + lic.graceEndsAt.slice(0, 10)
    : lic.trial
      ? 'trial, ' + lic.daysLeft + ' days left'
      : lic.valid
        ? lic.expiry
          ? 'until ' + lic.expiry.slice(0, 10)
          : 'no expiry'
        : lic.reason === 'expired'
          ? 'the license expired'
          : 'no license';
  return [
    { id: 'plan', label: 'Plan', value: inForce ? lic.tier : 'free', sub: sub, tone: lic.graceEndsAt ? 'hi' : '' },
  ];
}

// G8: a SHARE-SAFE snapshot of the dashboard — accounts + quota + activity + providers +
// detected surfaces + conversation index counts ONLY.
// Deliberately EXCLUDES anything that carries private content (session cwds/previews,
// keepsakes, the memory constellation's terms), and every e-mail. `anon` hides the account and provider names too.
function buildSnapshot(ctx, opts) {
  opts = opts || {};
  const s = viewState(ctx, buildState(ctx));
  return {
    generatedAt: safe(function () {
      return ctx.now();
    }, null),
    activeEmail: opts.anon ? null : s.activeEmail,
    accounts: (s.accounts || []).map(function (a, i) {
      return {
        label: opts.anon ? a.email || 'account ' + (i + 1) : a.name,
        active: a.active,
        enabled: a.enabled !== false,
        duplicateOf: opts.anon ? (a.duplicateOf ? 'duplicate' : null) : a.duplicateOf || null,
        fiveHourPct: a.fiveHourPct,
        sevenDayPct: a.sevenDayPct,
        sevenDayOpusPct: a.sevenDayOpusPct != null ? a.sevenDayOpusPct : null,
        sevenDaySonnetPct: a.sevenDaySonnetPct != null ? a.sevenDaySonnetPct : null,
        limitedScopes: Array.isArray(a.limitedScopes) ? a.limitedScopes : [],
        trend: a.trend,
      };
    }),
    providers: (s.providers || []).map(function (p, i) {
      return { name: opts.anon ? 'provider ' + (i + 1) : p.name, active: p.active };
    }),
    surfaces: (s.surfaces || []).map(function (sf) {
      return {
        id: sf.id,
        label: sf.label,
        present: !!sf.present,
        switchable: !!sf.switchable,
        activeAccount: opts.anon ? null : sf.activeAccount || null,
      };
    }),
    convIndex: s.convIndex || { exists: false, sources: 0, chunks: 0, vectorChunks: 0, coverage: 0, model: null },
    activity: s.activity,
    kpis: s.kpis,
    anon: !!opts.anon,
  };
}

// Render the snapshot as a FULLY STATIC, self-contained HTML file — no server, no client JS,
// no network. Everything (quota bars, sparklines, activity calendar) is rendered server-side
// as inline SVG, so the file works offline and reveals nothing beyond what's baked in.
function renderSnapshot(snap) {
  const esc = function (s) {
    return String(s == null ? '' : s).replace(/[&<>]/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c];
    });
  };
  const pct = function (p) {
    return p == null ? '—' : Math.round(p) + '%';
  };
  const barCls = function (p) {
    return p == null ? 'bar' : p >= 90 ? 'bar crit' : p >= 70 ? 'bar hi' : 'bar';
  };
  const cards =
    (snap.accounts || [])
      .map(function (a) {
        const w = a.fiveHourPct == null ? 0 : Math.min(100, a.fiveHourPct);
        const modelBits = [];
        if (a.sevenDayOpusPct != null) modelBits.push('opus ' + pct(a.sevenDayOpusPct));
        if (a.sevenDaySonnetPct != null) modelBits.push('sonnet ' + pct(a.sevenDaySonnetPct));
        const tags = [];
        if (a.enabled === false) tags.push('disabled');
        if (a.duplicateOf) tags.push('dup');
        return (
          '<div class="card' +
          (a.active ? ' active' : '') +
          '"><div class="email">' +
          esc(a.label) +
          (a.active ? ' ✓' : '') +
          (tags.length ? ' <span class="badge">[' + esc(tags.join(', ')) + ']</span>' : '') +
          '</div>' +
          '<div class="' +
          barCls(a.fiveHourPct) +
          '"><i style="width:' +
          w +
          '%"></i></div>' +
          '<div class="barlabel"><span>5h ' +
          pct(a.fiveHourPct) +
          '</span><span>7d ' +
          pct(a.sevenDayPct) +
          (modelBits.length ? ' · ' + esc(modelBits.join(' · ')) : '') +
          '</span></div>' +
          sparkSvg(a.trend) +
          '</div>'
        );
      })
      .join('') || '<span class="muted">No saved accounts.</span>';
  const chips =
    (snap.providers || [])
      .map(function (p) {
        return (
          '<span class="chip' + (p.active ? ' active' : '') + '">' + esc(p.name) + (p.active ? ' ●' : '') + '</span>'
        );
      })
      .join('') || '<span class="muted">No providers.</span>';
  const surfChips =
    (snap.surfaces || [])
      .filter(function (sf) {
        return sf.present;
      })
      .map(function (sf) {
        return (
          '<span class="chip' +
          (sf.switchable ? ' active' : '') +
          '">' +
          esc(sf.label) +
          (sf.activeAccount ? ' (' + esc(sf.activeAccount) + ')' : sf.switchable ? ' ⇄' : '') +
          '</span>'
        );
      })
      .join('') || '<span class="muted">No other AI tools detected.</span>';
  const ci = snap.convIndex || {};
  const ciSummary = ci.exists
    ? esc(ci.sources || 0) +
      ' conversations · ' +
      esc(ci.chunks || 0) +
      ' chunks · ' +
      pct(ci.coverage || 0) +
      ' vector coverage' +
      (ci.model ? ' (' + esc(ci.model) + ')' : '')
    : 'Not built yet.';
  const act = snap.activity || { days: [], total: 0, weeks: 26 };
  const when = snap.generatedAt ? String(snap.generatedAt).slice(0, 16).replace('T', ' ') : '';
  return (
    '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1"><title>keyflip snapshot</title>' +
    '<style>' +
    STYLE +
    '</style></head><body>' +
    '<header><h1>⚡ keyflip</h1><span class="muted">shared snapshot' +
    (when ? ' · ' + esc(when) : '') +
    (snap.anon ? ' · anonymized' : '') +
    '</span></header>' +
    '<main>' +
    '<section aria-label="Key figures"><div class="kpis">' +
    kpiCards(snap.kpis) +
    '</div></section>' +
    '<section><h2>Accounts</h2><div class="grid">' +
    cards +
    '</div></section>' +
    '<section><h2>Session activity <span class="muted">' +
    (act.total
      ? '· ' + act.total + ' session' + (act.total === 1 ? '' : 's') + ', last ' + (act.weeks || 26) + ' weeks'
      : '') +
    '</span></h2><div class="scroll">' +
    calendarSvg(act) +
    '</div></section>' +
    '<section><h2>Providers</h2><div class="chips">' +
    chips +
    '</div></section>' +
    '<section><h2>Detected AI surfaces</h2><div class="chips">' +
    surfChips +
    '</div></section>' +
    '<section><h2>Conversation index</h2><div class="muted">' +
    ciSummary +
    '</div></section>' +
    '</main><footer class="muted">Read-only static snapshot · no session content, no secrets.</footer>' +
    '</body></html>'
  );
}

// One figure per card. A `dl` so a screen reader reads the label with its value.
function kpiCards(kpis) {
  const esc = function (v) {
    return String(v == null ? '' : v).replace(/[&<>]/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c];
    });
  };
  return (kpis || [])
    .map(function (k) {
      return (
        '<dl class="kpi' +
        (k.tone === 'hi' || k.tone === 'crit' ? ' ' + k.tone : '') +
        '"><dt>' +
        esc(k.label) +
        '</dt><dd class="val">' +
        esc(k.value) +
        '</dd><dd class="sub">' +
        esc(k.sub) +
        '</dd></dl>'
      );
    })
    .join('');
}

// Server-side inline SVG builders (mirror the panel client so the static file needs no JS).
function sparkSvg(v) {
  if (!v || v.length < 2) return '';
  const w = 200,
    h = 26,
    n = v.length;
  const pts = v
    .map(function (x, i) {
      const px = (i / (n - 1)) * w;
      const py = h - (Math.max(0, Math.min(100, x)) / 100) * (h - 2) - 1;
      return px.toFixed(1) + ',' + py.toFixed(1);
    })
    .join(' ');
  return (
    '<svg class="spark" viewBox="0 0 ' +
    w +
    ' ' +
    h +
    '" preserveAspectRatio="none"><polyline points="' +
    pts +
    '" /></svg>'
  );
}
function calendarSvg(a) {
  const d = (a && a.days) || [];
  if (!d.length) return '<span class="muted">No session activity yet.</span>';
  const S = 13,
    cols = Math.ceil(d.length / 7);
  const lvl = function (c, max) {
    if (!c) return 0;
    if (max <= 1) return 4;
    const r = c / max;
    return r > 0.75 ? 4 : r > 0.5 ? 3 : r > 0.25 ? 2 : 1;
  };
  const esc = function (s) {
    return String(s).replace(/[<>&]/g, '');
  };
  const cells = d
    .map(function (x, i) {
      const col = Math.floor(i / 7),
        row = i % 7;
      return (
        '<rect class="l' +
        lvl(x.count, a.max) +
        '" x="' +
        col * S +
        '" y="' +
        row * S +
        '" width="11" height="11"><title>' +
        esc(x.date) +
        ': ' +
        x.count +
        '</title></rect>'
      );
    })
    .join('');
  return (
    '<svg class="cal" viewBox="0 0 ' +
    cols * S +
    ' ' +
    7 * S +
    '" preserveAspectRatio="xMinYMin meet">' +
    cells +
    '</svg>'
  );
}

// FLEET dashboard — one screen for every associated machine. Self-contained; fetches
// /api/fleet (which the fleet server decrypts from the rendezvous) and auto-refreshes.
function renderFleetPage() {
  return (
    '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1"><title>keyflip fleet</title>' +
    '<style>' +
    STYLE +
    FLEET_STYLE +
    '</style></head><body>' +
    '<header><h1>⚡ keyflip <span class="muted">fleet</span></h1><span id="count" class="muted"></span><button id="refresh" aria-label="Refresh">↻</button></header>' +
    '<main>' +
    '<div id="replies"></div>' +
    '<div id="machines" class="grid"></div>' +
    '</main><footer class="muted">Read-only · loopback only · auto-refreshes · <code>Ctrl-C</code> in the terminal to stop.</footer>' +
    '<script>' +
    FLEET_SCRIPT +
    '</script></body></html>'
  );
}
const FLEET_STYLE = [
  '.machine{background:var(--card);border:1px solid var(--bar);border-radius:12px;padding:14px}',
  '.machine h3{margin:0 0 2px;font-size:15px}.machine .sub{color:var(--muted);font-size:12px;margin-bottom:10px}',
  '.acct{display:flex;justify-content:space-between;font-size:13px;padding:3px 0;border-top:1px solid var(--bar)}.acct.active{color:var(--accent);font-weight:600}',
  '.chat{font-size:12px;color:var(--muted);padding:2px 0}.chat .r{color:var(--ok)}.chat .w{color:var(--warn)}',
  '.banner{background:var(--card);border:1px solid var(--ok);border-radius:10px;padding:10px 12px;margin-bottom:14px}.banner b{color:var(--ok)}',
].join('');
const FLEET_SCRIPT = [
  'function esc(s){return String(s==null?"":s).replace(/[&<>]/g,function(c){return{"&":"&amp;","<":"&lt;",">":"&gt;"}[c]})}',
  'function pct(p){return p==null?"":Math.round(p)+"%"}',
  'async function load(){',
  ' var d; try{ d=await (await fetch("/api/fleet")).json(); }catch(e){ document.getElementById("count").textContent="(fleet unreachable)"; return; }',
  ' var ms=d.machines||[];',
  ' document.getElementById("count").textContent=ms.length+" machine"+(ms.length===1?"":"s");',
  ' var nr=d.newReplies||[];',
  ' document.getElementById("replies").innerHTML=nr.length? "<div class=banner><b>✨ New replies</b> "+nr.map(function(r){return esc(r.machine)+" · "+esc((r.lastText||"").slice(0,60));}).join(" — ")+"</div>":"";',
  ' document.getElementById("machines").innerHTML=ms.map(function(m){',
  '  var active=(m.accounts||[]).filter(function(a){return a.active;})[0];',
  '  var accts=(m.accounts||[]).map(function(a){return "<div class=\\"acct"+(a.active?" active":"")+"\\"><span>"+esc(a.name||a.email)+(a.active?" ✓":"")+"</span><span class=muted>"+(a.fiveHourPct!=null?"5h "+pct(a.fiveHourPct):"")+"</span></div>";}).join("");',
  '  var chats=(m.chats||[]).slice(0,6).map(function(c){var st=c.replied?"<span class=r>✓ replied</span>":(c.lastRole==="user"?"<span class=w>⏳ waiting</span>":"");return "<div class=chat>"+esc((c.sessionId||"").slice(0,8))+" "+st+" <span class=muted>"+esc((c.lastText||"").slice(0,40))+"</span></div>";}).join("");',
  '  return "<div class=machine><h3>"+esc(m.name)+"</h3><div class=sub>"+esc(m.activeEmail||"not logged in")+" · "+esc((m.at||"").slice(0,16).replace("T"," "))+"</div>"+accts+(chats?"<div style=margin-top:8px>"+chats+"</div>":"")+"</div>";',
  ' }).join("")||"<span class=muted>No machines have checked in yet.</span>";',
  '}',
  'document.getElementById("refresh").onclick=load;load();setInterval(load,15000);',
].join('\n');

// The single-page dashboard. Self-contained (inline CSS/JS); fetches /api/state and renders.
function renderPage() {
  return (
    '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1"><title>keyflip panel</title>' +
    '<style>' +
    STYLE +
    '</style></head><body>' +
    '<header><h1>⚡ keyflip</h1><span id="active" class="muted"></span><button id="refresh" aria-label="Refresh">↻</button></header>' +
    '<main>' +
    '<section aria-label="Key figures"><div id="kpis" class="kpis"></div></section>' +
    '<section><h2>Accounts</h2><div id="accounts" class="grid"></div></section>' +
    '<section><h2>Session activity <span id="activity-total" class="muted"></span></h2><div id="activity" class="scroll"></div></section>' +
    '<section><h2>Providers</h2><div id="providers" class="chips"></div></section>' +
    '<section><h2>Detected AI surfaces</h2><div id="surfaces" class="chips"></div></section>' +
    '<section><h2>Conversation index</h2><div id="conv-index" class="muted"></div></section>' +
    '<section><h2>Recent sessions</h2><ul id="sessions" class="list"></ul></section>' +
    '<section><h2>Keepsakes</h2><ul id="keepsakes" class="list"></ul></section>' +
    '<section><h2>Memory constellation</h2><div id="memgraph"></div></section>' +
    '</main><footer class="muted">Read-only · loopback only · <code>Ctrl-C</code> in the terminal to stop.</footer>' +
    '<script>' +
    SCRIPT +
    '</script></body></html>'
  );
}

const STYLE = [
  ':root{--bg:#0f1115;--card:#1a1d24;--fg:#e6e8ec;--muted:#8b909a;--accent:#7aa2f7;--ok:#6ccf8e;--warn:#e0af68;--bad:#f7768e;--bar:#2a2e37}',
  '@media(prefers-color-scheme:light){:root{--bg:#f6f7f9;--card:#fff;--fg:#1a1d24;--muted:#5b6370;--accent:#1d4fd7;--ok:#15803d;--warn:#a84f06;--bad:#c81e1e;--bar:#e5e7eb}}',
  '*{box-sizing:border-box}body{margin:0;font:14px/1.5 -apple-system,BlinkMacSystemFont,Segoe UI,Roboto,sans-serif;font-variant-numeric:tabular-nums;background:var(--bg);color:var(--fg)}',
  'header{display:flex;align-items:center;gap:12px;padding:14px 22px;border-bottom:1px solid var(--bar);position:sticky;top:0;z-index:1;background:var(--bg)}',
  'header h1{font-size:18px;margin:0}#refresh{margin-left:auto;background:var(--card);color:var(--fg);border:1px solid var(--bar);border-radius:8px;padding:4px 10px;cursor:pointer}',
  'main{padding:18px 22px;max-width:1000px;margin:0 auto}section{margin-bottom:26px}h2{font-size:13px;text-transform:uppercase;letter-spacing:.05em;color:var(--muted);margin:0 0 10px}',
  '.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(230px,100%),1fr));gap:12px}',
  '.kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(160px,100%),1fr));gap:12px}',
  '.kpi{margin:0;background:var(--card);border:1px solid var(--bar);border-radius:12px;padding:12px 14px}.kpi dt{font-size:12px;color:var(--muted)}.kpi dd{margin:0}.kpi .val{font-size:22px;line-height:1.3;font-weight:600}.kpi .sub{font-size:12px;color:var(--muted)}',
  '.kpi.hi .val{color:var(--warn)}.kpi.crit .val{color:var(--bad)}',
  '.card{background:var(--card);border:1px solid var(--bar);border-radius:12px;padding:14px}',
  '.card.active{border-color:var(--accent)}.card .email{font-weight:600;word-break:break-all}.card .name{color:var(--muted);font-size:12px}',
  '.bar{height:6px;background:var(--bar);border-radius:4px;margin-top:8px;overflow:hidden}.bar>i{display:block;height:100%;background:var(--ok)}',
  '.spark{width:100%;height:26px;margin-top:8px;display:block}.spark polyline{fill:none;stroke:var(--accent);stroke-width:1.5;vector-effect:non-scaling-stroke}',
  '.bar.hi>i{background:var(--warn)}.bar.crit>i{background:var(--bad)}.barlabel{font-size:11px;color:var(--muted);display:flex;justify-content:space-between;margin-top:6px}',
  '.chips{display:flex;flex-wrap:wrap;gap:8px}.chip{background:var(--card);border:1px solid var(--bar);border-radius:20px;padding:5px 12px;font-size:13px}.chip.active{border-color:var(--accent);color:var(--accent)}',
  '.list{list-style:none;margin:0;padding:0}.list li{background:var(--card);border:1px solid var(--bar);border-radius:10px;padding:10px 12px;margin-bottom:8px;overflow-wrap:anywhere}',
  '.list .meta{color:var(--muted);font-size:12px}.badge{font-size:11px;color:var(--bad)}.muted{color:var(--muted)}code{background:var(--bar);padding:1px 5px;border-radius:4px}',
  '.cal{width:100%;max-width:100%;height:auto;display:block;overflow:visible}.cal rect{rx:2}',
  '.cal .l0{fill:var(--bar)}.cal .l1{fill:#0e4429}.cal .l2{fill:#26a641}.cal .l3{fill:#39d353}.cal .l4{fill:#57ff6b}',
  '@media(prefers-color-scheme:light){.cal .l1{fill:#9be9a8}.cal .l2{fill:#40c463}.cal .l3{fill:#30a14e}.cal .l4{fill:#216e39}}',
  '.callegend{font-size:11px;color:var(--muted);display:flex;align-items:center;gap:4px;justify-content:flex-end;margin-top:6px}',
  '.mg{width:100%;max-width:440px;height:auto;display:block;margin:0 auto}.mg line{stroke:var(--accent);stroke-opacity:.35}.mg circle{fill:var(--accent);stroke:var(--card);stroke-width:1.5}.mg text{fill:var(--muted);font-size:10px}',
  'footer{padding:14px 22px;border-top:1px solid var(--bar);font-size:12px}',
  // mobile: never scroll the body sideways; wide SVGs scroll inside their own box.
  'img,svg{max-width:100%}.scroll{overflow-x:auto}.scroll>.cal{min-width:352px}',
  '@media(max-width:600px){header{padding:11px 14px;flex-wrap:wrap;gap:6px}header h1{font-size:16px}#refresh{margin-left:auto}main{padding:14px}section{margin-bottom:20px}.grid{grid-template-columns:1fr}.kpis{grid-template-columns:repeat(2,minmax(0,1fr))}.callegend{justify-content:flex-start}}',
].join('');

const SCRIPT = [
  'function pct(p){return p==null?"—":Math.round(p)+"%"}',
  'function barClass(p){return p==null?"":p>=90?"bar crit":p>=70?"bar hi":"bar"}',
  'function spark(v){if(!v||v.length<2)return "";var w=200,h=26,n=v.length;var pts=v.map(function(x,i){var px=(i/(n-1))*w;var py=h-(Math.max(0,Math.min(100,x))/100)*(h-2)-1;return px.toFixed(1)+","+py.toFixed(1);}).join(" ");return "<svg class=spark viewBox=\\"0 0 "+w+" "+h+"\\" preserveAspectRatio=none><polyline points=\\""+pts+"\\"/></svg>";}',
  'function esc(s){return String(s==null?"":s).replace(/[&<>]/g,function(c){return{"&":"&amp;","<":"&lt;",">":"&gt;"}[c]})}',
  'function calLevel(c,max){if(!c)return 0;if(max<=1)return 4;var r=c/max;return r>0.75?4:r>0.5?3:r>0.25?2:1;}',
  'function calendar(a){var d=(a&&a.days)||[];if(!d.length)return "<span class=muted>No session activity yet.</span>";var S=13,cols=Math.ceil(d.length/7);var cells=d.map(function(x,i){var col=Math.floor(i/7),row=i%7,lv=calLevel(x.count,a.max);return "<rect class=l"+lv+" x="+(col*S)+" y="+(row*S)+" width=11 height=11><title>"+esc(x.date)+": "+x.count+" session"+(x.count===1?"":"s")+"</title></rect>";}).join("");var leg="<div class=callegend><span>Less</span><svg class=cal width=68 height=11 viewBox=\\"0 0 65 11\\" style=\\"width:65px\\"><rect class=l0 x=0 y=0 width=11 height=11 /><rect class=l1 x=13 y=0 width=11 height=11 /><rect class=l2 x=26 y=0 width=11 height=11 /><rect class=l3 x=39 y=0 width=11 height=11 /><rect class=l4 x=52 y=0 width=11 height=11 /></svg><span>More</span></div>";return "<svg class=cal viewBox=\\"0 0 "+(cols*S)+" "+(7*S)+"\\" preserveAspectRatio=\\"xMinYMin meet\\">"+cells+"</svg>"+leg;}',
  'function memgraph(g){var ns=(g&&g.nodes)||[],es=(g&&g.edges)||[];if(!ns.length)return "<span class=muted>No keepsakes yet — try <code>keyflip dream --apply</code>.</span>";var W=360,H=320,cx=W/2,cy=H/2,R=118,n=ns.length;var pos=ns.map(function(_,i){var ang=-Math.PI/2+2*Math.PI*i/n;return {x:cx+R*Math.cos(ang),y:cy+R*Math.sin(ang),ang:ang};});var lines=es.map(function(e){var p=pos[e.a],q=pos[e.b];return "<line x1="+p.x.toFixed(1)+" y1="+p.y.toFixed(1)+" x2="+q.x.toFixed(1)+" y2="+q.y.toFixed(1)+" stroke-width="+Math.min(3,e.weight)+" />";}).join("");var dots=ns.map(function(nd,i){var p=pos[i],lx=cx+(R+12)*Math.cos(p.ang),ly=cy+(R+12)*Math.sin(p.ang),anchor=Math.cos(p.ang)<-0.3?"end":Math.cos(p.ang)>0.3?"start":"middle";return "<circle cx="+p.x.toFixed(1)+" cy="+p.y.toFixed(1)+" r=5><title>"+esc(nd.key)+" — "+esc((nd.terms||[]).join(", "))+"</title></circle><text x="+lx.toFixed(1)+" y="+ly.toFixed(1)+" text-anchor="+anchor+" dominant-baseline=middle>"+esc(String(nd.key).slice(0,6))+"</text>";}).join("");return "<svg class=mg viewBox=\\"0 0 "+W+" "+H+"\\">"+lines+dots+"</svg>";}',
  'async function load(){',
  ' const s=await (await fetch("/api/state")).json();',
  ' document.getElementById("active").textContent=(s.activeEmail||"not logged in")+(s.activeProvider?" → "+s.activeProvider:"");',
  // kpiCards itself runs in the page, so the live page and the static snapshot cannot drift apart.
  kpiCards.toString(),
  ' document.getElementById("kpis").innerHTML=kpiCards(s.kpis);',
  ' document.getElementById("accounts").innerHTML=(s.accounts||[]).map(function(a){',
  '  var use=a.fiveHourPct; var bl=barClass(use); var w=(use==null?0:Math.min(100,use));',
  '  var tags=[]; if(a.enabled===false) tags.push("disabled"); if(a.duplicateOf) tags.push("dup:"+a.duplicateOf);',
  '  var mb=[]; if(a.sevenDayOpusPct!=null) mb.push("opus "+pct(a.sevenDayOpusPct)); if(a.sevenDaySonnetPct!=null) mb.push("sonnet "+pct(a.sevenDaySonnetPct));',
  '  return "<div class=\\"card"+(a.active?" active":"")+"\\"><div class=\\"email\\">"+esc(a.name)+(a.active?" ✓":"")+(tags.length?" <span class=badge>["+esc(tags.join(", "))+"]</span>":"")+"</div><div class=\\"name\\">"+esc(a.email||"")+"</div>"+',
  '   "<div class=\\""+bl+"\\"><i style=\\"width:"+w+"%\\"></i></div><div class=\\"barlabel\\"><span>5h "+pct(a.fiveHourPct)+"</span><span>7d "+pct(a.sevenDayPct)+(mb.length?" · "+esc(mb.join(" · ")):"")+"</span></div>"+spark(a.trend)+"</div>";',
  ' }).join("")||"<span class=muted>No saved accounts.</span>";',
  ' document.getElementById("providers").innerHTML=(s.providers||[]).map(function(p){return "<span class=\\"chip"+(p.active?" active":"")+"\\">"+esc(p.name)+(p.active?" ●":"")+"</span>";}).join("")||"<span class=muted>No providers.</span>";',
  ' document.getElementById("surfaces").innerHTML=(s.surfaces||[]).filter(function(sf){return sf.present;}).map(function(sf){return "<span class=\\"chip"+(sf.switchable?" active":"")+"\\">"+esc(sf.label)+(sf.activeAccount?" ("+esc(sf.activeAccount)+")":sf.switchable?" ⇄":"")+"</span>";}).join("")||"<span class=muted>No other AI tools detected.</span>";',
  ' var ci=s.convIndex||{}; document.getElementById("conv-index").innerHTML=ci.exists?(esc(ci.sources||0)+" conversations · "+esc(ci.chunks||0)+" chunks · "+pct(ci.coverage||0)+" vector coverage"+(ci.model?" ("+esc(ci.model)+")":"")):"Not built yet — try <code>keyflip conv index --embed</code>.";',
  ' document.getElementById("sessions").innerHTML=(s.sessions||[]).map(function(r){return "<li><div>"+esc((r.sessionId||"").slice(0,8))+" <span class=meta>"+esc(r.cwd||"")+"</span>"+(r.orphan?" <span class=badge>⚠ folder gone</span>":(r.staleCwd?" <span class=meta>(folder gone, still live)</span>":""))+"</div>"+(r.preview?"<div class=meta>"+esc(r.preview)+"</div>":"")+"</li>";}).join("")||"<li class=muted>No sessions.</li>";',
  ' document.getElementById("keepsakes").innerHTML=(s.keepsakes||[]).map(function(k){return "<li>"+esc(k.key.slice(0,8))+" <span class=meta>"+esc((k.mtime||"").slice(0,16).replace("T"," "))+"</span></li>";}).join("")||"<li class=muted>No keepsakes yet — try <code>keyflip dream --apply</code>.</li>";',
  ' var a=s.activity||{};document.getElementById("activity-total").textContent=a.total?("· "+a.total+" session"+(a.total===1?"":"s")+", last "+(a.weeks||26)+" weeks"):"";',
  ' document.getElementById("activity").innerHTML=calendar(a);',
  ' document.getElementById("memgraph").innerHTML=memgraph(s.memoryGraph);',
  '}',
  'document.getElementById("refresh").onclick=load;load();',
].join('\n');

// DNS-rebinding guard: the server binds loopback, but a malicious web page can point a hostname it
// controls at 127.0.0.1 and have the victim's browser reach it — the browser then sends that
// attacker hostname in the Host header. Accept only loopback host names (or a Host-less request).
function loopbackOk(req) {
  const host = String((req.headers && req.headers.host) || '').toLowerCase();
  const name = host.replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
  return name === '' || name === '127.0.0.1' || name === 'localhost' || name === '::1';
}

// Command-activated server — loopback only, read-only. Returns { server, port, url }.
function serve(ctx, opts) {
  opts = opts || {};
  const host = opts.host || '127.0.0.1';
  const server = http.createServer(function (req, res) {
    if (!loopbackOk(req)) {
      res.writeHead(403);
      res.end('forbidden');
      return;
    }
    if (req.method !== 'GET') {
      res.writeHead(405);
      res.end();
      return;
    }
    const urlPath = String(req.url || '').split('?')[0]; // ignore any query string
    if (urlPath === '/api/state') {
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify(viewState(ctx, buildState(ctx))));
      return;
    }
    if (urlPath === '/' || urlPath === '/index.html') {
      // no-store so a reopened panel never renders a stale page against fresh /api/state.
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(renderPage());
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  return new Promise(function (resolve, reject) {
    server.on('error', reject);
    server.listen(opts.port != null ? opts.port : 8899, host, function () {
      const port = server.address() && server.address().port;
      resolve({ server: server, port: port, url: 'http://' + host + ':' + port });
    });
  });
}

// Fleet dashboard server (loopback, read-only). opts.getFleet() returns { machines, newReplies }
// — the caller (cmdFleet) closes over the decrypted rendezvous, so panel.js never sees the passphrase.
function serveFleet(ctx, opts) {
  opts = opts || {};
  const host = opts.host || '127.0.0.1';
  const server = http.createServer(function (req, res) {
    if (!loopbackOk(req)) {
      res.writeHead(403);
      res.end('forbidden');
      return;
    }
    if (req.method !== 'GET') {
      res.writeHead(405);
      res.end();
      return;
    }
    const urlPath = String(req.url || '').split('?')[0];
    if (urlPath === '/api/fleet') {
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      let data = { machines: [], newReplies: [] };
      try {
        data = opts.getFleet();
      } catch (e) {
        /* serve empty on a transient read error */
      }
      // Defence in depth: even though getFleet already projects out creds, never let a secret field
      // reach the wire if a caller forgets to sanitize.
      if (data && Array.isArray(data.machines))
        data.machines = data.machines.map(function (m) {
          if (m && typeof m === 'object' && m.creds) {
            m = Object.assign({}, m);
            delete m.creds;
          }
          return m;
        });
      res.end(JSON.stringify(viewFleet(ctx, data)));
      return;
    }
    if (urlPath === '/' || urlPath === '/index.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(renderFleetPage());
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  return new Promise(function (resolve, reject) {
    server.on('error', reject);
    server.listen(opts.port != null ? opts.port : 8898, host, function () {
      const port = server.address() && server.address().port;
      resolve({ server: server, port: port, url: 'http://' + host + ':' + port });
    });
  });
}

export {
  buildState,
  viewState,
  viewFleet,
  buildKpis,
  STYLE,
  buildActivity,
  buildMemoryGraph,
  buildSnapshot,
  renderSnapshot,
  renderPage,
  renderFleetPage,
  serve,
  serveFleet,
  loopbackOk,
};
