// COST intelligence tests. Fully hermetic: makeCtx gives a temp home + fixed
// clock; we write .usage-cache.json / usage-history.jsonl / fake transcripts
// directly (cost.js only READS them). No network, no subprocess, no real time.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import * as cost from '../src/cost.js';
import * as history from '../src/history.js';
import { makeCtx } from './helpers.js';

function writeCache(ctx, obj) {
  fs.writeFileSync(path.join(ctx.configDir, '.usage-cache.json'), typeof obj === 'string' ? obj : JSON.stringify(obj));
}
function writeSession(ctx, project, id, lines) {
  const dir = path.join(ctx.home, '.claude', 'projects', project);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, id + '.jsonl');
  fs.writeFileSync(
    file,
    lines
      .map(function (l) {
        return typeof l === 'string' ? l : JSON.stringify(l);
      })
      .join('\n') + '\n',
  );
  return file;
}
function asstLine(cwd, model, u, text) {
  return {
    type: 'assistant',
    cwd: cwd,
    message: { role: 'assistant', model: model, content: [{ type: 'text', text: text || 'ok' }], usage: u },
  };
}
function userLine(cwd, text) {
  return { type: 'user', cwd: cwd, message: { role: 'user', content: text || 'hi' } };
}
function close(a, b, eps) {
  return Math.abs(a - b) <= (eps || 1e-9);
}

// ---- priceFor ---------------------------------------------------------------

test('priceFor resolves known models exactly', function () {
  assert.deepStrictEqual(cost.priceFor('claude-opus-4-8'), {
    id: 'claude-opus-4-8',
    inputPerMTok: 5,
    outputPerMTok: 25,
    fallback: false,
  });
  assert.deepStrictEqual(cost.priceFor('claude-sonnet-5'), {
    id: 'claude-sonnet-5',
    inputPerMTok: 2,
    outputPerMTok: 10,
    fallback: false,
  });
  assert.strictEqual(cost.priceFor('claude-haiku-4-5').inputPerMTok, 1);
});

test('the 5.5 and 5.6 models have prices of their own, never the fallback card', function () {
  // id -> input, output, cache read ($/MTok): the pricing page of 2026-12-25
  const page = {
    'claude-opus-5-6': [4, 20, 0.2],
    'claude-opus-5-5': [4, 20, 0.2],
    'claude-opus-5': [5, 25, 0.5],
    'claude-sonnet-5-6': [2, 10, 0.1],
    'claude-sonnet-5-5': [2, 10, 0.1],
    'claude-sonnet-5': [2, 10, 0.2],
    'claude-haiku-5-5': [0.1, 0.5, 0.01],
    'claude-fable-5-2': [8, 40, 0.2],
    'claude-mythos-5-2': [8, 40, 0.2],
    'claude-fable-5-1': [10, 50, 0.25],
  };
  Object.keys(page).forEach(function (id) {
    const b = cost.costBreakdown({ model: id, inputTokens: 1000, cacheReadTokens: 1000 });
    assert.strictEqual(b.fallback, false, id);
    assert.ok(close(b.rates.input, page[id][0]), id + ' input ' + b.rates.input);
    assert.ok(close(b.rates.output, page[id][1]), id + ' output ' + b.rates.output);
    assert.ok(close(b.rates.cacheRead, page[id][2]), id + ' cache read ' + b.rates.cacheRead);
  });
  ['us.anthropic.claude-opus-5-6', 'global.anthropic.claude-opus-5-6-v1:0', 'claude-opus-5-6[1m]'].forEach(
    function (id) {
      assert.strictEqual(cost.priceFor(id).id, 'claude-opus-5-6', id);
    },
  );
  assert.strictEqual(cost.priceFor('deepseek-v3').id, 'deepseek-v3', 'only a Bedrock id ends in a version');
});

