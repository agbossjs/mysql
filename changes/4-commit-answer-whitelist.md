---
section: Fixed
issue: 4
---

**A COMMIT whose answer is replaced by an error nobody foresaw is unknown, never a failure** (agbossjs/mysql#4, agbossjs/agboss#1017 scenario 23c on MySQL): a COMMIT or an autocommit write was read as a definite failure on any non-fatal server error but four (1180, 1181, 2006, 2013) — so a proxy or router that forwarded an applied COMMIT and then answered an error of its own (`08S01`, a network error) made the step fail and undo a charge that had committed. The read is now a whitelist: known only for a refusal of the statement itself (SQLSTATE class 21, 22, 23, 25, 40, 42 or 44, or a CHECK constraint, 3819); everything else is `StoreError.OutcomeUnknown` and the tree is handed over. No migration.
