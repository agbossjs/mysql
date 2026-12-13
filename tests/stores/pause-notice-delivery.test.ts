import { minutes } from "@agboss/core/units";
import { describe, expect, it } from "vitest";
import { testDatabase } from "../support/database.js";
import { UNREADABLE_MAILBOX } from "../../src/stores/paused/pause-claims.js";
import { MID, NINE, instanceOn, pauseOf, rowsOn } from "./pause-fixtures.js";

/**
 * The delivery of notices (agbossjs/agboss#935, #910 I9, I10): a mailbox that does not read is set
 * aside with its problem and never fails the claim of the others, the claim is given back with the
 * last notice, and the stale are set aside in the order of their heads.
 */
const database = testDatabase();
const store = (): ReturnType<typeof instanceOn> => instanceOn(database.url());
const AUDIT = "listener:audit-listener";
const ONLY_AUDIT = { listeners: ["audit-listener"] };
const NOON = new Date("2026-01-05T12:00:00.000Z");

async function sent(tenantId: string, pauseId: string, askedAt = NINE): Promise<void> {
  await store().findOrCreateByStepKey({ ...pauseOf(pauseId), tenantId, askedAt });
  await store().markSentByTenantIdAndPauseId(tenantId, pauseId, ONLY_AUDIT);
}

const claimsOf = (tenantId: string) =>
  rowsOn(
    database.url(),
    "SELECT pause_id, is_dead, problem, claim_token, claimed_until FROM agboss_pause_notices WHERE tenant_id = ? ORDER BY pause_id",
    [tenantId],
  );

describe("claiming a mailbox that does not read", () => {
  it("sets it aside as dead with its problem, claims the others, and keeps no claim on it", async () => {
    await sent("claims", "bad");
    await sent("claims", "good");
    await rowsOn(
      database.url(),
      `UPDATE agboss_pause_notices SET notices = '[{"seq":1,"kind":"no-such-kind","writtenAt":"x"}]'
       WHERE tenant_id = 'claims' AND pause_id = 'bad'`,
    );

    const claimed = await store().claimNoticesDue(MID, 10, minutes(5), [AUDIT]);

    expect(UNREADABLE_MAILBOX).toBe("unreadable mailbox");
    expect(claimed.map((claim) => claim.mailbox.pauseId)).toEqual(["good"]);
    const [bad, good] = await claimsOf("claims");
    expect(bad).toEqual({
      pause_id: "bad",
      is_dead: 1,
      problem: "unreadable mailbox",
      claim_token: null,
      claimed_until: null,
    });
    expect(good).toMatchObject({ pause_id: "good", is_dead: 0, problem: null });
    expect(good?.claim_token).toBe(claimed[0]?.token);
    expect(good?.claimed_until).toBe(MID.getTime() + minutes(5));
    expect(await store().claimNoticesDue(MID, 10, minutes(5), [AUDIT])).toEqual([]);
  });
});

describe("the last notice acknowledged", () => {
  it("gives the claim back: no token and no time are left on the mailbox", async () => {
    await sent("release", "last");
    const [claim] = await store().claimNoticesDue(MID, 10, minutes(5), [AUDIT]);
    if (claim === undefined) throw new Error("the mailbox is due");

    expect(await store().ackNotice(claim, MID)).toBeUndefined();

    expect(await claimsOf("release")).toEqual([
      { pause_id: "last", is_dead: 0, problem: null, claim_token: null, claimed_until: null },
    ]);
  });
});

describe("setting the stale aside", () => {
  it("answers the oldest head first, whatever the order they were written in", async () => {
    await sent("stale", "c", new Date("2026-01-05T09:20:00.000Z"));
    await sent("stale", "a", new Date("2026-01-05T09:00:00.000Z"));
    await sent("stale", "b", new Date("2026-01-05T09:10:00.000Z"));

    const set = await store().setAsideStaleNoticesBefore(NOON, NOON, "stale", 10);

    expect(
      set.filter((mailbox) => mailbox.tenantId === "stale").map((mailbox) => mailbox.pauseId),
    ).toEqual(["a", "b", "c"]);
  });
});
