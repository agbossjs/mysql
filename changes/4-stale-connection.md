---
section: Fixed
issue: 4
---

**A pod that wakes from a freeze no longer fails on the connections the server ended meanwhile, and each connection is set up once** (agbossjs/mysql#4): a process frozen (or its event loop blocked) past the idle bound woke with pooled connections the server had ended, and its next statements failed with `ER_CLIENT_INTERACTION_TIMEOUT` (4031) — the fault suite's sabotage 5e caught it: the zombie's write never reached the store. A session whose first statement meets that notice ran nothing on the server, so its work now runs again on another connection; a session that ran a statement is never run again. And the per-connection setup (the version check and the session's settings) ran at every loan, not once: mysql2/promise wraps a connection in a new object per loan, so the set of connections set up never found one. No migration.
