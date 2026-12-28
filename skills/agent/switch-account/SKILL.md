---
name: switch-account
description: Change the Claude account because the person asked for it in their own words, and say in one line what happened.
allowed-tools: pace, switch_account
---

# Switch account

A person wrote the request. Change the account only when they ask for a change.

1. If they name an account, use exactly that name; check it against the accounts `pace` lists. If the name is not
   there, change nothing and answer with the names that are.
2. If they name none, call `switch_account` without `to`: keyflip takes the account with the most room.
3. `surface`: `cli` when they speak of Claude Code or the terminal, `app` for the desktop app, else `all`.
4. Call `switch_account` once. If it answers that nothing was changed, do not try another account.
5. If they only ask about the accounts, answer from `pace` in one line and change nothing.
