import type { ExecutionTree } from "@agboss/core/stores";
import { z } from "zod";
import { changesOf, firstRowOf, type Queryable } from "../connection/query.js";
import { insertedUnlessDuplicate } from "./duplicate.js";

/**
 * The fence row of a tree (`agboss_tree_fences`, agbossjs/agboss#1336): its seed, its locked reads
 * and the inheritance of the fence by a lease taken back. A locking read of a row that is not there
 * locks nothing (at `READ COMMITTED` there is no gap lock), so every reader and writer of a mark
 * locks a row that exists: it reads the row locked, and only when there is none seeds it and reads
 * again. A write lock is taken by the seed itself when it inserts (`INSERT … ON DUPLICATE KEY
 * UPDATE` takes the row's exclusive lock whether it inserts or finds it), never by a plain
 * insert first — that takes a shared lock on a row that exists, and two writers upgrading their
 * shared locks would deadlock.
 *
 * The global lock order of a transaction that takes more than one (agbossjs/postgres#92,
 * agbossjs/mysql#2 spec 2): the child's lease row, `agboss_fenced_effect_marks`, an effect's business
 * key (each digest of it, `business-key-digests.ts`), this row, the thread's lock, a call's business
 * key (the same, under lock rows of its own); the root lease's token is read by a plain unlocked
 * `SELECT`, never locked from here. A queued root's business key is the first lock of its transaction.
 */

export type Tree = Pick<ExecutionTree, "tenantId" | "rootExecutionId">;

/**
 * The write lock of a mark, and the share lock of a fenced write's read: a constant of its own, so
 * the mutation shard drops each (agbossjs/agboss#1302).
 */
export const WRITE_LOCK = "FOR UPDATE";
export const SHARE_LOCK = "FOR SHARE";

/** The tree's row: the root's own key. */
export const TREE_WHERE = "WHERE tenant_id = ? AND root_execution_id = ?";

/** Seeds the tree's row when there is none; a row there is locked for writing, unchanged. */
const SEED_LOCKED = `INSERT INTO agboss_tree_fences (tenant_id, root_execution_id) VALUES (?, ?) AS incoming
  ON DUPLICATE KEY UPDATE tenant_id = incoming.tenant_id`;

/**
 * Seeds the tree's row when there is none (a duplicate read as there: the failed insert holds a
 * shared lock on the row, as the reader that then reads it `FOR SHARE` does anyway).
 */
const SEED_SHARED = `INSERT INTO agboss_tree_fences (tenant_id, root_execution_id) VALUES (?, ?)`;

const keyOf = (tree: Tree): readonly [string, string] => [tree.tenantId, tree.rootExecutionId];

/**
 * The tree's row read with `columns` under `lock`, seeded first when there is none: the row is
 * locked for the caller's transaction (`WRITE_LOCK`: exclusive, `SHARE_LOCK`: shared).
 */
export async function lockedFence(
  client: Queryable,
  tree: Tree,
  columns: string,
  lock: string,
): Promise<unknown> {
  const read = `SELECT ${columns} FROM agboss_tree_fences ${TREE_WHERE} ${lock}`;
  const found = await firstRowOf(client, read, keyOf(tree));
  if (found !== undefined) return found;
  if (lock === WRITE_LOCK) await changesOf(client, SEED_LOCKED, keyOf(tree));
  else await insertedUnlessDuplicate(client, SEED_SHARED, keyOf(tree));
  return firstRowOf(client, read, keyOf(tree));
}

/**
 * The tree's row read with `columns` under the share lock, or `undefined` when it has none — and then none is left: the
 * key is locked by a row seeded and deleted in the caller's transaction (its exclusive lock lasts to the commit), so a
 * writer of a mark waits for the commit all the same. For a write that is no claim (a queued root, agbossjs/agboss#1614):
 * a fence row left behind would name a tree that never ran.
 */
export async function heldFence(client: Queryable, tree: Tree, columns: string): Promise<unknown> {
  const read = `SELECT ${columns} FROM agboss_tree_fences ${TREE_WHERE} ${SHARE_LOCK}`;
  const found = await firstRowOf(client, read, keyOf(tree));
  if (found !== undefined) return found;
  if (!(await insertedUnlessDuplicate(client, SEED_SHARED, keyOf(tree))))
    return firstRowOf(client, read, keyOf(tree));
  await changesOf(client, `DELETE FROM agboss_tree_fences ${TREE_WHERE}`, keyOf(tree));
  return undefined;
}

/** Seeds the tree's fence row when there is none, and locks it for writing. */
export async function seedFence(client: Queryable, tree: Tree): Promise<void> {
  await lockedFence(client, tree, "1 AS one", WRITE_LOCK);
}

/**
 * The root lease's current token, read by a plain `SELECT` that takes no lock (a pause or a hold
 * fences the root's token as it is when the write runs; a lease taken meanwhile inherits the fence
 * itself, `inheritFence`): 0 when the root has no lease row yet.
 */
export const ROOT_TOKEN = `SELECT COALESCE((SELECT l.token FROM agboss_execution_leases l
  WHERE l.tenant_id = ? AND l.root_execution_id = ?), 0) AS token`;

const RootToken = z.object({ token: z.number().int() });

/** The root lease's token, read by `ROOT_TOKEN` (no lock); 0 when the root has no lease row yet. */
export async function rootTokenOf(client: Queryable, tree: Tree): Promise<number> {
  return RootToken.parse(await firstRowOf(client, ROOT_TOKEN, keyOf(tree))).token;
}

/**
 * A lease taken back at `token` (`reclaim`, a cluster sync) under an `Immediate` pause or a framework
 * hold inherits the fence, in the lease's own transaction and after its row was written: the fence
 * row is seeded when there is none and locked (`seedFence`) — waiting for a pause or a hold being
 * written, whose read of the lease token may have been before this lease's commit — then written, so
 * either that write saw this token, or this one sees that mark. A row that is not there yet is seeded
 * here too: at READ COMMITTED a locking read of a missing row locks nothing, and a pause seeding the
 * row a moment later would read the token before this lease's commit and fence the old one — the
 * seeded row makes that pause wait for this commit (agbossjs/mysql#3). The fence only rises.
 */
export async function inheritFence(client: Queryable, tree: Tree, token: number): Promise<void> {
  await seedFence(client, tree);
  await changesOf(
    client,
    `UPDATE agboss_tree_fences SET fenced_through_token = GREATEST(COALESCE(fenced_through_token, 0), ?)
     ${TREE_WHERE}
       AND ((is_externally_paused AND external_pause_mode = 'immediate') OR hold_reason IS NOT NULL)`,
    [token, ...keyOf(tree)],
  );
}
