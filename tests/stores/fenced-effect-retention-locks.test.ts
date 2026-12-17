import { IdempotencyRunStatus, StoreClock, StoreTimeSource } from "@agboss/core";
import { effectKeyForTesting } from "@agboss/core/testing/contracts";
import { hours } from "@agboss/core/units";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type { MySqlConnection } from "../../src/connection/mysql-connection.js";
import type { Queryable } from "../../src/connection/query.js";
import { removedExpiredEffects } from "../../src/stores/fenced-effects/effect-retention.js";
import { MySqlExecutionLeaseRepository } from "../../src/stores/mysql-execution-lease.repository.js";
import { MySqlFencedEffectRepository } from "../../src/stores/mysql-fenced-effect.repository.js";
import { TestApplicationContext } from "../support/application-context.js";
import { testDatabase, truncateAll } from "../support/database.js";
import { heldWork } from "../support/held-write.js";
import { connectionTo, rowsOn } from "./pause-fixtures.js";
import { blockedBefore, finish, openTransaction } from "./pause-locks.js";
import { impatientConnection } from "./impatient-pool.js";

/**
 * The fenced effects' retention (`deleteExpired`, agbossjs/mysql#4) locks and removes only the rows it names:
 * the results, business results and marks that expired, and the lock rows of business keys left with no result —
 * never waiting for a row another session holds that it does not remove, nor for a business key's lock row a
 * live effect holds. On MySQL 8.4 a `DELETE` by a range of `expires_at` is answered by a scan of the table when
 * the expired rows are a large share of it (it waits for any row held), or by a range that locks the first row
 * past its end; the orphaned lock rows' `DELETE` had no predicate to narrow it, a scan of the table every time.
 */
const database = testDatabase();
const NOW = new Date(50_000);
/** A live key's expiry: long after `NOW`. */
const LATER = new Date(1_000_000_000);
const connections: MySqlConnection[] = [];

const connect = (): MySqlConnection => {
  const connection = connectionTo(database.url(), 4);
  connections.push(connection);
  return connection;
};

beforeEach(() => truncateAll(database.url()));

afterAll(async () => {
  for (const connection of connections) await connection.onDestroy();
});

const clock = new StoreClock(StoreTimeSource.Database);

/** The store whose transactions wait one second at most for a row lock. */
const impatientStore = (): MySqlFencedEffectRepository =>
  new MySqlFencedEffectRepository(impatientConnection(connect()), clock);

/** `count` rows `<prefix>0000`…, expired (at `1000 + i`) or fresh (at `100000 + i`, the first past `NOW`). */
const rows = (count: number, prefix: string, isFresh: boolean) => ({
  n: `WITH RECURSIVE n (i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ${String(count - 1)})`,
  key: `CONCAT('${prefix}', LPAD(i, 4, '0'))`,
  at: isFresh ? "100000 + i" : "1000 + i",
});

type Table = "results" | "business" | "marks";

/** Seeds `count` rows of `table` (a business result with its key's lock row, as its writer leaves them). */
async function seed(table: Table, count: number, prefix: string, isFresh: boolean): Promise<void> {
  const { n, key, at } = rows(count, prefix, isFresh);
  const statements = {
    results: [
      `INSERT INTO agboss_fenced_effect_results (scope_key, idempotency_key, name, token, stored_at, result, expires_at)
       ${n} SELECT ${key}, 'k', 'charge', 1, 0, '{}', ${at} FROM n`,
    ],
    business: [
      `INSERT INTO agboss_fenced_effect_business_results (tenant_id, name, business_key, token, stored_at, result, expires_at)
       ${n} SELECT 't', 'charge', ${key}, 1, 0, '{}', ${at} FROM n`,
      `INSERT INTO agboss_fenced_effect_business_locks (tenant_id, name, business_key) ${n} SELECT 't', 'charge', ${key} FROM n`,
    ],
    marks: [
      `INSERT INTO agboss_fenced_effect_marks (scope_key, highest_token, stored_at, expires_at) ${n} SELECT ${key}, 1, 0, ${at} FROM n`,
    ],
  }[table];
  for (const statement of statements) await rowsOn(database.url(), statement);
}

/** The row of `table` keyed `key` (a business result's, or the one of the scope `key`). */
const rowOf = (table: Table, key: string): string =>
  ({
    results: `agboss_fenced_effect_results WHERE scope_hash = UNHEX(SHA2('${key}', 256))`,
    business: `agboss_fenced_effect_business_results WHERE tenant_id = 't' AND name = 'charge' AND business_key = '${key}'`,
    marks: `agboss_fenced_effect_marks WHERE scope_hash = UNHEX(SHA2('${key}', 256))`,
  })[table];

const keysOf = async (table: string, column: string): Promise<readonly unknown[]> =>
  (await rowsOn(database.url(), `SELECT ${column} AS k FROM ${table} ORDER BY k`)).map(
    (row) => row.k,
  );

const TABLE_NAMES: Record<Table, [string, string]> = {
  results: ["agboss_fenced_effect_results", "scope_key"],
  business: ["agboss_fenced_effect_business_results", "business_key"],
  marks: ["agboss_fenced_effect_marks", "scope_key"],
};

const named = (count: number, prefix: string): readonly string[] =>
  Array.from({ length: count }, (_u, i) => `${prefix}${String(i).padStart(4, "0")}`);

