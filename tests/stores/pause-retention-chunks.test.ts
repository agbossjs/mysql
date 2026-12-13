import { PauseResolution } from "@agboss/core";
import { describe, expect, it } from "vitest";
import { testDatabase } from "../support/database.js";
import { deleteClosedBefore } from "../../src/stores/paused/pause-retention.js";
import { MID, RECIPIENTS, connectionTo, instanceOn, pauseOf, rowsOn } from "./pause-fixtures.js";
import { blockedBefore, finish, openTransaction } from "./pause-locks.js";
import { recordingPool, rowsAnswer, type Sent } from "./pause-recording.js";

/**
 * The retention's removal locks its candidates by chunks (agbossjs/agboss#939, I11): a long list is
 * never one statement, and what is decided is read after the lock, by the chunk.
 */
const database = testDatabase();
const CUTOFF = new Date("2026-01-06T09:00:00.000Z");
const CANDIDATES = "WHERE p.resolved_at < ? AND p.status IN ('taken', 'cancelled')";

const candidates = (count: number) =>
  Array.from({ length: count }, (_unused, index) => ({
    tenant_id: "chunks",
    pause_id: `p-${String(index)}`,
  }));

describe("the removal of the closed", () => {
  it("locks 450 candidates in chunks of 200, 200 and 50, then decides each chunk after the lock", async () => {
    const sent: Sent[] = [];
    const pool = recordingPool(connectionTo(database.url()).pool, sent, (sql) =>
      sql.includes(CANDIDATES) && !sql.includes("(tenant_id")
        ? rowsAnswer(candidates(450))
        : undefined,
    );

    await deleteClosedBefore(pool, CUTOFF);

    const keysOf = (sql: string): number => sql.split("(?, ?)").length - 1;
    const steps = sent
      .filter(({ sql }) => sql.includes("(tenant_id, pause_id) IN"))
      .map(({ sql }) => [sql.includes("FOR UPDATE") ? "lock" : "decide", keysOf(sql)]);
    expect(steps).toEqual([
      ["lock", 200],
      ["lock", 200],
      ["lock", 50],
      ["decide", 200],
      ["decide", 200],
      ["decide", 50],
    ]);
    const locked = sent.filter(({ sql }) => sql.includes("FOR UPDATE"));
    expect(locked.map(({ values }) => values.length)).toEqual([400, 400, 100]);
    expect(locked[1]?.values.slice(0, 2)).toEqual(["chunks", "p-200"]);
  });
});

describe("the retention's lock of its candidates", () => {
  it("reads them by the primary key: a pause that is not one is not scanned, so not waited for", async () => {
    const store = instanceOn(database.url());
    for (const id of ["gone-1", "gone-2", "open"]) await store.findOrCreateByStepKey(pauseOf(id));
    for (const id of ["gone-1", "gone-2"])
      await store.cancelByTenantIdAndPauseId(
        "default",
        id,
        PauseResolution.Cancelled,
        MID,
        RECIPIENTS,
      );
    const holder = await openTransaction(database.url());
    await holder.connection.query("SELECT 1 FROM agboss_pauses WHERE pause_id = 'open' FOR UPDATE");

    const removing = store.deleteByResolvedAtBefore(new Date("2026-01-06T09:00:00.000Z"));
    const isBlocked = await blockedBefore(database.url(), holder.id, removing);
    await finish(holder, "ROLLBACK");
    await removing;

    expect(isBlocked).toBe(false);
    expect(await rowsOn(database.url(), "SELECT pause_id FROM agboss_pauses")).toEqual([
      { pause_id: "open" },
    ]);
  });
});
