import type { PauseRecord } from "@agboss/core";
import { ActorShape } from "@agboss/core/stores";
import type { Queryable } from "../../connection/query.js";
import { guardingOf } from "./mysql-actors.js";

/**
 * A pause as a write keeps it (agbossjs/agboss#1471): the record's `assignees` and trail guarded by the pause's shape and
 * its answer's `actor` by the answer's — one `record` column holds both — and the actor ids it names, for the
 * `actor_ids` column the anonymisation finds the row by.
 */
export async function guardedPause(
  client: Queryable,
  pause: PauseRecord,
): Promise<{ readonly pause: PauseRecord; readonly ids: readonly string[] }> {
  // a pause with no answer names no actor by it: its part asks for no hash
  const guarding = await guardingOf(client, pause.tenantId, [
    [ActorShape.Pause, pause],
    [ActorShape.PauseAnswer, pause.answer],
  ]);
  const record = guarding(ActorShape.Pause, pause);
  const ids = new Set(record.ids);
  if (pause.answer === undefined) return { pause: record.value as PauseRecord, ids: [...ids] };
  const answer = guarding(ActorShape.PauseAnswer, pause.answer);
  for (const id of answer.ids) ids.add(id);
  return {
    pause: { ...(record.value as PauseRecord), answer: answer.value as PauseRecord["answer"] },
    ids: [...ids],
  };
}
