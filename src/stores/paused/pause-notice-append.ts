import { ActorShape, type PauseNoticeKind, type PlannedNotice } from "@agboss/core/stores";
import { z } from "zod";
import { changesOf, firstRowOf, rowsOf, type Queryable } from "../../connection/query.js";
import { guardingOf } from "../actors/mysql-actors.js";
import { jsonOf, valueOfJson, Whole } from "../rows.js";

/**
 * The append of planned notices to the mailboxes of a pause (agbossjs/agboss#935, V3.1). The caller holds the
 * pause's row lock, so no other append of this pause runs; a claim, an ack or a retry of a mailbox may, so each
 * existing mailbox is read `FOR UPDATE` before it is rewritten — an acknowledgement never lands between the read
 * and the write. The head rule: an append to a mailbox with nothing undelivered makes the new notice the head and
 * the mailbox due now; behind an undelivered head neither changes. With `onceKind`, nothing is written when any
 * mailbox of the pause already has a notice of that kind. Every group's notices and its recipient (an actor id too) go
 * through the actor write guard (agbossjs/agboss#1471): an anonymised actor never comes back under its id, and the
 * mailbox's `actor_ids` gains the ids the appended notices name.
 */

/** The planned notices of one recipient, numbered from 1, the first one's time the mailbox's head, the ids they name. */
interface Group {
  readonly recipient: string;
  readonly at: number;
  readonly notices: readonly Record<string, unknown>[];
  readonly ids: readonly string[];
}

/** The planned notices by recipient, in the order planned, the first one's time the group's. */
function plannedByRecipient(
  planned: readonly PlannedNotice[],
): ReadonlyMap<string, { readonly at: number; readonly notices: unknown[] }> {
  const byRecipient = new Map<string, { at: number; notices: unknown[] }>();
  for (const one of planned) {
    const group = byRecipient.get(one.recipient) ?? { at: one.at.getTime(), notices: [] };
    group.notices.push(one.notice);
    byRecipient.set(one.recipient, group);
  }
  return byRecipient;
}

/**
 * The notices of each recipient, guarded, numbered from 1: the recipients and the notices mapped by the actor write
 * guard, and two recipients the guard maps to one (an id and its pseudonym) merged in the order planned.
 */
async function groupsOf(
  database: Queryable,
  tenantId: string,
  planned: readonly PlannedNotice[],
): Promise<readonly Group[]> {
  const byRecipient = plannedByRecipient(planned);
  const guarding = await guardingOf(
    database,
    tenantId,
    [...byRecipient].flatMap(([recipient, { notices }]) => [
      [ActorShape.Notices, notices] as const,
      [ActorShape.Transition, recipient] as const,
    ]),
  );
  const merged = new Map<string, { at: number; notices: unknown[]; ids: Set<string> }>();
  for (const [raw, { at, notices }] of byRecipient) {
    const recipient = guarding(ActorShape.Transition, raw);
    const guarded = guarding(ActorShape.Notices, notices);
    const key = z.string().parse(recipient.value);
    const group = merged.get(key) ?? { at, notices: [], ids: new Set<string>() };
    group.notices.push(...z.array(z.unknown()).parse(guarded.value));
    for (const id of [...guarded.ids, ...recipient.ids]) group.ids.add(id);
    merged.set(key, group);
  }
  return [...merged].map(([recipient, { at, notices, ids }]) => ({
    recipient,
    at,
    notices: notices.map((notice, index) => ({ ...(notice as object), seq: index + 1 })),
    ids: [...ids],
  }));
}

/** A mailbox of the pause holding a notice of the kind: its array contains `{ kind }`. */
const HAS_KIND = `SELECT 1 AS found FROM agboss_pause_notices
  WHERE tenant_id = ? AND pause_id = ? AND JSON_CONTAINS(notices, JSON_ARRAY(JSON_OBJECT('kind', ?)))
  LIMIT 1`;

/** The mailbox's row, locked until the transaction ends. */
const LOCKED_MAILBOX = `SELECT notices, delivered, actor_ids FROM agboss_pause_notices
  WHERE tenant_id = ? AND pause_id = ? AND recipient = ? FOR UPDATE`;

const Existing = z.object({
  notices: z.string(),
  delivered: Whole,
  actor_ids: z.array(z.string()),
});

const INSERT = `INSERT INTO agboss_pause_notices (tenant_id, pause_id, recipient, notices, delivered, attempts,
  next_attempt_at, head_written_at, is_dead, actor_ids) VALUES (?, ?, ?, ?, 0, 0, ?, ?, 0, ?)`;

/**
 * A mailbox with nothing undelivered takes the appended notice as its head (its last acknowledgement left it
 * none): the head's time, and the mailbox is due at it. A constant of its own so the mutation shard drops it
 * (agbossjs/agboss#1302). Its attempts and problem need no reset here: that acknowledgement zeroed the one and
 * cleared the other.
 */
const NEW_HEAD = ", next_attempt_at = ?, head_written_at = ?";

const APPENDED = "UPDATE agboss_pause_notices SET notices = ?, actor_ids = ?";
const OF_KEY = "WHERE tenant_id = ? AND pause_id = ? AND recipient = ?";

/** One group appended to its mailbox: created when absent; the new notices' `seq` continue the mailbox's count. */
async function appendGroup(
  database: Queryable,
  tenantId: string,
  pauseId: string,
  group: Group,
): Promise<void> {
  const key = [tenantId, pauseId, group.recipient] as const;
  const found = await firstRowOf(database, LOCKED_MAILBOX, key);
  if (found === undefined) {
    const notices = jsonOf(group.notices);
    await changesOf(database, INSERT, [...key, notices, group.at, group.at, jsonOf(group.ids)]);
    return;
  }
  const existing = Existing.parse(found);
  const stored = z
    .array(z.unknown())
    .parse(valueOfJson("pause mailbox", existing.notices, { tenantId, pauseId }));
  const appended = group.notices.map((notice, index) => ({
    ...notice,
    seq: stored.length + index + 1,
  }));
  const text = jsonOf([...stored, ...appended]);
  const isIdle = existing.delivered === stored.length;
  const ids = [...new Set([...existing.actor_ids, ...group.ids])];
  await changesOf(database, `${APPENDED}${isIdle ? NEW_HEAD : ""} ${OF_KEY}`, [
    text,
    jsonOf(ids),
    ...(isIdle ? [group.at, group.at] : []),
    ...key,
  ]);
}

/**
 * Appends the planned notices to their mailboxes, a statement or two per mailbox (created when absent).
 * Returns the mailboxes written.
 */
export async function appendNotices(
  database: Queryable,
  tenantId: string,
  pauseId: string,
  planned: readonly PlannedNotice[],
  onceKind?: PauseNoticeKind,
): Promise<number> {
  if (planned.length === 0) return 0;
  if (onceKind !== undefined) {
    const taken = await rowsOf(database, HAS_KIND, [tenantId, pauseId, onceKind]);
    if (taken.length > 0) return 0;
  }
  const groups = await groupsOf(database, tenantId, planned);
  for (const group of groups) await appendGroup(database, tenantId, pauseId, group);
  return groups.length;
}
