---
section: Fixed
issue: 4
---

**A tree's deletes remove each row by its whole primary key** (agbossjs/mysql#4): `MySqlCheckpointSaver.deleteThread` deleted a tree's pending writes and checkpoints by `tenant_id = … AND (root_execution_id = ? OR <thread>)`, `MySqlChildExecutionQueueRepository.deleteAllByTenantIdAndRootExecutionId` its children and `MySqlExecutionTreeRepository.deleteAllInTree` its keys by `tenant_id = ? AND root_execution_id = ?`. On MySQL 8.4 such a `DELETE` is answered by a walk of the tenant's whole primary key, or by a scan of the table once the tree's rows outnumber the table's estimate (as a rolled back removal leaves it), and waited for another tree's row that another session held, failing with `ER_LOCK_WAIT_TIMEOUT` (1205). Now the tree's rows are read without a lock and each is deleted by its key, in one transaction. Which rows are removed is unchanged. No migration.
