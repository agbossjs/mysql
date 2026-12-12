import type { MeshRequestKey, MeshRequestRecord } from "@agboss/core";
import { z } from "zod";
import { Flag, Instant, valueOfJson } from "../rows.js";

/**
 * The rows and the key of `MySqlMeshRequestRepository` (agbossjs/agboss#483, #398). The key is
 * found by the STORED SHA-256 of the idempotency key (the primary key's third part), the text
 * compared too: the key has no bound, and the hash alone could collide.
 */

/** A request's key as a `WHERE`: tenant, peer, the idempotency key's hash and the key itself. */
export const KEY =
  "tenant_id = ? AND peer = ? AND idempotency_hash = UNHEX(SHA2(?, 256)) AND idempotency_key = ?";

/** The key's four parameters, in the order of `KEY`. */
export const keyOf = (key: MeshRequestKey): readonly [string, string, string, string] => [
  key.tenantId,
  key.peer,
  key.idempotencyKey,
  key.idempotencyKey,
];

/**
 * A request's row: `answered` tells an answer of JSON `null` (the text `null`) from a request that
 * has none yet (SQL `NULL`).
 */
const Row = z.object({
  tenant_id: z.string(),
  peer: z.string(),
  idempotency_key: z.string(),
  tool: z.string(),
  request_hash: z.string(),
  attempt_id: z.string(),
  created_at: Instant,
  expires_at: Instant,
  locked_until: Instant,
  response: z.string().nullable(),
  answered: Flag,
});

/** The columns `Row` reads. */
export const COLUMNS = `tenant_id, peer, idempotency_key, tool, request_hash, attempt_id, created_at,
  expires_at, locked_until, response, response IS NOT NULL AS answered`;

/** The record of a row; `StoreError.UnreadableRecord` for an answer that is no JSON. */
export function recordOf(row: unknown): MeshRequestRecord {
  const parsed = Row.parse(row);
  return {
    tenantId: parsed.tenant_id,
    peer: parsed.peer,
    idempotencyKey: parsed.idempotency_key,
    tool: parsed.tool,
    requestHash: parsed.request_hash,
    attemptId: parsed.attempt_id,
    createdAt: parsed.created_at.toISOString(),
    expiresAt: parsed.expires_at.toISOString(),
    lockedUntil: parsed.locked_until.toISOString(),
    ...(parsed.answered && parsed.response !== null
      ? {
          response: valueOfJson("a mesh request's response", parsed.response, {
            tenantId: parsed.tenant_id,
            peer: parsed.peer,
          }),
        }
      : {}),
  };
}
