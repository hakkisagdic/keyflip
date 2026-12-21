// CONFIG (E4): a validated, namespaced SETTINGS store at <configDir>/config.json.
// A hermetic makeCtx() gives each test a fresh temp configDir; config.json is the
// only state. Covers the happy path (get/getAll/set/unset/describe, coercion of
// CLI strings, persistence, 0600) plus hostile input (unknown keys, bad types,
// out-of-range, control chars, prototype pollution, corrupt file). No network, no
// real credential store, no clock — every read/write is local + deterministic.
// The enum machinery is exercised through autoswitch.strategy and the int bounds
// through usage.cacheTtlSeconds (ui.theme + security.relockMinutes were removed as
// inert settings — see the cleanup commit).
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import * as config from '../src/config.js';
import { makeCtx } from './helpers.js';

function cpath(ctx) {
  return path.join(ctx.configDir, 'config.json');
}

// ---- defaults / describe ----------------------------------------------------

test('get returns the schema default when nothing is stored (no file created)', function () {
  const ctx = makeCtx();
  assert.strictEqual(config.get(ctx, 'autoswitch.threshold'), 95);
  assert.strictEqual(config.get(ctx, 'notify.desktop'), false);
  assert.strictEqual(config.get(ctx, 'autoswitch.strategy'), 'best');
  assert.strictEqual(config.get(ctx, 'ui.color'), true);
  assert.strictEqual(config.get(ctx, 'autoswitch.group'), '');
  assert.strictEqual(fs.existsSync(cpath(ctx)), false, 'a pure read never creates the file');
});

test('getAll merges defaults for every known key and is null-prototype', function () {
  const ctx = makeCtx();
  const all = config.getAll(ctx);
  assert.strictEqual(Object.getPrototypeOf(all), null, 'effective map is null-proto');
  assert.strictEqual(all['autoswitch.threshold'], 95);
  assert.strictEqual(all['usage.cacheTtlSeconds'], 60);
  // exactly the declared keys, nothing else
  assert.deepStrictEqual(Object.keys(all).sort(), Object.keys(config.describe()).sort());
});

test('describe returns a safe COPY — mutating it never touches the live schema', function () {
  const d = config.describe();
  assert.strictEqual(Object.getPrototypeOf(d), null);
  assert.strictEqual(d['autoswitch.threshold'].type, 'int');
  assert.strictEqual(d['autoswitch.threshold'].min, 0);
  assert.strictEqual(d['autoswitch.threshold'].max, 100);
  assert.deepStrictEqual(d['autoswitch.strategy'].values, ['best', 'next-available', 'soonest-reset']);
  // tamper with the returned copy...
  d['autoswitch.threshold'].default = 999;
  d['autoswitch.strategy'].values.push('bogus');
  const fresh = config.describe();
  assert.strictEqual(fresh['autoswitch.threshold'].default, 95, 'live default untouched');
  assert.deepStrictEqual(
    fresh['autoswitch.strategy'].values,
    ['best', 'next-available', 'soonest-reset'],
    'live enum values untouched',
  );
  assert.deepStrictEqual(config.STRATEGIES, ['best', 'next-available', 'soonest-reset'], 'the shared list too');
});

// ---- set: coercion of CLI strings ------------------------------------------

test('set coerces an int string, returns the typed value, persists, and getAll reflects it', function () {
  const ctx = makeCtx();
  assert.strictEqual(config.set(ctx, 'autoswitch.threshold', '75'), 75, 'returns coerced number');
  assert.strictEqual(config.get(ctx, 'autoswitch.threshold'), 75);
  // stored as a real JSON number, not a string
  const raw = JSON.parse(fs.readFileSync(cpath(ctx), 'utf8'));
  assert.strictEqual(raw['autoswitch.threshold'], 75);
  assert.strictEqual(config.getAll(ctx)['autoswitch.threshold'], 75);
});

test('set coerces bool from many truthy/falsy spellings', function () {
  const ctx = makeCtx();
  ['true', '1', 'yes', 'on', 'TRUE', 'On'].forEach(function (t) {
    assert.strictEqual(config.set(ctx, 'notify.desktop', t), true, t + ' -> true');
  });
  ['false', '0', 'no', 'off', 'OFF'].forEach(function (t) {
    assert.strictEqual(config.set(ctx, 'notify.desktop', t), false, t + ' -> false');
  });
  assert.strictEqual(config.get(ctx, 'notify.desktop'), false);
});

test('set accepts native scalars too (String()-coerced), not only strings', function () {
  const ctx = makeCtx();
  assert.strictEqual(config.set(ctx, 'autoswitch.threshold', 42), 42, 'number 42 -> 42');
  assert.strictEqual(config.set(ctx, 'notify.desktop', true), true, 'boolean true -> true');
  assert.strictEqual(config.set(ctx, 'usage.cacheTtlSeconds', 0), 0, 'zero is a valid in-range int');
});

test('set validates enum and string values', function () {
  const ctx = makeCtx();
  assert.strictEqual(config.set(ctx, 'autoswitch.strategy', 'next-available'), 'next-available');
  assert.strictEqual(config.get(ctx, 'autoswitch.strategy'), 'next-available');
  assert.strictEqual(config.set(ctx, 'autoswitch.group', 'work'), 'work');
  assert.strictEqual(config.set(ctx, 'autoswitch.group', ''), '', 'empty string is allowed');
});

test('int bounds are inclusive at both ends', function () {
  const ctx = makeCtx();
  assert.strictEqual(config.set(ctx, 'autoswitch.threshold', '0'), 0);
  assert.strictEqual(config.set(ctx, 'autoswitch.threshold', '100'), 100);
  assert.strictEqual(config.set(ctx, 'usage.cacheTtlSeconds', '3600'), 3600);
});

// ---- unset ------------------------------------------------------------------

test('unset reverts to default and reports whether an override was present', function () {
  const ctx = makeCtx();
  config.set(ctx, 'autoswitch.strategy', 'next-available');
  assert.strictEqual(config.get(ctx, 'autoswitch.strategy'), 'next-available');
  assert.strictEqual(config.unset(ctx, 'autoswitch.strategy'), true, 'reports it removed an override');
  assert.strictEqual(config.get(ctx, 'autoswitch.strategy'), 'best', 'back to default');
  assert.strictEqual(config.unset(ctx, 'autoswitch.strategy'), false, 'no-op when already default');
});

