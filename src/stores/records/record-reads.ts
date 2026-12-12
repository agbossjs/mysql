import type { ExecutionRecordStatus, Turn } from "@agboss/core";
import type { ExecutionRecordStatusQuery, Page } from "@agboss/core/stores";
import { rowsOf, type Queryable } from "../../connection/query.js";
import { RECORD_COLUMNS, recordsOf } from "./record-rows.js";

/** The reads of records: by thread, by id, by status (recovery). Oldest first; each one statement. */

/** The newest `limit` records of a thread, oldest first. */
export async function lastRecordsOf(
  database: Queryable,
  tenantId: string,
  threadId: string,
  limit: number,
): Promise<Turn[]> {
  return recordsOf(
    await rowsOf(
      database,
      `SELECT * FROM (SELECT seq, ${RECORD_COLUMNS} FROM agboss_execution_records
         WHERE tenant_id = ? AND thread_id = ? ORDER BY seq DESC LIMIT ?) newest ORDER BY seq`,
      [tenantId, threadId, limit],
    ),
  );
}

/** The latest record a run of the tenant wrote (agbossjs/agboss#808), however old; `undefined`: none. */
export async function recordByRunIdOf(
  database: Queryable,
  tenantId: string,
  runId: string,
): Promise<Turn | undefined> {
  const found = await rowsOf(
    database,
    `SELECT ${RECORD_COLUMNS} FROM agboss_execution_records
       WHERE tenant_id = ? AND run_id = ? ORDER BY seq DESC LIMIT 1`,
    [tenantId, runId],
  );
  return recordsOf(found)[0];
}

/** The records of `ids`, in the order they were appended. */
export async function recordsByIds(database: Queryable, ids: readonly string[]): Promise<Turn[]> {
  if (ids.length === 0) return [];
  const marks = ids.map(() => "?").join(", ");
  return recordsOf(
    await rowsOf(
      database,
      `SELECT ${RECORD_COLUMNS} FROM agboss_execution_records WHERE id IN (${marks}) ORDER BY seq`,
      ids,
    ),
  );
}

/** A page of the records with `status` after the record `after` (recovery's look-up, #265 S30). */
export async function recordsByStatus(
  database: Queryable,
  status: ExecutionRecordStatus,
  limit: number,
  after: string | undefined,
): Promise<Turn[]> {
  return recordsOf(
    await rowsOf(
      database,
      `SELECT ${RECORD_COLUMNS} FROM agboss_execution_records WHERE status = ?
       AND seq > COALESCE((SELECT seq FROM agboss_execution_records WHERE id = ?), 0)
       ORDER BY seq LIMIT ?`,
      [status, after ?? null, limit],
    ),
  );
}

/** The default size of a page of `findByStatus`, as recovery reads it. */
const STATUS_PAGE_LIMIT = 100;

/**
 * The page of `query`: one more than the page is read, to know whether another follows; the cursor
 * is the id of the last record of the page before.
 */
export async function statusPageOf(
  database: Queryable,
  query: ExecutionRecordStatusQuery,
): Promise<Page<Turn>> {
  const limit = query.limit ?? STATUS_PAGE_LIMIT;
  if (!Number.isSafeInteger(limit) || limit < 1)
    throw new RangeError("a page's limit is a positive whole number");
  const found = await recordsByStatus(database, query.status, limit + 1, query.cursor);
  return { items: found.slice(0, limit), ...cursorOf(found, limit)[0] };
}

/**
 * The cursor of a page of `limit` read with one more: the id of the last record shown, and only when
 * the record beyond it was read — none otherwise (an array of at most one, so a page that has no
 * next one carries no key at all).
 */
const cursorOf = (found: readonly Turn[], limit: number): readonly { nextCursor: string }[] =>
  found
    .slice(limit)
    .flatMap(() => found.slice(limit - 1, limit).map((last) => ({ nextCursor: last.id })));
