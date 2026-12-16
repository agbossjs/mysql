---
section: Fixed
issue: 4
---

**The A2A tasks' recovery sweep locks and removes each row by its whole primary key** (agbossjs/mysql#4): `MySqlA2ATaskRepository.deleteExpired` removed an endpoint's finished tasks and their messages by two `DELETE`s over `endpoint = ? AND state IN (…) AND status_at < ?` (the messages joined to their tasks) and the messages whose task is gone by one `DELETE … NOT EXISTS (…)`. On MySQL 8.4 these are answered by a scan of the table once the swept rows are a large share of it, and the rows a `DELETE`'s join or subquery reads are locked too: the sweep waited for a task in flight or its message that another session held and failed with `ER_LOCK_WAIT_TIMEOUT` (1205). Now the candidates are read without a lock, each is locked by its key with its condition read again on the locked row, then removed by its key. Which rows are removed is unchanged. No migration.
