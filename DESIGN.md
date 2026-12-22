# Design of the web pages

Covers the pages `src/panel.js` serves or writes: `keyflip panel`, `keyflip panel --export` (the static snapshot) and
`keyflip fleet panel`. All three share one stylesheet (`STYLE`). `test/panel.test.js` checks the rules marked (tested).

## Principles

- **Status, not decoration.** A page answers "which account can work, and what is happening". No gradients, no
  illustration, no animation, no marketing text.
- **Measured or a dash.** A figure keyflip cannot read is `—` with the reason under it, never `0` (tested).
- **Nothing leaves the machine.** No web font, script, image or style from a network. The snapshot has no script at all
  (tested).
- **No personal data on screen.** A dashboard ends up in screenshots. Accounts are shown by their keyflip name; an address
  is only the hint `a…@b…`; the home folder reads `~`; other personal data (`src/pii.js`) in a preview is redacted. This
  happens on the server, in `viewState` and `viewFleet`, so the page data is clean too (tested).

## Colors

Defined once per theme on `:root`; the light theme follows `prefers-color-scheme`. Use the variable, never a hex value.
Every text color reaches 4.5:1 on `--bg` and on `--card` in both themes (tested).

| Variable                  | Use                                        |
| ------------------------- | ------------------------------------------ |
| `--bg`, `--card`, `--bar` | page, card, hairline border and empty bar  |
| `--fg`, `--muted`         | text; labels, units and times              |
| `--accent`                | the active account or provider, sparklines |
| `--ok`, `--warn`, `--bad` | used below 70 %, from 70 %, from 90 %      |

Color never carries a meaning alone: the percentage stands next to the bar, and the active account has a check mark.

## Type and numbers

- System font, 14 px / 1.5. Section headings 13 px, uppercase, `--muted`. Labels 11 to 12 px. A key figure is 22 px.
- `font-variant-numeric: tabular-nums` on `body`, so digits stay in their columns when the page refreshes (tested).
- Percentages are whole numbers. A time is `YYYY-MM-DD HH:MM`.

## Parts

- **Key figures (`.kpis`, `.kpi`)**: one row at the top; label, value, one line that explains it. `buildKpis` makes them;
  add one only for something keyflip measures. The live page and the snapshot use the same `kpiCards` function (tested).
- **Card (`.card`)**: one account: name, address hint, 5-hour bar, 5-hour and 7-day percentages, 24-reading sparkline.
- **Chip (`.chip`)**: a provider or a detected tool. **List (`.list`)**: sessions and keepsakes.
- **Activity (`.cal`)**: 26 weeks, one column a week, inside a `.scroll` box.

## Small screens

- A column minimum is written `min(230px, 100%)`, so it is never wider than the screen (tested).
- Up to 600 px: one card per row, two key figures per row, tighter header.
- Long paths and previews wrap (`overflow-wrap: anywhere`). Only a `.scroll` box scrolls sideways, never the page.
