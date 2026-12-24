import type { ExecutionStreamSlice, ExecutionTree } from "@agboss/core";
import { erasedWriteOf } from "@agboss/core/stores";
import { z } from "zod";
import { firstRowOf, rowsOf, type Queryable } from "../../connection/query.js";
import { Flag } from "../rows.js";
import { eventOf, HeadRow, SLICE } from "./stream-rows.js";

/** `readAfter` (agbossjs/agboss#1613): the erased check, then the head and the events in one statement. */

/** The tree's fence row, read without a lock: a read never waits for a write and seeds nothing. */
const ERASED = `SELECT erased_at IS NOT NULL AS is_erased FROM agboss_tree_fences
  WHERE tenant_id = ? AND root_execution_id = ?`;

const ErasedRow = z.object({ is_erased: Flag });

/** Refuses an erased tree's stream: nothing of it is read (`ExecutionError.Erased`). */
async function refusedIfErased(client: Queryable, tree: ExecutionTree): Promise<void> {
  const row = await firstRowOf(client, ERASED, [tree.tenantId, tree.rootExecutionId]);
  if (row !== undefined && ErasedRow.parse(row).is_erased)
    throw erasedWriteOf(tree, "readExecutionStream");
}

/** A page of the tree's stream after `afterSequence`: `undefined` when the tree has none. */
export async function sliceAfter(
  client: Queryable,
  tree: ExecutionTree,
  afterSequence: number,
  limit: number,
): Promise<ExecutionStreamSlice | undefined> {
  await refusedIfErased(client, tree);
  const rows = await rowsOf(client, SLICE, [
    afterSequence,
    tree.tenantId,
    tree.rootExecutionId,
    limit,
  ]);
  const [first] = rows;
  if (first === undefined) return undefined;
  const head = HeadRow.parse(first);
  return {
    // a head with no event after the cursor is one row whose event columns are NULL
    events: rows.filter((row) => Reflect.get(Object(row), "seq") !== null).map(eventOf),
    firstAvailableSequence: head.first_seq,
    lastSequence: head.last_seq,
    isTerminal: head.is_terminal,
  };
}