test('a 900K prompt on a 4.6 or later model bills the standard price', function () {
  ['claude-opus-5-6', 'claude-sonnet-5-6', 'claude-fable-5-2', 'claude-opus-4-8', 'claude-sonnet-4-6'].forEach(
    function (id) {
      const b = cost.costBreakdown({ model: id, inputTokens: 9e5, outputTokens: 1000 });
      assert.strictEqual(b.longContext.applied, false, id);
      assert.strictEqual(b.rates.input, cost.priceFor(id).inputPerMTok, id);
    },
  );
});

test('Claude Haiku 5.5 bills 5x on every rate once its prompt passes 100K tokens', function () {
  assert.ok(close(cost.estimateCost({ model: 'claude-haiku-5-5', inputTokens: 100000, outputTokens: 1000 }), 0.0105));
  const over = cost.costBreakdown({ model: 'claude-haiku-5-5', inputTokens: 1, cacheReadTokens: 100000 });
  assert.strictEqual(over.longContext.applied, true);
  assert.ok(close(over.rates.input, 0.5) && close(over.rates.output, 2.5) && close(over.rates.cacheRead, 0.05));
});

test('fast mode on the 5.x models is 2x, not the 6x of the 4.x ones', function () {
  assert.strictEqual(cost.costBreakdown({ model: 'claude-opus-5-6', inputTokens: 1e6, fast: true }).rates.input, 8);
  assert.strictEqual(cost.costBreakdown({ model: 'claude-fable-5-2', inputTokens: 1e6, fast: true }).rates.output, 80);
});

test('a price cache written before the bundle knew a model does not bring a premium back', function () {
  const old = { 'claude-opus-5-6': { inputPerMTok: 4, outputPerMTok: 20, longContext: true, fast: false } };
  const b = cost.costBreakdown({ model: 'claude-opus-5-6', inputTokens: 3e5, prices: old });
  assert.strictEqual(b.longContext.applied, false);
  assert.ok(close(b.totalUSD, 1.2), 'got ' + b.totalUSD);
  // the list has dated ids too: they pay what the model of that name pays
  const dated = {
    'claude-opus-4-6-20260205': { inputPerMTok: 5, outputPerMTok: 25, longContext: true, fast: true },
    'claude-opus-5-5-20260901': { inputPerMTok: 4, outputPerMTok: 20, longContext: false, fast: true },
  };
  const at = (model, o) => cost.costBreakdown(Object.assign({ model: model, prices: dated }, o));
  assert.ok(close(at('claude-opus-4-6-20260205', { inputTokens: 3e5 }).totalUSD, 1.5));
  assert.strictEqual(at('claude-opus-5-5-20260901', { fast: true }).rates.input, 8);
  assert.ok(close(at('claude-opus-5-5-20260901', {}).rates.cacheRead, 0.2));
});

test('a live price overlay may raise a rate but never lower it below the bundled floor', function () {
  const higher = { 'claude-opus-4-8': { inputPerMTok: 9, outputPerMTok: 45, longContext: true, fast: true } };
  assert.strictEqual(cost.priceFor('claude-opus-4-8', higher).inputPerMTok, 9);
  assert.strictEqual(cost.rateCard('claude-opus-4-8', higher).outputPerMTok, 45);
  // A drop (intro pricing, a stale upstream row) does not lower the estimate.
  const lower = { 'claude-opus-4-8': { inputPerMTok: 1, outputPerMTok: 5 } };
  assert.strictEqual(cost.priceFor('claude-opus-4-8', lower).inputPerMTok, 5);
  assert.strictEqual(cost.priceFor('claude-opus-4-8', lower).outputPerMTok, 25);
  // A model the bundle never had is priced from the overlay alone.
  const fresh = { 'claude-opus-9': { inputPerMTok: 6, outputPerMTok: 30 } };
  assert.strictEqual(cost.priceFor('claude-opus-9', fresh).inputPerMTok, 6);
  assert.strictEqual(cost.priceFor('claude-opus-9', fresh).fallback, false);
});

