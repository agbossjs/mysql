---
section: Added
issue: 4
---

**The idle bound of a session, and a pool of one that never waits for itself** (agbossjs/mysql#4): every connection runs under the server's `wait_timeout` = `timeouts.idleInTransactionTimeout` (`DEFAULT_IDLE_IN_TRANSACTION_TIMEOUT`, 10 s; 100 ms to 30 s, whole seconds rounded up). MySQL has no `idle_in_transaction_session_timeout`: a lease holder frozen inside a fencing transaction kept the lease row locked until its TCP connection died; now the server ends the session and rolls it back within the bound. Fenced work that idles past it between two statements ends with its COMMIT's outcome unknown (a hand-over). And a tenant's actor lock row is seeded on a side connection of its own (an instance opens at most `poolSize` + 1): with `poolSize: 1` the first actor-bearing write of a tenant waited forever for the pool's only connection. No migration.
