import { DataKey, ErasureAction, type DataMap, type DataMapCollection } from "@agboss/core";
import type { MySqlPool } from "../../connection/pool.js";
import { firstRowOf } from "../../connection/query.js";

/**
 * The tree-data probe of a MySQL store (agbossjs/agboss#1689, `holdsDataOf`), derived from its data map: for each collection
 * an erasure acts on, a row of the tree's tenant whose `Root` column is the root, whose `Execution` column is one of the
 * tree's executions, or (asked with a thread) whose `Thread` column is the thread. A collection without a tenant key cannot
 * be selected by an erasure of a tree's owner or thread, so it is never the tree's data. The core's own type is
 * `ProbedTree`; this one is its shape, so a store of this package answers the core's probe on a core that has it.
 */
export interface ProbedTree {
  readonly tenantId: string;
  readonly rootExecutionId: string;
  /** The ids of the tree's executions (the root's own is always among the keys asked). */
  readonly executionIds: readonly string[];
  /** The thread the tree ran on, when the asker knows it. */
  readonly threadId?: string | undefined;
}

interface Reach {
  readonly sql: string;
  readonly values: readonly string[];
}

/** The alternatives of `collection` that reach the tree, as SQL with its values; none when its keys reach no tree. */
function reachOf(collection: DataMapCollection, tree: ProbedTree): Reach | undefined {
  const { keys } = collection;
  const tenant = keys[DataKey.Tenant];
  if (tenant === undefined || collection.erasure === ErasureAction.Keep) return undefined;
  const alternatives: Reach[] = [];
  const root = keys[DataKey.Root];
  if (root !== undefined) alternatives.push({ sql: `${root} = ?`, values: [tree.rootExecutionId] });
  const execution = keys[DataKey.Execution];
  if (execution !== undefined) {
    const ids = [tree.rootExecutionId, ...tree.executionIds];
    alternatives.push({
      sql: `${execution} IN (${ids.map(() => "?").join(", ")})`,
      values: ids,
    });
  }
  const thread = keys[DataKey.Thread];
  if (thread !== undefined && tree.threadId !== undefined)
    alternatives.push({ sql: `${thread} = ?`, values: [tree.threadId] });
  if (alternatives.length === 0) return undefined;
  return {
    sql: `${tenant} = ? AND (${alternatives.map((one) => one.sql).join(" OR ")})`,
    values: [tree.tenantId, ...alternatives.flatMap((one) => one.values)],
  };
}

/**
 * A store's `holdsDataOf` over its connection's pool: whether a row of the map's collections is data of the tree (or of the
 * thread asked). One statement per collection, each by the collection's keys' indexes, and none locks.
 */
export const holdingOn =
  (pool: () => MySqlPool, map: DataMap) =>
  async (tree: ProbedTree): Promise<boolean> => {
    for (const [name, collection] of Object.entries(map.collections)) {
      const reach = reachOf(collection, tree);
      if (reach === undefined) continue;
      const found = await firstRowOf(
        pool(),
        `SELECT 1 AS found FROM ${name} WHERE ${reach.sql} LIMIT 1`,
        reach.values,
      );
      if (found !== undefined) return true;
    }
    return false;
  };
