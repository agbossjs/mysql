import { z } from "zod";
import type { MySqlPool } from "../../connection/pool.js";
import { changesOf, firstRowOf, rowsOf } from "../../connection/query.js";

/**
 * The sweep of the streams of ended trees (agbossjs/agboss#1613): a stream goes when its time is before the cutoff and its
 * tree ended — never a live tree's, whatever its time. The tree is asked about before its rows go, outside any transaction;
 * the removal then locks the head and reads its time again, so a stream whose time moved meanwhile stays.
 */

const Head = z.object({
  tenant_id: z.string(),
  root_execution_id: z.string(),
  expires_at: z.coerce.number(),
});
type Head = z.infer<typeof Head>;

/** How many expired heads one look reads: the next look goes on from where this one stopped. */
const PAGE = 200;

/** The heads whose time is before the cutoff, in the order of their index: read without a lock. */
const EXPIRED =
  "SELECT tenant_id, root_execution_id, expires_at FROM agboss_execution_stream_heads";
const IN_ORDER = `ORDER BY expires_at, tenant_id, root_execution_id LIMIT ${String(PAGE)}`;
const FIRST_PAGE = `${EXPIRED} WHERE expires_at IS NOT NULL AND expires_at < ? ${IN_ORDER}`;
/** The page behind a head: its time and later, less what comes up to it at that same time. */
const NEXT_PAGE = `${EXPIRED} WHERE expires_at >= ? AND expires_at < ?
  AND (expires_at > ? OR (tenant_id, root_execution_id) > (?, ?)) ${IN_ORDER}`;

/** The page of expired heads after `last`, the first when there is none. */
async function expiredAfter(
  pool: MySqlPool,
  cutoff: number,
  last: Head | undefined,
): Promise<readonly Head[]> {
  const rows =
    last === undefined
      ? await rowsOf(pool, FIRST_PAGE, [cutoff])
      : await rowsOf(pool, NEXT_PAGE, [
          ...[last.expires_at, cutoff, last.expires_at],
          ...[last.tenant_id, last.root_execution_id],
        ]);
  return rows.map((row) => Head.parse(row));
}

/** The head, locked while its time is still before the cutoff. */
const LOCK_EXPIRED = `SELECT 1 AS found FROM agboss_execution_stream_heads
  WHERE tenant_id = ? AND root_execution_id = ? AND expires_at IS NOT NULL AND expires_at < ? FOR UPDATE`;

const DELETE_EVENTS =
  "DELETE FROM agboss_execution_stream_events WHERE tenant_id = ? AND root_execution_id = ?";
const DELETE_HEAD =
  "DELETE FROM agboss_execution_stream_heads WHERE tenant_id = ? AND root_execution_id = ?";

/** One stream's rows removed, when its time is still before the cutoff; the heads that went. */
function removed(
  pool: MySqlPool,
  tree: { readonly tenantId: string; readonly rootExecutionId: string },
  cutoff: Date,
): Promise<number> {
  const key = [tree.tenantId, tree.rootExecutionId];
  return pool.inTransaction(async (client) => {
    if ((await firstRowOf(client, LOCK_EXPIRED, [...key, cutoff.getTime()])) === undefined)
      return 0;
    await changesOf(client, DELETE_EVENTS, key);
    return changesOf(client, DELETE_HEAD, key);
  });
}

/**
 * Removes the streams of ended trees that expired before `cutoff`; how many streams went. Looked at a page at a time, by the index,
 * so the trees that are kept never hide the ones behind them and no read loads them all.
 */
export async function deletedExpired(
  pool: MySqlPool,
  cutoff: Date,
  isEnded: (tree: {
    readonly tenantId: string;
    readonly rootExecutionId: string;
  }) => Promise<boolean>,
): Promise<number> {
  let count = 0;
  let last: Head | undefined;
  for (;;) {
    const page = await expiredAfter(pool, cutoff.getTime(), last);
    for (const { tenant_id: tenantId, root_execution_id: rootExecutionId } of page) {
      // an ended tree stays ended: asked before its rows go, never a live tree's are removed
      if (await isEnded({ tenantId, rootExecutionId }))
        count += await removed(pool, { tenantId, rootExecutionId }, cutoff);
    }
    last = page.at(-1);
    if (page.length < PAGE || last === undefined) return count;
  }
}
