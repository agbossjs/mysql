import { ActorKeyring, StatusTrigger, ThreadStatus } from "@agboss/core";
import { describe, expect, it } from "vitest";
import {
  lockedExclusiveForActors,
  lockedSharedForActors,
} from "../../src/stores/actors/actor-locks.js";
import { anonymisedActor } from "../../src/stores/actors/anonymise.js";
import { TRANSITIONS_ACTORS } from "../../src/stores/actors/actor-tables.js";
import { appendStatus } from "../../src/stores/status-log.js";
import { testDatabase } from "../support/database.js";
import { connectionTo, lockWaitSeen, lockWaits, rawRows } from "../support/history-stores.js";

/**
 * The tenant's actor lock (agbossjs/mysql#3, decision 118): a write holds it shared from its read of the rewrites to its
 * commit; an anonymisation's rewrite takes it exclusive by a NOWAIT try it repeats — never a queued wait — so it is got
 * only once every write in flight has committed, and the drain that follows finds the raw id such a write left.
 */
const database = testDatabase();
const TENANT = "acme";
const ring = new ActorKeyring({ key: "root" });
const at = new Date("2026-01-05T09:00:00.000Z");

/** A promise and the function that settles it: a step of a test held open by the test itself. */
function gate(): { readonly opened: Promise<void>; readonly open: () => void } {
  let open = (): void => undefined;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open };
}

describe("the actor lock", () => {
  it("a shared hold refuses the exclusive try at once (NOWAIT: no lock wait), which is got after the hold ends", async () => {
    const connection = connectionTo(database.url());
    const { pool } = connection;
    const release = gate();
    const held = gate();
    const writer = pool.inTransaction(async (session) => {
      await lockedSharedForActors(session, pool, TENANT);
      held.open();
      await release.opened;
    });
    await held.opened;

    const refused = await pool.inTransaction((session) =>
      lockedExclusiveForActors(session, pool, TENANT, 2),
    );
    const waits = await lockWaits(database.url());
    release.open();
    await writer;
    const got = await pool.inTransaction((session) =>
      lockedExclusiveForActors(session, pool, TENANT, 1),
    );

    expect(refused).toBe(false);
    expect(waits).toBe(0);
    expect(got).toBe(true);
  });

  it("two shared holds never wait for each other; a tenant without a lock row is seeded by either side", async () => {
    const { pool } = connectionTo(database.url());
    const release = gate();
    const held = gate();
    const first = pool.inTransaction(async (session) => {
      await lockedSharedForActors(session, pool, "fresh");
      held.open();
      await release.opened;
    });
    await held.opened;

    await pool.inTransaction((session) => lockedSharedForActors(session, pool, "fresh"));
    release.open();
    await first;
    const exclusive = await pool.inTransaction((session) =>
      lockedExclusiveForActors(session, pool, "seeded-by-the-try", 1),
    );

    expect(exclusive).toBe(true);
    expect(
      await rawRows(
        database.url(),
        "SELECT tenant_id FROM agboss_actor_locks WHERE tenant_id IN ('fresh', 'seeded-by-the-try') ORDER BY tenant_id",
      ),
    ).toEqual([{ tenant_id: "fresh" }, { tenant_id: "seeded-by-the-try" }]);
  });

  it("a write in flight when the anonymisation starts: its raw id is committed first, then drained — none is left", async () => {
    const connection = connectionTo(database.url());
    connection.pool.actors.keyring = ring;
    const { pool } = connection;
    const release = gate();
    const read = gate();
    // the writer reads the rewrites (none yet) under the shared lock and holds its transaction open
    const writer = pool.inTransaction(async (session) => {
      await appendStatus(
        session,
        {
          tenantId: TENANT,
          threadId: "th-1",
          toStatus: ThreadStatus.Paused,
          trigger: StatusTrigger.Pause,
          actor: "emp-7",
        },
        at,
      );
      read.open();
      await release.opened;
    });
    await read.opened;

    const anonymising = anonymisedActor(pool, [TRANSITIONS_ACTORS], {
      tenantId: TENANT,
      actorId: "emp-7",
      keyring: ring,
      rewrite: ring.rewritesOf(TENANT, "emp-7", { pseudonym: "anon:7", anonymiseOrgId: false })[0],
    });
    // the try is refused while the writer holds the lock: no rewrite is recorded before the writer ends
    const before = await rawRows(database.url(), "SELECT COUNT(*) AS n FROM agboss_actor_rewrites");
    release.open();
    await writer;
    const counts = await anonymising;

    expect(Number(before[0]?.n)).toBe(0);
    expect(counts).toEqual({ agboss_thread_status_transitions: 1 });
    expect(
      await rawRows(
        database.url(),
        "SELECT actor, actor_ids FROM agboss_thread_status_transitions",
      ),
    ).toEqual([{ actor: "anon:7", actor_ids: ["anon:7"] }]);
  });

  it("a batch's rows are locked FOR UPDATE: a writer holding a row makes the batch wait for its commit", async () => {
    const connection = connectionTo(database.url());
    const { pool } = connection;
    await pool.inTransaction((session) =>
      appendStatus(
        session,
        {
          tenantId: "t2",
          threadId: "th-2",
          toStatus: ThreadStatus.Paused,
          trigger: StatusTrigger.Pause,
          actor: "emp-8",
        },
        at,
      ),
    );
    const release = gate();
    const held = gate();
    const holder = pool.inTransaction(async (session) => {
      await session.run(
        "SELECT seq FROM agboss_thread_status_transitions WHERE tenant_id = 't2' FOR UPDATE",
      );
      held.open();
      await release.opened;
    });
    await held.opened;

    const anonymising = anonymisedActor(pool, [TRANSITIONS_ACTORS], {
      tenantId: "t2",
      actorId: "emp-8",
      keyring: ring,
      rewrite: ring.rewritesOf("t2", "emp-8", { pseudonym: "anon:8", anonymiseOrgId: false })[0],
    });
    await lockWaitSeen(database.url());
    release.open();
    await holder;

    expect(await anonymising).toEqual({ agboss_thread_status_transitions: 1 });
  });
});
