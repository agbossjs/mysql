import { ActorKeyring, ExecutionHistoryStatus, ExecutionSteerStatus } from "@agboss/core";
import { describe, expect, it } from "vitest";
import { MySqlExecutionHistoryRepository } from "../../src/stores/mysql-execution-history.repository.js";
import { testDatabase } from "../support/database.js";
import { recordOf } from "../support/history-records.js";
import { rawRows } from "../support/history-stores.js";
import { marksOn } from "../support/mark-stores.js";
import { recordingOf } from "../support/steer-recordings.js";

/**
 * A steered actor and the erasure on MySQL (agbossjs/agboss#1529, #1471): a steer names its actor in
 * two places — the thread's status row it writes and the directive in the execution history — both
 * found by `actor_ids` (`MEMBER OF`, the multi-valued index) and anonymised, also after a save that did
 * not carry the directive; a steer and a merge after the anonymisation write the pseudonym, never the
 * raw id. No raw id is left in any row of the tenant. (The polled actor of
 * `resolveOnPollByTenantIdAndPauseId` is proven by the published erasure contract's poll cases.)
 */
const database = testDatabase();
const TENANT = "steered-actor";
const RAW = "ann@example.com";
const ring = new ActorKeyring({ key: "steered-actor-root-key" });
const request = {
  tenantId: TENANT,
  actorId: RAW,
  keyring: ring,
  rewrite: ring.rewritesOf(TENANT, RAW, { pseudonym: "anon:7", anonymiseOrgId: false })[0],
};

const entryOf = (steerId: string) => ({
  steerId,
  status: ExecutionSteerStatus.Pending,
  actor: { id: RAW },
  createdAt: "2026-12-13T10:00:00.000Z",
});
const steerOf = (steerId: string) => ({
  ...recordingOf(steerId, "thread-1", { owner: "owner-1", tenantId: TENANT }),
  transition: { tenantId: TENANT, threadId: "thread-1", actor: RAW, reason: `steer ${steerId}` },
});

/** The tables of the tenant that still hold the raw id anywhere: in the text or in `actor_ids`. */
const leakedTables = async () =>
  (
    await rawRows(
      database.url(),
      `SELECT 'history' AS t FROM agboss_execution_history
         WHERE tenant_id = '${TENANT}' AND (record LIKE '%${RAW}%' OR '${RAW}' MEMBER OF (actor_ids))
       UNION ALL SELECT 'transitions' FROM agboss_thread_status_transitions
         WHERE tenant_id = '${TENANT}' AND (actor LIKE '%${RAW}%' OR '${RAW}' MEMBER OF (actor_ids))`,
    )
  )
    .map((row) => String(row.t))
    .sort();

describe("steered actors and the erasure", () => {
  it("anonymises the status row and the history directive, kept across a save; a later steer writes the pseudonym", async () => {
    const { leases, records, connection } = marksOn(database);
    const history = new MySqlExecutionHistoryRepository(connection);
    history.bindActorKeyring(ring);
    const tree = { tenantId: TENANT, rootExecutionId: "exec-1" };
    await history.save(
      recordOf("exec-1", { tenantId: TENANT, status: ExecutionHistoryStatus.Running }),
    );
    await leases.recordSteer(tree, steerOf("s-1"));
    await history.recordSteer(TENANT, "exec-1", entryOf("s-1"));
    // the save that ends the execution carries no directive: the row's stay, with their actors' ids
    await history.save(recordOf("exec-1", { tenantId: TENANT }));
    expect(await leakedTables()).toEqual(["history", "transitions"]);

    const scrubbed = {
      ...(await history.anonymiseActor(request)),
      ...(await records.anonymiseActor(request)),
    };

    expect(scrubbed).toMatchObject({
      agboss_execution_history: 1,
      agboss_thread_status_transitions: 1,
    });
    expect(await leakedTables()).toEqual([]);
    expect((await history.findByTenantIdAndExecutionId(TENANT, "exec-1"))?.steers).toEqual([
      { ...entryOf("s-1"), actor: { id: "anon:7" } },
    ]);

    await leases.recordSteer(tree, steerOf("s-2"));
    await history.recordSteer(TENANT, "exec-1", entryOf("s-2"));
    await history.save(recordOf("exec-1", { tenantId: TENANT }));
    expect(await leakedTables()).toEqual([]);
    expect(
      (await history.findByTenantIdAndExecutionId(TENANT, "exec-1"))?.steers?.map(
        (one) => one.actor?.id,
      ),
    ).toEqual(["anon:7", "anon:7"]);
  });
});