test('setting one key preserves the others and stores keys sorted', function () {
  const ctx = makeCtx();
  config.set(ctx, 'autoswitch.strategy', 'next-available');
  config.set(ctx, 'autoswitch.threshold', '80');
  config.set(ctx, 'notify.desktop', 'on');
  const raw = fs.readFileSync(cpath(ctx), 'utf8');
  const parsed = JSON.parse(raw);
  assert.deepStrictEqual(parsed, {
    'autoswitch.strategy': 'next-available',
    'autoswitch.threshold': 80,
    'notify.desktop': true,
  });
  assert.deepStrictEqual(
    Object.keys(parsed),
    ['autoswitch.strategy', 'autoswitch.threshold', 'notify.desktop'],
    'keys written sorted',
  );
});

test('readAll returns only stored overrides (null-proto), not defaults', function () {
  const ctx = makeCtx();
  assert.strictEqual(Object.getPrototypeOf(config.readAll(ctx)), null);
  assert.deepStrictEqual(Object.keys(config.readAll(ctx)), []);
  config.set(ctx, 'ui.color', 'false');
  assert.deepStrictEqual(config.readAll(ctx), Object.assign(Object.create(null), { 'ui.color': false }));
});

// ---- hostile: unknown keys --------------------------------------------------

test('hostile: unknown key is rejected by get/set/unset (nothing written)', function () {
  const ctx = makeCtx();
  assert.throws(function () {
    config.get(ctx, 'does.not.exist');
  }, /unknown config key/);
  assert.throws(function () {
    config.set(ctx, 'does.not.exist', 'x');
  }, /unknown config key/);
  assert.throws(function () {
    config.unset(ctx, 'does.not.exist');
  }, /unknown config key/);
  assert.throws(
    function () {
      config.get(ctx, '__proto__');
    },
    /unknown config key/,
    'reserved key is not known',
  );
  assert.strictEqual(fs.existsSync(cpath(ctx)), false, 'no write on rejection');
});

// ---- hostile: bad types / ranges -------------------------------------------

test('hostile: bad type or out-of-range value throws and never writes', function () {
  const ctx = makeCtx();
  assert.throws(function () {
    config.set(ctx, 'autoswitch.threshold', 'abc');
  }, /expected an integer/);
  assert.throws(function () {
    config.set(ctx, 'autoswitch.threshold', '9.5');
  }, /expected an integer/);
  assert.throws(function () {
    config.set(ctx, 'autoswitch.threshold', '150');
  }, /must be <= 100/);
  assert.throws(function () {
    config.set(ctx, 'autoswitch.threshold', '-1');
  }, /must be >= 0/);
  assert.throws(function () {
    config.set(ctx, 'usage.cacheTtlSeconds', '5000');
  }, /must be <= 3600/);
  assert.throws(function () {
    config.set(ctx, 'notify.desktop', 'maybe');
  }, /expected a boolean/);
  assert.throws(function () {
    config.set(ctx, 'autoswitch.strategy', 'purple');
  }, /must be one of/);
  assert.throws(function () {
    config.set(ctx, 'autoswitch.threshold', null);
  }, /a value is required/);
  assert.throws(function () {
    config.set(ctx, 'autoswitch.threshold', undefined);
  }, /a value is required/);
  assert.strictEqual(fs.existsSync(cpath(ctx)), false, 'no write on any rejection');
});

test('hostile: string value rejects control chars and over-length input', function () {
  const ctx = makeCtx();
  assert.throws(
    function () {
      config.set(ctx, 'autoswitch.group', 'ab');
    },
    /control characters/,
    'ANSI ESC refused',
  );
  assert.throws(
    function () {
      config.set(ctx, 'autoswitch.group', 'a\nb');
    },
    /control characters/,
    'newline refused',
  );
  assert.throws(function () {
    config.set(ctx, 'autoswitch.group', 'x'.repeat(1025));
  }, /too long/);
  assert.strictEqual(fs.existsSync(cpath(ctx)), false);
});

// ---- hostile: tampered / corrupt file --------------------------------------

test('hostile: a tampered config.json cannot pollute prototypes and bad entries are dropped', function () {
  const ctx = makeCtx();
  fs.writeFileSync(
    cpath(ctx),
    JSON.stringify({
      __proto__: { polluted: true },
      constructor: 'nope',
      'autoswitch.threshold': 55, // valid -> survives
      'autoswitch.strategy': 'bogus', // invalid enum -> dropped (default)
      'usage.cacheTtlSeconds': 99999, // out of range -> dropped (default)
      'ui.color': 5, // wrong type (not bool) -> dropped
      'notify.desktop': 'true', // wrong type (string not bool) -> dropped
      'totally.unknown': 1, // unknown key -> dropped
    }),
  );
  const all = config.readAll(ctx);
  assert.strictEqual(Object.getPrototypeOf(all), null, 'readAll is null-proto');
  assert.strictEqual({}.polluted, undefined, 'Object.prototype was not polluted');
  assert.deepStrictEqual(Object.keys(all), ['autoswitch.threshold'], 'only the valid override survives');
  assert.strictEqual(all['autoswitch.threshold'], 55);
  // effective values fall back to defaults for every dropped/invalid key
  assert.strictEqual(config.get(ctx, 'autoswitch.strategy'), 'best');
  assert.strictEqual(config.get(ctx, 'usage.cacheTtlSeconds'), 60);
  assert.strictEqual(config.get(ctx, 'ui.color'), true);
  assert.strictEqual(config.get(ctx, 'notify.desktop'), false);
});

test('a subsequent set rewrites the file clean — junk/invalid keys are pruned', function () {
  const ctx = makeCtx();
  fs.writeFileSync(
    cpath(ctx),
    JSON.stringify({
      'autoswitch.strategy': 'best', // valid, kept
      'bad.key': 1, // unknown, pruned
      'ui.color': 'yes', // wrong stored type, pruned then irrelevant
    }),
  );
  config.set(ctx, 'autoswitch.threshold', '70');
  const parsed = JSON.parse(fs.readFileSync(cpath(ctx), 'utf8'));
  assert.deepStrictEqual(
    parsed,
    { 'autoswitch.strategy': 'best', 'autoswitch.threshold': 70 },
    'only valid keys survive the rewrite',
  );
});

test('corrupt config.json: reads degrade to defaults, but writes REFUSE to clobber', function () {
  const ctx = makeCtx();
  fs.writeFileSync(cpath(ctx), '{ this is not json');
  assert.deepStrictEqual(config.readAll(ctx), Object.create(null), 'read degrades to empty');
  assert.strictEqual(config.get(ctx, 'autoswitch.strategy'), 'best', 'get falls back to default');
  assert.throws(
    function () {
      config.set(ctx, 'autoswitch.strategy', 'next-available');
    },
    /not valid JSON/,
    'set refuses to overwrite a corrupt file',
  );
  assert.throws(
    function () {
      config.unset(ctx, 'autoswitch.strategy');
    },
    /not valid JSON/,
    'unset refuses too',
  );
  assert.strictEqual(fs.readFileSync(cpath(ctx), 'utf8'), '{ this is not json', 'corrupt file left untouched');
});