test('priceFor normalizes provider/region prefixes, @version, dated + -fast suffixes, case', function () {
  assert.strictEqual(cost.priceFor('anthropic.claude-opus-4-8').id, 'claude-opus-4-8');
  assert.strictEqual(cost.priceFor('us.anthropic.claude-sonnet-4-6').id, 'claude-sonnet-4-6');
  assert.strictEqual(cost.priceFor('claude-opus-4-5@20251101').id, 'claude-opus-4-5');
  assert.strictEqual(cost.priceFor('claude-haiku-4-5-20251001').id, 'claude-haiku-4-5');
  assert.strictEqual(cost.priceFor('claude-opus-4-8-fast').id, 'claude-opus-4-8');
  assert.strictEqual(cost.priceFor('CLAUDE-OPUS-4-8').id, 'claude-opus-4-8');
});

test('priceFor falls back (flagged) for unknown / empty / null models', function () {
  ['gpt-4', 'llama-3', '', null, undefined, 12345, {}].forEach(function (bad) {
    const p = cost.priceFor(bad);
    assert.strictEqual(p.fallback, true, 'expected fallback for ' + String(bad));
    assert.strictEqual(p.inputPerMTok, cost.FALLBACK_PRICE.inputPerMTok);
    assert.strictEqual(p.outputPerMTok, cost.FALLBACK_PRICE.outputPerMTok);
  });
});

test('priceFor does not strip hyphens (regression: model id stays intact)', function () {
  // A control-char strip that ate hyphens would turn this into "claudeopus48".
  assert.strictEqual(cost.priceFor('claude-opus-4-8').fallback, false);
});

// ---- rateCard / estimateCost -------------------------------------------------

test('rateCard exposes cache multipliers, the long-context tier and fast mode', function () {
  const opus = cost.rateCard('claude-opus-4-8');
  assert.strictEqual(opus.id, 'claude-opus-4-8');
  assert.strictEqual(opus.fallback, false);
  assert.deepStrictEqual(opus.cache, { read: 0.1, write5m: 1.25, write1h: 2 });
  assert.strictEqual(opus.longContext, null);
  assert.strictEqual(opus.fast, 6);
  // the 1M beta of the models before 4.6 had a premium over 200K
  assert.deepStrictEqual(cost.rateCard('claude-sonnet-4-5').longContext, {
    threshold: 200000,
    inputMult: 2,
    outputMult: 1.5,
  });
  // haiku: no 200K tier, no fast mode
  assert.strictEqual(cost.rateCard('claude-haiku-4-5').longContext, null);
  assert.strictEqual(cost.rateCard('claude-haiku-4-5').fast, null);
  // unknown -> fallback card assumes BOTH premiums (never understated)
  const fb = cost.rateCard('mystery-9');
  assert.strictEqual(fb.fallback, true);
  assert.ok(fb.longContext && fb.fast);
});

test('estimateCost prices input + output at per-MTok rates', function () {
  // 100K in + 100K out on opus (5/25) stays under the 200K threshold
  assert.strictEqual(cost.estimateCost({ model: 'claude-opus-4-8', inputTokens: 1e5, outputTokens: 1e5 }), 0.5 + 2.5);
  assert.ok(
    close(cost.estimateCost({ model: 'claude-haiku-4-5', inputTokens: 100, outputTokens: 50 }), 0.0001 + 0.00025),
  );
});

test('estimateCost adds cache tokens at input-relative multipliers', function () {
  // opus input rate 5, long-context premium off: read 100K -> 5*0.1*0.1 ; write 100K -> 5*1.25*0.1
  const c = cost.estimateCost({
    model: 'claude-opus-4-8',
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 1e5,
    cacheCreationTokens: 1e5,
    longContext: false,
  });
  assert.ok(close(c, 0.05 + 0.625), 'got ' + c);
});

