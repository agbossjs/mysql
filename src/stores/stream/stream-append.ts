import type {
  ExecutionStreamAppendOptions,
  ExecutionStreamTreeKey,
  SequencedExecutionEvent,
} from "@agboss/core";
import { changesOf, firstRowOf, type Queryable } from "../../connection/query.js";
import { checkTreeNotErased } from "../cancel-fence.js";
import { jsonOf } from "../rows.js";
import { HEAD, HeadRow } from "./stream-rows.js";

/**
 * `appendBatch` (agbossjs/agboss#1613) in the caller's transaction: the erased check (the tree's fence row read shared, as
 * every write of a tree's rows does), then the tree's head row seeded and locked by one statement — two writers of one tree
 * take turns on it, so they never get one sequence — the inserts, the trim and the head. Lock order: the fence row, the head
 * row, the events.
 */

type NewEvent = Omit<SequencedExecutionEvent, "sequence">;

/** The head of a tree that has none, seeded and locked in one statement: an insert takes the row's exclusive lock whether it inserts or finds. */
const SEED_HEAD = `INSERT INTO agboss_execution_stream_heads (tenant_id, root_execution_id, thread_id, owner_id,
    first_seq, last_seq, is_terminal, updated_at) VALUES (?, ?, ?, ?, 1, 0, 0, 0) AS incoming
  ON DUPLICATE KEY UPDATE tenant_id = incoming.tenant_id`;

const LOCK_HEAD = `${HEAD} FOR UPDATE`;

const INSERT_EVENT = `INSERT INTO agboss_execution_stream_events (tenant_id, root_execution_id, thread_id, owner_id,
    seq, execution_id, parent_execution_id, workflow, at, event) VALUES `;
const ROW = "(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)";

/** How many events one insert statement carries. */
const INSERT_CHUNK = 100;

/** The ring's trim: every event up to the cut, by the key's prefix and the sequence range of its last column. */
const TRIM = `DELETE FROM agboss_execution_stream_events WHERE tenant_id = ? AND root_execution_id = ? AND seq <= ?`;

/** The head after the batch: the owner is the first one known, the time only goes up, an expiry once given stays. */
const WRITE_HEAD = `UPDATE agboss_execution_stream_heads SET owner_id = COALESCE(owner_id, ?), first_seq = ?,
    last_seq = ?, is_terminal = ?, updated_at = GREATEST(updated_at, ?), expires_at = COALESCE(?, expires_at)
  WHERE tenant_id = ? AND root_execution_id = ?`;

const valuesOf = (tree: ExecutionStreamTreeKey, sequence: number, event: NewEvent): unknown[] => [
  ...[tree.tenantId, tree.rootExecutionId, tree.threadId, tree.ownerId ?? null, sequence],
  ...[event.executionId, event.parentExecutionId ?? null, event.workflow, event.at],
  jsonOf(event.event),
];

/** The events inserted with the sequences after `last`, a chunk at a time. */
async function insertedEvents(
  client: Queryable,
  tree: ExecutionStreamTreeKey,
  events: readonly NewEvent[],
  last: number,
): Promise<void> {
  for (let start = 0; start < events.length; start += INSERT_CHUNK) {
    const chunk = events.slice(start, start + INSERT_CHUNK);
    await changesOf(
      client,
      INSERT_EVENT + chunk.map(() => ROW).join(", "),
      chunk.flatMap((event, at) => valuesOf(tree, last + start + at + 1, event)),
    );
  }
}

/** The instant the batch's newest event happened (0 when none says), epoch ms. */
const newestOf = (events: readonly NewEvent[]): number =>
  Math.max(0, ...events.map((event) => Date.parse(event.at) || 0));

/** Appends the batch in the caller's transaction; the new last sequence. */
export async function appendedBatch(
  client: Queryable,
  tree: ExecutionStreamTreeKey,
  events: readonly NewEvent[],
  options: ExecutionStreamAppendOptions & { readonly maxEventsPerTree: number },
): Promise<number> {
  await checkTreeNotErased(client, tree, "appendExecutionStream");
  await changesOf(client, SEED_HEAD, [
    ...[tree.tenantId, tree.rootExecutionId, tree.threadId, tree.ownerId ?? null],
  ]);
  const head = HeadRow.parse(
    await firstRowOf(client, LOCK_HEAD, [tree.tenantId, tree.rootExecutionId]),
  );
  await insertedEvents(client, tree, events, head.last_seq);
  const last = head.last_seq + events.length;
  const kept = Math.max(0, last - options.maxEventsPerTree);
  await changesOf(client, TRIM, [tree.tenantId, tree.rootExecutionId, kept]);
  await changesOf(client, WRITE_HEAD, [
    ...[tree.ownerId ?? null, Math.max(head.first_seq, kept + 1), last],
    ...[
      options.isTerminal === true ? 1 : 0,
      newestOf(events),
      options.expiresAt?.getTime() ?? null,
    ],
    ...[tree.tenantId, tree.rootExecutionId],
  ]);
  return last;
}
