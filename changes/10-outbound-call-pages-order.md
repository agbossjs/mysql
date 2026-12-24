---
section: Fixed
issue: 10
---

**The pages of `findAllByTenantIdAndStatus` are in the order of the calls' numeric ids** (agbossjs/mysql#10, agbossjs/agboss#1628): the
statement ordered by the text of the id, so once a tenant's ids crossed a power of ten (99 to 100) a listing of
more than one page — `app.pendingOutboundCallsOf`, the operator's list of outbound calls with no known outcome —
could skip calls. The rows themselves were never wrong. In 0.1.3. No migration.