test('costBreakdown bills 1-hour cache writes at 2x the input rate (not the 1.25x 5m rate)', function () {
  const b = cost.costBreakdown({
    model: 'claude-opus-4-8',
    cacheCreation1hTokens: 1e6,
    longContext: false,
  });
  assert.strictEqual(b.rates.cacheWrite1h, 10); // 5 * 2
  assert.strictEqual(b.usd.cacheWrite1h, 10);
  assert.strictEqual(b.usd.cacheWrite, 0);
  assert.strictEqual(b.tokens.cacheCreation1h, 1e6);
  assert.strictEqual(b.totalUSD, 10);
});

test('costBreakdown applies the 200K long-context premium to the WHOLE request', function () {
  const below = cost.costBreakdown({ model: 'claude-sonnet-4-5', inputTokens: 199999, outputTokens: 1000 });
  assert.strictEqual(below.longContext.applied, false);
  assert.ok(close(below.totalUSD, 0.199999 * 3 + 0.001 * 15));
  // exactly 200K is NOT over the threshold
  assert.strictEqual(
    cost.costBreakdown({ model: 'claude-sonnet-4-5', inputTokens: 200000 }).longContext.applied,
    false,
  );
  const over = cost.costBreakdown({ model: 'claude-sonnet-4-5', inputTokens: 200001, outputTokens: 1000 });
  assert.strictEqual(over.longContext.applied, true);
  assert.strictEqual(over.rates.input, 6); // 3 * 2
  assert.strictEqual(over.rates.output, 22.5); // 15 * 1.5
  assert.ok(close(over.totalUSD, 0.200001 * 6 + 0.001 * 22.5), 'got ' + over.totalUSD);
});

test('cached tokens count toward the 200K threshold and are uprated with it', function () {
  // 250K cache reads alone: prompt > 200K -> premium, read billed at 3*0.1*2 = 0.6 $/MTok
  const b = cost.costBreakdown({ model: 'claude-sonnet-4-5', cacheReadTokens: 250000 });
  assert.strictEqual(b.longContext.applied, true);
  assert.ok(close(b.rates.cacheRead, 0.6));
  assert.ok(close(b.totalUSD, 0.15));
  // a model without a 200K tier never applies it, even when forced
  const h = cost.costBreakdown({ model: 'claude-haiku-4-5', inputTokens: 1e6, longContext: true });
  assert.strictEqual(h.longContext.applied, false);
  assert.strictEqual(h.longContext.supported, false);
});

test('fast mode is a flat 6x on every rate, and the -fast suffix turns it on', function () {
  const plain = cost.costBreakdown({ model: 'claude-opus-4-8', inputTokens: 1e5, outputTokens: 1e5 });
  const fast = cost.costBreakdown({ model: 'claude-opus-4-8', inputTokens: 1e5, outputTokens: 1e5, fast: true });
  assert.strictEqual(fast.fast.applied, true);
  assert.strictEqual(fast.fast.mult, 6);
  assert.ok(close(fast.totalUSD, plain.totalUSD * 6), 'got ' + fast.totalUSD);
  assert.strictEqual(fast.rates.cacheRead, 3); // 5 * 0.1 * 6
  const suffix = cost.costBreakdown({ model: 'claude-opus-4-8-fast', inputTokens: 1e5 });
  assert.strictEqual(suffix.fast.applied, true);
  assert.strictEqual(suffix.id, 'claude-opus-4-8');
  // reported fast on a model with no fast mode still bills the reported speed
  const h = cost.costBreakdown({ model: 'claude-haiku-4-5', inputTokens: 1e6, fast: true });
  assert.strictEqual(h.fast.applied, true);
  assert.strictEqual(h.fast.supported, false);
  assert.strictEqual(h.totalUSD, 6);
});

test('estimateCost can price an AGGREGATE total without inventing a long-context premium', function () {
  // a month of small requests is not one 200K request
  assert.strictEqual(
    cost.estimateCost({ model: 'claude-opus-4-8', inputTokens: 1e6, outputTokens: 1e6, longContext: false }),
    30,
  );
});

