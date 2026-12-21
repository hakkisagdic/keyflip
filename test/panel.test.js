// Tests for G1: the local web panel (src/panel.js). buildState is pure; serve is exercised
// over real loopback HTTP.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import http from 'http';
import * as panel from '../src/panel.js';
import * as profiles from '../src/profiles.js';
import * as memory from '../src/memory.js';
import * as pii from '../src/pii.js';
import * as router from '../src/router.js';
import { makeCtx, writeClaude } from './helpers.js';

function get(url) {
  return new Promise(function (resolve, reject) {
    http
      .get(url, function (res) {
        let b = '';
        res.on('data', function (d) {
          b += d;
        });
        res.on('end', function () {
          resolve({ status: res.statusCode, body: b, type: res.headers['content-type'], headers: res.headers });
        });
      })
      .on('error', reject);
  });
}

test('buildState aggregates accounts (+cached quota), providers, sessions, keepsakes', function () {
  const ctx = makeCtx();
  writeClaude(ctx, { oauthAccount: { emailAddress: 'alice@x.com' }, userID: 'u1' });
  profiles.write(ctx.configDir, { name: 'alice', email: 'alice@x.com', oauthAccount: {}, savedAt: ctx.now() });
  fs.writeFileSync(
    path.join(ctx.configDir, '.usage-cache.json'),
    JSON.stringify({ alice: { at: 9e15, usage: { fiveHour: { pct: 40 }, sevenDay: { pct: 12 } } } }),
  );
  memory.save(ctx, 'sess-1', 'a keepsake', { session: 'sess-1' });

  const s = panel.buildState(ctx);
  assert.strictEqual(s.accounts.length, 1);
  assert.strictEqual(s.accounts[0].email, 'alice@x.com');
  assert.strictEqual(s.accounts[0].fiveHourPct, 40, 'quota pulled from the cache (no network)');
  assert.strictEqual(s.keepsakes.length, 1);
  assert.ok(Array.isArray(s.providers) && Array.isArray(s.sessions));
});

test('G5: buildState attaches a per-account 5h trend from the usage history', function () {
  const ctx = makeCtx();
  profiles.write(ctx.configDir, { name: 'alice', email: 'a@x.com', oauthAccount: {}, savedAt: ctx.now() });
  const lines = [10, 25, 40, 55].map(function (p) {
    return JSON.stringify({ at: ctx.now(), account: 'alice', status: 'ok', fiveHour: p, sevenDay: 5 });
  });
  fs.writeFileSync(path.join(ctx.configDir, 'usage-history.jsonl'), lines.join('\n') + '\n');
  const s = panel.buildState(ctx);
  const a = s.accounts.filter(function (x) {
    return x.name === 'alice';
  })[0];
  assert.deepStrictEqual(a.trend, [10, 25, 40, 55], 'chronological 5h samples');
});

test('buildState never throws on an empty/broken config dir', function () {
  const ctx = makeCtx();
  const s = panel.buildState(ctx);
  assert.deepStrictEqual(s.accounts, []);
  assert.deepStrictEqual(s.keepsakes, []);
});

test('serve responds with HTML on / and JSON on /api/state (loopback)', async function () {
  const ctx = makeCtx();
  profiles.write(ctx.configDir, { name: 'work', email: 'w@x.com', oauthAccount: {}, savedAt: ctx.now() });
  const h = await panel.serve(ctx, { port: 0 });
  try {
    const page = await get(h.url + '/');
    assert.strictEqual(page.status, 200);
    assert.ok(/text\/html/.test(page.type));
    assert.ok(page.body.indexOf('keyflip panel') !== -1);
    const api = await get(h.url + '/api/state');
    assert.strictEqual(api.status, 200);
    const state = JSON.parse(api.body);
    assert.ok(
      state.accounts.some(function (a) {
        return a.name === 'work' && a.email === 'w…@x…';
      }),
    );
    const nf = await get(h.url + '/nope');
    assert.strictEqual(nf.status, 404);
  } finally {
    h.server.close();
  }
});

