import {
  ExecutionHistoryStatus,
  ExecutionSteerStatus,
  type ExecutionSteerEntry,
} from "@agboss/core";
import { describe, expect, it } from "vitest";
import { MySqlExecutionHistoryRepository } from "../../src/stores/mysql-execution-history.repository.js";
import { testDatabase } from "../support/database.js";
import { connectionTo, lockWaitSeen, raw, rawRows } from "../support/history-stores.js";
import { recordOf } from "../support/history-records.js";

/**
 * The operators' directives in the history on MySQL (agbossjs/agboss#1529): `recordSteer` merges by
 * `steerId` under the row's lock (a settled directive never moves again), puts the directive's actor
 * in the row's `actor_ids` — and a save keeps the row's directives AND their actors' ids (a save that
 * did not carry them would drop the ids, and an anonymisation could no longer find the row) — a
 * compaction keeps them too, and a save racing a recording loses neither.
 */
const database = testDatabase();
const connection = () => connectionTo(database.url());
const historyOn = () => new MySqlExecutionHistoryRepository(connection());

const TENANT = "steers";
const running = (id: string) =>
  recordOf(id, { tenantId: TENANT, status: ExecutionHistoryStatus.Running });
const finished = (id: string) => recordOf(id, { tenantId: TENANT });

const pending = (steerId: string, actor = "op-1"): ExecutionSteerEntry => ({
  steerId,
  status: ExecutionSteerStatus.Pending,
  actor: { id: actor },
  targetAgent: "desk-agent",
  createdAt: "2026-01-05T09:00:01.000Z",
});
const consumed = (steerId: string): ExecutionSteerEntry => ({
  steerId,
  status: ExecutionSteerStatus.Consumed,
  settledAt: "2026-01-05T09:00:02.000Z",
  consumedBy: "desk-agent",
});

/** The row's `actor_ids` (a JSON column: the driver reads it as the array). */
const actorIdsOf = async (id: string): Promise<unknown> =>
  (
    await rawRows(
      database.url(),
      `SELECT actor_ids FROM agboss_execution_history WHERE tenant_id = '${TENANT}' AND execution_id = '${id}'`,
    )
  )[0]?.actor_ids;

