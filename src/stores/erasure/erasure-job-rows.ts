import { ErasureKind, ErasureStatus, type ErasureJob, type ErasureSelector } from "@agboss/core";
import { z } from "zod";

/** The row of an erasure job (agbossjs/agboss#1471) as the store reads it: checked, never trusted. */

export const COLUMNS = `job_id, tenant_id, kind, owner_id, thread_id, actor_hash, sealed_actor_id, status, options, state,
  created_at, epoch, lease_until`;

const JobRow = z.object({
  job_id: z.string(),
  tenant_id: z.string(),
  kind: z.enum(ErasureKind),
  owner_id: z.string().nullable(),
  thread_id: z.string().nullable(),
  actor_hash: z.string().nullable(),
  sealed_actor_id: z.string().nullable(),
  status: z.enum(ErasureStatus),
  options: z.string(),
  state: z.string(),
  created_at: z.number().int(),
  epoch: z.number().int(),
  lease_until: z.number().int(),
});

/** The key a job's kind names: a row without it is corrupt. */
function keyOfRow(value: string | null): string {
  if (value === null) throw new Error("an erasure job row lacks the key its kind names");
  return value;
}

function selectorOf(row: z.infer<typeof JobRow>): ErasureSelector {
  const tenantId = row.tenant_id;
  if (row.kind === ErasureKind.Owner)
    return { kind: row.kind, tenantId, ownerId: keyOfRow(row.owner_id) };
  if (row.kind === ErasureKind.Thread)
    return { kind: row.kind, tenantId, threadId: keyOfRow(row.thread_id) };
  if (row.kind === ErasureKind.Actor)
    return { kind: row.kind, tenantId, lookupHash: keyOfRow(row.actor_hash) };
  return { kind: ErasureKind.Tenant, tenantId };
}

export const jobOf = (raw: unknown): ErasureJob => {
  const row = JobRow.parse(raw);
  return {
    jobId: row.job_id,
    selector: selectorOf(row),
    status: row.status,
    options: row.options,
    state: row.state,
    createdAt: row.created_at,
    epoch: row.epoch,
    ...(row.sealed_actor_id === null ? {} : { sealedActorId: row.sealed_actor_id }),
  };
};
