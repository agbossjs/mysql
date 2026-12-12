import type { PauseNoticeClaim, PauseNoticeCounts } from "@agboss/core/stores";
import { z } from "zod";
import type { MySqlPool } from "../../connection/pool.js";
import { changesOf, firstRowOf, type Queryable } from "../../connection/query.js";
import { Whole } from "../rows.js";
import { heldClaimOf, MAILBOX } from "./pause-claims.js";
import { assertInstants } from "./pause-instants.js";
import { mailboxRowOf, OF_MAILBOX, UNDELIVERED } from "./pause-notice-rows.js";

/**
 * The delivery of mailboxes after the claim (agbossjs/agboss#935, #910 I9, I10): the head acknowledged, the claim
 * renewed, a failed attempt retried and the mailbox set aside — each only for the claim's token, each atomic on
 * the one mailbox row (the row locked, the claim's token and time compared in the same statement that writes).
 */

const CountRow = z.object({ live: Whole, dead: Whole });

/** The claim's token compared: only the holder writes. A constant of its own (agbossjs/agboss#1302). */
const OF_TOKEN = "AND claim_token = ?";

/** The claim still holds: its time is not over. */
const STILL_HELD = "AND claimed_until > ?";

/** The mailbox of the claim, locked and read while its token holds and its time is not over. */
const HELD_MAILBOX = `SELECT * FROM agboss_pause_notices WHERE ${OF_MAILBOX} ${OF_TOKEN} ${STILL_HELD} FOR UPDATE`;

/** The claim given back after the last notice: the token and its time are null together. */
const RELEASED = ", claim_token = NULL, claimed_until = NULL";

/** The claim a mailbox holds now, read in the transaction that wrote it. */
async function heldClaimIn(
  database: Queryable,
  mailbox: PauseNoticeClaim["mailbox"],
): Promise<PauseNoticeClaim> {
  return heldClaimOf(
    await firstRowOf(database, `SELECT * FROM agboss_pause_notices WHERE ${OF_MAILBOX}`, [
      mailbox.tenantId,
      mailbox.pauseId,
      mailbox.recipient,
    ]),
  );
}

/**
 * The head acknowledged — only for the claim's token while its time is not over: the next notice is
 * the head (its `writtenAt` the mailbox's head time) and due at once; the claim stays while notices
 * remain and is released after the last. `undefined` when none remain or the token was lost.
 */
export async function ackHead(
  pool: MySqlPool,
  claim: PauseNoticeClaim,
  at: Date,
): Promise<PauseNoticeClaim | undefined> {
  const { tenantId, pauseId, recipient } = claim.mailbox;
  assertInstants(MAILBOX, { at });
  return pool.inTransaction(async (database) => {
    const found = await firstRowOf(database, HELD_MAILBOX, [
      tenantId,
      pauseId,
      recipient,
      claim.token,
      at.getTime(),
    ]);
    if (found === undefined) return undefined;
    const stored = mailboxRowOf(found);
    const delivered = stored.delivered + 1;
    const isMore = delivered < stored.notices.length;
    const head = stored.notices[delivered]?.writtenAt;
    await changesOf(
      database,
      `UPDATE agboss_pause_notices SET delivered = ?, attempts = 0, next_attempt_at = ?, problem = NULL,
         head_written_at = ? ${isMore ? "" : RELEASED} WHERE ${OF_MAILBOX}`,
      [delivered, at.getTime(), head?.getTime() ?? null, tenantId, pauseId, recipient],
    );
    return isMore ? heldClaimIn(database, claim.mailbox) : undefined;
  });
}

/**
 * The claim renewed while its receiver runs (agbossjs/agboss#1131), only for the claim's token and
 * while it holds (`claimed_until > at`; a lapsed claim is never revived): held until `at + claimFor`,
 * never earlier than it was. `undefined` when the token was lost.
 */
export async function renewHead(
  pool: MySqlPool,
  claim: PauseNoticeClaim,
  at: Date,
  claimFor: number,
): Promise<PauseNoticeClaim | undefined> {
  const { tenantId, pauseId, recipient } = claim.mailbox;
  const until = new Date(at.getTime() + claimFor);
  assertInstants(MAILBOX, { at, until });
  return pool.inTransaction(async (database) => {
    const changed = await changesOf(
      database,
      `UPDATE agboss_pause_notices SET claimed_until = GREATEST(claimed_until, ?)
       WHERE ${OF_MAILBOX} ${OF_TOKEN} ${STILL_HELD}`,
      [until.getTime(), tenantId, pauseId, recipient, claim.token, at.getTime()],
    );
    if (changed === 0) return undefined;
    return heldClaimIn(database, claim.mailbox);
  });
}

/** A failed attempt, only for the claim's token: one more, due at `nextAttemptAt`, claim released. */
export async function retryHead(
  pool: MySqlPool,
  claim: PauseNoticeClaim,
  nextAttemptAt: Date,
  problem: string,
): Promise<boolean> {
  const { tenantId, pauseId, recipient } = claim.mailbox;
  assertInstants(MAILBOX, { nextAttemptAt });
  const changed = await changesOf(
    pool,
    `UPDATE agboss_pause_notices SET attempts = attempts + 1, next_attempt_at = ?, problem = ?,
       claim_token = NULL, claimed_until = NULL WHERE ${OF_MAILBOX} ${OF_TOKEN}`,
    [nextAttemptAt.getTime(), problem, tenantId, pauseId, recipient, claim.token],
  );
  return changed === 1;
}

/** The mailbox given up, only for the claim's token: dead, never claimed again. */
export async function setAside(
  pool: MySqlPool,
  claim: PauseNoticeClaim,
  problem: string,
): Promise<boolean> {
  const { tenantId, pauseId, recipient } = claim.mailbox;
  const changed = await changesOf(
    pool,
    `UPDATE agboss_pause_notices SET is_dead = 1, problem = ?, claim_token = NULL,
       claimed_until = NULL WHERE ${OF_MAILBOX} ${OF_TOKEN}`,
    [problem, tenantId, pauseId, recipient, claim.token],
  );
  return changed === 1;
}

/** How many mailboxes wait for delivery, how many were set aside. */
export async function countNotices(pool: MySqlPool): Promise<PauseNoticeCounts> {
  const row = await firstRowOf(
    pool,
    `SELECT COUNT(CASE WHEN NOT is_dead AND ${UNDELIVERED} THEN 1 END) AS live,
       COUNT(CASE WHEN is_dead THEN 1 END) AS dead FROM agboss_pause_notices`,
  );
  return CountRow.parse(row);
}
