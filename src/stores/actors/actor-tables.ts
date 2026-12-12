import { actorIdsOf, ActorShape, rewrittenActors, type ActorMap } from "@agboss/core/stores";
import { z } from "zod";
import { jsonOf, valueOfJson } from "../rows.js";

/** The tables that name actors (agbossjs/agboss#1471, decision 118) and how each column is stored and walked. */

/** How a column keeps its value: read from its text (`what` names it in a refusal), written as text. */
export interface Stored {
  readonly read: (text: string, what: string) => unknown;
  readonly write: (value: unknown) => string;
}

/** A `LONGTEXT` holding the JSON text `JSON.stringify` wrote, read by the core's depth-guarded parser. */
export const JSON_TEXT: Stored = { read: (text, what) => valueOfJson(what, text), write: jsonOf };

/** A `TEXT` that is one actor id. */
export const ID_TEXT: Stored = { read: (text) => text, write: (value) => z.string().parse(value) };

/** One column that names actors: how it is stored and read, and the walk over it. */
export interface ActorColumn {
  readonly name: string;
  readonly stored: Stored;
  readonly walk: (value: unknown, map: ActorMap) => unknown;
  readonly ids: (value: unknown) => readonly string[];
  /** The columns the store mirrors from this one's value (`agboss_pauses.assignees`), written with it. */
  readonly mirrors?: (value: unknown) => readonly (readonly [string, string | null])[];
}

/** A table that names actors, keyed by its tenant and `keys`. */
export interface ActorTable {
  readonly name: string;
  readonly keys: readonly string[];
  readonly columns: readonly ActorColumn[];
  /** A pause's mailboxes: the key `recipient` names an actor, and rows of two recipients merge into one. */
  readonly isMailbox?: true;
}

const shaped = (shape: ActorShape): Pick<ActorColumn, "walk" | "ids"> => ({
  walk: (value, map) => rewrittenActors(shape, value, map),
  ids: (value) => actorIdsOf(shape, value),
});

const fieldOf = (value: unknown, field: string): unknown =>
  typeof value === "object" && value !== null ? Reflect.get(value, field) : undefined;

/** A pause's record: its own shape, and its answer's `actor` by the answer's. */
const PAUSE_RECORD: Pick<ActorColumn, "walk" | "ids"> = {
  walk: (value, map) => {
    const walked = rewrittenActors(ActorShape.Pause, value, map);
    const answer = fieldOf(value, "answer");
    return answer === undefined
      ? walked
      : { ...(walked as object), answer: rewrittenActors(ActorShape.PauseAnswer, answer, map) };
  },
  ids: (value) => [
    ...new Set([
      ...actorIdsOf(ActorShape.Pause, value),
      ...actorIdsOf(ActorShape.PauseAnswer, fieldOf(value, "answer")),
    ]),
  ],
};

/** `agboss_pauses.assignees`: the record's assignee list as JSON, as `pause-columns.ts` writes it. */
const assigneesOf = (record: unknown): readonly (readonly [string, string | null])[] => {
  const assignees = fieldOf(record, "assignees");
  return [["assignees", assignees === undefined ? null : jsonOf(assignees)]];
};

export const PAUSES_ACTORS: ActorTable = {
  name: "agboss_pauses",
  keys: ["pause_id"],
  columns: [{ name: "record", stored: JSON_TEXT, ...PAUSE_RECORD, mirrors: assigneesOf }],
};
export const PAUSED_RUNS_ACTORS: ActorTable = {
  name: "agboss_paused_executions",
  keys: ["thread_id"],
  columns: [{ name: "run", stored: JSON_TEXT, ...shaped(ActorShape.PausedRun) }],
};
/** The notices of a mailbox: the column a rewrite and a merge walk. */
export const NOTICES_COLUMN: ActorColumn = {
  name: "notices",
  stored: JSON_TEXT,
  ...shaped(ActorShape.Notices),
};
/** A pause's mailboxes: one row per recipient, its notices the column. */
export const NOTICES_ACTORS: ActorTable = {
  name: "agboss_pause_notices",
  keys: ["pause_id", "recipient"],
  columns: [NOTICES_COLUMN],
  // the recipient is an actor id too (a mailbox of an anonymised actor moves to its pseudonym), and `delivered` is read with the row
  isMailbox: true,
};
export const ANSWERS_ACTORS: ActorTable = {
  name: "agboss_pause_answers",
  keys: ["root_execution_id", "step_key"],
  columns: [{ name: "record", stored: JSON_TEXT, ...shaped(ActorShape.AnswerRecord) }],
};
export const TRANSITIONS_ACTORS: ActorTable = {
  name: "agboss_thread_status_transitions",
  keys: ["thread_id", "seq"],
  columns: [{ name: "actor", stored: ID_TEXT, ...shaped(ActorShape.Transition) }],
};
export const HISTORY_ACTORS: ActorTable = {
  name: "agboss_execution_history",
  keys: ["execution_id"],
  columns: [{ name: "record", stored: JSON_TEXT, ...shaped(ActorShape.History) }],
};
