import { z } from "zod";
import { MySqlLiveLeasesError } from "../errors.js";
import { DATABASE_MS } from "../stores/store-time.js";
import type { Statements } from "./history.js";

/**
 * The guard of a schema upgrade (agbossjs/agboss#1104, ADR-0034): the leases live on the database's
 * time — not released, finished or superseded, `expires_at` after `SYSDATE(3)` in ms — belong to
 * instances of the version being replaced (a new one cannot start before the migration), so a run
 * that applies a migration that is not online-safe to a migrated database refuses while one exists.
 */

/** How many holders the error names. */
const SAMPLE_HOLDERS = 5;

/** The leases that are live: not released, finished or superseded, not yet expired on the database's time. */
export const LIVE_LEASE = `NOT released AND NOT finished AND NOT superseded AND expires_at > ${DATABASE_MS}`;

const CountRow = z.object({
  count: z.coerce.number(),
  /** The longest time a live lease has left, ms (0 when none is live). */
  remaining: z.coerce.number(),
});
const HolderRow = z.object({ holder: z.string() });

/** The live leases: how many, up to five holders (in id order), the longest time one has left. */
async function liveLeasesOf(database: Statements): Promise<{
  readonly count: number;
  readonly holders: readonly string[];
  readonly remaining: number;
}> {
  const [row] = await database.rows(
    `SELECT COUNT(*) AS count, COALESCE(MAX(expires_at) - ${DATABASE_MS}, 0) AS remaining
       FROM agboss_execution_leases WHERE ${LIVE_LEASE}`,
  );
  const { count, remaining } = CountRow.parse(row);
  // none live: the sample is empty, `remaining` 0 (`COALESCE`)
  const holders = await database.rows(
    `SELECT DISTINCT holder_instance_id AS holder FROM agboss_execution_leases
      WHERE ${LIVE_LEASE} ORDER BY holder LIMIT ?`,
    [SAMPLE_HOLDERS],
  );
  return { count, holders: holders.map((found) => HolderRow.parse(found).holder), remaining };
}

/** How many execution leases are live now (the baseline's lease table must exist). */
export async function liveLeaseCountOf(database: Statements): Promise<number> {
  return (await liveLeasesOf(database)).count;
}

/** Throws `MySqlLiveLeasesError` when an execution lease is live (the baseline's lease table exists). */
export async function refuseLiveLeases(database: Statements): Promise<void> {
  const { count, holders } = await liveLeasesOf(database);
  if (count > 0) throw new MySqlLiveLeasesError({ count, holders });
}

/** How long a start that migrates waits for live leases to lapse (at least `maxMs`, at most `capMs`), and how often it looks. */
export interface LeaseWait {
  readonly maxMs: number;
  readonly pollMs: number;
  /** The longest wait a long lease asks for: past it the start refuses (default 10 minutes). */
  readonly capMs?: number;
}

/** The longest wait of all: a lease that outlasts it (5 minutes and more) is refused, not waited for. */
const DEFAULT_CAP_MS = 600_000;

/**
 * The default wait: twice the core's default lease duration (30 s) — a stopped single instance's
 * own leases lapse within it, a running old instance renews its leases and outlasts it.
 */
export const DEFAULT_LEASE_WAIT: LeaseWait = { maxMs: 60_000, pollMs: 1_000 };

/**
 * How long the start waits, given the longest time a live lease has left: twice that, when it is
 * more than the default (a holder renews long before its lease ends, so what is left is at least
 * three quarters of its duration — twice the remainder outlasts the lapse of a stopped instance
 * whatever its lease duration). The default is the floor and ten minutes the cap.
 */
export const leaseWaitFor = (remainingMs: number, wait: LeaseWait): number =>
  Math.max(wait.maxMs, Math.min(2 * remainingMs, wait.capMs ?? DEFAULT_CAP_MS));

/**
 * A start that migrates (`SchemaSetup.MigrateOnStart`, agbossjs/agboss#1104): looks for a live lease
 * every `pollMs` for `leaseWaitFor(...)`, on the database's time; one that lapses lets the start go
 * on, one still live at the end fails it with `MySqlLiveLeasesError` (the old instances are not
 * stopped: stop them first). The attempts are counted, not timed, and the database waits
 * (`SLEEP`): no host clock decides, no timer of the process.
 */
export async function waitForLeasesToLapse(database: Statements, wait: LeaseWait): Promise<void> {
  const first = await liveLeasesOf(database);
  if (first.count === 0) return;
  const attempts = Math.max(1, Math.ceil(leaseWaitFor(first.remaining, wait) / wait.pollMs));
  for (let attempt = 1; ; attempt += 1) {
    await database.rows("SELECT SLEEP(?) AS slept", [wait.pollMs / 1000]);
    const live = await liveLeasesOf(database);
    if (live.count === 0) return;
    if (attempt >= attempts)
      throw new MySqlLiveLeasesError({ count: live.count, holders: live.holders });
  }
}