// ---- persistence / permissions ---------------------------------------------

test('values persist across a fresh module read of the same configDir', function () {
  const ctx = makeCtx();
  config.set(ctx, 'autoswitch.strategy', 'next-available');
  config.set(ctx, 'autoswitch.threshold', '65');
  const ctx2 = makeCtx({ home: ctx.home }); // reuse the same home/configDir
  assert.strictEqual(config.get(ctx2, 'autoswitch.strategy'), 'next-available');
  assert.strictEqual(config.get(ctx2, 'autoswitch.threshold'), 65);
});

test('config.json is written with 0600 permissions', function () {
  const ctx = makeCtx();
  config.set(ctx, 'autoswitch.strategy', 'next-available');
  const mode = fs.statSync(cpath(ctx)).mode & 0o777;
  if (process.platform !== 'win32') assert.strictEqual(mode, 0o600);
});

// ---- #35 threads -------------------------------------------------------------
// `threads.mirror` is the only user-facing switch in this store that turns on WRITING CONVERSATION
// TEXT to disk. So it defaults off, and it is a strict bool: the CLI spellings ('true', '0', 'off')
// are honored, and anything else is REFUSED rather than silently coerced — a typo that quietly
// turned the mirror on would put pasted keys into a file the user thinks is pointers-only.

test('threads.mirror defaults OFF and only a real bool turns it on', function () {
  const ctx = makeCtx();
  assert.strictEqual(config.get(ctx, 'threads.mirror'), false, 'pointers-only is the default state');
  assert.strictEqual(config.describe()['threads.mirror'].type, 'bool');
  assert.strictEqual(config.set(ctx, 'threads.mirror', 'true'), true);
  assert.strictEqual(config.get(ctx, 'threads.mirror'), true);
  assert.strictEqual(config.set(ctx, 'threads.mirror', 'false'), false);
  assert.strictEqual(config.get(ctx, 'threads.mirror'), false, '"false" is off, not merely non-empty');
  assert.throws(function () {
    config.set(ctx, 'threads.mirror', 'maybe');
  }, 'a non-bool is refused, not coerced to true');
  config.set(ctx, 'threads.mirror', 'true');
  assert.strictEqual(config.unset(ctx, 'threads.mirror'), true, 'an override was present');
  assert.strictEqual(config.get(ctx, 'threads.mirror'), false, 'and it is back to pointers-only');
});

test('threads.mergeMaxMiB is a bounded int — no unbounded "read it all"', function () {
  const ctx = makeCtx();
  const d = config.describe()['threads.mergeMaxMiB'];
  assert.strictEqual(d.type, 'int');
  assert.strictEqual(d.default, 8);
  assert.strictEqual(d.min, 1);
  assert.strictEqual(d.max, 512);
  assert.strictEqual(config.set(ctx, 'threads.mergeMaxMiB', '64'), 64, 'CLI strings coerce');
  assert.throws(function () {
    config.set(ctx, 'threads.mergeMaxMiB', '0');
  }, 'a zero cap would read nothing at all');
  assert.throws(function () {
    config.set(ctx, 'threads.mergeMaxMiB', '4096');
  }, 'a 4 GiB cap is an out-of-memory waiting for a 24 MB paste');
});

test('conv.profanityFilter defaults ON and coerces on/off/true/false', function () {
  const ctx = makeCtx();
  assert.strictEqual(config.get(ctx, 'conv.profanityFilter'), true);
  assert.strictEqual(config.describe()['conv.profanityFilter'].type, 'bool');
  assert.strictEqual(config.set(ctx, 'conv.profanityFilter', 'off'), false);
  assert.strictEqual(config.get(ctx, 'conv.profanityFilter'), false);
  assert.strictEqual(config.set(ctx, 'conv.profanityFilter', 'on'), true);
  assert.strictEqual(config.get(ctx, 'conv.profanityFilter'), true);
  assert.strictEqual(config.set(ctx, 'conv.profanityFilter', 'false'), false);
  assert.strictEqual(config.get(ctx, 'conv.profanityFilter'), false);
  assert.strictEqual(config.unset(ctx, 'conv.profanityFilter'), true);
  assert.strictEqual(config.get(ctx, 'conv.profanityFilter'), true);
});

test('conv.profanityModel defaults to off, accepts model ids, rejects control chars, and unset reverts', function () {
  const ctx = makeCtx();
  assert.strictEqual(config.get(ctx, 'conv.profanityModel'), 'off');
  assert.strictEqual(config.describe()['conv.profanityModel'].type, 'string');
  assert.strictEqual(
    config.set(ctx, 'conv.profanityModel', 'Horizon-Labs/multilingual-toxicity-small'),
    'Horizon-Labs/multilingual-toxicity-small',
  );
  assert.strictEqual(config.get(ctx, 'conv.profanityModel'), 'Horizon-Labs/multilingual-toxicity-small');
  assert.throws(function () {
    config.set(ctx, 'conv.profanityModel', 'bad\nmodel');
  }, /control characters/);
  assert.strictEqual(config.unset(ctx, 'conv.profanityModel'), true);
  assert.strictEqual(config.get(ctx, 'conv.profanityModel'), 'off');
});

test('conv.profanityThreshold is a bounded float (0..1, default 0.8)', function () {
  const ctx = makeCtx();
  const d = config.describe()['conv.profanityThreshold'];
  assert.strictEqual(d.type, 'float');
  assert.strictEqual(d.default, 0.8);
  assert.strictEqual(d.min, 0);
  assert.strictEqual(d.max, 1);
  assert.strictEqual(config.get(ctx, 'conv.profanityThreshold'), 0.8);

  assert.strictEqual(config.set(ctx, 'conv.profanityThreshold', '0'), 0);
  assert.strictEqual(config.set(ctx, 'conv.profanityThreshold', '0.5'), 0.5);
  assert.strictEqual(config.set(ctx, 'conv.profanityThreshold', '0.85'), 0.85);
  assert.strictEqual(config.set(ctx, 'conv.profanityThreshold', '.5'), 0.5);
  assert.strictEqual(config.set(ctx, 'conv.profanityThreshold', '1'), 1);
  assert.strictEqual(config.set(ctx, 'conv.profanityThreshold', 0.75), 0.75);
  assert.strictEqual(config.get(ctx, 'conv.profanityThreshold'), 0.75);

  ['abc', 'NaN', 'Infinity', ''].forEach(function (bad) {
    assert.throws(function () {
      config.set(ctx, 'conv.profanityThreshold', bad);
    }, /expected a number/);
  });
  assert.throws(function () {
    config.set(ctx, 'conv.profanityThreshold', '-0.1');
  }, /must be >= 0/);
  assert.throws(function () {
    config.set(ctx, 'conv.profanityThreshold', '1.1');
  }, /must be <= 1/);

  // Tampered JSON drops out-of-range / non-finite float back to 0.8
  fs.writeFileSync(
    cpath(ctx),
    JSON.stringify({
      'conv.profanityThreshold': 1.5,
      'conv.profanityModel': 'Horizon-Labs/multilingual-toxicity-small',
    }),
  );
  assert.strictEqual(config.get(ctx, 'conv.profanityThreshold'), 0.8);
  assert.strictEqual(config.get(ctx, 'conv.profanityModel'), 'Horizon-Labs/multilingual-toxicity-small');
});