// ---- G5: session-activity calendar heatmap ----
test('G5: buildActivity buckets sessions per UTC day, Sunday-aligned, window-scoped total', function () {
  const ctx = makeCtx();
  ctx.now = function () {
    return '2026-07-07T12:00:00.000Z';
  }; // a Tuesday
  const rows = [
    { mtime: '2026-07-07T09:00:00Z' },
    { mtime: '2026-07-07T23:00:00Z' }, // 2 today
    { mtime: '2026-06-30T10:00:00Z' }, // 1 last week
    { mtime: '2019-01-01T00:00:00Z' }, // outside the 26-week window
    { mtime: 'not-a-date' },
    {}, // ignored
  ];
  const a = panel.buildActivity(ctx, rows);
  assert.strictEqual(a.weeks, 26);
  assert.strictEqual(a.max, 2);
  assert.strictEqual(a.total, 3, 'total counts only sessions inside the shown window (2019 excluded)');
  assert.strictEqual(a.days[a.days.length - 1].date, '2026-07-07', 'last cell is today');
  assert.strictEqual(a.days[a.days.length - 1].count, 2);
  assert.strictEqual(a.days[0].date.slice(0, 4) <= '2026', true);
  // first day is a Sunday (UTC)
  assert.strictEqual(new Date(a.days[0].date + 'T00:00:00Z').getUTCDay(), 0, 'grid starts on a Sunday');
  const jun30 = a.days.filter(function (d) {
    return d.date === '2026-06-30';
  })[0];
  assert.ok(jun30 && jun30.count === 1);
});

test('G5: buildActivity on empty input yields a zeroed grid, never throws', function () {
  const ctx = makeCtx();
  ctx.now = function () {
    return '2026-07-07T12:00:00.000Z';
  };
  const a = panel.buildActivity(ctx, []);
  assert.strictEqual(a.total, 0);
  assert.strictEqual(a.max, 0);
  assert.ok(a.days.length >= 26 * 7, 'a full grid of empty days');
  assert.ok(
    a.days.every(function (d) {
      return d.count === 0;
    }),
  );
});

// ---- G5: memory constellation ----
test('G5: buildMemoryGraph links keepsakes that share >=2 top terms', function () {
  const ctx = makeCtx();
  memory.save(ctx, 'aaaa1111', 'oauth token refresh retry backoff oauth token', { session: 'aaaa1111' });
  memory.save(ctx, 'bbbb2222', 'oauth token rotation retry retry logic token', { session: 'bbbb2222' });
  memory.save(ctx, 'cccc3333', 'css grid dashboard layout responsive design', { session: 'cccc3333' });
  const g = panel.buildMemoryGraph(ctx);
  assert.strictEqual(g.nodes.length, 3);
  // the two oauth keepsakes share oauth/token/retry -> an edge; the css one is isolated
  const keyed = g.nodes.map(function (n) {
    return n.key;
  });
  const ai = keyed.indexOf('aaaa1111'),
    bi = keyed.indexOf('bbbb2222'),
    ci = keyed.indexOf('cccc3333');
  const linked = function (x, y) {
    return g.edges.some(function (e) {
      return (e.a === x && e.b === y) || (e.a === y && e.b === x);
    });
  };
  assert.ok(linked(ai, bi), 'oauth keepsakes are linked');
  assert.ok(!linked(ai, ci) && !linked(bi, ci), 'the css keepsake is isolated');
  assert.ok(g.nodes[ai < bi ? ai : bi].terms.length >= 2, 'nodes carry their top terms');
});

test('G5: buildState exposes activity + memoryGraph; renderPage renders both', function () {
  const ctx = makeCtx();
  memory.save(ctx, 'k1', 'oauth token refresh', {});
  const s = panel.buildState(ctx);
  assert.ok(s.activity && Array.isArray(s.activity.days));
  assert.ok(s.memoryGraph && Array.isArray(s.memoryGraph.nodes));
  const html = panel.renderPage();
  assert.ok(html.indexOf('Session activity') !== -1 && html.indexOf('Memory constellation') !== -1);
  assert.ok(html.indexOf('function calendar') !== -1 && html.indexOf('function memgraph') !== -1);
});

