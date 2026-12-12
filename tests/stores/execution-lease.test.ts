import { StoreClock, StoreTimeSource } from "@agboss/core";
import { VirtualClock } from "@agboss/core/testing";
import { seconds } from "@agboss/core/units";
import { describe, expect, it } from "vitest";
import { MySqlConnection } from "../../src/connection/mysql-connection.js";
import { MySqlExecutionLeaseRepository } from "../../src/stores/mysql-execution-lease.repository.js";
import { TestApplicationContext } from "../support/application-context.js";
import { testDatabase } from "../support/database.js";
import { connectionTo } from "../support/history-stores.js";

/** The lease's edges: a lease already over is not revived; a lost connection rejects. */
const database = testDatabase();

const leasesOn = (clock: VirtualClock, instanceId = "instance-1") =>
  new MySqlExecutionLeaseRepository(
    connectionTo(database.url(), database.prefix),
    new StoreClock(StoreTimeSource.Test, clock),
    new TestApplicationContext(instanceId),
  );

describe("MySqlExecutionLeaseRepository", () => {
  it("a renewal after the lease ended is refused, even when nobody took it: the holder gave it up", async () => {
    const clock = new VirtualClock();
    const leases = leasesOn(clock);
    const held = await leases.acquire("default", "root-over", seconds(30));

    await clock.advance(seconds(31));

    expect(held && (await leases.renew(held, seconds(30)))).toBeUndefined();
    expect(
      await leasesOn(clock, "instance-2").acquire("default", "root-over", seconds(30)),
    ).toMatchObject({ holderInstanceId: "instance-2", token: 2 });
  });

  it("agbossjs/agboss#534: at the very moment the lease ends its holder's renew, yield and reclaim are refused, taken or not", async () => {
    const clock = new VirtualClock();
    const leases = leasesOn(clock);
    const held = await leases.acquire("default", "root-instant", seconds(30));
    const yielded = await leases.acquire("default", "root-instant-yielded", seconds(30));
    if (held === undefined || yielded === undefined)
      throw new Error("the first takes must succeed");
    expect(await leases.yield(yielded)).toBeGreaterThan(0);

    await clock.advance(seconds(30));

    expect(await leases.renew(held, seconds(30))).toBeUndefined();
    expect(await leases.yield(held)).toBeUndefined();
    expect(await leases.renew(yielded, seconds(30))).toBeUndefined();
    expect(await leases.reclaim(yielded, seconds(30))).toBeUndefined();
    expect(await leases.acquire("default", "root-instant", seconds(30))).toMatchObject({
      token: 2,
      takenOverFrom: { holderInstanceId: "instance-1", token: 1 },
    });
  });

  it("a yield, a renewal and a reclaim of a tree with no lease row are refused", async () => {
    const clock = new VirtualClock();
    const leases = leasesOn(clock);
    const ghost = {
      tenantId: "default",
      rootExecutionId: "root-ghost",
      holderInstanceId: "instance-1",
      token: 1,
      expiresAt: clock.now(),
      remaining: seconds(30),
    };

    expect(await leases.renew(ghost, seconds(30))).toBeUndefined();
    expect(await leases.yield(ghost)).toBeUndefined();
    expect(await leases.reclaim(ghost, seconds(30))).toBeUndefined();
  });

  it("a takeover at the very moment the lease ends is allowed: valid while expires_at > now", async () => {
    const clock = new VirtualClock();
    await leasesOn(clock).acquire("default", "root-edge", seconds(30));

    await clock.advance(seconds(30));

    expect(
      await leasesOn(clock, "instance-2").acquire("default", "root-edge", seconds(30)),
    ).toMatchObject({ token: 2 });
  });

  it("a lost connection rejects acquire, renew, release and retire: the core's holder hands the tree over", async () => {
    const clock = new VirtualClock();
    const connection = new MySqlConnection({
      url: "mysql://root:pw@127.0.0.1:1/none",
      poolSize: 1,
    });
    const down = new MySqlExecutionLeaseRepository(
      connection,
      new StoreClock(StoreTimeSource.Test, clock),
      new TestApplicationContext(),
    );
    const lease = {
      tenantId: "default",
      rootExecutionId: "root-down",
      holderInstanceId: "instance-1",
      token: 1,
      expiresAt: clock.now(),
      remaining: seconds(30),
    };

    await expect(down.acquire("default", "root-down", seconds(30))).rejects.toThrow();
    await expect(down.renew(lease, seconds(30))).rejects.toThrow();
    await expect(down.release(lease)).rejects.toThrow();
    await expect(down.retire(lease)).rejects.toThrow();
    await expect(down.ping()).rejects.toThrow();
    await connection.onDestroy();
  });

  it("ping answers on a live database", async () => {
    await expect(leasesOn(new VirtualClock()).ping()).resolves.toBeUndefined();
  });
});
