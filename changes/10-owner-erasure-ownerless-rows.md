---
section: Fixed
issue: 10
---

**An owner's erasure reaches the rows that name no owner in that owner's threads** (agbossjs/mysql#10, agbossjs/agboss#1471): a queued root, an A2A task, a direct message, a fenced effect or an outbound call saved with no owner was left in place by `app.eraseData({ tenantId, ownerId })` when it lay in one of the owner's threads and hung on no tree of the owner; in 0.1.3 too. It is now deleted or tombstoned with the rest, as the core's stores do. A row another owner names is still never taken through a thread. After an owner's erasure on 0.1.3, ask for it again on 0.1.4 to remove such rows.
