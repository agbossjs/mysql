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
import { changesOf, type Queryable } from "../../connection/query.js";
import { CHILDREN, reachOf, wheresOf, type Reach, type Where } from "./erase-select.js";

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

/** Applies one collection's action to the rows `where` selects; the number of rows it touched. */
function applied(
  database: Queryable,
  action: { readonly name: string; readonly collection: DataMapCollection },
  where: Where,
): Promise<number> {
  const { name, collection } = action;
  const sql =
    collection.erasure === ErasureAction.Delete
      ? `DELETE FROM ${name} WHERE ${where.sql}`
      : `UPDATE ${name} SET ${setOf(name, collection)} WHERE ${where.sql}${untouched(collection)}`;
  return changesOf(database, sql, where.values);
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
  const report = { erased: {}, tombstoned: {}, cleared: {} };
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
