import type { SequencedExecutionEvent } from "@agboss/core";
import { z } from "zod";
import { Flag, Whole, valueOfJson } from "../rows.js";

/** The rows of the execution stream's two tables (agbossjs/agboss#1613) as they are read, and an event row as the event it holds. */

/** A tree's stream head: the ring's first and last sequence, and whether the tree ended. */
export const HEAD = `SELECT first_seq, last_seq, is_terminal FROM agboss_execution_stream_heads
  WHERE tenant_id = ? AND root_execution_id = ?`;

export const HeadRow = z.object({
  first_seq: Whole,
  last_seq: Whole,
  is_terminal: Flag,
});

/** The head and the events after a cursor, one statement: one snapshot, so the head and the events agree. */
export const SLICE = `SELECT h.first_seq, h.last_seq, h.is_terminal, e.seq, e.at, e.tenant_id, e.root_execution_id,
    e.execution_id, e.parent_execution_id, e.workflow, e.event
  FROM agboss_execution_stream_heads h
  LEFT JOIN agboss_execution_stream_events e ON e.tenant_id = h.tenant_id
    AND e.root_execution_id = h.root_execution_id AND e.seq > ?
  WHERE h.tenant_id = ? AND h.root_execution_id = ?
  ORDER BY e.seq LIMIT ?`;

const EventRow = z.object({
  seq: Whole,
  at: z.string(),
  tenant_id: z.string(),
  root_execution_id: z.string(),
  execution_id: z.string(),
  parent_execution_id: z.string().nullable(),
  workflow: z.string(),
  event: z.string(),
});

/** An event's stored text is an object that says what happened (`kind`): anything else is an unreadable row. */
const Stored = z.looseObject({ kind: z.string() });

/** A row as the event the store was given, with the sequence the row has. */
export function eventOf(row: unknown): SequencedExecutionEvent {
  const stored = EventRow.parse(row);
  const ids = { tenant: stored.tenant_id, root: stored.root_execution_id, seq: String(stored.seq) };
  const event = Stored.parse(valueOfJson("execution stream event", stored.event, ids));
  return {
    sequence: stored.seq,
    at: stored.at,
    tenantId: stored.tenant_id,
    rootExecutionId: stored.root_execution_id,
    executionId: stored.execution_id,
    ...(stored.parent_execution_id === null
      ? {}
      : { parentExecutionId: stored.parent_execution_id }),
    workflow: stored.workflow,
    // the column holds exactly what `appendBatch` wrote, an object that names its kind (checked)
    event: event as SequencedExecutionEvent["event"],
  };
}
