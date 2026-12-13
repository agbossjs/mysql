import {
  ExecutionError,
  ExecutionHistoryStatus,
  type ExecutionAnomalyMark,
  type ExecutionFeedbackEntry,
  type ExecutionHistoryRecord,
} from "@agboss/core";
import { routeSignatureOf } from "@agboss/core/stores";
import { describe, expect, it } from "vitest";
import { MySqlExecutionHistoryRepository } from "../../src/stores/mysql-execution-history.repository.js";
import { testDatabase } from "../support/database.js";
import { connectionTo, raw, rawRows } from "../support/history-stores.js";
import { NINE, recordOf } from "../support/history-records.js";

/**
 * The history's edges beyond the contract: the same root saved twice keeps one row — its columns
 * moved with it, so a paused record that ended is swept —, ids of one start are ordered by code
 * point, a tenant's period is paged, the filters of a search, a row that is not a record is
 * refused, and a lost connection rejects.
 */
const database = testDatabase();

const historyOn = (url = database.url()) => new MySqlExecutionHistoryRepository(connectionTo(url));

const DAY = {
  from: new Date("2026-01-05T00:00:00.000Z"),
  to: new Date("2026-01-06T00:00:00.000Z"),
};

const FEEDBACK: ExecutionFeedbackEntry = { recordedAt: NINE, score: 1, kind: "thumbs", tags: [] };
const ANOMALY: ExecutionAnomalyMark = { code: "slow", markedAt: NINE };

const idsOf = (records: readonly ExecutionHistoryRecord[]): string[] =>
  records.map((record) => record.executionId);

