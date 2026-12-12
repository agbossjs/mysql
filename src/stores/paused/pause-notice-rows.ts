import { PauseClosedReason } from "@agboss/core";
import {
  instantOfText,
  PauseNoticeKind,
  type PauseMailbox,
  type PauseNotice,
} from "@agboss/core/stores";
import { z } from "zod";
import { Flag, Instant, OptionalInstant, valueOfJson } from "../rows.js";

/**
 * The mailboxes of `MySqlPausedExecutionRepository` (agbossjs/agboss#935): one row per (tenant,
 * pause, recipient) holding its notices in order as a JSON array's text, the delivered count, the attempts,
 * `next_attempt_at`, `head_written_at` (the head notice's `writtenAt`, kept equal by every append and ack), the
 * claim and `is_dead`. Every statement is atomic on its own row; the append runs in the transaction of the change
 * that causes it (its caller holds the pause's row lock, so no two appends of one pause interleave).
 */

/** What the unreadable-time refusal calls a notice. */
const NOTICE = "pause notice";

/** A notice as the JSON keeps it: its times canonical ISO texts, read by `noticeOf`. */
const NoticeRow = z.object({
  seq: z.number(),
  kind: z.enum(PauseNoticeKind),
  writtenAt: z.string(),
  reason: z.enum(PauseClosedReason).optional(),
  closedAt: z.string().optional(),
  expiresAt: z.string().optional(),
  previousExpiresAt: z.string().optional(),
  // `timeout-changed`: who changed the deadline and why, written with the notice so a late delivery names its own change
  actor: z.object({ id: z.string(), orgId: z.string().optional() }).optional(),
  changeReason: z.string().optional(),
  assignees: z.array(z.string()).optional(),
  previousAssignees: z.array(z.string()).optional(),
  previousTarget: z.string().optional(),
  previousChannel: z.string().optional(),
  previousExternalRef: z.string().optional(),
  launch: z.string().optional(),
  errorCode: z.string().optional(),
});

/** A mailbox row as the table gives it, its notices still text. */
export const MailboxRow = z.object({
  tenant_id: z.string(),
  pause_id: z.string(),
  recipient: z.string(),
  notices: z.string(),
  delivered: z.number().int(),
  attempts: z.number().int(),
  next_attempt_at: Instant,
  is_dead: Flag,
  problem: z.string().nullable(),
  claim_token: z.string().nullable(),
  claimed_until: OptionalInstant,
});

/** A mailbox row with its notices read. */
export type StoredMailbox = Omit<z.infer<typeof MailboxRow>, "notices"> & {
  readonly notices: readonly PauseNotice[];
};

/** The time of a notice's text, when it has one: the canonical spelling only, else `StoreError.UnreadableRecord`. */
const instantOf = (text: string | undefined, field: string): Date | undefined =>
  text === undefined ? undefined : instantOfText(text, field, NOTICE);

/** A notice with its times as `Date`s (a text that is no canonical instant is `StoreError.UnreadableRecord`). */
function noticeOf(row: z.infer<typeof NoticeRow>): PauseNotice {
  const { writtenAt, closedAt, expiresAt, previousExpiresAt, ...rest } = row;
  const closed = instantOf(closedAt, "closedAt");
  const expires = instantOf(expiresAt, "expiresAt");
  const previous = instantOf(previousExpiresAt, "previousExpiresAt");
  return {
    ...rest,
    writtenAt: instantOfText(writtenAt, "writtenAt", NOTICE),
    ...(closed === undefined ? {} : { closedAt: closed }),
    ...(expires === undefined ? {} : { expiresAt: expires }),
    ...(previous === undefined ? {} : { previousExpiresAt: previous }),
  };
}

/** The undelivered notices exist: the mailbox waits for delivery. */
export const UNDELIVERED = "delivered < JSON_LENGTH(notices)";

/** One mailbox by its key. */
export const OF_MAILBOX = "tenant_id = ? AND pause_id = ? AND recipient = ?";

/** A row as read back: its notices' text read as JSON, checked. */
export const mailboxRowOf = (row: unknown): StoredMailbox => {
  const parsed = MailboxRow.parse(row);
  const read = valueOfJson("pause mailbox", parsed.notices, {
    tenantId: parsed.tenant_id,
    pauseId: parsed.pause_id,
  });
  const notices = z.array(NoticeRow).parse(read).map(noticeOf);
  return { ...parsed, notices };
};

/** The mailbox a receiver sees. */
export function mailboxOf(row: StoredMailbox): PauseMailbox {
  const head = row.notices[row.delivered]?.writtenAt;
  return {
    tenantId: row.tenant_id,
    pauseId: row.pause_id,
    recipient: row.recipient,
    notices: row.notices,
    delivered: row.delivered,
    attempts: row.attempts,
    nextAttemptAt: row.next_attempt_at,
    ...(head === undefined ? {} : { headWrittenAt: head }),
    isDead: row.is_dead,
    ...(row.problem === null ? {} : { problem: row.problem }),
  };
}
