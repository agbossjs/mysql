---
section: Added
issue: 10
---

**`MySqlExecutionStreamRepository`: the execution stream** (agbossjs/mysql#10, agbossjs/agboss#1613): one gapless, monotonically sequenced timeline per execution tree, readable from any `afterSequence` cursor on any instance. A head row per tree is seeded and locked by `appendBatch`, so two writers of one tree take turns and never get one sequence; the ring buffer keeps at most `maxEventsPerTree` events and the head says where it begins; a tree erased in between is never written or read (`ExecutionError.Erased`); the sweep removes the streams of ended trees whose time came, never a live tree's. `readAfter` reads the head and the events in one statement, so they agree. MySQL has no `LISTEN`: there is no `watchTree`, a reader polls. Migration `0005_0_1_4_execution_stream` adds the two tables; it is `stop-required`: a 0.1.3 instance does not know them, so its erasures would leave streams behind. `MySqlDriver` brings the store with the others.
