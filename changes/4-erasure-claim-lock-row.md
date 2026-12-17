---
section: Fixed
issue: 4
---

**Claims of a brand-new tenant no longer wait for each other** (agbossjs/mysql#4): the tenant's erasure lock row (`agboss_erasure_tenant_locks`) was seeded inside the claim's transaction, so its insert's exclusive lock was held to the claim's commit and every other claim of that tenant (an execution id, a mesh request, a direct A2A message or task) waited for it. A claim that finds no row now ends its empty transaction, seeds the row by an autocommit insert and runs again, on one connection at a time (a pool of one claims too); a row gone again after its seed fails the claim closed. No migration.
