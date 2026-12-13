import type { DataMap } from "@agboss/core";
import {
  collection,
  Delete,
  Execution,
  Identity,
  Keep,
  None,
  Payload,
  Root,
  Tenant,
  Thread,
} from "./builders.js";

/**
 * Paused runs, pauses and their notices, and the anonymised actors of a tenant with their lock
 * (`PausedExecutionRepository`). An owner's or a thread's erasure reaches the notices through their pause, by
 * `(tenant_id, pause_id)`, before the pauses (D139). The columns of `agboss_pauses` beside its record mirror it
 * (`assignees`: the record's assignee list, an identity).
 */
export const PAUSED_EXECUTION_DATA_MAP: DataMap = {
  collections: {
    agboss_paused_executions: collection(
      Delete,
      { [Tenant]: "tenant_id", [Thread]: "thread_id", [Execution]: "run_id" },
      {
        [Payload]: "run",
        [Identity]: "actor_ids",
        [None]: "tenant_id, thread_id, run_id, workflow_version, config_hash, paused_at",
      },
      ["run", "actor_ids"],
    ),
    agboss_pauses: collection(
      Delete,
      { [Tenant]: "tenant_id", [Root]: "root_execution_id" },
      {
        [Payload]: "record",
        [Identity]: "assignees, actor_ids",
        [None]:
          "seq, tenant_id, pause_id, step_key, root_execution_id, status, resolved_at, expires_at, remind_at, target, channel, external_ref, asked_at, is_sent, is_reassignment, reassigned_to, next_poll_at, poll_claimed_until, poll_claim_token, poll_attempts, poll_consecutive_failures, last_polled_at",
      },
      ["record", "assignees", "actor_ids"],
    ),
    agboss_pause_notices: collection(
      Delete,
      { [Tenant]: "tenant_id" },
      {
        [Identity]: "recipient, actor_ids",
        [Payload]: "notices, problem",
        [None]:
          "tenant_id, pause_id, delivered, attempts, next_attempt_at, head_written_at, is_dead, claim_token, claimed_until",
      },
      ["recipient", "actor_ids"],
    ),
    // the anonymised actors of a tenant, by one-way lookup hash: pseudonyms and key checks, never an id
    agboss_actor_rewrites: collection(
      Delete,
      { [Tenant]: "tenant_id" },
      { [None]: "tenant_id, lookup_hash, pseudonym, anonymise_org_id, key_checks" },
    ),
    // the row the write guard locks shared and an anonymisation exclusive: the tenant's id only
    agboss_actor_locks: collection(Keep, { [Tenant]: "tenant_id" }, { [None]: "tenant_id" }),
  },
};