// ---- desktop agent & multi-surface keys (K8) -------------------------------

test('desktop agent, autoswitch, and agent.* keys have expected schemas and defaults', function () {
  const ctx = makeCtx();
  try {
    const d = config.describe();
    assert.deepStrictEqual(d['autoswitch.strategy'].values, ['best', 'next-available', 'soonest-reset']);
    assert.strictEqual(config.get(ctx, 'autoswitch.strategy'), 'best', 'the default stays best');
    config.set(ctx, 'autoswitch.strategy', 'soonest-reset');
    assert.strictEqual(config.get(ctx, 'autoswitch.strategy'), 'soonest-reset');
    config.unset(ctx, 'autoswitch.strategy');

    assert.strictEqual(d['autoswitch.resetSeed'].type, 'string');
    assert.strictEqual(config.get(ctx, 'autoswitch.resetSeed'), '');

    assert.strictEqual(d['desktop.agent'].type, 'bool');
    assert.strictEqual(config.get(ctx, 'desktop.agent'), false);

    assert.strictEqual(d['desktop.turnWaitSeconds'].type, 'int');
    assert.strictEqual(d['desktop.turnWaitSeconds'].min, 0);
    assert.strictEqual(d['desktop.turnWaitSeconds'].max, 86400);
    assert.strictEqual(config.get(ctx, 'desktop.turnWaitSeconds'), 600);

    assert.strictEqual(d['desktop.minSwitchIntervalHours'].type, 'int');
    assert.strictEqual(d['desktop.minSwitchIntervalHours'].min, 0);
    assert.strictEqual(d['desktop.minSwitchIntervalHours'].max, 168);
    assert.strictEqual(config.get(ctx, 'desktop.minSwitchIntervalHours'), 12);

    assert.strictEqual(d['desktop.resumeAfterSwitch'].type, 'bool');
    assert.strictEqual(config.get(ctx, 'desktop.resumeAfterSwitch'), true);
    assert.strictEqual(d['desktop.ignoreBusyTaskNames'].type, 'stringArray');
    assert.deepStrictEqual(config.get(ctx, 'desktop.ignoreBusyTaskNames'), ['keyflip-desktop-resume']);
    config.set(ctx, 'desktop.ignoreBusyTaskNames', '["a","b"]');
    assert.deepStrictEqual(config.get(ctx, 'desktop.ignoreBusyTaskNames'), ['a', 'b']);
    config.unset(ctx, 'desktop.ignoreBusyTaskNames');

    assert.strictEqual(d['autoswitch.soonestMarginHours'].type, 'int');
    assert.strictEqual(d['autoswitch.soonestMarginHours'].min, 0);
    assert.strictEqual(d['autoswitch.soonestMarginHours'].max, 168);
    assert.strictEqual(config.get(ctx, 'autoswitch.soonestMarginHours'), 6);

    assert.strictEqual(d['autoswitch.surfaces'].type, 'string');
    assert.strictEqual(config.get(ctx, 'autoswitch.surfaces'), 'claude');

    assert.strictEqual(d['autoswitch.antigravity.pool'].type, 'string');
    assert.strictEqual(config.get(ctx, 'autoswitch.antigravity.pool'), 'gemini');

    assert.strictEqual(d['autoswitch.antigravity.threshold'].type, 'int');
    assert.strictEqual(d['autoswitch.antigravity.threshold'].min, 0);
    assert.strictEqual(d['autoswitch.antigravity.threshold'].max, 100);
    assert.strictEqual(config.get(ctx, 'autoswitch.antigravity.threshold'), 95);

    assert.strictEqual(d['autoswitch.tickMaxSeconds'].type, 'int');
    assert.strictEqual(d['autoswitch.tickMaxSeconds'].min, 0);
    assert.strictEqual(d['autoswitch.tickMaxSeconds'].max, 3600);
    assert.strictEqual(config.get(ctx, 'autoswitch.tickMaxSeconds'), 240);
    assert.strictEqual(config.set(ctx, 'autoswitch.tickMaxSeconds', '0'), 0);
    config.unset(ctx, 'autoswitch.tickMaxSeconds');

    assert.strictEqual(d['autoswitch.warmCacheWaitSeconds'].type, 'int');
    assert.strictEqual(config.get(ctx, 'autoswitch.warmCacheWaitSeconds'), 0, 'off unless asked for');

    assert.strictEqual(d['autoswitch.unknownTarget'].type, 'enum');
    assert.deepStrictEqual(d['autoswitch.unknownTarget'].values, ['never', 'guarded']);
    assert.strictEqual(config.get(ctx, 'autoswitch.unknownTarget'), 'never');
    assert.strictEqual(config.set(ctx, 'autoswitch.unknownTarget', 'guarded'), 'guarded');
    assert.throws(function () {
      config.set(ctx, 'autoswitch.unknownTarget', 'always');
    }, /must be one of/);
    config.unset(ctx, 'autoswitch.unknownTarget');

    assert.strictEqual(d['agent.endpoint'].type, 'string');
    assert.strictEqual(config.get(ctx, 'agent.endpoint'), 'http://127.0.0.1:8787');

    assert.strictEqual(d['agent.decisionModel'].type, 'string');
    assert.strictEqual(config.get(ctx, 'agent.decisionModel'), '');

    assert.strictEqual(d['agent.decisionTimeoutMs'].type, 'int');
    assert.strictEqual(d['agent.decisionTimeoutMs'].min, 100);
    assert.strictEqual(d['agent.decisionTimeoutMs'].max, 30000);
    assert.strictEqual(config.get(ctx, 'agent.decisionTimeoutMs'), 2000);

    assert.strictEqual(d['agent.shadow'].type, 'bool');
    assert.strictEqual(config.get(ctx, 'agent.shadow'), true);

    assert.throws(function () {
      config.set(ctx, 'desktop.turnWaitSeconds', '-1');
    }, /must be >= 0/);
    assert.throws(function () {
      config.set(ctx, 'desktop.minSwitchIntervalHours', '-1');
    }, /must be >= 0/);
    assert.throws(function () {
      config.set(ctx, 'agent.decisionTimeoutMs', '50');
    }, /must be >= 100/);
  } finally {
    fs.rmSync(ctx.home, { recursive: true, force: true });
  }
});

