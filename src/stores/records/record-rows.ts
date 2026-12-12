import type { Turn, TurnOutcome } from "@agboss/core";
import { usd } from "@agboss/core/units";
import { z } from "zod";
import { Instant, jsonOf, Num, valueOfJson } from "../rows.js";

/**
 * The rows of `agboss_execution_records`, validated on the way out, as the core's own record types
 * (`Turn`, `TurnOutcome`: exported with its contract, agbossjs/agboss#511, #890) — never local aliases.
 */
/** The statuses a record has (`ExecutionRecordStatus`'s values). */
const STATUSES = [
  "running",
  "answered",
  "guarded",
  "failed",
  "stopped",
  "cancelled",
  "paused",
  "queued",
  "written",
] as const satisfies readonly Turn["status"][];

/** The columns a record is read with, in every query. */
const COLUMNS = [
  "id",
  "run_id",
  "tenant_id",
  "thread_id",
  "workflow",
  "created_at",
  "task",
  "reply_with",
  "status",
  "stop_reason",
  "route",
  "steps",
  "cost_usd",
  "prompt_version",
  "model_version",
  "replay_of",
  "config_version",
  "config_hash",
];

export const RECORD_COLUMNS = COLUMNS.join(", ");

const RecordRow = z.object({
  id: z.string(),
  run_id: z.string().nullable(),
  tenant_id: z.string(),
  thread_id: z.string(),
  workflow: z.string(),
  created_at: Instant,
  task: z.string(),
  reply_with: z.string(),
  status: z.enum(STATUSES),
  stop_reason: z.string(),
  route: z.string(),
  steps: z.string(),
  cost_usd: Num,
  prompt_version: z.string(),
  model_version: z.string(),
  replay_of: z.string().nullable(),
  config_version: z.string().nullable(),
  config_hash: z.string().nullable(),
});

const Route = z.array(z.string());
const Steps = z.array(z.object({ agent: z.string(), content: z.string() }));

/** A row of `agboss_execution_records` as the record it keeps (its JSON read by the core's guarded parser). */
export function recordOf(row: unknown): Turn {
  const r = RecordRow.parse(row);
  return {
    id: r.id,
    runId: r.run_id,
    threadId: r.thread_id,
    tenantId: r.tenant_id,
    workflow: r.workflow,
    createdAt: r.created_at.toISOString(),
    task: r.task,
    replyWith: r.reply_with,
    status: r.status,
    stopReason: r.stop_reason,
    route: Route.parse(valueOfJson("record route", r.route, { recordId: r.id })),
    steps: Steps.parse(valueOfJson("record steps", r.steps, { recordId: r.id })),
    costUsd: usd(r.cost_usd),
    promptVersion: r.prompt_version,
    modelVersion: r.model_version,
    replayOf: r.replay_of,
    configVersion: r.config_version,
    configHash: r.config_hash,
  };
}

/** The records of rows, in their order. */
export const recordsOf = (rows: readonly unknown[]): Turn[] => rows.map(recordOf);

/** The outcome's columns as statement parameters, in `SET` order. */
export const outcomeParameters = (outcome: TurnOutcome): readonly unknown[] => [
  outcome.replyWith,
  outcome.status,
  outcome.stopReason,
  jsonOf(outcome.route),
  jsonOf(outcome.steps),
  outcome.costUsd,
];
