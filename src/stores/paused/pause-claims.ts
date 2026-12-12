import { randomUUID } from "node:crypto";
import type { PauseNoticeClaim, SetAsideMailbox } from "@agboss/core/stores";
import { z } from "zod";
import type { MySqlPool } from "../../connection/pool.js";
import { changesOf, rowsOf, type Queryable } from "../../connection/query.js";
import { Instant } from "../rows.js";
import { assertInstants } from "./pause-instants.js";
import { mailboxOf, mailboxRowOf, OF_MAILBOX, UNDELIVERED } from "./pause-notice-rows.js";

/**
 * The claims of mailboxes (agbossjs/agboss#935, #910 I9, I10): picked with `FOR UPDATE SKIP LOCKED` and written in
 * the one transaction — two instances never claim one mailbox, a locked one is passed over, not waited for — then
 * acknowledged, retried and set aside only for the claim's token (`pause-delivery-rows.ts`).
 */

/** What the refusal of a time of a mailbox statement calls the record. */
export const MAILBOX = "pause mailbox";

/** The key of a mailbox row, for setting it aside when its notices do not read. */
const MailboxKey = z.object({ tenant_id: z.string(), pause_id: z.string(), recipient: z.string() });

const StaleRow = MailboxKey.extend({ head_written_at: Instant });

/** The problem a mailbox row that does not read is set aside with. */
export const UNREADABLE_MAILBOX = "unreadable mailbox";

/**
 * The pass over a row another statement holds (never waited for): two instances pick disjoint mailboxes. A
 * constant of its own, so the mutation shard drops it (agbossjs/agboss#1302).
 */
const SKIP_LOCKED = "SKIP LOCKED";

/** The row lock of a statement that picks mailboxes. A constant of its own, as `SKIP_LOCKED`. */
const ROW_LOCK = `FOR UPDATE ${SKIP_LOCKED}`;

/** A mailbox set aside is never set aside again: its first problem stays. */
const NOT_DEAD = "AND NOT is_dead";

/** Placeholders for a list of `count` values; the list is never empty (the caller returns first). */
const placeholders = (count: number): string => Array<string>(count).fill("?").join(", ");

/** What an `UPDATE` that sets a claim leaves: the token and its time. */
const Held = z.object({ claim_token: z.string(), claimed_until: Instant });

/** The claim a row holds (the row as the claim statement left it). */
export function heldClaimOf(row: unknown): PauseNoticeClaim {
  const { claim_token: token, claimed_until: until } = Held.parse(row);
  return { mailbox: mailboxOf(mailboxRowOf(row)), token, until };
}

const SET_ASIDE_UNREADABLE = `UPDATE agboss_pause_notices SET is_dead = 1, problem = ?, claim_token = NULL,
  claimed_until = NULL WHERE ${OF_MAILBOX}`;

const CLAIM = `UPDATE agboss_pause_notices SET claim_token = ?, claimed_until = ? WHERE ${OF_MAILBOX}`;

/**
 * The claims of the rows picked, each under a fresh token. A row that does not read (a notice kind no code writes
 * any more, damage) is set aside as dead with its problem — one bad row never fails the claim of the others, as the
 * core's SQLite store does. A row whose key is unreadable too is the statement's failure, never swallowed.
 */
async function claimsOf(
  database: Queryable,
  rows: readonly unknown[],
  until: number,
): Promise<PauseNoticeClaim[]> {
  const claims: PauseNoticeClaim[] = [];
  for (const row of rows) {
    const key = MailboxKey.parse(row);
    const keyValues = [key.tenant_id, key.pause_id, key.recipient];
    const token = randomUUID();
    try {
      claims.push(heldClaimOf({ ...(row as object), claim_token: token, claimed_until: until }));
    } catch {
      await changesOf(database, SET_ASIDE_UNREADABLE, [UNREADABLE_MAILBOX, ...keyValues]);
      continue;
    }
    await changesOf(database, CLAIM, [token, until, ...keyValues]);
  }
  return claims;
}

/** Claims up to `limit` due mailboxes of `recipients`, oldest due first, each under a fresh token. */
export async function claimDue(
  pool: MySqlPool,
  at: Date,
  limit: number,
  claimFor: number,
  recipients: readonly string[],
): Promise<readonly PauseNoticeClaim[]> {
  const until = new Date(at.getTime() + claimFor);
  assertInstants(MAILBOX, { at, until });
  if (recipients.length === 0) return [];
  return pool.inTransaction(async (database) => {
    const rows = await rowsOf(
      database,
      `SELECT * FROM agboss_pause_notices
       WHERE NOT is_dead AND ${UNDELIVERED} AND next_attempt_at <= ?
         AND (claimed_until IS NULL OR claimed_until <= ?) AND recipient IN (${placeholders(recipients.length)})
       ORDER BY next_attempt_at LIMIT ? ${ROW_LOCK}`,
      [at.getTime(), at.getTime(), ...recipients, limit],
    );
    return claimsOf(database, rows, until.getTime());
  });
}

/**
 * Sets aside, at most `limit`, the live unclaimed mailboxes whose head was written before `before`.
 * A mailbox whose notices were all delivered is none of them without a clause of its own: its last
 * acknowledgement set `head_written_at` to NULL (there is no head), which is never before anything.
 */
export async function setAsideStale(
  pool: MySqlPool,
  before: Date,
  at: Date,
  problem: string,
  limit: number,
): Promise<readonly SetAsideMailbox[]> {
  assertInstants(MAILBOX, { before, at });
  return pool.inTransaction(async (database) => {
    const rows = z.array(StaleRow).parse(
      await rowsOf(
        database,
        `SELECT tenant_id, pause_id, recipient, head_written_at FROM agboss_pause_notices
         WHERE head_written_at < ? AND (claimed_until IS NULL OR claimed_until <= ?) ${NOT_DEAD}
         ORDER BY head_written_at LIMIT ? ${ROW_LOCK}`,
        [before.getTime(), at.getTime(), limit],
      ),
    );
    for (const row of rows)
      await changesOf(
        database,
        `UPDATE agboss_pause_notices SET is_dead = 1, problem = ?, claim_token = NULL, claimed_until = NULL
         WHERE ${OF_MAILBOX}`,
        [problem, row.tenant_id, row.pause_id, row.recipient],
      );
    return [...rows]
      .sort((a, b) => a.head_written_at.getTime() - b.head_written_at.getTime())
      .map((row) => ({ tenantId: row.tenant_id, pauseId: row.pause_id, recipient: row.recipient }));
  });
}
