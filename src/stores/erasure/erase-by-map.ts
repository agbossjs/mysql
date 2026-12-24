import {
  DataKind,
  ErasureAction,
  ErasureKind,
  type DataMap,
  type DataMapCollection,
  type ErasureScope,
  type ErasureTarget,
  type StoreErasure,
} from "@agboss/core";
import type { MySqlPool } from "../../connection/pool.js";
import { z } from "zod";
import { changesOf, firstRowOf, rowsOf, type Queryable } from "../../connection/query.js";
import { CHILDREN, reachOf, wheresOf, type Reach, type Where } from "./erase-select.js";
import { lockedInOrder } from "./lock-in-order.js";

/**
 * A store's erasure on MySQL (agbossjs/agboss#1471, ADR-0037; agbossjs/mysql#3), driven by its own data map: each
 * collection is selected by every key the scope reaches and treated as its `ErasureAction` says — rows deleted, payload
 * columns nulled and `erased` raised for a tombstone, free-text columns nulled for a clear. The trees and threads of an
 * owner or a thread are read once, first, from the tree-fence rows (which an erasure keeps: a crashed erasure finds the
 * same rows again) and the records' thread owners. One transaction; rows that hang on others go first (a child before
 * its parent, the records before their thread) so no foreign key is met.
 */

/**
 * What a payload tombstone sets: the key, the mark and the row stay, every payload goes and `erased` is raised, so a
 * replay of the key is refused (`EffectErasedError`) before anything is compared. An outbound call's record is one JSON
 * text whose other fields (status, attempt, owner) are what its readers and the double-charge protection need: its
 * request, result and failure text are cleared in it (`JSON_SET` writes the failure's message only where a failure is).
 */
const TOMBSTONES: Readonly<Record<string, string>> = {
  agboss_fenced_effect_results: "result = NULL, erased = 1",
  agboss_fenced_effect_business_results:
    "result = NULL, origin = NULL, fingerprint = NULL, erased = 1",
  agboss_outbound_calls:
    "erased = 1, record = JSON_SET(JSON_REMOVE(record, '$.result'), '$.request', '', '$.failure.message', '')",
  // a root still queued or running when its scope is erased ends here (no claim takes it, no worker's end reaches it) so it
  // never counts as waiting or running, and its ended row is cleaned up with its key's time. MySQL assigns left to right:
  // `ended_at` reads the status before the next assignment changes it
  agboss_root_execution_queue: `payload = NULL, erased = 1,
    ended_at = CASE WHEN status IN ('queued', 'running') THEN COALESCE(ended_at, queued_at) ELSE ended_at END,
    status = CASE WHEN status IN ('queued', 'running') THEN 'cancelled' ELSE status END`,
};

/**
 * The rows of a tombstoned collection that are deleted all the same (agbossjs/agboss#1614): a queued root with no business
 * key has nothing a replay would be refused by, so it goes outright; one with a key is tombstoned.
 */
const DELETED_ANYWAY: Readonly<Record<string, string>> = {
  agboss_root_execution_queue: "idempotency_key_digest IS NULL",
};

/** Collections of a tenant that an owner's or a thread's erasure leaves alone without saying it cannot select them. */
const TENANT_WIDE: ReadonlySet<string> = new Set(["agboss_actor_rewrites"]);

const payloadsOf = (collection: DataMapCollection): readonly string[] =>
  Object.entries(collection.columns).flatMap(([name, kind]) =>
    kind === DataKind.Payload ? [name] : [],
  );

/** The assignments of an update: a tombstone's own, else every payload column nulled. */
const setOf = (name: string, collection: DataMapCollection): string =>
  collection.erasure === ErasureAction.PayloadTombstone
    ? (TOMBSTONES[name] ?? "erased = 1")
    : payloadsOf(collection)
        .map((column) => `${column} = NULL`)
        .join(", ");

/**
 * The rows an update has not done yet — a tombstone's unmarked ones, a clear's with a payload column left: counted once,
 * and never rewritten (an erasure asked again changes no row).
 */
