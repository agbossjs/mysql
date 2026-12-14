import {
  InterruptMode,
  type NewStatusTransition,
  type PauseMarks,
  type PauseRequest,
  type StopMark,
  type TreeMarks,
} from "@agboss/core";
import { z } from "zod";
import { changesOf, firstRowOf, type Queryable } from "../connection/query.js";
import { HOLD_COLUMNS, HoldColumns, holdOfRow } from "./framework-hold.js";
import { Flag } from "./rows.js";
import { lockedLiveFence, lockedLiveRow } from "./erased-tree.js";
import { appendStatus } from "./status-log.js";
import { STORE_NOW } from "./store-time.js";
import { rootTokenOf, TREE_WHERE, type Tree } from "./tree-fence.js";

/**
 * The stop and pause marks of a tree on MySQL (agbossjs/agboss#1341b, #1341c, #1336): columns of the
 * tree's own fence row (`agboss_tree_fences`), written with the thread's history row in ONE
 * transaction (the row is the authority). The row is seeded when there is none and locked
 * (`FOR UPDATE`) before it is read and written. Every write is monotonic in the SQL itself: a stop
 * and a pause mode only escalate to `immediate`, `fenced_through_token` only rises (`GREATEST`) and is
 * never cleared, the cancel is never cleared, a request's time keeps the first (`COALESCE`).
 */

const MarksRow = HoldColumns.extend({
  is_cancelled: Flag,
  stop_mode: z.enum(InterruptMode).nullable(),
  is_externally_paused: Flag,
  external_pause_reason: z.string().nullable(),
  external_pause_mode: z.string().nullable(),
  fenced_through_token: z.number().int().nullable(),
});

type Marks = z.infer<typeof MarksRow>;

const MARK_COLUMNS = `cancel_requested_at IS NOT NULL AS is_cancelled, stop_mode, is_externally_paused,
  external_pause_reason, external_pause_mode, fenced_through_token, ${HOLD_COLUMNS}`;

/** The tree's marks, read without a lock; `undefined` for a tree with no row. */
const readMarks = async (database: Queryable, tree: Tree): Promise<Marks | undefined> => {
  const row = await firstRowOf(
    database,
    `SELECT ${MARK_COLUMNS} FROM agboss_tree_fences ${TREE_WHERE}`,
    [tree.tenantId, tree.rootExecutionId],
  );
  return row === undefined ? undefined : MarksRow.parse(row);
};

/** The tree's marks, its row seeded when there is none and locked for the caller's transaction. */
/** The tree's marks, its row seeded and locked; `writer` refused on an erased tree (agbossjs/agboss#1604). */
const lockedMarks = async (client: Queryable, tree: Tree, writer: string): Promise<Marks> =>
  MarksRow.parse(await lockedLiveFence(client, tree, writer, MARK_COLUMNS));

const pauseOf = (row: Marks): PauseMarks => {
  const hold = holdOfRow(row);
  return {
    ...(hold === undefined ? {} : { hold }),
    ...(row.is_externally_paused
      ? {
          pause: {
            ...(row.external_pause_reason === null ? {} : { reason: row.external_pause_reason }),
            mode:
              row.external_pause_mode === InterruptMode.Immediate
                ? InterruptMode.Immediate
                : InterruptMode.AfterStep,
          },
        }
      : {}),
    ...(row.fenced_through_token === null ? {} : { fencedThroughToken: row.fenced_through_token }),
  };
};

/** Both marks and the pause of the tree, in one read. */
export async function marksOf(database: Queryable, tree: Tree): Promise<TreeMarks> {
  const row = await readMarks(database, tree);
  if (row === undefined) return { isCancelRequested: false };
  return {
    isCancelRequested: row.is_cancelled,
    ...(row.stop_mode === null ? {} : { stop: { mode: row.stop_mode } }),
    ...pauseOf(row),
  };
}

/** The tree's stop mark; `undefined` for a tree never stopped. */
export async function stopOf(database: Queryable, tree: Tree): Promise<StopMark | undefined> {
  return (await marksOf(database, tree)).stop;
}

