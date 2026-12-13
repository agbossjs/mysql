import {
  ActorKeyring,
  ErasureKind,
  ErasureStatus,
  StatusTrigger,
  StoreClock,
  StoreTimeSource,
  ThreadStatus,
} from "@agboss/core";
import { ActorKeyMismatchError } from "@agboss/core/stores";
import { VirtualClock } from "@agboss/core/testing";
import { describe, expect, it } from "vitest";
import { MySqlExecutionLeaseRepository } from "../../src/stores/mysql-execution-lease.repository.js";
import { MySqlExecutionRecordRepository } from "../../src/stores/mysql-execution-record.repository.js";
import { MySqlPausedExecutionRepository } from "../../src/stores/mysql-paused-execution.repository.js";
import { appendStatus, historyOf } from "../../src/stores/status-log.js";
import {
  ANSWERS_ACTORS,
  HISTORY_ACTORS,
  NOTICES_ACTORS,
  PAUSED_RUNS_ACTORS,
  PAUSES_ACTORS,
  TRANSITIONS_ACTORS,
} from "../../src/stores/actors/actor-tables.js";
import { batchSqlOf } from "../../src/stores/actors/anonymise.js";
import { TestApplicationContext } from "../support/application-context.js";
import { testDatabase } from "../support/database.js";
import { connectionTo, rawRows } from "../support/history-stores.js";
import { CountingIdGenerator, recordsWith } from "../support/record-stores.js";
import { pauseOf } from "../stores/pause-fixtures.js";

/**
 * agbossjs/mysql#3 AC3: an actor's anonymisation on MySQL with the key rotated (K1 → K2, decision 118), the rows found by
 * the multi-valued index `idx_actor_ids`, no raw id left in any table, the job's sealed id wiped, a Phase-1 scope
 * cancelled. The canary sweep of every field of every store and the data map's 1-to-1 proof run in `storeConformance`
 * (tests/conformance): this file proves what is MySQL's own.
 */
const database = testDatabase();
const TENANT = "acme";
const K1 = new ActorKeyring({ key: "k1-root" });
const K2 = new ActorKeyring({ key: "k2-root", previousKey: "k1-root" });
const K2_ALONE = new ActorKeyring({ key: "k2-root" });
const K3 = new ActorKeyring({ key: "k3-root" });

const clock = new VirtualClock(new Date("2026-01-05T09:00:00.000Z"));

function storesOn(keyring: ActorKeyring | undefined) {
  const connection = connectionTo(database.url());
  const pauses = new MySqlPausedExecutionRepository(connection, clock);
  const records: MySqlExecutionRecordRepository = recordsWith(
    connection,
    clock,
    new CountingIdGenerator(),
  );
  pauses.bindActorKeyring(keyring);
  return { connection, pauses, records };
}

/** Every cell of every table of the database as text, `table.column`: where a raw id would hide. */
async function cellsNaming(id: string): Promise<readonly string[]> {
  const tables = await rawRows(
    database.url(),
    "SELECT table_name AS t FROM information_schema.tables WHERE table_schema = DATABASE()",
  );
  const found: string[] = [];
  for (const { t } of tables) {
    for (const row of await rawRows(database.url(), `SELECT * FROM \`${String(t)}\``))
      for (const [column, value] of Object.entries(row))
        if (JSON.stringify(value ?? null).includes(id)) found.push(`${String(t)}.${column}`);
  }
  return found;
}

const transitionBy = (actor: string, threadId: string) => ({
  tenantId: TENANT,
  threadId,
  toStatus: ThreadStatus.Paused,
  trigger: StatusTrigger.Pause,
  actor,
});

