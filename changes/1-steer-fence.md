---
section: Added
issue: 1
---

**The pending steer** (agbossjs/mysql#1, agbossjs/agboss#1529): migration `0002_0_1_3_steer_fence` adds `pending_steer` (`LONGTEXT`, the directive's JSON, no actor) to `agboss_tree_fences` — rerunnable, each change asked of `information_schema` first. `recordSteer` runs under the tenant's shared erasure lock and the fence row's lock, refuses in Decision 46's order (erased, an erasure block of the call's or the row's keys, a cancel or stop, a hold) writing nothing, keeps the owner and thread a seeded row lacked (`COALESCE`) and writes the steer's status row; `claimSteer` and `clearSteer` are compare-and-sets under the row's lock. `markErased` and the data map clear the directive. The history's `recordSteer` merges `steers[]` by id under the row's lock; a save and a compaction keep the row's directives and their actors' ids in `actor_ids`. Run `agboss migrate db` (or `npx agboss-mysql migrate`) before deploying 0.1.3.
