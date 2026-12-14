import { ErasureKind, type ErasureScope, type ScopedTreePage } from "@agboss/core";
import { z } from "zod";
import { changesOf, rowsOf, type Queryable } from "../../connection/query.js";
import { Flag } from "../rows.js";
import { DATABASE_MS } from "../store-time.js";
import { lockedFence, TREE_WHERE, WRITE_LOCK } from "../tree-fence.js";

/** The trees a scope reaches and their `erased_at` on MySQL (agbossjs/agboss#1471, ADR-0037). */

const TreeRow = z.object({
  tenant_id: z.string(),
  root_execution_id: z.string(),
  owner_id: z.string().nullable(),
  thread_id: z.string().nullable(),
  is_cancelled: Flag,
  is_erased: Flag,
});

/** A scope's fence rows: the tenant's, with `clause` (a tenant's: all of them). */
const fencesWhere = (
  clause: string,
): string => `SELECT tenant_id, root_execution_id, owner_id, thread_id,
      cancel_requested_at IS NOT NULL AS is_cancelled, erased_at IS NOT NULL AS is_erased
    FROM agboss_tree_fences WHERE tenant_id = ? AND ${clause}`;

/**
 * A tenant's trees are also the roots of `agboss_execution_ids` that no fence row names: a claim carried no key (its
 * thread was minted afterwards and the crash came before the claim that names it), so nothing else knows them.
 */
const UNKEYED = `SELECT e.tenant_id, e.root_execution_id, NULL AS owner_id, NULL AS thread_id,
      0 AS is_cancelled, 0 AS is_erased
    FROM agboss_execution_ids e WHERE e.tenant_id = ? AND NOT EXISTS (
      SELECT 1 FROM agboss_tree_fences f WHERE f.tenant_id = e.tenant_id AND f.root_execution_id = e.root_execution_id)
    GROUP BY e.tenant_id, e.root_execution_id`;

/** The fence rows that carry the scope's key and, for a tenant, every fence row and the roots no fence row names. */
function sourceOf(scope: ErasureScope): { readonly sql: string; readonly parameters: string[] } {
  if (scope.kind === ErasureKind.Tenant)
    return {
      sql: `${fencesWhere("1 = 1")} UNION ALL ${UNKEYED}`,
      parameters: [scope.tenantId, scope.tenantId],
    };
  return scope.kind === ErasureKind.Owner
    ? { sql: fencesWhere("owner_id = ?"), parameters: [scope.tenantId, scope.ownerId] }
    : { sql: fencesWhere("thread_id = ?"), parameters: [scope.tenantId, scope.threadId] };
}

/** One page of the trees a scope reaches, by root execution id (code point order), after the cursor. */
export async function scopedTrees(
  database: Queryable,
  scope: ErasureScope,
  page: { readonly after?: string | undefined; readonly limit: number },
): Promise<ScopedTreePage> {
  const source = sourceOf(scope);
  const rows = (
    await rowsOf(
      database,
      `SELECT * FROM (${source.sql}) t WHERE root_execution_id > ? ORDER BY root_execution_id LIMIT ?`,
      [...source.parameters, page.after ?? "", page.limit + 1],
    )
  ).map((row) => TreeRow.parse(row));
  const shown = rows.slice(0, page.limit);
  const items = shown.map((row) => ({
    tenantId: row.tenant_id,
    rootExecutionId: row.root_execution_id,
    ...(row.owner_id === null ? {} : { ownerId: row.owner_id }),
    ...(row.thread_id === null ? {} : { threadId: row.thread_id }),
    isCancelRequested: row.is_cancelled,
    isErased: row.is_erased,
  }));
  const last = shown.at(-1);
  return rows.length > page.limit && last !== undefined
    ? { items, next: last.root_execution_id }
    : { items };
}

const FenceKeys = z.object({
  is_erased: Flag,
  has_reason: Flag,
  owner_id: z.string().nullable(),
  thread_id: z.string().nullable(),
});

const MARK_ERASED = `UPDATE agboss_tree_fences SET erased_at = COALESCE(erased_at, ${DATABASE_MS}),
    owner_id = COALESCE(owner_id, ?), thread_id = COALESCE(thread_id, ?), external_pause_reason = NULL,
    pending_steer = NULL, hold_reason = NULL, hold_build = NULL, held_at = NULL, lift_at = NULL
  ${TREE_WHERE}`;

/**
 * `erased_at` on the tree's fence row (once, the database's time) and its free text cleared — the
 * pause's reason, the pending directive (agbossjs/agboss#1529) and the framework's hold (its reason,
 * build and times; its epoch and the fence stay: an erased tree is held by nobody, agbossjs/agboss#1604): a transaction of that row alone
 * (agbossjs/agboss#1453 decision 85) — seeded and locked, then written only when there is something
 * left to set (not erased yet, a reason, a directive or a hold, a key to fill),
 * so an erasure asked again rewrites nothing. It takes no lease, mark or thread lock, so it can
 * neither deadlock with a renewal nor wait for a fenced write beyond the row's own lock. `true` when
 * this call set it.
 */
export async function markedErased(
  client: Queryable,
  tree: {
    readonly tenantId: string;
    readonly rootExecutionId: string;
    readonly ownerId?: string | undefined;
    readonly threadId?: string | undefined;
  },
): Promise<boolean> {
  const before = FenceKeys.parse(
    await lockedFence(
      client,
      tree,
      "erased_at IS NOT NULL AS is_erased, external_pause_reason IS NOT NULL OR pending_steer IS NOT NULL OR hold_reason IS NOT NULL AS has_reason, owner_id, thread_id",
      WRITE_LOCK,
    ),
  );
  const owner = tree.ownerId ?? null;
  const thread = tree.threadId ?? null;
  const isSettled =
    before.is_erased &&
    !before.has_reason &&
    !(before.owner_id === null && owner !== null) &&
    !(before.thread_id === null && thread !== null);
  if (!isSettled)
    await changesOf(client, MARK_ERASED, [owner, thread, tree.tenantId, tree.rootExecutionId]);
  return !before.is_erased;
}