test('G5: serve ignores query strings and sends no-store HTML (never a stale panel)', async function () {
  const ctx = makeCtx();
  const h = await panel.serve(ctx, { port: 0 });
  try {
    const page = await get(h.url + '/?cachebust=123'); // a query string must still route to the page
    assert.strictEqual(page.status, 200);
    assert.ok(/text\/html/.test(page.type));
    assert.ok(/no-store/.test(page.headers['cache-control'] || ''), 'HTML is served no-store');
    const api = await get(h.url + '/api/state?x=1');
    assert.strictEqual(api.status, 200);
    JSON.parse(api.body);
  } finally {
    h.server.close();
  }
});

test('G5: SVG self-closed tags in the client script keep a space before "/>" (regression: unquoted attr + /> broke self-close)', function () {
  const html = panel.renderPage();
  // the exact bug: `stroke-width="+n+"/>"` parses the value as "2/" and nests the lines.
  assert.strictEqual(html.indexOf('e.weight)+"/>"'), -1, 'line must not self-close without a leading space');
  assert.ok(html.indexOf('e.weight)+" />"') !== -1, 'line self-closes as " />"');
  assert.strictEqual(html.indexOf('height=11/>'), -1, 'legend rects must not self-close without a leading space');
  assert.ok(html.indexOf('height=11 />') !== -1, 'legend rects self-close as " />"');
});

// ---- G8: share-safe static snapshot ----
test('G8: buildSnapshot excludes all private content (sessions, keepsakes, memory graph)', function () {
  const ctx = makeCtx();
  writeClaude(ctx, { oauthAccount: { emailAddress: 'alice@x.com' }, userID: 'u1' });
  profiles.write(ctx.configDir, {
    name: 'work',
    email: 'alice@x.com',
    oauthAccount: {},
    savedAt: ctx.now(),
    active: true,
  });
  fs.writeFileSync(
    path.join(ctx.configDir, '.usage-cache.json'),
    JSON.stringify({ work: { at: 9e15, usage: { fiveHour: { pct: 55 } } } }),
  );
  memory.save(ctx, 'secret-topic', 'confidential oauth token stuff', {});
  const snap = panel.buildSnapshot(ctx, {});
  assert.ok(snap.accounts.length >= 1);
  assert.strictEqual(snap.accounts[0].label, 'work', 'the account name, never its address');
  assert.strictEqual(snap.accounts[0].fiveHourPct, 55);
  assert.ok('activity' in snap && 'providers' in snap);
  // the private fields must not exist on the snapshot at all
  assert.strictEqual(snap.sessions, undefined);
  assert.strictEqual(snap.keepsakes, undefined);
  assert.strictEqual(snap.memoryGraph, undefined);
});

test('G8: renderSnapshot is a static, self-contained page with no script/fetch and no private content', function () {
  const ctx = makeCtx();
  profiles.write(ctx.configDir, {
    name: 'work',
    email: 'alice@x.com',
    oauthAccount: {},
    savedAt: ctx.now(),
    active: true,
  });
  fs.writeFileSync(
    path.join(ctx.configDir, '.usage-cache.json'),
    JSON.stringify({ work: { at: 9e15, usage: { fiveHour: { pct: 55 } } } }),
  );
  memory.save(ctx, 'k', 'confidential-keepsake-term', {});
  const html = panel.renderSnapshot(panel.buildSnapshot(ctx, {}));
  assert.ok(/^<!doctype html>/i.test(html));
  assert.strictEqual(html.indexOf('<script'), -1, 'no client script in a shared snapshot');
  assert.strictEqual(html.indexOf('/api/state'), -1, 'no network fetch');
  assert.strictEqual(html.indexOf('confidential-keepsake-term'), -1, 'keepsake content never leaks');
  assert.ok(html.indexOf('Accounts') !== -1 && html.indexOf('5h 55%') !== -1 && html.indexOf('shared snapshot') !== -1);
});

