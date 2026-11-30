# Automated Claude Desktop Account Switch

`keyflip` can optionally coordinate Claude Desktop account switches through a journaled state machine (`src/kfagent/desktopflow.js`) instead of waiting indefinitely for an idle window.

> **Status:** The pre-restart warning hook, journaled orchestrator, UI guard, abort/rollback path, and `--dry-run` rehearsal are covered by automated unit and CLI tests with fakes. Live end-to-end session resume remains **unproven** until Rehearsals A–C complete in a live window.

## Configuration & Opt-In

The agent orchestrator is **disabled by default** so existing `desktop.autoRestart` behavior stays unchanged unless opted in:

- `desktop.agent` (`false` default) — route `desktoprestart.processPending` through the 9-step journaled flow.
- `desktop.autoRestart` (`true` default) — allow `keyflip` to quit and reopen Claude Desktop when switching accounts.
- `desktop.turnWaitSeconds` (`600` default) — bounded wait at `turn_edge` while Desktop-hosted sessions are busy before proceeding to quit.
- `desktop.minSwitchIntervalHours` (`12` default) — cooldown window after a completed switch or a `stopped` mismatch.

Enable the orchestrator with:

```sh
keyflip config set desktop.agent true
```

## Nine-Step Journaled Flow

Each switch creates a mode `0600` journal under `<configDir>/agent/desktop/<id>.json` and advances step-by-step:

1. `prepare` — verify the target profile has a saved Desktop login, record the previous profile/org for rollback, snapshot active session pointers, and consolidate Desktop session indexes (`appsessions.consolidate`) while preparing.
2. `notice` — check whether the Claude Code `desktop-notice` hook is installed. If not installed, record `skipped: hook not installed` and continue normally.
3. `turn_edge` — poll Desktop-hosted sessions at `~/.claude/sessions/<pid>.json`. While busy sessions remain and `elapsed < desktop.turnWaitSeconds`, defer (`status: waiting`); once idle or past the deadline, proceed.
4. `quit` — quit the main Claude Desktop executable (never helper/clone instances). If a quit confirmation dialog blocks exit, the guarded UI driver (`src/kfagent/ui.js`) inspects the dialog via rule `K4` (`safe-confirm` only on known quit buttons).
5. `swap` — confirm Desktop is closed, then apply the target profile credentials (`appauth.applyFromProfile`).
6. `open` — relaunch Claude Desktop and wait for the main process to appear.
7. `verify` — re-read the active Desktop org/profile (`appauth.detectActiveOrg`). If it matches an unexpected org or stale previous org, automatically roll back (`quit -> apply previous while closed -> open -> verify`) and close the journal as `rolled-back` (or `stopped` if rollback fails). If a sign-in challenge or secure field appears (`K4`), pause with `needs-person`.
8. `resume` — locate saved sessions in the reopened Desktop UI and prompt them to continue (see below).
9. `close` — mark the journal `closed` with result `completed`.

### Inspecting & Aborting an Open Flow

- `keyflip agent status [--json]` — print whether a flow journal is open (`open: false` when idle, or `step`, `target`, `ageSeconds` when open).
- `keyflip agent abort` — if an open flow has reached or passed `swap`, restore the previous Desktop login using the orchestrator's rollback path (`desktopflow.rollbackToPrevious`) while Desktop is closed, reopen Desktop, and close the journal as `aborted`. When no flow is open, prints a notice and exits `0`.

## Pre-Restart Warning Hook (`desktopnotice`)

When a flow journal is open, running Claude Code sessions can be warned once before Desktop restarts:

```sh
keyflip hook install --desktop-notice
```

- Adds marker-tagged (`keyflip-desktop-notice`) entries to `PostToolUse` and `UserPromptSubmit` in `~/.claude/settings.json` (`ctx.claudeSettingsPath`).
- Creates a timestamped backup under `<configDir>/backups/`, writes atomically, and refuses untouched if `settings.json` contains invalid JSON.
- `keyflip hook uninstall --desktop-notice` removes only `keyflip-desktop-notice` entries and leaves all other user settings and hooks intact.
- `keyflip hook desktop-notice`:
  - Checks `kfagent/journal.listOpen(ctx)` first. When no flow is open, exits `0` with no stdout and no extra file reads.
  - When a flow is open, computes remaining minutes `N` from `desktop.turnWaitSeconds` and emits JSON `additionalContext` (`"Desktop will restart in N min; commit and push your work branch."`) once per Claude session, tracked by a mode `0600` marker under `<configDir>/agent/notice/`.

## Post-Restart Session Resume (`desktopresume`)

`src/desktopresume.js` implements the `resume` seam of `desktopflow.runTick`:

