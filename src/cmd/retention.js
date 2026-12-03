// `keyflip retention [--json]` and `keyflip retention fix [--confirm]`: show which agent apps delete
// their own chat history and, for Claude Code, raise the one documented setting (src/retention.js).
// Extracted from src/cli.js the same way as src/cmd/convwrites.js. Inspecting writes nothing; `fix`
// writes only with --confirm, under the same `claude-settings` lock `keyflip settings` uses.
import * as retention from '../retention.js';

export const RETENTION_USAGE = [
  'usage: keyflip retention [--json]                 which apps delete their own chat history, and after how long',
  '       keyflip retention fix [--confirm]          Claude Code: set cleanupPeriodDays to ' +
    retention.FIX_DAYS +
    ' (plan only without --confirm)',
].join('\n');

export function makeCmdRetention(deps) {
  const { fail, getJsonMode, getStyle, jsonOut, print, withLock } = deps;

  function show(ctx) {
    const style = getStyle();
    const res = retention.inspect(ctx, { cwd: process.cwd() });
    if (getJsonMode()) {
      jsonOut({ retention: res });
      return;
    }
    print('Chat history retention (checked ' + res.checked + ')');
    res.apps.forEach(function (a) {
      const mark = a.willDelete ? style.warn('!') : ' ';
      print('  ' + mark + ' ' + style.bold(a.name.padEnd(14)) + ' ' + a.summary);
      if (a.setting) print('      ' + style.dim('setting: ' + a.setting + ' in ' + a.location));
      if (a.desktopValue !== undefined)
        print(
          '      ' +
            style.dim(
              'desktopSessionCleanupPeriodDays: ' + JSON.stringify(a.desktopValue) + ' (reported, never written)',
            ),
        );
      a.overrides.forEach(function (o) {
        print(
          '      ' +
            style.dim(
              'project override: ' +
                o.file +
                ' sets ' +
                a.setting +
                ' to ' +
                JSON.stringify(o.value) +
                ' (reported only)',
            ),
        );
      });
      a.docUrls.forEach(function (u) {
        print('      ' + style.dim('doc: ' + u));
      });
    });
    if (res.willDelete) {
      print('');
      print(
        'An app that deletes its own transcripts cannot be resumed from them later. Fix Claude Code: ' +
          style.bold('keyflip retention fix --confirm'),
      );
    }
  }

  function applyFix(ctx, rest) {
    const style = getStyle();
    const confirm = rest.indexOf('--confirm') !== -1;
    let res;
    try {
      res = retention.fix(ctx, { confirm: confirm });
    } catch (e) {
      return fail('retention fix failed: ' + e.message);
    }
    if (!res.ok) return fail(res.error);
    if (getJsonMode()) {
      jsonOut({ retention: { fix: res } });
      return;
    }
    if (!res.changed) return print(style.ok('✅') + ' ' + res.plan);
    if (!res.applied) {
      print('Plan: ' + res.plan + '.');
      print(style.dim('Nothing was written. Run `keyflip retention fix --confirm` to apply it.'));
      return;
    }
    print(style.ok('✅') + ' ' + res.plan.split(';')[0] + '.');
    if (res.backup) print(style.dim('Backup: ' + res.backup));
    print(style.dim('Claude Code reads the setting at startup; sessions already running keep the old value.'));
  }

  return async function cmdRetention(ctx, rest) {
    if (rest.indexOf('--help') !== -1 || rest.indexOf('-h') !== -1 || rest[0] === 'help') {
      return print(RETENTION_USAGE);
    }
    const sub = rest.find(function (a) {
      return a.indexOf('-') !== 0;
    });
    if (sub === undefined || sub === 'show' || sub === 'status') return show(ctx);
    if (sub === 'fix') {
      if (rest.indexOf('--confirm') !== -1)
        return withLock(
          ctx,
          function () {
            return applyFix(ctx, rest);
          },
          'claude-settings',
        );
      return applyFix(ctx, rest);
    }
    return fail(RETENTION_USAGE);
  };
}
