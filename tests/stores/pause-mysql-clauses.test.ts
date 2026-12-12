import { PauseStatus } from "@agboss/core";
import { NO_RECIPIENTS } from "@agboss/core/stores";
import { minutes } from "@agboss/core/units";
import { describe, expect, it } from "vitest";
import { testDatabase } from "../support/database.js";
import { blockedBefore, finish, openTransaction } from "./pause-locks.js";
import {
  APPROVED,
  MID,
  NINE,
  RECIPIENTS,
  expiringPauseOf,
  instanceOn,
  pauseOf,
  rowsOn,
} from "./pause-fixtures.js";

/**
 * What MySQL's own statements of the pause store rest on (agbossjs/mysql#2): the claims of mailboxes and of polls
 * (`SELECT … FOR UPDATE SKIP LOCKED` and a row-locked compare-and-set, one transaction), the token of a claim, the
 * columns that mirror the record — the assignee found by `MEMBER OF`, the external reference kept through a
 * reschedule. Dropping a clause, one at a time, fails one of these.
 */
const database = testDatabase();
const store = (): ReturnType<typeof instanceOn> => instanceOn(database.url());
const AUDIT = "listener:audit-listener";
const LISTENER_ONLY = { listeners: ["audit-listener"] };
const NOON = new Date("2026-01-05T12:00:00.000Z");
const POLL_AT = new Date("2026-01-05T09:10:00.000Z");

/** Pauses `ids`, each sent to the audit listener alone: one mailbox each, due at its ask. */
async function sent(...ids: readonly string[]): Promise<void> {
  for (const id of ids) {
    await store().findOrCreateByStepKey(pauseOf(id));
    await store().markSentByTenantIdAndPauseId("default", id, LISTENER_ONLY);
  }
}

describe("the claim of mailboxes", () => {
  it("passes over a mailbox another transaction holds, never waits for it", async () => {
    await sent("held", "free");
    const holder = await openTransaction(database.url());
    await holder.connection.query(
      "SELECT 1 FROM agboss_pause_notices WHERE pause_id = 'held' FOR UPDATE",
    );

    const claiming = store().claimNoticesDue(NOON, 10, minutes(5), [AUDIT]);
    const isBlocked = await blockedBefore(database.url(), holder.id, claiming);
    await finish(holder, "ROLLBACK");

    expect(isBlocked).toBe(false);
    expect((await claiming).map((claim) => claim.mailbox.pauseId)).toEqual(["free"]);
  });

  it("of two instances at once hands each mailbox to one: no mailbox is claimed twice", async () => {
    const ids = ["m1", "m2", "m3", "m4", "m5", "m6"];
    await sent(...ids);

    const claims = await Promise.all(
      [store(), store(), store()].map((one) => one.claimNoticesDue(NOON, 4, minutes(5), [AUDIT])),
    );

    const claimed = claims.flat().map((claim) => claim.mailbox.pauseId);
    expect(new Set(claimed).size).toBe(claimed.length);
    expect(claimed.filter((id) => ids.includes(id))).toHaveLength(6);
  });

  it("claims only the receivers asked for, only the due and only the unclaimed or lapsed", async () => {
    await rowsOn(database.url(), "DELETE FROM agboss_pause_notices");
    await sent("due");
    const [first] = await store().claimNoticesDue(NOON, 10, minutes(5), [AUDIT]);

    expect(await store().claimNoticesDue(NOON, 10, minutes(5), ["listener:other"])).toEqual([]);
    expect(await store().claimNoticesDue(NOON, 10, minutes(5), [])).toEqual([]);
    expect(await store().claimNoticesDue(NINE, 10, minutes(5), [AUDIT])).toEqual([]);
    // claimed until 12:05: not claimable at 12:04, claimable again at 12:05 under a fresh token
    expect(
      await store().claimNoticesDue(new Date("2026-01-05T12:04:00.000Z"), 10, minutes(5), [AUDIT]),
    ).toEqual([]);
    const [again] = await store().claimNoticesDue(
      new Date("2026-01-05T12:05:00.000Z"),
      10,
      minutes(5),
      [AUDIT],
    );
    expect(again?.token).not.toBe(first?.token);
  });
});

describe("the token of a claim", () => {
  it("is the only right to ack, renew, retry or set aside: another's token changes nothing", async () => {
    await rowsOn(database.url(), "DELETE FROM agboss_pause_notices");
    await sent("owned");
    const [claim] = await store().claimNoticesDue(NOON, 10, minutes(5), [AUDIT]);
    if (claim === undefined) throw new Error("the mailbox was not claimed");
    const stranger = { ...claim, token: "not-the-token" };

    expect(await store().ackNotice(stranger, NOON)).toBeUndefined();
    expect(await store().renewNotice(stranger, NOON, minutes(9))).toBeUndefined();
    expect(await store().retryNotice(stranger, NOON, "no")).toBe(false);
    expect(await store().setAsideNotices(stranger, NOON, "no")).toBe(false);

    const rows = await rowsOn(
      database.url(),
      "SELECT delivered, attempts, is_dead, claim_token FROM agboss_pause_notices WHERE pause_id = 'owned'",
    );
    expect(rows).toEqual([{ delivered: 0, attempts: 0, is_dead: 0, claim_token: claim.token }]);
  });

  it("holds while its time is not over: an ack or a renewal at or after it changes nothing", async () => {
    await rowsOn(database.url(), "DELETE FROM agboss_pause_notices");
    await sent("lapsed");
    const [claim] = await store().claimNoticesDue(NOON, 10, minutes(5), [AUDIT]);
    if (claim === undefined) throw new Error("the mailbox was not claimed");

    expect(await store().ackNotice(claim, claim.until)).toBeUndefined();
    expect(await store().renewNotice(claim, claim.until, minutes(5))).toBeUndefined();
    const renewed = await store().renewNotice(claim, NOON, minutes(1));

    // never earlier than it was: one minute from noon is under the five it holds
    expect(renewed?.until).toEqual(claim.until);
    expect(
      (
        await rowsOn(
          database.url(),
          "SELECT delivered FROM agboss_pause_notices WHERE pause_id = 'lapsed'",
        )
      )[0],
    ).toEqual({ delivered: 0 });
  });
});

