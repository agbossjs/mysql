import {
  EffectErasedError,
  IdempotencyError,
  IdempotencyRunStatus,
  StoreClock,
  StoreTimeSource,
} from "@agboss/core";
import { StoreError } from "@agboss/core/stores";
import { effectKeyForTesting, VirtualClock } from "@agboss/core/testing/contracts";
import { hours } from "@agboss/core/units";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { MySqlConnection } from "../../src/connection/mysql-connection.js";
import { insertedUnlessDuplicate, isDuplicateKey } from "../../src/stores/duplicate.js";
import { MySqlExecutionLeaseRepository } from "../../src/stores/mysql-execution-lease.repository.js";
import { MySqlFencedEffectRepository } from "../../src/stores/mysql-fenced-effect.repository.js";
import { MySqlOutboundCallRepository } from "../../src/stores/mysql-outbound-call.repository.js";
import { TestApplicationContext } from "../support/application-context.js";
import { onDatabase, testDatabase, truncateAll } from "../support/database.js";
import { instanceOn, intentOf, keyOf as callKeyOf, leaseOf } from "./outbound-call-support.js";

/**
 * The guards of the fenced effect, its ambient transaction and the outbound call that the contract
 * suites reach only through an erasure (agbossjs/mysql#3 runs that proof): an erased or emptied
 * result refused on replay, the previous digest of a business key, the transaction of one
 * connection never another's, a payload write of an erased tree refused, a duplicate key read as
 * "already there" and nothing else.
 */
const database = testDatabase();
const connections: MySqlConnection[] = [];

const connect = (): MySqlConnection => {
  const connection = new MySqlConnection({ url: database.url(), poolSize: 4 });
  connections.push(connection);
  return connection;
};

const storesOf = (connection: MySqlConnection) => {
  const clock = new StoreClock(StoreTimeSource.Database);
  return {
    effects: new MySqlFencedEffectRepository(connection, clock),
    leases: new MySqlExecutionLeaseRepository(connection, clock, new TestApplicationContext("i-1")),
  };
};

beforeEach(() => truncateAll(database.url()));

afterAll(async () => {
  for (const connection of connections) await connection.onDestroy();
});

const effectKey = (
  lease: { readonly tenantId: string; readonly rootExecutionId: string; readonly token: number },
  businessKey?: { readonly key: string; readonly previous?: string },
) =>
  effectKeyForTesting(
    {
      scopeKey: `${lease.tenantId}:${lease.rootExecutionId}`,
      tenantId: lease.tenantId,
      leaseExecutionId: lease.rootExecutionId,
      token: lease.token,
      idempotencyKey: `${lease.rootExecutionId}:step:1`,
      name: "charge",
    },
    businessKey === undefined
      ? {}
      : {
          businessKey: businessKey.key,
          withoutFingerprint: true,
          ...(businessKey.previous === undefined
            ? {}
            : { previousBusinessKey: businessKey.previous }),
        },
  );

async function leased(root: string) {
  const stores = storesOf(connect());
  const lease = await stores.leases.acquire("t", root, hours(1));
  if (lease === undefined) throw new Error("no lease");
  return { ...stores, lease };
}

describe("a stored result that cannot be replayed", () => {
  it.each([
    ["erased, its payload still there", "erased = 1"],
    ["not erased, its payload gone", "result = NULL"],
  ])("%s: EffectErasedError, the work never run again", async (_name, change) => {
    const { effects, lease } = await leased("erased");
    const key = effectKey(lease);
    await effects.runOnce(key, () => ({ charged: 1 }));
    await onDatabase(database.url(), [`UPDATE agboss_fenced_effect_results SET ${change}`]);
    let runs = 0;
    await expect(
      effects.runOnce(key, () => {
        runs += 1;
        return { charged: 2 };
      }),
    ).rejects.toBeInstanceOf(EffectErasedError);
    expect(runs).toBe(0);
  });

  it("an origin that is not JSON is StoreError.UnreadableRecord naming the record and the effect", async () => {
    const { effects, lease } = await leased("origin");
    const key = effectKey(lease, { key: "order:1" });
    await effects.runOnce(key, () => ({ charged: 1 }));
    await onDatabase(database.url(), [
      "UPDATE agboss_fenced_effect_business_results SET origin = '{oops'",
    ]);
    const failure = await effects.runOnce(key, () => ({ charged: 2 })).catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(StoreError.UnreadableRecord);
    expect((failure as Error).message).toMatch(/fenced effect origin/u);
    expect((failure as Error).message).toMatch(/charge/u);
  });

  it("a step key's replay names no step it came from (no replayedFrom key at all)", async () => {
    const { effects, lease } = await leased("plain");
    const key = effectKey(lease);
    await effects.runOnce(key, () => ({ charged: 1 }));
    const replay = await effects.runOnce(key, () => ({ charged: 2 }));
    expect(replay.status).toBe(IdempotencyRunStatus.Replayed);
    expect(Object.keys(replay)).not.toContain("replayedFrom");
  });
});

