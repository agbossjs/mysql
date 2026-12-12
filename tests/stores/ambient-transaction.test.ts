import { ExecutionError, IdempotencyError, StoreClock, StoreTimeSource } from "@agboss/core";
import { effectKeyForTesting } from "@agboss/core/testing/contracts";
import { hours } from "@agboss/core/units";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { requireMySqlTransaction } from "../../src/index.js";
import { MySqlConnection } from "../../src/connection/mysql-connection.js";
import { MySqlExecutionLeaseRepository } from "../../src/stores/mysql-execution-lease.repository.js";
import { MySqlFencedEffectRepository } from "../../src/stores/mysql-fenced-effect.repository.js";
import { TestApplicationContext } from "../support/application-context.js";
import { onDatabase, testDatabase, truncateAll } from "../support/database.js";

/**
 * agbossjs/mysql#3 AC2 (#1459): an application's business rows written through `requireMySqlTransaction()` inside
 * `runOnce` commit once with the effect's result, or roll back with it — the work threw, the lease was taken over, the
 * tree was cancelled or erased: nothing of the work is left.
 */
const database = testDatabase();
const clock = new StoreClock(StoreTimeSource.Database);
let connection: MySqlConnection;
let effects: MySqlFencedEffectRepository;
let leases: MySqlExecutionLeaseRepository;

beforeAll(async () => {
  connection = new MySqlConnection({ url: database.url(), poolSize: 4 });
  effects = new MySqlFencedEffectRepository(connection, clock);
  leases = new MySqlExecutionLeaseRepository(connection, clock, new TestApplicationContext("i-1"));
  await onDatabase(database.url(), [
    "CREATE TABLE orders (id VARCHAR(64) PRIMARY KEY, amount INT NOT NULL)",
  ]);
});
beforeEach(async () => {
  await truncateAll(database.url());
});
afterAll(() => connection.onDestroy());

const orders = async (): Promise<unknown[]> => {
  const [rows] = await onDatabase(database.url(), ["SELECT id, amount FROM orders ORDER BY id"]);
  return rows as unknown[];
};

async function keyed(root: string) {
  const lease = await leases.acquire("t", root, hours(1));
  if (lease === undefined) throw new Error("no lease");
  const key = effectKeyForTesting({
    scopeKey: `t:${root}`,
    tenantId: "t",
    leaseExecutionId: root,
    token: lease.token,
    idempotencyKey: `${root}:step:1`,
    name: "charge",
  });
  return { lease, key };
}

/** The work: one business row through the ambient transaction, the connection named nowhere. */
const placeOrder = (id: string) => async () => {
  await requireMySqlTransaction().query("INSERT INTO orders (id, amount) VALUES (?, ?)", [id, 10]);
  return { placed: id };
};

describe("rolls back business row on stale lease or cancel fence", () => {
  it("commits the business row once with the result; a replay runs nothing and adds nothing", async () => {
    const { key } = await keyed("r-1");

    const first = await effects.runOnce(key, placeOrder("o-1"));
    const replay = await effects.runOnce(key, placeOrder("o-1"));

    expect(first.result).toEqual({ placed: "o-1" });
    expect(replay.result).toEqual({ placed: "o-1" });
    expect(await orders()).toEqual([{ id: "o-1", amount: 10 }]);
  });

  it("a work that throws after its write leaves no row and no result: the next try runs again", async () => {
    const { key } = await keyed("r-2");

    await expect(
      effects.runOnce(key, async () => {
        await placeOrder("o-2")();
        throw new Error("the gateway refused");
      }),
    ).rejects.toThrow("the gateway refused");

    expect(await orders()).toEqual([]);
    expect((await effects.runOnce(key, placeOrder("o-2b"))).result).toEqual({ placed: "o-2b" });
  });

  it("a lease taken over since the key was made: ExecutionError.Fenced, the work never runs, no row", async () => {
    const { key } = await keyed("r-3");
    await onDatabase(database.url(), [
      "UPDATE agboss_execution_leases SET token = token + 1 WHERE root_execution_id = 'r-3'",
    ]);

    await expect(effects.runOnce(key, placeOrder("o-3"))).rejects.toBeInstanceOf(
      ExecutionError.Fenced,
    );

    expect(await orders()).toEqual([]);
  });

  it("a tree cancelled or erased: refused, the work never runs, no row", async () => {
    const cancelled = await keyed("r-4");
    await leases.requestCancel({ tenantId: "t", rootExecutionId: "r-4" });
    const erased = await keyed("r-5");
    await leases.markErased({ tenantId: "t", rootExecutionId: "r-5" });

    await expect(effects.runOnce(cancelled.key, placeOrder("o-4"))).rejects.toBeInstanceOf(
      ExecutionError.CancelFenced,
    );
    await expect(effects.runOnce(erased.key, placeOrder("o-5"))).rejects.toBeInstanceOf(
      ExecutionError.Erased,
    );

    expect(await orders()).toEqual([]);
  });

  it("outside a runOnce: IdempotencyError.OutsideTransaction", () => {
    expect(() => requireMySqlTransaction()).toThrow(IdempotencyError.OutsideTransaction);
  });
});
