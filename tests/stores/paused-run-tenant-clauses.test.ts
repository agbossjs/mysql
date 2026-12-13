import { VirtualClock } from "@agboss/core/testing";
import { describe, expect, it } from "vitest";
import { MySqlPausedExecutionRepository } from "../../src/stores/mysql-paused-execution.repository.js";
import { testDatabase } from "../support/database.js";
import { connectionTo, rowsOn } from "./pause-fixtures.js";
import { pausedRun } from "./paused-run.fixture.js";

/**
 * The tenant and the thread of a paused run's statements (agbossjs/agboss#1302): runs of tenants
 * that share their thread ids never touch each other. Dropping a predicate from a statement, one at
 * a time, fails one of these.
 */
const database = testDatabase();

const pausesOn = (): MySqlPausedExecutionRepository =>
  new MySqlPausedExecutionRepository(connectionTo(database.url()), new VirtualClock());

/** The runs stored: `[tenant, thread]` each under run `run-1`, written as the store of 0.1.1 writes them. */
async function stored(...runs: readonly (readonly [string, string])[]): Promise<void> {
  await rowsOn(database.url(), "DELETE FROM agboss_paused_executions");
  for (const [tenantId, threadId] of runs)
    await rowsOn(
      database.url(),
      "INSERT INTO agboss_paused_executions VALUES (?, ?, 'run-1', ?, '1.0.0', 'hash', 1, '[]')",
      [tenantId, threadId, JSON.stringify({ ...pausedRun, tenantId, threadId, runId: "run-1" })],
    );
}

const keysStored = async (): Promise<string[]> =>
  (
    await rowsOn(
      database.url(),
      "SELECT CONCAT(tenant_id, '/', thread_id) AS key_text FROM agboss_paused_executions ORDER BY 1",
    )
  ).map((row) => String(row.key_text));

describe("the paused runs of tenants that share their thread ids", () => {
  it("a run is found by its tenant and its thread", async () => {
    await stored(["tenant-a", "thread-1"]);

    expect(await pausesOn().findByTenantIdAndThreadId("tenant-b", "thread-1")).toBeUndefined();
    expect(await pausesOn().findByTenantIdAndThreadId("tenant-a", "thread-1")).toBeDefined();
  });

  it("deleted by thread: its tenant's one thread only", async () => {
    await stored(["tenant-a", "thread-1"], ["tenant-b", "thread-1"], ["tenant-a", "thread-2"]);

    await pausesOn().deleteByTenantIdAndThreadId("tenant-a", "thread-1");

    expect(await keysStored()).toEqual(["tenant-a/thread-2", "tenant-b/thread-1"]);
  });

  it("deleted by run: its tenant's one thread only", async () => {
    await stored(["tenant-a", "thread-1"], ["tenant-b", "thread-1"], ["tenant-a", "thread-2"]);

    await pausesOn().deleteByTenantIdAndThreadIdAndRunId("tenant-a", "thread-1", "run-1");

    expect(await keysStored()).toEqual(["tenant-a/thread-2", "tenant-b/thread-1"]);
  });
});
