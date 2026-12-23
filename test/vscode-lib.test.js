// Tests for the VS Code extension's pure core (vscode-keyflip/lib.js) — parsing + view-model
// shaping. The vscode glue in extension.js is not unit-tested (needs the extension host), so
// keeping the real logic here means it IS covered by `node --test`.
import './setup.js';
import test from 'node:test';
import assert from 'node:assert';
import lib from '../vscode-keyflip/lib.js';

test('parseJson: reads a clean single-object body', function () {
  assert.deepStrictEqual(lib.parseJson('{"cli":{"email":"a@x.com"}}\n'), { cli: { email: 'a@x.com' } });
});

test('parseJson: falls back to the last JSON line when stderr-ish noise leaks in', function () {
  assert.deepStrictEqual(lib.parseJson('some human line\n{"ok":1}\n'), { ok: 1 });
});

test('parseJson: null on empty / unparseable', function () {
  assert.strictEqual(lib.parseJson(''), null);
  assert.strictEqual(lib.parseJson('not json at all'), null);
  assert.strictEqual(lib.parseJson(undefined), null);
});

test('quotaLabel: shows 5h utilization when ok, hides it when not ok', function () {
  assert.strictEqual(lib.quotaLabel({ fiveHour: { pct: 42.4 } }, 'ok'), '5h 42%');
  assert.strictEqual(lib.quotaLabel({ sevenDay: { pct: 10 } }, 'ok'), '7d 10%');
  assert.strictEqual(lib.quotaLabel({ fiveHour: { pct: 42 } }, 'expired'), '', 'expired -> no misleading number');
  assert.strictEqual(lib.quotaLabel(null, 'ok'), '');
  assert.strictEqual(lib.quotaLabel({}, 'ok'), '');
});

test('statusView: builds the status-bar text + tooltip', function () {
  const v = lib.statusView({
    cli: { email: 'alice@example.com' },
    app: { email: 'alice@example.com' },
    provider: 'relay',
  });
  assert.strictEqual(v.text, '$(account) alice');
  assert.ok(v.tooltip.indexOf('CLI: alice@example.com') !== -1);
  assert.ok(v.tooltip.indexOf('Desktop app: alice@example.com') !== -1);
  assert.ok(v.tooltip.indexOf('Provider: relay') !== -1);
  assert.ok(v.tooltip.indexOf('Click to switch') !== -1);
});

test('statusView: not-logged-in state', function () {
  const v = lib.statusView({ cli: null, app: null, provider: null });
  assert.strictEqual(v.text, '$(account) not logged in');
  assert.ok(v.tooltip.indexOf('CLI: —') !== -1);
  assert.ok(v.tooltip.indexOf('Provider') === -1, 'no provider line when none active');
});

test('accountItems: marks the active account, shows capture + quota', function () {
  const items = lib.accountItems({
    accounts: [
      {
        name: 'work',
        email: 'w@x.com',
        cliCaptured: true,
        appCaptured: false,
        activeCli: true,
        usage: { fiveHour: { pct: 30 } },
        usageStatus: 'ok',
      },
      {
        name: 'personal',
        email: 'p@x.com',
        cliCaptured: true,
        appCaptured: true,
        activeCli: false,
        usageStatus: 'expired',
      },
    ],
  });
  assert.strictEqual(items.length, 2);
  assert.ok(items[0].label.indexOf('$(check)') !== -1, 'active account is checked');
  assert.strictEqual(items[0].active, true);
  assert.ok(items[0].description.indexOf('cli ✓') !== -1 && items[0].description.indexOf('app —') !== -1);
  assert.ok(items[0].description.indexOf('5h 30%') !== -1, 'quota shown for the active account');
  assert.ok(items[1].description.indexOf('5h') === -1, 'expired account shows no quota number');
  assert.strictEqual(items[0].name, 'work');
});

test('accountItems: empty list -> []', function () {
  assert.deepStrictEqual(lib.accountItems({}), []);
  assert.deepStrictEqual(lib.accountItems({ accounts: [] }), []);
  assert.deepStrictEqual(lib.accountItems(null), []);
});

test('accountTreeItems: one row per account, active flagged, quota in the description', function () {
  const rows = lib.accountTreeItems({
    accounts: [
      {
        name: 'work',
        email: 'w@x.com',
        activeCli: true,
        cliCaptured: true,
        appCaptured: true,
        usage: { fiveHour: { pct: 40 } },
      },
      { name: 'home', email: 'h@x.com', activeCli: false, cliCaptured: true, appCaptured: false },
    ],
  });
  assert.strictEqual(rows.length, 2);
  assert.strictEqual(rows[0].label, 'w@x.com');
  assert.strictEqual(rows[0].active, true);
  assert.ok(/active/.test(rows[0].description));
  assert.strictEqual(rows[1].active, false);
  assert.deepStrictEqual(lib.accountTreeItems(null), []);
});

test('mismatch: true only when app and CLI are on DIFFERENT known accounts', function () {
  assert.strictEqual(lib.mismatch({ cli: { email: 'a@x.com' }, app: { email: 'b@x.com' } }), true);
  assert.strictEqual(lib.mismatch({ cli: { email: 'a@x.com' }, app: { email: 'a@x.com' } }), false);
  assert.strictEqual(lib.mismatch({ cli: { email: 'a@x.com' } }), false, 'no app -> no mismatch');
  assert.strictEqual(lib.mismatch({ app: { email: 'b@x.com' } }), false, 'no cli -> no mismatch');
  assert.strictEqual(lib.mismatch(null), false);
});

