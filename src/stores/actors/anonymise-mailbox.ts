import type { ActorMap } from "@agboss/core/stores";
import { z } from "zod";
import { changesOf, firstRowOf, type Queryable } from "../../connection/query.js";
import { jsonOf, valueOfJson, Whole } from "../rows.js";
import { NOTICES_COLUMN } from "./actor-tables.js";

/**
 * A mailbox of an anonymised actor (agbossjs/agboss#1471, decision 118): the recipient of a mailbox is an actor id too,
 * so the row moves to the pseudonym's — its notices mapped by the walkers and its recipient by the map — and when the
 * pseudonym already has a mailbox of the pause the two merge in the transaction and the raw row goes: never a refusal,
 * which would block the erasure. A merge keeps every notice, the delivered ones of each first (they are not delivered
 * again), the undelivered ones after, numbered from 1.
 */

const Stored = z.object({
  recipient: z.string(),
  pause_id: z.string(),
  notices: z.string(),
  delivered: Whole,
});
const Target = z.object({
  notices: z.string(),
  delivered: Whole,
  actor_ids: z.array(z.string()),
});

const arrayOf = (value: unknown): readonly Record<string, unknown>[] =>
  Array.isArray(value) ? (value as Record<string, unknown>[]) : [];

const OF_MAILBOX = "WHERE tenant_id = ? AND pause_id = ? AND recipient = ?";

const UPDATE_RECIPIENT = `UPDATE agboss_pause_notices SET recipient = ?, notices = ?, actor_ids = ? ${OF_MAILBOX}`;

/** The pseudonym's mailbox of the pause, locked: a constant of its own, so the mutation shard drops the lock. */
const TARGET_LOCK = "FOR UPDATE";
const LOCK_TARGET = `SELECT notices, delivered, actor_ids FROM agboss_pause_notices ${OF_MAILBOX} ${TARGET_LOCK}`;

const MERGE = `UPDATE agboss_pause_notices SET notices = ?, delivered = ?, actor_ids = ? ${OF_MAILBOX}`;

const noticesOf = (text: string, ids: Readonly<Record<string, string>>): unknown =>
  valueOfJson("pause mailbox", text, ids);

/**
 * Moves or merges the mailbox when its recipient is the anonymised actor; `false` when it is not (the caller rewrites the
 * notices in place). The row is locked by the batch that read it.
 */
export async function rewrittenMailbox(
  client: Queryable,
  tenantId: string,
  row: Readonly<Record<string, unknown>>,
  map: ActorMap,
): Promise<boolean> {
  const stored = Stored.parse(row);
  const moved = map.id(stored.recipient);
  if (moved === stored.recipient) return false;
  const where = { tenantId, pauseId: stored.pause_id };
  const walked = NOTICES_COLUMN.walk(noticesOf(stored.notices, where), map);
  const notices = arrayOf(walked);
  const ids = [...new Set([...NOTICES_COLUMN.ids(walked), moved])];
  const target = await firstRowOf(client, LOCK_TARGET, [tenantId, stored.pause_id, moved]);
  if (target === undefined) {
    await changesOf(client, UPDATE_RECIPIENT, [
      ...[moved, jsonOf(notices), jsonOf(ids)],
      ...[tenantId, stored.pause_id, stored.recipient],
    ]);
    return true;
  }
  const kept = Target.parse(target);
  const there = arrayOf(noticesOf(kept.notices, where));
  const merged = [
    ...there.slice(0, kept.delivered),
    ...notices.slice(0, stored.delivered),
    ...there.slice(kept.delivered),
    ...notices.slice(stored.delivered),
  ].map((notice, index) => ({ ...notice, seq: index + 1 }));
  await changesOf(client, MERGE, [
    ...[jsonOf(merged), kept.delivered + stored.delivered],
    ...[jsonOf([...new Set([...kept.actor_ids, ...ids])])],
    ...[tenantId, stored.pause_id, moved],
  ]);
  await changesOf(client, `DELETE FROM agboss_pause_notices ${OF_MAILBOX}`, [
    tenantId,
    stored.pause_id,
    stored.recipient,
  ]);
  return true;
}
