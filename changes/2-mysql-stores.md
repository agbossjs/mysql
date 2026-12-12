---
section: Added
issue: 2
---

**The MySQL stores** (agbossjs/mysql#2): `MySqlDriver({ url, tablePrefix?, poolSize?, schemaSetup?, timeouts? })` and `MySqlConnection` put every store contract of `@agboss/core` 0.1.2 on MySQL 8.0.22+ / 8.4 LTS — leases with tree fences (cancel, stop, pause, framework hold, erasure), fenced effects with their ambient transaction, outbound calls, the child queue, pauses with their polls and notices, checkpoints (two tables of the package's own), records, builds, history, the audit log, the cost ledger, rate limits, mesh requests and A2A tasks and messages — each passing its published contract suite, with and without a table prefix. Every session is `READ COMMITTED`, UTC and strict; keys compare by code point (`utf8mb4_0900_bin`); every multi-row transaction takes its locks in one global order (the child's lease, the effect marks, the tree's fence, the thread). MariaDB and MySQL older than 8.0.22 are refused at start (`MySqlUnsupportedVersionError`). The schema is `migrations/0001_baseline_0_1_3.sql`; its migration runner is agbossjs/mysql#3.
