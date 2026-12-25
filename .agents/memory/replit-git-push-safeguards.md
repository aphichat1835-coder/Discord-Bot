---
name: Replit Git push safeguards
description: A remote push can succeed before Replit blocks the local remote-tracking ref update.
---

After a push reports a local `.git` ref-update block, check the remote branch with a read-only `git ls-remote` before deciding whether more Git commands are needed. Do not blindly repeat the push: the remote may already contain the commit.

**Why:** Replit's Git safety guard can reject the local tracking-ref update after the server has accepted the push, producing a nonzero command exit despite a successful remote update.

**How to apply:** Confirm the remote SHA matches the intended local commit. Avoid retrying mutations or using a bypass flag unless the remote state proves it is necessary and the user authorizes that action.
