---
section: Added
issue: 1
---

**An erased tree takes no mark** (agbossjs/mysql#1, agbossjs/agboss#1604): once `markErased` set `erased_at`, `requestPause`, `requestCancel` (bound or not), `requestStop`, `unpause`, `raiseFrameworkHold`, `latchHoldLift`, `clearFrameworkHold` and `clearSteer` are refused with `ExecutionError.Erased`, naming the tree and the writer, never a value — nothing written, no history row. The check is the write's first read, the fence row locked `FOR UPDATE` in its own transaction, so an erasure in flight is waited for. `markErased` clears the framework's hold (reason, build, times) in the same statement as the pause's reason and the pending steer; the hold's epoch and the fence stay. No migration.
