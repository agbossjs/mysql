/**
 * agbossjs/agboss#847 (G7) on #533: in production (`StoreTimeSource.Database`) every lease statement
 * decides by the database's `SYSDATE(3)`, never by the host's clock. The store is handed a `StoreClock`
 * whose host clock throws, so a single read of host time for a lease fails the case; the expiry it
 * answers is the database's own time plus the lease.
 *
 * What a statement answers is bracketed by the database's own clock read before and after it, on
 * another connection: the time it set the expiry at, and the time it measured `remaining` at, both lie
 * between those two reads, so `remaining` is at least the lease less the bracket's width, and at most
 * the lease. The only constant is `ROUNDING`: each time is a whole number of milliseconds, which can
 * move the difference by 1 ms each way.
 */
import { HoldReason, InterruptMode, StoreClock, StoreTimeSource } from "@agboss/core";
import { seconds } from "@agboss/core/units";
import { describe, expect, it } from "vitest";
import { MySqlExecutionLeaseRepository } from "../../src/stores/mysql-execution-lease.repository.js";
import { DATABASE_MS } from "../../src/stores/store-time.js";
import { TestApplicationContext } from "../support/application-context.js";
import { testDatabase } from "../support/database.js";
import { connectionTo, rawRows } from "../support/history-stores.js";

const database = testDatabase();
const LEASE = seconds(30);

/** The production store clock on a host clock that must never be read for a lease. */
const databaseTime = new StoreClock(StoreTimeSource.Database, {
  now: () => {
    throw new Error("a lease decided by the host's clock in StoreTimeSource.Database");
  },
});

const storeOf = (instanceId: string) =>
  new MySqlExecutionLeaseRepository(
    connectionTo(database.url(), database.prefix),
    databaseTime,
    new TestApplicationContext(instanceId),
  );

/** The most 1 ms roundings (down, to a whole millisecond) of the database's clock add to a difference. */
const ROUNDING = 2;

const databaseNow = async (): Promise<number> =>
  Number((await rawRows(database.url(), `SELECT ${DATABASE_MS} AS now_ms`))[0]?.now_ms);

/** What `call` answered, and the database's time just before it was sent and just after it answered. */
interface Bracketed<T> {
  readonly result: T;
  readonly before: number;
  readonly after: number;
}

async function bracketed<T>(call: () => Promise<T>): Promise<Bracketed<T>> {
  const before = await databaseNow();
  const result = await call();
  return { result, before, after: await databaseNow() };
}

/** `remaining`, from a statement that set the lease's expiry at some time in `set`, measured at some time in `measured`. */
function expectRemaining(
  remaining: number | undefined,
  set: { readonly before: number; readonly after: number },
  measured: { readonly before: number; readonly after: number },
): void {
  expect(remaining).toBeLessThanOrEqual(LEASE);
  expect(remaining).toBeGreaterThanOrEqual(LEASE - (measured.after - set.before) - ROUNDING);
}

describe("#847: in StoreTimeSource.Database a lease is decided by the database's time only", () => {
  it("acquire, renew, yield, reclaim, release and retire never read the host clock", async () => {
    const leases = storeOf("instance-1");
    const before = await databaseNow();
    const lease = await leases.acquire("default", "db-time-1", LEASE);
    const after = await databaseNow();
    const acquired = { before, after };

    expectRemaining(lease?.remaining, acquired, acquired);
    expect(lease?.expiresAt.getTime()).toBeGreaterThanOrEqual(before + LEASE);
    expect(lease?.expiresAt.getTime()).toBeLessThanOrEqual(after + LEASE);
    if (lease === undefined) return;
    const renewed = await bracketed(() => leases.renew(lease, LEASE));
    expectRemaining(renewed.result, renewed, renewed);
    // a yield extends nothing: it answers what the renewal's expiry has left, a little later
    const yielded = await bracketed(() => leases.yield(lease));
    expectRemaining(yielded.result, renewed, yielded);
    const reclaimed = await bracketed(() => leases.reclaim(lease, LEASE));
    expect(reclaimed.result).toMatchObject({ token: lease.token + 1 });
    if (reclaimed.result === undefined) return;
    expectRemaining(reclaimed.result.remaining, reclaimed, reclaimed);
    expect(await storeOf("instance-2").acquire("default", "db-time-1", LEASE)).toBeUndefined();
    await leases.release(reclaimed.result);
    const retiring = await leases.acquire("default", "db-time-2", LEASE);
    if (retiring !== undefined) await leases.retire(retiring);
    expect(retiring).toBeDefined();
    expect(await storeOf("instance-2").acquire("default", "db-time-2", LEASE)).toBeUndefined();
  });

  it("the marks' times are the database's too: a cancel, a stop and a hold are stamped by it, whatever the host's clock says", async () => {
    // the history rows' own `at` is the caller's clock (a command's time); the marks' times are the database's
    const leases = new MySqlExecutionLeaseRepository(
      connectionTo(database.url(), database.prefix),
      new StoreClock(StoreTimeSource.Database, { now: () => new Date(0) }),
      new TestApplicationContext("instance-1"),
    );
    const tree = { tenantId: "default", rootExecutionId: "db-time-marks" };
    const before = await databaseNow();

    await leases.requestCancel(tree);
    await leases.requestStop(tree, InterruptMode.AfterStep);
    await leases.raiseFrameworkHold(tree, { reason: HoldReason.NoCompatibleBuild });
    const after = await databaseNow();

    const [row] = await rawRows(
      database.url(),
      "SELECT cancel_requested_at, stop_requested_at, held_at FROM agboss_tree_fences WHERE root_execution_id = 'db-time-marks'",
    );
    for (const column of ["cancel_requested_at", "stop_requested_at", "held_at"] as const) {
      expect(Number(row?.[column])).toBeGreaterThanOrEqual(before);
      expect(Number(row?.[column])).toBeLessThanOrEqual(after);
    }
  });
});
