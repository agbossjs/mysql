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
  // every fencing write checks in its own transaction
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
      "src/stores/duplicate.ts",
      "src/stores/mysql-outbound-call.repository.ts",
      "src/stores/mysql-outbound-call-pages.ts",
      "src/stores/outbound-calls/*.ts",
    ],
    tests: [
      CONFORMANCE,
      "tests/conformance/mysql-collation-and-race.test.ts",
      "tests/stores/outbound-call*.test.ts",
      "tests/stores/effects-guards.test.ts",
    ],
  },
  // money: the cost ledger
  money: {
    timeoutMS: 120_000,
    mutate: ["src/stores/mysql-cost-ledger.repository.ts", "src/stores/cost-ledger/*.ts"],
    tests: [CONFORMANCE, "tests/stores/cost-ledger*.test.ts"],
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
