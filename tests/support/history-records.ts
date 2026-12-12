import { ComponentKind, ExecutionHistoryStatus, type ExecutionHistoryRecord } from "@agboss/core";
import { CostCategory } from "@agboss/core/stores";
import { usd } from "@agboss/core/units";

/** A finished history record of tenant `acme` as the history tests save it. */
export const NINE = "2026-01-05T09:00:00.000Z";

export const recordOf = (
  executionId: string,
  fields: Partial<ExecutionHistoryRecord> = {},
): ExecutionHistoryRecord => ({
  path: ["desk-workflow-start", "desk-workflow-finish"],
  scope: [],
  outdatedValues: [],
  spend: {
    totalUsd: usd(0),
    calls: 0,
    unknownCalls: 0,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    byCaller: {},
    byCategory: Object.fromEntries(
      Object.values(CostCategory).map((category) => [category, usd(0)]),
    ) as Record<CostCategory, ReturnType<typeof usd>>,
    byModel: {},
    byProvider: {},
    trace: [],
  },
  children: [],
  pauses: [],
  compensations: [],
  toolCalls: [],
  retrievals: [],
  steps: [],
  executionId,
  rootExecutionId: executionId,
  threadId: "thread-1",
  tenantId: "acme",
  application: { name: "desk-application", version: "1.0.0", instanceId: "instance-1" },
  workflow: { name: "desk-workflow", version: "1.0.0", startedVersion: "1.0.0", configHash: "c" },
  status: ExecutionHistoryStatus.Finished,
  startedAt: NINE,
  // a record resting at a pause has not ended
  ...(fields.status === ExecutionHistoryStatus.Paused
    ? {}
    : { endedAt: "2026-01-05T09:00:05.000Z" }),
  start: {
    name: "desk-workflow-start",
    kind: ComponentKind.WorkflowStart,
    promptHash: "",
    schemaHash: "",
  },
  input: { text: "where is order 7?", count: 7, nested: [{ deep: true }] },
  contexts: { tenant: { tenantId: "acme" }, execution: {} },
  feedback: [],
  anomalies: [],
  ...fields,
});
