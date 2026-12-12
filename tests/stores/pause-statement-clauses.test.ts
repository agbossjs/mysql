import { PauseResolution } from "@agboss/core";
import { VirtualClock } from "@agboss/core/testing";
import { describe, expect, it } from "vitest";
import type { Session } from "../../src/connection/session.js";
import { MySqlPausedExecutionRepository } from "../../src/stores/mysql-paused-execution.repository.js";
import { testDatabase } from "../support/database.js";
import { blockedBefore, finish, openTransaction } from "./pause-locks.js";
import {
  APPROVED,
  LATER,
  MID,
  NINE,
  RECIPIENTS,
  connectionTo,
  expiringPauseOf,
  instanceOn,
  pauseOf,
  rowsOn,
  seenNowOf,
} from "./pause-fixtures.js";

/**
 * Each clause of the pauses' statements a test proves (agbossjs/agboss#1302): dropping it from the
 * statement, one at a time, fails one of these.
 */
const database = testDatabase();
const store = (): ReturnType<typeof instanceOn> => instanceOn(database.url());
const LISTENER_ONLY = { listeners: ["audit-listener"] };

const empty = async (): Promise<void> => {
  await rowsOn(database.url(), "DELETE FROM agboss_pause_notices");
  await rowsOn(database.url(), "DELETE FROM agboss_pauses");
};

const idsOfPauses = async (): Promise<string[]> =>
  (
    await rowsOn(
      database.url(),
      "SELECT CONCAT(tenant_id, '/', pause_id) AS id FROM agboss_pauses ORDER BY 1",
    )
  ).map((row) => String(row.id));

/** A pause cancelled at `at` (nine): closed, its mailboxes none. */
async function closed(id: string, tenantId = "default", at = NINE): Promise<void> {
  await store().findOrCreateByStepKey({ ...pauseOf(id), tenantId });
  await store().cancelByTenantIdAndPauseId(
    tenantId,
    id,
    PauseResolution.Cancelled,
    at,
    LISTENER_ONLY,
  );
}

const mailboxesStored = async (): Promise<string[]> =>
  (
    await rowsOn(
      database.url(),
      "SELECT CONCAT(tenant_id, '/', pause_id) AS id FROM agboss_pause_notices ORDER BY 1",
    )
  ).map((row) => String(row.id));

