---
section: Fixed
issue: 10
---

**An erasure run during a rollout from 0.1.3 is completed by 0.1.4** (agbossjs/mysql#10, agbossjs/agboss#1628, #1614, #1613): a 0.1.3 instance does not know the durable root queue and the execution streams of 0.1.4, so an erasure it runs while both versions are up reports that it is done and leaves the tree's rows there. The sweeps of 0.1.4 (`deleteExpiredBefore` of the root queue, `deleteExpired` of the streams) now finish it first, whatever the retention: a root with a business key is tombstoned, any other is deleted, and a stream goes with its events. Each find is logged as a count (`root-queue.erasure-finished`, `execution-stream.erasure-finished`). **During a rollout from 0.1.3 run no erasures**; one that ran is completed by the first sweep of 0.1.4. A 0.1.3 instance that restarts after the migration refuses to start (`SchemaTooNew`): roll forward, not back.