test('estimateCost treats missing/negative/NaN tokens as zero and returns a number', function () {
  assert.strictEqual(cost.estimateCost({ model: 'claude-opus-4-8' }), 0);
  assert.strictEqual(cost.estimateCost({ model: 'claude-opus-4-8', inputTokens: -5, outputTokens: NaN }), 0);
  assert.strictEqual(
    typeof cost.estimateCost({ model: 'claude-opus-4-8', inputTokens: 10, outputTokens: 20 }),
    'number',
  );
});

test('estimateCost uses fallback pricing for an unknown model', function () {
  // fallback = opus-tier 5/25 -> 100K in + 100K out = 3
  assert.strictEqual(cost.estimateCost({ model: 'mystery-model', inputTokens: 1e5, outputTokens: 1e5 }), 3);
});

// ---- unified ----------------------------------------------------------------

test('unified on an empty/missing cache reports no accounts and null totals', function () {
  const ctx = makeCtx();
  const u = cost.unified(ctx);
  assert.deepStrictEqual(u.accounts, []);
  assert.strictEqual(u.totals.accounts, 0);
  assert.strictEqual(u.totals.fiveHourPctMax, null);
  assert.strictEqual(u.totals.costUSD, null);
  assert.strictEqual(u.totals.tokens, null);
  assert.strictEqual(u.at, ctx.now());
});

test('unified reports pct utilization but NEVER fabricates cost from percentages', function () {
  const ctx = makeCtx();
  writeCache(ctx, {
    work: { at: 1, status: 'ok', usage: { fiveHour: { pct: 80 }, sevenDay: { pct: 40 } } },
    home: { at: 1, status: 'ok', usage: { fiveHour: { pct: 20 } } },
  });
  const u = cost.unified(ctx);
  const work = u.accounts.find(function (a) {
    return a.name === 'work';
  });
  assert.strictEqual(work.fiveHourPct, 80);
  assert.strictEqual(work.sevenDayPct, 40);
  assert.strictEqual(work.costUSD, null, 'cost must be null — pct is not spend');
  assert.strictEqual(work.measured, false);
  assert.strictEqual(work.tokens, null);
  assert.strictEqual(u.totals.fiveHourPctMax, 80);
  assert.strictEqual(u.totals.fiveHourPctAvg, 50);
  assert.strictEqual(u.totals.costUSD, null);
  assert.strictEqual(u.totals.tokens, null);
});

test('unified DOES cost accounts whose cache entry carries measured token totals', function () {
  const ctx = makeCtx();
  writeCache(ctx, {
    work: {
      at: 1,
      status: 'ok',
      usage: { fiveHour: { pct: 50 }, model: 'claude-opus-4-8', tokens: { input: 1e6, output: 1e6 } },
    },
  });
  const u = cost.unified(ctx);
  const work = u.accounts[0];
  assert.strictEqual(work.measured, true);
  assert.strictEqual(work.tokens.input, 1e6);
  assert.strictEqual(work.costUSD, 30);
  assert.strictEqual(u.totals.costUSD, 30);
  assert.strictEqual(u.totals.tokens.output, 1e6);
});

test('unified tolerates a corrupt cache (reads empty)', function () {
  const ctx = makeCtx();
  writeCache(ctx, 'not json {');
  assert.deepStrictEqual(cost.unified(ctx).accounts, []);
});

test('unified is prototype-pollution safe against a hostile __proto__ cache key', function () {
  const ctx = makeCtx();
  writeCache(ctx, '{"__proto__":{"usage":{"fiveHour":{"pct":99}}},"work":{"usage":{"fiveHour":{"pct":10}}}}');
  const u = cost.unified(ctx);
  assert.strictEqual({}.usage, undefined, 'no prototype pollution');
  // both keys are surfaced as plain rows; neither pollutes a prototype
  assert.ok(
    u.accounts.some(function (a) {
      return a.name === 'work' && a.fiveHourPct === 10;
    }),
  );
});