describe("the previous digest of a business key (#1317d)", () => {
  it("a key whose row is under the previous digest replays it", async () => {
    const { effects, lease } = await leased("rotated");
    await effects.runOnce(effectKey(lease, { key: "d-old" }), () => ({ charged: 1 }));
    const replay = await effects.runOnce(
      effectKey(lease, { key: "d-new", previous: "d-old" }),
      () => ({
        charged: 2,
      }),
    );
    expect(replay).toMatchObject({ status: IdempotencyRunStatus.Replayed, result: { charged: 1 } });
  });

  it("a key whose row is under the current digest replays that row, whatever the previous names", async () => {
    const { effects, lease } = await leased("current");
    await effects.runOnce(effectKey(lease, { key: "d-new" }), () => ({ charged: 1 }));
    const replay = await effects.runOnce(
      effectKey(lease, { key: "d-new", previous: "d-unknown" }),
      () => ({ charged: 2 }),
    );
    expect(replay).toMatchObject({ status: IdempotencyRunStatus.Replayed, result: { charged: 1 } });
  });

  it("a key with neither row runs once", async () => {
    const { effects, lease } = await leased("fresh");
    const ran = await effects.runOnce(effectKey(lease, { key: "d-a", previous: "d-b" }), () => ({
      charged: 3,
    }));
    expect(ran.status).toBe(IdempotencyRunStatus.Ran);
  });
});

