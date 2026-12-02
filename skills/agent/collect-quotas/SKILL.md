---
name: collect-quotas
description: Read every account's quota and pace from keyflip's own tables and say which account should take new work.
allowed-tools: quota, pace, notices
---

# Collect quotas

1. Call `pace` for the Claude accounts and `quota` for every other provider.
2. Name the account with the most room before its reset as the one for new work. An account
   marked resting or with a spent pool is never named.
3. If a reading is missing, say which and why (the `source` and reason the tool gave). Never
   guess a number.
4. Answer in at most five short lines.

Readings come only from keyflip's caches, which the daemon's usage part refreshes. Reading a
provider's usage page in a browser goes only through a saved browser session; a sign-in page,
CAPTCHA or consent screen there is already a "needs human" notice — list it, do not act on it.
