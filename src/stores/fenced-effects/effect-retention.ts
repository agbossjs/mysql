import { z } from "zod";
import { changesOf, firstRowOf, rowsOf, type Queryable } from "../../connection/query.js";

/**
 * The retention of `MySqlFencedEffectRepository.deleteExpired` (agbossjs/mysql#4). Every
 * lock and every removal names one row by its whole primary key: a locking read or a `DELETE` locks (and waits
 * for) every row it scans, and by a range or with no predicate at all the optimizer answers with a scan of the
 * table, or a range that locks the row past its end — on MySQL 8.4 the sweep waited for a live effect's mark,
 * its business key's lock row or a result another session held, and failed with ER_LOCK_WAIT_TIMEOUT (1205).
 * Which rows are candidates is read without a lock; each is removed by its key, its condition read again on the
 * locked row.
 */

const Hash = z.instanceof(Buffer);

/** An expiring table: its primary key's columns and how its row's key is read. */
interface Expiring {
  readonly table: string;
  readonly key: readonly string[];
  readonly row: z.ZodType<Record<string, string | Buffer>>;
}

/** The tables a retention empties of what expired, the marks last (a scope's mark keeps its keys' latest expiry). */
const EXPIRING: readonly Expiring[] = [
  {
    table: "agboss_fenced_effect_results",
    key: ["scope_hash", "idempotency_hash", "name"],
    row: z.object({ scope_hash: Hash, idempotency_hash: Hash, name: z.string() }),
  },
  {
    table: "agboss_fenced_effect_business_results",
    key: ["tenant_id", "name", "business_key"],
    row: z.object({ tenant_id: z.string(), name: z.string(), business_key: z.string() }),
  },
  { table: "agboss_fenced_effect_marks", key: ["scope_hash"], row: z.object({ scope_hash: Hash }) },
];

/** What expired: a row with an `expires_at` that has come; one with none (`Ttl.Forever`) never. */
const EXPIRED = "expires_at IS NOT NULL AND expires_at <= ?";

/**
 * The candidate's expiry read again on its locked row: a mark a live effect raised meanwhile (its expiry the
 * latest of its keys') waited for and kept. A guard of its own, so the mutation shard drops it.
 */
const STILL_EXPIRED = `AND ${EXPIRED}`;

const whereKey = (key: readonly string[]): string =>
  key.map((column) => `${column} = ?`).join(" AND ");

/** The candidates of `table`: read without a lock. */
const expiredKeysOf = ({ table, key }: Expiring): string =>
  `SELECT ${key.join(", ")} FROM ${table} WHERE ${EXPIRED}`;

/** One candidate removed by its whole key, while it is still expired. */
const deleteExpiredOf = ({ table, key }: Expiring): string =>
  `DELETE FROM ${table} WHERE ${whereKey(key)} ${STILL_EXPIRED}`;

/** Removes the expired rows of `table` at `now` (ms), each by its key; how many went. */
async function removedOf(database: Queryable, table: Expiring, now: number): Promise<number> {
  let removed = 0;
  for (const found of await rowsOf(database, expiredKeysOf(table), [now])) {
    const row = table.row.parse(found);
    const key = table.key.map((column) => row[column] ?? null);
    removed += await changesOf(database, deleteExpiredOf(table), [...key, now]);
  }
  return removed;
}

/** A business key's lock row whose key has no result (`l` the lock row). */
const ORPHAN = `NOT EXISTS (SELECT 1 FROM agboss_fenced_effect_business_results r WHERE r.tenant_id = l.tenant_id
  AND r.name = l.name AND r.business_key = l.business_key)`;

/** The orphaned lock rows: read without a lock. */
const ORPHAN_KEYS = `SELECT tenant_id, name, business_key FROM agboss_fenced_effect_business_locks l WHERE ${ORPHAN}`;

const LOCK_KEY = "tenant_id = ? AND name = ? AND business_key = ?";

/**
 * A lock row taken by its key as its writers take it (exclusively), unless a writer holds it: a held lock row is
 * a business key in use — its writer is running its effect, whose result it writes before it lets the row go —
 * never waited for, left to a later retention. A constant of its own, so the mutation shard drops it.
 */
const UNLESS_HELD = "FOR UPDATE SKIP LOCKED";

const TAKE_LOCK = `SELECT tenant_id FROM agboss_fenced_effect_business_locks WHERE ${LOCK_KEY} ${UNLESS_HELD}`;

/**
 * The lock row removed while it is still an orphan: read by a statement after the row's lock, so a result its
 * writer committed before the retention took the row keeps it. A guard of its own, so the mutation shard drops it.
 */
const STILL_ORPHAN = `AND NOT EXISTS (SELECT 1 FROM agboss_fenced_effect_business_results r
  WHERE r.tenant_id = ? AND r.name = ? AND r.business_key = ?)`;

const DELETE_LOCK = `DELETE FROM agboss_fenced_effect_business_locks WHERE ${LOCK_KEY} ${STILL_ORPHAN}`;

const LockRow = z.object({ tenant_id: z.string(), name: z.string(), business_key: z.string() });

/** A lock row's key: its tenant, name and business key. */
export type LockRowKey = readonly [string, string, string];

/** The lock row of `key` removed while it is an orphan, unless a writer holds it; in the caller's transaction. */
export async function freedLock(database: Queryable, key: LockRowKey): Promise<void> {
  if ((await firstRowOf(database, TAKE_LOCK, key)) !== undefined)
    await changesOf(database, DELETE_LOCK, [...key, ...key]);
}

/** What `freedLocks` runs its transactions on: the connection's pool. */
export interface Transactions {
  inTransaction<TResult>(work: (session: Queryable) => Promise<TResult>): Promise<TResult>;
  inLongTransaction<TResult>(work: (session: Queryable) => Promise<TResult>): Promise<TResult>;
}

/**
 * Removes the lock rows of business keys left with no result, each in a transaction of its own (agbossjs/agboss#1628): while
 * a secret is replaced every call and every root leaves two of them, and a row held to the end of one long transaction
 * would keep the next writer of its key waiting for all the others.
 */
export async function freedLocks(pool: Transactions): Promise<void> {
  const orphans = await pool.inLongTransaction((session) => rowsOf(session, ORPHAN_KEYS));
  for (const found of orphans) {
    const row = LockRow.parse(found);
    await pool.inTransaction((session) =>
      freedLock(session, [row.tenant_id, row.name, row.business_key]),
    );
  }
}

/** Removes the results and marks whose `expires_at` has come by `now` (ms), in the caller's transaction; how many went. */
export async function removedExpiredEffects(database: Queryable, now: number): Promise<number> {
  let removed = 0;
  for (const table of EXPIRING) removed += await removedOf(database, table, now);
  return removed;
}
