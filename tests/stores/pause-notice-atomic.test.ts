import { PauseResolution, PauseStatus } from "@agboss/core";
import { NO_RECIPIENTS } from "@agboss/core/stores";
import mysql from "mysql2/promise";
import { describe, expect, it } from "vitest";
import { testDatabase } from "../support/database.js";
import {
  APPROVED,
  DEADLINE,
  MID,
  RECIPIENTS,
  expiringPauseOf,
  instanceOn,
  rowsOn,
  seenNowOf,
} from "./pause-fixtures.js";

/**
 * agbossjs/agboss#936 AC1 (I7): a notice and its change are one transaction. The contract suite sees
 * the store from outside and cannot tell a split commit from a whole one, so the database is made
 * to refuse or to hold the notice's insert — as a full disk or a dead connection would.
 */
const database = testDatabase();
const HOLD_NAME = "agboss_936_hold";

const stateOf = async (pauseId: string): Promise<{ status: string; isSent: boolean }> => {
  const rows = await rowsOn(
    database.url(),
    "SELECT status, is_sent, JSON_EXTRACT(record, '$.isSent') AS in_record FROM agboss_pauses WHERE pause_id = ?",
    [pauseId],
  );
  // the column and the record say the same: the flag is read from both
  expect(Boolean(rows[0]?.is_sent)).toBe(String(rows[0]?.in_record) === "true");
  return { status: String(rows[0]?.status), isSent: Boolean(rows[0]?.is_sent) };
};

const noticeCount = async (): Promise<number> =>
  Number((await rowsOn(database.url(), "SELECT COUNT(*) AS n FROM agboss_pause_notices"))[0]?.n);

/** A session of the test on the file's database, to hold a named lock and to kill another session. */
const sessionOf = (): Promise<mysql.Connection> =>
  mysql.createConnection({
    uri: database.url(),
    charset: "UTF8MB4_0900_BIN",
    supportBigNumbers: true,
  });

describe("a change and its notices are one transaction", () => {
  it("a notice that cannot be written leaves its change undone — every transition that writes one", async () => {
    const store = instanceOn(database.url());
    for (const id of ["p1", "p2", "p3", "p4", "p5"]) {
      await store.findOrCreateByStepKey(expiringPauseOf(id));
      if (id !== "p1") await store.markSentByTenantIdAndPauseId("default", id, NO_RECIPIENTS);
    }
    await rowsOn(
      database.url(),
      `CREATE TRIGGER no_notices BEFORE INSERT ON agboss_pause_notices
         FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'disk full'`,
    );
    const late = new Date("2026-01-05T10:30:00.000Z");

    const refused = [
      () => store.markSentByTenantIdAndPauseId("default", "p1", RECIPIENTS),
      () => store.resolveByTenantIdAndPauseId("default", "p2", APPROVED, MID, RECIPIENTS),
      () =>
        store.cancelByTenantIdAndPauseId(
          "default",
          "p3",
          PauseResolution.Cancelled,
          MID,
          RECIPIENTS,
        ),
      () => store.expireByTenantIdAndPauseId("default", "p4", {}, late, RECIPIENTS),
      async () =>
        store.changeTimeoutByTenantIdAndPauseId(
          "default",
          "p5",
          {
            expiresAt: new Date("2026-01-05T12:00:00.000Z"),
            previousExpiresAt: DEADLINE,
            seen: await seenNowOf(store, "default", "p5"),
          },
          MID,
          RECIPIENTS,
        ),
    ];

    for (const attempt of refused) await expect(attempt()).rejects.toThrow("disk full");
    expect(await stateOf("p1")).toEqual({ status: PauseStatus.Pending, isSent: false });
    for (const id of ["p2", "p3", "p4", "p5"])
      expect(await stateOf(id)).toEqual({ status: PauseStatus.Pending, isSent: true });
    expect((await store.findByTenantIdAndPauseId("default", "p5"))?.expiresAt).toEqual(
      new Date("2026-01-05T10:00:00.000Z"),
    );
    expect(await noticeCount()).toBe(0);
    await rowsOn(database.url(), "DROP TRIGGER no_notices");
  });

  it("killed between the two writes — the change made, the notice held — the change is not there", async () => {
    await rowsOn(database.url(), "DELETE FROM agboss_pauses");
    const store = instanceOn(database.url());
    await store.findOrCreateByStepKey(expiringPauseOf("held"));
    await store.markSentByTenantIdAndPauseId("default", "held", NO_RECIPIENTS);
    // the notice's insert waits for a named lock: the hold point between the two writes
    await rowsOn(
      database.url(),
      `CREATE TRIGGER hold_notices BEFORE INSERT ON agboss_pause_notices
         FOR EACH ROW BEGIN
           DO GET_LOCK('${HOLD_NAME}', 60);
           DO RELEASE_LOCK('${HOLD_NAME}');
         END`,
    );
    const holder = await sessionOf();
    await holder.query("SELECT GET_LOCK(?, 60)", [HOLD_NAME]);

    const resolving = store.resolveByTenantIdAndPauseId(
      "default",
      "held",
      APPROVED,
      MID,
      RECIPIENTS,
    );
    const outcome = resolving.then(
      () => "resolved",
      () => "killed",
    );
    let waiting: Record<string, unknown> | undefined;
    while (waiting === undefined)
      waiting = (
        await rowsOn(
          database.url(),
          "SELECT id FROM performance_schema.processlist WHERE state = 'User lock' AND info LIKE '%GET_LOCK%'",
        )
      )[0];
    const midway = await stateOf("held");
    await rowsOn(database.url(), `KILL ${String(Number(waiting.id))}`);
    const result = await outcome;
    await holder.query("SELECT RELEASE_LOCK(?)", [HOLD_NAME]);
    await holder.end();

    expect(midway.status).toBe(PauseStatus.Pending);
    expect(result).toBe("killed");
    expect(await stateOf("held")).toEqual({ status: PauseStatus.Pending, isSent: true });
    expect(await noticeCount()).toBe(0);
    await rowsOn(database.url(), "DROP TRIGGER hold_notices");
    expect(
      await store.resolveByTenantIdAndPauseId("default", "held", APPROVED, MID, RECIPIENTS),
    ).toMatchObject({ status: PauseStatus.Resolved });
    expect(await noticeCount()).toBe(3);
  });
});
