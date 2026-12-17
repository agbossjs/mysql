import { A2ATaskState } from "@agboss/core/stores";
import { beforeEach, describe, expect, it } from "vitest";
import { MySqlA2ATaskRepository } from "../../src/stores/mysql-a2a-task.repository.js";
import { testDatabase } from "../support/database.js";
import { connectionTo, rowsOn } from "./pause-fixtures.js";
import { finish, openTransaction, type Holder } from "./pause-locks.js";
import { impatientConnection } from "./impatient-pool.js";

/**
 * The A2A tasks' recovery sweep (`deleteExpired`, #807, #960) locks and removes only the rows it names: the
 * endpoint's finished tasks and their messages, then the messages whose task is gone, beside tasks in flight whose
 * rows another session holds — each next to a swept one in key order — never waited for. On MySQL 8.4 a `DELETE` by
 * the endpoint's range, joined to the tasks or with a `NOT EXISTS` over them, is answered by a scan of the table once
 * the swept rows are a large share of it, and the rows its join or subquery reads are locked too.
 */
const database = testDatabase();
const CUTOFF = new Date(5000);
const SIZES = [
  { swept: 200, live: 30 },
  { swept: 30, live: 200 },
];

const ids = (prefix: string, count: number, suffix: string): string =>
  `WITH RECURSIVE n (i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ${String(count - 1)})
   SELECT CONCAT('${prefix}', LPAD(i, 4, '0'), '${suffix}') AS id FROM n`;

/** `count` tasks `task-<i><suffix>` of the endpoint in `state`, changed at 1000, each with its message `m-<i><suffix>`. */
async function tasks(count: number, suffix: string, state: string): Promise<void> {
  await rowsOn(
    database.url(),
    `INSERT INTO agboss_a2a_tasks (tenant_id, task_id, owner_id, context_id, skill, state, status, version,
       accepted_at, status_at, endpoint)
     SELECT 't', id, 'o', 'c', 's', ?, '{}', 1, 0, 1000, 'ep' FROM (${ids("task-", count, suffix)}) AS n`,
    [state],
  );
  await messagesOf(count, suffix, "task-");
}

/** `count` messages `m-<i><suffix>` of the tasks `<taskPrefix><i><suffix>`, saved at 1000. */
const messagesOf = (count: number, suffix: string, taskPrefix: string): Promise<unknown> =>
  rowsOn(
    database.url(),
    `INSERT INTO agboss_a2a_messages (endpoint, tenant_id, owner_id, message_id, request_hash, task_id, saved_at)
     SELECT 'ep', 't', 'o', CONCAT('m-', SUBSTR(id, 6)), 'h', CONCAT(?, SUBSTR(id, 6)), 1000
     FROM (${ids("task-", count, suffix)}) AS n`,
    [taskPrefix],
  );

/** The live task `task-0005-live` and its message, held by another session: each next to a swept row in key order. */
async function heldLive(): Promise<Holder> {
  await rowsOn(database.url(), "ANALYZE TABLE agboss_a2a_tasks, agboss_a2a_messages");
  const holder = await openTransaction(database.url());
  await holder.connection.query(
    "SELECT 1 FROM agboss_a2a_tasks WHERE tenant_id = 't' AND task_id = 'task-0005-live' FOR UPDATE",
  );
  await holder.connection.query(
    "SELECT 1 FROM agboss_a2a_messages WHERE tenant_id = 't' AND owner_id = 'o' AND message_id = 'm-0005-live' FOR UPDATE",
  );
  return holder;
}

async function swept(): Promise<number> {
  const store = new MySqlA2ATaskRepository(impatientConnection(connectionTo(database.url())));
  const holder = await heldLive();
  try {
    return await store.deleteExpired(new Map([["ep", CUTOFF]]));
  } finally {
    await finish(holder, "ROLLBACK");
  }
}

const countOf = async (table: string, where: string): Promise<number> =>
  Number((await rowsOn(database.url(), `SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`))[0]?.n);

describe("the A2A tasks' sweep beside tasks in flight another session holds", () => {
  beforeEach(async () => {
    await rowsOn(database.url(), "DELETE FROM agboss_a2a_messages");
    await rowsOn(database.url(), "DELETE FROM agboss_a2a_tasks");
  });

  it.each(SIZES)(
    "removes $swept finished tasks and their messages beside $live in flight",
    async ({ swept: count, live }) => {
      await tasks(count, "", A2ATaskState.Completed);
      await tasks(live, "-live", A2ATaskState.Working);

      expect(await swept()).toBe(count);

      expect(await countOf("agboss_a2a_tasks", "1 = 1")).toBe(live);
      expect(await countOf("agboss_a2a_tasks", "task_id LIKE '%-live'")).toBe(live);
      expect(await countOf("agboss_a2a_messages", "1 = 1")).toBe(live);
      expect(await countOf("agboss_a2a_messages", "task_id LIKE '%-live'")).toBe(live);
    },
  );

  it.each(SIZES)(
    "removes $swept messages whose task is gone beside $live tasks in flight",
    async ({ swept: count, live }) => {
      await tasks(live, "-live", A2ATaskState.Working);
      await messagesOf(count, "", "gone-");

      expect(await swept()).toBe(0);

      expect(await countOf("agboss_a2a_tasks", "task_id LIKE '%-live'")).toBe(live);
      expect(await countOf("agboss_a2a_messages", "1 = 1")).toBe(live);
      expect(await countOf("agboss_a2a_messages", "task_id LIKE '%-live'")).toBe(live);
    },
  );
});