describe("the fenced effects' retention beside rows another session holds", () => {
  it.each([
    ["results", 200, 30],
    ["results", 30, 200],
    ["business", 200, 30],
    ["business", 30, 200],
    ["marks", 200, 30],
    ["marks", 30, 200],
  ] as const)(
    "%s: removes %i expired rows beside %i fresh ones, the first fresh one held, without waiting",
    async (table, expired, fresh) => {
      await seed(table, expired, "e-", false);
      await seed(table, fresh, "f-", true);
      await rowsOn(database.url(), `ANALYZE TABLE ${TABLE_NAMES[table][0]}`);
      // the first row past the range, and a row the scan of the table meets
      const holder = await openTransaction(database.url());
      await holder.connection.query(`SELECT 1 FROM ${rowOf(table, "f-0000")} FOR UPDATE`);

      let removed: number;
      try {
        removed = await impatientStore().deleteExpired(NOW);
      } finally {
        await finish(holder, "ROLLBACK");
      }

      expect(removed).toBe(expired);
      expect(await keysOf(...TABLE_NAMES[table])).toEqual(named(fresh, "f-"));
      // a business key's lock row goes with its result, and only then
      if (table === "business")
        expect(await keysOf("agboss_fenced_effect_business_locks", "business_key")).toEqual(
          named(fresh, "f-"),
        );
    },
  );
});

/**
 * A lease on `root` and a business key's effect under it that never expires (`Ttl.Forever`): its mark is no
 * candidate of the retention whatever the plan, so the lock rows are what the case is about.
 */
async function businessEffect(root: string, businessKey: string) {
  const leases = new MySqlExecutionLeaseRepository(
    connect(),
    clock,
    new TestApplicationContext("i-1"),
  );
  const lease = await leases.acquire("t", root, hours(1));
  if (lease === undefined) throw new Error("no lease");
  return effectKeyForTesting(
    {
      scopeKey: `t:${root}`,
      tenantId: "t",
      leaseExecutionId: root,
      token: lease.token,
      idempotencyKey: `${root}:step:1`,
      name: "charge",
    },
    { businessKey, withoutFingerprint: true },
  );
}

describe("the orphaned lock rows of business keys", () => {
  it("are removed without waiting for the lock rows live effects hold, which stay theirs", async () => {
    await seed("business", 200, "e-", false);
    await seed("business", 30, "f-", true);
    // lock rows with no result: one a live effect takes again, the others free
    await rowsOn(
      database.url(),
      `INSERT INTO agboss_fenced_effect_business_locks (tenant_id, name, business_key)
       VALUES ('t', 'charge', 'o-reused'), ('t', 'charge', 'o-free-1'), ('t', 'charge', 'o-free-2')`,
    );
    await rowsOn(
      database.url(),
      "ANALYZE TABLE agboss_fenced_effect_business_results, agboss_fenced_effect_business_locks",
    );
    const live = new MySqlFencedEffectRepository(connect(), clock);
    const [reused, fresh] = [heldWork("reused"), heldWork("fresh")];
    const running = [
      live.runOnce(await businessEffect("root-1", "o-reused"), reused.work),
      live.runOnce(await businessEffect("root-2", "n-new"), fresh.work),
    ];
    await Promise.all([reused.entered, fresh.entered]);

    let removed: number;
    try {
      removed = await impatientStore().deleteExpired(NOW);
    } finally {
      reused.release();
      fresh.release();
    }

    expect(removed).toBe(200);
    for (const ran of await Promise.all(running)) expect(ran.status).toBe(IdempotencyRunStatus.Ran);
    // the held lock row stayed its writer's, who wrote its result under it; the free orphans went
    expect(await keysOf("agboss_fenced_effect_business_locks", "business_key")).toEqual(
      [...named(30, "f-"), "n-new", "o-reused"].toSorted(),
    );
    expect(await keysOf("agboss_fenced_effect_business_results", "business_key")).toEqual(
      [...named(30, "f-"), "n-new", "o-reused"].toSorted(),
    );
  });

  it("keeps a lock row whose result was committed after it was read as an orphan", async () => {
    await rowsOn(
      database.url(),
      "INSERT INTO agboss_fenced_effect_business_locks (tenant_id, name, business_key) VALUES ('t', 'charge', 'o-1')",
    );
    // the result committed by another session right before the retention takes the lock row
    const committedBeforeTake = (session: Queryable): Queryable => ({
      run: async (sql, parameters) => {
        if (sql.includes("SKIP LOCKED"))
          await rowsOn(
            database.url(),
            `INSERT INTO agboss_fenced_effect_business_results (tenant_id, name, business_key, token, stored_at,
               result, expires_at) VALUES ('t', 'charge', 'o-1', 1, 0, '{}', NULL)`,
          );
        return session.run(sql, parameters);
      },
    });

    const removed = await connect().pool.inLongTransaction((session) =>
      removedExpiredEffects(committedBeforeTake(session), NOW.getTime()),
    );

    expect(removed).toBe(0);
    expect(await keysOf("agboss_fenced_effect_business_locks", "business_key")).toEqual(["o-1"]);
  });
});

describe("a mark a live effect raises while the retention reads it", () => {
  it("is waited for and kept: its expiry read again on the locked row", async () => {
    await seed("marks", 30, "e-", false);
    const holder = await openTransaction(database.url());
    // as a live effect's raise of the mark: its expiry now the latest of its keys'
    await holder.connection.query(
      `UPDATE agboss_fenced_effect_marks SET expires_at = ${String(LATER.getTime())}
       WHERE scope_hash = UNHEX(SHA2('e-0003', 256))`,
    );
    const store = new MySqlFencedEffectRepository(connect(), clock);

    const sweeping = store.deleteExpired(NOW);
    const isBlocked = await blockedBefore(database.url(), holder.id, sweeping);
    await finish(holder, "COMMIT");

    expect(isBlocked).toBe(true);
    expect(await sweeping).toBe(29);
    expect(await keysOf("agboss_fenced_effect_marks", "scope_key")).toEqual(["e-0003"]);
  });
});
