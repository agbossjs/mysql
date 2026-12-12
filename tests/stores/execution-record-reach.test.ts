import { ErasureKind } from "@agboss/core";
import { describe, expect, it } from "vitest";
import { reachedRuns } from "../../src/stores/records/record-reach.js";
import { testDatabase } from "../support/database.js";
import { connectionTo, raw } from "../support/record-stores.js";

/**
 * The runs an owner's or a thread's erasure reaches through the record and thread tables (agbossjs/agboss#1471): each run
 * once, in byte order, by page after the cursor, of that tenant only, with the owner of its thread when it has one.
 */
const database = testDatabase();

const thread = (tenant: string, id: string, owner: string | null) =>
  raw(
    database.url(),
    `INSERT INTO agboss_threads (tenant_id, id, workflow, owner, created_at, last_active_at)
     VALUES ('${tenant}', '${id}', 'w', ${owner === null ? "NULL" : `'${owner}'`}, 0, 0)`,
  );
const record = (tenant: string, threadId: string, id: string, run: string | null) =>
  raw(
    database.url(),
    `INSERT INTO agboss_execution_records (id, run_id, tenant_id, thread_id, workflow, created_at, task, reply_with, status,
       stop_reason, route, steps, cost_usd, prompt_version, model_version)
     VALUES ('${tenant}/${id}', ${run === null ? "NULL" : `'${run}'`}, '${tenant}', '${threadId}', 'w', 0, 't', 'r', 'answered', '', '[]', '[]', 0, 'p', 'm')`,
  );
const pageOf = (scope: object, limit: number, after?: string) =>
  reachedRuns(connectionTo(database.url()).pool, scope as never, { limit, after });

const seed = async (tenant: string) => {
  await thread(tenant, "th-ann-1", "ann");
  await thread(tenant, "th-ann-2", "ann");
  await thread(tenant, "th-bob", "bob");
  await thread(tenant, "th-free", null);
  await record(tenant, "th-ann-1", "a1", "run-b");
  await record(tenant, "th-ann-1", "a2", "run-b");
  await record(tenant, "th-ann-1", "a3", "Run-A");
  await record(tenant, "th-ann-2", "a4", "run-c");
  await record(tenant, "th-ann-2", "a5", null);
  await record(tenant, "th-bob", "b1", "run-z");
  await record(tenant, "th-free", "f1", "run-f");
};

describe("reachedRuns", () => {
  it("the cursor of a page is its last run, whatever its size", async () => {
    await thread("rr-4", "th-cat", "cat");
    for (const run of ["r1", "r2", "r3", "r4", "r5"]) await record("rr-4", "th-cat", run, run);

    const page = await pageOf({ kind: ErasureKind.Owner, tenantId: "rr-4", ownerId: "cat" }, 3);

    expect(page.items.map((item) => item.runId)).toEqual(["r1", "r2", "r3"]);
    expect(page.next).toBe("r3");
  });

  it("an owner's runs: each once, those of its threads only, a run with no id left out, in byte order", async () => {
    await seed("rr-1");
    await thread("rr-1b", "th-ann-1", "ann");
    await record("rr-1b", "th-ann-1", "x1", "run-other-tenant");

    const page = await pageOf({ kind: ErasureKind.Owner, tenantId: "rr-1", ownerId: "ann" }, 10);

    expect(page.items).toEqual([
      { runId: "Run-A", threadId: "th-ann-1", ownerId: "ann" },
      { runId: "run-b", threadId: "th-ann-1", ownerId: "ann" },
      { runId: "run-c", threadId: "th-ann-2", ownerId: "ann" },
    ]);
    expect(page).not.toHaveProperty("next");
  });

  it("a thread's runs, the owner named only when the thread has one", async () => {
    await seed("rr-2");

    const owned = await pageOf(
      { kind: ErasureKind.Thread, tenantId: "rr-2", threadId: "th-bob" },
      10,
    );
    const free = await pageOf(
      { kind: ErasureKind.Thread, tenantId: "rr-2", threadId: "th-free" },
      10,
    );

    expect(owned.items).toEqual([{ runId: "run-z", threadId: "th-bob", ownerId: "bob" }]);
    expect(free.items).toEqual([{ runId: "run-f", threadId: "th-free" }]);
    expect(free.items[0]).not.toHaveProperty("ownerId");
  });

  it("pages after the cursor: a full page names the next, an exact or a last one none, a first one starts from the beginning", async () => {
    await seed("rr-3");
    const scope = { kind: ErasureKind.Owner, tenantId: "rr-3", ownerId: "ann" };

    const first = await pageOf(scope, 2);
    const second = await pageOf(scope, 2, first.next);
    const exact = await pageOf(scope, 3);
    const short = await pageOf(scope, 4);

    expect(first.items.map((run) => run.runId)).toEqual(["Run-A", "run-b"]);
    expect(first.next).toBe("run-b");
    expect(second.items.map((run) => run.runId)).toEqual(["run-c"]);
    expect(second).not.toHaveProperty("next");
    expect(exact.items).toHaveLength(3);
    expect(exact).not.toHaveProperty("next");
    expect(short.items).toHaveLength(3);
    expect(short).not.toHaveProperty("next");
    expect((await pageOf(scope, 1)).items.map((run) => run.runId)).toEqual(["Run-A"]);
    expect(await pageOf(scope, 0)).toEqual({ items: [] });
  });
});