describe("the retention's removal of closed pauses", () => {
  it("waits for a transaction that holds a candidate, then reads its mailboxes: a notice just written keeps the pause", async () => {
    await empty();
    await closed("victim");
    const writer = await openTransaction(database.url());
    await writer.connection.query(
      "SELECT 1 FROM agboss_pauses WHERE pause_id = 'victim' FOR UPDATE",
    );
    await writer.connection.query(
      `INSERT INTO agboss_pause_notices (tenant_id, pause_id, recipient, notices, delivered,
         attempts, next_attempt_at, head_written_at, is_dead, actor_ids)
       VALUES ('default', 'victim', 'listener:audit-listener',
         '[{"seq":1,"kind":"opened","writtenAt":"2026-01-05T09:00:00.000Z"}]', 0, 0, 1, 1, 0, '["listener:audit-listener"]')`,
    );

    const removing = store().deleteByResolvedAtBefore(LATER);
    const isBlocked = await blockedBefore(database.url(), writer.id, removing);
    await finish(writer, "COMMIT");
    await removing;

    expect(isBlocked).toBe(true);
    expect(await idsOfPauses()).toEqual(["default/victim"]);
  });

  it("locks the pauses it may remove only: one resolved and not yet taken is not waited for", async () => {
    await empty();
    await store().findOrCreateByStepKey(pauseOf("resolved"));
    await store().resolveByTenantIdAndPauseId("default", "resolved", APPROVED, MID, RECIPIENTS);
    const holder = await openTransaction(database.url());
    await holder.connection.query(
      "SELECT 1 FROM agboss_pauses WHERE pause_id = 'resolved' FOR UPDATE",
    );

    const removing = store().deleteByResolvedAtBefore(LATER);
    const isBlocked = await blockedBefore(database.url(), holder.id, removing);
    await finish(holder, "ROLLBACK");
    await removing;

    expect(isBlocked).toBe(false);
    expect(await idsOfPauses()).toEqual(["default/resolved"]);
  });

  it("keeps a pause for its own live mailbox only: another pause's or another tenant's does not", async () => {
    await empty();
    await closed("victim");
    await closed("victim", "tenant-b");
    await closed("busy");
    // a live mailbox: the open pause of tenant-b and `busy` were told of their cancellation
    await store().findOrCreateByStepKey({ ...pauseOf("victim"), tenantId: "tenant-b" });
    await store().markSentByTenantIdAndPauseId("tenant-b", "victim", LISTENER_ONLY);
    await store().markSentByTenantIdAndPauseId("default", "busy", LISTENER_ONLY);
    await rowsOn(
      database.url(),
      "DELETE FROM agboss_pause_notices WHERE pause_id = 'victim' AND tenant_id = 'default'",
    );

    await store().deleteByResolvedAtBefore(LATER);

    expect(await idsOfPauses()).toEqual(["default/busy", "tenant-b/victim"]);
    // and only the mailboxes of the pauses it removed
    expect(await mailboxesStored()).toEqual(["default/busy", "tenant-b/victim"]);
  });

  it("locks the pauses resolved before its cutoff only: a recent one is not waited for", async () => {
    await empty();
    await closed("old");
    await closed("recent", "default", MID);
    const holder = await openTransaction(database.url());
    await holder.connection.query(
      "SELECT 1 FROM agboss_pauses WHERE pause_id = 'recent' FOR UPDATE",
    );

    const removing = store().deleteByResolvedAtBefore(new Date("2026-01-05T09:30:00.000Z"));
    const isBlocked = await blockedBefore(database.url(), holder.id, removing);
    await finish(holder, "ROLLBACK");
    await removing;

    expect(isBlocked).toBe(false);
    expect(await idsOfPauses()).toEqual(["default/recent"]);
  });

  it("removes the pauses it locked only: one closed after the lock is left to the next run", async () => {
    await empty();
    await closed("locked");
    await store().findOrCreateByStepKey(pauseOf("late"));
    const connection = connectionTo(database.url());
    const retention = new MySqlPausedExecutionRepository(connection, new VirtualClock());
    const state = { isClosed: false };
    const inLong = connection.pool.inLongTransaction.bind(connection.pool);
    // the pause closes between the retention's lock and its removal
    Reflect.defineProperty(connection.pool, "inLongTransaction", {
      configurable: true,
      value: <TResult>(work: (session: Session) => Promise<TResult>): Promise<TResult> =>
        inLong((session) =>
          work(
            new Proxy(session, {
              get: (target, name) => {
                if (name !== "run") return Reflect.get(target, name) as unknown;
                return async (sql: string, parameters?: readonly unknown[]): Promise<unknown> => {
                  const answer = await target.run(sql, parameters);
                  if (sql.includes("FOR UPDATE") && !state.isClosed) {
                    state.isClosed = true;
                    await store().cancelByTenantIdAndPauseId(
                      "default",
                      "late",
                      PauseResolution.Cancelled,
                      NINE,
                      LISTENER_ONLY,
                    );
                  }
                  return answer;
                };
              },
            }),
          ),
        ),
    });

    await retention.deleteByResolvedAtBefore(LATER);

    expect(await idsOfPauses()).toEqual(["default/late"]);
  });

  it("keeps a reassigned pause for its replacement of its own tenant only", async () => {
    await empty();
    await store().findOrCreateByStepKey(expiringPauseOf("old"));
    await store().reassignByTenantIdAndPauseId(
      "default",
      "old",
      { pauseId: "new", assignees: ["bob"], seen: await seenNowOf(store(), "default", "old") },
      NINE,
      RECIPIENTS,
    );
    // the replacement is gone from its tenant; a pause of that name lives in another one
    await rowsOn(database.url(), "DELETE FROM agboss_pauses WHERE pause_id = 'new'");
    await store().findOrCreateByStepKey({ ...pauseOf("new"), tenantId: "tenant-b" });

    await store().deleteByResolvedAtBefore(LATER);

    expect(await idsOfPauses()).toEqual(["tenant-b/new"]);
  });
});
