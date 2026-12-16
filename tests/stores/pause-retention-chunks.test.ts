import { PauseResolution } from "@agboss/core";
import { describe, expect, it } from "vitest";
import { testDatabase } from "../support/database.js";
import { deleteClosedBefore } from "../../src/stores/paused/pause-retention.js";
import { MID, RECIPIENTS, connectionTo, instanceOn, pauseOf, rowsOn } from "./pause-fixtures.js";
import { blockedBefore, finish, openTransaction } from "./pause-locks.js";
import { recordingPool, rowsAnswer, type Sent } from "./pause-recording.js";
import type { MySqlPool } from "../../src/connection/pool.js";
import type { Session } from "../../src/connection/session.js";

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
  it("locks 450 candidates one by one by their primary key, then decides them in chunks of 200, 200 and 50", async () => {
    const sent: Sent[] = [];
    const pool = recordingPool(connectionTo(database.url()).pool, sent, (sql) =>
      sql.includes(CANDIDATES) && !sql.includes("(tenant_id")
        ? rowsAnswer(candidates(450))
        : undefined,
    );

    await deleteClosedBefore(pool, CUTOFF);

    const locks = sent.filter(({ sql }) => sql.includes("FOR UPDATE"));
    expect(locks.map(({ values }) => values)).toEqual(
      candidates(450).map((key) => [key.tenant_id, key.pause_id]),
    );
    // one statement text, every candidate by its whole key: never a list a plan may answer by a scan
    expect(new Set(locks.map(({ sql }) => sql)).size).toBe(1);
    expect(locks[0]?.sql).toContain("WHERE p.tenant_id = ? AND p.pause_id = ? FOR UPDATE");
    const keysOf = (sql: string): number => sql.split("(?, ?)").length - 1;
    const decided = sent.filter(({ sql }) => sql.includes("(tenant_id, pause_id) IN"));
    expect(decided.map(({ sql }) => keysOf(sql))).toEqual([200, 200, 50]);
    expect(decided[1]?.values.slice(0, 2)).toEqual(["chunks", "p-200"]);
    // every candidate locked before anything is decided on one
    const lastLock = sent.findLastIndex(({ sql }) => sql.includes("FOR UPDATE"));
    const firstDecision = sent.findIndex(({ sql }) => sql.includes("(tenant_id, pause_id) IN"));
    expect(lastLock).toBeLessThan(firstDecision);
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

/** `count` pauses of `status` (`resolved_at` `resolvedAt`), ids `<prefix>000`…, inserted by one statement. */
async function seeded(
  prefix: string,
  count: number,
  status: string,
  resolvedAt: number | null,
): Promise<void> {
  await rowsOn(
    database.url(),
    `INSERT INTO agboss_pauses (tenant_id, pause_id, step_key, root_execution_id, status, resolved_at,
       record, asked_at, actor_ids)
     WITH RECURSIVE n (i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
     SELECT 'default', CONCAT(?, LPAD(i, 3, '0')), CONCAT('step-', ?, i), 'run-1', ?, ?, '{}', 0, '[]'
     FROM n`,
    [count - 1, prefix, prefix, status, resolvedAt],
  );
}

/**
 * `pool` whose retention transaction waits one second at most for a row lock (set on its session, in the
 * test): a lock wait the retention must not have fails it at once with ER_LOCK_WAIT_TIMEOUT (1205).
 */
function impatient(pool: MySqlPool): MySqlPool {
  return new Proxy(pool, {
    get(target, property) {
      if (property === "inLongTransaction")
        return <T>(work: (session: Session) => Promise<T>): Promise<T> =>
          target.inLongTransaction(async (session) => {
            await session.run("SET SESSION innodb_lock_wait_timeout = 1");
            return work(session);
          });
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === "function" ? (value.bind(target) as unknown) : value;
    },
  });
}

describe("the retention's lock over a full chunk", () => {
  it("locks its 200 candidates among 231 pauses without waiting for a pending one another session holds", async () => {
    await rowsOn(database.url(), "DELETE FROM agboss_pause_notices");
    await rowsOn(database.url(), "DELETE FROM agboss_pauses");
    await seeded("closed-", 200, "cancelled", Date.parse("2026-01-05T09:00:00.000Z"));
    await seeded("open-", 30, "pending", null);
    // a pending pause next to a candidate in key order, with a live mailbox: the row after a candidate's mailboxes
    await seeded("closed-100-open-", 1, "pending", null);
    await rowsOn(
      database.url(),
      `INSERT INTO agboss_pause_notices (tenant_id, pause_id, recipient, notices, delivered, attempts,
         next_attempt_at, head_written_at, is_dead, actor_ids)
       VALUES ('default', 'closed-100-open-000', 'listener:audit-listener', '[{"seq":1}]', 0, 0, 1, 1, 0, '[]')`,
    );
    // the statistics a settled table has: the plan of a list of 200 keys over it is the one a server picks
    await rowsOn(database.url(), "ANALYZE TABLE agboss_pauses");
    const holder = await openTransaction(database.url());
    await holder.connection.query(
      "SELECT 1 FROM agboss_pauses WHERE pause_id IN ('open-015', 'closed-100-open-000') FOR UPDATE",
    );
    await holder.connection.query(
      "SELECT 1 FROM agboss_pause_notices WHERE pause_id = 'closed-100-open-000' FOR UPDATE",
    );

    try {
      await deleteClosedBefore(impatient(connectionTo(database.url()).pool), CUTOFF);
    } finally {
      await finish(holder, "ROLLBACK");
    }

    const left = await rowsOn(
      database.url(),
      "SELECT status, COUNT(*) AS n FROM agboss_pauses GROUP BY status",
    );
    expect(left).toEqual([{ status: "pending", n: 31 }]);
    expect(await rowsOn(database.url(), "SELECT pause_id FROM agboss_pause_notices")).toEqual([
      { pause_id: "closed-100-open-000" },
    ]);
  });
});
