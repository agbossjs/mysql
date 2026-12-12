import { IdempotencyRunStatus, StoreClock, StoreTimeSource } from "@agboss/core";
import { VirtualClock } from "@agboss/core/testing";
import { effectKeyForTesting } from "@agboss/core/testing/contracts";
import { hours, seconds } from "@agboss/core/units";
import mysql from "mysql2/promise";
import { describe, expect, it } from "vitest";
import { MySqlExecutionLeaseRepository } from "../../src/stores/mysql-execution-lease.repository.js";
import { MySqlFencedEffectRepository } from "../../src/stores/mysql-fenced-effect.repository.js";
import { TestApplicationContext } from "../support/application-context.js";
import { testDatabase } from "../support/database.js";
import { heldWork } from "../support/held-write.js";
import { connectionTo } from "../support/history-stores.js";
import { waitSeen } from "../support/service-locks.js";

/**
 * What an acquire answers about the lease before it (`takenOverFrom` only on a takeover), and the
 * order of a renewal behind a row another transaction holds (agbossjs/agboss#533 review M1): the row
 * is locked first, the database's time read after the wait — a lease that ended while its renewal
 * waited is not extended. Every wait is the store's own statement, seen on the server's lock graph.
 */
const database = testDatabase();

const leasesOn = (store: StoreClock, instanceId: string) =>
  new MySqlExecutionLeaseRepository(
    connectionTo(database.url(), database.prefix),
    store,
    new TestApplicationContext(instanceId),
  );

/** A raw transaction holding the lease row of `root` locked, until `release`. */
async function holdingLeaseRow(root: string) {
  const holder = await mysql.createConnection({ uri: database.url() });
  await holder.query("START TRANSACTION");
  await holder.query(
    `SELECT 1 FROM agboss_execution_leases WHERE root_execution_id = '${root}' FOR UPDATE`,
  );
  return {
    holder,
    release: async (statement = "COMMIT") => {
      await holder.query(statement);
      await holder.end();
    },
  };
}

describe("acquire: the lease before it", () => {
  it("a first take, and a take after a release, name no lease taken over", async () => {
    const clock = new StoreClock(StoreTimeSource.Test, new VirtualClock());
    const leases = leasesOn(clock, "instance-1");

    const first = await leases.acquire("default", "root-first", seconds(30));
    if (first !== undefined) await leases.release(first);
    const again = await leasesOn(clock, "instance-2").acquire("default", "root-first", seconds(30));

    expect(first).toBeDefined();
    expect(first).not.toHaveProperty("takenOverFrom");
    expect(again).toMatchObject({ holderInstanceId: "instance-2", token: 2 });
    expect(again).not.toHaveProperty("takenOverFrom");
  });

  it("a take of an expired lease names it: its holder and token", async () => {
    const virtual = new VirtualClock();
    const clock = new StoreClock(StoreTimeSource.Test, virtual);
    await leasesOn(clock, "instance-1").acquire("default", "root-expired", seconds(30));
    await virtual.advance(seconds(31));

    const taken = await leasesOn(clock, "instance-2").acquire(
      "default",
      "root-expired",
      seconds(30),
    );

    expect(taken?.takenOverFrom).toEqual({ holderInstanceId: "instance-1", token: 1 });
  });

  it("a take of a lease an outbound call's check closed as expired (superseded) names it as taken over", async () => {
    const virtual = new VirtualClock();
    const clock = new StoreClock(StoreTimeSource.Test, virtual);
    await leasesOn(clock, "instance-1").acquire("default", "root-superseded", seconds(30));
    await connectionTo(database.url(), database.prefix).pool.run(
      "UPDATE agboss_execution_leases SET released = 1, superseded = 1 WHERE root_execution_id = 'root-superseded'",
    );

    const taken = await leasesOn(clock, "instance-2").acquire(
      "default",
      "root-superseded",
      seconds(30),
    );

    expect(taken?.takenOverFrom).toEqual({ holderInstanceId: "instance-1", token: 1 });
  });
});

