import { ErasureKind, type ErasureSelector } from "@agboss/core";

/** The owner, thread and actor-hash columns a selector names: `null` where it has none. */
export const keysOf = (
  selector: ErasureSelector,
): {
  readonly owner: string | null;
  readonly thread: string | null;
  readonly actor: string | null;
} => ({
  owner: selector.kind === ErasureKind.Owner ? selector.ownerId : null,
  thread: selector.kind === ErasureKind.Thread ? selector.threadId : null,
  actor: selector.kind === ErasureKind.Actor ? selector.lookupHash : null,
});
