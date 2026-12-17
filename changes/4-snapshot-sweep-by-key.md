---
section: Fixed
issue: 4
---

**The snapshot sweep removes each snapshot by its whole primary key** (agbossjs/mysql#4): `sweepSnapshots` was one `DELETE … WHERE snapshot_hash NOT IN (…)` over the live instances, the resting executions' builds and the queued or running children. On MySQL 8.4 the subqueries of a `DELETE` read every row they reach under a shared lock, so the sweep waited for a child another instance was claiming, an instance's heartbeat or a run's record that another session held — of any application — and failed with `ER_LOCK_WAIT_TIMEOUT` (1205). Now the snapshots nothing names are read without a lock, each is locked by its key and read again (a locking read's subqueries take no lock), then deleted by its key, under the application's lock as before. Which snapshots are removed is unchanged. No migration.
