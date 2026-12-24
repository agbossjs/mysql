/**
 * agbossjs/agboss#1628 — what a sweep of the root queue costs. It has no index of the erased trees: it looks at the roots that
 * are kept and at the fence of each by its key. A file of its own: no mutation shard runs it. The time is printed.
 */
import { VirtualClock } from "@agboss/core/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MySqlConnection } from "../../src/connection/mysql-connection.js";
import { MySqlRootExecutionQueueRepository } from "../../src/stores/mysql-root-execution-queue.repository.js";
import { TestApplicationContext } from "../support/application-context.js";
import { onDatabase, testDatabase, truncateAll } from "../support/database.js";
import { RecordingLogger } from "../support/recording-logger.js";

const database = testDatabase();
beforeEach(() => truncateAll(database.url()));

const open: MySqlConnection[] = [];
afterEach(async () => {
  for (const connection of open.splice(0)) await connection.onDestroy();
});

const rowsOf = async (sql: string): Promise<Record<string, unknown>[]> =>
  (await onDatabase(database.url(), [sql]))[0] as Record<string, unknown>[];

const LONG_AGO = new Date(0);
/** What the sweep's cost is measured on (agbossjs/agboss#1628): it has no index of erased trees, it looks at the kept rows. */
const KEPT = 100_000;
/**
 * The test's own timeout. It excludes a plan that scans the fences for every kept root (minutes on this many); a lookup by key for
 * each is the plan that is wanted and needs a small part of it, on a slow shared runner too.
 */
const SWEEP_LIMIT = 10_000;
/** The root queue of an instance, and what it logs. */
function rootQueue() {
  const connection = new MySqlConnection({ url: database.url(), tablePrefix: "", poolSize: 4 });
  open.push(connection);
  const logger = new RecordingLogger();
  const clock = new VirtualClock();
  return {
    logger,
    queue: new MySqlRootExecutionQueueRepository(
      connection,
      clock,
      new TestApplicationContext(),
      logger,
    ),
  };
}

/** `KEPT` ended roots with no erased tree, each with its fence. */
async function planted(): Promise<void> {
  const digits =
    "(SELECT 0 AS d UNION ALL SELECT 1 UNION ALL SELECT 2 UNION ALL SELECT 3 UNION ALL SELECT 4 UNION ALL SELECT 5 UNION ALL SELECT 6 UNION ALL SELECT 7 UNION ALL SELECT 8 UNION ALL SELECT 9)";
  const five = ["a", "b", "c", "e", "f"].map((name) => `${digits} ${name}`).join(" CROSS JOIN ");
  const kept = `CONCAT('kept-', a.d, b.d, c.d, e.d, f.d) FROM ${five}`;
  await onDatabase(database.url(), [
    `INSERT INTO agboss_root_execution_queue
       (execution_id, tenant_id, thread_id, workflow, start_name, status, tenant_weight, queued_at)
     SELECT ids.id, 'default', 't', 'w', 's', 'answered', 1, 1 FROM (SELECT ${kept.replace(" FROM", " AS id FROM")}) ids`,
    `INSERT INTO agboss_tree_fences (tenant_id, root_execution_id) SELECT 'default', ${kept}`,
  ]);
  expect(await rowsOf("SELECT COUNT(*) AS n FROM agboss_root_execution_queue")).toEqual([
    { n: KEPT },
  ]);
}

describe("the cost of the sweep", () => {
  let store: Awaited<ReturnType<typeof rootQueue>>;
  // planted in a hook, so the test's timeout bounds the sweep alone
  beforeEach(async () => {
    store = rootQueue();
    await planted();
  });

  it(
    "a sweep over 100,000 kept roots, none of an erased tree, ends within ten seconds",
    { timeout: SWEEP_LIMIT },
    async () => {
      const { queue, logger } = store;
      const from = performance.now();
      const swept = await queue.deleteExpiredBefore(LONG_AGO);
      const elapsed = performance.now() - from;

      process.stdout.write(
        `[sweep-volume] a sweep over ${String(KEPT)} kept roots took ${elapsed.toFixed(0)} ms\n`,
      );
      expect(swept).toBe(0);
      expect(logger.entries).toEqual([]);
    },
  );
});