test('G8: --anon masks emails and account/provider names', function () {
  const ctx = makeCtx();
  profiles.write(ctx.configDir, {
    name: 'work',
    email: 'alice@bigcorp.com',
    oauthAccount: {},
    savedAt: ctx.now(),
    active: true,
  });
  const snap = panel.buildSnapshot(ctx, { anon: true });
  assert.strictEqual(snap.anon, true);
  assert.strictEqual(snap.activeEmail, null, 'active email hidden when anonymized');
  assert.ok(snap.accounts[0].label.indexOf('alice@bigcorp.com') === -1, 'full email masked');
  const html = panel.renderSnapshot(snap);
  assert.strictEqual(html.indexOf('alice@bigcorp.com'), -1);
  assert.ok(html.indexOf('anonymized') !== -1);
});

test('panel exposes enabled, duplicateOf, model-scoped quotas, and limitedScopes', function () {
  const ctx = makeCtx();
  writeClaude(ctx, { oauthAccount: { emailAddress: 'alice@x.com' }, userID: 'u1' });
  profiles.write(ctx.configDir, {
    name: 'work',
    email: 'alice@x.com',
    accountUuid: 'uuid-1',
    enabled: false,
    oauthAccount: {},
    savedAt: ctx.now(),
    active: true,
  });
  profiles.write(ctx.configDir, {
    name: 'work-dup',
    email: 'alice@x.com',
    accountUuid: 'uuid-1',
    enabled: true,
    oauthAccount: {},
    savedAt: ctx.now(),
    active: false,
  });
  fs.writeFileSync(
    path.join(ctx.configDir, '.usage-cache.json'),
    JSON.stringify({
      work: {
        at: 9e15,
        usage: {
          fiveHour: { pct: 40 },
          sevenDay: { pct: 70 },
          sevenDayOpus: { pct: 100 },
          sevenDaySonnet: { pct: 25 },
        },
      },
    }),
  );
  const st = panel.buildState(ctx);
  const work = st.accounts.find((a) => a.name === 'work');
  const dup = st.accounts.find((a) => a.name === 'work-dup');
  assert.strictEqual(work.enabled, false);
  assert.strictEqual(work.sevenDayOpusPct, 100);
  assert.strictEqual(work.sevenDaySonnetPct, 25);
  assert.deepStrictEqual(work.limitedScopes, ['opus']);
  assert.strictEqual(dup.duplicateOf, 'work');

  const snap = panel.buildSnapshot(ctx, {});
  const html = panel.renderSnapshot(snap);
  assert.match(html, /opus 100%/);
  assert.match(html, /sonnet 25%/);
  assert.match(html, /\[disabled\]/);
  assert.match(html, /\[dup\]/);
  assert.ok(Array.isArray(st.surfaces), 'buildState includes surfaces');
  assert.ok(st.convIndex && typeof st.convIndex.exists === 'boolean', 'buildState includes convIndex');
  assert.ok(Array.isArray(snap.surfaces), 'buildSnapshot includes surfaces');
  assert.ok(snap.convIndex && typeof snap.convIndex.exists === 'boolean', 'buildSnapshot includes convIndex');
  assert.match(html, /Detected AI surfaces/);
  assert.match(html, /Conversation index/);
  const anonSnap = panel.buildSnapshot(ctx, { anon: true });
  assert.ok(
    anonSnap.surfaces.every(function (sf) {
      return sf.activeAccount === null;
    }),
    'anon snapshot masks surface activeAccount',
  );
  const pageHtml = panel.renderPage();
  assert.match(pageHtml, /id="surfaces"/);
  assert.match(pageHtml, /id="conv-index"/);
});

// ---- key figures, personal data and layout (FAB-3376) ----

