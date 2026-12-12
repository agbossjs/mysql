import { EffectErasedError } from "@agboss/core";
import type { EffectKey } from "@agboss/core/stores";
import { z } from "zod";
import { firstRowOf, type Queryable } from "../../connection/query.js";
import { Flag } from "../rows.js";
import { whereOf } from "./outbound-call-rows.js";

const ErasedRow = z.object({ erased: Flag });

/**
 * The row of `key` (`SELECT record …`): by its step, or by its tenant, name and business key — and
 * after a rotation of the idempotency secret (agbossjs/agboss#1317d) by the digest the previous
 * secret made of that business key. `undefined` when there is none.
 */
export async function foundRowOf(client: Queryable, key: EffectKey): Promise<unknown> {
  const { scopeKey, idempotencyKey, name, tenantId } = key;
  const identities =
    key.businessKey === undefined ? [undefined] : [key.businessKey, key.previousBusinessKey];
  for (const businessKey of identities) {
    if (businessKey === undefined && key.businessKey !== undefined) continue;
    const [where, values] = whereOf({ scopeKey, idempotencyKey, name, tenantId, businessKey });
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
