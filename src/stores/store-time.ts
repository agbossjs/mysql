import { type StoreClock, StoreTimeSource } from "@agboss/core";

/**
 * The time a statement decides a lease by (agbossjs/agboss#533): the database's own, in epoch ms —
 * `SYSDATE(3)`, read when the expression is evaluated (not the statement's start, as `NOW()` is), in
 * the session's UTC — so every instance agrees on a lease's expiry whatever its wall clock says; or,
 * when a test injected its clock (`StoreClock.source` not `StoreTimeSource.Database`), that clock's
 * time as a parameter, so the contract suites can move it. One SQL shape for both:
 * `COALESCE(?, <database ms>)`, the parameter `null` in production. A statement that decides on a
 * row another transaction may hold locked reads the time in a statement of its own after its
 * locking read (`nowOf`), so the wait for the lock never counts as the lease's.
 */
export const DATABASE_MS = "CAST(FLOOR(UNIX_TIMESTAMP(SYSDATE(3)) * 1000) AS SIGNED)";

/** The store's time as SQL: the parameter (`?`), else the database's. */
export const STORE_NOW = `COALESCE(?, ${DATABASE_MS})`;

/** The value of `STORE_NOW`'s parameter: `null` (the database's time), or the test's clock now, in ms. */
export const storeNowOf = (clock: StoreClock): number | null =>
  clock.source === StoreTimeSource.Database ? null : clock.now().getTime();

/** The statement that reads the store's time alone. */
export const READ_NOW = `SELECT ${STORE_NOW} AS now_ms`;

/** A time column (epoch ms) as a `Date`. */
export const dateOfMs = (ms: number): Date => new Date(ms);

/** A nullable time column (epoch ms) as a `Date`, or `undefined`. */
export const optionalDateOfMs = (ms: number | null): Date | undefined =>
  ms === null ? undefined : new Date(ms);

/** A `Date` as the epoch ms a time column keeps. */
export const msOf = (date: Date): number => date.getTime();
