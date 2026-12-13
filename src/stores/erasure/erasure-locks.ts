import { changesOf, firstRowOf, type Queryable } from "../../connection/query.js";
import type { Session } from "../../connection/session.js";
import { insertedUnlessDuplicate } from "../duplicate.js";

/**
 * The tenant's erasure lock (agbossjs/agboss#1471, ADR-0037): the tenant's row of
 * `agboss_erasure_tenant_locks`, held to the end of the caller's transaction — shared by a claim of
 * an execution id (and a write that records a tenant's start), exclusive by an erasure opening, so an
 * opening waits for every claim in flight and a claim after it reads its block. PostgreSQL holds an
 * advisory transaction lock; MySQL's `GET_LOCK` is a session's, not a transaction's, so the lock is a
 * row. The exclusive side seeds and locks in one statement (`INSERT … ON DUPLICATE KEY UPDATE`). The
 * shared side never seeds inside the claim's transaction (agbossjs/mysql#4): an insert's exclusive
 * lock held to the claim's commit made every other claim of a brand-new tenant wait for it. A claim
 * that finds no row ends its transaction (it did nothing yet), seeds the row by an autocommit insert
 * of its own (a duplicate read as there) and runs again — on one connection at a time, so a pool of
 * one never waits for a second. Neither side ever upgrades a shared lock to an exclusive one.
 */

/** The locks of the two sides: constants of their own, so the mutation shard drops each. */
const SHARED = "FOR SHARE";

const READ_SHARED = `SELECT 1 AS one FROM agboss_erasure_tenant_locks WHERE tenant_id = ? ${SHARED}`;

const SEED = "INSERT INTO agboss_erasure_tenant_locks (tenant_id) VALUES (?)";

const LOCK_EXCLUSIVE = `INSERT INTO agboss_erasure_tenant_locks (tenant_id) VALUES (?) AS incoming
  ON DUPLICATE KEY UPDATE tenant_id = incoming.tenant_id`;

/** Where a claim runs: transactions, and the autocommit insert that seeds a tenant's row (the pool). */
export interface ClaimPool extends Queryable {
  inTransaction<TResult>(work: (session: Session) => Promise<TResult>): Promise<TResult>;
}

/** What a transaction found when the tenant has no lock row yet: it did nothing. */
const NO_ROW = Symbol("no erasure lock row");

/** `work` in one transaction that holds the tenant's lock shared from its first statement; `NO_ROW` when there is none. */
const heldShared = <TResult>(
  pool: ClaimPool,
  tenantId: string,
  work: (session: Session) => Promise<TResult>,
): Promise<TResult | typeof NO_ROW> =>
  pool.inTransaction(async (session) =>
    (await firstRowOf(session, READ_SHARED, [tenantId])) === undefined ? NO_ROW : work(session),
  );

/**
 * The claim's side of the tenant lock: `work` in one transaction under the tenant's lock, shared —
 * claims wait only for an opening erasure, never for each other. A row gone again after its seed
 * (a test's reset) fails the claim closed.
 */
export async function underClaimLock<TResult>(
  pool: ClaimPool,
  tenantId: string,
  work: (session: Session) => Promise<TResult>,
): Promise<TResult> {
  const first = await heldShared(pool, tenantId, work);
  if (first !== NO_ROW) return first;
  await insertedUnlessDuplicate(pool, SEED, [tenantId]);
  const second = await heldShared(pool, tenantId, work);
  if (second !== NO_ROW) return second;
  throw new Error(`the erasure lock row of tenant ${tenantId} is gone: the claim is refused`);
}

/** The opening's side of the tenant lock: exclusive, it waits for every claim in flight. */
export async function lockedForOpening(client: Queryable, tenantId: string): Promise<void> {
  await changesOf(client, LOCK_EXCLUSIVE, [tenantId]);
}
