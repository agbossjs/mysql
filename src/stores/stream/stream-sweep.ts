import { z } from "zod";
import type { MySqlPool } from "../../connection/pool.js";
import { changesOf, firstRowOf, rowsOf } from "../../connection/query.js";

/**
 * The sweep of the streams of ended trees (agbossjs/agboss#1613): a stream goes when its time is before the cutoff and its
 * tree ended — never a live tree's, whatever its time. The tree is asked about before its rows go, outside any transaction;
 * the removal then locks the head and reads its time again, so a stream whose time moved meanwhile stays.
 */

const Tree = z.object({ tenant_id: z.string(), root_execution_id: z.string() });

/** The trees whose stream's time is before the cutoff: read without a lock. */
const EXPIRED = `SELECT tenant_id, root_execution_id FROM agboss_execution_stream_heads
  WHERE expires_at IS NOT NULL AND expires_at < ?`;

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

/** Removes the streams of ended trees that expired before `cutoff`; how many streams went. */
export async function deletedExpired(
  pool: MySqlPool,
  cutoff: Date,
  isEnded: (tree: {
    readonly tenantId: string;
    readonly rootExecutionId: string;
  }) => Promise<boolean>,
): Promise<number> {
  let count = 0;
  for (const row of await rowsOf(pool, EXPIRED, [cutoff.getTime()])) {
    const { tenant_id: tenantId, root_execution_id: rootExecutionId } = Tree.parse(row);
    // an ended tree stays ended: asked before its rows go, never a live tree's are removed
    if (await isEnded({ tenantId, rootExecutionId }))
      count += await removed(pool, { tenantId, rootExecutionId }, cutoff);
  }
  return count;
}
