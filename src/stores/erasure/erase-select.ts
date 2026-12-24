import {
  DataKey,
  ErasureKind,
  type DataMap,
  type DataMapCollection,
  type ErasureScope,
} from "@agboss/core";
import { z } from "zod";
import { rowsOf, type Queryable } from "../../connection/query.js";
import { jsonOf } from "../rows.js";

/**
 * Which rows of a collection an erasure of a scope selects (agbossjs/agboss#1471, ADR-0037, D139; agbossjs/mysql#3):
 * every key the collection and the scope share, any one of them reaching a row — by its tree's root, by any execution
 * of the tree, by the scope's own key, by a thread of the scope — as a `WHERE` over the lists the erasure read once,
 * before anything is deleted, from the tree-fence rows it keeps (a crashed erasure reads the same lists again) and the
 * records' thread owners. A list is one parameter, a JSON array read by `JSON_TABLE` (no `IN (?, …)` of unbounded
 * length), its values compared by code point as every key column is.
 */

/** The condition of a selection and its parameters, `?` in order. */
export interface Where {
  readonly sql: string;
  readonly values: readonly unknown[];
}

/** The trees, executions and threads a scope below a tenant reaches. */
export interface Reach {
  readonly scope: Exclude<ErasureScope, { kind: ErasureKind.Tenant }>;
  readonly roots: readonly string[];
  readonly executions: readonly string[];
  /** The threads an owner holds: the union of the threads its fence rows name and the threads the records say it owns (D116). */
  readonly threads: readonly string[];
}

/** `column` among the values of a JSON array parameter (`?`): one parameter whatever the list's length. */
export const inListOf = (column: string): string =>
  `${column} IN (SELECT list.v FROM JSON_TABLE(?, '$[*]' COLUMNS (v VARCHAR(255) COLLATE utf8mb4_0900_bin PATH '$')) AS list)`;

const Ids = z.array(z.object({ id: z.string() }));

const idsOf = async (
  database: Queryable,
  sql: string,
  values: readonly unknown[],
): Promise<string[]> => Ids.parse(await rowsOf(database, sql, values)).map((row) => row.id);

/** Reads the lists a scope below a tenant reaches: its fence rows' roots, their executions, an owner's threads. */
export async function reachOf(
  database: Queryable,
  scope: Exclude<ErasureScope, { kind: ErasureKind.Tenant }>,
): Promise<Reach> {
  const [column, key] =
    scope.kind === ErasureKind.Owner ? ["owner_id", scope.ownerId] : ["thread_id", scope.threadId];
  const roots = await idsOf(
    database,
    `SELECT root_execution_id AS id FROM agboss_tree_fences WHERE tenant_id = ? AND ${column} = ?`,
    [scope.tenantId, key],
  );
  const executions = await idsOf(
    database,
    `SELECT execution_id AS id FROM agboss_execution_ids WHERE tenant_id = ? AND ${inListOf("root_execution_id")}`,
    [scope.tenantId, jsonOf(roots)],
  );
  // an owner's threads: the ones its fence rows name and the ones its records say it owns, both before the first delete (D116)
  const threads =
    scope.kind === ErasureKind.Owner
      ? await idsOf(
          database,
          `SELECT thread_id AS id FROM agboss_tree_fences WHERE tenant_id = ? AND owner_id = ? AND thread_id IS NOT NULL
           UNION SELECT id FROM agboss_threads WHERE tenant_id = ? AND owner = ?`,
          [scope.tenantId, scope.ownerId, scope.tenantId, scope.ownerId],
        )
      : [scope.threadId];
  return { scope, roots, executions, threads };
}

/**
 * What an owner's threads add. A collection that carries the owner is selected by it (and by root and execution), never by a
 * thread id another claim named: of its rows only one that names no owner is the owner's by lying in such a thread, and a row
 * another owner names is never taken through a thread.
 */
const throughThreads = (thread: string, owner: string | undefined): string =>
  owner === undefined ? inListOf(thread) : `(${inListOf(thread)} AND COALESCE(${owner}, '') = '')`;

