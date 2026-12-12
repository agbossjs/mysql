import { changesOf, firstRowOf, type Queryable } from "../../connection/query.js";
import { insertedUnlessDuplicate } from "../duplicate.js";

/**
 * The tenant's erasure lock (agbossjs/agboss#1471, ADR-0037): the tenant's row of
 * `agboss_erasure_tenant_locks`, held to the end of the caller's transaction — shared by a claim of
 * an execution id (and a write that records a tenant's start), exclusive by an erasure opening, so an
 * opening waits for every claim in flight and a claim after it reads its block. PostgreSQL holds an
 * advisory transaction lock; MySQL's `GET_LOCK` is a session's, not a transaction's, so the lock is a
 * row: seeded when there is none, then locked. The exclusive side seeds and locks in one statement
 * (`INSERT … ON DUPLICATE KEY UPDATE`); the shared side reads `FOR SHARE` and seeds by a plain insert (a duplicate read as there)
 * only when there is no row — neither ever upgrades a shared lock to an exclusive one.
 */

/** The locks of the two sides: constants of their own, so the mutation shard drops each. */
const SHARED = "FOR SHARE";

const READ_SHARED = `SELECT 1 AS one FROM agboss_erasure_tenant_locks WHERE tenant_id = ? ${SHARED}`;

const SEED = "INSERT INTO agboss_erasure_tenant_locks (tenant_id) VALUES (?)";

const LOCK_EXCLUSIVE = `INSERT INTO agboss_erasure_tenant_locks (tenant_id) VALUES (?) AS incoming
  ON DUPLICATE KEY UPDATE tenant_id = incoming.tenant_id`;

/** The claim's side of the tenant lock: shared, claims wait only for an opening erasure. */
export async function lockedForClaim(client: Queryable, tenantId: string): Promise<void> {
  if ((await firstRowOf(client, READ_SHARED, [tenantId])) !== undefined) return;
  await insertedUnlessDuplicate(client, SEED, [tenantId]);
  await firstRowOf(client, READ_SHARED, [tenantId]);
}

/** The opening's side of the tenant lock: exclusive, it waits for every claim in flight. */
export async function lockedForOpening(client: Queryable, tenantId: string): Promise<void> {
  await changesOf(client, LOCK_EXCLUSIVE, [tenantId]);
}
