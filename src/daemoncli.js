// `keyflip daemon …`: keyflipd, the one supervisor for keyflip's background work (keyflipd.js).
import * as d from './keyflipd.js';
import * as needshuman from './needshuman.js';

const USAGE = [
  'usage: keyflip daemon start [--force]    install dev.keyflip.daemon and fold the separate jobs into it',
  '       keyflip daemon stop               unload it and load the folded jobs again',
  '       keyflip daemon status [--json]    every part, its state and last run; the open "needs human" notices',
  '       keyflip daemon logs [part] [-n N] the daemon log, or one part log (' + Object.keys(d.PARTS).join(', ') + ')',
  '       keyflip daemon ui [--json]        the read-only page and data endpoint (GET /api/state)',
  '       keyflip daemon notices [--json] | clear <key>',
  '       keyflip daemon run                the supervisor in the foreground (what launchd runs)',
].join('\n');

function flagVal(rest, names) {
  for (let i = 0; i < rest.length; i++) {
    for (const n of names) {
      if (rest[i] === n && rest[i + 1] !== undefined) return rest[i + 1];
      if (rest[i].indexOf(n + '=') === 0) return rest[i].slice(n.length + 1);
    }
  }
  return undefined;
}

function ago(iso) {
  if (!iso) return '';
  const s = Math.round((Date.now() - Date.parse(iso)) / 1000);
  if (!isFinite(s)) return '';
  if (s < 0) return 'in ' + (-s < 120 ? -s + 's' : Math.round(-s / 60) + 'm');
  return s < 120 ? s + 's ago' : s < 7200 ? Math.round(s / 60) + 'm ago' : Math.round(s / 3600) + 'h ago';
}

async function daemonCli(ctx, rest, io, deps) {
  deps = deps || {};
  const sub = rest[0] || 'status';
  const asJson = io.JSON_MODE || rest.indexOf('--json') !== -1;
  const out = function (o) {
    return io.JSON_MODE ? io.jsonOut(o) : process.stdout.write(JSON.stringify(o, null, 2) + '\n');
  };
  if (sub === 'help' || sub === '--help' || sub === '-h') return io.print(USAGE);
  if (sub === 'run') {
    const r = await d.run(ctx, deps.run || {});
    if (!r.ok) return io.fail('keyflipd is already running (pid ' + r.pid + ')');
    return;
  }
  if (sub === 'start') {
    const force = rest.indexOf('--force') !== -1;
    const r = d.start(ctx, Object.assign({}, deps.launchd || {}, force ? { force: true } : {}));
    if (asJson) return out(r);
    if (!r.ok) return io.fail('could not start keyflipd: ' + (r.detail || r.reason));
    io.print('keyflipd installed and loaded: ' + r.label);
    io.print('  plist  ' + r.path);
    io.print('  log    ' + r.log);
    if (r.folded.length)
      io.print('  folded ' + r.folded.join(', ') + ' (unloaded; `keyflip daemon stop` loads them again)');
    io.print('  autoswitch service: ' + r.autoswitch + ' (desktop moves stay with it, behind the switch gate)');
    io.print('Check it with: keyflip daemon status');
    return;
  }
  if (sub === 'stop') {
    const r = d.stop(ctx, deps.launchd || {});
    if (asJson) return out(r);
    io.print(r.existed ? 'keyflipd stopped and removed.' : 'keyflipd was not installed.');
    if (r.restored.length) io.print('  loaded again: ' + r.restored.join(', '));
    return;
  }
  if (sub === 'status') {
    const st = d.status(ctx, deps.launchd || {});
    const notices = needshuman.list(ctx);
    if (asJson) return out(Object.assign({}, st, { needsHuman: notices }));
    io.print(
      'keyflipd (' +
        st.label +
        '): ' +
        (st.alive ? 'running, pid ' + st.pid + ', since ' + st.startedAt : 'not running') +
        (st.installed === false ? ' · not installed (keyflip daemon start)' : '') +
        (st.installed && st.loaded === false ? ' · plist on disk but launchd does not hold it' : ''),
    );
    st.parts.forEach(function (p) {
      io.print(
        '  ' +
          p.name.padEnd(12) +
          String(p.state).padEnd(9) +
          (p.pid ? 'pid ' + p.pid + '  ' : '') +
          (p.lastRunAt ? 'last run ' + ago(p.lastRunAt) + '  ' : '') +
          (p.nextRunAt && p.state !== 'running' ? 'next ' + ago(p.nextRunAt) + '  ' : '') +
          (p.failed ? 'LAST RUN FAILED (' + p.failed + '; keyflip daemon logs ' + p.name + ')  ' : '') +
          (p.restarts ? p.restarts + ' restart(s)' : ''),
      );
    });
    if (st.ui) io.print('  ui          ' + st.ui.url);
    if (st.folded.length) io.print('  folded in   ' + st.folded.join(', '));
    if (st.doubled.length)
      io.print('  ⚠ also running next to it: ' + st.doubled.join(', ') + ' (keyflip daemon start)');
    if (st.autoswitch) io.print('  autoswitch  ' + st.autoswitch);
    if (notices.length) {
      io.print('Needs you:');
      notices.forEach(function (n) {
        io.print('  - ' + n.text + (n.fix ? ' — ' + n.fix : ''));
      });
    }
    return;
  }
  if (sub === 'logs') {
    const part = rest[1] && rest[1][0] !== '-' ? rest[1] : null;
    const n = parseInt(flagVal(rest, ['-n', '--lines']) || '50', 10) || 50;
    const r = d.logs(ctx, part, n);
    if (asJson) return out(r);
    if (!r.ok) return io.fail(r.reason + (r.file ? ' (' + r.file + ')' : ''));
    r.lines.forEach(function (l) {
      io.print(l);
    });
    return;
  }
  if (sub === 'ui') {
    const st = d.status(ctx, deps.launchd || {});
    if (asJson) return out({ ok: !!st.ui, ui: st.ui });
    if (!st.ui) return io.fail('keyflipd is not serving its page (not running, or daemon.port is 0)');
    io.print(st.ui.url + '   (data: ' + st.ui.url + '/api/state)');
    return;
  }
  if (sub === 'notices') {
    const list = needshuman.list(ctx);
    if (asJson) return out(list);
    if (!list.length) return io.print('No "needs human" notices.');
    list.forEach(function (n) {
      io.print(n.key + '\n  ' + n.text + (n.fix ? '\n  fix: ' + n.fix : '') + '\n  since ' + n.firstAt);
    });
    return;
  }
  if (sub === 'clear') {
    if (!rest[1]) return io.fail('usage: keyflip daemon clear <key>   (keys: keyflip daemon notices)');
    const ok = needshuman.clear(ctx, rest[1]);
    if (asJson) return out({ ok: ok });
    return ok ? io.print('cleared ' + rest[1]) : io.fail('no notice ' + rest[1]);
  }
  return io.fail(USAGE);
}

export { daemonCli, USAGE };
