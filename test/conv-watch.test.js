// FAB-5265: watch ticks must wait briefly for an active index build and leave a visible result.
import './setup.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { convWatchLockWaitMinutes, convWatchTick } from '../src/cli.js';

function clock(start) {
  let now = start;
  return {
    now: function () {
      return new Date(now).toISOString();
    },
    advance: function (ms) {
      now += ms;
    },
  };
}

function busy(pid, startedAt) {
  return { ok: true, busy: true, busyPid: pid, busyStartedAt: startedAt };
}

test('watch tick retries a held build lock and prints the completed tick', async function () {
  const time = clock(Date.parse('2026-12-15T10:00:00.000Z'));
  const reports = [
    busy(42, '2026-12-15T09:55:00.000Z'),
    busy(42, '2026-12-15T09:55:00.000Z'),
    { changed: 3, removed: 0 },
  ];
  const sleeps = [];
  const lines = [];

  const result = await convWatchTick({
    build: async function () {
      return reports.shift();
    },
    clock: time.now,
    sleep: async function (ms) {
      sleeps.push(ms);
      time.advance(ms);
    },
    waitMinutes: 10,
    write: function (line) {
      lines.push(line);
    },
  });

  assert.deepEqual(sleeps, [60000, 60000]);
  assert.equal(lines.length, 1);
  assert.equal(lines[0], '  ↳ 3 changed · 0 removed (2026-12-15T10:02:00.000Z)');
  assert.equal(result.report.changed, 3);
  assert.equal(result.skipped, undefined);
});

test('watch tick skips after its lock-wait budget and reports the lock owner', async function () {
  const time = clock(Date.parse('2026-12-15T10:00:00.000Z'));
  const sleeps = [];
  const lines = [];

  const result = await convWatchTick({
    build: async function () {
      return busy(84, '2026-12-15T09:50:00.000Z');
    },
    clock: time.now,
    sleep: async function (ms) {
      sleeps.push(ms);
      time.advance(ms);
    },
    waitMinutes: 1,
    write: function (line) {
      lines.push(line);
    },
  });

  assert.deepEqual(sleeps, [60000]);
  assert.equal(lines.length, 1);
  assert.equal(
    lines[0],
    '  ↳ skipped: build lock held by pid 84 since 2026-12-15T09:50:00.000Z (2026-12-15T10:01:00.000Z)',
  );
  assert.deepEqual(result.skipped, { pid: 84, startedAt: '2026-12-15T09:50:00.000Z' });
});

test('watch tick prints no change and marks the JSON report when nothing changed', async function () {
  const lines = [];
  const result = await convWatchTick({
    build: async function () {
      return { changed: 0, removed: 0 };
    },
    clock: function () {
      return '2026-12-15T10:00:00.000Z';
    },
    sleep: async function () {},
    waitMinutes: 10,
    write: function (line) {
      lines.push(line);
    },
  });

  assert.deepEqual(lines, ['  ↳ no change (2026-12-15T10:00:00.000Z)']);
  assert.equal(result.changed, 0);
});

test('watch lock wait parses zero and defaults absent input to ten minutes', function () {
  assert.equal(convWatchLockWaitMinutes('0'), 0);
  assert.equal(convWatchLockWaitMinutes(undefined), 10);
});

test('quiet watch ticks emit changed zero in JSON mode', async function () {
  const lines = [];
  await convWatchTick({
    build: async function () {
      return { changed: 0, removed: 0 };
    },
    clock: function () {
      return '2026-12-15T10:00:00.000Z';
    },
    sleep: async function () {},
    waitMinutes: 10,
    json: true,
    write: function (value) {
      lines.push(value);
    },
  });

  assert.equal(lines.length, 1);
  assert.equal(lines[0].changed, 0);
  assert.deepEqual(lines[0].report, { changed: 0, removed: 0 });
});

test('watch tick skips a busy lock immediately when the wait is disabled', async function () {
  const sleeps = [];
  const lines = [];

  const result = await convWatchTick({
    build: async function () {
      return busy(91, '2026-12-15T09:59:00.000Z');
    },
    clock: function () {
      return '2026-12-15T10:00:00.000Z';
    },
    sleep: async function (ms) {
      sleeps.push(ms);
    },
    waitMinutes: 0,
    json: true,
    write: function (value) {
      lines.push(value);
    },
  });

  assert.deepEqual(sleeps, []);
  assert.equal(lines.length, 1);
  assert.deepEqual(lines[0].skipped, { pid: 91, startedAt: '2026-12-15T09:59:00.000Z' });
  assert.deepEqual(result.skipped, lines[0].skipped);
});

test('watch tick reports a failed build explicitly instead of treating it as no change', async function () {
  const failures = [];
  const lines = [];
  const result = await convWatchTick({
    build: async function () {
      throw new Error('build failed');
    },
    clock: function () {
      return '2026-12-15T10:00:00.000Z';
    },
    sleep: async function () {},
    waitMinutes: 10,
    write: function (line) {
      lines.push(line);
    },
    onFailure: function (error) {
      failures.push(error.message);
    },
  });

  assert.deepEqual(lines, ['  ↳ failed: build failed (2026-12-15T10:00:00.000Z)']);
  assert.equal(result.failed, true);
  assert.deepEqual(failures, ['build failed']);
});
