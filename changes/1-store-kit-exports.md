---
section: Changed
issue: 1
---

**The core's store kit instead of restated copies** (agbossjs/mysql#1, agbossjs/agboss#1599): a late write into an erased tree is refused by the core's `erasedWriteOf`, the special write channels' indexes are the core's `WRITES_IDX_MAP`, and `MySqlCheckpointSaver` declares `implements LatestByStepCheckpointSaver`. No behaviour changes.
