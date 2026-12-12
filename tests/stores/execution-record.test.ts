import { pauseAnswerRecordOfValue, PauseRespondent } from "@agboss/core/stores";
import {
  ComponentKind,
  ExecutionRecordStatus,
  PauseResolution,
  type PauseAnswerRecord,
} from "@agboss/core";
import { VirtualClock } from "@agboss/core/testing";
import { usd } from "@agboss/core/units";
import { describe, expect, it } from "vitest";
import { testDatabase } from "../support/database.js";
import { outcomeOf, raw, rawRows, recordOf, recordsOn } from "../support/record-stores.js";

/**
 * Every method of MySqlExecutionRecordRepository beyond the contract: what eval, replay,
 * golden sets, memory and the pause log read — as the core's Turn store answers them.
 */
const database = testDatabase();
const { Answered, Running, Paused, Failed } = ExecutionRecordStatus;

/** A thread of `desk-workflow` with records of `statuses`, in that order; their ids. */
async function threadWith(
  records: ReturnType<typeof recordsOn>,
  statuses: readonly ExecutionRecordStatus[],
  fields: Parameters<typeof recordOf>[2] = {},
): Promise<{ readonly threadId: string; readonly ids: readonly string[] }> {
  const threadId = await records.createThread({ workflow: "desk-workflow", tenantId: "default" });
  const ids: string[] = [];
  for (const [index, status] of statuses.entries())
    ids.push(
      (
        await records.append(
          recordOf(threadId, status, { runId: `run-${String(index + 1)}`, ...fields }),
        )
      ).id,
    );
  return { threadId, ids };
}

const answerOf = (stepKey: string, askedAt: string): PauseAnswerRecord =>
  pauseAnswerRecordOfValue({
    pauseId: undefined,
    executionId: "run-1",
    step: {
      component: {
        name: "clerk-agent",
        kind: ComponentKind.Agent,
        promptHash: undefined,
        schemaHash: undefined,
      },
      nodeId: "clerk-agent",
      visitNumber: 1,
      idempotencyKey: stepKey,
      callId: "call-1",
      itemIndex: undefined,
      copyNumber: 1,
      toolLoopIteration: 2,
      validationAttempts: 0,
    },
    target: "refund-tool-approval",
    channel: "refund-approval-channel",
    respondent: PauseRespondent.Delegate,
    actor: { id: "manager-17" },
    resolution: PauseResolution.Replied,
    askedAt,
    resolvedAt: "2026-01-05T10:00:00.000Z",
    decision: { approved: true },
    input: { text: "10 USD" },
    trail: [
      {
        action: "opened",
        at: askedAt,
        target: "refund-tool-approval",
        channel: "refund-approval-channel",
      },
    ],
  });