test('K8 CLI: keyflip config set desktop.agent true -> get returns true; negative turnWaitSeconds refused', function () {
  const ctx = makeCtx();
  try {
    const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'keyflip.js');
    const env = Object.assign({}, process.env, {
      HOME: ctx.home,
      XDG_CONFIG_HOME: path.join(ctx.home, '.config'),
      KEYFLIP_CONFIG_DIR: ctx.configDir,
      KEYFLIP_TEST_OFFLINE: '1',
    });
    const setRes = spawnSync(process.execPath, [BIN, 'config', 'set', 'desktop.agent', 'true'], {
      encoding: 'utf8',
      env: env,
    });
    assert.strictEqual(setRes.status, 0, setRes.stderr);
    const getRes = spawnSync(process.execPath, [BIN, 'config', 'get', 'desktop.agent'], {
      encoding: 'utf8',
      env: env,
    });
    assert.strictEqual(getRes.status, 0, getRes.stderr);
    assert.ok(/\btrue\b/.test(getRes.stdout), getRes.stdout);

    const badRes = spawnSync(process.execPath, [BIN, 'config', 'set', 'desktop.turnWaitSeconds', '-1'], {
      encoding: 'utf8',
      env: env,
    });
    assert.notStrictEqual(badRes.status, 0, 'negative turnWaitSeconds must be refused');
  } finally {
    fs.rmSync(ctx.home, { recursive: true, force: true });
  }
});

test('runner.keepDoneHours is a non-negative number (default 12) and rejects negative or non-number input', function () {
  const ctx = makeCtx();
  try {
    const d = config.describe()['runner.keepDoneHours'];
    assert.strictEqual(d.type, 'float');
    assert.strictEqual(d.default, 12);
    assert.strictEqual(d.min, 0);
    assert.ok(typeof d.help === 'string' && d.help.length > 0);
    assert.strictEqual(config.get(ctx, 'runner.keepDoneHours'), 12);

    assert.strictEqual(config.set(ctx, 'runner.keepDoneHours', 24), 24);
    assert.strictEqual(config.get(ctx, 'runner.keepDoneHours'), 24);
    assert.strictEqual(config.set(ctx, 'runner.keepDoneHours', '24'), 24);
    assert.strictEqual(config.set(ctx, 'runner.keepDoneHours', 0), 0);
    assert.strictEqual(config.get(ctx, 'runner.keepDoneHours'), 0);
    assert.strictEqual(config.set(ctx, 'runner.keepDoneHours', '1.5'), 1.5);
    assert.strictEqual(config.get(ctx, 'runner.keepDoneHours'), 1.5);

    ['-1', -1, '-0.5'].forEach(function (bad) {
      assert.throws(function () {
        config.set(ctx, 'runner.keepDoneHours', bad);
      }, /must be >= 0/);
    });
    ['abc', 'NaN', 'Infinity', ''].forEach(function (bad) {
      assert.throws(function () {
        config.set(ctx, 'runner.keepDoneHours', bad);
      }, /expected a number/);
    });
    assert.throws(function () {
      config.set(ctx, 'runner.keepDoneHours', null);
    }, /a value is required/);
    assert.throws(function () {
      config.set(ctx, 'runner.keepDoneHours', undefined);
    }, /a value is required/);

    fs.writeFileSync(cpath(ctx), JSON.stringify({ 'runner.keepDoneHours': -5 }));
    assert.strictEqual(config.get(ctx, 'runner.keepDoneHours'), 12);
    fs.writeFileSync(cpath(ctx), JSON.stringify({ 'runner.keepDoneHours': 'bogus' }));
    assert.strictEqual(config.get(ctx, 'runner.keepDoneHours'), 12);

    config.set(ctx, 'runner.keepDoneHours', 24);
    assert.strictEqual(config.unset(ctx, 'runner.keepDoneHours'), true);
    assert.strictEqual(config.get(ctx, 'runner.keepDoneHours'), 12);
  } finally {
    fs.rmSync(ctx.home, { recursive: true, force: true });
  }
});

test('FAB-3522: conv.sourceBudget and conv.maxLoadFactor defaults and bounds', function () {
  const ctx = makeCtx();
  try {
    const d = config.describe();
    assert.strictEqual(d['conv.sourceBudget'].type, 'int');
    assert.strictEqual(d['conv.sourceBudget'].default, 0);
    assert.strictEqual(d['conv.sourceBudget'].min, 0);
    assert.strictEqual(d['conv.sourceBudget'].max, 10000000);
    assert.strictEqual(config.get(ctx, 'conv.sourceBudget'), 0);
    assert.strictEqual(config.set(ctx, 'conv.sourceBudget', '50'), 50);
    assert.strictEqual(config.set(ctx, 'conv.sourceBudget', '0'), 0);
    assert.throws(function () {
      config.set(ctx, 'conv.sourceBudget', '-1');
    }, /must be >= 0/);
    assert.throws(function () {
      config.set(ctx, 'conv.sourceBudget', '10000001');
    }, /must be <= 10000000/);

    assert.strictEqual(d['conv.maxLoadFactor'].type, 'float');
    assert.strictEqual(d['conv.maxLoadFactor'].default, 0);
    assert.strictEqual(config.get(ctx, 'conv.maxLoadFactor'), 0);
    assert.match(d['conv.maxLoadFactor'].help, /GPU embedding/i);
    assert.match(d['conv.maxLoadFactor'].help, /runnable process/i);
  } finally {
    fs.rmSync(ctx.home, { recursive: true, force: true });
  }
});

