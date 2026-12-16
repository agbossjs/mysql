import { DEFAULT_TENANT_ID } from "@agboss/core/stores";
import { z } from "zod";
import { changesOf, firstRowOf, rowsOf, type Queryable } from "../../connection/query.js";

/**
 * `MySqlCheckpointSaver.deleteThread` (agbossjs/agboss#1321d): a tree's checkpoints and pending writes, deleted by the
 * root alone or by the thread of that id, in one tenant — the one given, else the one the root was claimed for, else
 * the default one — never by a range or a prefix of thread ids: no id can reach another tree's or another tenant's
 * rows. Every removal names one row by its whole primary key (agbossjs/mysql#4): a `DELETE` locks (and waits for) every
 * row it scans, and by its tenant and its tree it was answered by a walk of the tenant's whole primary key — a
 * checkpoint of another tree another session held was waited for. The tree's rows are read without a lock, then each
 * is deleted by its key, the tree read again on the row.
 */

/** The tenant of the delete: the one given, else the one the root was claimed for, else the default one. */
const TENANT = `SELECT COALESCE(?, (SELECT tenant_id FROM agboss_execution_ids WHERE execution_id = ?),
  '${DEFAULT_TENANT_ID}') AS tenant_id`;

const TenantRow = z.object({ tenant_id: z.string() });

/** The tree's rows of a tenant: the root's, or the thread's of that id. */
const OF_TREE = `(root_execution_id = ? OR (thread_hash = UNHEX(SHA2(?, 256)) AND thread_id = ?))`;

/** A table's primary key after its tenant, and its rows. */
interface Table {
  readonly name: string;
  readonly key: readonly string[];
}

const WRITES: Table = {
  name: "agboss_checkpoint_writes",
  key: ["thread_hash", "ns_hash", "checkpoint_id", "task_id", "idx"],
};
const CHECKPOINTS: Table = {
  name: "agboss_checkpoints",
  key: ["thread_hash", "ns_hash", "checkpoint_id"],
};

const keysOf = (table: Table): string =>
  `SELECT ${table.key.join(", ")} FROM ${table.name} WHERE tenant_id = ? AND ${OF_TREE}`;
const deleteOf = (table: Table): string =>
  `DELETE FROM ${table.name} WHERE tenant_id = ? AND ${table.key.map((column) => `${column} = ?`).join(" AND ")}
    AND ${OF_TREE}`;

/** The tree's rows of `table`, each by its key; how many went. */
async function deletedRowsOf(
  database: Queryable,
  table: Table,
  tenantId: string,
  rootExecutionId: string,
): Promise<number> {
  const tree = [rootExecutionId, rootExecutionId, rootExecutionId];
  let removed = 0;
  for (const row of await rowsOf(database, keysOf(table), [tenantId, ...tree])) {
    const values = table.key.map((column): unknown => Reflect.get(Object(row), column));
    removed += await changesOf(database, deleteOf(table), [tenantId, ...values, ...tree]);
  }
  return removed;
}

/** The tree's pending writes, then its checkpoints, in the caller's transaction; how many rows went. */
export async function deletedTree(
  database: Queryable,
  rootExecutionId: string,
  tenantId: string | undefined,
): Promise<number> {
  const tenant = TenantRow.parse(
    await firstRowOf(database, TENANT, [tenantId ?? null, rootExecutionId]),
  ).tenant_id;
  const writes = await deletedRowsOf(database, WRITES, tenant, rootExecutionId);
  return writes + (await deletedRowsOf(database, CHECKPOINTS, tenant, rootExecutionId));
}
