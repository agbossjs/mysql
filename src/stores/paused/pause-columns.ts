import type { PauseRecord } from "@agboss/core";
import { jsonOf } from "../rows.js";

/**
 * The columns of `agboss_pauses` that mirror a pause's record (agbossjs/mysql#2): MySQL has no generated
 * expression over the record's JSON text that an index can use, so the store writes each column from the record in
 * every insert and every update — a close that cleared the poll in the record (the core's `withoutPoll`) clears the
 * poll columns in the same statement and the pending-poll index never holds a closed pause. The columns the scans
 * and the filters read are these: the status, the resolution time, the deadline and the reminder, the target, the
 * channel and the external reference, the assignees (a JSON array with a multi-valued index), the re-send look's
 * `asked_at`, `is_sent` and `is_reassignment`, the retention's `reassigned_to`, and the six poll columns (timer
 * metadata only). The record itself goes last, then `actor_ids`: the actor ids the record names (agbossjs/agboss#1471),
 * as the write guard left it.
 */
export const PAUSE_COLUMNS = [
  "status",
  "resolved_at",
  "expires_at",
  "remind_at",
  "target",
  "channel",
  "external_ref",
  "assignees",
  "asked_at",
  "is_sent",
  "is_reassignment",
  "reassigned_to",
  "next_poll_at",
  "poll_claimed_until",
  "poll_claim_token",
  "poll_attempts",
  "poll_consecutive_failures",
  "last_polled_at",
  "record",
  "actor_ids",
] as const;

/** The `SET` list of an update of every mirrored column. */
export const SET_COLUMNS = PAUSE_COLUMNS.map((column) => `${column} = ?`).join(", ");

/** The columns of an insert, the key's four first. */
export const INSERT_COLUMNS = `tenant_id, pause_id, step_key, root_execution_id, ${PAUSE_COLUMNS.join(", ")}`;

/** The placeholders of an insert of `INSERT_COLUMNS`. */
export const INSERT_PLACEHOLDERS = [...Array<string>(4 + PAUSE_COLUMNS.length).fill("?")].join(
  ", ",
);

/** A time column's value: the epoch ms, or `null`. */
const msOf = (date: Date | undefined): number | null =>
  date === undefined ? null : date.getTime();

/** The record as the text its column keeps. */
export const recordTextOf = (pause: PauseRecord): string => jsonOf(pause);

/** The values of `PAUSE_COLUMNS`, in their order, of `pause` (as the write guard left it), its record's `text` and the ids it names. */
export const columnValuesOf = (
  pause: PauseRecord,
  text: string,
  ids: readonly string[],
): readonly unknown[] => [
  pause.status,
  msOf(pause.resolvedAt),
  msOf(pause.expiresAt),
  msOf(pause.remindAt),
  pause.target,
  pause.channel ?? null,
  pause.externalRef ?? null,
  pause.assignees === undefined ? null : jsonOf(pause.assignees),
  pause.askedAt.getTime(),
  pause.isSent,
  pause.reassignedFrom !== undefined,
  pause.reassignedTo ?? null,
  msOf(pause.nextPollAt),
  msOf(pause.pollClaimedUntil),
  pause.pollClaimToken ?? null,
  pause.pollAttempts ?? null,
  pause.pollConsecutiveFailures ?? null,
  msOf(pause.lastPolledAt),
  text,
  jsonOf(ids),
];