describe("the effect's transaction (#1317c)", () => {
  it("outside a runOnce: IdempotencyError.OutsideTransaction, naming requireTransaction()", () => {
    const connection = connect();
    let failure: unknown;
    try {
      connection.requireTransaction();
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(IdempotencyError.OutsideTransaction);
    expect((failure as Error).message).toMatch(/requireTransaction\(\)/u);
  });

  it("inside one connection's runOnce, another connection has no transaction", async () => {
    const { effects, lease } = await leased("nested");
    const other = connect();
    let failure: unknown;
    await effects.runOnce(effectKey(lease), () => {
      try {
        other.requireTransaction();
      } catch (error) {
        failure = error;
      }
      return { ok: true };
    });
    expect(failure).toBeInstanceOf(IdempotencyError.OutsideTransaction);
  });

  it("a key with a refused name is refused before any statement", async () => {
    const { effects, lease } = await leased("named");
    const bad = effectKeyForTesting({
      scopeKey: `t:${lease.rootExecutionId}`,
      tenantId: "t",
      leaseExecutionId: lease.rootExecutionId,
      token: lease.token,
      idempotencyKey: "named:step:1",
      name: "charge:twice",
    });
    let runs = 0;
    await expect(
      effects.runOnce(bad, () => {
        runs += 1;
        return {};
      }),
    ).rejects.toThrow();
    expect(runs).toBe(0);
  });

  it("ping answers while open and rejects once closed", async () => {
    const connection = connect();
    const { effects } = storesOf(connection);
    await expect(effects.ping()).resolves.toBeUndefined();
    await connection.onDestroy();
    await expect(effects.ping()).rejects.toThrow(/closed/u);
  });
});

describe("an outbound call's payload write and an erased tree", () => {
  it("markCompleted and markFailed of an erased tree are refused, the row unchanged", async () => {
    const clock = new VirtualClock();
    const stores = instanceOn(database.url(), clock, 1);
    const lease = await leaseOf(stores, "paid");
    const key = callKeyOf(lease);
    expect(await stores.calls.saveIfAbsent(key, intentOf(key))).toBe(true);
    await stores.leases.markErased({
      tenantId: lease.tenantId,
      rootExecutionId: lease.rootExecutionId,
    });
    await expect(stores.calls.markCompleted(key, "owner-1", '{"ok":1}', null)).rejects.toThrow();
    await expect(
      stores.calls.markFailed(key, "owner-1", { name: "E", code: "e", message: "m" }, null),
    ).rejects.toThrow();
    const [rows] = (await onDatabase(database.url(), [
      "SELECT status FROM agboss_outbound_calls",
    ])) as { status: string }[][];
    expect(rows?.map((row) => row.status)).toEqual(["pending"]);
  });

  it("findByKey of an erased tree still answers (a read stores nothing)", async () => {
    const clock = new VirtualClock();
    const stores = instanceOn(database.url(), clock, 2);
    const lease = await leaseOf(stores, "read");
    const key = callKeyOf(lease);
    await stores.calls.saveIfAbsent(key, intentOf(key));
    await stores.leases.markErased({
      tenantId: lease.tenantId,
      rootExecutionId: lease.rootExecutionId,
    });
    await expect(stores.calls.findByKey(key)).resolves.toMatchObject({ status: "pending" });
  });

  it("a move that matches no row answers false and changes nothing", async () => {
    const clock = new VirtualClock();
    const stores = instanceOn(database.url(), clock, 3);
    const lease = await leaseOf(stores, "nomatch");
    const key = callKeyOf(lease);
    await stores.calls.saveIfAbsent(key, intentOf(key));
    expect(await stores.calls.markCompleted(key, "someone-else", "{}", null)).toBe(false);
  });

  it("an unreadable record names the outbound call record", async () => {
    const clock = new VirtualClock();
    const stores = instanceOn(database.url(), clock, 4);
    const lease = await leaseOf(stores, "corrupt");
    const key = callKeyOf(lease);
    await stores.calls.saveIfAbsent(key, intentOf(key));
    await onDatabase(database.url(), ["UPDATE agboss_outbound_calls SET record = '{bad'"]);
    await expect(stores.calls.findByKey(key)).rejects.toThrow(/outbound call record/u);
  });

  it("a business key's row under the current digest is found whatever the previous digest names", async () => {
    const clock = new VirtualClock();
    const stores = instanceOn(database.url(), clock, 6);
    const lease = await leaseOf(stores, "current-call");
    const saved = callKeyOf(lease, { businessKey: "d-now", withoutFingerprint: true });
    await stores.calls.saveIfAbsent(saved, intentOf(saved));
    const asked = callKeyOf(lease, {
      businessKey: "d-now",
      previousBusinessKey: "d-gone",
      withoutFingerprint: true,
    });
    await expect(stores.calls.findByKey(asked)).resolves.toMatchObject({ status: "pending" });
  });

  it("the outbound store's ping answers while open and rejects once closed", async () => {
    const connection = connect();
    const calls = new MySqlOutboundCallRepository(
      connection,
      new StoreClock(StoreTimeSource.Database),
    );
    await expect(calls.ping()).resolves.toBeUndefined();
    await connection.onDestroy();
    await expect(calls.ping()).rejects.toThrow(/closed/u);
  });

  it("a business key's lookup never falls back to the step's own row", async () => {
    const clock = new VirtualClock();
    const stores = instanceOn(database.url(), clock, 5);
    const lease = await leaseOf(stores, "biz");
    const stepKey = callKeyOf(lease);
    await stores.calls.saveIfAbsent(stepKey, intentOf(stepKey));
    const businessKey = callKeyOf(lease, { businessKey: "order:9", withoutFingerprint: true });
    await expect(stores.calls.findByKey(businessKey)).resolves.toBeUndefined();
  });
});

describe("a duplicate key, and nothing else, is 'already there'", () => {
  it("inserted → true, the same key again → false, another error rethrown", async () => {
    const connection = connect();
    await onDatabase(database.url(), [
      "CREATE TABLE IF NOT EXISTS dup_probe (k VARCHAR(4) PRIMARY KEY)",
      "DELETE FROM dup_probe",
    ]);
    const insert = "INSERT INTO dup_probe (k) VALUES (?)";
    expect(await insertedUnlessDuplicate(connection.pool, insert, ["a"])).toBe(true);
    expect(await insertedUnlessDuplicate(connection.pool, insert, ["a"])).toBe(false);
    await expect(insertedUnlessDuplicate(connection.pool, insert, ["toolong"])).rejects.toThrow(
      /too long/u,
    );
    await expect(
      insertedUnlessDuplicate(
        connection.pool,
        "INSERT INTO dup_probe (k) SELECT 'b' FROM DUAL WHERE 1 = 0",
        [],
      ),
    ).resolves.toBe(false);
    expect(isDuplicateKey({ errno: 1062 })).toBe(false);
    expect(isDuplicateKey(Object.assign(new Error("x"), { errno: 1205 }))).toBe(false);
    expect(isDuplicateKey(Object.assign(new Error("x"), { errno: 1062 }))).toBe(true);
  });
});
