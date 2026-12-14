import {
  HoldReason,
  type FrameworkHold,
  type FrameworkHoldRequest,
  type HeldTree,
  type HeldTreePage,
  type HeldTreeQuery,
  type NewStatusTransition,
} from "@agboss/core";
import { heldCursorOf, heldCursorParsed } from "@agboss/core/stores";
import { z } from "zod";
import { changesOf, firstRowOf, rowsOf, type Queryable } from "../connection/query.js";
import { lockedLiveFence, lockedLiveRow } from "./erased-tree.js";
import { appendStatus } from "./status-log.js";
import { STORE_NOW } from "./store-time.js";
import { rootTokenOf, TREE_WHERE, WRITE_LOCK, type Tree } from "./tree-fence.js";

/**
 * The framework's hold of a tree on MySQL (agbossjs/agboss#1458, ADR-0040): its own slot on the
 * tree's fence row — `hold_reason`, `hold_build`, `held_at`, `lift_at`, `hold_epoch` — beside the
 * operator's pause, so neither overwrites the other. Each call is one transaction with the thread's
 * history row: the row is seeded when there is none and locked (`FOR UPDATE`), then written, so two
 * instances raising or lifting at once act in turn. A hold is raised while `hold_reason IS NULL`,
 * `hold_epoch` only ever rises, and a raised hold fences the root's lease at its current token
 * (`fenced_through_token = GREATEST(itself, the root lease's token)`, the token read by a plain
 * unlocked `SELECT` after the fence row's lock: a stale step in flight is refused and a `reclaim`
 * inherits the fence, `inheritFence`). A lift latches its start once (`lift_at = COALESCE(lift_at,
 * now)`) so a retried lift reads the very same time.
 */

interface Write {
  /** The statement time: the database's (`null`) or the test's clock, in ms. */
  readonly now: number | null;
  readonly at: Date;
  readonly transition?: NewStatusTransition | undefined;
}

/** The columns a hold is read from; times in epoch ms. */
export const HOLD_COLUMNS = "hold_reason, hold_build, held_at, lift_at, hold_epoch";

export const HoldColumns = z.object({
  hold_reason: z.enum(HoldReason).nullable(),
  hold_build: z.string().nullable(),
  held_at: z.number().int().nullable(),
  lift_at: z.number().int().nullable(),
  hold_epoch: z.number().int(),
});

/** The columns of a row that is held: a reason and a time. */
const HeldColumns = HoldColumns.extend({
  hold_reason: z.enum(HoldReason),
  held_at: z.number().int(),
});

const heldOf = (row: z.infer<typeof HeldColumns>): FrameworkHold => ({
  reason: row.hold_reason,
  ...(row.hold_build === null ? {} : { heldByBuildId: row.hold_build }),
  heldAt: row.held_at,
  liftAt: row.lift_at,
  holdEpoch: row.hold_epoch,
});

/** The hold a row carries; `undefined` when the tree is not held (no reason, or no time). */
export function holdOfRow(row: z.infer<typeof HoldColumns>): FrameworkHold | undefined {
  const held = HeldColumns.safeParse(row);
  return held.success ? heldOf(held.data) : undefined;
}

const LOCKED = `SELECT ${HOLD_COLUMNS} FROM agboss_tree_fences ${TREE_WHERE} ${WRITE_LOCK}`;

/** The tree's hold, its row (when there is one) locked for the caller's transaction. */
const readHold = async (client: Queryable, tree: Tree): Promise<FrameworkHold | undefined> => {
  const row = await firstRowOf(client, LOCKED, [tree.tenantId, tree.rootExecutionId]);
  return row === undefined ? undefined : holdOfRow(HoldColumns.parse(row));
};

/**
 * Raises the hold: only while none is set the reason, build and `held_at` are written, `lift_at` is
 * cleared and `hold_epoch` rises by one; a repeat on a held tree changes nothing (the first reason
 * stays). `hold_reason` is assigned last: MySQL applies the assignments left to right, so every
 * `CASE` before it reads the row's reason as it was. The fence rises to the root lease's token.
 */
export const RAISE = `UPDATE agboss_tree_fences SET
    hold_build = CASE WHEN hold_reason IS NULL THEN ? ELSE hold_build END,
    held_at = CASE WHEN hold_reason IS NULL THEN ${STORE_NOW} ELSE held_at END,
    lift_at = CASE WHEN hold_reason IS NULL THEN NULL ELSE lift_at END,
    hold_epoch = CASE WHEN hold_reason IS NULL THEN hold_epoch + 1 ELSE hold_epoch END,
    fenced_through_token = GREATEST(COALESCE(fenced_through_token, 0), ?),
    hold_reason = COALESCE(hold_reason, ?)
  ${TREE_WHERE}`;

