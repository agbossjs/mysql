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
 * left; `erased` is told of each. A read whose every row another sweep finished meanwhile ends it. The read looks at every
 * kept row, so it has a retention's long bound, not a command's.
 */
async function treeByTree(
  pool: MySqlPool,
  select: string,
  erase: (client: Queryable, tree: readonly string[]) => Promise<number>,
  erased: (count: number) => void,
): Promise<void> {
  for (;;) {
    let isAnyErased = false;
    for (const row of await pool.inLongTransaction((client) => rowsOf(client, select, []))) {
      const { tenant_id, root } = Left.parse(row);
      const count = await pool.inTransaction((client) => erase(client, [tenant_id, root]));
      isAnyErased ||= count > 0;
      erased(count);
    }
    if (!isAnyErased) return;
  }
}

/** One clean-up: what it finishes, and the work, which says how much it erased as it goes. */
interface CleanUp {
  /** The start of its codes in the log. */
  readonly source: "root-queue" | "execution-stream";
  readonly table: string;
  /** What is counted: rows of the table, or streams of it. */
  readonly unit: "rows" | "streams";
  readonly run: (erased: (count: number) => void) => Promise<void>;
}

/** An error by its class and the server's code; its text may quote a stored value, so it is not logged. */
const kindOf = (error: unknown): string =>
  error instanceof Error
    ? [
        error.name,
        z.object({ code: z.union([z.string(), z.number()]) }).safeParse(error).data?.code,
      ]
        .filter((part) => part !== undefined)
        .join(" ")
    : typeof error;

/**
 * Runs a clean-up and says how much was left behind, when anything was; the count, for the sweep's own. It never rejects: a failure
 * is logged and the next sweep tries again, because the retention that follows must run whatever happened here — a table that
 * only grows would make the clean-up fail for good. What went before the failure is counted.
 */
async function cleanedUp(logger: Logger, clock: Clock, cleanUp: CleanUp): Promise<number> {
  const { source, table, unit } = cleanUp;
  const warn = (what: string, message: string, rows: number): void => {
    logger.write({
      level: LogLevel.Warn,
      code: `${source}.${what}`,
      message,
      time: clock.now(),
      attributes: { table, rows },
    });
  };
  let total = 0;
  try {
    await cleanUp.run((count) => {
      total += count;
    });
  } catch (error) {
    warn(
      "erasure-unfinished",
      `${table} may still hold ${unit} of erased trees: the clean-up failed (${kindOf(error)}); the next sweep tries again`,
      total,
    );
  }
  if (total > 0)
    warn(
      "erasure-finished",
      `${String(total)} ${unit} of ${table} belonged to erased trees and were erased now: their erasure had not removed them ` +
        "(an instance of an older version ran it, or it is still running)",
      total,
    );
  return total;
}

/** Erases what is left of erased trees in the root queue: a keyed row is tombstoned, any other deleted; how many. */
export const finishedRootQueue = (pool: MySqlPool, logger: Logger, clock: Clock): Promise<number> =>
  cleanedUp(logger, clock, {
    source: "root-queue",
    table: ROOT_QUEUE,
    unit: "rows",
    run: (erased) =>
      treeByTree(
        pool,
        leftOf(ROOT_QUEUE, "execution_id", " AND kept.erased = 0"),
        (client, tree) =>
          erasedRows(client, ROOT_EXECUTION_QUEUE_DATA_MAP, ROOT_QUEUE, {
            sql: "tenant_id = ? AND execution_id = ?",
            values: tree,
          }),
        erased,
      ),
  });

/** One erased tree's stream deleted, its head locked first; how many heads. */
async function deletedStream(client: Queryable, tree: readonly string[]): Promise<number> {
  if ((await firstRowOf(client, LOCK_HEAD, tree)) === undefined) return 0;
  const where = "tenant_id = ? AND root_execution_id = ?";
  await changesOf(client, `DELETE FROM ${STREAM_EVENTS} WHERE ${where}`, tree);
  return changesOf(client, `DELETE FROM ${STREAM_HEADS} WHERE ${where}`, tree);
}

/** Deletes the streams of erased trees, the events before their head; how many streams. */
export const finishedStreams = (pool: MySqlPool, logger: Logger, clock: Clock): Promise<number> =>
  cleanedUp(logger, clock, {
    source: "execution-stream",
    table: STREAM_HEADS,
    unit: "streams",
    run: (erased) =>
      treeByTree(pool, leftOf(STREAM_HEADS, "root_execution_id", ""), deletedStream, erased),
  });