describe("recordSteer on the history row", () => {
  it("appends, settles by steerId, never moves a settled one back; the actor is in actor_ids", async () => {
    const history = historyOn();
    await history.save(running("h-1"));

    expect(await history.recordSteer(TENANT, "h-1", pending("s-1"))).toBe(true);
    // the consumption before a second recording of the same id: the recording adds only what it lacks
    expect(await history.recordSteer(TENANT, "h-1", consumed("s-1"))).toBe(true);
    expect(await history.recordSteer(TENANT, "h-1", pending("s-1", "op-late"))).toBe(true);
    expect(await history.recordSteer(TENANT, "h-1", pending("s-2", "op-2"))).toBe(true);

    const found = await history.findByTenantIdAndExecutionId(TENANT, "h-1");
    expect(found?.steers).toEqual([
      { ...pending("s-1"), ...consumed("s-1") },
      pending("s-2", "op-2"),
    ]);
    expect(await actorIdsOf("h-1")).toEqual(["op-1", "op-2"]);
  });

  it("a write's undefined fields never blank what the row holds", async () => {
    const history = historyOn();
    await history.save(running("h-undef"));
    await history.recordSteer(TENANT, "h-undef", pending("s-u", "op-u"));

    // a consumption that names no actor, target or time: the recording's stay
    await history.recordSteer(TENANT, "h-undef", {
      ...consumed("s-u"),
      actor: undefined,
      targetAgent: undefined,
      createdAt: undefined,
    });

    expect((await history.findByTenantIdAndExecutionId(TENANT, "h-undef"))?.steers).toEqual([
      { ...pending("s-u", "op-u"), ...consumed("s-u") },
    ]);
  });

  it("a row whose record cannot be read: StoreError.UnreadableRecord naming the record and its ids", async () => {
    const history = historyOn();
    await history.save(running("h-bad"));
    await raw(
      database.url(),
      `UPDATE agboss_execution_history SET record = '{not json' WHERE tenant_id = '${TENANT}' AND execution_id = 'h-bad'`,
    );

    const refused = await history
      .recordSteer(TENANT, "h-bad", pending("s"))
      .catch((e: unknown) => e);

    expect(refused).toMatchObject({ kind: "unreadable-record" });
    expect(String(refused)).toContain("history record");
    expect(JSON.stringify(refused)).toContain("h-bad");
    expect(JSON.stringify(refused)).toContain(TENANT);
  });

  it("an unknown execution, or another tenant's: false, no row", async () => {
    const history = historyOn();
    await history.save(running("h-2"));

    expect(await history.recordSteer(TENANT, "h-none", pending("s"))).toBe(false);
    expect(await history.recordSteer("other", "h-2", pending("s"))).toBe(false);
    expect(await history.findByTenantIdAndExecutionId("other", "h-2")).toBeUndefined();
    expect((await history.findByTenantIdAndExecutionId(TENANT, "h-2"))?.steers).toBeUndefined();
  });

  it("a save that does not carry the directives keeps them and their actors' ids", async () => {
    const history = historyOn();
    await history.save(running("h-3"));
    await history.recordSteer(TENANT, "h-3", pending("s-3", "op-3"));

    await history.save(finished("h-3"));

    const found = await history.findByTenantIdAndExecutionId(TENANT, "h-3");
    expect(found?.status).toBe(ExecutionHistoryStatus.Finished);
    expect(found?.steers).toEqual([pending("s-3", "op-3")]);
    expect(await actorIdsOf("h-3")).toEqual(["op-3"]);
  });

  it("a compaction keeps the directives and their actors' ids", async () => {
    const history = historyOn();
    await history.save(finished("h-4"));
    await history.recordSteer(TENANT, "h-4", pending("s-4", "op-4"));

    // every finished row of the file is compacted: h-4 among them
    expect(
      await history.compactPayloadsBefore(new Date("2026-02-01T00:00:00.000Z")),
    ).toBeGreaterThan(0);

    const found = await history.findByTenantIdAndExecutionId(TENANT, "h-4");
    expect(found?.payloadCompacted).toBe(true);
    expect(found?.steers).toEqual([pending("s-4", "op-4")]);
    expect(await actorIdsOf("h-4")).toEqual(["op-4"]);
  });

  it("waits for a transaction holding the row, then merges over what it committed", async () => {
    const history = historyOn();
    await history.save(running("h-5"));
    await history.recordSteer(TENANT, "h-5", pending("s-5"));
    const holder = connection();

    const recorded = await holder.pool
      .inTransaction(async (client) => {
        await client.run(
          "SELECT 1 FROM agboss_execution_history WHERE tenant_id = ? AND execution_id = ? FOR UPDATE",
          [TENANT, "h-5"],
        );
        const steer = history.recordSteer(TENANT, "h-5", pending("s-6", "op-6"));
        await lockWaitSeen(database.url());
        return { steer };
      })
      .then(({ steer }) => steer);

    expect(recorded).toBe(true);
    expect(
      (await history.findByTenantIdAndExecutionId(TENANT, "h-5"))?.steers?.map(
        (one) => one.steerId,
      ),
    ).toEqual(["s-5", "s-6"]);
  });

  it("a save and a recording raced: neither the directive nor the save is lost", async () => {
    // one pool per instance for every round
    const [one, two] = [historyOn(), historyOn()];
    for (let round = 0; round < 15; round += 1) {
      const id = `h-race-${String(round)}`;
      await one.save(running(id));
      await Promise.all([
        one.save(finished(id)),
        two.recordSteer(TENANT, id, pending(`s-${String(round)}`)),
      ]);
      const found = await one.findByTenantIdAndExecutionId(TENANT, id);
      expect(found?.status).toBe(ExecutionHistoryStatus.Finished);
      expect(found?.steers?.map((steer) => steer.steerId)).toEqual([`s-${String(round)}`]);
      expect(await actorIdsOf(id)).toEqual(["op-1"]);
    }
  });
});