describe("agbossjs/agboss#1302: the lease row is locked first", () => {
  it("a take racing a release in progress waits for it and reads it: the lease released is no lease taken over", async () => {
    const clock = new StoreClock(StoreTimeSource.Test, new VirtualClock());
    await leasesOn(clock, "instance-1").acquire("default", "root-released", hours(1));
    const holding = await holdingLeaseRow("root-released");
    await holding.holder.query(
      "UPDATE agboss_execution_leases SET released = 1 WHERE root_execution_id = 'root-released'",
    );
    const take = leasesOn(clock, "instance-2").acquire("default", "root-released", hours(1));

    await waitSeen(database.url(), database.name());
    await holding.release();
    const taken = await take;

    expect(taken).toMatchObject({ holderInstanceId: "instance-2", token: 2 });
    expect(taken).not.toHaveProperty("takenOverFrom");
  });

  it.each([
    ["renew", (leases: MySqlExecutionLeaseRepository, held: Held) => leases.renew(held, hours(1))],
    ["yield", (leases: MySqlExecutionLeaseRepository, held: Held) => leases.yield(held)],
    [
      "reclaim",
      (leases: MySqlExecutionLeaseRepository, held: Held) => leases.reclaim(held, hours(1)),
    ],
  ])("a %s waits for the holder of the lease row and answers after it", async (name, operate) => {
    const clock = new StoreClock(StoreTimeSource.Test, new VirtualClock());
    const leases = leasesOn(clock, "instance-1");
    const root = `root-wait-${name}`;
    const held = await leases.acquire("default", root, hours(1));
    if (held === undefined) throw new Error("the take must succeed");
    const holding = await holdingLeaseRow(root);

    const answer = operate(leases, held);
    await waitSeen(database.url(), database.name());
    await holding.release();

    expect(await answer).toBeDefined();
  });

  it("a child's open fenced write: a renewal of the child's lease from another connection waits for it", async () => {
    const clock = new StoreClock(StoreTimeSource.Test, new VirtualClock());
    const effects = new MySqlFencedEffectRepository(
      connectionTo(database.url(), database.prefix),
      clock,
    );
    await leasesOn(clock, "instance-1").acquire("default", "root-of-1302", hours(1));
    const child = await leasesOn(clock, "instance-1").acquire("default", "child-of-1302", hours(1));
    if (child === undefined) throw new Error("the take must succeed");
    const writer = heldWork();

    const write = effects.runOnce(
      effectKeyForTesting({
        scopeKey: "default:child-of-1302",
        tenantId: "default",
        leaseExecutionId: "child-of-1302",
        rootExecutionId: "root-of-1302",
        token: child.token,
        idempotencyKey: "child-of-1302:charge-action:1:charge",
        name: "charge",
      }),
      writer.work,
    );
    await writer.entered;
    const renewal = leasesOn(clock, "instance-1").renew(child, hours(1));

    await waitSeen(database.url(), database.name());
    writer.release();
    expect((await write).status).toBe(IdempotencyRunStatus.Ran);
    expect(await renewal).toBeDefined();
  });
});

type Held = NonNullable<Awaited<ReturnType<MySqlExecutionLeaseRepository["acquire"]>>>;

describe("renew behind a locked row (agbossjs/agboss#533 review M1)", () => {
  it("a lease that ends while its renewal waits for the row is not extended", async () => {
    const leases = leasesOn(new StoreClock(StoreTimeSource.Database, new VirtualClock()), "i-1");
    const held = await leases.acquire("default", "root-m1", seconds(1));
    if (held === undefined) throw new Error("the take must succeed");
    const holding = await holdingLeaseRow("root-m1");

    const renewed = leases.renew(held, seconds(30));
    await waitSeen(database.url(), database.name());
    // the lease ends on the database's clock while the renewal waits
    await holding.holder.query("SELECT SLEEP(1.5)");
    await holding.release();

    expect(await renewed).toBeUndefined();
  });
});