// ---- predict ----------------------------------------------------------------

test('predict projects a positive rate and finite ETA from a rising trend', function () {
  const ctx = makeCtx();
  const samples = [
    { at: '2025-12-31T22:00:00.000Z', account: 'work', fiveHour: 40, sevenDay: 5 },
    { at: '2025-12-31T23:00:00.000Z', account: 'work', fiveHour: 60, sevenDay: 10 },
  ];
  const p = cost.predict(ctx, 'work', { samples: samples });
  const five = p.windows.find(function (w) {
    return w.metric === 'fiveHour';
  });
  assert.strictEqual(five.pct, 60);
  assert.ok(close(five.ratePerHour, 20));
  assert.ok(close(five.etaMinutes, 120), 'eta ' + five.etaMinutes); // (100-60)/20*60
  assert.strictEqual(five.samples, 2);
});

test('predict ignores samples before a window reset (uses the trailing run only)', function () {
  const ctx = makeCtx();
  const samples = [
    { at: '2025-12-31T20:00:00.000Z', account: 'work', fiveHour: 80 },
    { at: '2025-12-31T21:00:00.000Z', account: 'work', fiveHour: 90 },
    { at: '2025-12-31T22:00:00.000Z', account: 'work', fiveHour: 10 }, // reset
    { at: '2025-12-31T23:00:00.000Z', account: 'work', fiveHour: 30 },
  ];
  const five = cost.predict(ctx, 'work', { samples: samples }).windows[0];
  assert.strictEqual(five.pct, 30);
  assert.ok(close(five.ratePerHour, 20)); // only the 10->30 run
  assert.strictEqual(five.samples, 2);
  assert.ok(close(five.etaMinutes, 210));
});

test('predict returns null rate/eta for a flat trend (never faked)', function () {
  const ctx = makeCtx();
  const samples = [
    { at: '2025-12-31T22:00:00.000Z', account: 'work', fiveHour: 50 },
    { at: '2025-12-31T23:00:00.000Z', account: 'work', fiveHour: 50 },
  ];
  const five = cost.predict(ctx, 'work', { samples: samples }).windows[0];
  assert.strictEqual(five.pct, 50);
  assert.strictEqual(five.ratePerHour, null);
  assert.strictEqual(five.etaMinutes, null);
});

test('predict returns eta 0 when already at/over the limit', function () {
  const ctx = makeCtx();
  const p = cost.predict(ctx, 'work', {
    cache: { work: { usage: { fiveHour: { pct: 100 } } } },
    samples: [
      { at: '2025-12-31T22:00:00.000Z', account: 'work', fiveHour: 90 },
      { at: '2025-12-31T23:00:00.000Z', account: 'work', fiveHour: 100 },
    ],
  });
  assert.strictEqual(p.windows[0].etaMinutes, 0);
});

test('predict with no data yields null pct/rate/eta and 0 samples', function () {
  const ctx = makeCtx();
  const p = cost.predict(ctx, 'ghost', { samples: [], cache: {} });
  p.windows.forEach(function (w) {
    assert.strictEqual(w.pct, null);
    assert.strictEqual(w.ratePerHour, null);
    assert.strictEqual(w.etaMinutes, null);
    assert.strictEqual(w.samples, 0);
  });
});

test('predict reads the default history log + usage cache when opts omitted', function () {
  const ctx = makeCtx();
  fs.writeFileSync(
    history.usageFile(ctx),
    JSON.stringify({ at: '2025-12-31T22:00:00.000Z', account: 'work', status: 'ok', fiveHour: 40, sevenDay: 1 }) +
      '\n' +
      JSON.stringify({ at: '2025-12-31T23:00:00.000Z', account: 'work', status: 'ok', fiveHour: 60, sevenDay: 2 }) +
      '\n' +
      JSON.stringify({ at: '2025-12-31T23:30:00.000Z', account: 'other', status: 'ok', fiveHour: 99, sevenDay: 99 }) +
      '\n',
  );
  const five = cost.predict(ctx, 'work').windows[0];
  assert.strictEqual(five.pct, 60); // 'other' account samples are filtered out
  assert.ok(close(five.ratePerHour, 20));
});

