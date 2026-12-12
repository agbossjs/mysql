/**
 * agbossjs/agboss#533 AC4 on MySQL, in the process: two instances' lease stores on one database, the
 * second instance's own clock off by ± lease/2, ± lease and ± 10 × lease, or 1 % fast or slow (a
 * `SkewedClock` over the host's). In production the store decides by the database's time (`SYSDATE(3)`
 * in each statement): the instance ahead never takes a live lease, the one behind takes an expired
 * one on time. It bites: the same store handed the caller's clock as its time (the design before #533,
 * `expires_at` compared with the caller's `now`) gives a live lease to the instance ahead and keeps an
 * expired one from the instance behind.
 */
import { Clock, type ExecutionLease, StoreClock, StoreTimeSource } from "@agboss/core";
import { ClockSkew, SkewedClock } from "@agboss/core/testing";
import type { Milliseconds } from "@agboss/core/units";
import { describe, expect, it } from "vitest";
import { MySqlExecutionLeaseRepository } from "../../src/stores/mysql-execution-lease.repository.js";
import { DATABASE_MS } from "../../src/stores/store-time.js";
import { TestApplicationContext } from "../support/application-context.js";
import { testDatabase } from "../support/database.js";
import { connectionTo, rawRows } from "../support/history-stores.js";

const database = testDatabase();

/** The host's clock: real time. */
class HostClock extends Clock {
  now(): Date {
    return new Date();
  }

  sleep(delay: Milliseconds): Promise<void> {
    return new Promise((resolve) => {
      setTimeout(resolve, delay);
    });
  }
}

const host = new HostClock();
const LEASE = 800 as Milliseconds;
const sleep = (ms: number): Promise<void> => host.sleep(ms as Milliseconds);

/** Whose time the store decides by: the database's (production), or the calling instance's. */
type Time = "database" | "caller";

const storeOf = (instanceId: string, clock: Clock, time: Time) => {
  const storeClock: StoreClock =
    time === "database"
      ? new StoreClock(StoreTimeSource.Database, host)
      : new StoreClock(StoreTimeSource.Test, clock);
  return new MySqlExecutionLeaseRepository(
    connectionTo(database.url(), database.prefix),
    storeClock,
    new TestApplicationContext(instanceId),
  );
};

/** One ask of the second instance, with the time of the clock that decides, read before and after it. */
interface Asked {
  readonly lease: ExecutionLease | undefined;
  readonly before: number;
  readonly after: number;
}

/**
 * Checks `asked` against the clock that decides, whatever the machine did to the schedule
 * (agbossjs/agboss#978): an ask that ended before the expiry must be refused, one that began at or
 * after it must take; an ask that straddles the expiry may go either way and is not judged.
 */
function expectDecidedBy(asked: Asked, expiresAt: Date): void {
  const expiry = expiresAt.getTime();
  if (asked.after + 1 <= expiry) expect(asked.lease).toBeUndefined();
  else if (asked.before >= expiry + 1) expect(asked.lease).toBeDefined();
  else expect(asked.after - asked.before).toBeGreaterThanOrEqual(0);
}

const databaseNow = async (): Promise<number> =>
  Number((await rawRows(database.url(), `SELECT ${DATABASE_MS} AS now_ms`))[0]?.now_ms);

/**
 * The first instance takes `root`; the second, skewed, asks while the lease has 300 ms left and
 * again 200 ms after it ended: each ask is judged by the clock that decides, not by where it fell on
 * the host's schedule.
 */
async function raced(root: string, skew: ClockSkew, time: Time) {
  const skewed = new SkewedClock(host, skew);
  const first = storeOf("instance-1", host, time);
  const second = storeOf("instance-2", skewed, time);
  const decidingNow =
    time === "database" ? databaseNow : () => Promise.resolve(skewed.now().getTime());
  const ask = async (): Promise<Asked> => {
    const before = await decidingNow();
    const lease = await second.acquire("default", root, LEASE);
    return { lease, before, after: await decidingNow() };
  };
  const held = await first.acquire("default", root, LEASE);
  await sleep((LEASE * 5) / 8);
  const live = await ask();
  await sleep((LEASE * 5) / 8);
  const over = live.lease === undefined ? await ask() : live;
  return { held, live, over, onceOver: over.lease };
}

const by = (times: number): Milliseconds => (LEASE * times) as Milliseconds;

const SKEWS: readonly (readonly [string, ClockSkew, "ahead" | "behind" | "drift"])[] = [
  ["half a lease ahead", ClockSkew.ahead(by(0.5)), "ahead"],
  ["half a lease behind", ClockSkew.behind(by(0.5)), "behind"],
  ["a lease ahead", ClockSkew.ahead(by(1)), "ahead"],
  ["a lease behind", ClockSkew.behind(by(1)), "behind"],
  ["10 leases ahead", ClockSkew.ahead(by(10)), "ahead"],
  ["10 leases behind", ClockSkew.behind(by(10)), "behind"],
  ["1 % fast", ClockSkew.drifting(0.01), "drift"],
  ["1 % slow", ClockSkew.drifting(-0.01), "drift"],
];

describe("agbossjs/agboss#533 AC4: the database's clock decides, whatever an instance's clock says", () => {
  it.concurrent.each(SKEWS)(
    "the other instance's clock %s: no take of a live lease, the take of an expired one on time",
    async (label, skew) => {
      const { held, live, over, onceOver } = await raced(`root-${label}`, skew, "database");

      expect(held?.remaining).toBeLessThanOrEqual(LEASE);
      expect(held?.expiresAt).toBeInstanceOf(Date);
      expectDecidedBy(live, held?.expiresAt ?? new Date(0));
      expectDecidedBy(over, held?.expiresAt ?? new Date(0));
      expect(onceOver).toMatchObject({ holderInstanceId: "instance-2", token: 2 });
    },
  );

  it.concurrent.each(SKEWS.filter(([, , kind]) => kind !== "drift"))(
    "bites: on the caller's clock, the other instance %s breaks it",
    async (label, skew, kind) => {
      const { held, live, over } = await raced(`caller-${label}`, skew, "caller");

      expectDecidedBy(live, held?.expiresAt ?? new Date(0));
      expectDecidedBy(over, held?.expiresAt ?? new Date(0));
      if (kind === "ahead") expect(live.lease).toBeDefined();
    },
  );
});
