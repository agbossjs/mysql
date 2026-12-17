---
section: Fixed
issue: 4
---

**An erasure by the data maps deletes or rewrites each row by its whole primary key** (agbossjs/mysql#4): each collection's action was one `DELETE` or `UPDATE` by the scope's keys (`tenant_id = ? AND (<root> IN (…) OR <thread> = ?)`), a child collection's through its parent (`(tenant_id, task_id) IN (SELECT … FROM <parent> WHERE …)`). On MySQL 8.4 such a statement is answered by a scan of the table once the scope's rows are a large share of it, and the parent rows its subquery reads are locked shared: the erasure waited for another tree's or another owner's row that another session held and failed with `ER_LOCK_WAIT_TIMEOUT` (1205). Now the selected rows are read without a lock; a child's parent row is locked shared by its link, then the row by its key with its selection read again on it, then it is deleted or updated by its key. Every row of the scope still goes, a row its writer moves out of the scope is still waited for and left, and the counts of the report are unchanged; a table without a primary key is refused. No migration.
