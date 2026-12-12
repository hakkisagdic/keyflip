# Pool pace (burn-risk) alarm and Kaggle rows

`keyflip pools` flags a resetting pool that is being used too slowly for its cycle, long before the "will expire
unused" flag (last 48 hours) fires. It only measures: job routing and pacing are not changed.

## Pace

For every pool whose name says `weekly` or `monthly` and that has a reset date (not `5h`, not no-expiry pools):

- cycle: weekly = 7 days; monthly = the calendar month that ends at the reset
- `elapsedPct` = share of the cycle that has passed
- `projectedUsePct` = `usedPct / elapsed`, capped at 100; `projectedUnusedPct` = 100 minus that
- `burnRisk` is true when `elapsed >= pools.paceMinElapsed` (default 0.25), `projectedUnusedPct >= pools.paceAlarmUnusedPct`
  (default 20) and the reading is fresh (state not unknown, read within 12 h)

Rows that cannot be judged have `pace: null` and a `paceReason`. No number is ever guessed.

```
keyflip pools --burn-risk            # one line per risk row, soonest reset first
keyflip pools --burn-risk --json     # { burnRisk: [...] }; `keyflip pools --json` also has a top-level burnRisk
```

Example line: `kaggle gpu weekly: 5.8/30 h used, 24.2 left, resets 12 Dec 00:00 UTC — at this pace 81 % would reset unused`.

## Alarm

When `keyflip pools`, the MCP `keyflip_pools` tool or the periodic pool watch sees a risk row, it writes one
`pool.burn-risk` ledger event and sends one `quota` notification per pool per UTC day (notify settings apply:
`keyflip notify`).

## Kaggle GPU/TPU weekly hours

Rows `kaggle gpu weekly` and `kaggle tpu weekly` (unit hours). keyflip does not open Kaggle's credential files: it runs
a command and parses counters.

1. `pip install kaggle` and sign in the way Kaggle documents (`~/.kaggle/kaggle.json` or the `KAGGLE_*` variables).
2. `keyflip config set pools.kaggleCommand '["python3", "/path/to/keyflip/scripts/kaggle-quota.py"]'`

`scripts/kaggle-quota.py` prints one JSON line `{"gpu": {"usedHours", "totalHours"}, "tpu": {...}, "quotaRefreshTime"}`
and nothing else. A non-zero exit, a 30 s timeout or unparsable output gives rows with a reason, never an error.
An empty `pools.kaggleCommand` (the default) means no Kaggle rows.
