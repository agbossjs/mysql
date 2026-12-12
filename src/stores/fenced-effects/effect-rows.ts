import { EffectErasedError, IdempotencyRunStatus, type IdempotencyRunOutcome } from "@agboss/core";
import {
  cancelTreeOf,
  replayedFromOf,
  storedKeyFactsOf,
  type EffectKey,
} from "@agboss/core/stores";
import { z } from "zod";
import { changesOf, firstRowOf, type Queryable } from "../../connection/query.js";
import { MARK_WHERE } from "../fence.js";
import { Flag, jsonOf, valueOfJson } from "../rows.js";

/**
 * The rows of a fenced effect on MySQL (#500, agbossjs/agboss#508): a step key's result in
 * `agboss_fenced_effect_results` (found by the hashes of its scope and idempotency keys, the keys
 * compared too), a business key's in `agboss_fenced_effect_business_results` (one per tenant, name
 * and key), its writers serialized by the key's row of `agboss_fenced_effect_business_locks`.
 */

const ResultRow = z.object({
  token: z.number().int(),
  result: z.string().nullable(),
  erased: Flag,
});

/** What a business key's row keeps of the key that wrote it, for the core's `replayedFromOf`. */
const FactsRow = z.object({ fingerprint: z.string().nullable(), origin: z.string().nullable() });

/** The tree the key's write belongs to, and who owns it: the keys a tombstone selects by (agbossjs/agboss#1471). */
const keysOf = (key: EffectKey): readonly (string | null)[] => [
  cancelTreeOf(key).rootExecutionId,
  key.ownerId ?? null,
  key.threadId ?? null,
];

/**
 * The lock of a business key's writers: its row of `agboss_fenced_effect_business_locks`, seeded and
 * locked exclusively by one statement (an `INSERT … ON DUPLICATE KEY UPDATE` takes the row's
 * exclusive lock whether it inserts it or finds it) — after the lease row and the mark, before the
 * tree's fence row (the global order). A constant of its own, so the mutation shard drops it.
 */
const LOCK_BUSINESS_KEY = `INSERT INTO agboss_fenced_effect_business_locks (tenant_id, name, business_key)
  VALUES (?, ?, ?) AS incoming ON DUPLICATE KEY UPDATE business_key = incoming.business_key`;

/** A step key's result row: by the hashes of its keys, the keys compared too. */
const STEP_WHERE = `${MARK_WHERE}
  AND idempotency_hash = UNHEX(SHA2(?, 256)) AND idempotency_key = ? AND name = ?`;

/** The row of `key`: by its step, or by its tenant, name and business key (the business key locked first). */
export async function storedRowOf(client: Queryable, key: EffectKey): Promise<unknown> {
  if (key.businessKey === undefined)
    return firstRowOf(
      client,
      `SELECT token, result, erased FROM agboss_fenced_effect_results ${STEP_WHERE}`,
      [key.scopeKey, key.scopeKey, key.idempotencyKey, key.idempotencyKey, key.name],
    );
  await changesOf(client, LOCK_BUSINESS_KEY, [key.tenantId, key.name, key.businessKey]);
  const read = (businessKey: string) =>
    firstRowOf(
      client,
      `SELECT token, result, erased, fingerprint, origin FROM agboss_fenced_effect_business_results
       WHERE tenant_id = ? AND name = ? AND business_key = ?`,
      [key.tenantId, key.name, businessKey],
    );
  const found = await read(key.businessKey);
  // after a rotation of the idempotency secret: the row of the previous digest (#1317d)
  return found === undefined && key.previousBusinessKey !== undefined
    ? read(key.previousBusinessKey)
    : found;
}

/** Writes `key`'s result `text` under its token at `now` (ms), in the table of its kind. */
export async function insertRowOf(
  client: Queryable,
  key: EffectKey,
  now: number,
  text: string,
): Promise<void> {
  const expiresAt = key.expiresAt?.getTime() ?? null;
  if (key.businessKey === undefined) {
    await changesOf(
      client,
      `INSERT INTO agboss_fenced_effect_results
         (scope_key, idempotency_key, name, token, stored_at, result, expires_at, tenant_id,
          root_execution_id, owner_id, thread_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        key.scopeKey,
        key.idempotencyKey,
        key.name,
        key.token,
        now,
        text,
        expiresAt,
        key.tenantId,
        ...keysOf(key),
      ],
    );
    return;
  }
  const { fingerprint, origin } = storedKeyFactsOf(key);
  await changesOf(
    client,
    `INSERT INTO agboss_fenced_effect_business_results
       (tenant_id, name, business_key, token, stored_at, result, fingerprint, origin, expires_at,
        root_execution_id, owner_id, thread_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      ...[key.tenantId, key.name, key.businessKey, key.token, now, text],
      fingerprint ?? null,
      origin === undefined ? null : jsonOf(origin),
      expiresAt,
      ...keysOf(key),
    ],
  );
}

/** The replay of a stored row: its result, its token, the step it names (a business key's). */
export function replayOf<TResult>(key: EffectKey, row: unknown): IdempotencyRunOutcome<TResult> {
  const { token, result, erased } = ResultRow.parse(row);
  // an erased key (agbossjs/agboss#1471) keeps its mark and no payload: refused before anything is compared
  if (erased || result === null) throw new EffectErasedError();
  const facts = key.businessKey === undefined ? undefined : FactsRow.parse(row);
  const replayedFrom =
    facts === undefined
      ? undefined
      : replayedFromOf(key, {
          fingerprint: facts.fingerprint,
          origin:
            facts.origin === null
              ? null
              : valueOfJson("fenced effect origin", facts.origin, { name: key.name }),
        });
  return {
    status: IdempotencyRunStatus.Replayed,
    // written by this store as the JSON of the work's result
    result: valueOfJson("fenced effect result", result, { name: key.name }) as TResult,
    token,
    ...(replayedFrom === undefined ? {} : { replayedFrom }),
  };
}