test('FAB-3535: runner.maxJobs defaults to 0, bounds 0..512, rejects -1 and 513', function () {
  const ctx = makeCtx();
  try {
    const d = config.describe()['runner.maxJobs'];
    assert.strictEqual(d.type, 'int');
    assert.strictEqual(d.default, 0);
    assert.strictEqual(d.min, 0);
    assert.strictEqual(d.max, 512);
    assert.match(d.help, /light/i);
    assert.match(d.help, /next pass/i);
    assert.strictEqual(config.get(ctx, 'runner.maxJobs'), 0);

    assert.strictEqual(config.set(ctx, 'runner.maxJobs', 0), 0);
    assert.strictEqual(config.set(ctx, 'runner.maxJobs', '8'), 8);
    assert.strictEqual(config.get(ctx, 'runner.maxJobs'), 8);
    assert.strictEqual(config.set(ctx, 'runner.maxJobs', 512), 512);
    assert.strictEqual(config.get(ctx, 'runner.maxJobs'), 512);

    ['-1', -1].forEach(function (bad) {
      assert.throws(function () {
        config.set(ctx, 'runner.maxJobs', bad);
      }, /must be >= 0/);
    });
    ['513', 513].forEach(function (bad) {
      assert.throws(function () {
        config.set(ctx, 'runner.maxJobs', bad);
      }, /must be <= 512/);
    });
    ['1.5', 'abc', ''].forEach(function (bad) {
      assert.throws(function () {
        config.set(ctx, 'runner.maxJobs', bad);
      }, /expected an integer/);
    });
    assert.throws(function () {
      config.set(ctx, 'runner.maxJobs', null);
    }, /a value is required/);
    assert.throws(function () {
      config.set(ctx, 'runner.maxJobs', undefined);
    }, /a value is required/);

    fs.writeFileSync(cpath(ctx), JSON.stringify({ 'runner.maxJobs': -1 }));
    assert.strictEqual(config.get(ctx, 'runner.maxJobs'), 0);
    fs.writeFileSync(cpath(ctx), JSON.stringify({ 'runner.maxJobs': 513 }));
    assert.strictEqual(config.get(ctx, 'runner.maxJobs'), 0);
    fs.writeFileSync(cpath(ctx), JSON.stringify({ 'runner.maxJobs': 'bogus' }));
    assert.strictEqual(config.get(ctx, 'runner.maxJobs'), 0);

    config.set(ctx, 'runner.maxJobs', 4);
    assert.strictEqual(config.unset(ctx, 'runner.maxJobs'), true);
    assert.strictEqual(config.get(ctx, 'runner.maxJobs'), 0);
  } finally {
    fs.rmSync(ctx.home, { recursive: true, force: true });
  }
});

test('backups.keep and backups.trashAfterDays enforce schema defaults and bounds', function () {
  const ctx = makeCtx();
  try {
    const desc = config.describe();
    assert.strictEqual(desc['backups.keep'].type, 'int');
    assert.strictEqual(desc['backups.keep'].default, 3);
    assert.strictEqual(desc['backups.keep'].min, 1);
    assert.strictEqual(desc['backups.keep'].max, 100);
    assert.ok(desc['backups.keep'].help.length > 0);

    assert.strictEqual(desc['backups.trashAfterDays'].type, 'float');
    assert.strictEqual(desc['backups.trashAfterDays'].default, 7);
    assert.strictEqual(desc['backups.trashAfterDays'].min, 0);
    assert.strictEqual(desc['backups.trashAfterDays'].max, 365);
    assert.ok(desc['backups.trashAfterDays'].help.length > 0);

    assert.strictEqual(config.get(ctx, 'backups.keep'), 3);
    assert.strictEqual(config.get(ctx, 'backups.trashAfterDays'), 7);

    assert.strictEqual(config.set(ctx, 'backups.keep', '5'), 5);
    assert.strictEqual(config.get(ctx, 'backups.keep'), 5);
    assert.throws(() => config.set(ctx, 'backups.keep', 0), /must be >= 1/);
    assert.throws(() => config.set(ctx, 'backups.keep', 101), /must be <= 100/);
    assert.throws(() => config.set(ctx, 'backups.keep', '1.5'), /expected an integer/);
    assert.throws(() => config.set(ctx, 'backups.keep', 'abc'), /expected an integer/);
    assert.strictEqual(config.unset(ctx, 'backups.keep'), true);
    assert.strictEqual(config.get(ctx, 'backups.keep'), 3);

    assert.strictEqual(config.set(ctx, 'backups.trashAfterDays', '0'), 0);
    assert.strictEqual(config.set(ctx, 'backups.trashAfterDays', '1.5'), 1.5);
    assert.strictEqual(config.set(ctx, 'backups.trashAfterDays', 365), 365);
    assert.throws(() => config.set(ctx, 'backups.trashAfterDays', -1), /must be >= 0/);
    assert.throws(() => config.set(ctx, 'backups.trashAfterDays', 366), /must be <= 365/);
    assert.throws(() => config.set(ctx, 'backups.trashAfterDays', 'abc'), /expected a number/);
    assert.strictEqual(config.unset(ctx, 'backups.trashAfterDays'), true);
    assert.strictEqual(config.get(ctx, 'backups.trashAfterDays'), 7);
  } finally {
    fs.rmSync(ctx.home, { recursive: true, force: true });
  }
});

test('conv.embedGateCmd and conv.embedGateEveryS defaults and bounds', function () {
  const ctx = makeCtx();
  try {
    const desc = config.describe();
    assert.strictEqual(desc['conv.embedGateCmd'].type, 'string');
    assert.strictEqual(desc['conv.embedGateCmd'].default, '');
    assert.match(desc['conv.embedGateCmd'].help, /exit 0/i);
    assert.match(desc['conv.embedGateCmd'].help, /exit 1/i);

    assert.strictEqual(desc['conv.embedGateEveryS'].type, 'int');
    assert.strictEqual(desc['conv.embedGateEveryS'].default, 60);
    assert.strictEqual(desc['conv.embedGateEveryS'].min, 10);
    assert.strictEqual(desc['conv.embedGateEveryS'].max, 3600);
    assert.ok(desc['conv.embedGateEveryS'].help.length > 0);

    assert.strictEqual(config.get(ctx, 'conv.embedGateCmd'), '');
    assert.strictEqual(config.get(ctx, 'conv.embedGateEveryS'), 60);

    assert.strictEqual(config.set(ctx, 'conv.embedGateCmd', '/usr/local/bin/check-swap'), '/usr/local/bin/check-swap');
    assert.strictEqual(config.get(ctx, 'conv.embedGateCmd'), '/usr/local/bin/check-swap');
    assert.strictEqual(config.set(ctx, 'conv.embedGateCmd', ''), '');
    assert.strictEqual(config.set(ctx, 'conv.embedGateCmd', '/usr/local/bin/check-swap'), '/usr/local/bin/check-swap');
    assert.strictEqual(config.unset(ctx, 'conv.embedGateCmd'), true);
    assert.strictEqual(config.get(ctx, 'conv.embedGateCmd'), '');
    assert.throws(() => config.set(ctx, 'conv.embedGateCmd', 'bad\ncmd'), /control characters/);

    assert.strictEqual(config.set(ctx, 'conv.embedGateEveryS', '10'), 10);
    assert.strictEqual(config.set(ctx, 'conv.embedGateEveryS', 60), 60);
    assert.strictEqual(config.set(ctx, 'conv.embedGateEveryS', '3600'), 3600);
    assert.strictEqual(config.unset(ctx, 'conv.embedGateEveryS'), true);
    assert.strictEqual(config.get(ctx, 'conv.embedGateEveryS'), 60);

    assert.throws(() => config.set(ctx, 'conv.embedGateEveryS', '9'), /must be >= 10/);
    assert.throws(() => config.set(ctx, 'conv.embedGateEveryS', '3601'), /must be <= 3600/);
    assert.throws(() => config.set(ctx, 'conv.embedGateEveryS', '10.5'), /expected an integer/);
    assert.throws(() => config.set(ctx, 'conv.embedGateEveryS', 'abc'), /expected an integer/);

    fs.writeFileSync(cpath(ctx), JSON.stringify({ 'conv.embedGateEveryS': 5 }));
    assert.strictEqual(config.get(ctx, 'conv.embedGateEveryS'), 60);
    fs.writeFileSync(cpath(ctx), JSON.stringify({ 'conv.embedGateEveryS': 9999 }));
    assert.strictEqual(config.get(ctx, 'conv.embedGateEveryS'), 60);
  } finally {
    fs.rmSync(ctx.home, { recursive: true, force: true });
  }
});

