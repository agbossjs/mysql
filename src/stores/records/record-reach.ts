import { ErasureKind, type ErasureScope } from "@agboss/core";
import { z } from "zod";
import { rowsOf, type Queryable } from "../../connection/query.js";

/**
 * The runs a scope reaches through the records' own tables (agbossjs/agboss#1471): the trees whose fence row carries no
 * owner or thread (a claim made before they were known) are found here, never dropped. A page of at most `limit` runs,
 * ordered by run id by code point (the columns compare so), after the cursor; an owner's runs through its threads, a
 * thread's through its records.
 */

/** A run of the query below: its run and thread ids are never null, its owner may be. */
export interface ReachedRunRow {
  readonly runId: string;
  readonly threadId: string;
  readonly ownerId?: string | undefined;
}

const BY_OWNER = `SELECT DISTINCT r.run_id AS run, r.thread_id AS thread, t.owner AS owner
  FROM agboss_execution_records r
  JOIN agboss_threads t ON t.tenant_id = r.tenant_id AND t.id = r.thread_id
  WHERE r.tenant_id = ? AND t.owner = ? AND r.run_id IS NOT NULL AND r.run_id > ?
  ORDER BY run LIMIT ?`;

const BY_THREAD = `SELECT DISTINCT r.run_id AS run, r.thread_id AS thread, t.owner AS owner
  FROM agboss_execution_records r
  JOIN agboss_threads t ON t.tenant_id = r.tenant_id AND t.id = r.thread_id
  WHERE r.tenant_id = ? AND r.thread_id = ? AND r.run_id IS NOT NULL AND r.run_id > ?
  ORDER BY run LIMIT ?`;

const ReachRow = z.object({ run: z.string(), thread: z.string(), owner: z.string().nullable() });

const rowOf = (row: unknown): ReachedRunRow => {
  const fields = ReachRow.parse(row);
  return {
    runId: fields.run,
    threadId: fields.thread,
    ...(fields.owner === null ? {} : { ownerId: fields.owner }),
  };
};

/** One page of the runs the scope reaches, `next` the cursor of the following one. */
export async function reachedRuns(
  database: Queryable,
  scope: Exclude<ErasureScope, { kind: ErasureKind.Tenant }>,
  page: { readonly after?: string | undefined; readonly limit: number },
): Promise<{ readonly items: readonly ReachedRunRow[]; readonly next?: string }> {
  const isOwner = scope.kind === ErasureKind.Owner;
  const rows = await rowsOf(database, isOwner ? BY_OWNER : BY_THREAD, [
    scope.tenantId,
    isOwner ? scope.ownerId : scope.threadId,
    page.after ?? "",
    page.limit + 1,
  ]);
  const runs = rows.map(rowOf);
  const shown = runs.slice(0, page.limit);
  const last = shown.at(-1);
  return runs.length > page.limit && last !== undefined
    ? { items: shown, next: last.runId }
    : { items: shown };
}
