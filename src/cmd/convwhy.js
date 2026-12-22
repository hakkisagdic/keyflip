// `keyflip conv why <file|commit>` and `keyflip conv score <id>`: who wrote this, and at what cost
// (src/convwhy.js, src/sessionscore.js). Read-only.
import * as convwhy from '../convwhy.js';
import * as convindex from '../convindex.js';
import * as sessionscore from '../sessionscore.js';
import * as pii from '../pii.js';

export const CONV_WHY_USAGE = [
  '       keyflip conv why <file|commit> [--score] [--limit N] [--json]   which conversations wrote it (needs the write index)',
  '       keyflip conv score <id|prefix> [--json]   token and tool efficiency of one Claude Code session, 0-100',
].join('\n');

const UNEXPLAINED_SHOWN = 10;

function scoreText(s) {
  if (!s || s.score === null) return 'score ?';
  const parts = Object.keys(s.parts)
    .filter(function (k) {
      return s.parts[k] !== null;
    })
    .map(function (k) {
      return k + ' ' + s.parts[k];
    });
  return 'score ' + s.score + '/100 (' + parts.join(', ') + ')';
}

export function makeCmdConvWhy(deps) {
  const { fail, flagVal, getJsonMode, getStyle, jsonOut, positionals, print } = deps;

  function cmdWhy(ctx, rest) {
    const style = getStyle();
    const target = positionals(rest, ['--limit'])[0];
    if (!target) return fail('usage: keyflip conv why <file|commit> [--score] [--limit N] [--json]');
    const rawLimit = flagVal(rest, '--limit');
    const limit = rawLimit == null ? 10 : parseInt(rawLimit, 10);
    if (!(limit >= 1)) return fail('--limit needs a number >= 1');
    let r;
    try {
      r = convwhy.why(ctx, target, { limit: limit, score: rest.indexOf('--score') !== -1 });
    } catch (e) {
      return fail(e.message);
    }
    if (getJsonMode()) return jsonOut(r);
    print(
      r.kind === 'commit'
        ? 'Commit ' + r.commit.slice(0, 12) + '  ' + (r.subject || '') + style.dim('  ' + r.files + ' file(s)')
        : r.path,
    );
    if (!r.total) print('  No recorded conversation wrote it.');
    r.conversations.forEach(function (c) {
      print(
        '  ' +
          style.bold(c.session.slice(0, 8)) +
          '  ' +
          c.writes +
          ' write' +
          (c.writes === 1 ? '' : 's') +
          (c.subagentWrites ? ' (' + c.subagentWrites + ' by sub-agents)' : '') +
          '  ' +
          (c.firstAt || '?') +
          ' → ' +
          (c.lastAt || '?') +
          (c.confidence === 'low' ? style.warn('  low confidence') : '') +
          (c.title ? '  ' + c.title : ''),
      );
      if (c.files)
        print(
          style.dim(
            '    ' +
              c.files
                .map(function (f) {
                  return f.path;
                })
                .join(', '),
          ),
        );
      if (c.efficiency !== undefined) print(style.dim('    ' + scoreText(c.efficiency)));
    });
    if (r.total > r.conversations.length)
      print(style.dim('  … and ' + (r.total - r.conversations.length) + ' more (--limit)'));
    if (r.unexplained && r.unexplained.length)
      print(
        style.dim(
          '  no recorded write: ' +
            r.unexplained.slice(0, UNEXPLAINED_SHOWN).join(', ') +
            (r.unexplained.length > UNEXPLAINED_SHOWN
              ? ' and ' + (r.unexplained.length - UNEXPLAINED_SHOWN) + ' more'
              : ''),
        ),
      );
    if (r.unchecked) print(style.dim('  ' + r.unchecked + ' more file(s) were not checked'));
  }

  function cmdScore(ctx, rest) {
    const ref = positionals(rest, [])[0];
    if (!ref) return fail('usage: keyflip conv score <id|prefix> [--json]');
    const rows = convindex.catalog(ctx, {}).conversations.filter(function (c) {
      const own = String(c.id).split(':').pop();
      return c.app === 'claude' && c.surface !== 'subagent' && (own.indexOf(ref) === 0 || c.id === ref);
    });
    if (!rows.length) return fail("no Claude Code session matching '" + ref + "'");
    if (rows.length > 1) return fail("'" + ref + "' matches several sessions — use more of the id");
    let s;
    try {
      s = sessionscore.scoreFile(rows[0].path, ctx.home);
    } catch (e) {
      return fail('could not read that session: ' + pii.maskPaths((e && e.message) || e, ctx.home));
    }
    const out = Object.assign({ session: String(rows[0].id).split(':').pop() }, s);
    if (getJsonMode()) return jsonOut(out);
    const c = s.counts;
    print(out.session.slice(0, 8) + '  ' + scoreText(s));
    print(
      '  ' +
        c.toolCalls +
        ' tool calls (' +
        c.failedCalls +
        ' failed), ' +
        c.linesWritten +
        ' lines written, ' +
        c.outputTokens +
        ' output tokens, ' +
        c.cachedTokens +
        ' of ' +
        c.promptTokens +
        ' prompt tokens from the cache',
    );
  }

  return function cmdConvWhy(ctx, rest) {
    return rest[0] === 'score' ? cmdScore(ctx, rest.slice(1)) : cmdWhy(ctx, rest.slice(1));
  };
}
