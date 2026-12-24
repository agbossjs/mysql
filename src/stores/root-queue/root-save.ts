import type { EnqueueRootOutcome, QueuedRootExecution } from "@agboss/core";
import { z } from "zod";
import { changesOf, firstRowOf, rowsOf, type Queryable } from "../../connection/query.js";
import { digestsOf, lockDigests, LockOwner, lockNamesOf } from "../business-key-digests.js";
import { isDuplicateKey } from "../duplicate.js";
import { Flag } from "../rows.js";
import { heldFence } from "../tree-fence.js";
import { BY_KEY, INSERT, rootOf, valuesOf } from "./root-rows.js";

/**
 * Saving a root into `agboss_root_execution_queue` (agbossjs/agboss#1614): the erasure, replay and business-key checks and
 * the insert, in one transaction. Two writers of one business key (or of one root) both find none and both insert: the
 * table's unique keys let one win, and the other's `ER_DUP_ENTRY` sends it back to the decision, which now reads the winner's
 * committed row (`READ COMMITTED` takes a fresh snapshot for each statement).
 */

/** How many times a lost race is decided again: a row that is there is read the second time, so the third is never needed twice in a row. */
const ATTEMPTS = 3;

const ErasedRow = z.object({ is_erased: Flag });

/** Whether the tree's fence row says erased (no row: not erased); read without a lock. */
const ERASED_FENCE = `SELECT erased_at IS NOT NULL AS is_erased FROM agboss_tree_fences
  WHERE tenant_id = ? AND root_execution_id = ?`;

const isErased = async (
  client: Queryable,
  root: Pick<QueuedRootExecution, "tenantId" | "executionId">,
): Promise<boolean> => {
  const row = await firstRowOf(client, ERASED_FENCE, [root.tenantId, root.executionId]);
  return row !== undefined && ErasedRow.parse(row).is_erased;
};

/** The rows of the root's business key: under the current secret's digest and, during a rotation, the previous one's. */
const KEYED = `SELECT * FROM agboss_root_execution_queue WHERE tenant_id = ? AND idempotency_key_digest IN (?, ?)`;

/** The business key of a row that ran out, cleared: it replays nothing, and the key is free again (by the row's key). */
const CLEAR_KEY = `UPDATE agboss_root_execution_queue SET idempotency_key_digest = NULL, fingerprint = NULL,
    idempotency_expires_at = NULL WHERE tenant_id = ? AND execution_id = ?`;

/** What a live business key of `stored` says of the new root: an erased one refused, never replayed; the same input replayed. */
async function storedOutcome(
  client: Queryable,
  stored: QueuedRootExecution,
  root: QueuedRootExecution,
): Promise<EnqueueRootOutcome> {
  if (stored.erased === true || (await isErased(client, stored))) return { kind: "erased" };
  const isSame =
    stored.fingerprint !== undefined &&
    (stored.fingerprint === root.fingerprint || stored.fingerprint === root.previousFingerprint);
  return isSame ? { kind: "replayed", row: stored } : { kind: "conflict" };
}

/** What a live business key of a stored row says of the new root, `undefined` when none is live. */
async function keyedOutcome(
  client: Queryable,
  root: QueuedRootExecution,
  now: number,
): Promise<EnqueueRootOutcome | undefined> {
  if (root.idempotencyKeyDigest === undefined && root.previousKeyDigest === undefined)
    return undefined;
  const rows = await rowsOf(client, KEYED, [
    root.tenantId,
    root.idempotencyKeyDigest ?? null,
    root.previousKeyDigest ?? null,
  ]);
  for (const row of rows) {
    const stored = rootOf(row);
    const until = stored.idempotencyExpiresAt;
    if (until instanceof Date && until.getTime() <= now)
      await changesOf(client, CLEAR_KEY, [stored.tenantId, stored.executionId]);
    else return storedOutcome(client, stored, root);
  }
  return undefined;
}

/** What the rows already there say of the root, `undefined` when it is a new one. */
async function decided(
  client: Queryable,
  root: QueuedRootExecution,
  now: number,
): Promise<EnqueueRootOutcome | undefined> {
  if (await isErased(client, root)) return { kind: "erased" };
  const same = await firstRowOf(client, BY_KEY, [root.tenantId, root.executionId]);
  if (same !== undefined) {
    const stored = rootOf(same);
    return stored.erased === true ? { kind: "erased" } : { kind: "replayed", row: stored };
  }
  return keyedOutcome(client, root, now);
}

/** Takes back the insert of a root whose tree was erased meanwhile. */
const TAKE_BACK =
  "DELETE FROM agboss_root_execution_queue WHERE tenant_id = ? AND execution_id = ?";

/**
 * The insert, then the tree's fence held to the commit (`heldFence`): an erasure marks the same key exclusively, so it
 * either waits for this transaction's commit — and then reaches the row — or has already marked it, which is read here and
 * the row taken back. The insert goes first: of the writers of one root only one is ever at the fence.
 * `undefined` when another writer inserted the root or its key first.
 */
async function inserted(
  client: Queryable,
  root: QueuedRootExecution,
): Promise<EnqueueRootOutcome | undefined> {
  try {
    await changesOf(client, INSERT, valuesOf(root));
  } catch (error) {
    if (isDuplicateKey(error)) return undefined;
    throw error;
  }
  const tree = { tenantId: root.tenantId, rootExecutionId: root.executionId };
  const fence = await heldFence(client, tree, "erased_at IS NOT NULL AS is_erased");
  if (fence !== undefined && ErasedRow.parse(fence).is_erased) {
    await changesOf(client, TAKE_BACK, [root.tenantId, root.executionId]);
    return { kind: "erased" };
  }
  return {
    kind: "enqueued",
    row: rootOf(await firstRowOf(client, BY_KEY, [root.tenantId, root.executionId])),
  };
}

/**
 * While a secret is replaced (agbossjs/agboss#1628) the unique index orders the writers of one digest only: both digests of
 * the root's key are locked, first of all, so of two instances that write under different secrets one queues the root and
 * the other reads it. A key with one digest takes no lock.
 */
async function lockedKey(client: Queryable, root: QueuedRootExecution): Promise<void> {
  const digests = digestsOf(root.idempotencyKeyDigest, root.previousKeyDigest);
  if (digests.length > 1)
    await lockDigests(
      client,
      { tenantId: root.tenantId, name: LockOwner.Root },
      lockNamesOf(LockOwner.Root, digests),
    );
}

/** Saves `root` as `Queued` unless its tree was erased or it is a replay; run inside a transaction. */
export async function savedRoot(
  client: Queryable,
  root: QueuedRootExecution,
  now: number,
): Promise<EnqueueRootOutcome> {
  await lockedKey(client, root);
  for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
    const outcome = (await decided(client, root, now)) ?? (await inserted(client, root));
    if (outcome !== undefined) return outcome;
  }
  throw new Error(
    `the root ${root.executionId} could not be queued: its key kept changing under it`,
  );
}
