import {
  ExecutionAuditEventKind,
  HandOverReason,
  HandOverSite,
  IdempotencyRunEventOutcome,
  type IdempotencyRunRecord,
  LeaseTakeoverReason,
  OutboundCallEventOutcome,
  OutboundCallStatus,
  type OutboundCallEventRecord,
  type LeaseTakeoverRecord,
  type StepHandedOverRecord,
} from "@agboss/core";
import { describe, expect, it } from "vitest";
import { MySqlExecutionAuditLogRepository } from "../../src/stores/mysql-execution-audit-log.repository.js";
import { testDatabase } from "../support/database.js";
import { connectionTo, raw, rawRows } from "../support/history-stores.js";

/**
 * The audit log's edges beyond the contract: every kind and every optional field round-trips (an
 * absent one stays absent), rows are found by tenant and root only, a row that is not a record is
 * refused, and a lost connection rejects every operation.
 */
const database = testDatabase();

const eventsOn = (url = database.url()) => new MySqlExecutionAuditLogRepository(connectionTo(url));

const step = { nodeId: "charge-action", visitNumber: 2, idempotencyKey: "root-e:charge:2" };

const takeover = (root: string, at: string): LeaseTakeoverRecord => ({
  kind: ExecutionAuditEventKind.Takeover,
  occurredAt: at,
  tenantId: "acme",
  rootExecutionId: root,
  executionId: root,
  scopeKey: `acme:${root}`,
  token: 1,
  holderInstanceId: "instance-1",
  reason: LeaseTakeoverReason.RemoteChild,
});

const fenced = (root: string): IdempotencyRunRecord => ({
  kind: ExecutionAuditEventKind.IdempotencyRun,
  occurredAt: "2026-01-05T09:00:00.250Z",
  tenantId: "acme",
  rootExecutionId: root,
  executionId: `${root}/child`,
  scopeKey: `acme:${root}`,
  token: 3,
  holderInstanceId: "instance-2",
  name: "charge",
  outcome: IdempotencyRunEventOutcome.Replayed,
  step,
  writtenToken: 2,
});

const handedOver = (root: string): StepHandedOverRecord => ({
  kind: ExecutionAuditEventKind.HandedOver,
  occurredAt: "2026-01-05T09:00:00.500Z",
  tenantId: "acme",
  rootExecutionId: root,
  executionId: root,
  scopeKey: `acme:${root}`,
  token: 2,
  holderInstanceId: "instance-1",
  reason: HandOverReason.ApplicationStopping,
  site: HandOverSite.Compensation,
  step,
});