test('FAB-3570: runner.lightPatterns defaults to empty string, round-trips via API and CLI, rejects control chars', function () {
  const ctx = makeCtx();
  try {
    const d = config.describe()['runner.lightPatterns'];
    assert.strictEqual(d.type, 'string');
    assert.strictEqual(d.default, '');
    assert.match(d.help, /comma-separated patterns/i);
    assert.match(d.help, /runner\.maxJobs/);
    assert.match(d.help, /--light/);
    assert.strictEqual(config.get(ctx, 'runner.lightPatterns'), '');

    const sample = '*-bekci.sh,wake-watch.sh,bekle-dosya.sh,first:sleep';
    assert.strictEqual(config.set(ctx, 'runner.lightPatterns', sample), sample);
    assert.strictEqual(config.get(ctx, 'runner.lightPatterns'), sample);
    assert.strictEqual(config.unset(ctx, 'runner.lightPatterns'), true);
    assert.strictEqual(config.get(ctx, 'runner.lightPatterns'), '');

    assert.throws(function () {
      config.set(ctx, 'runner.lightPatterns', 'a\nb');
    }, /control characters/);

    const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'keyflip.js');
    const env = Object.assign({}, process.env, {
      HOME: ctx.home,
      XDG_CONFIG_HOME: path.join(ctx.home, '.config'),
      KEYFLIP_CONFIG_DIR: ctx.configDir,
      KEYFLIP_TEST_OFFLINE: '1',
    });
    const cliVal = '*-bekci.sh,first:sleep';
    const setRes = spawnSync(process.execPath, [BIN, 'config', 'set', 'runner.lightPatterns', cliVal], {
      encoding: 'utf8',
      env: env,
    });
    assert.strictEqual(setRes.status, 0, setRes.stderr);
    const getRes = spawnSync(process.execPath, [BIN, 'config', 'get', 'runner.lightPatterns'], {
      encoding: 'utf8',
      env: env,
    });
    assert.strictEqual(getRes.status, 0, getRes.stderr);
    assert.ok(getRes.stdout.includes(cliVal), getRes.stdout);
  } finally {
    fs.rmSync(ctx.home, { recursive: true, force: true });
  }
});

