import {
  ErasureKind,
  ErasureStatus,
  type ErasureCancelOutcome,
  type ErasureJob,
  type ErasureOpen,
} from "@agboss/core";
import { lookupHashesOfOpen, selectorKeyOf } from "@agboss/core/stores";
import { changesOf, firstRowOf, rowsOf, type Queryable } from "../../connection/query.js";
import { insertedUnlessDuplicate } from "../duplicate.js";
import { assertRewritesReadable, recordedRewrites } from "./erasure-actors.js";
import { COLUMNS, jobOf } from "./erasure-job-rows.js";
import { keysOf } from "./erasure-keys.js";
import { lockedForOpening } from "./erasure-locks.js";

/**
 * The jobs and blocks of an erasure on MySQL (agbossjs/agboss#1471, ADR-0037), each function in the
 * caller's transaction at `READ COMMITTED` (or one autocommit statement): a job is claimed, saved,
 * finished and cancelled by one conditional `UPDATE` — the runner's epoch and lease, or the status,
 * in its `WHERE` (an `UPDATE` reads the latest committed row after its lock wait) — so of two
 * runners, or of a cancel and a runner moving the job to phase 2, exactly one wins. One unfinished
 * job per selector is the unique `unfinished_selector_hash`, and an opening runs under the tenant's
 * exclusive erasure lock, so two openings of one selector act in turn and the second reads the first's job.
 */

const UNFINISHED = "is_unfinished = 1";

/** An `IN (?, …)` list of `count` placeholders (at least one). */
const placeholders = (count: number): string => Array.from({ length: count }, () => "?").join(", ");

/** The unfinished job of the request's selector (an actor's: under any of its lookup hashes, the key may have rotated). */
async function unfinishedOf(
  database: Queryable,
  request: ErasureOpen,
): Promise<ErasureJob | undefined> {
  const hashes = request.actor === undefined ? undefined : lookupHashesOfOpen(request.actor);
  const row =
    hashes === undefined || hashes.length === 0
      ? await firstRowOf(
          database,
          `SELECT ${COLUMNS} FROM agboss_erasure_jobs
           WHERE unfinished_selector_hash = UNHEX(SHA2(?, 256)) AND selector_key = ? AND ${UNFINISHED}`,
          [selectorKeyOf(request.selector), selectorKeyOf(request.selector)],
        )
      : await firstRowOf(
          database,
          `SELECT ${COLUMNS} FROM agboss_erasure_jobs WHERE tenant_id = ? AND kind = 'actor'
             AND actor_hash IN (${placeholders(hashes.length)}) AND ${UNFINISHED}`,
          [request.selector.tenantId, ...hashes],
        );
  return row === undefined ? undefined : jobOf(row);
}

/** Ends the actor requests of a tenant: `Cancelled`, the seal wiped, the epoch raised so a runner still going is refused. */
const ENDED_ACTOR_JOBS = `UPDATE agboss_erasure_jobs SET status = 'cancelled', epoch = epoch + 1, lease_until = 0,
    sealed_actor_id = NULL
  WHERE tenant_id = ? AND kind = 'actor' AND ${UNFINISHED}`;

const INSERT_JOB = `INSERT INTO agboss_erasure_jobs (job_id, tenant_id, kind, selector_key, owner_id, thread_id,
    actor_hash, sealed_actor_id, status, options, state, created_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '{}', ?)`;

const INSERT_BLOCK = `INSERT INTO agboss_erasure_blocks (job_id, tenant_id, kind, owner_id, thread_id)
  VALUES (?, ?, ?, ?, ?)`;

/**
 * Opens the request: its job and, for a scope, its block in one transaction under the tenant's
 * exclusive lock — which waits for every claim in flight, so a tree started a moment before is
 * committed and found by the phase 1 that follows — or the unfinished job of the same selector. An
 * actor request writes its rewrite and the sealed actor id in the same transaction, and starts in
 * phase 2: it blocks nothing and drains nothing. A tenant's erasure ends the tenant's actor requests
 * in its transaction; a tenant whose rewrites this instance's keys cannot read refuses a new actor
 * request (fail closed).
 */
export async function openedErasure(
  client: Queryable,
  request: ErasureOpen,
  now: number,
): Promise<ErasureJob> {
  const { selector, actor } = request;
  await lockedForOpening(client, selector.tenantId);
  await checkedActorSide(client, request);
  const found = await unfinishedOf(client, request);
  if (found !== undefined) return found;
  const isActor = selector.kind === ErasureKind.Actor;
  const { owner, thread, actor: hash } = keysOf(selector);
  await insertedUnlessDuplicate(client, INSERT_JOB, [
    ...[request.jobId, selector.tenantId, selector.kind, selectorKeyOf(selector)],
    ...[owner, thread, hash, actor?.sealedActorId ?? null],
    ...[isActor ? ErasureStatus.Erasing : ErasureStatus.Blocked, request.options, now],
  ]);
  if (actor !== undefined) await recordedRewrites(client, selector.tenantId, actor.rewrites);
  if (!isActor)
    await changesOf(client, INSERT_BLOCK, [
      ...[request.jobId, selector.tenantId, selector.kind],
      ...[owner ?? "", thread ?? ""],
    ]);
  const job = await erasureJobById(client, request.jobId);
  if (job === undefined) throw new Error("the erasure job just opened is not on its row");
  return job;
}