describe("MySqlExecutionAuditLogRepository", () => {
  it("every kind round-trips with its own fields; an absent optional field stays absent, milliseconds kept", async () => {
    const events = eventsOn();
    const rows = [
      takeover("root-kinds", "2026-01-05T09:00:00.001Z"),
      fenced("root-kinds"),
      handedOver("root-kinds"),
    ];
    for (const row of rows) await events.save(row);

    const found = await events.findAllByTenantIdAndRootExecutionIdOrderByOccurredAt(
      "acme",
      "root-kinds",
    );

    expect(found).toEqual(rows);
    expect(found[0]).not.toHaveProperty("previousHolderInstanceId");
    expect(found[0]).not.toHaveProperty("checkpointId");
    expect(found[2]).not.toHaveProperty("observedToken");
  });

  it("agbossjs/agboss#1611: the traceparent of a takeover and of a hand-over round-trips; one that is none is read as absent", async () => {
    const events = eventsOn();
    const traceparent = `00-${"a1".repeat(16)}-${"b2".repeat(8)}-01`;
    const malformed = [
      `01-${"a1".repeat(16)}-${"b2".repeat(8)}-01`,
      `00-${"0".repeat(32)}-${"b2".repeat(8)}-01`,
      `00-${"a1".repeat(16)}-${"0".repeat(16)}-01`,
      `00-${"A1".repeat(16)}-${"b2".repeat(8)}-01`,
      `x${traceparent}`,
      `${traceparent}-more`,
    ];
    const plain = takeover("root-trace", "2026-01-05T09:00:00.001Z");
    await events.save({ ...plain, traceparent });
    await events.save({ ...handedOver("root-trace"), traceparent });
    for (const value of malformed)
      await events.save({ ...takeover("root-malformed", plain.occurredAt), traceparent: value });

    const readOf = (root: string) =>
      events.findAllByTenantIdAndRootExecutionIdOrderByOccurredAt("acme", root);
    expect(await readOf("root-trace")).toEqual([
      { ...plain, traceparent },
      { ...handedOver("root-trace"), traceparent },
    ]);
    const read = await readOf("root-malformed");
    expect(read).toHaveLength(malformed.length);
    for (const row of read) expect(row).toEqual(takeover("root-malformed", plain.occurredAt));
  });

  it("rows are found by their root, not by the execution they are about (a child's row is its root's)", async () => {
    const events = eventsOn();
    await events.save(fenced("root-child"));

    expect(
      await events.findAllByTenantIdAndRootExecutionIdOrderByOccurredAt("acme", "root-child/child"),
    ).toEqual([]);
    expect(
      await events.findAllByTenantIdAndRootExecutionIdOrderByOccurredAt("acme", "root-child"),
    ).toHaveLength(1);
  });

  it("the sweep removes by time across every ended tree and tenant, and nothing at or after the cutoff", async () => {
    const events = eventsOn();
    await events.save(takeover("root-old", "2026-01-05T08:59:59.999Z"));
    await events.save({ ...takeover("root-old", "2026-01-05T08:00:00.000Z"), tenantId: "other" });
    await events.save(takeover("root-kept", "2026-01-05T09:00:00.000Z"));

    await events.deleteExpired(new Date("2026-01-05T09:00:00.000Z"), () => Promise.resolve(true));

    expect(
      await events.findAllByTenantIdAndRootExecutionIdOrderByOccurredAt("acme", "root-old"),
    ).toEqual([]);
    expect(
      await events.findAllByTenantIdAndRootExecutionIdOrderByOccurredAt("other", "root-old"),
    ).toEqual([]);
    expect(
      await events.findAllByTenantIdAndRootExecutionIdOrderByOccurredAt("acme", "root-kept"),
    ).toHaveLength(1);
  });

  it("a row that is not a lease record is refused when read, never handed to the framework", async () => {
    const events = eventsOn();
    const record = JSON.stringify({ ...takeover("root-bad", "x"), reason: "stolen" });
    await raw(
      database.url(),
      `INSERT INTO agboss_execution_lease_events (tenant_id, root_execution_id, occurred_at, record)
       VALUES ('acme', 'root-bad', 0, '${record}')`,
    );

    await expect(
      events.findAllByTenantIdAndRootExecutionIdOrderByOccurredAt("acme", "root-bad"),
    ).rejects.toThrow();
  });

  it("a lost connection rejects ping, save, the read and the sweep: the core logs audit-log.failed", async () => {
    const down = eventsOn("mysql://root:pw@127.0.0.1:1/none");

    await expect(down.ping()).rejects.toThrow();
    await expect(down.save(takeover("root-down", "2026-01-05T09:00:00.000Z"))).rejects.toThrow();
    await expect(
      down.findAllByTenantIdAndRootExecutionIdOrderByOccurredAt("acme", "root-down"),
    ).rejects.toThrow();
    await expect(down.deleteExpired(new Date(), () => Promise.resolve(true))).rejects.toThrow();
  });

  it("#508: the business key's and the superseded rows round-trip — replayedFrom, supersededBy, closedLease, the new outcomes", async () => {
    const events = eventsOn();
    const origin = { executionId: "root-other", nodeId: "charge-action", visitNumber: 3 };
    const call = (outcome: OutboundCallEventOutcome, at: string): OutboundCallEventRecord => ({
      kind: ExecutionAuditEventKind.OutboundCall,
      occurredAt: at,
      tenantId: "acme",
      rootExecutionId: "root-508",
      executionId: "root-508",
      scopeKey: "acme:root-508",
      token: 2,
      holderInstanceId: "instance-2",
      name: "charge",
      target: "payments",
      operation: "charge",
      status: OutboundCallStatus.Completed,
      attempt: 1,
      outcome,
      step,
    });
    const rows = [
      { ...fenced("root-508"), occurredAt: "2026-01-05T09:00:00.100Z", replayedFrom: origin },
      {
        ...call(OutboundCallEventOutcome.LeaseClosed, "2026-01-05T09:00:00.200Z"),
        closedLease: { rootExecutionId: "root-a", leaseExecutionId: "root-a", token: 1 },
      },
      {
        ...call(OutboundCallEventOutcome.AttemptSuperseded, "2026-01-05T09:00:00.300Z"),
        supersededBy: 2,
      },
      {
        ...call(OutboundCallEventOutcome.Replayed, "2026-01-05T09:00:00.400Z"),
        replayedFrom: origin,
      },
    ];
    for (const row of rows) await events.save(row);

    const found = await events.findAllByTenantIdAndRootExecutionIdOrderByOccurredAt(
      "acme",
      "root-508",
    );

    expect(found).toEqual(rows);
  });
});

