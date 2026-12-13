import type { PauseRecord } from "@agboss/core";
import { assertPauseInstants, type PauseTransition } from "@agboss/core/stores";
import { changesOf, firstRowOf, type Queryable } from "../../connection/query.js";
import type { MySqlPool } from "../../connection/pool.js";
import { guardedPause } from "../actors/pause-actors.js";
import { columnValuesOf, recordTextOf, SET_COLUMNS } from "./pause-columns.js";
import { appendNotices } from "./pause-notice-append.js";
import { insertPause, LOCKED_PAUSE, recordOfRow, recordOfText } from "./pause-rows.js";

/**
 * Every change of a pause (agbossjs/agboss#935, #1307): the pause row-locked and read
 * (`SELECT … FOR UPDATE`, the one transaction), the core's pure transition planned over the record as
 * read — the rule of the change, its `seen`, its deadline, its notices, the replacement it inserts
 * are the core's, the same every store reads —, then the pause written over the status it was read
 * at (a compare-and-set that stays even under the lock), its notices appended and its replacement
 * inserted, all in that transaction: a change is never without its notices nor a notice without its
 * change. Of two instances exactly one changes a pause; the other reads what the first wrote and
 * plans nothing. What is handed back is the record as written (its text read again by the core): no
 * `Date` of the caller's is ever in it, and none of it is the store's. MySQL has no `RETURNING`; the
 * row lock is why the text written is the text a read gives.
 */

/** The invariant a write of a row read under its lock breaks when it changes none. */
export const missed = (key: PauseKey): string =>
  `unreachable: 0 rows changed by a write of the pause ${key.pauseId} of ${key.tenantId}, read first under its row lock`;

/** The pause a change names. */
export interface PauseKey {
  readonly tenantId: string;
  readonly pauseId: string;
}

/** The transition a change makes of the pause as read; `undefined` when it does not apply. */
export type Plan = (
  pause: PauseRecord,
  database: Queryable,
) => PauseTransition | undefined | Promise<PauseTransition | undefined>;

/** The status compared (`?` after the key), every mirrored column set — the poll columns among them, so a change that closes the pause clears its poll. */
const WRITE = `UPDATE agboss_pauses SET ${SET_COLUMNS} WHERE tenant_id = ? AND pause_id = ? AND status = ?`;

/**
 * The pause as the transition left it, its actors through the write guard (agbossjs/agboss#1471), times bound as epoch
 * ms, the record as its own JSON text.
 */
export async function writtenPause(
  database: Queryable,
  before: PauseRecord,
  after: PauseRecord,
): Promise<PauseRecord | undefined> {
  assertPauseInstants(after);
  const guarded = await guardedPause(database, after);
  const text = recordTextOf(guarded.pause);
  const changed = await changesOf(database, WRITE, [
    ...columnValuesOf(guarded.pause, text, guarded.ids),
    before.tenantId,
    before.pauseId,
    before.status,
  ]);
  return changed === 0 ? undefined : recordOfText(text);
}

/** The replacement's row: `Pending`, its columns mirroring its record; as read back from the table. */
async function insertedPause(database: Queryable, made: PauseRecord): Promise<PauseRecord> {
  await insertPause(database, made);
  return recordOfRow(
    await firstRowOf(
      database,
      "SELECT record FROM agboss_pauses WHERE tenant_id = ? AND pause_id = ?",
      [made.tenantId, made.pauseId],
    ),
  );
}

/**
 * The pause changed as `plan` says, with its notices; the pause as written — or, when the change
 * inserts a replacement, the replacement — and `undefined` when the pause is none or the transition
 * does not apply (nothing written). An Invalid Date in what the transition made is refused before the
 * first write.
 */
export function transitioned(
  pool: MySqlPool,
  key: PauseKey,
  plan: Plan,
): Promise<PauseRecord | undefined> {
  return pool.inTransaction(async (database) => {
    const read = await firstRowOf(database, LOCKED_PAUSE, [key.tenantId, key.pauseId]);
    if (read === undefined) return undefined;
    const before = recordOfRow(read);
    const change = await plan(before, database);
    if (change === undefined) return undefined;
    if (change.inserted !== undefined) assertPauseInstants(change.inserted);
    const written = await writtenPause(database, before, change.pause);
    // the row is locked and was read a moment ago: a miss is the record and the status column disagreeing
    // (damage), never a lost race — a loud failure that rolls the transaction back, as the core's SQLite store
    if (written === undefined) throw new Error(missed(key));
    await appendNotices(database, key.tenantId, key.pauseId, change.notices);
    return change.inserted === undefined ? written : insertedPause(database, change.inserted);
  });
}
