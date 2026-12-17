import { describe, expect, it } from "vitest";
import { MySqlA2ADirectMessageRepository } from "../../src/stores/mysql-a2a-direct-message.repository.js";
import { testDatabase } from "../support/database.js";
import { connectionTo, rowsOn } from "./pause-fixtures.js";
import { finish, openTransaction } from "./pause-locks.js";
import { impatientConnection } from "./impatient-pool.js";

/**
 * The direct messages' sweep (`deleteExpired`, agbossjs/agboss#860) locks and removes only the rows it
 * names: a full page of the core's sweep (100 messages) over an endpoint with messages in flight, the
 * claims of those and a task's message held by another session, never waited for. On MySQL 8.4 a
 * range read (`endpoint = ? AND completed_at < ?`) locks the row past its range, and a list of a
 * hundred keys over a table of a few hundred rows is answered by a scan of the whole table.
 */
const database = testDatabase();
const CUTOFF = new Date(5000);
/** The core's page (`a2aDirectMessageExpiryOf`'s `PAGE`). */
const PAGE = 100;

const DIRECT = `INSERT INTO agboss_a2a_direct_messages (endpoint, tenant_id, owner_id, message_id, request_hash, skill,
  context_id, state, attempt_id, calls_model, created_at, started_at, expires_at, reply, completed_at)`;

/** `count` direct messages `<prefix>0000`…, completed at `1000 + i` (in flight when `completed` is false). */
const directMessages = (prefix: string, count: number, completed: boolean): Promise<unknown> =>
  rowsOn(
    database.url(),
    `${DIRECT} WITH RECURSIVE n (i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
     SELECT 'ep', 't', 'o', CONCAT(?, LPAD(i, 4, '0')), 'h', 's', 'c', IF(?, 'completed', 'in-flight'), 'a', 0, 0, 0,
       99999, IF(?, '{}', NULL), IF(?, 1000 + i, NULL) FROM n`,
    [count - 1, prefix, completed, completed, completed],
  );

/** A claim (`task_id` `''`) or a task's message, saved at `savedAt`. */
const message = (id: string, taskId: string, savedAt: number): Promise<unknown> =>
  rowsOn(
    database.url(),
    `INSERT INTO agboss_a2a_messages (endpoint, tenant_id, owner_id, message_id, request_hash, task_id, saved_at)
     VALUES ('ep', 't', 'o', ?, 'h', ?, ?)`,
    [id, taskId, savedAt],
  );

/** The rows not swept, held by another session: in flight, completed after the cutoff, a task's message. */
async function heldNeighbours(): Promise<Awaited<ReturnType<typeof openTransaction>>> {
  await directMessages("n-", 30, false);
  await rowsOn(
    database.url(),
    `${DIRECT} VALUES ('ep', 't', 'o', 'm-0050-x', 'h', 's', 'c', 'in-flight', 'a', 0, 0, 0, 99999, NULL, NULL),
       ('ep', 't', 'o', 'm-0060-x', 'h', 's', 'c', 'completed', 'a', 0, 0, 0, 99999, '{}', 9000)`,
  );
  await rowsOn(
    database.url(),
    `INSERT INTO agboss_a2a_messages (endpoint, tenant_id, owner_id, message_id, request_hash, task_id, saved_at)
     SELECT endpoint, tenant_id, owner_id, message_id, 'h', '', 500 FROM agboss_a2a_direct_messages`,
  );
  await message("m-0050-y", "task-1", 300);
  // the statistics a settled table has: the plans are the ones a server picks
  await rowsOn(database.url(), "ANALYZE TABLE agboss_a2a_direct_messages, agboss_a2a_messages");
  const holder = await openTransaction(database.url());
  const held = "('m-0050-x', 'm-0060-x', 'n-0015')";
  await holder.connection.query(
    `SELECT 1 FROM agboss_a2a_direct_messages WHERE message_id IN ${held} FOR UPDATE`,
  );
  await holder.connection.query(
    `SELECT 1 FROM agboss_a2a_messages WHERE message_id IN ${held} OR message_id = 'm-0050-y' FOR UPDATE`,
  );
  return holder;
}

const idsOf = async (table: string): Promise<readonly unknown[]> =>
  (await rowsOn(database.url(), `SELECT message_id FROM ${table} ORDER BY message_id`)).map(
    (row) => row.message_id,
  );

const KEPT = [
  "m-0050-x",
  "m-0060-x",
  ...Array.from({ length: 30 }, (_u, i) => `n-${String(i).padStart(4, "0")}`),
];

describe("the direct messages' sweep over a full page", () => {
  it("removes 100 completed messages and their claims without waiting for the rows in flight another session holds", async () => {
    await rowsOn(database.url(), "DELETE FROM agboss_a2a_direct_messages");
    await rowsOn(database.url(), "DELETE FROM agboss_a2a_messages");
    await directMessages("m-", PAGE, true);
    const holder = await heldNeighbours();
    const store = new MySqlA2ADirectMessageRepository(
      impatientConnection(connectionTo(database.url())),
    );

    let removed: number;
    try {
      removed = await store.deleteExpired(new Map([["ep", CUTOFF]]), PAGE);
    } finally {
      await finish(holder, "ROLLBACK");
    }

    expect(removed).toBe(PAGE);
    expect(await idsOf("agboss_a2a_direct_messages")).toEqual(KEPT.toSorted());
    expect(await idsOf("agboss_a2a_messages")).toEqual([...KEPT, "m-0050-y"].toSorted());
  });

  it("frees 100 claims left without a row without waiting for the claims another session holds", async () => {
    await rowsOn(database.url(), "DELETE FROM agboss_a2a_direct_messages");
    await rowsOn(database.url(), "DELETE FROM agboss_a2a_messages");
    for (let index = 0; index < PAGE; index += 1)
      await message(`m-${String(index).padStart(4, "0")}`, "", 400);
    const holder = await heldNeighbours();
    const store = new MySqlA2ADirectMessageRepository(
      impatientConnection(connectionTo(database.url())),
    );

    let removed: number;
    try {
      removed = await store.deleteExpired(new Map([["ep", CUTOFF]]), PAGE);
    } finally {
      await finish(holder, "ROLLBACK");
    }

    expect(removed).toBe(0);
    expect(await idsOf("agboss_a2a_direct_messages")).toEqual(KEPT.toSorted());
    expect(await idsOf("agboss_a2a_messages")).toEqual([...KEPT, "m-0050-y"].toSorted());
  });
});
