import { LogLevel, type Clock, type Logger } from "@agboss/core";
import { z } from "zod";
import type { MySqlPool } from "../../connection/pool.js";
import { changesOf, firstRowOf, rowsOf, type Queryable } from "../../connection/query.js";
import { ROOT_EXECUTION_QUEUE_DATA_MAP } from "../data-maps/root-queue-map.js";
import { erasedRows } from "./erase-by-map.js";

/**
 * What an erasure run by an instance of an older version left behind (agbossjs/agboss#1628). That instance does not know the
 * tables of this version: during a rollout its erasure marks the tree, reports that it is done, and leaves the tree's rows
 * here. The mark is irreversible, so a sweep of this version finds them and finishes the erasure, whatever their time: a
 * clean-up of erased data depends on no retention. Every find is logged as a count, with no key of a person: an
 * earlier report came too early, or the erasure is still running and this sweep was first.
 */

const ROOT_QUEUE = "agboss_root_execution_queue";
const STREAM_HEADS = "agboss_execution_stream_heads";
const STREAM_EVENTS = "agboss_execution_stream_events";

/** How many trees one read finds. */
const BATCH = 200;

/** The rows of `table` whose tree is erased, read without a lock: `root` names the tree, `left` the rows not erased yet. */
const leftOf = (table: string, root: string, left: string): string =>
  `SELECT kept.tenant_id, kept.${root} AS root FROM ${table} kept
   JOIN agboss_tree_fences fence ON fence.tenant_id = kept.tenant_id AND fence.root_execution_id = kept.${root}
   WHERE fence.erased_at IS NOT NULL${left}
   ORDER BY kept.tenant_id, kept.${root} LIMIT ${String(BATCH)}`;

/** The row lock of a stream's head: its writer and its sweep take turns on it. A constant of its own. */
const ROW_LOCK = "FOR UPDATE";
const LOCK_HEAD = `SELECT 1 AS found FROM ${STREAM_HEADS} WHERE tenant_id = ? AND root_execution_id = ? ${ROW_LOCK}`;

const Left = z.object({ tenant_id: z.string(), root: z.string() });

/**
 * The trees `select` finds, each finished by `erase` in a transaction of its own that locks by the row's key, until none is
 * left; how much was erased. A read whose every row another sweep finished meanwhile ends it.
 */
async function treeByTree(
  pool: MySqlPool,
  select: string,
  erase: (client: Queryable, tree: readonly string[]) => Promise<number>,
): Promise<number> {
  let total = 0;
  for (;;) {
    let count = 0;
    for (const row of await rowsOf(pool, select, [])) {
      const { tenant_id, root } = Left.parse(row);
      count += await pool.inTransaction((client) => erase(client, [tenant_id, root]));
    }
    if (count === 0) return total;
    total += count;
  }
}

/** What a sweep found of erased trees, and where. */
interface Found {
  readonly code: string;
  readonly table: string;
  /** What is counted: rows of the table, or streams of it. */
  readonly unit: "rows" | "streams";
  readonly count: number;
}

/** Says how much was left behind, when anything was; the count, for the sweep's own. */
function told(logger: Logger, clock: Clock, found: Found): number {
  const { code, table, unit, count } = found;
  if (count > 0)
    logger.write({
      level: LogLevel.Warn,
      code,
      message:
        `${String(count)} ${unit} of ${table} belonged to erased trees and were erased now: their erasure had not removed them ` +
        "(an instance of an older version ran it, or it is still running)",
      time: clock.now(),
      attributes: { table, rows: count },
    });
  return count;
}

/** Erases what is left of erased trees in the root queue: a keyed row is tombstoned, any other deleted; how many. */
export async function finishedRootQueue(
  pool: MySqlPool,
  logger: Logger,
  clock: Clock,
): Promise<number> {
  const count = await treeByTree(
    pool,
    leftOf(ROOT_QUEUE, "execution_id", " AND kept.erased = 0"),
    (client, tree) =>
      erasedRows(client, ROOT_EXECUTION_QUEUE_DATA_MAP, ROOT_QUEUE, {
        sql: "tenant_id = ? AND execution_id = ?",
        values: tree,
      }),
  );
  return told(logger, clock, {
    code: "root-queue.erasure-finished",
    table: ROOT_QUEUE,
    unit: "rows",
    count,
  });
}

/** Deletes the streams of erased trees, the events before their head; how many streams. */
export async function finishedStreams(
  pool: MySqlPool,
  logger: Logger,
  clock: Clock,
): Promise<number> {
  const count = await treeByTree(
    pool,
    leftOf(STREAM_HEADS, "root_execution_id", ""),
    async (client, tree) => {
      if ((await firstRowOf(client, LOCK_HEAD, tree)) === undefined) return 0;
      const where = "tenant_id = ? AND root_execution_id = ?";
      await changesOf(client, `DELETE FROM ${STREAM_EVENTS} WHERE ${where}`, tree);
      return changesOf(client, `DELETE FROM ${STREAM_HEADS} WHERE ${where}`, tree);
    },
  );
  return told(logger, clock, {
    code: "execution-stream.erasure-finished",
    table: STREAM_HEADS,
    unit: "streams",
    count,
  });
}