test('no e-mail, home folder or phone number reaches the page, its data or a snapshot', async function () {
  const ctx = makeCtx();
  const phone = '+90 532 000 00 00';
  writeClaude(ctx, { oauthAccount: { emailAddress: 'alice@x.com' }, userID: 'u1' });
  profiles.write(ctx.configDir, { name: 'alice', email: 'alice@x.com', oauthAccount: {}, savedAt: ctx.now() });
  profiles.write(ctx.configDir, { name: 'bob@y.com', email: 'bob@y.com', oauthAccount: {}, savedAt: ctx.now() });
  const proj = path.join(ctx.claudeDir, 'projects', '-p');
  fs.mkdirSync(proj, { recursive: true });
  const line = {
    type: 'user',
    cwd: path.join(ctx.home, 'work'),
    sessionId: 's1',
    timestamp: ctx.now(),
    message: { role: 'user', content: 'write to carol@z.com or call ' + phone },
  };
  fs.writeFileSync(path.join(proj, 's1.jsonl'), JSON.stringify(line) + '\n');
  memory.save(ctx, 'k1', 'dave@w.com dave@w.com dave@w.com token token', {});

  const raw = panel.buildState(ctx);
  assert.strictEqual(raw.activeEmail, 'alice@x.com', 'the menu bar still gets the raw state');
  const h = await panel.serve(ctx, { port: 0 });
  let served;
  try {
    served = (await get(h.url + '/api/state')).body;
  } finally {
    h.server.close();
  }
  const pages = {
    served: served,
    snapshot: panel.renderSnapshot(panel.buildSnapshot(ctx, {})),
    anon: panel.renderSnapshot(panel.buildSnapshot(ctx, { anon: true })),
  };
  Object.keys(pages).forEach(function (k) {
    assert.deepStrictEqual(pii.detect(pages[k], { categories: ['email', 'phone'] }), [], k);
    assert.ok(pages[k].indexOf(ctx.home) === -1, k + ' names the home folder');
  });
  const s = JSON.parse(served);
  assert.strictEqual(s.activeEmail, 'a…@x…');
  assert.strictEqual(s.sessions[0].cwd, '~/work');
  assert.match(s.sessions[0].preview, /write to \[REDACTED:email\]/);
  assert.ok(!s.memoryGraph.nodes[0].terms.includes('dave'), JSON.stringify(s.memoryGraph));
  assert.strictEqual(pages.anon.indexOf('alice'), -1);
});

test('the fleet page data hides the addresses of every machine, and keeps the names', function () {
  const ctx = makeCtx();
  const v = panel.viewFleet(ctx, {
    machines: [
      {
        name: 'laptop',
        activeEmail: 'alice@x.com',
        accounts: [{ name: 'alice', email: 'alice@x.com', active: true }],
        chats: [{ sessionId: 's', lastText: 'mail bob@y.com' }],
      },
      null,
    ],
    newReplies: [{ machine: 'laptop', lastText: 'see carol@z.com' }],
  });
  assert.deepStrictEqual(pii.detect(JSON.stringify(v), { categories: ['email'] }), []);
  assert.strictEqual(v.machines[0].name, 'laptop');
  assert.strictEqual(v.machines[0].accounts[0].name, 'alice');
  assert.deepStrictEqual(panel.viewFleet(ctx, undefined), { machines: [], newReplies: [] });
});

test('key figures come from what is measured; an unread one is a dash with the reason', function () {
  const acct = (o) => Object.assign({ enabled: true, active: false, fiveHourPct: null, sevenDayPct: null }, o);
  const by = function (state) {
    const out = {};
    panel.buildKpis(state).forEach(function (k) {
      out[k.id] = k;
    });
    return out;
  };
  const k = by({
    accounts: [
      acct({ active: true, fiveHourPct: 40.4, sevenDayPct: 92 }),
      acct({ fiveHourPct: 10 }),
      acct({}),
      acct({ enabled: false, fiveHourPct: 1 }),
    ],
    activity: { days: Array.from({ length: 20 }, () => ({ count: 1 })), total: 20, weeks: 26 },
    convIndex: { exists: true, sources: 1200, coverage: 80 },
    cache: { count: 3, bytes: 2048 },
  });
  assert.deepStrictEqual([k.active.value, k.active.sub, k.active.tone], ['92%', '5h 40% · 7d 92%', 'crit']);
  assert.deepStrictEqual([k.room.value, k.room.sub], ['1 / 3', 'under 90% used · 1 without a reading']);
  assert.deepStrictEqual([k.sessions.value, k.sessions.sub], ['7', '20 in 26 weeks']);
  assert.deepStrictEqual([k.index.value, k.index.sub], ['1200', '80% with vectors']);
  assert.deepStrictEqual([k.cache.value, k.cache.sub], ['3', '2 KB']);

  const empty = by({ accounts: [acct({ active: true })] });
  assert.deepStrictEqual([empty.active.value, empty.active.sub], ['—', 'no reading yet']);
  assert.strictEqual(empty.room.value, '—');
  assert.strictEqual(empty.index.sub, 'not built yet');
  assert.strictEqual(by({}).active.sub, 'no saved account is active');
});

