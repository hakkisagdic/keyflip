# FAB-3378: can the Swift menu-bar app of `feat/control-center` live on today's keyflipd?

**Date:** 2026-12-21. **Method:** the branch (`bb6842b`) was read with `git show` and compared with today's `src/`. Nothing was built or run: Swift needs a Mac. Sizes are estimates in lines of code.

**Short answer: drop the app.** It can be made to work, but what it shows about accounts and quota is already in today's menu-bar plugins (`keyflip menubar --install`, `menubar/keyflip.2m.sh`) and web panel; the rest is scores computed from the same readings, and one machine's own status files. Keep the branch and its bundle as an archive. If a native menu-bar app is wanted later, write a small new one on the HTTP API (about 600 lines) and do not port this one.

## 1. What the app shows, and who has it today

The app asks for one object, `control-center`, with 136 fields. The window reads 68 of them and the view model 4 more. Ten of these 72 are data (below); the others are scores, ratios and texts that `src/controlcenter.js` computes from them.

| App field                                               | Today                                                         | Gap                                                                                                                                                 |
| ------------------------------------------------------- | ------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `accounts[]`: weekly used, reset                        | `/v1/usage` rows with pool `weekly`; `/v1/pace` accounts      | none                                                                                                                                                |
| `accounts[]`: 5-hour used and reset                     | **not served**                                                | `quotatable.js` hides Claude's 5-hour pool on purpose; `pace.js` has it, `paceData` leaves it out. The app's menu-bar title is built on this number |
| `activeAccount`, `accounts[].active`, `enabled`, `tier` | `/v1/pace` names only the Desktop account (`desktop.current`) | the active CLI account, enabled and tier are missing. `keyflip panel` (another server) has active, enabled and the 5-hour window                    |
| `accounts[].token` (state, expiry, last refresh)        | only as `notices` when a login needs the owner                | no per-account token state                                                                                                                          |
| `quotaForecast`                                         | `/v1/pace`: burn per hour, safe rate, recommendation, `next`  | none; today's answer is the better one                                                                                                              |
| `otherQuotas[]`                                         | `/v1/usage`: every provider, with source and age              | none; today has more                                                                                                                                |
| `failover` (engaged, legs, cap, spend)                  | `keyflip failover status --json`                              | not on HTTP                                                                                                                                         |
| `services[]`                                            | `/api/state` `daemon.parts`                                   | keyflip's own parts only; the app also lists services of other tools                                                                                |
| `fleet`, `server`, `statusBoard`, owner queue           | **nothing**                                                   | read from another tool's files on one machine; not keyflip's data                                                                                   |
| `auditTimeline`                                         | `keyflip history`                                             | not on HTTP                                                                                                                                         |
| `preferences`                                           | `keyflip config`                                              | not on HTTP; `daemon.autoswitchIntervalSeconds`, `desktop.snoozeUntil` and `menubar.statusFile` do not exist today                                  |

## 2. The two ways

|            | (a) Swift client on keyflipd's HTTP                                                                     | (b) `GET /api/control-center` in keyflipd                                                            |
| ---------- | ------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| Node side  | about 60 lines: 5-hour window, active account, failover state in `/v1/pace` or `/api/state`, with tests | 400 to 600 lines for the ten data fields; the branch's own file is 7,135 lines (plus 2,160 of tests) |
| Swift side | client 219 → about 80 lines; models 2,452 → about 250; view 1,598 → about 500. In effect a new app      | client about 80 lines; models and view stay, with about 60 fields that are always empty              |
| Upkeep     | two small contracts that already have users                                                             | a second state object beside `/api/state` that only this app reads                                   |
| Size       | **M**                                                                                                   | **L**                                                                                                |

Way (a) is better if the app is wanted. Way (b) also brings another tool's paths and service names into a public repo.

## 3. The calls that change something

keyflipd answers `GET` only, on purpose, so each action has to run the CLI.

| App call                       | Today                                                                                                                                                                                 |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `daemon install -y`            | `keyflip daemon start` (no `-y`; it asks nothing, refuses while runner jobs run unless `--force`, installs `dev.keyflip.daemon` and folds the old jobs in). The old command now fails |
| `daemon control-center --json` | none                                                                                                                                                                                  |
| `switch`                       | `keyflip <account>`; the menu-bar plugin already does this on a click                                                                                                                 |
| `failover` on / off            | `keyflip failover on` / `off`                                                                                                                                                         |
| `run-now <job>`                | no single command; `keyflip refresh --all --due`, `keyflip autoswitch --once`, `keyflip conv index` do the work                                                                       |
| `config` set                   | `keyflip config set <key> <value>`, for the keys that still exist                                                                                                                     |
| `service-restart`              | none; five of its six allowed labels belong to other tools, and its keyflip label `com.keyflip.daemon` is now `dev.keyflip.daemon`                                                    |

The app also looks for keyflip in two fixed folders and one developer's project folder. That would have to become the recorded path (`src/selfbin.js`).

## 4. Signing and distribution

- **On the owner's own Mac:** no Apple account is needed. A locally built bundle with an ad-hoc signature runs, and `scripts/build-keyflip-app.sh` already does this for the notification app. `Info.plist` is needed (`LSUIElement`, bundle id). `Entitlements.plist` is not: the sandbox is off, and the network entitlement has no effect without it.
- **For other users:** a Developer ID signature, the hardened runtime and notarization, so a paid Apple developer account. The branch's Makefile has the steps, but they were not tried here. keyflip ships no notarized binary today.

## 5. Recommendation

**Drop.** Leave the branch unmerged, as the card says. One thing is worth taking, as its own small card: serve the 5-hour window and the active CLI account in `/v1/pace` (about 60 lines with tests, size S). It helps the plugin and the page, and any later native app starts from it.