describe("MySqlExecutionRecordRepository", () => {
  it("threads: ids from the IdGenerator, a caller's own id kept, the first creation wins", async () => {
    const records = recordsOn(database.url());

    const made = await records.createThread({ workflow: "desk-workflow", tenantId: "default" });
    const own = await records.createThread({
      workflow: "desk-workflow",
      tenantId: "default",
      threadId: "my-thread",
      ownerId: "dana",
    });
    const again = await records.createThread({
      workflow: "desk-workflow",
      tenantId: "default",
      threadId: "my-thread",
      ownerId: "eve",
    });

    expect(made).toMatch(/^thread-\d+$/);
    expect([own, again]).toEqual(["my-thread", "my-thread"]);
    expect(await records.threadOwner("desk-workflow", "default", "my-thread")).toEqual({
      owner: "dana",
    });
    expect(await records.threadOwner("desk-workflow", "default", made)).toEqual({
      owner: undefined,
    });
    expect(await records.threadOwner("desk-workflow", "acme", made)).toBeUndefined();
    expect(await records.hasThread("desk-workflow", "acme", made)).toBe(false);
  });

  it("a thread id created on several instances at once is created once: its first owner is kept (agbossjs/agboss#133)", async () => {
    const writers = 4;
    const url = database.url();
    // every write to a thread row is logged by the server itself: the insert that won, and any later overwrite
    await raw(
      url,
      "CREATE TABLE thread_writes (id VARCHAR(255), op VARCHAR(16), owner VARCHAR(255))",
      `CREATE TRIGGER log_thread_insert AFTER INSERT ON agboss_threads FOR EACH ROW
         INSERT INTO thread_writes VALUES (NEW.id, 'INSERT', NEW.owner)`,
      `CREATE TRIGGER log_thread_update AFTER UPDATE ON agboss_threads FOR EACH ROW
         INSERT INTO thread_writes VALUES (NEW.id, 'UPDATE', NEW.owner)`,
    );
    const instances = Array.from({ length: writers }, () => recordsOn(url));
    await Promise.all(instances.map((records) => records.ping()));
    try {
      for (let round = 0; round < 8; round += 1) {
        const threadId = `shared-${String(round)}`;
        let release: () => void = () => undefined;
        const go = new Promise<void>((resolve) => {
          release = resolve;
        });
        const running = instances.map(async (records, index) => {
          await go;
          return records.createThread({
            workflow: "desk-workflow",
            tenantId: "default",
            threadId,
            ownerId: `owner-${String(index)}`,
          });
        });
        release();

        expect(await Promise.all(running)).toEqual(Array.from({ length: writers }, () => threadId));

        const writes = await rawRows(
          url,
          `SELECT op, owner FROM thread_writes WHERE id = '${threadId}'`,
        );
        expect(writes).toHaveLength(1);
        expect(writes[0]).toMatchObject({ op: "INSERT" });
        const winner = String(writes[0]?.owner);
        expect(winner).toMatch(/^owner-[0-3]$/);
        for (const records of instances)
          expect(await records.threadOwner("desk-workflow", "default", threadId)).toEqual({
            owner: winner,
          });
      }
    } finally {
      await raw(
        url,
        "DROP TRIGGER log_thread_insert",
        "DROP TRIGGER log_thread_update",
        "DROP TABLE thread_writes",
      );
    }
  });

  it("append: a new id and the Clock's time; read back as written", async () => {
    const clock = new VirtualClock(new Date("2026-03-01T12:00:00.000Z"));
    const records = recordsOn(database.url(), clock);
    const threadId = await records.createThread({ workflow: "desk-workflow", tenantId: "default" });

    const appended = await records.append(recordOf(threadId, Answered, { replayOf: "earlier" }));

    expect(appended.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(appended.createdAt).toBe("2026-03-01T12:00:00.000Z");
    expect(await records.byIds([appended.id])).toEqual([appended]);
    expect(await records.byIds([])).toEqual([]);
  });

  it("complete writes the outcome whatever the status; completeIfStatus only from the expected one", async () => {
    const records = recordsOn(database.url());
    const { ids } = await threadWith(records, [Paused]);
    const [id = ""] = ids;

    await records.complete(
      id,
      outcomeOf(Answered, { costUsd: usd(0.5), route: ["start", "finish"] }),
    );
    const late = await records.completeIfStatus(id, Paused, outcomeOf(Failed));
    const [stored] = await records.byIds([id]);

    expect(late).toBe(false);
    expect(stored).toMatchObject({
      status: "answered",
      costUsd: usd(0.5),
      route: ["start", "finish"],
    });
  });

  it("the paused -> running mark of an answer, written with no lease on two instances at once: exactly one lands", async () => {
    const [first, second] = [recordsOn(database.url()), recordsOn(database.url())];
    for (let round = 0; round < 5; round += 1) {
      const { ids } = await threadWith(first, [Paused]);
      const [id = ""] = ids;

      const marks = await Promise.all([
        first.completeIfStatus(id, Paused, outcomeOf(Running, { costUsd: usd(1) })),
        second.completeIfStatus(id, Paused, outcomeOf(Running, { costUsd: usd(2) })),
      ]);

      expect(marks.filter(Boolean)).toHaveLength(1);
      const [stored] = await first.byIds([id]);
      expect(stored?.status).toBe("running");
      expect(stored?.costUsd).toBe(marks[0] ? 1 : 2);
      // the answer that lost finds the record already moved: a second mark from paused never lands
      expect(
        await second.completeIfStatus(id, Paused, outcomeOf(Running, { costUsd: usd(3) })),
      ).toBe(false);
      expect((await first.byIds([id]))[0]?.costUsd).toBe(marks[0] ? 1 : 2);
    }
  });

  it("a status write for an id no record has changes nothing", async () => {
    const records = recordsOn(database.url());

    expect(await records.completeIfStatus("no-such-id", Paused, outcomeOf(Running))).toBe(false);
  });

  it("ping resolves on the connection's own ping", async () => {
    await expect(recordsOn(database.url()).ping()).resolves.toBeUndefined();
  });

  it("lastTurns: the newest records of a thread, oldest first; another tenant's thread is its own", async () => {
    const records = recordsOn(database.url());
    const { threadId } = await threadWith(records, [Answered, Answered, Answered]);

    const last = await records.lastTurns("default", threadId, 2);

    expect(last.map((record) => record.runId)).toEqual(["run-2", "run-3"]);
    expect(await records.lastTurns("acme", threadId, 2)).toEqual([]);
  });

  it("findByStatus: a page after a record, oldest first", async () => {
    const records = recordsOn(database.url());
    const { ids } = await threadWith(records, [Failed, Running, Failed, Failed]);

    const failed = await records.findByStatus({
      status: Failed,
      limit: 10,
      ...(ids[0] === undefined ? {} : { cursor: ids[0] }),
    });
    const paged = await records.findByStatus({ status: Failed, limit: 2 });

    expect(failed.items.map((record) => record.id)).toEqual([ids[2], ids[3]]);
    expect(failed.nextCursor).toBeUndefined();
    expect(paged.items.map((record) => record.id)).toEqual([ids[0], ids[2]]);
    expect(paged.nextCursor).toBe(ids[2]);
  });

  it("memory: turns after the compaction's last summary, turns before one, a turn's number", async () => {
    const records = recordsOn(database.url());
    const { threadId, ids } = await threadWith(records, [Answered, Answered, Answered, Answered]);
    const [one = "", two = "", three = "", four = ""] = ids;

    const summary = await records.addSummary({
      tenantId: "default",
      threadId,
      workflow: "desk-workflow",
      memory: "rolling",
      fromTurnId: one,
      toTurnId: two,
      turns: 2,
      text: "asked about order 7",
      costUsd: usd(0.002),
    });

    expect(summary).toMatchObject({ id: expect.any(String), memory: "rolling", turns: 2 });
    expect((await records.uncovered("default", threadId, "rolling")).map((r) => r.id)).toEqual([
      three,
      four,
    ]);
    expect(await records.uncovered("default", threadId, "other")).toHaveLength(4);
    expect((await records.before("default", threadId, four, 2)).map((r) => r.id)).toEqual([
      two,
      three,
    ]);
    expect(await records.turnNumber("default", threadId, three)).toBe(3);
  });

  it("summaries: the compaction's newest ones, oldest first, and their count", async () => {
    const records = recordsOn(database.url());
    const { threadId, ids } = await threadWith(records, [Answered, Answered, Answered]);
    const summarise = (from: number, to: number, compaction = "rolling") =>
      records.addSummary({
        tenantId: "default",
        threadId,
        workflow: "desk-workflow",
        memory: compaction,
        fromTurnId: ids[from] ?? "",
        toTurnId: ids[to] ?? "",
        turns: to - from + 1,
        text: `turns ${String(from)}-${String(to)}`,
        costUsd: usd(0.001),
      });
    await summarise(0, 0);
    await summarise(1, 1);
    await summarise(2, 2);
    await summarise(0, 2, "other");

    const latest = await records.latestSummaries("default", threadId, "rolling", 2);

    expect(latest.map((summary) => summary.text)).toEqual(["turns 1-1", "turns 2-2"]);
    expect(await records.summaryCount("default", threadId, "rolling")).toBe(3);
    expect(await records.summaryCount("default", threadId, "none")).toBe(0);
  });

  it("the pause log: kept once per step, read per tree in the order asked", async () => {
    const records = recordsOn(database.url());
    const later = answerOf("run-1:clerk:2", "2026-01-05T09:05:00.000Z");
    const earlier = answerOf("run-1:clerk:1", "2026-01-05T09:00:00.000Z");

    await records.savePauseAnswer("default", "root-log", later);
    await records.savePauseAnswer("default", "root-log", earlier);
    await records.savePauseAnswer("default", "root-log", {
      ...earlier,
      actor: { id: "someone else" },
    });

    const log = await records.findPauseAnswersByTenantIdAndRootExecutionId("default", "root-log");
    expect(log).toEqual([earlier, later]);
    expect(await records.findPauseAnswersByTenantIdAndRootExecutionId("acme", "root-log")).toEqual(
      [],
    );
  });

  it("a stored record that is not one fails loudly when read", async () => {
    const records = recordsOn(database.url());
    const { ids } = await threadWith(records, [Answered]);
    await raw(
      database.url(),
      `UPDATE agboss_execution_records SET status = 'lost' WHERE id = '${String(ids[0])}'`,
      "INSERT INTO agboss_pause_answers (tenant_id, root_execution_id, step_key, asked_at, record, actor_ids) VALUES ('default', 'root-bad', 'k', '', '{\"role\":1}', '[]')",
    );

    await expect(records.byIds(ids)).rejects.toThrow();
    await expect(
      records.findPauseAnswersByTenantIdAndRootExecutionId("default", "root-bad"),
    ).rejects.toThrow(/^a stored pause answer is not readable: the field\(s\) .*executionId/);
  });
});
