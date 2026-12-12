import { type EffectKey } from "@agboss/core/stores";
import { OutboundCallStatus, type OutboundCallRecord } from "@agboss/core";
import { z } from "zod";
import { jsonOf, valueOfJson } from "../rows.js";

/**
 * The rows of `agboss_outbound_calls` (agbossjs/agboss#505, #508): a call's record as JSON text, and
 * where a key's row is — by its step, or by its tenant, name and business key. A row read back is
 * checked field by field: rows are never trusted.
 */

const text = z.string();
const Failure = z.strictObject({ name: text, code: text, message: text });

const StoredCall = z.strictObject({
  rootExecutionId: text,
  executionId: text,
  workflow: text,
  target: text,
  operation: text,
  idempotencyKey: text,
  request: text,
  attempt: z.number().int(),
  attemptOwner: text,
  step: z.strictObject({ nodeId: text, visitNumber: z.number().int() }),
  tenantId: text,
  name: text,
  status: z.enum(OutboundCallStatus),
  result: text.optional(),
  failure: Failure.optional(),
  token: z.number().int(),
  leaseExecutionId: text,
  businessKey: text.optional(),
  fingerprint: text.optional(),
  businessKeyHash: text.optional(),
  recordedAt: text,
  endedAt: text.optional(),
  // agbossjs/agboss#658: on the store's time; none on a row written before
  attemptStartedAt: text.optional(),
  firstAttemptStartedAt: text.optional(),
});

const CallRow = z.object({ record: z.string() });

/** The record of a row (`SELECT record …`). */
export const callRecordOf = (row: unknown): OutboundCallRecord =>
  StoredCall.parse(valueOfJson("outbound call record", CallRow.parse(row).record));

/** A record as the JSON text that keeps it. */
export const storedJsonOf = (record: Partial<OutboundCallRecord>): string => jsonOf(record);

/** The record's fields a move replaces: its last ending is gone before the change's fields go over it. */
const ENDING_FIELDS = ["result", "failure", "endedAt"] as const;

/** A record's last ending gone (`result`, `failure`, `endedAt`), the change's fields over it. */
export function changedRecordOf(
  record: OutboundCallRecord,
  fields: Partial<OutboundCallRecord>,
): OutboundCallRecord {
  const kept: Record<string, unknown> = { ...record };
  for (const field of ENDING_FIELDS) Reflect.deleteProperty(kept, field);
  return StoredCall.parse({ ...kept, ...fields });
}

/** A key's identity: the columns its row is found by. */
export type RowKey = Pick<
  EffectKey,
  "businessKey" | "scopeKey" | "idempotencyKey" | "name" | "tenantId"
>;

/** A step key's row: by the hashes of its scope and idempotency keys, the keys compared too. */
const STEP_WHERE = `scope_hash = UNHEX(SHA2(?, 256)) AND scope_key = ?
  AND idempotency_hash = UNHEX(SHA2(?, 256)) AND idempotency_key = ? AND name = ? AND business_key IS NULL`;

/** A business key's row: by its tenant, name and key. */
const BUSINESS_WHERE = "tenant_id = ? AND name = ? AND business_key = ?";

/**
 * Where `key`'s row is: the condition and its parameters — by its step (`business_key IS NULL`), or
 * by its tenant, name and business key (#508).
 */
export function whereOf(key: RowKey): readonly [string, readonly string[]] {
  if (key.businessKey === undefined)
    return [
      STEP_WHERE,
      [key.scopeKey, key.scopeKey, key.idempotencyKey, key.idempotencyKey, key.name],
    ];
  return [BUSINESS_WHERE, [key.tenantId, key.name, key.businessKey]];
}

/** The change of a compare-and-set: the columns set and the record's fields over the old ones. */
export interface Change {
  readonly status: OutboundCallStatus;
  readonly attempt?: number;
  readonly attemptOwner?: string;
  readonly expiresAt?: Date | null;
  readonly fields: Partial<OutboundCallRecord>;
}

/** The state the row must still be in: its status and attempt owner, its attempt when given. */
export interface AsRead {
  readonly status: OutboundCallStatus;
  readonly attempt?: number;
  readonly attemptOwner: string;
}

/** What a compare-and-set changes, given the store's time the fence decided by. */
export type ChangeAt = (now: Date) => Change;

/**
 * A plain insert: a duplicate key (the step's or the business key's unique index) is read by
 * `insertedUnlessDuplicate` as "already there", never `INSERT IGNORE` (which would also swallow a
 * value too wide for its column).
 */
export const SAVE = `INSERT INTO agboss_outbound_calls (scope_key, idempotency_key, name, tenant_id,
    root_execution_id, business_key, status, attempt, attempt_owner, expires_at, record,
    owner_id, thread_id)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`;

/** The parameters of `SAVE`: the key, the root, the record's status and attempt, the record and the keys an erasure selects by. */
export const saveValuesOf = (
  key: EffectKey,
  record: OutboundCallRecord,
  rootExecutionId: string,
): readonly (string | number | null)[] => [
  ...[key.scopeKey, key.idempotencyKey, key.name, key.tenantId, rootExecutionId],
  key.businessKey ?? null,
  ...[record.status, record.attempt, record.attemptOwner, storedJsonOf(record)],
  ...[key.ownerId ?? null, key.threadId ?? null],
];
