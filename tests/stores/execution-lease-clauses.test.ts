import { StoreClock, StoreTimeSource } from "@agboss/core";
import type { ExecutionLease } from "@agboss/core/stores";
import { VirtualClock } from "@agboss/core/testing";
import { seconds } from "@agboss/core/units";
import { describe, expect, it } from "vitest";
import { MySqlExecutionLeaseRepository } from "../../src/stores/mysql-execution-lease.repository.js";
import { TestApplicationContext } from "../support/application-context.js";
import { onDatabase, testDatabase } from "../support/database.js";
import { connectionTo, rawRows } from "../support/history-stores.js";

/**
 * Each clause of the lease statements a test proves (agbossjs/agboss#1327): dropping it from the
 * statement, one at a time, fails one of these. A lease's twins hold the same holder and token under
 * another tenant, or another root: a statement that names a lease changes it and no twin.
 */
const database = testDatabase();
const virtual = new VirtualClock();
const clock = new StoreClock(StoreTimeSource.Test, virtual);
const LEASE = seconds(30);

const leasesOn = (instanceId: string): MySqlExecutionLeaseRepository =>
  new MySqlExecutionLeaseRepository(
    connectionTo(database.url(), database.prefix),
    clock,
    new TestApplicationContext(instanceId),
  );

const rowOf = async (tenantId: string, root: string): Promise<string> =>
  JSON.stringify(
    await rawRows(
      database.url(),
      `SELECT * FROM agboss_execution_leases WHERE tenant_id = '${tenantId}' AND root_execution_id = '${root}'`,
    ),
  );

/** A lease of `root` under `tenant-a`, and its twins: the same holder and token under another tenant, and another root. */
async function withTwins(root: string): Promise<{
  readonly held: ExecutionLease;
  readonly twins: readonly (readonly [string, string])[];
}> {
  const held = await leasesOn("holder-1").acquire("tenant-a", root, LEASE);
  if (held === undefined) throw new Error("no lease taken");
  const twins = [
    ["tenant-b", root],
    ["tenant-a", `${root}-twin`],
  ] as const;
  for (const [tenantId, twinRoot] of twins)
    await onDatabase(database.url(), [
      `INSERT INTO agboss_execution_leases (tenant_id, root_execution_id, holder_instance_id, token,
         expires_at, released, yielded, superseded)
       SELECT '${tenantId}', '${twinRoot}', holder_instance_id, token, expires_at, released, yielded, superseded
       FROM agboss_execution_leases WHERE tenant_id = '${held.tenantId}' AND root_execution_id = '${held.rootExecutionId}'`,
    ]);
  return { held, twins };
}

const operations = {
  renew: (leases: MySqlExecutionLeaseRepository, held: ExecutionLease) => leases.renew(held, LEASE),
  yield: (leases: MySqlExecutionLeaseRepository, held: ExecutionLease) => leases.yield(held),
  reclaim: (leases: MySqlExecutionLeaseRepository, held: ExecutionLease) =>
    leases.reclaim(held, LEASE),
  release: (leases: MySqlExecutionLeaseRepository, held: ExecutionLease) => leases.release(held),
  retire: (leases: MySqlExecutionLeaseRepository, held: ExecutionLease) => leases.retire(held),
};

describe.each(Object.entries(operations))("%s", (name, operate) => {
  it("changes the lease it names and no twin of it", async () => {
    const { held, twins } = await withTwins(`root-${name}-twins`);
    const before = await Promise.all(twins.map(([tenant, root]) => rowOf(tenant, root)));
    const own = await rowOf(held.tenantId, held.rootExecutionId);

    // a second later, so a renewal is a change
    await virtual.advance(seconds(1));
    await operate(leasesOn("holder-1"), held);

    expect(await rowOf(held.tenantId, held.rootExecutionId)).not.toBe(own);
    expect(await Promise.all(twins.map(([tenant, root]) => rowOf(tenant, root)))).toEqual(before);
  });

  it("changes nothing for another holder, nor for another token", async () => {
    const { held } = await withTwins(`root-${name}-others`);
    const own = await rowOf(held.tenantId, held.rootExecutionId);

    await operate(leasesOn("intruder"), { ...held, holderInstanceId: "intruder" });
    await operate(leasesOn("holder-1"), { ...held, token: held.token + 1 });

    expect(await rowOf(held.tenantId, held.rootExecutionId)).toBe(own);
  });
});

describe("a take of a lease released after a yield and a close", () => {
  it("starts it clean: held, not yielded, not superseded", async () => {
    const held = await leasesOn("holder-1").acquire("tenant-a", "root-clean", LEASE);
    if (held === undefined) throw new Error("no lease taken");
    await onDatabase(database.url(), [
      `UPDATE agboss_execution_leases SET released = 1, yielded = 1, superseded = 1
       WHERE root_execution_id = 'root-clean'`,
    ]);

    await leasesOn("holder-2").acquire("tenant-a", "root-clean", LEASE);

    expect(
      await rawRows(
        database.url(),
        `SELECT holder_instance_id, token, released, yielded, superseded FROM agboss_execution_leases
         WHERE root_execution_id = 'root-clean'`,
      ),
    ).toEqual([
      { holder_instance_id: "holder-2", token: 2, released: 0, yielded: 0, superseded: 0 },
    ]);
  });

  it("a retired lease is released, finished and not yielded, and no take passes it again", async () => {
    const held = await leasesOn("holder-1").acquire("tenant-a", "root-retired", LEASE);
    if (held === undefined) throw new Error("no lease taken");
    await leasesOn("holder-1").yield(held);

    await leasesOn("holder-1").retire(held);

    expect(
      await rawRows(
        database.url(),
        "SELECT released, finished, yielded FROM agboss_execution_leases WHERE root_execution_id = 'root-retired'",
      ),
    ).toEqual([{ released: 1, finished: 1, yielded: 0 }]);
    await virtual.advance(seconds(60));
    expect(await leasesOn("holder-2").acquire("tenant-a", "root-retired", LEASE)).toBeUndefined();
  });

  it("a reclaim and a yield change the token and the flag only: the holder and the release stay", async () => {
    const held = await leasesOn("holder-1").acquire("tenant-a", "root-reclaim", LEASE);
    if (held === undefined) throw new Error("no lease taken");
    await leasesOn("holder-1").yield(held);
    expect(
      (
        await rawRows(
          database.url(),
          "SELECT yielded FROM agboss_execution_leases WHERE root_execution_id = 'root-reclaim'",
        )
      )[0],
    ).toEqual({ yielded: 1 });

    const reclaimed = await leasesOn("holder-1").reclaim(held, LEASE);

    expect(reclaimed).toMatchObject({ token: held.token + 1, holderInstanceId: "holder-1" });
    expect(
      (
        await rawRows(
          database.url(),
          "SELECT yielded, released, token FROM agboss_execution_leases WHERE root_execution_id = 'root-reclaim'",
        )
      )[0],
    ).toEqual({ yielded: 0, released: 0, token: held.token + 1 });
  });

  it("a renewal answers the time left; a yield answers the time left without extending it", async () => {
    const held = await leasesOn("holder-1").acquire("tenant-a", "root-left", LEASE);
    if (held === undefined) throw new Error("no lease taken");
    await virtual.advance(seconds(10));

    expect(await leasesOn("holder-1").yield(held)).toBe(LEASE - seconds(10));
    expect(await leasesOn("holder-1").renew(held, LEASE)).toBe(LEASE);
    await virtual.advance(seconds(10));
    expect(await leasesOn("holder-1").yield(held)).toBe(LEASE - seconds(10));
  });
});
