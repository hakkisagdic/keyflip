// `keyflip limit …`: the run-to-limit tools (limitswitch.js). Headless jobs call `switch` when their output
// ends on a usage-limit answer; keyflipd runs `watch` every minute; `detect` and `next` are read-only.
import * as ls from './limitswitch.js';

const USAGE = [
  'usage: keyflip limit detect --file F [--from-byte N]   exit 0 when the output ends on a usage-limit answer, else 1',
  '       keyflip limit next --from <account> [--json]     which account a limit on <account> moves to (read-only)',
  '       keyflip limit switch --from <account> --file F [--from-byte N] [--session ID] [--cwd D] [--owner O]',
  '                                                        a headless job hit the limit: mark the account spent, pick',
  '                                                        the next one, copy the session to it (exit 0 + JSON; 2 = none)',
  '       keyflip limit watch [--force]                    one pass of the daemon watcher (live CLI login)',
  '       keyflip limit status                             the setting and what a limit would do now',
  'Run-to-limit mode: KEYFLIP_SWITCH_ON_LIMIT=1 or `keyflip config set pace.switchOnLimit true`. Never the paid API.',
].join('\n');

function flag(rest, name) {
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--' + name) return rest[i + 1];
    if (rest[i].indexOf('--' + name + '=') === 0) return rest[i].slice(name.length + 3);
  }
  return undefined;
}

async function limitCli(ctx, rest, io, deps) {
  deps = deps || {};
  const sub = rest[0];
  const out = function (o) {
    return process.stdout.write(JSON.stringify(o) + '\n');
  };
  if (!sub || sub === 'help' || sub === '--help' || sub === '-h') return io.print(USAGE);
  if (sub === 'detect' || sub === 'switch') {
    const file = flag(rest, 'file');
    let text = '';
    if (file) {
      try {
        text = ls.readSince(file, flag(rest, 'from-byte'));
      } catch (e) {
        return io.fail('cannot read ' + file + ': ' + (e && e.message));
      }
    }
    if (sub === 'detect') {
      const d = ls.detect(text);
      out(d);
      process.exitCode = d.limit ? 0 : 1;
      return;
    }
    const from = flag(rest, 'from');
    if (!from) return io.fail(USAGE);
    const r = await ls.switchHeadless(
      ctx,
      { from: from, text: text, sessionId: flag(rest, 'session'), cwd: flag(rest, 'cwd'), owner: flag(rest, 'owner') },
      deps.limit || {},
    );
    out(r);
    process.exitCode = r.ok ? 0 : 2;
    return;
  }
  if (sub === 'next') {
    const from = flag(rest, 'from');
    if (!from) return io.fail(USAGE);
    const r = await ls.pickNext(ctx, from, deps.limit || {});
    if (io.JSON_MODE || rest.indexOf('--json') !== -1) return out(r);
    io.print(r.account ? 'a limit on ' + from + ' moves to ' + r.account + ': ' + r.reason : r.reason);
    r.skipped.forEach(function (s) {
      io.print('  skipped ' + s);
    });
    return;
  }
  if (sub === 'watch') {
    const r = await ls.watch(ctx, { force: rest.indexOf('--force') !== -1 }, deps.limit || {});
    return out(r);
  }
  if (sub === 'status') {
    const on = ls.enabled(ctx);
    const live = on || rest.indexOf('--next') !== -1;
    const r = { switchOnLimit: on };
    if (live) {
      const n = await ls.pickNext(ctx, null, deps.limit || {});
      r.order = n.order;
      r.skipped = n.skipped;
    }
    return out(r);
  }
  return io.fail(USAGE);
}

export { limitCli, USAGE };
