import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { makeCtx } from './helpers.js';
import * as desktopsurface from '../src/desktopsurface.js';

function withTempCtx(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keyflip-desktopsurface-'));
  const ctx = makeCtx({ home: dir });
  try {
    return fn(ctx, dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('read: returns null with no ctx.appDataDir and no seam', function () {
  withTempCtx(function (ctx) {
    assert.strictEqual(desktopsurface.read(ctx), null);
    assert.strictEqual(desktopsurface.read(ctx, {}), null);
  });
});

test('read: account null gives state unknown with default threshold 95', function () {
  withTempCtx(function (ctx) {
    const res = desktopsurface.read(ctx, {
      desktopAccount: function () {
        return null;
      },
      usageCache: {},
    });
    assert.deepStrictEqual(res, {
      surface: desktopsurface.SURFACE,
      account: null,
      headroom: null,
      used: null,
      threshold: 95,
      state: 'unknown',
    });
  });
});

test('read: usage cache entry with 30% headroom and threshold 95 gives used 70 and state ok', function () {
  withTempCtx(function (ctx) {
    const usageCache = {
      work: {
        usage: {
          windows: [{ name: 'weekly', pct: 70, limiting: true }],
        },
      },
    };
    const res = desktopsurface.read(ctx, {
      desktopAccount: function () {
        return 'work';
      },
      usageCache: usageCache,
    });
    assert.deepStrictEqual(res, {
      surface: 'claude-desktop-app',
      account: 'work',
      headroom: 30,
      used: 70,
      threshold: 95,
      state: 'ok',
    });
  });
});

test('read: usage cache entry with 3% headroom gives used 97 and state over', function () {
  withTempCtx(function (ctx) {
    const usageCache = {
      work: {
        usage: {
          windows: [{ name: 'weekly', pct: 97, limiting: true }],
        },
      },
    };
    const res = desktopsurface.read(ctx, {
      desktopAccount: function () {
        return 'work';
      },
      usageCache: usageCache,
    });
    assert.deepStrictEqual(res, {
      surface: 'claude-desktop-app',
      account: 'work',
      headroom: 3,
      used: 97,
      threshold: 95,
      state: 'over',
    });
  });
});

test('read: missing cache entry stays unknown and lastGood fallback works at threshold boundary', function () {
  withTempCtx(function (ctx) {
    const missing = desktopsurface.read(ctx, {
      desktopAccount: function () {
        return 'work';
      },
      usageCache: {},
    });
    assert.strictEqual(missing.account, 'work');
    assert.strictEqual(missing.headroom, null);
    assert.strictEqual(missing.used, null);
    assert.strictEqual(missing.state, 'unknown');

    const fallback = desktopsurface.read(ctx, {
      desktopAccount: function () {
        return 'work';
      },
      usageCache: {
        work: {
          lastGood: {
            sevenDay: { pct: 95 },
          },
        },
      },
    });
    assert.strictEqual(fallback.headroom, 5);
    assert.strictEqual(fallback.used, 95);
    assert.strictEqual(fallback.state, 'over');
  });
});

test('line: formats null, unknown account, ok and over-threshold readings', function () {
  assert.strictEqual(desktopsurface.line(null), '');
  assert.strictEqual(
    desktopsurface.line({
      surface: desktopsurface.SURFACE,
      account: null,
      headroom: null,
      used: null,
      threshold: 95,
      state: 'unknown',
    }),
    'claude desktop app  unknown account  ? used, ? left  (threshold 95%)',
  );
  assert.strictEqual(
    desktopsurface.line({
      surface: desktopsurface.SURFACE,
      account: 'work',
      headroom: 30,
      used: 70,
      threshold: 95,
      state: 'ok',
    }),
    'claude desktop app  work  70% used, 30% left  (threshold 95%)',
  );
  assert.strictEqual(
    desktopsurface.line({
      surface: desktopsurface.SURFACE,
      account: 'work',
      headroom: 3,
      used: 97,
      threshold: 95,
      state: 'over',
    }),
    'claude desktop app  work  97% used, 3% left  (threshold 95%, over)',
  );
});
