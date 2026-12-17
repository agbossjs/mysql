import { PauseStatus } from "@agboss/core";
import { minutes } from "@agboss/core/units";
import { describe, expect, it } from "vitest";
import { testDatabase } from "../support/database.js";
import { NINE, instanceOn, pauseOf, rowsOn } from "./pause-fixtures.js";

/**
 * A time a `Date` cannot keep is refused by the field's name and the record's, before any statement
 * runs (agbossjs/agboss#1307), and a pause of an erased tree is refused by the writer's name.
 */
const database = testDatabase();
const store = (): ReturnType<typeof instanceOn> => instanceOn(database.url());
const BAD = new Date(Number.NaN);
const AFTER = { at: BAD, tenantId: "a", pauseId: "b" };
const FILTER = { statuses: [PauseStatus.Pending] };

const invalid = (field: string, record: string): RegExp =>
  new RegExp(`an Invalid Date was given for ${field} of a ${record}: nothing was written`, "u");

describe("an Invalid Date given to a scan", () => {
  it.each([
    ["the deadline look's time", () => store().findPendingByExpiresAtBefore(BAD, 5), "at"],
    [
      "the deadline look's keyset",
      () => store().findPendingByExpiresAtBefore(NINE, 5, AFTER),
      "after",
    ],
    ["the reminder look's time", () => store().findPendingByRemindAtBefore(BAD, 5), "at"],
    ["the poll look's time", () => store().findDuePolls(BAD, 5), "at"],
    ["the poll look's keyset", () => store().findDuePolls(NINE, 5, AFTER), "after"],
    [
      "the re-send look's cutoff",
      () => store().findPendingUnsentReassignedBefore(BAD, 5),
      "cutoff",
    ],
    [
      "the re-send look's keyset",
      () => store().findPendingUnsentReassignedBefore(NINE, 5, AFTER),
      "after",
    ],
    ["the retention's look", () => store().findClosedByResolvedAtBefore(BAD, 5), "cutoff"],
    ["the retention's delete", () => store().deleteByResolvedAtBefore(BAD), "cutoff"],
  ])("%s is refused by its field and as a pause scan", async (_name, scan, field) => {
    await expect(scan()).rejects.toThrow(invalid(field, "pause scan"));
  });

  it("a filter's deadline is refused by its field and as a pause filter", async () => {
    await expect(
      store().findPageByTenantId("default", { ...FILTER, expiresBefore: BAD }, 5),
    ).rejects.toThrow(invalid("expiresBefore", "pause filter"));
    await expect(
      store().findPageOfAllTenants({ ...FILTER, expiresBefore: BAD }, 5),
    ).rejects.toThrow(invalid("expiresBefore", "pause filter"));
  });
});

describe("an Invalid Date given to the delivery of notices", () => {
  it("is refused by its field and as a pause mailbox, by the claim, the ack and the stale set aside", async () => {
    await expect(store().claimNoticesDue(BAD, 5, minutes(1), ["any"])).rejects.toThrow(
      invalid("at", "pause mailbox"),
    );
    await expect(store().setAsideStaleNoticesBefore(BAD, NINE, "x", 5)).rejects.toThrow(
      invalid("before", "pause mailbox"),
    );
    await expect(store().setAsideStaleNoticesBefore(NINE, BAD, "x", 5)).rejects.toThrow(
      invalid("at", "pause mailbox"),
    );
  });
});

describe("a pause of an erased tree", () => {
  it("is refused by the writer's name and nothing is stored", async () => {
    await rowsOn(
      database.url(),
      "INSERT INTO agboss_tree_fences (tenant_id, root_execution_id, erased_at) VALUES ('default', 'run-1', 1)",
    );

    await expect(store().findOrCreateByStepKey(pauseOf("erased"))).rejects.toThrow(
      /"openPause" of execution run-1 was refused: its tree was erased/u,
    );

    expect(await rowsOn(database.url(), "SELECT pause_id FROM agboss_pauses")).toEqual([]);
  });
});
