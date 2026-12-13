import {
  ErasureInProgressError,
  ExecutionError,
  StatusTrigger,
  ThreadStatus,
  type ExecutionTree,
  type NewStatusTransition,
  type PendingSteer,
  type SteerClaim,
  type SteerRecording,
  type SteerTransition,
  type ThreadStatusTransition,
} from "@agboss/core";
import { erasedFencedOf, parsedStoredJson } from "@agboss/core/stores";
import { z } from "zod";

/**
 * The rules every store applies to a tree's pending directive (agbossjs/agboss#1529), restated from
 * the core's `steer-rows.ts` — its public entries carry the types and errors, not the rules (as
 * `status-log.ts` restates the record transitions): what refuses a steer and in which order, the
 * status-history row it writes, what a claim decides, and the directive read back from its column.
 */

/** What a steer's checks read of the tree's fence row (locked). */
export interface SteerFence {
  readonly is_erased: boolean;
  readonly is_cancelled: boolean;
  readonly is_stopped: boolean;
  readonly is_held: boolean;
  readonly owner_id: string | null;
  readonly thread_id: string | null;
}

/** The keys an erasure block is asked by. */
export interface SteerKeys {
  readonly tenantId: string;
  readonly ownerId: string | undefined;
  readonly threadId: string | undefined;
}

/** `ExecutionError.Erased` for a tree erased for good: no directive is ever written on it. */
function assertNotErased(tree: ExecutionTree, fence: SteerFence): void {
  if (!fence.is_erased) return;
  const { tenantId, rootExecutionId } = tree;
  throw erasedFencedOf({
    scopeKey: "steer",
    tenantId,
    leaseExecutionId: rootExecutionId,
    rootExecutionId,
    token: 0,
    name: "recordSteer",
  });
}

/** `AlreadyTerminal` for a tree being cancelled or stopped, `Held` for one the framework holds. */
function assertMoving(fence: SteerFence): void {
  if (fence.is_cancelled || fence.is_stopped)
    throw new ExecutionError.AlreadyTerminal({
      message: `the execution is being ${fence.is_cancelled ? "cancelled" : "stopped"}: it takes no directive`,
    });
  if (fence.is_held)
    throw new ExecutionError.Held({
      message: "the execution is held by the framework: lift the hold before steering it",
    });
}

/**
 * Throws why the tree takes no directive — in agbossjs/agboss#1336 Decision 46's order: erased for
 * good, an erasure in phase 1 (of the keys the call names or the row keeps), a cancel or stop under
 * way, the framework's hold — or returns.
 */
export async function assertSteerable(
  tree: ExecutionTree,
  recording: Pick<SteerRecording, "ownerId" | "transition">,
  fence: SteerFence,
  isBlocked: (keys: SteerKeys) => Promise<boolean>,
): Promise<void> {
  assertNotErased(tree, fence);
  const { tenantId } = tree;
  const given = { tenantId, ownerId: recording.ownerId, threadId: recording.transition.threadId };
  const kept = {
    tenantId,
    ownerId: fence.owner_id ?? undefined,
    threadId: fence.thread_id ?? undefined,
  };
  if ((await isBlocked(given)) || (await isBlocked(kept))) throw new ErasureInProgressError();
  assertMoving(fence);
}

/** The status-history row of a steer: the thread's last status kept, the trigger `steer`, the actor guarded on write. */
export const steerStatusRowOf = (
  last: ThreadStatusTransition | undefined,
  transition: SteerTransition,
): NewStatusTransition => ({
  tenantId: transition.tenantId,
  threadId: transition.threadId,
  toStatus: last?.toStatus ?? ThreadStatus.Running,
  trigger: StatusTrigger.Steer,
  actor: transition.actor,
  reason: transition.reason,
});

/**
 * What a claim of `steerId` by `claimKey` makes of the stored directive: the claim, and the
 * directive to store (unchanged on a replay); `undefined` when it is not the pending one or another
 * call claimed it.
 */
export function claimedSteerOf(
  stored: PendingSteer | undefined,
  steerId: string,
  claimKey: string,
): SteerClaim | undefined {
  if (stored?.steerId !== steerId) return undefined;
  if (stored.claimKey === undefined) return { steer: { ...stored, claimKey }, isFirst: true };
  return stored.claimKey === claimKey ? { steer: stored, isFirst: false } : undefined;
}

const PendingSteerJson = z.strictObject({
  steerId: z.string(),
  maskedInstruction: z.string(),
  sealedInstruction: z.string().optional(),
  targetAgent: z.string().optional(),
  createdAt: z.string(),
  claimKey: z.string().optional(),
});

/**
 * The directive of a row's `pending_steer` (the JSON text `JSON.stringify` wrote): `undefined` for
 * `NULL`, `StoreError.UnreadableRecord` (naming the tree, never the value) for one this version did
 * not write.
 */
export function pendingSteerOfText(
  text: string | null,
  tree: ExecutionTree,
): PendingSteer | undefined {
  if (text === null) return undefined;
  const ids = { tenantId: tree.tenantId, rootExecutionId: tree.rootExecutionId };
  return parsedStoredJson({ what: "pending steer", text, ids, schema: PendingSteerJson });
}