1. **Sanitized pre-quit snapshot (`snapshotSessions`)** — reads local Desktop session indexes (`claude-code-sessions` and `local-agent-mode-sessions`, excluding archived/tombstoned items) and retains **only** four sanitized fields via `journal.sanitizeSession`: `sessionId`, `cliSessionId`, `title`, `cwd`. No transcript text, messages, emails, tokens, or raw home paths are stored.
2. **Closed-app index consolidation (`consolidateForTarget`)** — runs `appsessions.consolidate` only when Desktop is closed.
3. **Guarded UI resume (`resumeSessions`)** — for each saved session, finds its row by title in `ui.snapshot`, clicks it via `ui.click`, locates a non-secure prompt input, and types the fixed-table key `resume_prompt` (`"Continue where you left off."`) via `ui.typeFixed`.
4. **Busy polling** — polls the session status record up to 2 minutes (`120000 ms`). If no `busy` signal exists (`unknown`), records the session as `unverified` rather than fabricating `busy`.
5. **Fallbacks & single notification** — if a session cannot be opened in the UI:
   - `claude://` deep-link fallback is **off by default** (`allowDeepLink: false`) until measured in live rehearsal.
   - Records a `claude --resume <cliSessionId>` headless fallback suggestion when `cliSessionId` is present.
   - Emits **one** consolidated notification naming every unopenable session title.

## Hard Safety Boundary (`src/kfagent/guard.js`)

Before any UI click or text entry, `guard.checkScreen` and `guard.checkAction` enforce an unbypassable boundary (`outcome: 'needs-person'`):

- Any `AXSecureTextField`, `secure: true`, or password field is refused.
- Challenge URLs (`/challenge`, `accounts.google.*/pwd`, `totp`, `challenge`) and challenge prompts (`"Verify it's you"`, 2-step, passkey, verification code) are refused.
- Account-creation buttons (`Create account`, `Sign up`, `Hesap oluştur`) are refused.
- `ui.typeFixed` accepts only keys from `guard.FIXED_TEXTS` and writes via `--stdin` (arbitrary strings and prototype keys are rejected).
- Shadow/optional decision models (`agent.decisionModel`) can never override a `K4` hard boundary.

### Shadow Decision Model & A/B Replay (`keyflip agent ab`)

When `agent.decisionModel` is set, `src/kfagent/judge.js` routes `K1`–`K4` judgment calls through the local gateway (`agent.endpoint`, timeout `agent.decisionTimeoutMs` defaulting to `2000` ms): non-ollaya models (such as `qwen2.5:0.5b`) use `/v1/chat/completions` with a strict JSON-schema enum, while `laya*` and `clef*` models use `/v1/systemone`. Only masked counts, percentages, enum flags, and account aliases are sent, any timeout/error/off-enum response falls back cleanly to the deterministic rule, and `desktopflow.runTick` records each call to mode `0600` `<configDir>/agent/shadow.jsonl` while `agent.shadow` (`true` default) keeps the rule authoritative. To compare rule (`A`), `qwen2.5:0.5b` (`B`), `laya:multilingual` (`C`), and `clef` (`D`) offline or against a local gateway, run `keyflip agent ab --log <file> --arms A,B,C,D [--json]` (`src/kfagent/replay.js`), which masks account labels to `acct-N`, injects 20 synthetic `K3` anomalies, logs mismatches for owner labelling under `<configDir>/agent/ab-mismatches.jsonl` (skipping `K4` unless `--k4 <file>` is supplied), and enforces that no arm leaves shadow automatically without owner labels favouring it alongside `>= 95%` agreement and `<= 2000 ms` p95 latency (ties go to `B`).

## Rehearsal Plan (`keyflip agent rehearse`)

Preview the rehearsal plan without writing files or touching Desktop, Keychain, or the network:

```sh
keyflip agent rehearse --to <target-account> --dry-run
```

In a scheduled live maintenance window, run:

```sh
keyflip agent rehearse --to <target-account>
```

The live rehearsal covers three checks and writes a sanitized report to `<configDir>/agent/rehearsal-<YYYY-MM-DD>.json` (mode `0600`):

- **Rehearsal A (End-to-End Switch & Timing):** Runs the 9-step flow to `<target-account>` and records per-step durations from journal timestamps.
- **Rehearsal B (Warning & Session Resume):** Verifies that running sessions receive the `desktop-notice` warning once, quit at turn-edge/deadline, and either resume cleanly or emit one consolidated fallback notification.
- **Rehearsal C (Guard & Abort):** Confirms hard-boundary stops (`needs-person`) and that `keyflip agent abort` restores the prior login if aborted at or after `swap`.
- **Hypothesis 2 (+5 min / +30 min CLI Check):** Reads `identity.liveSync` before the switch and again at `+5 min` and `+30 min` to confirm that switching Desktop does not unexpectedly alter the active CLI login.
