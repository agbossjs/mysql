import { z } from "zod";
import { changesOf, firstRowOf, rowsOf, type Queryable } from "../../connection/query.js";
import { Num, Whole } from "../rows.js";

/**
 * The statements of `MySqlRateLimitRepository` (agbossjs/agboss#483). Every time is the framework
 * `Clock`'s, passed as a parameter (epoch ms) — never the database's.
 */

/**
 * What makes the key's row the transaction's own: an upsert that changes nothing takes the row's
 * exclusive lock whether it inserts the row or finds it (never `INSERT IGNORE` + `FOR UPDATE`: two
 * shared locks upgrading deadlock). A constant of its own, so the mutation shard drops it
 * (agbossjs/agboss#1302): without it the insert of a key that exists fails.
 */
const TAKE_EXISTING = "ON DUPLICATE KEY UPDATE limit_key = limit_key";
const LOCK_KEY = `INSERT INTO agboss_rate_limit_keys (limit_key) VALUES (?) ${TAKE_EXISTING}`;

/** The slots, and the buckets, of one key only: a statement of a key never touches another's. */
const OWN_SLOTS = "AND slot_key = ?";
const OWN_BUCKETS = "AND window_key = ?";

/** One slot: a release frees the slot it names, not the others. */
export const OF_SLOT = "WHERE slot_id = ?";

/**
 * Locks the key's row for the rest of the transaction, making it first when the key is new — an
 * insert another instance makes at the same time is waited for, then taken in turn: another
 * instance's count of the key waits, another key's does not.
 */
export async function lockKey(client: Queryable, key: string): Promise<void> {
  await changesOf(client, LOCK_KEY, [key]);
}

/** The key's expired slots (`expires_at <= now`), read without a lock: under the key's lock no slot of it is taken. */
const EXPIRED_SLOTS = `SELECT slot_id FROM agboss_rate_limit_slots WHERE expires_at <= ? ${OWN_SLOTS}
  ORDER BY expires_at, slot_id`;

/**
 * One expired slot swept by its whole primary key, while it is still expired (a `renew` may have extended it
 * meanwhile): a locking range (`slot_key = ? AND expires_at <= ?`) locks the row past its end — the key's first
 * valid slot, or another key's first slot — and a range that is most of the table is a scan of it, so the sweep
 * waited for a slot another instance's `acquire`, `renew` or `release` held (agbossjs/mysql#4).
 */
const SWEEP_SLOT = `DELETE FROM agboss_rate_limit_slots ${OF_SLOT} AND expires_at <= ?`;

const SlotRow = z.object({ slot_id: z.string() });

/** Sweeps the key's expired slots, each by its key. */
async function sweepSlots(client: Queryable, key: string, now: number): Promise<void> {
  for (const row of await rowsOf(client, EXPIRED_SLOTS, [now, key]))
    await changesOf(client, SWEEP_SLOT, [SlotRow.parse(row).slot_id, now]);
}

/** How many slots of the key are valid (`expires_at > now`). */
const VALID_SLOTS = `SELECT COUNT(*) AS valid FROM agboss_rate_limit_slots
  WHERE slot_key = ? AND expires_at > ?`;

const INSERT_SLOT = `INSERT INTO agboss_rate_limit_slots (slot_id, slot_key, holder_instance_id, expires_at)
  VALUES (?, ?, ?, ?)`;

const Valid = z.object({ valid: Num });

/** A slot to take: its id, its key, the instance that holds it and when it expires (epoch ms). */
export interface NewSlot {
  readonly slotId: string;
  readonly key: string;
  readonly holderInstanceId: string;
  readonly expiresAt: number;
}

/**
 * Takes a slot under a count check, under the key's lock: the key's expired slots are swept, and
 * the new one inserted only while fewer than `maxSlots` are valid. `true` when it took the slot.
 */
export async function tookSlot(
  client: Queryable,
  slot: NewSlot,
  maxSlots: number,
  now: number,
): Promise<boolean> {
  await sweepSlots(client, slot.key, now);
  const { valid } = Valid.parse(await firstRowOf(client, VALID_SLOTS, [slot.key, now]));
  if (valid >= maxSlots) return false;
  await changesOf(client, INSERT_SLOT, [
    slot.slotId,
    slot.key,
    slot.holderInstanceId,
    slot.expiresAt,
  ]);
  return true;
}

/** Extends a slot still valid; an expired one (its place may be given away) is not revived. */
export const RENEW_SLOT = `UPDATE agboss_rate_limit_slots SET expires_at = ?
  WHERE slot_id = ? AND expires_at > ?`;

/** Keeps the later of the stored pause and the new one. */
export const PAUSE = `INSERT INTO agboss_rate_limit_pauses (pause_key, paused_until)
  VALUES (?, ?) AS incoming
  ON DUPLICATE KEY UPDATE paused_until = GREATEST(agboss_rate_limit_pauses.paused_until, incoming.paused_until)`;

const Total = z.object({ total: Num.nullable() });

/** What the key's buckets inside the window (`counted_at > since`) hold together. */
export async function windowTotal(
  database: Queryable,
  key: string,
  since: number,
): Promise<number> {
  const row = await firstRowOf(
    database,
    `SELECT SUM(amount) AS total FROM agboss_rate_limit_window_buckets
     WHERE window_key = ? AND counted_at > ?`,
    [key, since],
  );
  return Total.parse(row).total ?? 0;
}

/** The key's buckets at or before `since`, read without a lock: under the key's lock none of it is counted. */
const LEFT_BUCKETS = `SELECT counted_at FROM agboss_rate_limit_window_buckets WHERE counted_at <= ? ${OWN_BUCKETS}
  ORDER BY counted_at`;

/**
 * One bucket forgotten by its whole primary key: a locking range (`window_key = ? AND counted_at <= ?`) locks
 * the row past its end — the key's first bucket in the window, or another key's first bucket — so the count of
 * one key waited for another key's count in flight (agbossjs/mysql#4).
 */
const FORGET_BUCKET = `DELETE FROM agboss_rate_limit_window_buckets WHERE counted_at = ? ${OWN_BUCKETS}`;

const BucketRow = z.object({ counted_at: Whole });

/** Forgets the key's buckets at or before `since`, each by its key: they left the window. */
export async function forgetBefore(client: Queryable, key: string, since: number): Promise<void> {
  for (const row of await rowsOf(client, LEFT_BUCKETS, [since, key]))
    await changesOf(client, FORGET_BUCKET, [BucketRow.parse(row).counted_at, key]);
}

/** Adds `amount` to the key's bucket of this Clock millisecond. */
export const countInBucket = (
  client: Queryable,
  key: string,
  now: number,
  amount: number,
): Promise<number> =>
  changesOf(
    client,
    `INSERT INTO agboss_rate_limit_window_buckets (window_key, counted_at, amount)
     VALUES (?, ?, ?) AS incoming
     ON DUPLICATE KEY UPDATE amount = agboss_rate_limit_window_buckets.amount + incoming.amount`,
    [key, now, amount],
  );