const untouched = (collection: DataMapCollection): string =>
  collection.erasure === ErasureAction.PayloadTombstone
    ? " AND erased = 0"
    : ` AND (${payloadsOf(collection)
        .map((column) => `${column} IS NOT NULL`)
        .join(" OR ")})`;

const ColumnRows = z.array(z.object({ name: z.string() }));

/**
 * The columns of a table's primary key, in order, from the schema: the table's name is written in the statement, so the
 * session reads it under the configured prefix as every `agboss_` name. A table without one is refused — its rows could
 * not be named one by one, and an erasure never leaves a row behind unsaid.
 */
async function primaryKeyOf(database: Queryable, name: string): Promise<readonly string[]> {
  const rows = await rowsOf(
    database,
    `SELECT COLUMN_NAME AS name FROM information_schema.KEY_COLUMN_USAGE
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = '${name}' AND CONSTRAINT_NAME = 'PRIMARY'
     ORDER BY ORDINAL_POSITION`,
  );
  const key = ColumnRows.parse(rows).map((row) => row.name);
  if (key.length === 0)
    throw new Error(`${name} has no primary key: its rows cannot be erased one by one`);
  return key;
}

/** The lock a selected row is held under until the transaction ends; a constant of its own. */
const ROW_LOCK = "FOR UPDATE";

/** The lock of the parent row a child hangs on, read before the child's own: a constant of its own. */
const PARENT_LOCK = "FOR SHARE";

/** The statements of one collection's action over one selection, every lock and write by one row's key. */
interface RowStatements {
  /** The selected rows' keys (and a child's link to its parent), read without a lock. */
  readonly selected: string;
  readonly columns: readonly string[];
  readonly key: readonly string[];
  /** A child's parent row locked by the link, shared: its writer is waited for, as the selection's read of it was. */
  readonly parent?: { readonly sql: string; readonly columns: readonly string[] };
  /** The row locked by its key while the selection still reaches it. */
  readonly lock: string;
  readonly write: string;
}

function statementsOf(
  name: string,
  collection: DataMapCollection,
  key: readonly string[],
  where: Where,
): RowStatements {
  const filter = collection.erasure === ErasureAction.Delete ? "" : untouched(collection);
  const byKey = key.map((column) => `${column} = ?`).join(" AND ");
  const link = CHILDREN[name];
  const columns = [...new Set([...key, ...(link?.columns ?? [])])];
  return {
    selected: `SELECT ${columns.join(", ")} FROM ${name} WHERE ${where.sql}${filter}`,
    columns,
    key,
    ...(link === undefined
      ? {}
      : {
          parent: {
            sql: `SELECT 1 AS one FROM ${link.parent}
              WHERE ${link.parentColumns.map((column) => `${column} = ?`).join(" AND ")} ${PARENT_LOCK}`,
            columns: link.columns,
          },
        }),
    lock: `SELECT 1 AS one FROM ${name} WHERE ${byKey} AND ${where.sql}${filter} ${ROW_LOCK}`,
    write:
      collection.erasure === ErasureAction.Delete
        ? `DELETE FROM ${name} WHERE ${byKey}`
        : `UPDATE ${name} SET ${setOf(name, collection)} WHERE ${byKey}${filter}`,
  };
}

/**
 * Applies one collection's action to the rows `where` selects; the number of rows it touched. Every lock and every write
 * names one row by its key (agbossjs/mysql#4): a `DELETE` or an `UPDATE` by the scope's keys locks (and waits for)
 * every row it scans — on MySQL 8.4 a scan of the table once the scope's rows are a large share of it — and a child's
 * selection through its parent read every parent row it reached under a shared lock: another tree's or another owner's
 * row another session held was waited for. The selected rows are read without a lock; a child's parent row is locked
 * shared by its link, then the row by its key with its selection read again on it (a locking read's subqueries take no
 * lock), then it is deleted or updated by its key.
 */
