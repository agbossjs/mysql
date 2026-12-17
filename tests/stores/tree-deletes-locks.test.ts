import { VirtualClock } from "@agboss/core/testing";
import { describe, expect, it } from "vitest";
import { MySqlCheckpointSaver } from "../../src/stores/mysql-checkpoint-saver.js";
import { MySqlChildExecutionQueueRepository } from "../../src/stores/mysql-child-execution-queue.repository.js";
import { MySqlExecutionTreeRepository } from "../../src/stores/mysql-execution-tree.repository.js";
import { TestApplicationContext } from "../support/application-context.js";
import { testDatabase } from "../support/database.js";
import { connectionTo, rowsOn } from "./pause-fixtures.js";
import { finish, openTransaction } from "./pause-locks.js";
import { impatientConnection } from "./impatient-pool.js";

/**
 * The deletes of a tree's rows (agbossjs/mysql#4) — its checkpoints and pending writes, its queued children, its keys —
 * lock only the tree's own rows: beside another tree whose rows, next to the deleted ones in key order, another session
 * holds, they never wait. On MySQL 8.4 a `DELETE` by the tenant and the tree is answered by a walk of the tenant's whole
 * primary key, or by a scan of the table once the tree's rows outnumber the table's estimate (as a removal that rolled
 * back leaves it).
 */
const database = testDatabase();
const SIZES = [
  { doomed: 200, kept: 30 },
  { doomed: 30, kept: 200 },
];

const n = (count: number): string =>
  `WITH RECURSIVE n (i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ${String(count - 1)})`;

/**
 * The table's statistics as a removal of the doomed tree that rolled back leaves them: taken once (`ANALYZE`), never
 * recalculated behind the test (`STATS_AUTO_RECALC = 0`), the deleted rows counted off and not back.
 */
async function afterRolledBackRemoval(table: string, doomed: string): Promise<void> {
  const session = await openTransaction(database.url());
  await session.connection.query(`ALTER TABLE ${table} STATS_AUTO_RECALC = 0`);
  await session.connection.query(`ANALYZE TABLE ${table}`);
  await session.connection.query("START TRANSACTION");
  await session.connection.query(`DELETE FROM ${table} WHERE ${doomed}`);
  await finish(session, "ROLLBACK");
}

/** Runs `work` while another session holds the rows `holds` lock, each by its whole key. */
async function whileHeld<T>(holds: readonly string[], work: () => Promise<T>): Promise<T> {
  const holder = await openTransaction(database.url());
  try {
    for (const statement of holds) await holder.connection.query(statement);
    return await work();
  } finally {
    await finish(holder, "ROLLBACK");
  }
}

const countOf = async (sql: string): Promise<number> =>
  Number((await rowsOn(database.url(), sql))[0]?.n);

/** `count` checkpoints `cp-<i>` of the thread `root` (its root too), each with one pending write. */
async function checkpoints(root: string, count: number): Promise<void> {
  await rowsOn(
    database.url(),
    `INSERT INTO agboss_checkpoints (tenant_id, root_execution_id, thread_id, checkpoint_ns, checkpoint_id,
       checkpoint_type, checkpoint, metadata_type, metadata, step)
     ${n(count)} SELECT 't', ?, ?, '', CONCAT('cp-', LPAD(i, 4, '0')), 'json', 'x', 'json', 'x', i FROM n`,
    [root, root],
  );
  await rowsOn(
    database.url(),
    `INSERT INTO agboss_checkpoint_writes (tenant_id, root_execution_id, thread_id, checkpoint_ns, checkpoint_id,
       task_id, idx, channel, value_type, value)
     SELECT tenant_id, root_execution_id, thread_id, checkpoint_ns, checkpoint_id, 'task', 0, 'c', 'json', 'x'
     FROM agboss_checkpoints WHERE root_execution_id = ?`,
    [root],
  );
}

const heldCheckpoint = (table: string, id: string): string =>
  `SELECT 1 FROM ${table} WHERE tenant_id = 't' AND thread_hash = UNHEX(SHA2('run-b', 256)) AND ns_hash = UNHEX(SHA2('', 256))
     AND checkpoint_id = '${id}' FOR UPDATE`;

