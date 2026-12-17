# Running on MySQL

Several instances of one application — pods on different machines, no shared disk — share their
execution trees, leases, budgets, rate limits, pauses, checkpoints, history and the calls that leave the
system on one MySQL 8.0.22+ / 8.4 LTS database through [`@agboss/mysql`](https://github.com/agbossjs/mysql)
(agbossjs/mysql#1–#4). This page is the core's view of it: how to wire it, what it assumes of the
database, its limits, and how it is proved. The mechanisms it rests on — the lease, fencing, recovery —
are on [Several-instances](Several-instances); every guarantee with its assumptions on
[Guarantees](Guarantees). The package's README has each setting, the migrations and the erasure policy.

> This page is kept in agbossjs/mysql (`wiki/Running-on-MySQL.md`, checked by its `npm run check:docs`)
> and copied to the core's Wiki with each release.

## Install

```sh
npm install @agboss/core @agboss/mysql
```

`@agboss/mysql` is released with the core as one train and has the core's version: it declares the peer
dependency `@agboss/core` of its release (`^0.1.3`) and is built and tested against that core on npm.
Its own dependencies are `mysql2` and `zod`; no `@langchain/*` package — the checkpoint saver extends the
core's `BaseCheckpointSaver` from `@agboss/core/stores` (agbossjs/agboss#1553). MySQL 8.4 LTS is what its CI runs on; 8.0.22 is the oldest it
starts on. MariaDB, TiDB, Vitess and older MySQL are refused at start (`mysql.unsupported-version`).

## Name the database

```ts
import { DatabaseStorage, secret } from "@agboss/core";
import { minutes } from "@agboss/core/units";
import { MySqlDriver } from "@agboss/mysql";

@DatabaseStorage({
  driver: MySqlDriver({ url: secret("MYSQL_URL"), poolSize: 20 }),
  auditLogTtl: minutes(60 * 24 * 30), // the audit log's rows
  ledgerEntriesTtl: minutes(60 * 24 * 90), // the cost ledger's entries
})
export class AppDatabase {}
```

The driver brings `MySqlConnection` and every store of the package (`MYSQL_STORES`): an application runs
on MySQL alone. The lease, fenced-effect and outbound-call stores declare one backend (`mysql`, or
`mysql:<prefix>` with a `tablePrefix`), so a fenced write and its lease check are one transaction of one
database; a mixed layout fails assembly with `[application.store-backend-mismatch]`. A `@ClusterStorage`
(Redis) may take the coordination stores' place.

## What the guarantees assume of MySQL

- **The database's clock decides a lease.** Every statement that takes, renews, yields, reclaims or fences
  under a lease reads `SYSDATE(3)` — the server's clock at that statement, never `NOW()` (the statement's
  start, which a statement that waited for a row lock would see in the past) — after the lease row's lock.
  The pods' wall clocks may disagree by any amount; the server's clock must be slewed by NTP, never
  stepped, and a failover to a server with another clock is such a step.
- **`READ COMMITTED`, InnoDB.** Every connection is set to `READ COMMITTED` (no gap locks: two workers
  seeding neighbouring rows never deadlock on a gap), UTC and a strict `sql_mode`. Every atomic operation
  is one statement or one transaction. MySQL has no `RETURNING`: a write that must answer what it wrote
  locks the row (`SELECT … FOR UPDATE`) and reads it in the same transaction.
- **One lock order** in every transaction that takes more than one: the child's lease row → the fenced
  effect's mark → the tree's fence row (`FOR SHARE` for a fenced write, `FOR UPDATE` for a cancel, a pause
  or an erasure) → the thread's status lock. A row that may not exist yet is seeded before it is locked,
  by `INSERT … ON DUPLICATE KEY UPDATE` (the exclusive lock whether it inserts or finds), never
  `INSERT IGNORE` then `FOR UPDATE` (two shared locks upgrading deadlock).
- **Locks of a whole tenant are rows.** MySQL's `GET_LOCK` is a session's, not a transaction's, and has no
  shared mode, so the tenant's erasure lock and actor lock are rows (`agboss_erasure_tenant_locks`,
  `agboss_actor_locks`) held shared by a claim or a write and exclusive by an erasure opening or an
  anonymisation. A brand-new tenant's row is seeded by an autocommit insert outside the caller's
  transaction — on a side connection for a write, by a second try of the claim's transaction for a claim —
  so two claims or writes of a new tenant never wait for each other, and a pool of one never waits for
  itself.
- **A frozen holder's locks end with the idle bound.** MySQL has no bound of a session idle inside a
  transaction; the stores set the session's `wait_timeout` to `idleInTransactionTimeout` (10 s by
  default), so the server ends a session that sent nothing for that long and rolls its transaction back. A
  pod stopped (`SIGSTOP`) inside a fencing transaction frees the lease row within that bound; a takeover or
  a cancel that waits on the row is bounded by `commandTimeout` (`innodb_lock_wait_timeout`). The pod
  wakes with pooled connections the server ended: a session whose first statement meets the server's
  inactivity notice (4031, sent before that statement, which never ran) runs again on another
  connection; one that ran a statement never does.
