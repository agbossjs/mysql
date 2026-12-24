import type { EffectKey } from "@agboss/core/stores";
import { z } from "zod";
import { changesOf, firstRowOf, type Queryable } from "../../connection/query.js";
import { identitiesOf } from "./outbound-call-lookup.js";
import {
  callRecordOf,
  changedRecordOf,
  storedJsonOf,
  whereOf,
  type AsRead,
  type Change,
  type RowKey,
} from "./outbound-call-rows.js";

/**
 * The lock of the row a move changes: read `FOR UPDATE` by its key, so the row's status, attempt and
 * attempt owner are compared and written under one lock — the compare-and-set also for one business
 * key moved under two leases that no lease lock serializes. A constant of its own, so the mutation
 * shard drops it.
 */
const ROW_LOCK = "FOR UPDATE";

/**
 * The row's state a move requires (`?` status, attempt or none, attempt owner), the erased ones
 * never moved: a clause of its own, so the mutation shard drops it.
 */
const AS_READ = `AND status = ? AND (? IS NULL OR attempt = ?) AND attempt_owner = ? AND erased = 0`;

const MovedRow = z.object({ id: z.string(), record: z.string() });

/** The row of `identity`, locked while its state is as read; `undefined` when there is none. */
async function lockedRowOf(
  client: Queryable,
  identity: RowKey,
  from: AsRead,
): Promise<z.infer<typeof MovedRow> | undefined> {
  const [where, values] = whereOf(identity);
  const found = await firstRowOf(
    client,
    `SELECT CAST(id AS CHAR) AS id, record FROM agboss_outbound_calls
     WHERE ${where} ${AS_READ} ${ROW_LOCK}`,
    [...values, from.status, from.attempt ?? null, from.attempt ?? null, from.attemptOwner],
  );
  return found === undefined ? undefined : MovedRow.parse(found);
}

/**
 * The compare-and-set of `key`'s row, in the caller's fenced transaction: the row locked by its key and state, its record
 * rewritten, then updated by its id; `true` when it changed one. While a secret is replaced the row may be under the
 * previous digest (agbossjs/agboss#1628): that one is tried when the current one has no such row, and its state and attempt
 * owner say it is the row the caller read.
 */
export async function isMoved(
  client: Queryable,
  key: EffectKey,
  from: AsRead,
  change: Change,
): Promise<boolean> {
  const fields = { ...change.fields, token: key.token, leaseExecutionId: key.leaseExecutionId };
  for (const identity of identitiesOf(key)) {
    const row = await lockedRowOf(client, identity, from);
    if (row === undefined) continue;
    // the row was found locked by its key and state above: its update by id always counts it
    await changesOf(
      client,
      `UPDATE agboss_outbound_calls SET record = ?, status = ?, attempt = COALESCE(?, attempt),
         attempt_owner = COALESCE(?, attempt_owner), expires_at = ?
       WHERE id = CAST(? AS UNSIGNED)`,
      [
        storedJsonOf(changedRecordOf(callRecordOf(row), fields)),
        change.status,
        change.attempt ?? null,
        change.attemptOwner ?? null,
        change.expiresAt?.getTime() ?? null,
        row.id,
      ],
    );
    return true;
  }
  return false;
}
