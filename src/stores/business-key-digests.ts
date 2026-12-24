import { createHash } from "node:crypto";
import type { EffectKey } from "@agboss/core/stores";
import { changesOf, type Queryable } from "../connection/query.js";

/**
 * The two digests of one business key while an application's `idempotencySecret` is replaced (agbossjs/agboss#1317d, #1628):
 * under the current secret and under the previous one. Two instances in different steps of the rollout hold the same pair
 * the other way round, so what is unique under one digest is not unique for the key: its writers take a lock on each of its
 * digests, look both up and only then write.
 */

/** The digests of a business key, the current one first; none when there is no business key. */
export const digestsOf = (
  current: string | undefined,
  previous: string | undefined,
): readonly string[] => (current === undefined ? [] : [...new Set([current, previous ?? current])]);

/**
 * The lock of a business key's writers: its row of `agboss_fenced_effect_business_locks`, seeded and
 * locked exclusively by one statement (an `INSERT … ON DUPLICATE KEY UPDATE` takes the row's
 * exclusive lock whether it inserts it or finds it). A constant of its own, so the mutation shard drops it.
 */
const LOCK_BUSINESS_KEY = `INSERT INTO agboss_fenced_effect_business_locks (tenant_id, name, business_key)
  VALUES (?, ?, ?) AS incoming ON DUPLICATE KEY UPDATE business_key = incoming.business_key`;

/**
 * Locks each of `digests` for `name` in one order, whichever of them is the current one, so two instances never wait for
 * each other. Held to the transaction's end; what is read after it is read as committed by then (`READ COMMITTED`).
 */
export async function lockDigests(
  client: Queryable,
  { tenantId, name }: Pick<EffectKey, "tenantId" | "name">,
  digests: readonly string[],
): Promise<void> {
  for (const digest of [...digests].sort())
    await changesOf(client, LOCK_BUSINESS_KEY, [tenantId, name, digest]);
}

/** Whose business key a lock is of, when it is not a fenced effect's. */
export enum LockOwner {
  /** An outbound call's: taken after the tree's fence row, an effect's is taken before it. */
  Call = "call",
  /** A queued root's: the first lock of its transaction. */
  Root = "root",
}

/**
 * The digests of a call's or a root's business key as the lock table keeps them: never an effect's (the locks of the two
 * have another place in the order), of one length whatever the key's. The effects' retention removes the rows, as those of
 * an effect with no result; it never waits for one that is held.
 */
export const lockNamesOf = (owner: LockOwner, digests: readonly string[]): readonly string[] =>
  digests.map((digest) => `${owner}:${createHash("sha256").update(digest).digest("hex")}`);