/** The alternatives of a collection below a tenant: each key it shares with the scope, with its parameter. */
function alternativesOf(
  keys: DataMapCollection["keys"],
  reach: Reach,
): readonly (readonly [string, unknown])[] {
  const found: (readonly [string, unknown])[] = [];
  const root = keys[DataKey.Root];
  if (root !== undefined) found.push([inListOf(root), jsonOf(reach.roots)]);
  const execution = keys[DataKey.Execution];
  if (execution !== undefined) found.push([inListOf(execution), jsonOf(reach.executions)]);
  const [ownKey, ownValue] =
    reach.scope.kind === ErasureKind.Owner
      ? [keys[DataKey.Owner], reach.scope.ownerId]
      : [keys[DataKey.Thread], reach.scope.threadId];
  if (ownKey !== undefined) found.push([`${ownKey} = ?`, ownValue]);
  const thread = keys[DataKey.Thread];
  if (thread !== undefined && reach.scope.kind === ErasureKind.Owner)
    found.push([throughThreads(thread, keys[DataKey.Owner]), jsonOf(reach.threads)]);
  return found;
}

/** The `WHERE` of a collection below a tenant: any key it shares with the scope reaches a row. */
function belowTenant(collection: DataMapCollection, reach: Reach): Where | undefined {
  const tenant = collection.keys[DataKey.Tenant];
  if (tenant === undefined) return undefined;
  const alternatives = alternativesOf(collection.keys, reach);
  if (alternatives.length === 0) return undefined;
  return {
    sql: `${tenant} = ? AND (${alternatives.map(([sql]) => sql).join(" OR ")})`,
    values: [reach.scope.tenantId, ...alternatives.map(([, value]) => value)],
  };
}

/** A collection that hangs on a parent row: its columns, the parent collection and the parent's columns. */
interface ChildLink {
  readonly columns: readonly string[];
  readonly parent: string;
  readonly parentColumns: readonly string[];
}

/**
 * Collections the scope's keys cannot select (or not every way), reached through the parent row they hang on. A link by a
 * composite key names every column of it: a pause id is unique within a tenant, not across (D139).
 */
export const CHILDREN: Readonly<Record<string, ChildLink>> = {
  agboss_pause_notices: {
    columns: ["tenant_id", "pause_id"],
    parent: "agboss_pauses",
    parentColumns: ["tenant_id", "pause_id"],
  },
  agboss_a2a_messages: {
    columns: ["tenant_id", "task_id"],
    parent: "agboss_a2a_tasks",
    parentColumns: ["tenant_id", "task_id"],
  },
};

/** The link of a collection that hangs on a parent row, and the parent's collection when the map has it. */
function childOf(
  name: string,
  map: DataMap,
): { readonly link: ChildLink; readonly parent: DataMapCollection } | undefined {
  const link = CHILDREN[name];
  if (link === undefined) return undefined;
  const parent = map.collections[link.parent];
  return parent === undefined ? undefined : { link, parent };
}

/**
 * The selection through the parent: MySQL refuses a subquery over the table an `UPDATE`/`DELETE` changes, never over
 * another; the parent's rows are read in a derived table, so a child deleted before its parent sees them all.
 */
function viaParent(link: ChildLink, via: Where): Where {
  return {
    sql: `(${link.columns.join(", ")}) IN (SELECT * FROM (SELECT ${link.parentColumns.join(", ")} FROM ${link.parent} WHERE ${via.sql}) AS parent_rows)`,
    values: via.values,
  };
}

/** The selections of a collection, each a `WHERE`: by its own keys, and through its parent. `undefined` when it cannot be reached. */
export function wheresOf(
  name: string,
  map: DataMap,
  scope: ErasureScope,
  reach: Reach | undefined,
): readonly Where[] | undefined {
  const collection = map.collections[name];
  if (collection === undefined) return undefined;
  if (reach === undefined) {
    const tenant = collection.keys[DataKey.Tenant];
    return tenant === undefined ? undefined : [{ sql: `${tenant} = ?`, values: [scope.tenantId] }];
  }
  const found: Where[] = [];
  const direct = belowTenant(collection, reach);
  if (direct !== undefined) found.push(direct);
  const child = childOf(name, map);
  if (child !== undefined) {
    const via = belowTenant(child.parent, reach);
    if (via !== undefined) found.push(viaParent(child.link, via));
  }
  return found.length === 0 ? undefined : found;
}
