import { DataKey, ErasureAction, ErasureKind, type DataMap } from "@agboss/core";
import { beforeEach, describe, expect, it } from "vitest";
import { A2A_TASK_DATA_MAP } from "../../src/stores/data-maps/service-maps.js";
import { erasedByMap } from "../../src/stores/erasure/erase-by-map.js";
import { testDatabase } from "../support/database.js";
import { connectionTo, lockWaitSeen } from "../support/history-stores.js";
import { rowsOn } from "../stores/pause-fixtures.js";
import { finish, openTransaction } from "../stores/pause-locks.js";
import { impatient } from "../stores/impatient-pool.js";

/**
 * An erasure by the data maps (agbossjs/mysql#3) locks only the rows of its scope: a thread's tasks and, through them,
 * their messages, erased beside another thread's whose rows — next to the erased ones in key order — another session
 * holds, never wait for them; and every row of the scope goes. On MySQL 8.4 a `DELETE` by the scope's keys is answered
 * by a scan of the table once its rows are a large share of it, and a child's selection through its parent reads the
 * parent's rows under a shared lock. A row the scope no longer selects once its writer commits is left, as a single
 * `DELETE` that waited for it would leave it.
 */
const database = testDatabase();
const SIZES = [
  { erased: 200, kept: 30 },
  { erased: 30, kept: 200 },
];
const THREAD = { kind: ErasureKind.Thread, tenantId: "t", threadId: "th-a" } as const;

/** `count` tasks `task-<i><suffix>` of `thread`, each with its message `m-<i><suffix>`. */
async function tasks(thread: string, count: number, suffix: string): Promise<void> {
  await rowsOn(
    database.url(),
    `INSERT INTO agboss_a2a_tasks (tenant_id, task_id, owner_id, context_id, skill, state, status, version,
       accepted_at, status_at, endpoint)
     WITH RECURSIVE n (i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ${String(count - 1)})
     SELECT 't', CONCAT('task-', LPAD(i, 4, '0'), ?), 'o', ?, 's', 'working', '{}', 1, 0, 0, 'ep' FROM n`,
    [suffix, thread],
  );
  await rowsOn(
    database.url(),
    `INSERT INTO agboss_a2a_messages (endpoint, tenant_id, owner_id, message_id, request_hash, task_id, saved_at)
     SELECT 'ep', 't', 'o', CONCAT('m-', SUBSTR(task_id, 6)), 'h', task_id, 0 FROM agboss_a2a_tasks
     WHERE context_id = ?`,
    [thread],
  );
}

const countOf = async (sql: string): Promise<number> =>
  Number((await rowsOn(database.url(), sql))[0]?.n);

const erase = () =>
  impatient(connectionTo(database.url()).pool).inLongTransaction((client) =>
    erasedByMap(client, A2A_TASK_DATA_MAP, THREAD),
  );