describe("the poll of a pause", () => {
  /** A pause sent with its first poll at `POLL_AT` and the reference `ref-1`. */
  async function polled(id: string): Promise<void> {
    await store().findOrCreateByStepKey(expiringPauseOf(id));
    await store().markSentByTenantIdAndPauseId("default", id, NO_RECIPIENTS, "ref-1", POLL_AT);
  }

  it("of two instances at once is claimed by one: the second reads the first's claim", async () => {
    await polled("raced");
    const at = new Date("2026-01-05T09:20:00.000Z");
    const until = new Date("2026-01-05T09:25:00.000Z");

    const claims = await Promise.all(
      ["a", "b", "c"].map((token) =>
        store().claimPoll("default", "raced", at, until, `token-${token}`),
      ),
    );

    expect(claims.filter((claim) => claim !== undefined)).toHaveLength(1);
  });

  it("keeps its reference through a reschedule that names none, in the column too", async () => {
    await polled("referenced");
    const at = new Date("2026-01-05T09:20:00.000Z");
    await store().claimPoll("default", "referenced", at, new Date(at.getTime() + 60_000), "mine");

    const isRescheduled = await store().reschedulePoll("default", "referenced", "mine", {
      at,
      nextPollAt: new Date("2026-01-05T09:30:00.000Z"),
      failures: 0,
    });

    expect(isRescheduled).toBe(true);
    const found = await store().findPageByTenantId(
      "default",
      { statuses: [PauseStatus.Pending], externalRef: "ref-1" },
      10,
    );
    expect(found.pauses.map((pause) => pause.pauseId)).toContain("referenced");
    expect(
      (
        await rowsOn(
          database.url(),
          "SELECT next_poll_at, poll_claim_token FROM agboss_pauses WHERE pause_id = 'referenced'",
        )
      )[0],
    ).toEqual({
      next_poll_at: new Date("2026-01-05T09:30:00.000Z").getTime(),
      poll_claim_token: null,
    });
  });

  it("of a pause that closed has no poll columns: a close clears them with the record", async () => {
    await polled("closed");
    await store().resolveByTenantIdAndPauseId("default", "closed", APPROVED, MID, RECIPIENTS);

    const rows = await rowsOn(
      database.url(),
      `SELECT next_poll_at, poll_claimed_until, poll_claim_token, poll_attempts,
         poll_consecutive_failures, last_polled_at FROM agboss_pauses WHERE pause_id = 'closed'`,
    );
    expect(rows).toEqual([
      {
        next_poll_at: null,
        poll_claimed_until: null,
        poll_claim_token: null,
        poll_attempts: null,
        poll_consecutive_failures: null,
        last_polled_at: null,
      },
    ]);
    expect(await store().findDuePolls(new Date("2026-01-06T09:00:00.000Z"), 10)).toEqual([]);
  });
});

describe("the filters of a page, by the columns that mirror the record", () => {
  const filter = { statuses: [PauseStatus.Pending] };
  const idsOf = async (more: Record<string, string>): Promise<string[]> =>
    (await store().findPageByTenantId("default", { ...filter, ...more }, 50)).pauses.map(
      (pause) => pause.pauseId,
    );

  it("finds an assignee among the members of a pool, by code point and exactly", async () => {
    await store().findOrCreateByStepKey({
      ...pauseOf("pool"),
      assignees: ["alice", "Bob", "café"],
    });
    await store().findOrCreateByStepKey({ ...pauseOf("solo"), assignees: ["alice "] });
    await store().findOrCreateByStepKey(pauseOf("nobody"));

    expect(await idsOf({ assignee: "alice" })).toEqual(["pool"]);
    expect(await idsOf({ assignee: "bob" })).toEqual([]);
    expect(await idsOf({ assignee: "Bob" })).toEqual(["pool"]);
    expect(await idsOf({ assignee: "alice " })).toEqual(["solo"]);
    expect(await idsOf({ assignee: "café" })).toEqual(["pool"]);
    expect(await idsOf({ assignee: "café" })).toEqual([]);
  });

  it("follows an in-place change of the assignees and of the channel", async () => {
    const made = await store().findOrCreateByStepKey({ ...pauseOf("moving"), assignees: ["dave"] });
    expect(made.assignees).toEqual(["dave"]);
    expect(await idsOf({ assignee: "dave" })).toEqual(["moving"]);
    expect(await idsOf({ channel: "refund-approval-channel", assignee: "dave" })).toEqual([
      "moving",
    ]);
    expect(await idsOf({ channel: "other-channel", assignee: "dave" })).toEqual([]);
    expect(await idsOf({ target: "refund-tool-approval", assignee: "dave" })).toEqual(["moving"]);
  });
});
