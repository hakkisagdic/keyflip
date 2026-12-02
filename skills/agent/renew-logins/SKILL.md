---
name: renew-logins
description: Keep every renewable login fresh through keyflip's guarded renewal path and list the ones only a person can renew.
allowed-tools: renew_logins, notices
---

# Renew logins

1. Call `renew_logins` once. It renews only what keyflip can renew without a person (the
   Claude CLI OAuth refresh with its own guards; accounts with a running job are left alone).
2. Call `notices` and list every login that needs a person, with its fix line.
3. Never ask for, type or repeat a password, a code or a token. A sign-in, CAPTCHA, two-factor
   or OAuth consent step is a person's job: it stays a notice.
