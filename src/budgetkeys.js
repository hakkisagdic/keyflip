// `keyflip budget key ...`: the terminal side of the proxy's virtual keys (virtualkeys.js, FAB-3370).
import * as config from './config.js';
import * as virtualkeys from './virtualkeys.js';

const WRITES = ['create', 'revoke', 'boost'];
const VALUE_FLAGS = ['--usd', '--try', '--rpm', '--minutes', '--hours'];
const USAGE =
  'usage: keyflip budget key [list | create <label> [--usd N|--try N] [--rpm N] | revoke <label> | ' +
  'boost <label> --usd N|--try N --minutes N|--hours N]';

// Does `keyflip budget <rest>` change the key file? (The caller then takes keyflip's lock.)
function writes(rest) {
  return rest[0] === 'key' && WRITES.indexOf(rest[1]) !== -1;
}

// { words, flags } ; a flag without a number is an error, never a silent "no limit".
function parse(args) {
  const words = [];
  const flags = {};
  for (let i = 0; i < args.length; i++) {
    if (args[i].indexOf('--') !== 0) {
      words.push(args[i]);
      continue;
    }
    if (VALUE_FLAGS.indexOf(args[i]) === -1) throw new Error('unknown option ' + args[i] + '\n' + USAGE);
    const raw = args[i + 1];
    if (raw === undefined || raw.trim() === '' || !isFinite(Number(raw))) throw new Error(args[i] + ' needs a number');
    flags[args[i].slice(2)] = Number(raw);
    i++;
  }
  return { words: words, flags: flags };
}

function amount(n, currency) {
  return currency === 'TRY' ? n.toFixed(2) + ' TRY' : '$' + n.toFixed(n < 1 ? 4 : 2);
}

function line(k, style) {
  const bits = [k.status === 'active' ? style.ok(k.status) : style.warn(k.status)];
  bits.push('spent ' + amount(k.spentUsd, 'USD') + (k.spentTry !== null ? ' (' + amount(k.spentTry, 'TRY') + ')' : ''));
  bits.push(k.cap ? 'cap ' + amount(k.cap.amount, k.cap.currency) : 'no cap');
  if (k.boost) bits.push('+' + amount(k.boost.amount, k.boost.currency) + ' until ' + k.boost.until);
  if (k.rpm) bits.push(k.rpm + ' requests/min');
  return style.bold(k.label) + '  [' + k.id + ']  ' + bits.join(' · ');
}

function run(ctx, args, io) {
  const sub = args[0] || 'list';
  let out;
  try {
    const p = parse(args.slice(1));
    const who = p.words.join(' ');
    if (sub === 'list') {
      const keys = virtualkeys.list(ctx);
      if (io.json) return io.jsonOut({ keys: keys });
      if (!keys.length) io.print('No virtual keys. Create one:  keyflip budget key create <label> --usd 10 --rpm 30');
      keys.forEach(function (k) {
        io.print(line(k, io.style));
      });
      return;
    }
    if (WRITES.indexOf(sub) === -1 || !who) return io.fail(USAGE);
    if (sub === 'create') {
      out = virtualkeys.create(ctx, { label: who, usd: p.flags.usd, try: p.flags.try, rpm: p.flags.rpm });
      if (io.json) return io.jsonOut({ created: out.key, secret: out.secret });
      io.print(line(out.key, io.style));
      io.print('  ' + out.secret);
      io.print('  This is the only time the key is shown; keyflip keeps a hash of it. Use it as the API key of a');
      io.print('  client that talks to the proxy (keyflip proxy start).');
      if (config.get(ctx, 'proxy.requireVirtualKey') !== true) {
        io.print('  Note: a caller that leaves the key out also skips its cap and limits. To refuse such requests:');
        io.print('  keyflip config set proxy.requireVirtualKey true');
      }
      return;
    }
    if (sub === 'revoke') out = virtualkeys.revoke(ctx, who);
    else {
      const minutes = p.flags.minutes !== undefined ? p.flags.minutes : p.flags.hours * 60;
      out = virtualkeys.boost(ctx, who, { usd: p.flags.usd, try: p.flags.try, minutes: minutes });
    }
  } catch (e) {
    return io.fail(e.message);
  }
  if (io.json) return io.jsonOut({ key: out });
  io.print(line(out, io.style));
}

export { run, writes, USAGE };
