---
section: Added
issue: 10
---

**`MySqlRootExecutionQueueRepository`: the durable queue of root executions** (agbossjs/mysql#10, agbossjs/agboss#1614, ADR-0045): `app.enqueue` writes an accepted root into `agboss_root_execution_queue` and answers at once; any worker claims the longest-waiting root with `SELECT … FOR UPDATE SKIP LOCKED`, so of two instances exactly one gets it and neither waits on the other. A business key is a unique key of the table (one live digest per tenant), decided in the transaction that saves the row; a replay, a conflict, an erased tree and a key that ran out answer as the contract says. Claims take only what the claiming build may start (pins, rank, entries) and skip rows whose payload codec the worker cannot read. An erasure tombstones a row with a business key and deletes any other; `holdsDataOf` answers from the store's data map. MySQL has no `LISTEN`: there is no `watchQueued`, roots are claimed at the sweep. Migration `0004_0_1_4_root_execution_queue` adds the table (online-safe). `MySqlDriver` brings the store with the others. The snapshot sweep keeps the snapshot a queued or running root names.