test('sessionTreeItems: empty and nullish inputs -> []', function () {
  assert.deepStrictEqual(lib.sessionTreeItems({ sessions: [] }), []);
  assert.deepStrictEqual(lib.sessionTreeItems({}), []);
  assert.deepStrictEqual(lib.sessionTreeItems(null), []);
  assert.deepStrictEqual(lib.sessionTreeItems(undefined), []);
});

test('sessionTreeItems: falls back to short session id when title is missing and never leaks preview', function () {
  const nowMs = Date.parse('2026-12-11T12:00:00.000Z');
  const rows = lib.sessionTreeItems(
    {
      schemaVersion: 1,
      sessions: [
        {
          sessionId: 'a1b2c3d4-e5f6-7890-abcd-ef1234567890',
          cwd: '/workspace/demo',
          mtime: '2026-12-11T10:00:00.000Z',
          sizeBytes: 12288,
          preview: 'PRIVATE CONVERSATION TEXT',
          match: 'PRIVATE MATCH TEXT',
          orphan: false,
          live: false,
          liveReason: null,
          staleCwd: false,
          recentlyWritten: false,
        },
      ],
    },
    nowMs,
  );
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].id, 'a1b2c3d4-e5f6-7890-abcd-ef1234567890');
  assert.strictEqual(rows[0].label, 'a1b2c3d4');
  assert.strictEqual(rows[0].description, '2h ago · 12 KB');
  assert.ok(rows[0].tooltip.indexOf('a1b2c3d4-e5f6-7890-abcd-ef1234567890') !== -1);
  assert.ok(rows[0].tooltip.indexOf('/workspace/demo') !== -1);
  const serialized = JSON.stringify(rows[0]);
  assert.strictEqual(serialized.indexOf('PRIVATE CONVERSATION TEXT'), -1);
  assert.strictEqual(serialized.indexOf('PRIVATE MATCH TEXT'), -1);
});

test('sessionTreeItems: uses title when present and strips newlines and markup to a single plain line', function () {
  const nowMs = Date.parse('2026-12-11T12:00:00.000Z');
  const rows = lib.sessionTreeItems(
    {
      schemaVersion: 1,
      sessions: [
        {
          sessionId: '12345678-0000-0000-0000-000000000000',
          title: '  # <b>Deploy</b>\n<i>API</i>\r\n[docs](https://example.com) `v2` **fix**  ',
          cwd: '/workspace/api',
          mtime: '2026-12-11T11:55:00.000Z',
          sizeBytes: 2048,
          preview: 'SECRET BODY',
        },
        {
          sessionId: '87654321-0000-0000-0000-000000000000',
          title: '<div> \n </div>',
          cwd: '/workspace/empty-title',
          mtime: '2026-12-11T11:59:30.000Z',
          sizeBytes: 512,
          preview: 'ANOTHER SECRET',
        },
      ],
    },
    nowMs,
  );
  assert.strictEqual(rows.length, 2);
  assert.strictEqual(rows[0].label, 'Deploy API docs v2 fix');
  assert.strictEqual(/[\r\n<>`]|\*\*/.test(rows[0].label), false);
  assert.strictEqual(JSON.stringify(rows[0]).indexOf('SECRET BODY'), -1);
  assert.strictEqual(rows[1].label, '87654321');
  assert.strictEqual(JSON.stringify(rows[1]).indexOf('ANOTHER SECRET'), -1);
});

test('sessionTreeItems: formats relative times, byte sizes, and live/orphan status in tooltip', function () {
  const nowMs = Date.parse('2026-12-11T12:00:00.000Z');
  const rows = lib.sessionTreeItems(
    {
      schemaVersion: 1,
      sessions: [
        {
          sessionId: 'justnow1-0000-0000-0000-000000000000',
          cwd: '/workspace/a',
          mtime: '2026-12-11T11:59:45.000Z',
          sizeBytes: 512,
          orphan: false,
          live: true,
          liveReason: 'running',
        },
        {
          sessionId: 'fiveMin1-0000-0000-0000-000000000000',
          cwd: '/workspace/b',
          mtime: '2026-12-11T11:55:00.000Z',
          sizeBytes: 1536,
          orphan: true,
          live: false,
        },
        {
          sessionId: 'threeDay-0000-0000-0000-000000000000',
          cwd: '/workspace/c',
          mtime: '2026-12-08T12:00:00.000Z',
          sizeBytes: Math.round(2.5 * 1024 * 1024),
          orphan: false,
          live: false,
        },
      ],
    },
    nowMs,
  );
  assert.strictEqual(rows.length, 3);
  assert.strictEqual(rows[0].description, 'just now · 512 B');
  assert.strictEqual(rows[0].live, true);
  assert.strictEqual(rows[0].orphan, false);
  assert.ok(rows[0].tooltip.indexOf('Status: live (running)') !== -1);

  assert.strictEqual(rows[1].description, '5m ago · 1.5 KB');
  assert.strictEqual(rows[1].orphan, true);
  assert.strictEqual(rows[1].live, false);
  assert.ok(rows[1].tooltip.indexOf('Status: folder missing (use Rebind to this folder)') !== -1);

  assert.strictEqual(rows[2].description, '3d ago · 2.5 MB');
});