test('the live page and the snapshot draw the same figure cards, with real cache numbers', function () {
  const ctx = makeCtx();
  router.cachePut(ctx, { model: 'M', prompt: 'p', response: 'r' });
  const snap = panel.buildSnapshot(ctx, {});
  assert.strictEqual(snap.kpis.find((k) => k.id === 'cache').value, '1');
  const html = panel.renderSnapshot(snap);
  assert.strictEqual(html.split('<dl class="kpi').length - 1, snap.kpis.length);
  assert.match(html, /<dt>Accounts with room<\/dt><dd class="val">—<\/dd>/);
  const live = panel.renderPage();
  assert.ok(live.indexOf('id="kpis"') !== -1 && live.indexOf('function kpiCards') !== -1);
  const script = live.split('<script>')[1].split('</script>')[0];
  assert.doesNotThrow(() => new Function(script), 'the page script parses');
});

test('layout: aligned digits, cards that shrink to a phone, long text that wraps, wide charts in their own scroll', function () {
  const css = panel.STYLE;
  assert.match(css, /body\{[^}]*font-variant-numeric:tabular-nums/);
  // a column minimum must never be wider than the screen
  (css.match(/minmax\([^)]*px/g) || []).forEach(function (m) {
    assert.match(m, /minmax\(min\(/, m + ' would overflow a narrow screen');
  });
  assert.match(
    css,
    /@media\(max-width:600px\)\{.*\.grid\{grid-template-columns:1fr\}\.kpis\{grid-template-columns:repeat\(2,/,
  );
  assert.match(css, /\.list li\{[^}]*overflow-wrap:anywhere/);
  assert.match(css, /\.scroll\{overflow-x:auto\}/);
  [panel.renderPage(), panel.renderFleetPage(), panel.renderSnapshot(panel.buildSnapshot(makeCtx(), {}))].forEach(
    function (html) {
      assert.match(html, /name="viewport" content="width=device-width,initial-scale=1"/);
      assert.ok(html.indexOf('id="refresh"') === -1 || /id="refresh" aria-label="Refresh"/.test(html));
    },
  );
});

test('text colors reach a 4.5:1 contrast on the page and on a card, in both themes', function () {
  const lum = function (hex) {
    const h = hex.length === 4 ? hex.replace(/[0-9a-f]/gi, '$&$&') : hex;
    const c = [1, 3, 5].map(function (i) {
      const v = parseInt(h.slice(i, i + 2), 16) / 255;
      return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
  };
  const themes = panel.STYLE.match(/:root\{[^}]*\}/g);
  assert.strictEqual(themes.length, 2);
  themes.forEach(function (block) {
    const v = {};
    block.replace(/--(\w+):(#[0-9a-f]+)/gi, (_, k, hex) => (v[k] = hex));
    ['fg', 'muted', 'accent', 'ok', 'warn', 'bad'].forEach(function (name) {
      ['bg', 'card'].forEach(function (on) {
        const a = lum(v[name]);
        const b = lum(v[on]);
        const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
        assert.ok(ratio >= 4.5, name + ' on ' + on + ' is ' + ratio.toFixed(2));
      });
    });
  });
});