test('FAB-3871: pools.copilotMonthlyLimit and pools.parkPatterns validation', function () {
  const ctx = makeCtx();
  try {
    const desc = config.describe();
    assert.strictEqual(desc['pools.copilotMonthlyLimit'].type, 'int');
    assert.strictEqual(desc['pools.copilotMonthlyLimit'].default, 0);
    assert.strictEqual(desc['pools.copilotMonthlyLimit'].min, 0);
    assert.strictEqual(desc['pools.copilotMonthlyLimit'].max, 100000);
    assert.strictEqual(config.get(ctx, 'pools.copilotMonthlyLimit'), 0);

    assert.strictEqual(config.set(ctx, 'pools.copilotMonthlyLimit', '300'), 300);
    assert.strictEqual(config.get(ctx, 'pools.copilotMonthlyLimit'), 300);
    assert.strictEqual(config.set(ctx, 'pools.copilotMonthlyLimit', 100000), 100000);
    assert.strictEqual(config.unset(ctx, 'pools.copilotMonthlyLimit'), true);
    assert.strictEqual(config.get(ctx, 'pools.copilotMonthlyLimit'), 0);

    assert.throws(() => config.set(ctx, 'pools.copilotMonthlyLimit', '-1'), /must be >= 0/);
    assert.throws(() => config.set(ctx, 'pools.copilotMonthlyLimit', '100001'), /must be <= 100000/);
    assert.throws(() => config.set(ctx, 'pools.copilotMonthlyLimit', '12.5'), /expected an integer/);
    assert.throws(() => config.set(ctx, 'pools.copilotMonthlyLimit', 'abc'), /expected an integer/);

    // pools.parkPatterns & pools.parkPatterns.<source>
    assert.strictEqual(desc['pools.parkPatterns'].type, 'patternMap');
    assert.deepStrictEqual(desc['pools.parkPatterns'].default, {});
    assert.deepStrictEqual(config.get(ctx, 'pools.parkPatterns'), {});
    assert.deepStrictEqual(config.get(ctx, 'pools.parkPatterns.copilot'), []);

    // describe() / getAll() immutability
    desc['pools.parkPatterns'].default.copilot = ['mutated'];
    assert.deepStrictEqual(config.describe()['pools.parkPatterns'].default, {});

    assert.deepStrictEqual(config.set(ctx, 'pools.parkPatterns.copilot', ['quota hit', 'rate limit']), [
      'quota hit',
      'rate limit',
    ]);
    assert.deepStrictEqual(config.get(ctx, 'pools.parkPatterns.copilot'), ['quota hit', 'rate limit']);
    assert.deepStrictEqual(config.get(ctx, 'pools.parkPatterns'), { copilot: ['quota hit', 'rate limit'] });
    const all = config.getAll(ctx);
    all['pools.parkPatterns'].copilot.push('tamper');
    assert.deepStrictEqual(config.get(ctx, 'pools.parkPatterns.copilot'), ['quota hit', 'rate limit']);

    assert.deepStrictEqual(config.set(ctx, 'pools.parkPatterns.kiro', '["credits exhausted"]'), ['credits exhausted']);
    assert.deepStrictEqual(config.get(ctx, 'pools.parkPatterns.kiro'), ['credits exhausted']);
    assert.strictEqual(config.unset(ctx, 'pools.parkPatterns.kiro'), true);
    assert.deepStrictEqual(config.get(ctx, 'pools.parkPatterns.kiro'), []);
    assert.strictEqual(config.unset(ctx, 'pools.parkPatterns.kiro'), false);

    assert.throws(() => config.set(ctx, 'pools.parkPatterns.__proto__', ['x']), /unknown config key/);
    assert.throws(() => config.set(ctx, 'pools.parkPatterns.BAD!', ['x']), /unknown config key/);
    assert.throws(() => config.set(ctx, 'pools.parkPatterns.copilot', 'not-json'), /JSON array/);
    assert.throws(() => config.set(ctx, 'pools.parkPatterns.copilot', '{}'), /JSON array/);
    assert.throws(() => config.set(ctx, 'pools.parkPatterns.copilot', ['']), /non-empty/);
    assert.throws(() => config.set(ctx, 'pools.parkPatterns.copilot', ['bad\nline']), /control characters/);
    assert.throws(
      () =>
        config.set(
          ctx,
          'pools.parkPatterns.copilot',
          Array.from({ length: 51 }, (_, i) => 'p' + i),
        ),
      /too many patterns/,
    );
    assert.throws(() => config.set(ctx, 'pools.parkPatterns', '{"__proto__": ["x"]}'), /invalid pool source/);

    // CLI round-trip
    const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'keyflip.js');
    const env = Object.assign({}, process.env, {
      HOME: ctx.home,
      XDG_CONFIG_HOME: path.join(ctx.home, '.config'),
      KEYFLIP_CONFIG_DIR: ctx.configDir,
      KEYFLIP_TEST_OFFLINE: '1',
    });
    const cliSet = spawnSync(
      process.execPath,
      [BIN, 'config', 'set', 'pools.parkPatterns.claude', '["out of usage"]'],
      { encoding: 'utf8', env: env },
    );
    assert.strictEqual(cliSet.status, 0, cliSet.stderr);
    const cliGet = spawnSync(process.execPath, [BIN, 'config', 'get', 'pools.parkPatterns.claude'], {
      encoding: 'utf8',
      env: env,
    });
    assert.strictEqual(cliGet.status, 0, cliGet.stderr);
    assert.deepStrictEqual(JSON.parse(cliGet.stdout), ['out of usage']);

    // Tampered config.json falls back cleanly
    fs.writeFileSync(
      cpath(ctx),
      JSON.stringify({
        'pools.copilotMonthlyLimit': 999999,
        'pools.parkPatterns': { copilot: [''] },
      }),
    );
    assert.strictEqual(config.get(ctx, 'pools.copilotMonthlyLimit'), 0);
    assert.deepStrictEqual(config.get(ctx, 'pools.parkPatterns'), {});
  } finally {
    fs.rmSync(ctx.home, { recursive: true, force: true });
  }
});

test('FAB-4808: pools.kaggleCommand and the pace thresholds validate', function () {
  const ctx = makeCtx();
  try {
    assert.deepStrictEqual(config.get(ctx, 'pools.kaggleCommand'), []);
    assert.strictEqual(config.get(ctx, 'pools.paceMinElapsed'), 0.25);
    assert.strictEqual(config.get(ctx, 'pools.paceAlarmUnusedPct'), 20);
    assert.deepStrictEqual(config.set(ctx, 'pools.kaggleCommand', ['python3', 'k.py']), ['python3', 'k.py']);
    assert.throws(() => config.set(ctx, 'pools.paceMinElapsed', '1.5'));
    assert.throws(() => config.set(ctx, 'pools.paceAlarmUnusedPct', '-1'));
  } finally {
    fs.rmSync(ctx.home, { recursive: true, force: true });
  }
});

test('FAB-5087: conv.extraOpencodeDbs takes absolute paths only, as text or as a JSON array', function () {
  const ctx = makeCtx();
  const key = 'conv.extraOpencodeDbs';
  const abs = path.resolve(path.sep, 'data', 'a');
  try {
    assert.deepStrictEqual(config.get(ctx, key), []);
    assert.deepStrictEqual(config.set(ctx, key, abs + ', ~/b, ' + abs), [abs, '~/b']);
    assert.deepStrictEqual(config.set(ctx, key, JSON.stringify([abs])), [abs]);
    ['relative/x', abs + ',../y', '["x"]', '{"a":1}'].forEach(function (bad) {
      assert.throws(() => config.set(ctx, key, bad), undefined, bad);
    });
    assert.deepStrictEqual(config.get(ctx, key), [abs], 'a refused value stores nothing');
    fs.writeFileSync(path.join(ctx.configDir, 'config.json'), JSON.stringify({ [key]: ['relative'] }));
    assert.deepStrictEqual(config.get(ctx, key), [], 'a hand-edited relative path is not used');
  } finally {
    fs.rmSync(ctx.home, { recursive: true, force: true });
  }
});

test('FAB-4848: pools.allocations is a map of account to text; a bad key or text is refused and dropped on read', function () {
  const ctx = makeCtx();
  try {
    assert.deepStrictEqual(config.get(ctx, 'pools.allocations'), {});
    config.get(ctx, 'pools.allocations').leak = 'x'; // a copy: the default stays empty
    assert.deepStrictEqual(config.get(ctx, 'pools.allocations'), {});
    const set = config.set(ctx, 'pools.allocations', '{"console:acc":"tests only","api":"general"}');
    assert.deepStrictEqual(set, { api: 'general', 'console:acc': 'tests only' });
    assert.deepStrictEqual(config.get(ctx, 'pools.allocations'), set);
    assert.deepStrictEqual(config.getAll(ctx)['pools.allocations'], set);
    ['[]', 'text', '{"a b":"x"}', '{"api:a:model":"x"}', '{"api":""}', '{"api":3}', '{"constructor":"x"}'].forEach(
      (v) => assert.throws(() => config.set(ctx, 'pools.allocations', v), v),
    );
    assert.throws(() => config.set(ctx, 'pools.allocations', { api: 'x'.repeat(201) }));
    assert.deepStrictEqual(config.get(ctx, 'pools.allocations'), set);
    fs.writeFileSync(config.configPath(ctx), JSON.stringify({ 'pools.allocations': { api: 7 } }));
    assert.deepStrictEqual(config.get(ctx, 'pools.allocations'), {});
  } finally {
    fs.rmSync(ctx.home, { recursive: true, force: true });
  }
});
