---
section: Fixed
issue: 4
---

**The audit log's sweep no longer waits for a live tree's row** (agbossjs/mysql#4): `MySqlExecutionAuditLogRepository.deleteExpired` removed an ended tree's old rows by one `DELETE … WHERE tenant_id = ? AND root_execution_id = ? AND occurred_at < ?`. On MySQL 8.4 that locking range locks the row past its end — the tree's first row after the cutoff or, when it has none, the next tree's first row — and a range that is most of the table is a scan of it: the sweep waited for a live tree's row another session held and failed with `ER_LOCK_WAIT_TIMEOUT` (1205). Now the tree's old rows are read without a lock and each is removed by its id, in one transaction per tree as before. Which rows are removed is unchanged. No migration.
