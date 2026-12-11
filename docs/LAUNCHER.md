# Launcher Integration (Alfred)

**English** | [Türkçe](./LAUNCHER.tr.md)

`keyflip launcher alfred` lets you check which account is active, inspect cached 5h/7d quotas, switch accounts, or rotate to the next account straight from Alfred on macOS — with zero background process.

- **Command-activated only:** No daemon or helper stays running; Alfred invokes `keyflip` when you open the workflow.
- **In-place switches only:** `--run` and `--next` always pass `--only=cli` and refuse `--restart`, so running Claude Desktop or browser windows are never closed.
- **Policy-enforced:** Switches go through the standard `keyflip switch` / `keyflip next` path and respect `keyflip policy` rules (use `--force` only when you intentionally override a rule).
- **MCP-safe:** Listing accounts is read-only; no mutating MCP tool is exposed for launcher actions.

---

## CLI Usage

```bash
keyflip launcher alfred [--query <text>]
keyflip launcher alfred --run <name> [--force]
keyflip launcher alfred --next [--strategy best|next-available|soonest-reset] [--group <g>] [--force]
```

### Query filtering behavior

- **Empty query (`keyflip launcher alfred`):** Returns `{ "items": [...] }` with `accounts.length + 2` items:
  1. `"Active: <account> · 5h N%"` (informational header, `valid: false`, no `arg`).
  2. One item per saved account (`arg` = validated account name, `subtitle` = 5h/7d cached quota).
  3. `"Rotate to next"` (`arg` = `"__next__"`, actionable when at least 2 accounts are saved).
- **Non-empty query (`--query <text>`):** Filters saved accounts by case-insensitive substring match against the account name or email, omits the non-actionable Active header so the top match is selected immediately, and includes `"Rotate to next"` only when at least 2 accounts exist and the query matches `"rotate to next"`. If nothing matches, it returns `{ "items": [] }`.

---

## Wiring an Alfred Workflow

1. Open **Alfred Preferences → Workflows** and create a new **Blank Workflow**.
2. Add a **Script Filter** input:
   - **Keyword:** e.g. `kf` (choose **Argument Optional**).
   - Uncheck **Alfred filters results** (so `keyflip` filters via `--query`).
   - **Language:** `/bin/zsh` (or `/bin/bash`) with **with input as `{query}`**.
   - **Script:**
     ```bash
     keyflip launcher alfred --query "{query}"
     ```
     *(If Alfred's PATH does not include your Node/npm bin directory, use the full path to `keyflip`.)*
3. Connect the Script Filter to a **Run Script** action:
   - **Language:** `/bin/zsh` (or `/bin/bash`) with **with input as `{query}`**.
   - **Script:**
     ```bash
     keyflip launcher alfred --run "{query}"
     ```
   - Selecting any account passes its account name (`arg`) to `--run`. Selecting **Rotate to next** passes `__next__`, which `--run` automatically routes to `--next` rotation.
4. *(Optional)* Add a **Post Notification** output after Run Script to confirm the switch.

---

## Security & Safety

- **Account-name `arg`:** `arg` and `uid` always use the validated account name (`^[A-Za-z0-9][A-Za-z0-9._-]*$`, or `__next__` for rotation) — never the email address and never unsanitized display strings.
- **No injection:** Control characters and newlines are stripped from titles/subtitles, and invalid profile names are marked `valid: false` with no `arg` and rejected by `--run`.

---

## Raycast

`renderRaycast` / `keyflip launcher raycast` is intentionally out of scope for `src/launcher.js` because Raycast requires a separate TypeScript/React extension rather than a Script Filter JSON stream.
