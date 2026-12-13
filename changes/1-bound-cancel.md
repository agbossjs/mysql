---
section: Added
issue: 1
---

**The bound cancel** (agbossjs/mysql#1, agbossjs/agboss#1552): `requestCancel(tree, transition, { expectedHoldEpoch })` answers whether it marked the tree — only while the tree's fence row holds it (a hold, no lift latched, that epoch), decided under the row's lock (`SELECT … FOR UPDATE`, the guards evaluated on the committed row after the wait); on a miss nothing is written: no seed row, no mark, no history row. No migration.