/** Before a request opens: a tenant's erasure ends the tenant's actor jobs, and an actor request needs rewrites this instance can read. */
async function checkedActorSide(client: Queryable, request: ErasureOpen): Promise<void> {
  const { selector, actor } = request;
  if (selector.kind === ErasureKind.Tenant && (await unfinishedOf(client, request)) === undefined)
    await changesOf(client, ENDED_ACTOR_JOBS, [selector.tenantId]);
  if (actor !== undefined)
    await assertRewritesReadable(client, selector.tenantId, actor.rewrites[0].keyChecks);
}

export async function erasureJobById(
  database: Queryable,
  jobId: string,
): Promise<ErasureJob | undefined> {
  const row = await firstRowOf(
    database,
    `SELECT ${COLUMNS} FROM agboss_erasure_jobs WHERE job_id = ?`,
    [jobId],
  );
  return row === undefined ? undefined : jobOf(row);
}

export async function unfinishedJobs(
  database: Queryable,
  limit: number,
): Promise<readonly ErasureJob[]> {
  const rows = await rowsOf(
    database,
    `SELECT ${COLUMNS} FROM agboss_erasure_jobs WHERE ${UNFINISHED} ORDER BY created_at, job_id LIMIT ?`,
    [limit],
  );
  return rows.map(jobOf);
}

/** Takes the runner's lease, in the caller's transaction: the epoch rises when the previous lease is over. */
export async function claimedJob(
  client: Queryable,
  jobId: string,
  until: { readonly now: number; readonly duration: number },
): Promise<ErasureJob | undefined> {
  const changed = await changesOf(
    client,
    `UPDATE agboss_erasure_jobs SET epoch = epoch + 1, lease_until = ?
     WHERE job_id = ? AND ${UNFINISHED} AND lease_until <= ?`,
    [until.now + until.duration, jobId, until.now],
  );
  // the row stays locked by the update until the transaction ends: what is read is what it wrote
  return changed === 1 ? erasureJobById(client, jobId) : undefined;
}

/** Saves the runner's progress when its epoch is the job's and its lease live. */
export async function savedJobState(
  database: Queryable,
  job: ErasureJob,
  next: { readonly status: ErasureStatus; readonly state: string },
  until: { readonly now: number; readonly duration: number },
): Promise<boolean> {
  const changed = await changesOf(
    database,
    `UPDATE agboss_erasure_jobs SET status = ?, state = ?, lease_until = ?
     WHERE job_id = ? AND epoch = ? AND ${UNFINISHED} AND lease_until > ?`,
    [next.status, next.state, until.now + until.duration, job.jobId, job.epoch, until.now],
  );
  return changed === 1;
}

/** Completes the job and releases its block, when the runner's epoch is current. */
export async function finishedJob(
  client: Queryable,
  job: ErasureJob,
  report: string,
): Promise<boolean> {
  const changed = await changesOf(
    client,
    `UPDATE agboss_erasure_jobs SET status = 'completed', state = ?, lease_until = 0, sealed_actor_id = NULL
     WHERE job_id = ? AND epoch = ? AND ${UNFINISHED}`,
    [report, job.jobId, job.epoch],
  );
  if (changed !== 1) return false;
  await changesOf(client, "DELETE FROM agboss_erasure_blocks WHERE job_id = ?", [job.jobId]);
  return true;
}

/**
 * Calls a request off while it is in phase 1: one conditional `UPDATE … WHERE status = 'blocked'`,
 * so of a cancel and a runner that moves it to phase 2 exactly one wins; the block's row is deleted
 * with it and the epoch raised.
 */
export async function cancelledErasure(
  client: Queryable,
  jobId: string,
): Promise<ErasureCancelOutcome> {
  const changed = await changesOf(
    client,
    `UPDATE agboss_erasure_jobs SET status = 'cancelled', epoch = epoch + 1, lease_until = 0, sealed_actor_id = NULL
     WHERE job_id = ? AND status = 'blocked'`,
    [jobId],
  );
  if (changed === 1)
    await changesOf(client, "DELETE FROM agboss_erasure_blocks WHERE job_id = ?", [jobId]);
  const job = await erasureJobById(client, jobId);
  if (job === undefined) return { kind: "unknown" };
  return job.status === ErasureStatus.Cancelled
    ? { kind: "cancelled", job }
    : { kind: "refused", status: job.status };
}
