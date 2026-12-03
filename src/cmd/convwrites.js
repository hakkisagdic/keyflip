// `keyflip conv writes …` and `keyflip conv file …`: search and recover what agents wrote to files,
// from the masked write-input store (src/writeindex.js, slice D1). Extracted from src/cli.js the same
// way as src/cmd/fleet.js. Read-only on the store; `conv file --out` writes only the file you name.
import fs from 'fs';
import path from 'path';
import * as writeindex from '../writeindex.js';
import * as convwrites from '../convwrites.js';
import * as fsutil from '../fsutil.js';

export const CONV_WRITES_USAGE = [
  'usage: keyflip conv writes search "<text>" [--path <fragment>] [--since <ISO|7d>] [--limit N] [--json]',
  '       keyflip conv writes paths [--path <fragment>] [--json]',
  '       keyflip conv writes status [--json]',
  '       keyflip conv file <path> [--history] [--at <ISO>] [--out <file> [--force]] [--json]',
].join('\n');

const VALUE_FLAGS = ['--path', '--since', '--limit', '--at', '--out'];

function shortId(id) {
  return String(id || '').slice(0, 8);
}

export function makeCmdConvWrites(deps) {
  const { fail, flagVal, getJsonMode, getStyle, jsonOut, positionals, print } = deps;

  function words(rest) {
    return positionals(rest, VALUE_FLAGS);
  }

  function intFlag(rest, flag, dflt, min, max) {
    const raw = flagVal(rest, flag);
    if (raw == null) return { ok: true, value: dflt };
    const n = parseInt(raw, 10);
    if (!Number.isFinite(n) || n < min) return { ok: false, error: flag + ' needs a number >= ' + min };
    return { ok: true, value: Math.min(n, max) };
  }

  function mark(row) {
    return row.subagent ? ' (sub-agent' + (row.agent ? ' ' + shortId(row.agent) : '') + ')' : '';
  }

  function sizeOf(row) {
    return row.lines + ' line' + (row.lines === 1 ? '' : 's') + ', ' + row.bytes + ' B';
  }

  function cmdSearch(ctx, rest) {
    const style = getStyle();
    const q = words(rest.slice(1)).join(' ');
    if (!q.trim())
      return fail('usage: keyflip conv writes search "<text>" [--path <fragment>] [--since <ISO>] [--json]');
    const since = convwrites.parseSince(flagVal(rest, '--since'));
    if (!since.ok) return fail(since.error);
    const limit = intFlag(rest, '--limit', 20, 1, 500);
    if (!limit.ok) return fail(limit.error);
    let res;
    try {
      res = convwrites.search(ctx, q, { path: flagVal(rest, '--path'), sinceMs: since.ms, limit: limit.value });
    } catch (e) {
      return fail(e.message);
    }
    if (getJsonMode()) return jsonOut({ total: res.total, scanned: res.scanned, hits: res.hits });
    if (!res.hits.length) return print('No recorded file write matches that.');
    print(
      'File writes matching your text (' + res.total + (res.total > res.hits.length ? ', newest first' : '') + '):',
    );
    res.hits.forEach(function (h) {
      print(
        '  ' +
          style.bold(h.path) +
          '\n    ' +
          (h.ts || 'undated') +
          '  session ' +
          shortId(h.session) +
          mark(h) +
          '  ' +
          h.tool +
          '/' +
          h.kind +
          '  [' +
          h.field +
          ']\n    ' +
          style.dim(h.excerpt),
      );
    });
    print(
      '\n' +
        style.dim('Rebuild one: keyflip conv file <path>   ·   every write of it: keyflip conv file <path> --history'),
    );
  }

  function cmdPaths(ctx, rest) {
    const style = getStyle();
    let rows;
    try {
      rows = convwrites.paths(ctx, { path: flagVal(rest, '--path') });
    } catch (e) {
      return fail(e.message);
    }
    if (getJsonMode()) return jsonOut({ total: rows.length, paths: rows });
    if (!rows.length) return print('No recorded file write matches that.');
    print('Files agents wrote (' + rows.length + '):');
    rows.forEach(function (r) {
      print(
        '  ' +
          r.path +
          style.dim(
            '  ' +
              r.events +
              ' write' +
              (r.events === 1 ? '' : 's') +
              '  ' +
              (r.firstTs || '?') +
              ' → ' +
              (r.lastTs || '?') +
              (r.secretFile ? '  secret file: bodies not stored' : ''),
          ),
      );
    });
  }

  function cmdStatus(ctx) {
    const st = writeindex.status(ctx);
    if (getJsonMode()) return jsonOut(st);
    if (!st.exists) {
      print('No write index yet (conv.writes.enabled: ' + st.enabled + ').');
      print('  build it: keyflip conv index --writes   (or: keyflip config set conv.writes.enabled true)');
      return;
    }
    print('Write index · ' + st.dir);
    print('  enabled:  ' + st.enabled);
    print('  built:    ' + (st.builtAt || 'never'));
    print('  paths:    ' + st.totalPaths);
    print('  events:   ' + st.totalEvents);
    print('  blobs:    ' + st.totalBlobs + ' (' + st.totalBytes + ' bytes)');
    if (st.overWarnLimit) print('  warning:  over ' + st.warnBytes + ' bytes — prune the store by hand');
  }

  function cmdHistory(ctx, target, rest) {
    const style = getStyle();
    const res = convwrites.history(ctx, target, { at: flagVal(rest, '--at') });
    if (res.error) return fail(res.error);
    if (getJsonMode()) return jsonOut(res);
    print(res.path + '  ·  ' + res.events.length + ' of ' + res.total + ' recorded write(s)');
    res.events.forEach(function (e) {
      print(
        '  ' +
          (e.ts || 'undated').padEnd(24) +
          ' ' +
          shortId(e.session).padEnd(9) +
          (e.tool + '/' + e.kind).padEnd(18) +
          sizeOf(e) +
          mark(e) +
          (e.replayable ? '' : style.dim('  not replayable')) +
          (e.redacted ? style.dim('  ' + e.redacted + ' masked') : '') +
          (e.truncated ? style.dim('  cut at 64 KiB') : ''),
      );
    });
  }

  function cmdFile(ctx, rest) {
    const style = getStyle();
    const target = words(rest)[0];
    if (!target)
      return fail('usage: keyflip conv file <path> [--history] [--at <ISO>] [--out <file>] [--force] [--json]');
    if (rest.indexOf('--history') !== -1) return cmdHistory(ctx, target, rest);
    const out = flagVal(rest, '--out');
    if (rest.indexOf('--out') !== -1 && !out) return fail('--out needs a file name');
    const res = convwrites.recover(ctx, target, { at: flagVal(rest, '--at') });
    if (res.error) return fail(res.error);
    if (res.content === null) {
      if (getJsonMode()) return jsonOut(res);
      return fail(res.path + ': ' + res.reasons.join('; '));
    }

    let written = null;
    if (out) {
      const file = path.resolve(out);
      const force = rest.indexOf('--force') !== -1;
      if (!fs.existsSync(path.dirname(file))) return fail('could not write ' + file + ': the folder does not exist');
      try {
        if (force) fsutil.atomicWrite(file, res.content, 0o600);
        else fs.writeFileSync(file, res.content, { flag: 'wx', mode: 0o600 });
      } catch (e) {
        if (e && e.code === 'EEXIST') return fail(file + ' already exists — pass --force to overwrite it');
        return fail('could not write ' + file + ': ' + ((e && e.message) || e));
      }
      written = file;
    }

    if (getJsonMode()) {
      const doc = Object.assign({}, res);
      if (written) {
        delete doc.content;
        doc.out = written;
      }
      return jsonOut(doc);
    }
    const head =
      res.path +
      (res.at ? ' as of ' + res.at : '') +
      ' · confidence ' +
      (res.confidence === 'full' ? style.bold('full') : style.bold('partial')) +
      ' (' +
      res.events.applied +
      '/' +
      res.events.total +
      ' write(s) replayed, ' +
      res.lines +
      ' line(s))';
    // The file text goes to stdout alone so it can be piped; the verdict goes to stderr.
    if (written) {
      print(head);
      print('Wrote ' + res.bytes + ' bytes to ' + written + ' (mode 0600)');
    } else {
      process.stderr.write(head + '\n');
    }
    const note = (s) => (written ? print(s) : process.stderr.write(s + '\n'));
    res.reasons.forEach((r) => note(style.dim('  · ' + r)));
    res.notReplayable.forEach((n) =>
      note(style.dim('  · ' + (n.ts || 'undated') + ' ' + n.tool + '/' + n.kind + ': ' + n.why)),
    );
    if (!written) process.stdout.write(res.content);
  }

  return function cmdConvWrites(ctx, rest) {
    if (rest[0] === 'file') return cmdFile(ctx, rest.slice(1));
    // rest[0] === 'writes'
    const sub = rest[1];
    const args = rest.slice(1);
    if (sub === 'search') return cmdSearch(ctx, args);
    if (sub === 'paths') return cmdPaths(ctx, args);
    if (sub === 'status') return cmdStatus(ctx);
    return fail(CONV_WRITES_USAGE);
  };
}
