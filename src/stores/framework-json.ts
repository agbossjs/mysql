import type { PausedExecution, PauseAnswerRecord, PauseRecord } from "@agboss/core";
import {
  parsedStoredJson,
  pauseAnswerRecordOfValue,
  pausedRunOfValue,
  pauseRecordOfJson,
} from "@agboss/core/stores";
import { z } from "zod";

/**
 * The framework's records a store keeps as JSON — a resolved pause's log entry, a pause, a paused
 * run — read back by the core, whole: every field checked, the record that comes out is what the
 * schema says. A row that is not one fails with `StoreError.UnreadableRecord`, naming the ids and the
 * field, never half-read; text that is not JSON (or nests past `MAX_STORED_JSON_DEPTH`) is refused by
 * name too, never quoted (#906 D4, agbossjs/agboss#1230).
 */

/** A resolved pause's log entry, from the JSON `savePauseAnswer` wrote. */
export const pauseAnswerOfJson = (json: string): PauseAnswerRecord =>
  pauseAnswerRecordOfValue(parsedStoredJson({ what: "pause answer", text: json }));

/** A pause, from the record its row keeps (parsed), read by the core. */
export const pauseRecordOf = (value: unknown): PauseRecord => pauseRecordOfJson(value);

/** JSON keeps no `Infinity` (a run without a cost limit has `budgetUsd: Infinity`): tagged. */
const NonFinite = z.object({ $number: z.enum(["Infinity", "-Infinity", "NaN"]) });

/** A paused run as text, its non-finite numbers tagged. */
export const pausedRunJsonOf = (run: PausedExecution["run"]): string =>
  JSON.stringify(run, (_key, item: unknown) =>
    typeof item === "number" && !Number.isFinite(item) ? { $number: String(item) } : item,
  );

/** A paused run, from the text `pausedRunJsonOf` wrote, read by the core. */
export function pausedRunOfJson(
  json: string,
  ids: { readonly threadId?: string; readonly runId?: string } = {},
): PausedExecution["run"] {
  return pausedRunOfValue(
    parsedStoredJson({
      what: "paused run",
      text: json,
      ids,
      reviver: (_key, item: unknown) => {
        const tagged = NonFinite.safeParse(item);
        return tagged.success ? Number(tagged.data.$number) : item;
      },
    }),
  );
}
