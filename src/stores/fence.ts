import { fencedRefusalOf } from "@agboss/core";
import type { EffectKey } from "@agboss/core/stores";
import { z } from "zod";
import { changesOf, firstRowOf, type Queryable } from "../connection/query.js";
import { Flag, Whole } from "./rows.js";
import { READ_NOW } from "./store-time.js";

/**
 * The fencing checks of the fenced stores (#500, agbossjs/agboss#505, #508) — the fenced effect and
 * the outbound call — inside the caller's transaction, in the order of #500, after the key's name:
 * its lease row locked and held (its token, not released, not expired), then the scope's mark raised
 * to the token (a higher one refuses the key before any of its rows is read). The first two locks of
 * the global order: the key's lease row, then the scope's mark row.
 */

/**
 * The lock of the key's lease row: for a child's key the only lock its write holds on it (the cancel
 * check locks the root's fence row), so without it a renewal, a close or a takeover of the child's
 * lease would not wait for the write (agbossjs/agboss#1302). A constant of its own, so the mutation
 * shard drops it.
 */
const ROW_LOCK = "FOR UPDATE";

/** The key's lease row, locked for the transaction: a renewal, a close or a takeover of it waits. */
const LOCK_LEASE = `SELECT token, expires_at, released FROM agboss_execution_leases
  WHERE tenant_id = ? AND root_execution_id = ? ${ROW_LOCK}`;

/** Every fenced write refreshes the mark's time: a retention keeps a scope in use. A constant of its own (agbossjs/agboss#1327). */
const REFRESHED = ", stored_at = incoming.stored_at";

/**
 * The mark's expiry is the latest of every key's written under the scope: never (`NULL`) over any
 * date, a later date over an earlier one — a short ttl never truncates the mark a longer one relies on.
 */
const LATEST_EXPIRY = `, expires_at = CASE
    WHEN agboss_fenced_effect_marks.expires_at IS NULL OR incoming.expires_at IS NULL THEN NULL
    ELSE GREATEST(agboss_fenced_effect_marks.expires_at, incoming.expires_at) END`;

/**
 * Raises the scope's mark to the token (never lowers it), seeding it when there is none; the row is
 * locked exclusively by the statement either way (the second lock of the global order).
 */
const RAISE_MARK = `INSERT INTO agboss_fenced_effect_marks (scope_key, highest_token, stored_at, expires_at)
  VALUES (?, ?, ?, ?) AS incoming
  ON DUPLICATE KEY UPDATE
    highest_token = GREATEST(agboss_fenced_effect_marks.highest_token, incoming.highest_token) ${REFRESHED} ${LATEST_EXPIRY}`;

/** The scope's mark row by its key: found by the key's hash, the key compared too. */
export const MARK_WHERE = "WHERE scope_hash = UNHEX(SHA2(?, 256)) AND scope_key = ?";

const READ_MARK = `SELECT highest_token FROM agboss_fenced_effect_marks ${MARK_WHERE}`;

const LeaseRow = z.object({ token: Whole, expires_at: Whole, released: Flag });
const MarkRow = z.object({ highest_token: Whole });
const NowRow = z.object({ now_ms: Whole });

/** The store's time (`null`: the database's), read now in the caller's transaction, in ms. */
export async function nowOf(client: Queryable, now: number | null): Promise<number> {
  return NowRow.parse(await firstRowOf(client, READ_NOW, [now])).now_ms;
}

/**
 * The key's lease is held at its token (not released, not expired at the store's time — `now`: the
 * database's when `null`, agbossjs/agboss#533) and no newer token wrote its scope — else
 * `ExecutionError.Fenced`; the mark is raised to the token. The lease row and the mark row stay
 * locked until the caller's transaction ends. Answers the store's time it decided by, read after the
 * lease row's lock (agbossjs/agboss#658: what an outbound call's attempt starts and is read at).
 */
export async function checkFence(
  client: Queryable,
  key: EffectKey,
  now: number | null,
): Promise<Date> {
  const { scopeKey, token } = key;
  const row = await firstRowOf(client, LOCK_LEASE, [key.tenantId, key.leaseExecutionId]);
  const lease = row === undefined ? undefined : LeaseRow.parse(row);
  const refused = () => fencedRefusalOf({ scopeKey, token, observedToken: lease?.token });
  if (lease === undefined || lease.released || lease.token !== token) throw refused();
  const decidedAt = await nowOf(client, now);
  await changesOf(client, RAISE_MARK, [
    scopeKey,
    token,
    decidedAt,
    key.expiresAt?.getTime() ?? null,
  ]);
  const mark = MarkRow.parse(await firstRowOf(client, READ_MARK, [scopeKey, scopeKey]));
  // live while expires_at > now, by the store's time read after the lock (#534, #533)
  if (lease.expires_at <= decidedAt) throw refused();
  if (mark.highest_token > token)
    throw fencedRefusalOf({ scopeKey, token, observedToken: mark.highest_token });
  return new Date(decidedAt);
}
