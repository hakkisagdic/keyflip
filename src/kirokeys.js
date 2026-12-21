// Display rows for the Kiro accounts keyflip knows as `keyflip kiro apikey` entries (FAB-5087): a second Kiro account is a
// row of its own even while nothing can read it. Only the entry's name is read: no Keychain call, no key, no request.
import fs from 'fs';
import { NAME_RE, metaDir } from './kiroapikey.js';

const NOT_READ =
  'its usage needs the API key, which keyflip leaves in the Keychain (enter the figure: keyflip pools record --source kiro --account <name> --pool monthly --unit credits --used N --total N)';

/** The names of the saved Kiro API key entries, sorted. */
function names(ctx) {
  let files = [];
  try {
    files = fs.readdirSync(metaDir(ctx));
  } catch {
    return [];
  }
  return files
    .filter((f) => f.endsWith('.json'))
    .map((f) => f.slice(0, -'.json'.length))
    .filter((n) => NAME_RE.test(n))
    .sort();
}

/** Row fields for every entry without a recorded reading; one that has a record is that record's row. */
function rows(ctx, records) {
  const recorded = records.filter((r) => r && r.source === 'kiro').map((r) => r.account);
  return names(ctx)
    .filter((n) => recorded.indexOf(n) === -1)
    .map((n) => ({
      source: 'kiro',
      account: n,
      pool: 'monthly',
      kind: 'balance',
      unit: 'credits',
      state: 'unknown',
      reason: NOT_READ.replace('<name>', n),
    }));
}

export { NOT_READ, names, rows };
