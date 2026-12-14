import { ErasureKind } from "@agboss/core";
import { describe, expect, it } from "vitest";
import { testDatabase } from "../support/database.js";
import { marksOn } from "../support/mark-stores.js";

/**
 * The trees an erasure scope reaches on MySQL (agbossjs/agboss#1471, `treesOfScope`): by owner, by
 * thread, or a tenant's every tree — its fence rows and the roots of execution ids no fence row names —
 * one page at a time by root id in code-point order, `next` only while more remain; a key the row
 * lacks is no field, the marks read as flags.
 */
const database = testDatabase();
const TENANT = "scoped";

const seeded = (() => {
  let done: Promise<void> | undefined;
  return (): Promise<void> => {
    done ??= (async () => {
      const { leases } = marksOn(database);
      const claim = (executionId: string, ownerId?: string, threadId?: string) =>
        leases.claimExecutionId({
          executionId,
          tenantId: TENANT,
          ...(ownerId === undefined ? {} : { ownerId }),
          ...(threadId === undefined ? {} : { threadId }),
        });
      await claim("r-a", "ann", "t-1");
      await claim("r-b", "ann", "t-2");
      await claim("r-c", "bob", "t-1");
      await claim("r-d", "ann");
      // an execution id with no key: no fence row names its root
      await claim("r-e");
      await leases.requestCancel({ tenantId: TENANT, rootExecutionId: "r-b" });
      await leases.markErased({ tenantId: TENANT, rootExecutionId: "r-c" });
      // another tenant sharing ids and keys
      await leases.claimExecutionId({
        executionId: "r-a",
        tenantId: "other",
        ownerId: "ann",
        threadId: "t-1",
      });
    })();
    return done;
  };
})();

const scope = {
  owner: (ownerId: string) => ({ kind: ErasureKind.Owner, tenantId: TENANT, ownerId }) as const,
  thread: (threadId: string) => ({ kind: ErasureKind.Thread, tenantId: TENANT, threadId }) as const,
  tenant: { kind: ErasureKind.Tenant, tenantId: TENANT } as const,
};

describe("treesOfScope", () => {
  it("with no `after` the first page starts at the lowest root, whatever its first character", async () => {
    const { leases } = marksOn(database);
    await leases.claimExecutionId({ executionId: "0-low", tenantId: "scoped-low", ownerId: "o" });
    await leases.claimExecutionId({ executionId: "A-low", tenantId: "scoped-low", ownerId: "o" });

    const page = await leases.treesOfScope(
      { kind: ErasureKind.Tenant, tenantId: "scoped-low" },
      { limit: 10 },
    );

    expect(page.items.map((one) => one.rootExecutionId)).toEqual(["0-low", "A-low"]);
  });

  it("an owner's trees and a thread's trees, the tenant's only, with their keys and marks", async () => {
    await seeded();
    const { leases } = marksOn(database);

    const ann = await leases.treesOfScope(scope.owner("ann"), { limit: 10 });
    const thread = await leases.treesOfScope(scope.thread("t-1"), { limit: 10 });

    expect(ann).toEqual({
      items: [
        expect.objectContaining({ rootExecutionId: "r-a", ownerId: "ann", threadId: "t-1" }),
        expect.objectContaining({
          rootExecutionId: "r-b",
          isCancelRequested: true,
          isErased: false,
        }),
        {
          tenantId: TENANT,
          rootExecutionId: "r-d",
          ownerId: "ann",
          isCancelRequested: false,
          isErased: false,
        },
      ],
    });
    expect(thread.items.map((one) => [one.rootExecutionId, one.isErased])).toEqual([
      ["r-a", false],
      ["r-c", true],
    ]);
  });

  it("a tenant's trees: every fence row and the unkeyed roots, with no keys for those", async () => {
    await seeded();
    const { leases } = marksOn(database);

    const all = await leases.treesOfScope(scope.tenant, { limit: 10 });

    expect(all.items.map((one) => one.rootExecutionId)).toEqual([
      "r-a",
      "r-b",
      "r-c",
      "r-d",
      "r-e",
    ]);
    expect(all.items.at(-1)).toEqual({
      tenantId: TENANT,
      rootExecutionId: "r-e",
      isCancelRequested: false,
      isErased: false,
    });
    expect(all).not.toHaveProperty("next");
  });

  it("pages by root id: `next` while more remain, none on the last page; `after` starts past it", async () => {
    await seeded();
    const { leases } = marksOn(database);

    const first = await leases.treesOfScope(scope.tenant, { limit: 2 });
    const second = await leases.treesOfScope(scope.tenant, { after: first.next, limit: 2 });
    const third = await leases.treesOfScope(scope.tenant, { after: second.next, limit: 2 });
    const exact = await leases.treesOfScope(scope.owner("ann"), { limit: 3 });
    const fromStart = await leases.treesOfScope(scope.owner("ann"), { after: "", limit: 1 });

    expect(
      [first, second, third].map((page) => page.items.map((one) => one.rootExecutionId)),
    ).toEqual([["r-a", "r-b"], ["r-c", "r-d"], ["r-e"]]);
    expect([first.next, second.next, third.next]).toEqual(["r-b", "r-d", undefined]);
    expect(exact.items).toHaveLength(3);
    expect(exact).not.toHaveProperty("next");
    // a page of none: no items and no cursor, though trees remain
    expect(await leases.treesOfScope(scope.tenant, { limit: 0 })).toEqual({ items: [] });
    expect(fromStart).toMatchObject({
      items: [expect.objectContaining({ rootExecutionId: "r-a" })],
      next: "r-a",
    });
  });
});