/** `raiseFrameworkHold` in the caller's transaction. */
export async function raiseHold(
  client: Queryable,
  tree: Tree,
  raise: Write & { readonly request: FrameworkHoldRequest },
): Promise<FrameworkHold> {
  // seeded and locked first: the write below always meets a row, and two raises act in turn
  const wasHeld =
    holdOfRow(
      HoldColumns.parse(await lockedLiveFence(client, tree, "raiseFrameworkHold", HOLD_COLUMNS)),
    ) !== undefined;
  await changesOf(client, RAISE, [
    raise.request.heldByBuildId ?? null,
    raise.now,
    await rootTokenOf(client, tree),
    raise.request.reason,
    tree.tenantId,
    tree.rootExecutionId,
  ]);
  if (!wasHeld && raise.transition !== undefined)
    await appendStatus(client, raise.transition, raise.at);
  // the statement above leaves a hold on the row: reading it back is reading it held
  return heldOf(
    HeldColumns.parse(await firstRowOf(client, LOCKED, [tree.tenantId, tree.rootExecutionId])),
  );
}

/** Latches the lift's start once; the hold with its `liftAt`, `undefined` for a tree not held. */
export async function latchHoldLift(
  client: Queryable,
  tree: Tree,
  now: number | null,
): Promise<FrameworkHold | undefined> {
  // an erased tree refuses first (agbossjs/agboss#1604), its row locked
  await lockedLiveRow(client, tree, "latchHoldLift", "1 AS one");
  await changesOf(
    client,
    `UPDATE agboss_tree_fences SET lift_at = COALESCE(lift_at, ${STORE_NOW})
     ${TREE_WHERE} AND hold_reason IS NOT NULL`,
    [now, tree.tenantId, tree.rootExecutionId],
  );
  return readHold(client, tree);
}

/** Clears the hold (the epoch and the fence stay) with the history row once; a tree not held is a no-op. */
export async function clearHold(client: Queryable, tree: Tree, clear: Write): Promise<void> {
  const row = await lockedLiveRow(client, tree, "clearFrameworkHold", HOLD_COLUMNS);
  if (row === undefined || holdOfRow(HoldColumns.parse(row)) === undefined) return;
  await changesOf(
    client,
    `UPDATE agboss_tree_fences SET hold_reason = NULL, hold_build = NULL, held_at = NULL, lift_at = NULL
     ${TREE_WHERE}`,
    [tree.tenantId, tree.rootExecutionId],
  );
  if (clear.transition !== undefined) await appendStatus(client, clear.transition, clear.at);
}

const HeldRow = HeldColumns.extend({ tenant_id: z.string(), root_execution_id: z.string() });

/** One page of the held trees, keyset-ordered by `(tenant_id, root_execution_id)` by code point. */
export async function heldTreesOf(pool: Queryable, query: HeldTreeQuery): Promise<HeldTreePage> {
  const values: unknown[] = [];
  const clauses = ["is_held = 1"];
  const add = (clause: string, value: unknown): void => {
    values.push(value);
    clauses.push(clause);
  };
  if (query.tenantId !== undefined) add("tenant_id = ?", query.tenantId);
  if (query.reason !== undefined) add("hold_reason = ?", query.reason);
  if (query.heldByBuildId !== undefined) add("hold_build = ?", query.heldByBuildId);
  const after = heldCursorParsed(query.after);
  if (after !== undefined) {
    values.push(after.tenantId, after.tenantId, after.rootExecutionId);
    clauses.push("(tenant_id > ? OR (tenant_id = ? AND root_execution_id > ?))");
  }
  values.push(query.limit + 1);
  const rows = (
    await rowsOf(
      pool,
      `SELECT tenant_id, root_execution_id, ${HOLD_COLUMNS} FROM agboss_tree_fences
       WHERE ${clauses.join(" AND ")} ORDER BY tenant_id, root_execution_id LIMIT ?`,
      values,
    )
  ).map((row) => HeldRow.parse(row));
  // the statement selects held rows only: each is read as held
  const items = rows.slice(0, query.limit).map((row): HeldTree => ({
    tenantId: row.tenant_id,
    rootExecutionId: row.root_execution_id,
    hold: heldOf(row),
  }));
  const last = items.at(-1);
  return {
    items,
    ...(rows.length > query.limit && last !== undefined ? { next: heldCursorOf(last) } : {}),
  };
}