/** The tree's external pause, its hold and its fence. */
export async function pauseMarksOf(database: Queryable, tree: Tree): Promise<PauseMarks> {
  const row = await readMarks(database, tree);
  return row === undefined ? {} : pauseOf(row);
}

interface Write {
  readonly now: number | null;
  readonly at: Date;
  readonly transition?: NewStatusTransition | undefined;
}

/** The status row of a mark, in the mark's transaction. */
const logged = async (client: Queryable, write: Write): Promise<void> => {
  if (write.transition !== undefined) await appendStatus(client, write.transition, write.at);
};

/** The stop's write: `stop_mode` only escalates, decided in the statement itself, whatever was read before. */
export const STOP = `UPDATE agboss_tree_fences SET
    stop_requested_at = COALESCE(stop_requested_at, ${STORE_NOW}),
    stop_mode = CASE WHEN stop_mode = 'immediate' THEN 'immediate' ELSE ? END
  ${TREE_WHERE}`;

/**
 * Marks the stop in the caller's transaction: once, escalated from `after-step` to `immediate`,
 * never lowered; the history row only when this call set or escalated the mark.
 */
export async function markStop(
  client: Queryable,
  tree: Tree,
  stop: Write & { readonly mode: InterruptMode },
): Promise<void> {
  const before = (await lockedMarks(client, tree, "requestStop")).stop_mode ?? undefined;
  const isEscalated = before === InterruptMode.AfterStep && stop.mode === InterruptMode.Immediate;
  if (before !== undefined && !isEscalated) return;
  await changesOf(client, STOP, [stop.now, stop.mode, tree.tenantId, tree.rootExecutionId]);
  await logged(client, stop);
}

/**
 * The pause's write: `external_pause_mode` only escalates — decided before `is_externally_paused`
 * is assigned (MySQL applies the assignments left to right) — and `fenced_through_token` only rises
 * (`GREATEST`) to the root lease's token as a plain unlocked `SELECT` read it after the row's lock (a
 * lease taken back meanwhile inherits the fence itself).
 */
export const PAUSE = `UPDATE agboss_tree_fences SET
    external_pause_mode = CASE WHEN is_externally_paused AND external_pause_mode = 'immediate'
      THEN 'immediate' ELSE ? END,
    is_externally_paused = 1, external_pause_reason = ?,
    fenced_through_token = CASE WHEN ? THEN
      GREATEST(COALESCE(fenced_through_token, 0), ?) ELSE fenced_through_token END
  ${TREE_WHERE}`;

/** Marks the tree paused from outside, in the caller's transaction (`requestPause`). */
export async function markPause(
  client: Queryable,
  tree: Tree,
  pause: Write & { readonly request: PauseRequest },
): Promise<void> {
  const wasPaused = (await lockedMarks(client, tree, "requestPause")).is_externally_paused;
  const { reason, mode } = pause.request;
  const isImmediate = mode === InterruptMode.Immediate;
  await changesOf(client, PAUSE, [
    mode,
    reason ?? null,
    isImmediate,
    isImmediate ? await rootTokenOf(client, tree) : 0,
    tree.tenantId,
    tree.rootExecutionId,
  ]);
  if (!wasPaused) await logged(client, pause);
}

/** Lifts the pause in the caller's transaction; the fence stays. */
export async function liftPause(client: Queryable, tree: Tree, lift: Write): Promise<void> {
  const row = await lockedLiveRow(client, tree, "unpause", "is_externally_paused");
  if (
    row === undefined ||
    !z.object({ is_externally_paused: Flag }).parse(row).is_externally_paused
  )
    return;
  await changesOf(
    client,
    `UPDATE agboss_tree_fences SET is_externally_paused = 0,
       external_pause_reason = NULL, external_pause_mode = NULL
     ${TREE_WHERE}`,
    [tree.tenantId, tree.rootExecutionId],
  );
  await logged(client, lift);
}
