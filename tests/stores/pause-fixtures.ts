import { PauseKind, PauseStatus, type PauseRecord } from "@agboss/core";
import {
  PauseExpiryBound,
  PauseRespondent,
  seenOf,
  type PauseRecipients,
  type PauseSeen,
} from "@agboss/core/stores";
import { VirtualClock } from "@agboss/core/testing";
import mysql from "mysql2/promise";
import { afterAll } from "vitest";
import { MySqlConnection } from "../../src/connection/mysql-connection.js";
import { MySqlPausedExecutionRepository } from "../../src/stores/mysql-paused-execution.repository.js";

/** The pauses and receivers of the pause store's own tests (the contract suite has its own data). */
export const DEADLINE = new Date("2026-01-05T10:00:00.000Z");
export const NINE = new Date("2026-01-05T09:00:00.000Z");
export const MID = new Date("2026-01-05T09:45:00.000Z");
export const LATER = new Date("2026-01-06T09:00:00.000Z");
export const APPROVED = { decision: { approved: true }, actor: { id: "manager-17" } };

export const pauseOf = (pauseId: string, stepKey = `run-1:${pauseId}`): PauseRecord => ({
  pauseId,
  tenantId: "default",
  threadId: "thread-1",
  rootExecutionId: "run-1",
  executionId: "run-1",
  workflow: "order-workflow",
  stepKey,
  nodeId: "clerk-agent",
  visitNumber: 1,
  itemIndex: undefined,
  copyNumber: 1,
  kind: PauseKind.Approval,
  step: "clerk-agent",
  target: "refund-tool-approval",
  channel: "refund-approval-channel",
  respondent: PauseRespondent.Delegate,
  input: { text: "10 USD" },
  toolCall: { callId: "call-1", tool: "charge", summary: "charge" },
  trail: [
    {
      action: "opened",
      at: NINE,
      target: "refund-tool-approval",
      channel: "refund-approval-channel",
    },
  ],
  status: PauseStatus.Pending,
  isSent: false,
  askedAt: NINE,
  // the limits the pause was opened under (#1307, Q-D): none; a record without them is not read
  firstAskedAt: NINE,
  escalationLimits: {},
});

/** A pause with a deadline at `DEADLINE` and a reminder half an hour before it. */
export const expiringPauseOf = (pauseId: string): PauseRecord => ({
  ...pauseOf(pauseId),
  expiresAt: DEADLINE,
  expiryBound: PauseExpiryBound.Pause,
  remindAt: new Date("2026-01-05T09:30:00.000Z"),
});

/** The pause's channel and two listeners. */
export const RECIPIENTS: PauseRecipients = {
  channel: "refund-approval-channel",
  listeners: ["audit-listener", "slack-listener"],
};

/** The connections the file's stores opened: closed after its tests. */
const opened: MySqlConnection[] = [];

afterAll(async () => {
  for (const connection of opened.splice(0)) await connection.onDestroy();
});

/** A connection of its own to `url` (the file's database), under `tablePrefix`. */
export function connectionTo(url: string, poolSize = 2, tablePrefix = ""): MySqlConnection {
  const connection = new MySqlConnection({ url, tablePrefix, poolSize });
  opened.push(connection);
  return connection;
}

/** A store on a connection of its own to `url`: two of them are two application instances. */
export const instanceOn = (url: string, poolSize = 2): MySqlPausedExecutionRepository =>
  new MySqlPausedExecutionRepository(connectionTo(url, poolSize), new VirtualClock());

/** The rows (or the write's header) one statement gives on a connection of its own to `url`. */
export async function rowsOn(
  url: string,
  sql: string,
  values: readonly unknown[] = [],
): Promise<Record<string, unknown>[]> {
  const connection = await mysql.createConnection({
    uri: url,
    charset: "UTF8MB4_0900_BIN",
    supportBigNumbers: true,
  });
  try {
    const [rows] = await connection.query(sql, [...values]);
    return Array.isArray(rows) ? (rows as Record<string, unknown>[]) : [];
  } finally {
    await connection.end();
  }
}

/**
 * The pause as `store` holds it now, as a change is planned against it: the core's `seenOf` (trail
 * length, assignees, deadline, `isSent`) of the record read. A change applies only while the pause is
 * still that (#1307).
 */
export async function seenNowOf(
  store: MySqlPausedExecutionRepository,
  tenantId: string,
  pauseId: string,
): Promise<PauseSeen> {
  const pause = await store.findByTenantIdAndPauseId(tenantId, pauseId);
  if (pause === undefined) throw new Error(`the pause ${pauseId} of ${tenantId} is not there`);
  return seenOf(pause);
}
