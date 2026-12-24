---
section: Fixed
issue: 10
---

**The build store saves a queued root's snapshot again when a sweep removed it** (agbossjs/mysql#10, agbossjs/agboss#1628, #1614): `ensureSnapshot`, which the core calls once a root it queued is committed. An instance no sweep can see alive (an ingress front, a process that stalled) could queue a root beside a sweep that had already read the queues; the snapshot was removed and no build could prove itself fit to claim the root. The call takes the lock the sweep holds, shared: calls never wait for each other, only for a sweep. When the call does not get its turn in time it rejects, and the root is queued all the same: the caller must not read that as "not accepted"; the same enqueue again with its business key answers the root that is there.
