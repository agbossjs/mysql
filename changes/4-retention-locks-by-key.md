---
section: Fixed
issue: 4
---

**The pauses' retention locks and removes each candidate by its whole primary key** (agbossjs/mysql#4): its row lock (`SELECT … FOR UPDATE`) and its `DELETE` named up to 200 keys in one `(tenant_id, pause_id) IN (…)` list, and MySQL answered such a list over a table of a few hundred pauses with a scan of the primary key — `FORCE INDEX (PRIMARY)` rules out the other indexes, not the scan. The scan waited for a pending pause another session held, and the retention failed with `ER_LOCK_WAIT_TIMEOUT` (1205). Now one statement per candidate, by `tenant_id = ? AND pause_id = ?`, in the same transaction; which pauses are removed, and the chunks they are decided on, are unchanged. No migration.
