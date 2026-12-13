# @agboss/mysql

MySQL stores for [AGBoss](https://github.com/agbossjs/agboss) — HarnessDSL, a typed language for agent
harnesses, embedded in TypeScript and compiled to LangGraph. They make its guarantees under failure hold
across instances on one MySQL 8.0.22+ / 8.4 LTS database: several application instances — each its own
process, no shared disk — share execution trees, leases with fencing, fenced effects, budgets, the child
queue, pauses, checkpoints, rate limits, the execution history and the audit log. A pod that dies, freezes
or loses its database mid-run is taken over by another from its last checkpoint; a protected write (a
charge) lands once; a call that leaves the system is recorded before it is sent and reconciled, never sent
again blindly. Each of these is proved by real `node` processes on one MySQL 8.4 (see [Tests](#tests)).

MariaDB, TiDB, Vitess and MySQL older than 8.0.22 are refused at start (`MySqlUnsupportedVersionError`,
`mysql.unsupported-version`): their locking reads, `SKIP LOCKED`, multi-valued indexes or
`INSERT … AS alias` differ.

## Install

```sh
npm install @agboss/mysql
```

Peer dependency: `@agboss/core` `^0.1.3` (released together). Dependencies: `mysql2`, `zod`.

## 1. Name the database

An application names its storage, and `MySqlDriver` brings `MySqlConnection` and every store of the
package, its options read once when the application starts (the URL a `secret(…)`, never printed; every
duration a `Milliseconds`). That is the only source of the connection: the application's environment is
not read, and a store class listed in `providers` beside a storage is `[storage.providers-conflict]`.

```ts
import { DatabaseStorage, secret } from "@agboss/core";
import { minutes, seconds } from "@agboss/core/units";
import { MySqlDriver } from "@agboss/mysql";

@DatabaseStorage({
  driver: MySqlDriver({
    url: secret("MYSQL_URL"), // mysql://user:password@host:3306/desk
    tablePrefix: "desk_", // optional: desk_agboss_execution_leases, …
    poolSize: 20,
    timeouts: { commandTimeout: seconds(10), idleInTransactionTimeout: seconds(10) },
  }),
  auditLogTtl: minutes(60 * 24 * 30),
  ledgerEntriesTtl: minutes(60 * 24 * 90),
})
export class DeskDatabase {}
```

`MYSQL_STORES` is every store the driver brings; `MYSQL_DURABLE_STORES` the same without the leases, the
child queue, the rate limits and the two stores that check the lease in their own transaction (fenced
effects, outbound calls) — for a driver of your own over the same classes (`defineStorageDriver`). A
`@ClusterStorage` of another backend (Redis) takes the coordination stores' place; the lease store stays the
application's durable one. `MySqlExecutionLeaseRepository`, `MySqlFencedEffectRepository` and
`MySqlOutboundCallRepository` declare one backend (`mysql`, or `mysql:<prefix>`): a fenced effect checks
its lease in its own transaction, so a mixed layout fails assembly with `[application.store-backend-mismatch]`.

Every store injects `MySqlConnection` — one `mysql2` pool per application instance, ended when the
instance stops — and answers `ping()` with `SELECT 1`. **The database's clock decides when a lease ends**:
every statement that takes, renews, yields, reclaims or fences under a lease reads `SYSDATE(3)` after the
lease row's lock, so pods whose wall clocks disagree agree on the instant of expiry.

## 2. The settings

| Option                              | Default             | What it is                                                                                                         |
| ----------------------------------- | ------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `url`                               | required            | `secret(…)` of `mysql://user:password@host:3306/<database>`; the database must be named                            |
| `tablePrefix`                       | none                | lowercase letters, digits and `_`, at most 32 (or `env(…)`): two applications in one database                      |
| `poolSize`                          | 10 (1 to 100)       | the most connections of the instance's pool; one more side connection seeds a tenant's lock rows                   |
| `schemaSetup`                       | `SchemaSetup.Check` | `MigrateOnStart` migrates at start through the migration lock                                                      |
| `timeouts.commandTimeout`           | 10 s (100 ms–30 s)  | the server's `innodb_lock_wait_timeout` (whole seconds) and `max_execution_time`; past it `StoreError.CallTimeout` |
| `timeouts.idleInTransactionTimeout` | 10 s (100 ms–30 s)  | the server's `wait_timeout` (whole seconds, rounded up): the idle bound of a session                               |

Every connection is set up before it is lent: `READ COMMITTED` (no gap locks), UTC, a strict `sql_mode`.

**The idle bound.** MySQL has no `idle_in_transaction_session_timeout`: a lease holder frozen (`SIGSTOP`, a
stalled VM) inside a fencing transaction would keep the lease row locked until its TCP connection died, and
a takeover and `app.cancel` wait on that row. So every session runs under `wait_timeout` =
`idleInTransactionTimeout`: the server ends a session that sent nothing for that long and rolls its
transaction back, freeing its locks. A fenced work that idles longer between two statements of its
transaction is ended too: its COMMIT's answer is lost (`StoreError.OutcomeUnknown`) and the tree is handed
over, never taken as done. An idle connection of the pool is ended by the same bound and opened again when
next needed; a pod that wakes from a freeze past the bound still holds such connections, and a session
whose first statement meets the server's inactivity notice (`ER_CLIENT_INTERACTION_TIMEOUT`, sent before
the statement, which never ran) runs again on another connection — never a session that ran a statement.

## 3. Migrations

The schema is versioned SQL shipped in the package (`migrations/NNNN_<name>.sql`), never created
implicitly. Run it after the old version is stopped and before the new one starts — **an upgrade that
changes the schema is stop → migrate → deploy**, never a rolling one:

```sh
MYSQL_URL='mysql://user:password@host:3306/desk' npx agboss-mysql migrate --table-prefix desk_
```

The URL is read from `MYSQL_URL` only, never from the command line (its password would be in the process
list and the shell history). Exit codes: `0` done (a second run prints nothing to apply), `1` the run
failed, `2` a usage error. The same run in code, or through the application's driver:

```ts
import { migrateMySql } from "@agboss/mysql";

const report = await migrateMySql({ url: "mysql://root:pw@127.0.0.1:3306/desk", tablePrefix: "desk_" });
console.log(report.applied.map((migration) => migration.name), report.version);
```

`agboss migrate db` migrates the database of the application's `MySqlDriver`. Every run takes one
`GET_LOCK` per database and prefix on a connection of its own, so concurrent runs serialize. MySQL commits
each DDL statement on its own: a migration's `<prefix>agboss_migrations` row is written `applying` before
its first statement and `applied` after its last, and a run that finds a row left `applying` completes it.
When migrations are pending and an execution lease is live the run applies nothing and fails with
`MySqlLiveLeasesError` (`mysql.live-leases`); `--allow-live-leases` (`allowLiveLeases: true`) migrates
anyway. At start, `MySqlConnection` refuses a schema that is missing (`MySqlSchemaMissingError`),
interrupted (`MySqlMigrationIncompleteError`), changed (`MySqlMigrationChangedError`), newer
(`MySqlSchemaTooNewError`) or of another release (`MySqlSchemaIncompatibleError`).

## 4. Business rows in the effect's transaction: `requireMySqlTransaction`

`Idempotency.runOnce`'s `execute` is handed no transaction: a repository writes through the effect's
ambient transaction, so its rows commit with the effect's result, the lease check and the cancel and
erasure checks — or roll back with them on any uncaught error, after a takeover, a cancel or an erasure:

<!-- snippet-context
import type { Idempotency } from "@agboss/core";
import { hours } from "@agboss/core/units";
import { requireMySqlTransaction } from "@agboss/mysql";
declare const idempotency: Idempotency;
declare const orderId: string;
declare const amount: number;
-->

```ts
const outcome = await idempotency.runOnce({
  name: "charge",
  ttl: hours(24),
  execute: async () => {
    await requireMySqlTransaction().query("INSERT INTO charges (order_id, amount) VALUES (?, ?)", [
      orderId,
      amount,
    ]);
    return { receipt: orderId };
  },
});
```

A component that injects `MySqlConnection` gets the same transaction from `connection.requireTransaction()`.
Outside a `runOnce` both fail with `IdempotencyError.OutsideTransaction`. The statement runs as written
(`?` placeholders, plain values only): your own tables take no `tablePrefix`.

## 5. Erasure and actor anonymisation

`app.eraseData` and `agboss erase` delete or rewrite the rows of every store by its `static dataMap` (every
column of the schema, proved one to one by the core's data map contract) — for a tenant, an owner (its
threads) or a thread — in the database's own transactions; fenced effects and outbound calls keep a
tombstone. A claim of a new execution id holds the tenant's erasure lock shared and an erasure opening
holds it exclusive, so a tree started while an erasure opens is either erased or refused
(`ErasureInProgressError`). A brand-new tenant's lock row is seeded outside the claim's transaction, so
claims never wait for each other.

An actor's anonymisation rewrites every actor-bearing row (`actor_ids` and its multi-valued index on the
six tables that carry one) under the tenant's actor lock, taken exclusive by a `NOWAIT` try that is retried,
never queued behind the writes in flight.

**What the server keeps.** A completed erasure says the rows are gone and no query reads them; it does not
say the server has overwritten the bytes. InnoDB keeps old row versions in the undo log until purge, freed
pages until reuse, and the redo log and the binary log until they rotate; replicas and backups keep what
they copied. Keep purge running, run `OPTIMIZE TABLE` on the `agboss_*` tables after an erasure that must
leave no readable bytes in the files, set `binlog_expire_logs_seconds` and your backup rotation to the
retention your data protection promise states.

## When a COMMIT's outcome is unknown

A COMMIT, or an autocommit write, whose answer is lost — the connection reset or ended after the server
received it — is `StoreError.OutcomeUnknown`, never a failure: under a lease the holder hands the tree
over, and the next holder replays the stored outcome (one charge). Only a server's refusal of the statement
itself proves a write had no effect — a non-fatal error whose SQLSTATE class is 21, 22, 23 (a duplicate
key), 25, 40 (a deadlock), 42 or 44, or a CHECK constraint (3819); anything else, a generic `HY000`
(`ER_ERROR_DURING_COMMIT`, a proxy's "backend lost") or a network `08S01` included, is unknown. A command past its
timeout is `StoreError.CallTimeout`. A connection after either is destroyed, never given back to the pool.

## Tests

Every test runs against a real MySQL (`AGBOSS_MYSQL_TEST_URL`; it fails without one, never skips):

```sh
docker run -d --name agboss-mysql-test --cpus 2 --memory 2g -e MYSQL_ROOT_PASSWORD=pw -p 33306:3306 mysql:8.4
export AGBOSS_MYSQL_TEST_URL='mysql://root:pw@127.0.0.1:33306?allowPublicKeyRetrieval=true'
npm test                 # the store contracts (storeConformance, with and without a prefix) and the races
npm run test:faults      # the core's fault suite: real pods, SIGKILL / SIGSTOP / a lost COMMIT answer
MUTATION_SHARD=fencing npm run test:mutation
```

- **`npm test`** — every store's published contract suite (`storeConformance`) on the real server, with and
  without a `tablePrefix`, and the clauses Stryker cannot see inside a SQL string (a row lock, `SKIP
LOCKED`, a tenant, token or state predicate): each has a test that fails without it.
- **`npm run test:faults`** — `@agboss/core/testing/faults` on MySQL 8.4: every scenario runs the fixture
  application in several real `node` processes on a database of its own, kills (`SIGKILL`), stops
  (`SIGSTOP`), freezes and cuts them off it through a TCP proxy, and checks after each that every tree had
  one owner at a time, every child and every charge happened once, no ledger entry was lost and every tree
  finished. Its sabotages prove the suite bites on this set. `AGBOSS_FAULT_SHARD=k/n` runs one shard (CI
  runs three).
- **`npm run test:mutation`** — Stryker on one shard of `scripts/mutation-shards.mjs` (`fencing`,
  `effects-and-calls`, `money`, `pauses`, `store-bound`, `migrations`, `erasure`, `actors`), gated at 100 %
  killed or justified where it stands.
- **`npm run check:static`** — format, suppressions, lint, types, knip, the API report (`api/mysql.api.md`,
  `npm run api:update` after an intended change) and `npm run check:docs` (every `ts` block of this README
  and of `wiki/Running-on-MySQL.md` compiles against the built package).

## License

Apache-2.0
