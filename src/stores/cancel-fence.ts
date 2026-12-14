import { InterruptMode, type NewStatusTransition } from "@agboss/core";
import {
  cancelFencedOf,
  cancelTreeOf,
  erasedFencedOf,
  pauseFencedOf,
  stopFencedOf,
  type CancelFencedKey,
  type EffectKey,
} from "@agboss/core/stores";
import { z } from "zod";
import { changesOf, firstRowOf, type Queryable } from "../connection/query.js";
import { Flag } from "./rows.js";
import { lockedLiveFence, lockedLiveRow } from "./erased-tree.js";
import { appendStatus } from "./status-log.js";
import { STORE_NOW } from "./store-time.js";
import {
  lockedFence,
  rootTokenOf,
  SHARE_LOCK,
  TREE_WHERE,
  WRITE_LOCK,
  type Tree,
} from "./tree-fence.js";

/**
 * The cancel as a fence on MySQL (agbossjs/agboss#909, #1117, #1336): a tree's durable cancel request
 * is `cancel_requested_at` on the tree's fence row (`agboss_tree_fences`) — keyed by the tree's root,
 * never by a child's lease — set once and never cleared.
 *
 * The fence is that row's lock. `requestCancel` locks the row `FOR UPDATE`, which waits for every
 * share lock on it; a fenced write reads the row ONCE after its lease and key checks, `FOR SHARE`, so
 * it either holds the lock before the cancel (the cancel then answers after the write's transaction
 * ends) or reads the committed mark (a locking read at `READ COMMITTED` reads the latest committed
 * row after its wait). A child's key reads its root's row; the row is seeded when there is none, so
 * there is always a row to lock. Lock order: the child's lease row, the effect marks, the fence row;
 * the root lease's token a child's pause check needs is read by a plain unlocked `SELECT`.
 */

const MARK = `UPDATE agboss_tree_fences SET cancel_requested_at = COALESCE(cancel_requested_at, ${STORE_NOW})
  ${TREE_WHERE}`;

const MarkedRow = z.object({ is_marked: Flag });

/**
 * The guards of a bound cancel (agbossjs/agboss#1552), each a constant of its own so the mutation
 * shard drops it: the tree is held, no lift is latched, and its hold is the epoch the caller saw
 * (`hold_epoch` is never reset, so the epoch alone would also match a tree already lifted).
 */
const HELD = "AND hold_reason IS NOT NULL";
const UNLIFTED = "AND lift_at IS NULL";
const AT_EPOCH = "AND hold_epoch = ?";

/**
 * The row of a bound cancel, locked only while it holds the tree at the epoch: InnoDB finds the row
 * by its key, waits for its lock and evaluates the guards on the latest committed version (a locking
 * read at `READ COMMITTED`; a row that does not match is unlocked at once), so the decision is the
 * one under the row's lock. No row: the tree is not held — and none is seeded.
 */
const LOCK_HELD_AT = `SELECT cancel_requested_at IS NOT NULL AS is_marked FROM agboss_tree_fences
  ${TREE_WHERE} ${HELD} ${UNLIFTED} ${AT_EPOCH} ${WRITE_LOCK}`;

/** The writer a refusal names. */
const CANCEL = "requestCancel";

/** What a cancel writes, and the hold epoch it is bound to (agbossjs/agboss#1552), if any. */
interface CancelWrite {
  readonly now: number | null;
  readonly at: Date;
  readonly transition?: NewStatusTransition | undefined;
  readonly expectedHoldEpoch?: number | undefined;
}

/** The locked row's mark: seeded first for a plain cancel; for a bound one never seeded, `undefined` when not held at the epoch. */
async function lockedForCancel(client: Queryable, tree: Tree, write: CancelWrite) {
  const epoch = write.expectedHoldEpoch;
  if (epoch === undefined)
    return MarkedRow.parse(
      await lockedLiveFence(client, tree, CANCEL, "cancel_requested_at IS NOT NULL AS is_marked"),
    );
  // an erased tree refuses first (agbossjs/agboss#1604), its row locked; a bound cancel seeds none
  await lockedLiveRow(client, tree, CANCEL, "1 AS one");
  const row = await firstRowOf(client, LOCK_HELD_AT, [tree.tenantId, tree.rootExecutionId, epoch]);
  return row === undefined ? undefined : MarkedRow.parse(row);
}

