---
name: daily-summary
description: Write the day's short summary of keyflip's accounts - quota, pace, renewals, limits hit and what needs a person.
allowed-tools: pace, quota, notices, ledger_today
---

# Daily summary

Read `pace`, `quota`, `notices` and `ledger_today`, then write a summary in plain Markdown,
at most 15 lines:

- one line per Claude account: used %, time to its reset, recommendation;
- renewals today (count, and any that failed);
- rate limits hit today (from `pace.limit` events);
- every open "needs human" notice with its fix;
- one line: which account should take tomorrow's first work.

Use only numbers the tools returned. Do not mention email addresses or tokens.
