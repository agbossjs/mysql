---
section: Added
issue: 10
---

**`agboss db status` and `agboss db check` read a MySQL schema; `--online-only` and `--dry-run` migrate** (agbossjs/mysql#10, agbossjs/agboss#1617, #1624): `MySqlDriver` reports the schema without changing it — the version applied and expected, the steps applied and pending with their safety (`online-safe` or `stop-required`) and the least version a previous build must expect, the live execution leases and instances, and the rollout state (`uninitialized`, `current`, `online-safe`, `stop-required`, `too-new`, `incompatible`). A migration says it is safe beside the previous build with the header line `-- agboss:safety online-safe min-reader <n>`; one that says nothing is `stop-required`. `migrateMySql({ onlineOnly })` refuses a pending step that is not online-safe on a migrated database (`MySqlStopRequiredError`, `mysql.stop-required`) before any is applied, and `migrateMySql({ dryRun })` lists what it would apply and applies nothing, not even the history table. A migration left `applying` by an interrupted run is a pending step, which the next run completes.
