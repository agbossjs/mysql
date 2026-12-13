import { PauseStatus } from "@agboss/core";
import { describe, expect, it } from "vitest";
import { testDatabase } from "../support/database.js";
import { transitioned, writtenPause } from "../../src/stores/paused/pause-transition.js";
import {
  DEADLINE,
  connectionTo,
  RECIPIENTS,
  expiringPauseOf,
  instanceOn,
  rowsOn,
  seenNowOf,
} from "./pause-fixtures.js";

/**
 * A change whose planned pause or replacement holds a time a `Date` cannot keep (agbossjs/agboss#1307)
 * is refused whole, by the field and as a pause: nothing is written, no notice either.
 */
const database = testDatabase();
const store = (): ReturnType<typeof instanceOn> => instanceOn(database.url());
const BAD = new Date(Number.NaN);
const refusal = /an Invalid Date was given for expiresAt of a pause: nothing was written/u;

const stateOf = async (tenantId: string) => ({
  pauses: await rowsOn(
    database.url(),
    "SELECT pause_id, status, expires_at FROM agboss_pauses WHERE tenant_id = ? ORDER BY seq",
    [tenantId],
  ),
  notices: await rowsOn(
    database.url(),
    "SELECT recipient, notices FROM agboss_pause_notices WHERE tenant_id = ? ORDER BY recipient",
    [tenantId],
  ),
});

describe("a change that plans an Invalid Date", () => {
  it("in the pause itself is refused before the row is written", async () => {
    await store().findOrCreateByStepKey({ ...expiringPauseOf("bad-after"), tenantId: "after" });
    await store().markSentByTenantIdAndPauseId("after", "bad-after", RECIPIENTS);
    const before = await stateOf("after");

    await expect(
      store().changeTimeoutByTenantIdAndPauseId(
        "after",
        "bad-after",
        {
          expiresAt: BAD,
          previousExpiresAt: DEADLINE,
          seen: await seenNowOf(store(), "after", "bad-after"),
        },
        new Date("2026-01-05T09:45:00.000Z"),
        RECIPIENTS,
      ),
    ).rejects.toThrow(refusal);

    expect(await stateOf("after")).toEqual(before);
  });

  it("in the channel's first poll is refused before the row is written", async () => {
    await store().findOrCreateByStepKey({ ...expiringPauseOf("bad-poll"), tenantId: "poll" });
    const before = await stateOf("poll");

    await expect(
      store().markSentByTenantIdAndPauseId("poll", "bad-poll", RECIPIENTS, "ref-1", BAD),
    ).rejects.toThrow(/an Invalid Date was given for nextPollAt of a pause: nothing was written/u);

    expect(await stateOf("poll")).toEqual(before);
  });

  it("in the replacement it inserts is refused by the replacement's field, before the old pause is written", async () => {
    await store().findOrCreateByStepKey({ ...expiringPauseOf("bad-new"), tenantId: "inserted" });
    const before = await stateOf("inserted");
    const old = await store().findByTenantIdAndPauseId("inserted", "bad-new");
    if (old === undefined) throw new Error("the pause was stored");
    const plan = () => ({
      pause: { ...old, status: PauseStatus.Cancelled },
      notices: [],
      inserted: { ...old, pauseId: "replacement", askedAt: BAD },
    });

    await expect(
      transitioned(
        connectionTo(database.url()).pool,
        { tenantId: "inserted", pauseId: "bad-new" },
        plan,
      ),
    ).rejects.toThrow(/an Invalid Date was given for askedAt of a pause: nothing was written/u);

    expect(await stateOf("inserted")).toEqual(before);
  });
});

describe("a pause written over the one that was read", () => {
  it("is refused when it holds an Invalid Date, before any statement: the row stays as it was", async () => {
    await store().findOrCreateByStepKey({ ...expiringPauseOf("bad-write"), tenantId: "write" });
    const before = await stateOf("write");
    const old = await store().findByTenantIdAndPauseId("write", "bad-write");
    if (old === undefined) throw new Error("the pause was stored");

    await expect(
      connectionTo(database.url()).pool.inTransaction((session) =>
        writtenPause(session, old, { ...old, askedAt: BAD }),
      ),
    ).rejects.toThrow(/an Invalid Date was given for askedAt of a pause: nothing was written/u);

    expect(await stateOf("write")).toEqual(before);
  });
});