describe("an erasure beside another thread's rows another session holds", () => {
  beforeEach(async () => {
    await rowsOn(database.url(), "DELETE FROM agboss_a2a_messages");
    await rowsOn(database.url(), "DELETE FROM agboss_a2a_tasks");
  });

  it.each(SIZES)(
    "erases $erased tasks and their messages beside $kept",
    async ({ erased, kept }) => {
      await tasks("th-a", erased, "");
      await tasks("th-b", kept, "-b");
      await rowsOn(database.url(), "ANALYZE TABLE agboss_a2a_tasks, agboss_a2a_messages");
      const holder = await openTransaction(database.url());
      for (const id of ["0000-b", "0005-b"]) {
        await holder.connection.query(
          `SELECT 1 FROM agboss_a2a_tasks WHERE tenant_id = 't' AND task_id = 'task-${id}' FOR UPDATE`,
        );
        await holder.connection.query(
          `SELECT 1 FROM agboss_a2a_messages WHERE tenant_id = 't' AND owner_id = 'o' AND message_id = 'm-${id}' FOR UPDATE`,
        );
      }

      let report: Awaited<ReturnType<typeof erase>>;
      try {
        report = await erase();
      } finally {
        await finish(holder, "ROLLBACK");
      }

      expect(report.erased).toEqual({ agboss_a2a_messages: erased, agboss_a2a_tasks: erased });
      expect(
        await countOf("SELECT COUNT(*) AS n FROM agboss_a2a_tasks WHERE context_id = 'th-a'"),
      ).toBe(0);
      expect(
        await countOf("SELECT COUNT(*) AS n FROM agboss_a2a_messages WHERE task_id NOT LIKE '%-b'"),
      ).toBe(0);
      expect(await countOf("SELECT COUNT(*) AS n FROM agboss_a2a_tasks")).toBe(kept);
      expect(await countOf("SELECT COUNT(*) AS n FROM agboss_a2a_messages")).toBe(kept);
    },
  );

  it("a selected row its writer moves out of the scope is waited for, read again and left", async () => {
    await tasks("th-a", 3, "");
    await rowsOn(database.url(), "DELETE FROM agboss_a2a_messages");
    const writer = await openTransaction(database.url());
    await writer.connection.query(
      "UPDATE agboss_a2a_tasks SET context_id = 'th-z' WHERE tenant_id = 't' AND task_id = 'task-0001'",
    );

    const erasing = connectionTo(database.url()).pool.inLongTransaction((client) =>
      erasedByMap(client, A2A_TASK_DATA_MAP, THREAD),
    );
    await lockWaitSeen(database.url());
    await finish(writer, "COMMIT");
    const report = await erasing;

    expect(report.erased).toEqual({ agboss_a2a_messages: 0, agboss_a2a_tasks: 2 });
    expect(
      await rowsOn(database.url(), "SELECT task_id, context_id FROM agboss_a2a_tasks"),
    ).toEqual([{ task_id: "task-0001", context_id: "th-z" }]);
  });

  it("a child whose parent's writer moves it out of the scope waits for that parent, reads it again and is left", async () => {
    await tasks("th-a", 3, "");
    const writer = await openTransaction(database.url());
    await writer.connection.query(
      "UPDATE agboss_a2a_tasks SET context_id = 'th-z' WHERE tenant_id = 't' AND task_id = 'task-0001'",
    );

    const erasing = connectionTo(database.url()).pool.inLongTransaction((client) =>
      erasedByMap(client, A2A_TASK_DATA_MAP, THREAD),
    );
    await lockWaitSeen(database.url());
    await finish(writer, "COMMIT");
    const report = await erasing;

    expect(report.erased).toEqual({ agboss_a2a_messages: 2, agboss_a2a_tasks: 2 });
    expect(
      await rowsOn(database.url(), "SELECT task_id, context_id FROM agboss_a2a_tasks"),
    ).toEqual([{ task_id: "task-0001", context_id: "th-z" }]);
    expect(await rowsOn(database.url(), "SELECT message_id FROM agboss_a2a_messages")).toEqual([
      { message_id: "m-0001" },
    ]);
  });

  it("a collection whose table has no primary key is refused: its rows could not be erased one by one", async () => {
    await rowsOn(database.url(), "CREATE TABLE t_unkeyed (tenant_id VARCHAR(64) NOT NULL)");
    await rowsOn(database.url(), "INSERT INTO t_unkeyed (tenant_id) VALUES ('t')");
    const map: DataMap = {
      collections: {
        t_unkeyed: {
          erasure: ErasureAction.Delete,
          keys: { [DataKey.Tenant]: "tenant_id" },
          columns: {},
        },
      },
    };

    await expect(
      connectionTo(database.url()).pool.inLongTransaction((client) =>
        erasedByMap(client, map, { kind: ErasureKind.Tenant, tenantId: "t" }),
      ),
    ).rejects.toThrow("t_unkeyed has no primary key: its rows cannot be erased one by one");
    expect(await countOf("SELECT COUNT(*) AS n FROM t_unkeyed")).toBe(1);
  });
});
