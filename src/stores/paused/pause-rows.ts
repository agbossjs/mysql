import { PauseStatus, type PauseRecord } from "@agboss/core";
import { assertPauseInstants } from "@agboss/core/stores";
import { z } from "zod";
import { changesOf, firstRowOf, rowsOf, type Queryable } from "../../connection/query.js";
import type { MySqlPool } from "../../connection/pool.js";
import { guardedPause } from "../actors/pause-actors.js";
import { checkTreeNotErased } from "../cancel-fence.js";
import { pauseRecordOf } from "../framework-json.js";
import { jsonOf, valueOfJson } from "../rows.js";
import {
  columnValuesOf,
  INSERT_COLUMNS,
  INSERT_PLACEHOLDERS,
  recordTextOf,
} from "./pause-columns.js";

/**
 * The pauses of `MySqlPausedExecutionRepository` (#267 S35): one row per pause, unique per step key of a tree
 * (agbossjs/agboss#663: a step key names no tree), the record as its JSON text — it is where a pause's fields are,
 * `isSent` and `resolution` included. The columns the queries filter on are mirrored from it by the store
 * (`pause-columns.ts`), so a read never needs them; `seq` is the monotonic insertion sequence the pages follow. A
 * transition of a pending pause is one transaction — the row locked and read, the status column compared and set,
 * the record written with it — so of two instances exactly one changes it (`pause-changes.ts`).
 */

const RecordRow = z.object({ record: z.string() });

/** A record's own fields, whatever they are, with the status the patch reads. */
const StatusOf = z.looseObject({ status: z.enum(PauseStatus) });

/** The pause a stored record text is, read by the core. */
export const recordOfText = (text: string): PauseRecord =>
  pauseRecordOf(valueOfJson("pause", text));

/** The record a row keeps (what `SELECT record` gives). */
export const recordOfRow = (row: unknown): PauseRecord => recordOfText(RecordRow.parse(row).record);

/**
 * The lock of a pause's row, held until the transaction ends: a change that reads the record first
 * (a mark, a once-notice, a reassignment) waits for the one that wrote it and reads what it wrote.
 * A constant of its own, so the mutation shard drops it (agbossjs/agboss#1302).
 */
const ROW_LOCK = "FOR UPDATE";

/** `SELECT … FOR UPDATE`'s row of one pause: locked until the transaction ends. */
export const LOCKED_PAUSE = `SELECT record FROM agboss_pauses WHERE tenant_id = ? AND pause_id = ? ${ROW_LOCK}`;

/** The pause of the step in its tenant's tree: the one unique key a concurrent insert of the same step may violate. */
const STEP_KEY_NAME = "agboss_pauses_step_key";

/** The duplicate-entry error of the server (`ER_DUP_ENTRY`). */
const DUPLICATE_ENTRY = 1062;

/** Whether `error` is the step key's duplicate: another instance made the step's pause first. */
export function isStepKeyTaken(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return Reflect.get(error, "errno") === DUPLICATE_ENTRY && error.message.includes(STEP_KEY_NAME);
}

const BY_STEP_KEY = `SELECT record FROM agboss_pauses
  WHERE tenant_id = ? AND root_execution_id = ? AND step_key = ?`;

const INSERT = `INSERT INTO agboss_pauses (${INSERT_COLUMNS}) VALUES (${INSERT_PLACEHOLDERS})`;

/** The values of `INSERT` for `pause` (as the write guard left it) and the actor ids it names. */
export const insertValuesOf = (pause: PauseRecord, ids: readonly string[]): readonly unknown[] => [
  pause.tenantId,
  pause.pauseId,
  pause.stepKey,
  pause.rootExecutionId,
  ...columnValuesOf(pause, recordTextOf(pause), ids),
];

/**
 * The pause inserted: its row as `pause` says, its actors through the write guard (agbossjs/agboss#1471); a violation of
 * any unique key is the caller's to read.
 */
export async function insertPause(database: Queryable, pause: PauseRecord): Promise<void> {
  const guarded = await guardedPause(database, pause);
  await changesOf(database, INSERT, insertValuesOf(guarded.pause, guarded.ids));
}

export class PauseRows {
  constructor(private readonly pool: MySqlPool) {}

  /**
   * The pause of the step in its tenant's tree when one exists, else `pause` saved — a read, then one insert. Of
   * two instances making the step's pause at once the second's insert waits for the first's commit and fails on the
   * step key's unique index: it reads the pause the first wrote. A violation of another key (a pause id taken by
   * another step) is an error, not a pause skipped and then not found.
   */
  async findOrCreate(pause: PauseRecord): Promise<PauseRecord> {
    // a time a `Date` cannot keep (Invalid Date: `null` in the JSON, `NaN` as a column) is refused first
    assertPauseInstants(pause);
    return this.pool.inTransaction(async (database) => {
      await checkTreeNotErased(database, pause, "openPause");
      const key = [pause.tenantId, pause.rootExecutionId, pause.stepKey];
      const existing = await firstRowOf(database, BY_STEP_KEY, key);
      if (existing !== undefined) return recordOfRow(existing);
      try {
        await insertPause(database, pause);
      } catch (error) {
        if (!isStepKeyTaken(error)) throw error;
        return recordOfRow(await firstRowOf(database, BY_STEP_KEY, key));
      }
      return recordOfRow(await firstRowOf(database, BY_STEP_KEY, key));
    });
  }

  /** The pause of the step key in the tenant's tree, one indexed read. */
  async findByStepKey(
    tenantId: string,
    rootExecutionId: string,
    stepKey: string,
  ): Promise<unknown> {
    return firstRowOf(this.pool, BY_STEP_KEY, [tenantId, rootExecutionId, stepKey]);
  }

  async findById(tenantId: string, pauseId: string): Promise<PauseRecord | undefined> {
    const row = await firstRowOf(
      this.pool,
      "SELECT record FROM agboss_pauses WHERE tenant_id = ? AND pause_id = ?",
      [tenantId, pauseId],
    );
    return row === undefined ? undefined : recordOfRow(row);
  }

  async findAllByRoot(tenantId: string, rootExecutionId: string): Promise<readonly PauseRecord[]> {
    const rows = await rowsOf(
      this.pool,
      `SELECT record FROM agboss_pauses WHERE tenant_id = ? AND root_execution_id = ?
       ORDER BY seq`,
      [tenantId, rootExecutionId],
    );
    return rows.map(recordOfRow);
  }

  /**
   * A `Resolved` pause becomes `Taken`: its step took the decision. One transaction — the row locked, the status of
   * the record text patched (every other field as it was written) and written with the status column — so a close
   * of the pause waits and is read. No actor changes (the record was read under the lock an anonymisation's batch
   * takes too, and `actor_ids` stays as it is): the write guard has nothing to map.
   */
  async markTaken(tenantId: string, pauseId: string): Promise<void> {
    await this.pool.inTransaction(async (database) => {
      const read = await firstRowOf(database, LOCKED_PAUSE, [tenantId, pauseId]);
      if (read === undefined) return;
      const stored = StatusOf.parse(valueOfJson("pause", RecordRow.parse(read).record));
      if (stored.status !== PauseStatus.Resolved) return;
      const text = jsonOf({ ...stored, status: PauseStatus.Taken });
      await changesOf(
        database,
        "UPDATE agboss_pauses SET status = ?, record = ? WHERE tenant_id = ? AND pause_id = ?",
        [PauseStatus.Taken, text, tenantId, pauseId],
      );
    });
  }
}