async function applied(
  database: Queryable,
  action: { readonly name: string; readonly collection: DataMapCollection },
  where: Where,
): Promise<number> {
  const { name, collection } = action;
  const statements = statementsOf(name, collection, await primaryKeyOf(database, name), where);
  const valuesOf = (row: unknown, columns: readonly string[]): unknown[] =>
    columns.map((column): unknown => Reflect.get(Object(row), column));
  let count = 0;
  for (const row of await rowsOf(database, statements.selected, where.values)) {
    if (statements.parent !== undefined)
      await rowsOf(database, statements.parent.sql, valuesOf(row, statements.parent.columns));
    const values = valuesOf(row, statements.key);
    const locked = await firstRowOf(database, statements.lock, [...values, ...where.values]);
    if (locked !== undefined) count += await changesOf(database, statements.write, values);
  }
  return count;
}

/** The rows `wheres` select that the collection deletes though it tombstones the rest, deleted first; how many. */
async function deletedAnyway(
  database: Queryable,
  action: { readonly name: string; readonly collection: DataMapCollection },
  wheres: readonly Where[],
): Promise<number> {
  const condition = DELETED_ANYWAY[action.name];
  if (condition === undefined) return 0;
  const collection = { ...action.collection, erasure: ErasureAction.Delete };
  let count = 0;
  for (const where of wheres)
    count += await applied(
      database,
      { name: action.name, collection },
      { sql: `(${where.sql}) AND ${condition}`, values: where.values },
    );
  return count;
}

/** One collection's action on the rows `where` selects, whatever the scope they were left by (`erase-late.ts`): how many went or changed. */
export async function erasedRows(
  database: Queryable,
  map: DataMap,
  name: string,
  where: Where,
): Promise<number> {
  const collection = map.collections[name];
  if (collection === undefined) return 0;
  const gone = await deletedAnyway(database, { name, collection }, [where]);
  return gone + (await applied(database, { name, collection }, where));
}

/** The rank a collection is erased in: the rows that hang on others first, the thread last. */
const rankOf = (name: string): number => (name in CHILDREN ? 0 : name === "agboss_threads" ? 2 : 1);

/** Where a collection's count goes in the report. */
function reportOf(
  report: {
    erased: Record<string, number>;
    tombstoned: Record<string, number>;
    cleared: Record<string, number>;
  },
  action: ErasureAction,
): Record<string, number> {
  if (action === ErasureAction.Delete) return report.erased;
  return action === ErasureAction.PayloadTombstone ? report.tombstoned : report.cleared;
}

/** Executes the map's actions for the scope in the caller's transaction. */
export async function erasedByMap(
  database: Queryable,
  map: DataMap,
  scope: ErasureScope,
): Promise<StoreErasure> {
  const report = {
    erased: {} as Record<string, number>,
    tombstoned: {} as Record<string, number>,
    cleared: {} as Record<string, number>,
  };
  const notSelected: string[] = [];
  const reach: Reach | undefined =
    scope.kind === ErasureKind.Tenant ? undefined : await reachOf(database, scope);
  const ordered = Object.entries(map.collections).sort(([a], [b]) => rankOf(a) - rankOf(b));
  for (const [name, collection] of ordered) {
    if (collection.erasure === ErasureAction.Keep) continue;
    if (TENANT_WIDE.has(name) && scope.kind !== ErasureKind.Tenant) continue;
    const wheres = wheresOf(name, map, scope, reach);
    if (wheres === undefined) {
      notSelected.push(name);
      continue;
    }
    for (const where of wheres) await lockedInOrder(database, name, where);
    // first, as they are erased, not tombstoned: a tombstone written on them before would count them twice
    const gone = await deletedAnyway(database, { name, collection }, wheres);
    if (gone > 0) report.erased[name] = gone;
    let count = 0;
    for (const where of wheres) count += await applied(database, { name, collection }, where);
    reportOf(report, collection.erasure)[name] = count;
  }
  return { ...report, notSelected };
}

/** A store's `eraseData` over its connection's pool: the map's actions for the target's scope, in one long transaction. */
export const erasingOn =
  (pool: () => MySqlPool, map: DataMap) =>
  (target: ErasureTarget): Promise<StoreErasure> =>
    pool().inLongTransaction((client) => erasedByMap(client, map, target.scope));