/**
 * Marks the tree's cancel in the caller's transaction: once — a repeat changes nothing; an erased
 * tree refuses it (`ExecutionError.Erased`, agbossjs/agboss#1604), bound or not. Bound to a
 * hold epoch, only while the row holds the tree at it with no lift latched; otherwise `false` and
 * nothing written — no seed, no mark, no history.
 */
export async function markCancel(
  client: Queryable,
  tree: Tree,
  write: CancelWrite,
): Promise<boolean> {
  const locked = await lockedForCancel(client, tree, write);
  if (locked === undefined) return false;
  await changesOf(client, MARK, [write.now, tree.tenantId, tree.rootExecutionId]);
  // the mark and its history row are one transaction (#1341d), written only when this call set it
  if (write.transition !== undefined && !locked.is_marked)
    await appendStatus(client, write.transition, write.at);
  return true;
}

/** The one read of a fenced write: the marks and the erasure. */
const FENCE_COLUMNS = `cancel_requested_at IS NOT NULL AS is_cancelled, stop_mode, fenced_through_token,
  erased_at IS NOT NULL AS is_erased`;

const FenceRow = z.object({
  is_cancelled: Flag,
  stop_mode: z.string().nullable(),
  fenced_through_token: z.number().int().nullable(),
  is_erased: Flag,
});

/**
 * The tree's fences of a fenced write, in its transaction, after the lease and the mark and — for an
 * effect — the key's lookup, all from the tree's fence row (read `FOR SHARE`, once, so a child's key
 * is checked against its root): an erased tree → `erasedFencedOf`; a pause fenced the root lease
 * through a token (#1341c) — a write of the root's lease at or below it is stale, and so is a
 * child's while the root's current token is the fenced one → `pauseFencedOf`; an `Immediate` stop
 * with no cancel (#1341b) → `stopFencedOf`; a cancel request and a key that is not an undo's →
 * `cancelFencedOf`. Nothing written or sent.
 */
export async function checkCancel(client: Queryable, key: EffectKey): Promise<void> {
  const tree = cancelTreeOf(key);
  const row = FenceRow.parse(await lockedFence(client, tree, FENCE_COLUMNS, SHARE_LOCK));
  if (row.is_erased) throw erasedFencedOf(key);
  const fenced = row.fenced_through_token;
  if (fenced !== null && (await isStale(client, key, tree, fenced))) throw pauseFencedOf(key);
  if (!row.is_cancelled && row.stop_mode === InterruptMode.Immediate) throw stopFencedOf(key);
  if (key.isCompensation === true) return;
  if (row.is_cancelled) throw cancelFencedOf(key);
}

/** Whether the key's write is below the pause's fence: the root's own by its token, a child's by the root's current one. */
async function isStale(
  client: Queryable,
  key: EffectKey,
  tree: Tree,
  fenced: number,
): Promise<boolean> {
  if (key.leaseExecutionId === tree.rootExecutionId) return key.token <= fenced;
  return fenced >= (await rootTokenOf(client, tree));
}

const ErasedRow = z.object({ is_erased: Flag });

/**
 * The erasure fence alone, for a write that stores a payload but is no new send (an outbound call's
 * result or failure, agbossjs/agboss#1471, D25): the tree's fence row read `FOR SHARE` (seeded when
 * there is none), in the write's own transaction, so a phase 2 that marks the tree erased either
 * waits for the write or is read by it; an erased tree refuses the write.
 */
export async function checkNotErased(client: Queryable, key: EffectKey): Promise<void> {
  await refuseErasedTree(client, cancelTreeOf(key), key);
}

/**
 * The same read for a write that has no effect key (a checkpoint, a pending write): the refusal is
 * the one the core's stores give, `scopeKey` "write", the tree's root as its lease, naming the writer.
 */
export function checkTreeNotErased(client: Queryable, tree: Tree, writer: string): Promise<void> {
  return refuseErasedTree(client, tree, {
    scopeKey: "write",
    tenantId: tree.tenantId,
    leaseExecutionId: tree.rootExecutionId,
    rootExecutionId: tree.rootExecutionId,
    token: 0,
    name: writer,
  });
}

async function refuseErasedTree(
  client: Queryable,
  tree: Tree,
  refusal: CancelFencedKey,
): Promise<void> {
  const row = await lockedFence(client, tree, "erased_at IS NOT NULL AS is_erased", SHARE_LOCK);
  if (ErasedRow.parse(row).is_erased) throw erasedFencedOf(refusal);
}
