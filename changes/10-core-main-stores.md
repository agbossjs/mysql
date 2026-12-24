---
section: Added
issue: 10
---

**The record and build stores follow the core's 0.1.4 contracts** (agbossjs/mysql#10, agbossjs/agboss#1614, #1661, #1689): `MySqlExecutionRecordRepository.appendIfRunAbsent` writes a run's record once, however many instances race (one transaction under the thread's row), `pruneThreadTurns` removes an active thread's ended records past a window with their pause answers and the status history before it, and the build store's `forgetExecutionBuilds` removes the build identity of ended trees. Migration `0003_0_1_4_build_is_worker` adds `is_worker` to `agboss_build_instances` (`ALGORITHM=INSTANT`, online): `liveBuilds` counts only worker instances, an `Api` instance's row keeps its snapshot alive without being a live build. Rows written before it are workers. The audit log reads the `traceparent` the core writes on a takeover and a hand-over (agbossjs/agboss#1611); 0.1.3 refused such a row.