test('predict honors an injected clock for the "at" stamp', function () {
  const ctx = makeCtx();
  const p = cost.predict(ctx, 'work', {
    samples: [],
    cache: {},
    clock: function () {
      return '2099-01-01T00:00:00.000Z';
    },
  });
  assert.strictEqual(p.at, '2099-01-01T00:00:00.000Z');
});

// ---- attribute --------------------------------------------------------------

test('attribute measures per-cwd tokens/messages/cost, sorted by cost desc', function () {
  const ctx = makeCtx();
  writeSession(ctx, '-repo-a', 'sessA', [
    userLine('/repo/a'),
    asstLine('/repo/a', 'claude-opus-4-8', {
      input_tokens: 1000,
      output_tokens: 500,
      cache_read_input_tokens: 2000,
      cache_creation_input_tokens: 100,
    }),
  ]);
  writeSession(ctx, '-repo-b', 'sessB', [
    userLine('/repo/b'),
    asstLine('/repo/b', 'claude-haiku-4-5', { input_tokens: 100, output_tokens: 50 }),
  ]);
  const r = cost.attribute(ctx);
  assert.strictEqual(r.byCwd.length, 2);
  assert.strictEqual(r.byCwd[0].cwd, '/repo/a', 'a costs more -> first');
  assert.strictEqual(r.byCwd[0].repo, 'a');
  assert.strictEqual(r.byCwd[0].tokens.total, 3600);
  assert.strictEqual(r.byCwd[0].messages, 2);
  assert.ok(close(r.byCwd[0].costUSD, 0.005 + 0.0125 + 0.001 + 0.000625), 'cost ' + r.byCwd[0].costUSD);
  assert.strictEqual(r.byCwd[0].models['claude-opus-4-8'].tokens.total, 3600);
  assert.strictEqual(r.totals.cwds, 2);
  assert.strictEqual(r.totals.sessions, 2);
  assert.ok(r.totals.costUSD > r.byCwd[1].costUSD);
  assert.match(r.note, /MEASURED/);
});

test('attribute caps work at maxSessions', function () {
  const ctx = makeCtx();
  writeSession(ctx, '-r1', 'sess1', [
    userLine('/r1'),
    asstLine('/r1', 'claude-opus-4-8', { input_tokens: 10, output_tokens: 5 }),
  ]);
  writeSession(ctx, '-r2', 'sess2', [
    userLine('/r2'),
    asstLine('/r2', 'claude-opus-4-8', { input_tokens: 10, output_tokens: 5 }),
  ]);
  const r = cost.attribute(ctx, { maxSessions: 1 });
  assert.strictEqual(r.scanned.sessions, 1);
  assert.ok(r.scanned.filesRead <= 1);
  assert.strictEqual(r.capped, true);
});

test('attribute flags truncated transcripts (bounded read) without throwing', function () {
  const ctx = makeCtx();
  const dir = path.join(ctx.home, '.claude', 'projects', '-big');
  fs.mkdirSync(dir, { recursive: true });
  const head =
    JSON.stringify(userLine('/big')) +
    '\n' +
    JSON.stringify(asstLine('/big', 'claude-opus-4-8', { input_tokens: 100, output_tokens: 100 })) +
    '\n';
  const padding = ('x'.repeat(200) + '\n').repeat(1000); // ~200KB of junk lines
  fs.writeFileSync(path.join(dir, 'sessBig.jsonl'), head + padding);
  const r = cost.attribute(ctx, { maxBytesPerFile: 70000 }); // floor-clamped; file is far bigger
  assert.strictEqual(r.scanned.truncatedFiles, 1);
  assert.strictEqual(r.byCwd.length, 1);
  assert.strictEqual(r.byCwd[0].tokens.input, 100); // head line still counted
});