describe("passes dataMap, erasure, cancelErasure & rotated-key actor scrub", () => {
  it("anonymises under K2 what K1's instance wrote, by idx_actor_ids, and leaves no raw id anywhere", async () => {
    const before = storesOn(K1);
    await before.pauses.findOrCreateByStepKey({
      ...pauseOf("p-1"),
      tenantId: TENANT,
      assignees: ["emp-7", "emp-8"],
    });
    await before.connection.pool.inTransaction((session) =>
      appendStatus(session, transitionBy("emp-7", "th-1"), clock.now()),
    );
    const after = storesOn(K2);
    const rewrite = K2.rewritesOf(TENANT, "emp-7", { pseudonym: "anon:7", anonymiseOrgId: false });

    const pauses = await after.pauses.anonymiseActor({
      tenantId: TENANT,
      actorId: "emp-7",
      keyring: K2,
      rewrite: rewrite[0],
    });
    const records = await after.records.anonymiseActor({
      tenantId: TENANT,
      actorId: "emp-7",
      keyring: K2,
      rewrite: rewrite[0],
    });

    expect(pauses).toEqual({
      agboss_pauses: 1,
      agboss_pause_notices: 0,
      agboss_paused_executions: 0,
    });
    expect(records).toEqual({ agboss_pause_answers: 0, agboss_thread_status_transitions: 1 });
    expect(await cellsNaming("emp-7")).toEqual([]);
    const [pause] = await rawRows(
      database.url(),
      `SELECT assignees, actor_ids FROM agboss_pauses WHERE tenant_id = '${TENANT}'`,
    );
    expect(pause).toEqual({ assignees: ["anon:7", "emp-8"], actor_ids: ["anon:7", "emp-8"] });
    // a rewrite under each key the anonymiser held (decision 122): K2's and the previous K1's
    const kept = await rawRows(database.url(), "SELECT lookup_hash FROM agboss_actor_rewrites");
    expect(kept.map((row) => row.lookup_hash).sort()).toEqual(
      [...K2.lookupHashesOf(TENANT, "emp-7")].sort(),
    );
  });

  it("writers on K1 and on K2 alone write the pseudonym after the rewrite; one whose keys read no rewrite fails closed", async () => {
    const late = storesOn(K1);
    await late.connection.pool.inTransaction((session) =>
      appendStatus(session, transitionBy("emp-7", "th-2"), clock.now()),
    );
    const rotated = storesOn(K2_ALONE);
    await rotated.connection.pool.inTransaction((session) =>
      appendStatus(session, transitionBy("emp-7", "th-4"), clock.now()),
    );
    const blind = storesOn(K3);

    await expect(
      blind.connection.pool.inTransaction((session) =>
        appendStatus(session, transitionBy("emp-9", "th-3"), clock.now()),
      ),
    ).rejects.toBeInstanceOf(ActorKeyMismatchError);
    const rows = await rawRows(
      database.url(),
      "SELECT thread_id, actor, actor_ids FROM agboss_thread_status_transitions WHERE thread_id IN ('th-2', 'th-3', 'th-4') ORDER BY thread_id",
    );
    expect(rows).toEqual([
      { thread_id: "th-2", actor: "anon:7", actor_ids: ["anon:7"] },
      { thread_id: "th-4", actor: "anon:7", actor_ids: ["anon:7"] },
    ]);
    expect(await cellsNaming("emp-7")).toEqual([]);
  });

  it("the anonymiser's read of every actor-bearing table uses idx_actor_ids (MEMBER OF, no table scan)", async () => {
    const tables = [
      PAUSES_ACTORS,
      PAUSED_RUNS_ACTORS,
      NOTICES_ACTORS,
      ANSWERS_ACTORS,
      TRANSITIONS_ACTORS,
      HISTORY_ACTORS,
    ];
    for (const table of tables) {
      // the batch's own statement, its two parameters written in
      const sql = batchSqlOf(table, false).replace("?", "'acme'").replace("?", "'emp-7'");
      const [plan] = await rawRows(database.url(), `EXPLAIN ${sql}`);
      expect({ table: table.name, key: plan?.key, type: plan?.type }).toEqual({
        table: table.name,
        key: "idx_actor_ids",
        type: "ref",
      });
    }
  });

  it("a tenant's rows are read whole although a row names no actor: the index never answers a tenant's read", async () => {
    const { connection } = storesOn(K1);
    await connection.pool.inTransaction(async (session) => {
      await appendStatus(
        session,
        { ...transitionBy("emp-21", "th-9"), actor: undefined },
        clock.now(),
      );
      await appendStatus(
        session,
        {
          ...transitionBy("emp-21", "th-9"),
          toStatus: ThreadStatus.Running,
          trigger: StatusTrigger.Resume,
        },
        clock.now(),
      );
    });

    const history = await historyOf(connection.pool, { tenantId: TENANT, threadId: "th-9" });

    expect(history.map((row) => [row.seq, row.actor])).toEqual([
      [1, undefined],
      [2, "emp-21"],
    ]);
  });

  it("an actor job's sealed id is wiped when it completes; a Phase-1 scope is cancelled and its block released", async () => {
    const { connection } = storesOn(K2);
    const leases = new MySqlExecutionLeaseRepository(
      connection,
      new StoreClock(StoreTimeSource.Database),
      new TestApplicationContext("i-1"),
    );
    const rewrite = K2.rewritesOf(TENANT, "emp-11", {
      pseudonym: "anon:11",
      anonymiseOrgId: false,
    });
    const job = await leases.openErasure({
      jobId: "job-actor",
      selector: { kind: ErasureKind.Actor, tenantId: TENANT, lookupHash: rewrite[0].lookupHash },
      options: "{}",
      actor: { sealedActorId: K2.seal("emp-11", "job-actor"), rewrites: rewrite },
    });
    const sealed = await rawRows(
      database.url(),
      "SELECT sealed_actor_id FROM agboss_erasure_jobs WHERE job_id = 'job-actor'",
    );
    expect(sealed[0]?.sealed_actor_id).not.toBeNull();

    expect(await leases.finishErasure(job, "{}")).toBe(true);
    const owner = await leases.openErasure({
      jobId: "job-owner",
      selector: { kind: ErasureKind.Owner, tenantId: TENANT, ownerId: "o-1" },
      options: "{}",
    });
    const cancelled = await leases.cancelErasure(owner.jobId);

    expect(cancelled.kind).toBe("cancelled");
    expect(await leases.cancelErasure(owner.jobId)).toMatchObject({ kind: "cancelled" });
    expect(
      await rawRows(
        database.url(),
        "SELECT job_id, status, sealed_actor_id FROM agboss_erasure_jobs ORDER BY job_id",
      ),
    ).toEqual([
      { job_id: "job-actor", status: ErasureStatus.Completed, sealed_actor_id: null },
      { job_id: "job-owner", status: ErasureStatus.Cancelled, sealed_actor_id: null },
    ]);
    expect(await rawRows(database.url(), "SELECT job_id FROM agboss_erasure_blocks")).toEqual([]);
  });
});