- **Business rows in the same database.** A fenced effect's business rows are written through
  `requireMySqlTransaction()` (or `MySqlConnection.requireTransaction()`), the effect's own transaction; a
  row written elsewhere is outside it.

## When a COMMIT's outcome is unknown

A COMMIT, or an autocommit write, is classified by whitelist. It is a definite failure only when the
server refused the statement itself: a non-fatal error with a server `errno` whose SQLSTATE class is 21
(cardinality), 22 (data), 23 (integrity, a duplicate key), 25 (transaction state), 40 (rolled back, a
deadlock), 42 (syntax or access) or 44 (check option), or a CHECK constraint (3819). Everything else — the
connection reset or ended, a fatal protocol error, a socket error, a generic `HY000`
(`ER_ERROR_DURING_COMMIT` 1180, the client's "server gone" 2006 / 2013, a proxy's own error after it
forwarded the COMMIT) or a network `08S01` — is `StoreError.OutcomeUnknown`: under a
lease the holder hands the tree over, and the next holder replays the stored outcome. A lock wait past
`innodb_lock_wait_timeout` (1205), a read past `max_execution_time` (3024) or the client's own timeout is
`StoreError.CallTimeout`. A connection after either is destroyed, never given back to the pool.

## Connections and their limits

- **Count them.** Each instance opens at most `poolSize` connections (default 10) plus one side
  connection that seeds lock rows; the migration command two (the `GET_LOCK` session and its statements).
  Pods × (`poolSize` + 1), plus a migration Job, must stay under the server's `max_connections` (151 by
  default).
- **A pool of one never deadlocks**: every transaction runs on the one connection it took, and a lock
  row's seed runs on the side connection or between two tries of a claim. A small pool queues; size it to
  the steps an instance runs at once, plus a few.
- **A fenced effect's work holds a connection and the tree's rows.** Keep it to the business rows of that
  transaction; a call to another system belongs in `OutboundCalls.send`, which holds no transaction while
  it sends. Work that idles past `idleInTransactionTimeout` between two statements is ended by the server.
- **Proxies.** The migration command needs a session of its own (`GET_LOCK`): run it against the server,
  not through a proxy that multiplexes transactions. The stores are tested against MySQL directly.

## Migrations

`agboss migrate db` (the driver's), `npx agboss-mysql migrate` (the URL from `MYSQL_URL` only) or
`migrateMySql({ url })` apply the package's migrations under one `GET_LOCK` per database and prefix. An
upgrade that changes the schema is **stop → migrate → deploy**
([ADR-0034](ADR-0034-Schema-upgrades-stop-the-old-version-first)); with migrations pending and a live
lease, the run refuses (`mysql.live-leases`) unless `--allow-live-leases`. MySQL commits each DDL statement
on its own, so each migration's history row is `applying` before its first statement and `applied` after
its last, and a run that finds `applying` completes it; the start refuses a schema left so
(`mysql.migration-incomplete`). MySQL has no `ADD COLUMN IF NOT EXISTS` nor `CREATE INDEX IF NOT EXISTS`:
a migration that alters a table asks `information_schema` first and runs the change only when it is not
there (`0002_0_1_3_steer_fence`: `pending_steer` on the tree fences, the index of a pause's id), so it
reruns.

## How the stores are proved

agbossjs/mysql's CI runs, on MySQL 8.4, on every pull request, every push to `main` and nightly:

- **`storeConformance`** (`@agboss/core/testing/contracts`) over every store, with and without a
  `tablePrefix`, two instances with two pools, the interleaving explorer and the erasure proof; and the
  clauses a mutation tool cannot see inside SQL (a row lock, `SKIP LOCKED`, a tenant, token or state
  predicate), each with a test that fails without it — two connections and
  `performance_schema.data_lock_waits` for a lock, two tenants that share every id for a predicate.
- **`faultSuite`** (`@agboss/core/testing/faults`) on the full store set: the fixture application in real
  `node` pods on a database of its own per scenario, each pod through a TCP proxy, killed, stopped, frozen
  and cut off it in all of the core's scenarios — a zombie worker woken after its lease moved, a lost
  COMMIT answer, a cancel against a child's fenced write, a crash in the middle of a hold's lift — every
  invariant checked after each, its sabotages included. It runs on the real clock, split over three
  parallel jobs (`AGBOSS_FAULT_SHARD`).
- **Mutation testing** at 100 % killed or justified, cold every night: the shards `fencing`,
  `effects-and-calls`, `money`, `pauses`, `store-bound`, `migrations`, `erasure` and `actors`.
- **The API report** (`api/mysql.api.md`) and **`check:docs`**: every `ts` block of the README and of this
  page compiles against the built package.

A store of your own on another database follows the same path: [Your-own-store](Your-own-store).
