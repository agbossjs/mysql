import { VirtualClock } from "@agboss/core/testing";
import { describe, expect, it } from "vitest";
import { MySqlPausedExecutionRepository } from "../../src/stores/mysql-paused-execution.repository.js";
import { testDatabase } from "../support/database.js";
import { blockedBefore, finish, openTransaction } from "./pause-locks.js";
import {
  APPROVED,
  MID,
  NINE,
  RECIPIENTS,
  connectionTo,
  expiringPauseOf,
  instanceOn,
  pauseOf,
  rowsOn,
} from "./pause-fixtures.js";
import { pausedRun } from "./paused-run.fixture.js";

/**
 * Each clause of the pause row's statements a test proves (agbossjs/agboss#1302): dropping it from
 * the statement, one at a time, fails one of these.
 */
const database = testDatabase();
const store = (): ReturnType<typeof instanceOn> => instanceOn(database.url());

const noticeCount = async (pauseId: string): Promise<number> =>
  Number(
    (
      await rowsOn(
        database.url(),
        "SELECT COUNT(*) AS n FROM agboss_pause_notices WHERE pause_id = ?",
        [pauseId],
      )
    )[0]?.n,
  );

describe("a pause's row", () => {
  it("is read under its lock: a markSent waits for the writer of the flag, then finds it set and writes nothing", async () => {
    await store().findOrCreateByStepKey(pauseOf("locked"));
    const writer = await openTransaction(database.url());
    await writer.connection.query(
      "UPDATE agboss_pauses SET record = JSON_SET(record, '$.isSent', true) WHERE pause_id = 'locked'",
    );

    const marking = store().markSentByTenantIdAndPauseId("default", "locked", RECIPIENTS);
    const isBlocked = await blockedBefore(database.url(), writer.id, marking);
    await finish(writer, "COMMIT");

    expect(isBlocked).toBe(true);
    expect(await marking).toBe(true);
    expect(await noticeCount("locked")).toBe(0);
  });

  it("of a step is the one unique key the insert reads past: a pause id taken by another step is an error", async () => {
    await store().findOrCreateByStepKey(pauseOf("same-id", "run-1:step-a"));

    await expect(
      store().findOrCreateByStepKey(pauseOf("same-id", "run-1:step-b")),
    ).rejects.toMatchObject({ errno: 1062 });
  });

  it("of a step made at once by two instances is one pause: the second reads the first's, with its id", async () => {
    const [first, second] = await Promise.all([
      store().findOrCreateByStepKey(pauseOf("race-a", "run-1:raced")),
      store().findOrCreateByStepKey(pauseOf("race-b", "run-1:raced")),
    ]);

    expect(second.pauseId).toBe(first.pauseId);
    expect(
      await rowsOn(
        database.url(),
        "SELECT pause_id FROM agboss_pauses WHERE step_key = 'run-1:raced'",
      ),
    ).toHaveLength(1);
  });

  it("is reminded only while it is pending: a resolved pause's reminder is none", async () => {
    await store().findOrCreateByStepKey(expiringPauseOf("reminded"));
    await store().resolveByTenantIdAndPauseId("default", "reminded", APPROVED, NINE, RECIPIENTS);

    expect(await store().remindByTenantIdAndPauseId("default", "reminded", MID, RECIPIENTS)).toBe(
      false,
    );
  });

  it("keeps its columns beside the record: what the scans read is what the record says", async () => {
    await store().findOrCreateByStepKey({
      ...expiringPauseOf("mirrored"),
      assignees: ["alice", "bob"],
      externalRef: "TICKET-7",
    });
    await store().resolveByTenantIdAndPauseId("default", "mirrored", APPROVED, NINE, RECIPIENTS);

    const [row] = await rowsOn(
      database.url(),
      `SELECT status, resolved_at, expires_at, remind_at, target, channel, external_ref, is_sent,
         is_reassignment, asked_at, CAST(assignees AS CHAR) AS assignees
       FROM agboss_pauses WHERE pause_id = 'mirrored'`,
    );
    expect(row).toEqual({
      status: "resolved",
      resolved_at: NINE.getTime(),
      expires_at: new Date("2026-01-05T10:00:00.000Z").getTime(),
      remind_at: new Date("2026-01-05T09:30:00.000Z").getTime(),
      target: "refund-tool-approval",
      channel: "refund-approval-channel",
      external_ref: "TICKET-7",
      is_sent: 0,
      is_reassignment: 0,
      asked_at: NINE.getTime(),
      assignees: '["alice", "bob"]',
    });
  });
});

describe("a paused run's row", () => {
  it("saved again takes the new run id, workflow version, config hash and time with the new run", async () => {
    const clock = new VirtualClock();
    const pauses = new MySqlPausedExecutionRepository(connectionTo(database.url()), clock);
    await rowsOn(
      database.url(),
      `INSERT INTO agboss_paused_executions VALUES ('acme', 'thread-1', 'run-1', ?, '1.0.0', 'hash-1', 1, '[]')`,
      [JSON.stringify({ ...pausedRun, tenantId: "acme", threadId: "thread-1", runId: "run-1" })],
    );
    const found = await pauses.findByTenantIdAndThreadId("acme", "thread-1");
    if (found === undefined) throw new Error("the run was not stored");

    await pauses.save({
      run: { ...found.run, runId: "run-2" },
      workflowVersion: "2.0.0",
      configHash: "hash-2",
    });

    const rows = await rowsOn(
      database.url(),
      "SELECT run_id, workflow_version, config_hash, paused_at FROM agboss_paused_executions WHERE thread_id = 'thread-1'",
    );
    expect(rows).toEqual([
      {
        run_id: "run-2",
        workflow_version: "2.0.0",
        config_hash: "hash-2",
        paused_at: clock.now().getTime(),
      },
    ]);
  });
});
