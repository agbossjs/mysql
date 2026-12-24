# CLAUDE.md — @agboss/mysql

AGBoss's stores on MySQL 8.0.22+ / 8.4 LTS (agbossjs/mysql#1, #2): several application instances,
each its own process with no shared disk, share execution trees, leases, budgets, history, rate
limits, pauses, checkpoints and the calls that leave the system on one database. The package
implements the core's infrastructure contracts (`@agboss/core/stores`); it never changes them.
MariaDB, TiDB, Vitess and MySQL older than 8.0.22 are refused at start (`MySqlUnsupportedVersionError`).

## Stack

TypeScript strict, ESM, Node 22+ · `mysql2/promise` (one pool per application instance) · zod for
every row read back · Vitest against a real MySQL (`AGBOSS_MYSQL_TEST_URL`) · Stryker on the
money-path shards.

## Commands

- `npm run check:static` — root allowlist, format, suppressions (budget 0), lint, types, knip.
- `AGBOSS_MYSQL_TEST_URL=mysql://root:pw@127.0.0.1:33306?allowPublicKeyRetrieval=true npx vitest run --maxWorkers=2`
  — the tests (they fail without a database, never skip). A MySQL for them:
  `docker run -d --name agboss-mysql-test --cpus 2 --memory 2g -e MYSQL_ROOT_PASSWORD=pw -p 33306:3306 mysql:8.4`.
- `npm run test:faults` — the core's fault suite (`tests/faults`, real pods, a database `f_<uuid>`
  per scenario), on the same `AGBOSS_MYSQL_TEST_URL`; `AGBOSS_FAULT_SHARD=k/n` for one shard. Not in
  `npm test`.
- `npm run check:api` / `npm run api:update` — the API report `api/mysql.api.md`; `npm run check:docs` —
  every `ts` block of README.md, CLAUDE.md and `wiki/Running-on-MySQL.md` compiles.
- `MUTATION_SHARD=<shard> npm run test:mutation` — Stryker on one shard of
  `scripts/mutation-shards.mjs`, `--concurrency 2` on a shared machine.

## Architecture

- `src/connection/` — `MySqlConnection` (DI token, `deps: [DATABASE_SETTINGS]`, effect `writes-db`;
  or `new MySqlConnection({ url, tablePrefix })` in a script/test) and its `MySqlPool`: every new
  connection is checked (`VERSION()`) and set up (`server-session.ts`: `READ COMMITTED`, UTC, strict
  `sql_mode`, the command timeout as `innodb_lock_wait_timeout` and `max_execution_time`, the idle
  bound `idleInTransactionTimeout` as `wait_timeout`) before it is lent. A side pool of one connection
  (`pool.seeder`) runs the autocommit seed of a tenant's lock row while a transaction holds a main one. `pool.run(sql, params)` is one statement on a connection of its own; `pool.inTransaction(work)`
  keeps one connection (`Session`) for the whole transaction. Every statement is written with the
  schema's own names (`agboss_…`) and runs on the configured `tablePrefix`'s tables (`session.ts`
  rewrites `agboss_` names). Parameters are plain values only (`MySqlParameterError` otherwise): text,
  numbers, booleans, `Buffer`, `null` — never a `Date` (times are epoch ms numbers), never an object.
  A command timeout is `StoreError.CallTimeout`; a COMMIT or an autocommit write is a known failure
  only for a server refusal of the statement (a whitelist of SQLSTATE classes, `outcome.ts`), any
  other error `StoreError.OutcomeUnknown`, and its connection is destroyed.
- `migrations/0001_baseline_0_1_3.sql`, `0002_0_1_3_steer_fence.sql` and `0003_0_1_4_build_is_worker.sql` (rerunnable: a change asked of
  `information_schema` first, MySQL has no `ADD COLUMN IF NOT EXISTS`) — the schema (conventions in the baseline's header): keys `VARCHAR`
  `utf8mb4_0900_bin` (code-point order, no padding), unbounded keys found by a STORED `<col>_hash`
  (`WHERE x_hash = UNHEX(SHA2(?, 256)) AND x = ?`), times `BIGINT` epoch ms, flags `TINYINT(1)`,
  payloads `LONGTEXT` JSON text read by the core's depth-guarded `parsedStoredJson`.
- `src/stores/` — one store per contract, `deps` as the core's SQLite store of that contract. Every
  atomic operation is one statement or one transaction at `READ COMMITTED`. MySQL has no `RETURNING`:
  a write that must answer what it wrote locks the row (`SELECT … FOR UPDATE`) and reads it in the
  same transaction. A lease's expiry is decided by the database's time (`store-time.ts`:
  `COALESCE(?, <SYSDATE(3) in ms>)`, the parameter the test's clock only when `StoreClock.source` is
  not `StoreTimeSource.Database`), read after the row's lock.
- Global lock order (agbossjs/postgres#92, agbossjs/mysql#2 spec 2), in every transaction that takes
  more than one: the child's `agboss_execution_leases` row → `agboss_fenced_effect_marks` →
  `agboss_tree_fences` (`FOR SHARE` for a fenced write's read, `FOR UPDATE` for a mark) →
  `agboss_thread_locks` (the thread's status history). The root lease's token is read by a plain
  unlocked `SELECT`, never locked from a child's transaction. A row that may not exist is seeded
  before it is locked (`tree-fence.ts`): a write lock by `INSERT … ON DUPLICATE KEY UPDATE` (it takes
  the exclusive lock whether it inserts or finds), never `INSERT IGNORE` + `FOR UPDATE` (two shared
  locks upgrading deadlock).
- Queue claims (`claim`, `claimNoticesDue`, `claimPoll`) are `SELECT … FOR UPDATE SKIP LOCKED LIMIT ?`
  then `UPDATE` in one transaction.

## Rules

- Import only `@agboss/core` public entries (`@agboss/core`, `/stores`, `/units`, `/testing`,
  `/testing/contracts`, `/eslint`); never `/internal`.
- The core's limits: 200 lines per file, 50 per function, complexity 10; no `eslint-disable`,
  `@ts-ignore`, `as any`, `as unknown as`. Components keep no state, time from the `Clock`.
- Every store runs its published contract suite through `storeConformance` against the real
  database, with and without a `tablePrefix`. Tests fail without a database, never skip.
- Stryker cannot see a clause inside a SQL string: a clause a statement's safety rests on — a row
  lock, `SKIP LOCKED`, a unique key, a tenant, token or state predicate — has a test that fails
  without it (a lock: two connections and `performance_schema.data_lock_waits`, no timer; a
  predicate: two tenants that share every id), and a lock or a trailing guard is a constant of its
  own, so the shard drops it too.
- Changelog: a fragment `changes/<issue>-<slug>.md` (see `changes/README.md`), never an edit of
  `CHANGELOG.md`.