describe("a tree's deletes beside another tree another session holds", () => {
  it.each(SIZES)(
    "deleteThread removes $doomed checkpoints beside $kept",
    async ({ doomed, kept }) => {
      await rowsOn(database.url(), "DELETE FROM agboss_checkpoint_writes");
      await rowsOn(database.url(), "DELETE FROM agboss_checkpoints");
      await checkpoints("run-a", doomed);
      await checkpoints("run-b", kept);
      for (const table of ["agboss_checkpoint_writes", "agboss_checkpoints"])
        await afterRolledBackRemoval(table, "root_execution_id = 'run-a'");
      const saver = new MySqlCheckpointSaver(impatientConnection(connectionTo(database.url())));

      await whileHeld(
        ["agboss_checkpoint_writes", "agboss_checkpoints"].flatMap((table) => [
          heldCheckpoint(table, "cp-0000"),
          heldCheckpoint(table, "cp-0005"),
        ]),
        () => saver.deleteThread("run-a", "t"),
      );

      for (const table of ["agboss_checkpoint_writes", "agboss_checkpoints"]) {
        expect(
          await countOf(`SELECT COUNT(*) AS n FROM ${table} WHERE root_execution_id = 'run-a'`),
        ).toBe(0);
        expect(
          await countOf(`SELECT COUNT(*) AS n FROM ${table} WHERE root_execution_id = 'run-b'`),
        ).toBe(kept);
      }
    },
  );

  it.each(SIZES)(
    "deleteAllByTenantIdAndRootExecutionId removes $doomed children beside $kept",
    async ({ doomed, kept }) => {
      await rowsOn(database.url(), "DELETE FROM agboss_child_execution_queue");
      for (const [root, count, suffix] of [
        ["run-a", doomed, ""],
        ["run-b", kept, "-b"],
      ] as const)
        await rowsOn(
          database.url(),
          `INSERT INTO agboss_child_execution_queue (tenant_id, execution_id, root_execution_id, parent_execution_id,
           root_workflow, workflow, depth, status, run, queued_at)
         ${n(count)} SELECT 't', CONCAT('a-', LPAD(i, 4, '0'), ?), ?, ?, 'w', 'w', 1, 'queued', '{}', 0 FROM n`,
          [suffix, root, root],
        );
      await afterRolledBackRemoval("agboss_child_execution_queue", "root_execution_id = 'run-a'");
      const queue = new MySqlChildExecutionQueueRepository(
        impatientConnection(connectionTo(database.url())),
        new VirtualClock(),
        new TestApplicationContext(),
      );

      await whileHeld(
        ["a-0000-b", "a-0005-b"].map(
          (id) =>
            `SELECT 1 FROM agboss_child_execution_queue WHERE tenant_id = 't' AND execution_id = '${id}' FOR UPDATE`,
        ),
        () => queue.deleteAllByTenantIdAndRootExecutionId("t", "run-a"),
      );

      const of = (root: string) =>
        `SELECT COUNT(*) AS n FROM agboss_child_execution_queue WHERE root_execution_id = '${root}'`;
      expect(await countOf(of("run-a"))).toBe(0);
      expect(await countOf(of("run-b"))).toBe(kept);
    },
  );

  it.each(SIZES)("deleteAllInTree removes $doomed keys beside $kept", async ({ doomed, kept }) => {
    await rowsOn(database.url(), "DELETE FROM agboss_execution_tree_keys");
    for (const [root, count] of [
      ["run-a", doomed],
      ["run-b", kept],
    ] as const)
      await rowsOn(
        database.url(),
        `INSERT INTO agboss_execution_tree_keys (tenant_id, root_execution_id, tree_key, value)
         ${n(count)} SELECT 't', ?, CONCAT('k-', LPAD(i, 4, '0')), '1' FROM n`,
        [root],
      );
    await afterRolledBackRemoval("agboss_execution_tree_keys", "root_execution_id = 'run-a'");
    const trees = new MySqlExecutionTreeRepository(
      impatientConnection(connectionTo(database.url())),
    );

    await whileHeld(
      ["k-0000", "k-0005"].map(
        (key) =>
          `SELECT 1 FROM agboss_execution_tree_keys WHERE tenant_id = 't' AND root_execution_id = 'run-b' AND tree_key = '${key}' FOR UPDATE`,
      ),
      () => trees.deleteAllInTree({ tenantId: "t", rootExecutionId: "run-a" }),
    );

    const of = (root: string) =>
      `SELECT COUNT(*) AS n FROM agboss_execution_tree_keys WHERE root_execution_id = '${root}'`;
    expect(await countOf(of("run-a"))).toBe(0);
    expect(await countOf(of("run-b"))).toBe(kept);
  });
});
