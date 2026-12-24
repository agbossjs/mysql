/**
 * The mutation shards of this package (agbossjs/agboss#1213, as agbossjs/postgres's): each the
 * money-path modules it mutates and the tests that must kill them. Read by `stryker.config.mjs` (what
 * to mutate) and `vitest.mutation.config.ts` (what to run); `MUTATION_SHARD` picks one. The store
 * conformance a shard runs is narrowed to the shard's contracts by `tests/conformance/store-set.ts`
 * (`CONTRACTS_OF_SHARD`), never by a `testNamePattern` here. The tests need `AGBOSS_MYSQL_TEST_URL`.
 * `timeoutMS`: 3 x the shard's dry-run overhead, 120 s at least (agbossjs/agboss#1367).
 */
const CONFORMANCE = "tests/conformance/mysql-store-conformance.test.ts";

export const SHARDS = {
  // the lease in SQL: tokens, expiry, finish, yield and reclaim, the database's own clock, the tree's
  // fence row (cancel, stop, pause, hold, erasure), the status history's thread lock, and the fence
  // every fencing write checks in its own transaction; the bound cancel (agbossjs/agboss#1552) and the
  // pending steer on the fence row (agbossjs/agboss#1529)
  fencing: {
    timeoutMS: 120_000,
    mutate: [
      "src/stores/mysql-execution-lease.repository.ts",
      "src/stores/mysql-lease-marks.repository.ts",
      "src/stores/leases/*.ts",
      "src/stores/lease-marks.ts",
      "src/stores/framework-hold.ts",
      "src/stores/tree-fence.ts",
      "src/stores/status-log.ts",
      "src/stores/fence.ts",
      "src/stores/cancel-fence.ts",
      "src/stores/store-time.ts",
      "src/stores/mysql-steer-leases.repository.ts",
      "src/stores/steer-fence.ts",
      "src/stores/steer-rules.ts",
      // an erased tree's marks refused (agbossjs/agboss#1604)
      "src/stores/erased-tree.ts",
      // the trees a scope reaches and phase 2's mark of a tree (the lease store's): erased once, its free
      // text (a pause's reason, a pending steer) cleared, its keys filled where the row had none
      "src/stores/erasure/erasure-trees.ts",
    ],
    tests: [
      CONFORMANCE,
      "tests/conformance/mysql-collation-and-race.test.ts",
      "tests/stores/execution-lease*.test.ts",
      "tests/stores/status-log.test.ts",
      "tests/stores/tree-fence.test.ts",
      "tests/stores/cancel-fence.test.ts",
      "tests/stores/fence-mark.test.ts",
      "tests/stores/framework-hold*.test.ts",
      "tests/stores/database-time.test.ts",
      "tests/stores/store-time.test.ts",
      "tests/stores/clock-authority.test.ts",
      "tests/stores/bound-cancel.test.ts",
      "tests/stores/erased-marks.test.ts",
      "tests/stores/steer*.test.ts",
      "tests/erasure/mark-erased.test.ts",
      "tests/erasure/scoped-trees.test.ts",
    ],
  },
  // the fenced effect and the outbound call: one effect per key, the business key's lock and
  // fingerprint, the effect's ambient transaction, the intent, its attempts and outcomes
  "effects-and-calls": {
    timeoutMS: 120_000,
    mutate: [
      "src/stores/mysql-fenced-effect.repository.ts",
      "src/stores/fenced-effects/*.ts",
      "src/connection/ambient.ts",
      "src/stores/key-entry.ts",
      // the lock on both digests of a business key while a secret is replaced (agbossjs/agboss#1628)
      "src/stores/business-key-digests.ts",
      "src/stores/duplicate.ts",
      "src/stores/mysql-outbound-call.repository.ts",
      "src/stores/mysql-outbound-call-pages.ts",
      "src/stores/outbound-calls/*.ts",
    ],
    tests: [
      CONFORMANCE,
      "tests/conformance/mysql-collation-and-race.test.ts",
      "tests/stores/outbound-call*.test.ts",
      "tests/stores/fenced-effect-rotation.test.ts",
      "tests/stores/effects-guards.test.ts",
      "tests/stores/ambient-transaction.test.ts",
      // the retention's locks: each row by its key, a business key's lock row unless a writer holds it
      "tests/stores/fenced-effect-retention-locks.test.ts",
    ],
  },
  // money: the cost ledger
  money: {
    timeoutMS: 120_000,
    mutate: ["src/stores/mysql-cost-ledger.repository.ts", "src/stores/cost-ledger/*.ts"],
    tests: [CONFORMANCE, "tests/stores/cost-ledger*.test.ts"],
  },
  // the pauses (agbossjs/agboss#1307): the paused execution and its pause rows, notices, polls, timers,
  // reassignment and retention, the paused runs and the pause queries
  pauses: {
    timeoutMS: 120_000,
    mutate: [
      "src/stores/mysql-paused-execution.repository.ts",
      "src/stores/mysql-paused-runs.repository.ts",
      "src/stores/mysql-pause-queries.repository.ts",
      "src/stores/mysql-pause-polls.repository.ts",
      "src/stores/paused/*.ts",
      // the paused run's and the pause's JSON, read back by the core
      "src/stores/framework-json.ts",
    ],
    tests: [CONFORMANCE, "tests/stores/{pause*,paused*}.test.ts"],
  },
  // the bound of every store call (agbossjs/agboss#928, #1017, agbossjs/mysql#4): the session's setup
  // (READ COMMITTED, the command timeout, the idle bound), a statement's timeout, its outcome read as
  // known, unknown or a timeout, a connection past trust destroyed, the pool and its side connection,
  // the settings and their ranges
  "store-bound": {
    timeoutMS: 120_000,
    mutate: [
      "src/connection/{outcome,session,query,server-session,pool-options,pool,settings,driver-settings}.ts",
    ],
    tests: ["tests/connection/*.test.ts"],
  },
  // the schema's migrations (agbossjs/mysql#3 AC1): the run's GET_LOCK, the `applying` → `applied` history, the
  // checksums, the live-lease guard, the start's check and the command
  migrations: {
    timeoutMS: 120_000,
    mutate: ["src/migrations/*.ts", "src/cli.ts", "src/redaction.ts"],
    tests: [
      "tests/migrations/*.test.ts",
      "tests/cli/command.test.ts",
      "tests/cli/redaction.test.ts",
    ],
  },
  // the erasure by the data maps (agbossjs/mysql#3): which rows a scope reaches, what each action does to them, the
  // maps themselves (proved 1 to 1 against the schema by the data map contract)
  erasure: {
    timeoutMS: 120_000,
    mutate: [
      "src/stores/erasure/erase-by-map.ts",
      "src/stores/erasure/erase-late.ts",
      "src/stores/erasure/erase-select.ts",
      "src/stores/data-maps/*.ts",
    ],
    tests: [CONFORMANCE, "tests/erasure/*.test.ts"],
  },
  // the durable root queue (agbossjs/agboss#1614): a root claimed once, its business key decided in the transaction that
  // saves the row, both digests of it locked while a secret is replaced (agbossjs/agboss#1628), the withdrawal that never
  // races a claim, the reads the retention and the watch rest on
  "root-queue": {
    timeoutMS: 120_000,
    mutate: ["src/stores/mysql-root-execution-queue.repository.ts", "src/stores/root-queue/*.ts"],
    tests: [CONFORMANCE, "tests/stores/root-queue*.test.ts"],
  },
  // the operators' directives in the history (agbossjs/agboss#1529): merged by id under the row's lock, kept by
  // a save and a compaction with their actors' ids
  "execution-history": {
    timeoutMS: 120_000,
    mutate: ["src/stores/history/history-steers.ts", "src/stores/history/history-writes.ts"],
    tests: [
      CONFORMANCE,
      "tests/stores/execution-history*.test.ts",
      "tests/erasure/steered-actor.test.ts",
    ],
  },
  // an actor's anonymisation (agbossjs/mysql#3, decision 118): the write guard, the tenant's actor lock, the drain by
  // `idx_actor_ids`, a mailbox moved or merged
  actors: {
    timeoutMS: 120_000,
    mutate: ["src/stores/actors/*.ts"],
    tests: [CONFORMANCE, "tests/erasure/*.test.ts", "tests/stores/actor-*.test.ts"],
  },
};

/** The shard `MUTATION_SHARD` names (default `fencing`); a name of none fails. */
export function chosenShard() {
  const name = process.env.MUTATION_SHARD ?? "fencing";
  const shard = SHARDS[name];
  if (shard === undefined)
    throw new Error(`MUTATION_SHARD: "${name}" is none of ${Object.keys(SHARDS).join(", ")}`);
  return { name, ...shard };
}
