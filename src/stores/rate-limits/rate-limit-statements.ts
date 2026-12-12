import { z } from "zod";
import { changesOf, firstRowOf, type Queryable } from "../../connection/query.js";
import { Num } from "../rows.js";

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

/** Sweeps the key's expired slots (`expires_at <= now`). */
const SWEEP_SLOTS = `DELETE FROM agboss_rate_limit_slots WHERE expires_at <= ? ${OWN_SLOTS}`;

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
  await changesOf(client, SWEEP_SLOTS, [now, slot.key]);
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

/** Forgets the key's buckets at or before `since`: they left the window. */
export const forgetBefore = (client: Queryable, key: string, since: number): Promise<number> =>
  changesOf(
    client,
    `DELETE FROM agboss_rate_limit_window_buckets WHERE counted_at <= ? ${OWN_BUCKETS}`,
    [since, key],
  );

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
