import { PauseClosedReason } from "@agboss/core";
import { PauseNoticeKind, StoreError } from "@agboss/core/stores";
import { describe, expect, it } from "vitest";
import { mailboxRowOf } from "../../src/stores/paused/pause-notice-rows.js";

/** A mailbox row read back (agbossjs/agboss#935): every field of a notice kept, a bad time or text refused by name. */
const WRITTEN = "2026-01-05T09:00:00.000Z";

const rowWith = (notices: unknown, text = JSON.stringify(notices)) => ({
  tenant_id: "acme",
  pause_id: "p-1",
  recipient: "listener:audit",
  notices: text,
  delivered: 0,
  attempts: 0,
  next_attempt_at: 1,
  is_dead: 0,
  problem: null,
  claim_token: null,
  claimed_until: null,
});

const failure = (work: () => unknown): Error => {
  try {
    work();
  } catch (error) {
    if (error instanceof Error) return error;
  }
  throw new Error("the row was read");
};

describe("a notice of a stored mailbox", () => {
  it("keeps the times of a close and of a deadline change as Dates, and the actor who changed it", () => {
    const stored = {
      seq: 1,
      kind: PauseNoticeKind.TimeoutChanged,
      writtenAt: WRITTEN,
      closedAt: "2026-01-05T09:10:00.000Z",
      expiresAt: "2026-01-05T11:00:00.000Z",
      previousExpiresAt: "2026-01-05T10:00:00.000Z",
      reason: PauseClosedReason.Cancelled,
      actor: { id: "emp-1", orgId: "org-1" },
      changeReason: "later",
    };

    const [notice] = mailboxRowOf(rowWith([stored])).notices;

    expect(notice).toStrictEqual({
      seq: 1,
      kind: PauseNoticeKind.TimeoutChanged,
      writtenAt: new Date(WRITTEN),
      closedAt: new Date("2026-01-05T09:10:00.000Z"),
      expiresAt: new Date("2026-01-05T11:00:00.000Z"),
      previousExpiresAt: new Date("2026-01-05T10:00:00.000Z"),
      reason: PauseClosedReason.Cancelled,
      actor: { id: "emp-1", orgId: "org-1" },
      changeReason: "later",
    });
  });

  it("has no time it was not written with", () => {
    const [notice] = mailboxRowOf(
      rowWith([{ seq: 1, kind: PauseNoticeKind.Opened, writtenAt: WRITTEN }]),
    ).notices;

    expect(notice).toStrictEqual({
      seq: 1,
      kind: PauseNoticeKind.Opened,
      writtenAt: new Date(WRITTEN),
    });
  });

  it.each(["writtenAt", "closedAt", "expiresAt", "previousExpiresAt"])(
    "refuses a %s that is no canonical time, by its field and as a pause notice",
    (field) => {
      const stored = { seq: 1, kind: PauseNoticeKind.Opened, writtenAt: WRITTEN, [field]: "5 Jan" };

      const error = failure(() => mailboxRowOf(rowWith([stored])));

      expect(error).toBeInstanceOf(StoreError);
      expect(error.message).toContain(field);
      expect(error.message).toContain("pause notice");
    },
  );
});

describe("the notices of a stored mailbox that are not JSON", () => {
  it("are refused as a pause mailbox, by the tenant and the pause", () => {
    const error = failure(() => mailboxRowOf(rowWith(undefined, "[not json")));

    expect(error).toBeInstanceOf(StoreError);
    expect(error.message).toContain("pause mailbox");
    expect(error.message).toContain("acme");
    expect(error.message).toContain("p-1");
  });
});
