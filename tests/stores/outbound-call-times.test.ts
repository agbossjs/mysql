/**
 * agbossjs/agboss#658 on MySQL, in the process: what a `reconcile` is told of a pending attempt —
 * when it started (`attemptStartedAt`) and when the store read it (`readAt`, which a key's age is
 * measured to) — is the database's time in production (`SYSDATE(3)`, read by the fence after it
 * locked the lease row), whatever the instance's clock says: two instances, one two days ahead and
 * one two days behind, read the same times, close to the database's own. It bites: the same store
 * handed the caller's clock as its time (`StoreTimeSource.Test`) writes the skewed time.
 */
import { Clock, StoreTimeSource } from "@agboss/core";
import { ClockSkew, SkewedClock } from "@agboss/core/testing";
import { hours, seconds, type Milliseconds } from "@agboss/core/units";
import { describe, expect, it } from "vitest";
import { DATABASE_MS } from "../../src/stores/store-time.js";
import { testDatabase } from "../support/database.js";
import { rawRows } from "../support/record-stores.js";
import { instanceOn, intentOf, keyOf, leaseOf } from "./outbound-call-support.js";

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
const TWO_DAYS = hours(48);

/** The database's own time now. */
async function databaseNow(): Promise<number> {
  const [row] = await rawRows(database.url(), `SELECT ${DATABASE_MS} AS now`);
  return Number(row?.now);
}

/** An intent saved by the instance ahead, read by the one behind: the times each read gives. */
async function timesOf(root: string, time: StoreTimeSource) {
  const ahead = instanceOn(
    database.url(),
    new SkewedClock(host, ClockSkew.ahead(TWO_DAYS)),
    1,
    time,
  );
  const behind = instanceOn(
    database.url(),
    new SkewedClock(host, ClockSkew.behind(TWO_DAYS)),
    2,
    time,
  );
  const lease = await leaseOf(ahead, root, hours(72));
  const key = keyOf(lease);
  const before = await databaseNow();
  await ahead.calls.saveIfAbsent(key, intentOf(key));
  const read = await behind.calls.findByKey(key);
  const after = await databaseNow();
  const at = (text: string | undefined): number => Date.parse(text ?? "");
  return {
    before,
    after,
    started: at(read?.attemptStartedAt),
    first: at(read?.firstAttemptStartedAt),
    readAt: at(read?.readAt),
    recordedAt: at(read?.recordedAt),
  };
}

describe("#658 on MySQL: an attempt's start and its read are the database's time", () => {
  it("instances two days ahead and behind write and read the database's time; recordedAt stays the writer's clock", async () => {
    const times = await timesOf("execution-db", StoreTimeSource.Database);

    expect(times.started).toBeGreaterThanOrEqual(times.before - 1);
    expect(times.readAt).toBeLessThanOrEqual(times.after);
    expect(times.first).toBe(times.started);
    expect(times.readAt).toBeGreaterThanOrEqual(times.started);
    expect(times.recordedAt - times.before).toBeGreaterThan(TWO_DAYS - seconds(60));
  });

  it("bites: the caller's clock as the store's time writes the skewed times — the key two days old for the reader behind, four days young", async () => {
    const times = await timesOf("execution-caller", StoreTimeSource.Test);

    expect(times.started - times.before).toBeGreaterThan(TWO_DAYS - seconds(60));
    expect(times.started - times.readAt).toBeGreaterThan(2 * TWO_DAYS - seconds(60));
  });
});
