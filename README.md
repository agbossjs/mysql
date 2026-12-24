# @agboss/mysql

**Version 0.1.3 · Released 2026-12-17 · Maintained by [Pavel Ravvich](https://github.com/PavelRavvich)** · [What changed in 0.1.3](https://github.com/agbossjs/mysql/blob/mysql-v0.1.3/CHANGELOG.md)

## What is @agboss/mysql?

`@agboss/mysql` is the MySQL storage for [AGBoss](https://github.com/agbossjs/agboss), a typed language for agent harnesses (HarnessDSL) embedded in TypeScript and compiled to LangGraph. It lets several application instances — each its own process, with no shared disk, such as pods on different Kubernetes nodes — share execution trees on one MySQL 8.0.22+ / 8.4 LTS database, so the core's guarantees under failure hold across instances.

What that gives an application:

- **Takeover.** A pod that dies, freezes or loses its database mid-run is taken over by another from its last checkpoint.
- **Queued children.** A child is claimed by exactly one instance (`SELECT … FOR UPDATE SKIP LOCKED`); MySQL has no `LISTEN`, so children are claimed at the sweep.
- **Pauses.** A pause made on one instance is resumed on another.
- **Shared limits.** Budgets, rate limits, the execution history and mesh request deduplication are shared across every pod.
- **Fenced effects.** A protected write (a charge) lands once.
- **Calls that leave the system.** A call is recorded before it is sent and reconciled, never sent again blindly.

Each of these is exercised by real `node` processes on one MySQL 8.4 (see [How is @agboss/mysql tested?](#how-is-agbossmysql-tested)).

## What is new in @agboss/mysql 0.1.3?

`@agboss/mysql` 0.1.3 is the first release of the package: it is not on npm before this version, so there is nothing to upgrade from. It puts every store contract of `@agboss/core` 0.1.3 on MySQL, ships two migrations, and is checked by the core's fault suite on MySQL 8.4. The full list is in the [changelog](https://github.com/agbossjs/mysql/blob/mysql-v0.1.3/CHANGELOG.md).

- **Stores:** fifteen stores, one per core contract, on 45 tables created by [`0001_baseline_0_1_3.sql`](https://github.com/agbossjs/mysql/blob/mysql-v0.1.3/migrations/0001_baseline_0_1_3.sql).
- **Migration `0002_0_1_3_steer_fence`:** `pending_steer` on `agboss_tree_fences` (an operator's pending directive) and the index `agboss_pauses_by_pause_id`.
- **Erasure and actors:** every store declares its `static dataMap` and executes it for a tenant, an owner or a thread; an actor can be anonymised.
- **Checkpoint saver:** `MySqlCheckpointSaver` extends the core's `BaseCheckpointSaver`; `@langchain/core` and `@langchain/langgraph-checkpoint` are not peer dependencies.
- **Idle bound:** every session runs under the server's `wait_timeout`, so a frozen lease holder cannot keep a lease row locked.

## How do I install @agboss/mysql?

`@agboss/mysql` installs from npm next to `@agboss/core`. Version 0.1.3 declares the peer dependency `@agboss/core` `^0.1.3`, depends on `mysql2` and `zod`, and runs on Node.js 22.16 or newer, as its [`package.json`](https://github.com/agbossjs/mysql/blob/mysql-v0.1.3/package.json) states. It ships the `agboss-mysql` command, the SQL migrations and a `NOTICE` file.

```sh
npm install @agboss/core @agboss/mysql
```

## Which MySQL versions does @agboss/mysql run on?

`@agboss/mysql` runs on MySQL 8.0.22 or later, including 8.4 LTS. At start, every connection checks `VERSION()`: MariaDB, TiDB, Vitess and MySQL older than 8.0.22 are refused with `MySqlUnsupportedVersionError` (`mysql.unsupported-version`) before anything is written, because the locking the stores rest on (`SKIP LOCKED`, `FOR SHARE`, `READ COMMITTED` behaviour) differs there.

- **Tested on:** `mysql:8.4`; the [CI workflow](https://github.com/agbossjs/mysql/blob/mysql-v0.1.3/.github/workflows/ci.yml) runs the tests and the fault suite on that image only.
- **Admitted:** 8.0.22 and later, by [`server-session.ts`](https://github.com/agbossjs/mysql/blob/mysql-v0.1.3/src/connection/server-session.ts) (`OLDEST = 8_000_022`).
- **Engine and collation:** InnoDB; keys are `utf8mb4_0900_bin`, so text compares by code point and never pads.

## How do I name the database for an application?

An application on `@agboss/mysql` names its storage with `@DatabaseStorage` and `MySqlDriver`, which brings `MySqlConnection` and every store of the package. Its options are read once when the application starts: the URL is a `secret(…)`, never printed, and every duration is a `Milliseconds`. That is the only source of the connection; the application's environment is not read.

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

- **Migrating:** `agboss migrate db` migrates the database of the application's driver.
- **Clusters:** a `@ClusterStorage` of another backend (Redis) takes the coordination stores' place; the lease store stays the application's durable one.
- **Bundles:** `MYSQL_STORES` is every store the driver brings. `MYSQL_DURABLE_STORES` is the same without the leases, the child queue, the rate limits and the two stores that check the lease in their own transaction (fenced effects, outbound calls) — for a driver of your own over the same classes (`defineStorageDriver`).
- **Conflicts:** a store class listed in `providers` beside a storage is `[storage.providers-conflict]`.

### Which stores does MySqlDriver bring?

`MySqlDriver` brings fifteen stores, one per core contract, each on its own tables. They are exported from `@agboss/mysql` and listed in [`store-bundles.ts`](https://github.com/agbossjs/mysql/blob/mysql-v0.1.3/src/store-bundles.ts); the tables are created by the [migrations](https://github.com/agbossjs/mysql/tree/mysql-v0.1.3/migrations). Every store injects `MySqlConnection` — one `mysql2` pool per application instance, ended when the instance stops — and answers `ping()` with `SELECT 1`.

| Store                                | What it keeps                                                |
| ------------------------------------ | ------------------------------------------------------------ |
| `MySqlExecutionLeaseRepository`      | leases with fencing, tree fences (cancel, stop, hold, steer) |
| `MySqlChildExecutionQueueRepository` | the child queue                                              |
| `MySqlRateLimitRepository`           | provider rate limits                                         |
| `MySqlFencedEffectRepository`        | fenced effects and their ambient transaction                 |
| `MySqlOutboundCallRepository`        | calls that leave the system                                  |
| `MySqlExecutionTreeRepository`       | execution ids and the tree's keys                            |
| `MySqlExecutionRecordRepository`     | execution records and summaries                              |
| `MySqlPausedExecutionRepository`     | pauses, their answers and notices                            |
| `MySqlCheckpointSaver`               | LangGraph checkpoints (two tables of the package's own)      |
| `MySqlExecutionAuditLogRepository`   | the audit log                                                |
| `MySqlCostLedgerRepository`          | budgets and the cost ledger                                  |
| `MySqlExecutionHistoryRepository`    | the execution history                                        |
| `MySqlMeshRequestRepository`         | mesh request deduplication                                   |
| `MySqlA2ATaskRepository`             | A2A tasks and messages                                       |
| `MySqlA2ADirectMessageRepository`    | direct A2A messages                                          |

### Whose clock decides when a lease ends?

The database's clock decides when a lease ends, so application hosts whose wall clocks disagree still agree on the instant of expiry. Every `@agboss/mysql` statement that takes, renews, yields, reclaims or fences under a lease reads `SYSDATE(3)` after the lease row's lock, never `NOW()` (the statement's start, which a statement that waited for a row lock would see in the past). Keep the server's clock slewed by NTP, never stepped; the code is in [`store-time.ts`](https://github.com/agbossjs/mysql/blob/mysql-v0.1.3/src/stores/store-time.ts).

### Why must the lease, fenced-effect and outbound-call stores share one backend?

A fenced effect checks its lease in its own transaction, so the lease, fenced-effect and outbound-call stores must live in one database. `MySqlExecutionLeaseRepository`, `MySqlFencedEffectRepository` and `MySqlOutboundCallRepository` each declare one backend (`mysql`, or `mysql:<prefix>` with a `tablePrefix`); a mixed layout fails assembly with `[application.store-backend-mismatch]` instead of running with a fence that cannot hold.

## Which settings does MySqlDriver take?

`MySqlDriver` takes the options of `MySqlDriverOptions` ([API report](https://github.com/agbossjs/mysql/blob/mysql-v0.1.3/api/mysql.api.md)). Options written in code are checked when the driver is built (`MySqlSettingsError`, `mysql.settings-invalid`); the URL and an `env(…)` prefix are checked when the application starts. Every connection is set up before it is lent: `READ COMMITTED` (no gap locks), UTC and a strict `sql_mode`.

| Option                              | Default             | What it is                                                                                                         |
| ----------------------------------- | ------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `url`                               | required            | `secret(…)` of `mysql://user:password@host:3306/<database>`; the database must be named                            |
| `tablePrefix`                       | none                | lowercase letters, digits and `_`, at most 32 (or `env(…)`): two applications in one database                      |
| `poolSize`                          | 10 (1 to 100)       | the most connections of the instance's pool; one more side connection seeds a tenant's lock rows                   |
| `schemaSetup`                       | `SchemaSetup.Check` | `MigrateOnStart` migrates at start through the migration lock                                                      |
| `timeouts.commandTimeout`           | 10 s (100 ms–30 s)  | the server's `innodb_lock_wait_timeout` (whole seconds) and `max_execution_time`; past it `StoreError.CallTimeout` |
| `timeouts.idleInTransactionTimeout` | 10 s (100 ms–30 s)  | the server's `wait_timeout` (whole seconds, rounded up): the idle bound of a session                               |

Defaults and ranges are the constants `DEFAULT_POOL_SIZE`, `MAX_POOL_SIZE`, `DEFAULT_COMMAND_TIMEOUT` and `DEFAULT_IDLE_IN_TRANSACTION_TIMEOUT` of [`settings.ts`](https://github.com/agbossjs/mysql/blob/mysql-v0.1.3/src/connection/settings.ts).

### What is the idle bound of a session?

The idle bound is the server's `wait_timeout`, set to `idleInTransactionTimeout` (10 s by default) on every session. MySQL has no `idle_in_transaction_session_timeout`: a lease holder frozen (`SIGSTOP`, a stalled VM) inside a fencing transaction would keep the lease row locked until its TCP connection died, and a takeover and `app.cancel` wait on that row. With the bound, the server ends a session that sent nothing for that long and rolls its transaction back, freeing its locks.

- **Fenced work that idles longer** between two statements is ended too: its COMMIT's answer is lost (`StoreError.OutcomeUnknown`) and the tree is handed over, never taken as done.
- **An idle pooled connection** is ended by the same bound and opened again when next needed.
- **A pod that wakes from a freeze** still holds such connections. A session whose first statement meets the server's inactivity notice (`ER_CLIENT_INTERACTION_TIMEOUT`, 4031, sent before the statement, which never ran) runs again on another connection — never a session that ran a statement.

### When is a COMMIT's outcome unknown?

A COMMIT, or an autocommit write, whose answer is lost — the connection reset or ended after the server received it — is `StoreError.OutcomeUnknown`, never a failure. Under a lease the holder hands the tree over, and the next holder replays the stored outcome, so one charge lands once. A command past its timeout is `StoreError.CallTimeout`. A connection after either is destroyed, never given back to the pool.

- **Known failure:** only a server's refusal of the statement itself proves a write had no effect — a non-fatal error whose SQLSTATE class is 21, 22, 23 (a duplicate key), 25, 40 (a deadlock), 42 or 44, or a CHECK constraint (3819).
- **Unknown:** anything else, a generic `HY000` (`ER_ERROR_DURING_COMMIT`, a proxy's "backend lost") or a network `08S01` included.
- **Source:** the whitelist is [`outcome.ts`](https://github.com/agbossjs/mysql/blob/mysql-v0.1.3/src/connection/outcome.ts).

## How do I migrate the schema of @agboss/mysql?

The schema of `@agboss/mysql` is versioned SQL shipped in the package (`migrations/NNNN_<name>.sql`), never created implicitly. Run `agboss-mysql migrate` against the database; the URL is read from `MYSQL_URL` only, never from the command line, because its password would be in the process list and the shell history.

```sh
MYSQL_URL='mysql://user:password@host:3306/desk' npx agboss-mysql migrate --table-prefix desk_
```

```text
applied 0001_baseline_0_1_3 (desk, tables desk_agboss_*)
applied 0002_0_1_3_steer_fence (desk, tables desk_agboss_*)
```

- **A second run** prints `nothing to apply: 0 pending migrations, desk, tables desk_agboss_* is at migration 2`.
- **Exit codes:** `0` done, `1` the run failed, `2` a usage error. Flags: `--table-prefix <p>`, `--allow-live-leases`, `--help`.
- **Concurrency:** every run takes one `GET_LOCK` per database and prefix on a connection of its own, so concurrent runs serialize.
- **Interrupted runs:** MySQL commits each DDL statement on its own. A migration's `<prefix>agboss_migrations` row is written `applying` before its first statement and `applied` after its last, and a run that finds a row left `applying` completes it.
- **Through the application:** `agboss migrate db` runs the same migration for the application's `MySqlDriver`.

The same run in code:

```ts
import { migrateMySql } from "@agboss/mysql";

const report = await migrateMySql({ url: "mysql://root:pw@127.0.0.1:3306/desk", tablePrefix: "desk_" });
console.log(report.applied.map((migration) => migration.name), report.version);
```

### How do I upgrade across a schema change?

When every pending migration is online-safe (`agboss db status` shows it), run `agboss-mysql migrate` beside the running instances, then roll them forward without delay: an old instance keeps running on the new schema, but one that restarts refuses it. Any other schema change is stop, migrate, deploy — never a rolling one. Stop every instance of the old version, run `agboss-mysql migrate`, then start the new version. When a migration that is not online-safe is pending on an already migrated database and an execution lease is live, the run applies nothing and fails with `MySqlLiveLeasesError` (`mysql.live-leases`); `--allow-live-leases` (`allowLiveLeases: true`) migrates anyway. An idle old instance holds no lease, so the check does not see it.

- **At start**, `MySqlConnection` refuses a schema that is missing (`MySqlSchemaMissingError`), interrupted (`MySqlMigrationIncompleteError`), changed (`MySqlMigrationChangedError`), newer (`MySqlSchemaTooNewError`) or of another release (`MySqlSchemaIncompatibleError`).
- **With `SchemaSetup.MigrateOnStart`** the start migrates through the same lock instead of refusing a missing schema.

### Which migrations does @agboss/mysql 0.1.3 ship?

`@agboss/mysql` 0.1.3 ships two migration files in [`migrations/`](https://github.com/agbossjs/mysql/tree/mysql-v0.1.3/migrations), applied in order and recorded in `<prefix>agboss_migrations`. A fresh database applies both; a database at migration 1 applies the second alone. Both are written to rerun: MySQL has no `ADD COLUMN IF NOT EXISTS` nor `CREATE INDEX IF NOT EXISTS`, so each change asks `information_schema` first.

| File                         | What it does                                                                                     |
| ---------------------------- | ------------------------------------------------------------------------------------------------ |
| `0001_baseline_0_1_3.sql`    | 45 tables of the store contracts; every statement `IF NOT EXISTS`                                |
| `0002_0_1_3_steer_fence.sql` | adds `pending_steer` to `agboss_tree_fences` and the index `agboss_pauses_by_pause_id`; additive |

## How do I write business rows in the effect's transaction?

Call `requireMySqlTransaction()` inside the `execute` of `Idempotency.runOnce`. `execute` is handed no transaction: the repository writes through the effect's ambient transaction, so its rows commit with the effect's result, the lease check and the cancel and erasure checks — or roll back with them on any uncaught error, after a takeover, a cancel or an erasure.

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

- **Without the helper:** a component that injects `MySqlConnection` gets the same transaction from `connection.requireTransaction()`.
- **Outside a `runOnce`** both fail with `IdempotencyError.OutsideTransaction`.
- **Statements** run as written (`?` placeholders, plain values only), so your own tables take no `tablePrefix`.

## How do I erase a tenant, an owner or a thread?

Use `app.eraseData` or `agboss erase`. Every `@agboss/mysql` store declares a `static dataMap` — every column of the schema, proved one to one against `information_schema` by the core's data map contract — and executes it in the database's own transactions, for a tenant, an owner (its threads) or a thread. Fenced effects and outbound calls keep a tombstone.

- **Racing starts:** a claim of a new execution id holds the tenant's erasure lock shared and an erasure opening holds it exclusive, so a tree started while an erasure opens is either erased or refused (`ErasureInProgressError`).
- **New tenants:** a brand-new tenant's lock row is seeded outside the claim's transaction, so claims never wait for each other.
- **Row access:** each row is deleted or rewritten by its whole primary key, so an erasure never waits for another tree's row.

### How do I anonymise an actor?

An actor's anonymisation rewrites every actor-bearing row under the tenant's actor lock. Six tables carry `actor_ids` (a JSON array found by the multi-valued index `idx_actor_ids`): `agboss_thread_status_transitions`, `agboss_execution_history`, `agboss_pauses`, `agboss_pause_answers`, `agboss_pause_notices` and `agboss_paused_executions`. The lock is taken exclusive by a `NOWAIT` try that is retried, never queued behind the writes in flight.

### What does the MySQL server keep after an erasure?

A completed erasure says the rows are gone and no query reads them; it does not say the server has overwritten the bytes. InnoDB keeps old row versions in the undo log until purge, freed pages until reuse, and the redo log and the binary log until they rotate; replicas and backups keep what they copied.

- **Purge:** keep it running.
- **Files:** run `OPTIMIZE TABLE` on the `agboss_*` tables after an erasure that must leave no readable bytes.
- **Logs and backups:** set `binlog_expire_logs_seconds` and your backup rotation to the retention your data protection promise states.

## How is @agboss/mysql tested?

`@agboss/mysql` is tested against a real MySQL: every test reads `AGBOSS_MYSQL_TEST_URL` and fails without it, never skips. CI runs `mysql:8.4` ([workflow](https://github.com/agbossjs/mysql/blob/mysql-v0.1.3/.github/workflows/ci.yml)); locally, point the variable at any MySQL 8.4 you can reset.

```sh
export AGBOSS_MYSQL_TEST_URL='mysql://root:pw@127.0.0.1:3306?allowPublicKeyRetrieval=true'
npm test                 # the store contracts (storeConformance, with and without a prefix) and the races
npm run test:faults      # the core's fault suite: real pods, SIGKILL / SIGSTOP / a lost COMMIT answer
MUTATION_SHARD=fencing npm run test:mutation
```

### What do the contract and race tests prove?

`npm test` runs every store's published contract suite (`storeConformance`) on the real server, with and without a `tablePrefix`, and the clauses Stryker cannot see inside a SQL string (a row lock, `SKIP LOCKED`, a tenant, token or state predicate): each has a test that fails without it.

### What does the fault suite prove?

`npm run test:faults` runs `@agboss/core/testing/faults` on MySQL 8.4. Every scenario runs the fixture application in several real `node` processes on a database of its own, kills (`SIGKILL`), stops (`SIGSTOP`), freezes and cuts them off it through a TCP proxy, and checks after each that every tree had one owner at a time, every child and every charge happened once, no ledger entry was lost and every tree finished. Its sabotages prove the suite bites on this set. `AGBOSS_FAULT_SHARD=k/n` runs one shard; CI runs three.

### Which other checks guard the package?

`@agboss/mysql` is also guarded by mutation testing of its money-path code and by static checks that run on every pull request: format, lint, types, unused code, the public API report and the compiling of the documentation. Each check is a script of [`package.json`](https://github.com/agbossjs/mysql/blob/mysql-v0.1.3/package.json).

- **`npm run test:mutation`** — Stryker on one shard of [`scripts/mutation-shards.mjs`](https://github.com/agbossjs/mysql/blob/mysql-v0.1.3/scripts/mutation-shards.mjs) (`fencing`, `effects-and-calls`, `money`, `pauses`, `store-bound`, `migrations`, `erasure`, `execution-history`, `actors`), gated at 100 % killed or justified where it stands.
- **`npm run check:static`** — format, suppressions, lint, types, knip, the API report (`api/mysql.api.md`; `npm run api:update` after an intended change) and `npm run check:docs`.
- **`npm run check:docs`** — every `ts` block of this README and of `wiki/Running-on-MySQL.md` compiles against the built package.

## Is there a known issue in @agboss/mysql 0.1.3?

Yes, one, shared with the other JSON-backed stores of the core: agbossjs/agboss#1666. The execution history keeps each record as JSON text in `agboss_execution_history.record`. A root execution that ends (cancelled, stopped or failed) before its first state checkpoint is saved with no `input` key, and reading that record fails with `StoreError.UnreadableRecord` until 0.1.4. No data is lost: the input was undefined.

## Which licence covers @agboss/mysql?

`@agboss/mysql` 0.1.3 is licensed under Apache-2.0, a permissive open-source licence, as its [`LICENSE`](https://github.com/agbossjs/mysql/blob/mysql-v0.1.3/LICENSE) and `package.json` state, with a [`NOTICE`](https://github.com/agbossjs/mysql/blob/mysql-v0.1.3/NOTICE) file shipped in the package.
