import type { RootExecutionQueueRepository } from "@agboss/core";

/** What a claim may take (agbossjs/agboss#1465 R11, #1665, #1689), as one clause of the claim's own statement. */

/** The claiming build's eligibility, and the codecs it reads: the arguments of the contract's `claimNextQueued`. */
export type RootClaimEligibility = NonNullable<
  Parameters<RootExecutionQueueRepository["claimNextQueued"]>[0]
>;
export type RootClaimCodecs = NonNullable<
  Parameters<RootExecutionQueueRepository["claimNextQueued"]>[1]
>;

/** What a claim with codecs skips: the contract's `codecBlocked`'s answer. */
export type CodecBlocked = Awaited<
  ReturnType<NonNullable<RootExecutionQueueRepository["codecBlocked"]>>
>;

/** A condition of a statement and the values it binds, in order. */
export interface Clause {
  readonly sql: string;
  readonly values: readonly (string | number | null)[];
}

/** The largest rank a row with none is given: it never passes a build's cap (fail closed). */
const NO_RANK = Number.MAX_SAFE_INTEGER;

/**
 * What the claiming build may start: a row pinned to a build (`target_build_id`) is that build's alone (a build with no
 * eligibility takes no pinned row), a row with no `snapshot_hash` is as before, else its rank is at most the claimer's and
 * its `(snapshot_hash, "${workflow}:${start_name}")` is among the pairs the claimer proved compatible. No pair at all: only
 * a row naming no snapshot.
 */
export function eligibleClause(eligibility: RootClaimEligibility | undefined): Clause {
  if (eligibility === undefined) return { sql: " AND target_build_id IS NULL", values: [] };
  const pairs = eligibility.entries.map(
    () => "(snapshot_hash = ? AND CONCAT(workflow, ':', start_name) = ?)",
  );
  const listed = pairs.length === 0 ? "1 = 0" : pairs.join(" OR ");
  return {
    sql: ` AND (target_build_id IS NULL OR target_build_id = ?)
      AND (snapshot_hash IS NULL OR (COALESCE(build_sequence, ${String(NO_RANK)}) <= ? AND (${listed})))`,
    values: [
      eligibility.selfBuildId ?? null,
      eligibility.buildSequence,
      ...eligibility.entries.flatMap((entry) => [entry.snapshotHash, entry.entryKey]),
    ],
  };
}

/** A row (`alias`) whose payload codec the claimer cannot read and that was queued within the wait (agbossjs/agboss#1689). */
function unreadClause(codecs: RootClaimCodecs, alias: string): Clause {
  const known = codecs.known.map(() => "?").join(", ");
  return {
    sql: `(${alias}.payload_codec IS NOT NULL AND ${alias}.queued_at >= ?${
      codecs.known.length === 0 ? "" : ` AND ${alias}.payload_codec NOT IN (${known})`
    })`,
    values: [codecs.giveUpBefore.getTime(), ...codecs.known],
  };
}

/** The unread `Queued` rows of the claim's table, as the clause of an `alias` row: the rows `codecBlocked` lists. */
export const unreadOnlyClause = unreadClause;

/**
 * The rows a claim with `codecs` passes over (agbossjs/agboss#1689): an unread `Queued` row (`alias`), and every later
 * `Queued` row of its thread (after it by `queued_at`, then `execution_id`), which waits behind it.
 */
export function unreadClauseWithWaiting(codecs: RootClaimCodecs, alias: string): Clause {
  const own = unreadClause(codecs, alias);
  const head = unreadClause(codecs, "head");
  return {
    sql: `(${own.sql} OR EXISTS (SELECT 1 FROM agboss_root_execution_queue head
      WHERE head.tenant_id = ${alias}.tenant_id AND head.thread_id = ${alias}.thread_id AND head.status = 'queued'
        AND head.erased = 0 AND ${head.sql}
        AND (head.queued_at < ${alias}.queued_at
          OR (head.queued_at = ${alias}.queued_at AND head.execution_id < ${alias}.execution_id))))`,
    values: [...own.values, ...head.values],
  };
}