test('attribute is prototype-pollution safe against a hostile cwd', function () {
  const ctx = makeCtx();
  writeSession(ctx, '-evil', 'sessE', [
    userLine('__proto__'),
    asstLine('__proto__', 'claude-opus-4-8', { input_tokens: 10, output_tokens: 10 }),
  ]);
  const r = cost.attribute(ctx);
  assert.strictEqual({}.sessions, undefined, 'no prototype pollution');
  assert.ok(
    r.byCwd.some(function (b) {
      return b.cwd === '__proto__';
    }),
  );
});

test('attribute on an empty projects tree returns an empty result', function () {
  const ctx = makeCtx();
  const r = cost.attribute(ctx);
  assert.deepStrictEqual(r.byCwd, []);
  assert.strictEqual(r.totals.costUSD, 0);
  assert.strictEqual(r.scanned.sessions, 0);
});

test('attribute uses fallback pricing for an unknown model and says so', function () {
  const ctx = makeCtx();
  writeSession(ctx, '-mystery', 'sessM', [
    userLine('/mystery'),
    asstLine('/mystery', 'some-future-model', { input_tokens: 1e5, output_tokens: 1e5 }),
  ]);
  const r = cost.attribute(ctx);
  assert.strictEqual(r.byCwd[0].estimate, true);
  assert.strictEqual(r.byCwd[0].models['some-future-model'].fallbackPrice, true);
  assert.strictEqual(r.byCwd[0].costUSD, 3); // fallback opus-tier 5/25
  assert.match(r.note, /fallback pricing/);
});

test('attribute costs each transcript line on its own (200K + fast + 1h cache)', function () {
  const ctx = makeCtx();
  writeSession(ctx, '-big', 'sessBig', [
    userLine('/big'),
    // one long-context request: 250K input -> premium on the whole request
    asstLine('/big', 'claude-sonnet-4-5', { input_tokens: 250000, output_tokens: 1000 }),
    // one small request: no premium
    asstLine('/big', 'claude-opus-4-8', { input_tokens: 1000, output_tokens: 1000 }),
    // one fast request with a 1-hour cache write
    asstLine('/big', 'claude-opus-4-8', {
      input_tokens: 0,
      output_tokens: 0,
      cache_creation_input_tokens: 1000,
      cache_creation: { ephemeral_1h_input_tokens: 1000 },
      speed: 'fast',
    }),
  ]);
  const r = cost.attribute(ctx);
  const expected = 0.25 * 6 + 0.001 * 22.5 + 0.001 * 5 + 0.001 * 25 + 0.001 * 10 * 6;
  assert.ok(close(r.byCwd[0].costUSD, expected), 'got ' + r.byCwd[0].costUSD + ' want ' + expected);
  assert.strictEqual(r.byCwd[0].models['claude-opus-4-8'].tokens.cacheCreation1h, 1000);
  assert.strictEqual(r.byCwd[0].tokens.cacheCreation, 0); // the 1h share is reported once, separately
});

// ---- fmt helpers ------------------------------------------------------------

test('fmtUsd formats across magnitudes', function () {
  assert.strictEqual(cost.fmtUsd(0), '$0.00');
  assert.strictEqual(cost.fmtUsd(0.0001), '$0.0001');
  assert.strictEqual(cost.fmtUsd(12.5), '$12.50');
  assert.strictEqual(cost.fmtUsd(1234), '$1,234');
  assert.strictEqual(cost.fmtUsd(NaN), '$?');
});

test('fmtEta formats minutes and handles null/now', function () {
  assert.strictEqual(cost.fmtEta(null), '-');
  assert.strictEqual(cost.fmtEta(0), 'now');
  assert.strictEqual(cost.fmtEta(30), '30m');
  assert.strictEqual(cost.fmtEta(90), '1h 30m');
  assert.strictEqual(cost.fmtEta(1500), '1d 1h');
});
