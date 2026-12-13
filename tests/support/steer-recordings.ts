import type { SteerRecording } from "@agboss/core";

/** A recording of `steerId` on thread `thread`, by `ann`, for owner `owner` when given. */
export const recordingOf = (
  steerId: string,
  thread: string,
  options: { readonly owner?: string; readonly tenantId?: string } = {},
): SteerRecording => ({
  steer: { steerId, maskedInstruction: `go ${steerId}`, createdAt: "2026-12-13T00:00:00.000Z" },
  ...(options.owner === undefined ? {} : { ownerId: options.owner }),
  transition: {
    tenantId: options.tenantId ?? "acme",
    threadId: thread,
    actor: "ann",
    reason: steerId,
  },
});