describe("MySqlExecutionHistoryRepository", () => {
  it("the same root saved twice is one row, the last save's: its thread, its end and its record", async () => {
    const [first, second] = [historyOn(), historyOn()];
    await first.save(recordOf("twice", { status: ExecutionHistoryStatus.Paused }));
    await second.save(recordOf("twice", { threadId: "thread-9" }));

    const rows = await rawRows(
      database.url(),
      "SELECT thread_id, ended_at, started_at FROM agboss_execution_history WHERE execution_id = 'twice'",
    );
    expect(rows).toEqual([
      {
        thread_id: "thread-9",
        ended_at: Date.parse("2026-01-05T09:00:05.000Z"),
        started_at: Date.parse(NINE),
      },
    ]);
    expect(await first.findByTenantIdAndExecutionId("acme", "twice")).toEqual(
      recordOf("twice", { threadId: "thread-9" }),
    );
    expect(await first.findAllByTenantIdAndThreadId("acme", "thread-1")).toEqual([]);
  });

  it("a paused record that ended later is swept once its end is before the cutoff", async () => {
    const history = historyOn();
    await history.save(recordOf("ended-later", { status: ExecutionHistoryStatus.Paused }));
    await history.deleteExpired(new Date("2026-02-01T00:00:00.000Z"));
    expect(await history.findAllByExecutionId("ended-later")).toHaveLength(1);

    await history.save(recordOf("ended-later"));
    await history.deleteExpired(new Date("2026-02-01T00:00:00.000Z"));

    expect(await history.findAllByExecutionId("ended-later")).toEqual([]);
  });

  it("the final save keeps the first start, the feedback and the anomalies, and their counts (Decision 99)", async () => {
    const history = historyOn();
    await history.save(recordOf("decision-99", { status: ExecutionHistoryStatus.Running }));
    await history.appendFeedback("acme", "decision-99", FEEDBACK);
    await history.markAnomaly("acme", "decision-99", ANOMALY);

    await history.save(recordOf("decision-99", { startedAt: "2026-01-05T10:00:00.000Z" }));

    const found = await history.findByTenantIdAndExecutionId("acme", "decision-99");
    expect(found?.startedAt).toBe(NINE);
    expect(found?.feedback).toEqual([FEEDBACK]);
    expect(found?.anomalies).toEqual([ANOMALY]);
    expect(found?.status).toBe(ExecutionHistoryStatus.Finished);
    expect(
      await rawRows(
        database.url(),
        "SELECT started_at, feedback_count, anomaly_count FROM agboss_execution_history WHERE execution_id = 'decision-99'",
      ),
    ).toEqual([{ started_at: Date.parse(NINE), feedback_count: 1, anomaly_count: 1 }]);
  });

  it("records of one start are ordered by id by code point, whatever the connection's collation", async () => {
    const history = historyOn();
    for (const id of ["order-b", "order-a", "order-B"])
      await history.save(recordOf(id, { tenantId: "collation", threadId: "thread-c" }));

    expect(idsOf(await history.findAllByTenantIdAndThreadId("collation", "thread-c"))).toEqual([
      "order-B",
      "order-a",
      "order-b",
    ]);
  });

  it("ids that differ by case or by a trailing space are different rows", async () => {
    const history = historyOn();
    for (const id of ["Pad", "pad", "pad "]) await history.save(recordOf(id, { tenantId: "pads" }));

    expect(idsOf(await history.findAllByTenantIdAndThreadId("pads", "thread-1"))).toEqual([
      "Pad",
      "pad",
      "pad ",
    ]);
  });

  it("a tenant's period in pages by the keyset: no offset, a start at its end is out, a foreign cursor is a RangeError", async () => {
    const history = historyOn();
    const at = (hour: string) => `2026-01-05T${hour}:00:00.000Z`;
    for (const [id, hour] of [
      ["page-1", "01"],
      ["page-2", "02"],
      ["page-3", "03"],
    ] as const)
      await history.save(recordOf(id, { tenantId: "paged", startedAt: at(hour) }));
    await history.save(
      recordOf("page-next-day", { tenantId: "paged", startedAt: DAY.to.toISOString() }),
    );

    const page = (cursor: string | undefined, limit: number) =>
      history.query({
        tenantId: "paged",
        from: DAY.from,
        to: DAY.to,
        limit,
        ...(cursor === undefined ? {} : { cursor }),
      });

    const first = await page(undefined, 2);
    expect(idsOf(first.items)).toEqual(["page-1", "page-2"]);
    expect(first.nextCursor).toBeDefined();
    const last = await page(first.nextCursor, 2);
    expect(idsOf(last.items)).toEqual(["page-3"]);
    expect(last.nextCursor).toBeUndefined();
    await expect(page("x", 2)).rejects.toThrow(RangeError);
    await expect(page(undefined, 0)).rejects.toThrow(RangeError);
  });

  it("records that start at one moment are paged by tenant, then by execution id, none twice and none lost", async () => {
    const history = historyOn();
    const ids = [
      ["same-b", "tn-b"],
      ["same-a", "tn-b"],
      ["same-c", "tn-a"],
      ["same-A", "tn-a"],
    ] as const;
    for (const [id, tenantId] of ids) await history.save(recordOf(id, { tenantId }));

    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await history.query({
        from: DAY.from,
        to: DAY.to,
        workflow: "desk-workflow",
        limit: 1,
        ...(cursor === undefined ? {} : { cursor }),
      });
      seen.push(
        ...page.items
          .filter((item) => item.executionId.startsWith("same-"))
          .map((item) => `${item.tenantId}/${item.executionId}`),
      );
      cursor = page.nextCursor;
    } while (cursor !== undefined);

    expect(seen).toEqual(["tn-a/same-A", "tn-a/same-c", "tn-b/same-a", "tn-b/same-b"]);
  });

  it("the filters of a search: route signature, status, feedback and anomaly counts, each alone and together", async () => {
    const history = historyOn();
    const tenantId = "filters";
    const other = ["desk-workflow-start", "elsewhere"];
    await history.save(recordOf("f-plain", { tenantId }));
    await history.save(recordOf("f-route", { tenantId, path: other }));
    await history.save(recordOf("f-paused", { tenantId, status: ExecutionHistoryStatus.Paused }));
    await history.save(recordOf("f-marked", { tenantId }));
    await history.appendFeedback(tenantId, "f-marked", FEEDBACK);
    await history.markAnomaly(tenantId, "f-marked", ANOMALY);
    const search = (extra: Partial<Parameters<typeof history.query>[0]>) =>
      history.query({ tenantId, from: DAY.from, to: DAY.to, ...extra });

    expect(idsOf((await search({ routeSignature: routeSignatureOf(other) })).items)).toEqual([
      "f-route",
    ]);
    expect(idsOf((await search({ status: [ExecutionHistoryStatus.Paused] })).items)).toEqual([
      "f-paused",
    ]);
    expect((await search({ status: [] })).items).toEqual([]);
    expect(idsOf((await search({ hasFeedback: true })).items)).toEqual(["f-marked"]);
    expect(idsOf((await search({ hasAnomaly: true })).items)).toEqual(["f-marked"]);
    expect(idsOf((await search({ hasFeedback: false, hasAnomaly: false })).items).sort()).toEqual([
      "f-paused",
      "f-plain",
      "f-route",
    ]);
    expect(
      (await search({ routeSignature: routeSignatureOf(other), hasFeedback: true })).items,
    ).toEqual([]);
  });

  it("a route signature is found whole: a signature of the same hash prefix or of another tenant does not match", async () => {
    const history = historyOn();
    await history.save(recordOf("route-1", { tenantId: "routes", path: ["a", "b"] }));
    await history.save(recordOf("route-2", { tenantId: "routes-2", path: ["a", "b"] }));

    const found = await history.query({
      tenantId: "routes",
      from: DAY.from,
      to: DAY.to,
      routeSignature: routeSignatureOf(["a", "b"]),
    });

    expect(idsOf(found.items)).toEqual(["route-1"]);
  });

  it("a record whose start is no instant is refused before any statement", async () => {
    const history = historyOn();

    await expect(history.save(recordOf("bad-start", { startedAt: "not a time" }))).rejects.toThrow(
      RangeError,
    );
    expect(await history.findAllByExecutionId("bad-start")).toEqual([]);
  });

  it("an erased tree refuses the save, naming it, and keeps the row as it was", async () => {
    const history = historyOn();
    await history.save(recordOf("gone", { tenantId: "erased" }));
    await raw(
      database.url(),
      "UPDATE agboss_tree_fences SET erased_at = 1 WHERE tenant_id = 'erased' AND root_execution_id = 'gone'",
    );

    const refused = history.save(recordOf("gone", { tenantId: "erased", threadId: "moved" }));

    await expect(refused).rejects.toBeInstanceOf(ExecutionError.Erased);
    await expect(refused).rejects.toThrow(/saveExecutionHistory/u);
    expect((await history.findByTenantIdAndExecutionId("erased", "gone"))?.threadId).toBe(
      "thread-1",
    );
  });

  it("a row that is not a history record is refused when read, never handed to the framework", async () => {
    const history = historyOn();
    const record = JSON.stringify({ ...recordOf("bad"), status: "lost" });
    await raw(
      database.url(),
      `INSERT INTO agboss_execution_history (tenant_id, execution_id, thread_id, started_at, workflow, route, status, record, actor_ids)
       VALUES ('acme', 'bad', 'thread-bad', 0, 'w', 'r', 'lost', '${record}', '[]')`,
    );

    await expect(history.findByTenantIdAndExecutionId("acme", "bad")).rejects.toThrow(
      /not readable/u,
    );
    await expect(history.findAllByExecutionId("bad")).rejects.toThrow(/not readable/u);
  });

  it("a lost connection rejects ping, the save, every read and the sweep", async () => {
    const down = historyOn("mysql://root:pw@127.0.0.1:1/none");

    await expect(down.ping()).rejects.toThrow();
    await expect(down.save(recordOf("down"))).rejects.toThrow();
    await expect(down.findByTenantIdAndExecutionId("acme", "down")).rejects.toThrow();
    await expect(down.findAllByExecutionId("down")).rejects.toThrow();
    await expect(down.findAllByTenantIdAndThreadId("acme", "t")).rejects.toThrow();
    await expect(down.query({ tenantId: "acme", from: DAY.from, to: DAY.to })).rejects.toThrow();
    await expect(down.appendFeedback("acme", "down", FEEDBACK)).rejects.toThrow();
    await expect(down.markAnomaly("acme", "down", ANOMALY)).rejects.toThrow();
    await expect(down.compactPayloadsBefore(DAY.to)).rejects.toThrow();
    await expect(down.deleteRunning("acme", "down")).rejects.toThrow();
    await expect(down.deleteExpired(DAY.to)).rejects.toThrow();
  });
});
