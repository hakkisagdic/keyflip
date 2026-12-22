// Display rows for the Kiro accounts keyflip knows as `keyflip kiro apikey` entries (FAB-5087): a second Kiro account is a
// row of its own even while nothing can read it. Only the entry's name is read: no Keychain call, no key, no request.
import { notReadable, references } from './kiroapikey.js';

const NOT_READ =
  'its usage needs the API key, which keyflip leaves in the Keychain (enter the figure: keyflip pools record --source kiro --account <name> --pool monthly --unit credits --used N --total N)';

/** Row fields for every entry without a recorded reading; one that has a record is that record's row. */
function rows(ctx, records) {
  const recorded = records.filter((r) => r && r.source === 'kiro').map((r) => r.account);
  return references(ctx)
    .filter((r) => r.account !== 'kiro-cli' && recorded.indexOf(r.account) === -1) // that name is the login's
    .sort((a, b) => (a.account < b.account ? -1 : 1))
    .map((r) => ({
      source: 'kiro',
      account: r.account,
      pool: 'monthly',
      kind: 'balance',
      unit: 'credits',
      state: 'unknown',
      reason: notReadable(r) || NOT_READ.replace('<name>', r.account),
    }));
}

export { NOT_READ, rows };
