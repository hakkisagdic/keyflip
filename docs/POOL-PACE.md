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
An empty `pools.kaggleCommand` (the default) means no Kaggle rows. The used hours are Kaggle's own counter, so a job
that waits in Kaggle's queue adds nothing to them.

## Compute: Kaggle, Colab, this Mac's GPU and Neural Engine

These rows carry `group: "compute"` and stand together at the end of the table.

```
keyflip pools --compute              # only this group; no account is read, and a source with no row says why
keyflip pools --compute --line       # the same on one line, for a scheduled report
```

- **mac-gpu** (macOS): keyflipd's `compute` part runs `keyflip pools sample` once a minute, which reads
  `Device Utilization %` from `ioreg` (no sudo). The row is the average of the last hour; one line per finished hour
  (`{ts, avgPct, maxPct, samples}`) goes to `<config>/compute/mac-gpu.jsonl`. If you set `daemon.parts` yourself, add
  `compute` to it.
- **mac-ane** (macOS): the Neural Engine's own counter needs root, so the programs that use it write their busy time to
  `<config>/compute/mac-ane.jsonl`: one line `{"ts": "<ISO time>", "source": "<name>", "busySec": 0..60}` per busy
  minute, opened, appended and closed each time, never truncated. Lines of the same minute are added up (at most 60 s);
  an idle minute needs no line. `scripts/coreml-embed/server.py` writes it by itself. keyflip renames both files to `<file>.<YYYY-MM>` when a month is over.
- **colab**: enter what Colab shows with `keyflip pools record --source colab --account <label> --pool units --unit credits
  --used N --left N [--expires ISO]`, or set `pools.colabCommand` to a command that prints one JSON line per account:
  `{"account", "unitsLeft", "unitsUsed", "unitsTotal", "expiresAt", "readAt"}`, or `{"account", "error", "needsSignIn"}`
  when it could not read one, or `{"account", "limit": "<text>"}` for a free account. keyflip itself reads no browser.

**Idle.** When the GPU or the Neural Engine was busy less than `pools.localIdlePct` (10) percent on average over
`pools.localIdleMinutes` (15), the report has one line for it, and one `compute.idle` ledger event is written per streak.
There is no system notification. Minutes in which the Mac slept neither start nor end a streak.

## Parking a pool

`keyflip pools park` marks a pool as stopped until a time; `keyflip pools unpark` removes the mark. The marks live in
`pools/parked.json` and every change writes a `pool.parked` or `pool.reset` ledger event.

Pool keys:

| key                          | what it parks                                                |
| ---------------------------- | ------------------------------------------------------------ |
| `<source>`                   | every account and every model of the source                  |
| `<source>:<account>`         | every model of that account                                  |
| `<source>:<account>:<model>` | that model only; the other models of the account stay usable |

The source and the account end at the first and the second `:`; the model is everything after the second `:`, so
it may hold `/`, `.` and `:` (`deepseek:tokenrouter-2:deepseek/deepseek-chat`). An account in a key cannot hold `:`.
A model park never stops another model or the account as a whole, and unparking a model leaves every other park in
place. The ledger has no model field: a model park starts its reason with `model=<model>`.

```
keyflip pools parked [--json]            # every park
keyflip pools parked <key> [--json]      # is <key> stopped? its own park, its account's or its source's; exit 1 = not parked
```

### `pools pick`: the account for the next job

`keyflip pools pick <source> [--json]` prints the first account of the source that is not parked and has no full
weekly or 5-hour window. Exit 0: that account (`--json`: `{ source, account, needsKey }`). Exit 1: none is left, and one
message says why for each. Exit 2: keyflip does not know the source or could not answer, so do not skip the job for it.

For `kiro` the order is the kiro-cli login (`kiro:kiro-cli`), then the API key accounts (`kiro:<name>`) in the order of
`pools.kiroOrder`, else by name. When the login's own fresh reading has nothing left, pick parks it until the reset of
that reading (`cause=reading-exhausted`). `needsKey: true` means: run the job as
`keyflip kiro apikey exec <name> -- <command>`. A pick that differs from the last one of the source writes one
`pool.switch` event (`from=... to=... cause=parked|exhausted|reset|manual|removed`). The MCP tool `keyflip_pools_pick`
gives the same answer and writes nothing.

### `--detect`: only a real limit parks

`keyflip pools park <key> --detect --until <iso> --by <who>` reads a job log on stdin (the last 1 MiB) and parks only
on limit evidence:

- the built-in patterns of the source (Copilot: monthly quota messages) and the patterns in
  `pools.parkPatterns.<source>`;
- a pattern that is a bare number (`429`) is a status token of its own: `429`, `HTTP 429`, `status 429` and
  `429: too many requests` count; `14290`, `req-429`, `/v1/429`, `429ms` and the milliseconds of a timestamp
  (`18:14:29.429Z`, `18:14:29,429`) do not;
- any other pattern is a case-insensitive literal substring.

Timeouts (`stream timeout`, `operation timed out`, `ETIMEDOUT`), dropped connections (`ECONNRESET`, `connection reset`,
`socket hang up`, `fetch failed`), `502`, `503`, `504`, `Bad gateway` and `Service temporarily unavailable` are never a
limit: they are blanked out of the log before any pattern is tried, even a configured one. A log with a real limit and
a timeout still parks; a log with only such failures does not (exit 1, nothing written).

The recorded reason is readable: `limit: ` and at most 60 characters of the line that held the evidence, for example
`limit: tokenrouter-2 429: too many requests`. Secrets, e-mail addresses and the home path are removed before the text
is cut. Parks written before this change carry `pattern N`; they still read, still stop their key and still unpark.
