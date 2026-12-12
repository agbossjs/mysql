import type { ExecutionHistoryRecord } from "@agboss/core";
import { executionHistoryRecordOfJson } from "@agboss/core/stores";
import { z } from "zod";
import { valueOfJson } from "../rows.js";

/**
 * A row of `agboss_execution_history` read back: its `record` column is the JSON text `save` wrote,
 * or 0.1.0's. The core reads it (#934): the fields the history is found and exported by are
 * checked, and so is every pause of the record and of its children, at any depth. A row that is not
 * one fails with `StoreError.UnreadableRecord`, naming the ids and the field, never half-read.
 */
const HistoryRow = z.object({ record: z.string() });

/** The record of a row (`SELECT record …`). */
export const historyRecordOf = (row: unknown): ExecutionHistoryRecord =>
  executionHistoryRecordOfJson(valueOfJson("history record", HistoryRow.parse(row).record));
