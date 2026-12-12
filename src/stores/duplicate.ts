import { changesOf, type Parameters, type Queryable } from "../connection/query.js";

/**
 * An insert that may meet a row already there (PostgreSQL's `ON CONFLICT DO NOTHING`). Not MySQL's
 * `INSERT IGNORE`: it downgrades every error of the row to a warning — a key longer than its column
 * would be cut and stored, and two long keys would meet on one row — so the insert is plain and only
 * a duplicate key (`ER_DUP_ENTRY`, 1062) is read as "already there". Inside a transaction the
 * failed statement alone is rolled back; the transaction goes on.
 */

/** MySQL's duplicate-key error. */
const ER_DUP_ENTRY = 1062;

/** Whether `error` is a duplicate key of the statement. */
export const isDuplicateKey = (error: unknown): boolean =>
  error instanceof Error && Reflect.get(error, "errno") === ER_DUP_ENTRY;

/** Runs the insert: `true` when it inserted the row, `false` when a row with its key was there. */
export async function insertedUnlessDuplicate(
  database: Queryable,
  sql: string,
  parameters: Parameters,
): Promise<boolean> {
  try {
    return (await changesOf(database, sql, parameters)) > 0;
  } catch (error) {
    if (isDuplicateKey(error)) return false;
    throw error;
  }
}