describe("the audit log's keys and order", () => {
  it("a tree's rows are the tree's own: the same root of another tenant is another tree", async () => {
    const events = eventsOn();
    await events.save(takeover("root-shared", "2026-01-05T09:00:00.000Z"));
    await events.save({
      ...takeover("root-shared", "2026-01-05T09:00:01.000Z"),
      tenantId: "globex",
    });

    expect(
      await events.findAllByTenantIdAndRootExecutionIdOrderByOccurredAt("acme", "root-shared"),
    ).toHaveLength(1);
    expect(
      await events.findAllByTenantIdAndRootExecutionIdOrderByOccurredAt("globex", "root-shared"),
    ).toHaveLength(1);
  });

  it("rows of one moment come back in the order they were saved, and a later row last whatever its id", async () => {
    const events = eventsOn();
    const rows = [
      { ...takeover("root-order", "2026-01-05T09:00:00.000Z"), token: 1 },
      { ...takeover("root-order", "2026-01-05T09:00:00.000Z"), token: 2 },
      { ...takeover("root-order", "2026-01-05T08:00:00.000Z"), token: 3 },
    ];
    for (const row of rows) await events.save(row);

    const found = await events.findAllByTenantIdAndRootExecutionIdOrderByOccurredAt(
      "acme",
      "root-order",
    );

    expect(found.map((row) => row.token)).toEqual([3, 1, 2]);
  });

  it("the sweep skips a tree that is not ended, asks once per tree, and counts what it removed", async () => {
    const events = eventsOn();
    await events.save(takeover("root-live", "2020-01-05T08:00:00.000Z"));
    await events.save(takeover("root-live", "2020-01-05T08:00:01.000Z"));
    await events.save(takeover("root-done", "2020-01-05T08:00:00.000Z"));
    await events.save(takeover("root-done", "2020-01-05T08:00:01.000Z"));
    const asked: string[] = [];

    const removed = await events.deleteExpired(new Date("2020-06-01T00:00:00.000Z"), (tree) => {
      // the other tests' rows of this file are no part of this one: they are never ended
      if (
        !tree.rootExecutionId.startsWith("root-live") &&
        !tree.rootExecutionId.startsWith("root-done")
      )
        return Promise.resolve(false);
      asked.push(tree.rootExecutionId);
      return Promise.resolve(tree.rootExecutionId === "root-done");
    });

    expect(removed).toBe(2);
    expect([...asked].sort()).toEqual(["root-done", "root-live"]);
    expect(
      await events.findAllByTenantIdAndRootExecutionIdOrderByOccurredAt("acme", "root-live"),
    ).toHaveLength(2);
    expect(
      await events.findAllByTenantIdAndRootExecutionIdOrderByOccurredAt("acme", "root-done"),
    ).toHaveLength(0);
  });

  it("a row is the record's tree and moment in its columns", async () => {
    await eventsOn().save(takeover("root-columns", "2026-01-05T09:00:00.250Z"));

    const rows = await rawRows(
      database.url(),
      "SELECT tenant_id, root_execution_id, occurred_at FROM agboss_execution_lease_events WHERE root_execution_id = 'root-columns'",
    );

    expect(rows).toEqual([
      {
        tenant_id: "acme",
        root_execution_id: "root-columns",
        occurred_at: Date.parse("2026-01-05T09:00:00.250Z"),
      },
    ]);
  });
});
