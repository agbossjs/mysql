import { erasedFencedOf } from "@agboss/core/stores";
import { z } from "zod";
import { firstRowOf, type Queryable } from "../connection/query.js";
import { Flag } from "./rows.js";
import { lockedFence, TREE_WHERE, WRITE_LOCK, type Tree } from "./tree-fence.js";

/**
 * An erased tree's fence row takes no write but `markErased`'s (agbossjs/agboss#1604, #1471 decision
 * 25): a pause, a cancel, a stop, an unpause, the framework's hold raised, latched or cleared and a
 * directive cleared are refused with `ExecutionError.Erased`, naming the tree and the writer, never a
 * value — nothing written: no mark, no reason, no history row. The check is the write's first read,
 * the row locked `FOR UPDATE` in the write's own transaction, so `markErased` (which locks the same
 * row) either waits for the write or is read by it.
 */

/** The flag every guarded read adds to its columns. */
const ERASED = "erased_at IS NOT NULL AS is_erased";

const ErasedRow = z.object({ is_erased: Flag });

/** The refusal of `writer`'s write on an erased tree: the core's (`scopeKey` "write", the tree's root as its lease). */
export const erasedWriteOf = (tree: Tree, writer: string): Error =>
  erasedFencedOf({
    scopeKey: "write",
    tenantId: tree.tenantId,
    leaseExecutionId: tree.rootExecutionId,
    rootExecutionId: tree.rootExecutionId,
    token: 0,
    name: writer,
  });

/** `row` as it was read, unless it says erased: then `writer` is refused. */
function unlessErased(row: unknown, tree: Tree, writer: string): unknown {
  if (ErasedRow.parse(row).is_erased) throw erasedWriteOf(tree, writer);
  return row;
}

/**
 * The tree's row with `columns`, seeded when there is none and locked for writing (`lockedFence`), for
 * a write that marks it; `writer` refused when the row is erased.
 */
export async function lockedLiveFence(
  client: Queryable,
  tree: Tree,
  writer: string,
  columns: string,
): Promise<unknown> {
  return unlessErased(
    await lockedFence(client, tree, `${columns}, ${ERASED}`, WRITE_LOCK),
    tree,
    writer,
  );
}

/**
 * The tree's row with `columns`, locked for writing and never seeded, for a write that changes only a
 * row there is (an unpause, a hold's latch or clear): `undefined` when there is none; `writer` refused
 * when the row is erased.
 */
export async function lockedLiveRow(
  client: Queryable,
  tree: Tree,
  writer: string,
  columns: string,
): Promise<unknown> {
  const row = await firstRowOf(
    client,
    `SELECT ${columns}, ${ERASED} FROM agboss_tree_fences ${TREE_WHERE} ${WRITE_LOCK}`,
    [tree.tenantId, tree.rootExecutionId],
  );
  return row === undefined ? undefined : unlessErased(row, tree, writer);
}
