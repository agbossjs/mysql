---
section: Fixed
issue: 4
---

**The history's sweep no longer waits for a record it does not remove** (agbossjs/mysql#4): `MySqlExecutionHistoryRepository.deleteExpired` was one `DELETE … WHERE ended_at IS NOT NULL AND ended_at < ?`. On MySQL 8.4 that locking range locks the row past its end — the oldest record that has not expired — and, when the expired records are most of the table, it is a scan of the whole table: the sweep waited for a live record a save, a feedback entry or a compaction held, and failed with `ER_LOCK_WAIT_TIMEOUT` (1205). Now the candidates are read without a lock, 200 at a time, oldest end first, and each is removed by its whole primary key while it has still ended before the cutoff, in the same one transaction. Which records are removed is unchanged. No migration.
