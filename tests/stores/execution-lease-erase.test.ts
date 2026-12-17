import { ErasureKind, StoreClock, StoreTimeSource } from "@agboss/core";
import { describe, expect, it } from "vitest";
import { MySqlExecutionLeaseRepository } from "../../src/index.js";
import { TestApplicationContext } from "../support/application-context.js";
import { testDatabase } from "../support/database.js";
import { connectionTo } from "../support/history-stores.js";

/**
 * The lease store's erasure on its own connection (agbossjs/mysql#3, #4): `eraseData` runs its data
 * map on the store's pool and reports by collection. The map is proved by the store conformance's
 * erasure proof; this is the `fencing` mutation shard's look at the store's wiring.
 */
const database = testDatabase();

describe("the lease store's eraseData", () => {
  it("runs its own data map on its pool: a report by its collections", async () => {
    const leases = new MySqlExecutionLeaseRepository(
      connectionTo(database.url()),
      new StoreClock(StoreTimeSource.Database),
      new TestApplicationContext("instance-1"),
    );

    const report = await leases.eraseData({
      scope: { kind: ErasureKind.Tenant, tenantId: "nobody-here" },
      keys: () => Promise.resolve({ roots: [], threads: [] }),
    });

    expect(Object.keys({ ...report.erased, ...report.tombstoned, ...report.cleared })).toEqual(
      expect.arrayContaining(["agboss_tree_fences"]),
    );
  });
});
