---
name: desktop-move
description: Decide whether the Claude desktop app should move to another account and record the recommendation; the move itself goes through the switch gate.
allowed-tools: pace, notices, desktop_recommend
---

# Desktop move

1. Call `pace`. Its `desktop` field already holds keyflip's deterministic recommendation
   (`stay` or `move` with a target).
2. Recommend a move with `desktop_recommend` only when that field says `move`, or when the
   desktop account's pool is spent and another account has room. Give the target and a reason
   made of the numbers you read.
3. You never move the app yourself. The recommendation becomes a notice; a person or the
   autoswitch service runs `keyflip switch`, whose gate waits for running work and never quits
   the app in the middle of a turn.
