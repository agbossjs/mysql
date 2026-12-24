import { z } from "zod";
import { firstRowOf, rowsOf, type Queryable } from "../../connection/query.js";
import type { Where } from "./erase-select.js";

/**
 * The rows of a collection that two of the package's transactions lock several of (agbossjs/mysql#10): the root queue's, by an erasure
 * and by the withdrawal of a thread (`root-withdraw.ts`). An `ORDER BY` in the erasure's own selections is not enough: it makes
 * two passes, the roots with no business key deleted first and the keyed ones tombstoned after, each in order but the two
 * together not, so a keyed root that sorts first would be locked last. All of them are locked before the first pass, by their
 * keys and in the withdrawal's order: the two wait for each other and never deadlock.
 */
const LOCKED_FIRST: ReadonlySet<string> = new Set(["agboss_root_execution_queue"]);

const Key = z.object({ tenant_id: z.string(), execution_id: z.string() });

/** Locks the rows `where` selects in one order, when the collection has one: read without a lock, then each by its key. */
export async function lockedInOrder(
  database: Queryable,
  name: string,
  where: Where,
): Promise<void> {
  if (!LOCKED_FIRST.has(name)) return;
  const rows = await rowsOf(
    database,
    `SELECT tenant_id, execution_id FROM ${name} WHERE ${where.sql} ORDER BY tenant_id, execution_id`,
    where.values,
  );
  for (const row of rows) {
    const { tenant_id, execution_id } = Key.parse(row);
    await firstRowOf(
      database,
      `SELECT 1 AS one FROM ${name} WHERE tenant_id = ? AND execution_id = ? FOR UPDATE`,
      [tenant_id, execution_id],
    );
  }
}
