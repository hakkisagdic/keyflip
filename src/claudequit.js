// Quit the Claude desktop app and keep a record of every button pressed on the way (FAB-4823). platform.js decides and
// presses; here each press becomes one line in the keyflip log and one `desktop.quit-press` event in the ledger: which
// window, which button, what the Accessibility API answered (0 is success) and whether Claude was gone within a second.
import * as _appctl from './platform.js';
import * as _ledger from './ledger.js';
import * as _log from './log.js';

function describe(a) {
  return (
    'pressed "' +
    a.button +
    '" on ' +
    a.kind +
    ' ' +
    a.window +
    ': ' +
    a.result +
    ', AXError ' +
    (a.axError === null ? 'none' : a.axError) +
    ', ' +
    (a.closed ? 'closed within 1 s' : 'still open after 1 s')
  );
}

/**
 * platform.quitClaude for this machine's Claude, with its presses recorded.
 * @param {any} ctx
 * @param {object} [opts] quitClaude's options
 */
async function quitClaude(ctx, opts) {
  const r = await _appctl.quitClaude(ctx.platform, Object.assign({ instancesBase: ctx.instancesBase }, opts));
  const attempts = (r && r.attempts) || [];
  attempts.forEach(function (a) {
    const text = describe(a);
    _log.log('desktop quit: ' + text);
    _ledger.append(ctx, {
      kind: 'desktop.quit-press',
      tool: 'claude-desktop',
      surface: 'desktop',
      result: a.result === 'pressed' ? (a.closed ? 'closed' : 'open') : a.result,
      reason: text,
    });
  });
  if (attempts.length)
    _log.log(
      'desktop quit: ' + attempts.length + ' press(es), result ' + r.result + (r.pressed ? '' : ', none worked'),
    );
  return r;
}

export { quitClaude };
