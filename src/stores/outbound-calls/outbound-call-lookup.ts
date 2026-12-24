import { EffectErasedError } from "@agboss/core";
import type { EffectKey } from "@agboss/core/stores";
import { z } from "zod";
import { firstRowOf, type Queryable } from "../../connection/query.js";
import { digestsOf, lockDigests, LockOwner, lockNamesOf } from "../business-key-digests.js";
import { Flag } from "../rows.js";
import { whereOf, type RowKey } from "./outbound-call-rows.js";

const ErasedRow = z.object({ erased: Flag });

/**
 * Where a row of `key` can be, in the order it is looked for: by its step, or by its tenant, name and business key under
 * each digest of it, the current one first (agbossjs/agboss#1317d).
 */
export function identitiesOf(key: EffectKey): readonly RowKey[] {
  const { scopeKey, idempotencyKey, name, tenantId } = key;
  const digests =
    key.businessKey === undefined
      ? [undefined]
      : digestsOf(key.businessKey, key.previousBusinessKey);
  return digests.map((businessKey) => ({ scopeKey, idempotencyKey, name, tenantId, businessKey }));
}

/**
 * The row of `key` (`SELECT record …`): by its step, or by its tenant, name and business key — and
 * after a rotation of the idempotency secret (agbossjs/agboss#1317d) by the digest the previous
 * secret made of that business key. `undefined` when there is none.
 */
export async function foundRowOf(client: Queryable, key: EffectKey): Promise<unknown> {
  for (const identity of identitiesOf(key)) {
    const [where, values] = whereOf(identity);
    const row = await firstRowOf(
      client,
      `SELECT record, erased FROM agboss_outbound_calls WHERE ${where}`,
      values,
    );
    // an erased key keeps its mark and no payload: refused before any comparison (agbossjs/agboss#1471)
    if (row !== undefined && ErasedRow.parse(row).erased) throw new EffectErasedError();
    if (row !== undefined) return row;
  }
  return undefined;
}

/**
 * Whether the call of `key` is already recorded under the previous secret's digest (agbossjs/agboss#1628), erased or not:
 * read under a lock on both digests held to the commit, so of two instances that write under different secrets one saves
 * and the other finds it. Taken last, after the lease, the mark and the tree's fence row. A key with one digest takes no
 * lock: the insert's unique index decides on it alone.
 */
export async function isRecordedBefore(client: Queryable, key: EffectKey): Promise<boolean> {
  const [, previous] = identitiesOf(key);
  if (previous === undefined) return false;
  const digests = digestsOf(key.businessKey, key.previousBusinessKey);
  await lockDigests(client, key, lockNamesOf(LockOwner.Call, digests));
  const [where, values] = whereOf(previous);
  const row = await firstRowOf(
    client,
    `SELECT 1 AS found FROM agboss_outbound_calls WHERE ${where}`,
    values,
  );
  return row !== undefined;
}
