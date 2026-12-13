---
section: Added
issue: 1
---

**The polled actor and the pause id filter** (agbossjs/mysql#1, agbossjs/agboss#1520): `resolveOnPollByTenantIdAndPauseId(…, actor?)` keeps who answered through the actor write guard and in the row's `actor_ids`; `PauseFilter.pauseId` selects a pause by its id across tenants on the new index `agboss_pauses_by_pause_id` (migration 0002). A record's `treeSummary` (agbossjs/agboss#1550) is kept as saved.
