import type { DataMap } from "@agboss/core";
import {
  Amount,
  collection,
  Delete,
  Execution,
  Keep,
  None,
  Owner,
  Payload,
  PayloadTombstone,
  Root,
  Tenant,
  Thread,
} from "./builders.js";

/** The mesh MCP requests and their responses (`MeshRequestRepository`): tenant-keyed. */
export const MESH_REQUEST_DATA_MAP: DataMap = {
  collections: {
    agboss_mesh_requests: collection(
      Delete,
      { [Tenant]: "tenant_id" },
      {
        [Payload]: "response",
        [None]:
          "tenant_id, peer, idempotency_key, idempotency_hash, tool, request_hash, attempt_id, created_at, expires_at, locked_until",
      },
    ),
  },
};

/** A2A tasks and their messages (`A2ATaskRepository`): a task's context is the thread, its id the tree's root (D139). */
export const A2A_TASK_DATA_MAP: DataMap = {
  collections: {
    agboss_a2a_tasks: collection(
      Delete,
      { [Tenant]: "tenant_id", [Owner]: "owner_id", [Thread]: "context_id", [Root]: "task_id" },
      {
        [Payload]: "status",
        [None]:
          "endpoint, tenant_id, task_id, owner_id, context_id, skill, state, version, accepted_at, status_at, caller_peer, mesh_body_hash",
      },
    ),
    // a thread's erasure reaches them through their task, by (tenant_id, task_id) (D139)
    agboss_a2a_messages: collection(
      Delete,
      { [Tenant]: "tenant_id", [Owner]: "owner_id" },
      {
        [Payload]: "reply",
        [None]: "endpoint, tenant_id, owner_id, message_id, request_hash, task_id, saved_at",
      },
    ),
  },
};

/** The direct-reply A2A messages (`A2ADirectMessageRepository`). */
export const A2A_DIRECT_MESSAGE_DATA_MAP: DataMap = {
  collections: {
    agboss_a2a_direct_messages: collection(
      Delete,
      { [Tenant]: "tenant_id", [Owner]: "owner_id", [Thread]: "context_id" },
      {
        [Payload]: "reply",
        [None]:
          "endpoint, tenant_id, owner_id, message_id, request_hash, skill, context_id, state, attempt_id, calls_model, created_at, started_at, expires_at, caller_peer, mesh_body_hash, completed_at",
      },
    ),
  },
};

/** The results of fenced effects: keys and marks stay, results are nulled (`FencedEffectRepository`). */
export const FENCED_EFFECT_DATA_MAP: DataMap = {
  collections: {
    agboss_fenced_effect_marks: collection(
      Keep,
      {},
      { [None]: "scope_key, scope_hash, highest_token, stored_at, expires_at" },
    ),
    agboss_fenced_effect_results: collection(
      PayloadTombstone,
      {
        [Tenant]: "tenant_id",
        [Root]: "root_execution_id",
        [Owner]: "owner_id",
        [Thread]: "thread_id",
      },
      {
        [Payload]: "result",
        [None]:
          "scope_key, scope_hash, idempotency_key, idempotency_hash, name, token, stored_at, expires_at, tenant_id, root_execution_id, owner_id, thread_id, erased",
      },
    ),
    // the row a business key's writers lock (MySQL's stand-in for an advisory lock): its key only
    agboss_fenced_effect_business_locks: collection(
      Keep,
      { [Tenant]: "tenant_id" },
      { [None]: "tenant_id, name, business_key" },
    ),
    agboss_fenced_effect_business_results: collection(
      PayloadTombstone,
      {
        [Tenant]: "tenant_id",
        [Root]: "root_execution_id",
        [Owner]: "owner_id",
        [Thread]: "thread_id",
      },
      {
        [Payload]: "result, origin, fingerprint",
        [None]:
          "tenant_id, name, business_key, token, stored_at, expires_at, root_execution_id, owner_id, thread_id, erased",
      },
    ),
  },
};

/** The outbound calls: keys and marks stay, requests and results are cleared in the record (`OutboundCallRepository`). */
export const OUTBOUND_CALL_DATA_MAP: DataMap = {
  collections: {
    agboss_outbound_calls: collection(
      PayloadTombstone,
      {
        [Tenant]: "tenant_id",
        [Root]: "root_execution_id",
        [Owner]: "owner_id",
        [Thread]: "thread_id",
      },
      {
        [Payload]: "record",
        [None]:
          "id, scope_key, scope_hash, idempotency_key, idempotency_hash, name, tenant_id, root_execution_id, business_key, status, attempt, attempt_owner, expires_at, owner_id, thread_id, erased, step_key_hash",
      },
    ),
  },
};

/** The rate limiter's slots, windows and pauses: counters and opaque keys (`RateLimitRepository`). */
export const RATE_LIMIT_DATA_MAP: DataMap = {
  collections: {
    agboss_rate_limit_keys: collection(Keep, {}, { [None]: "limit_key" }),
    agboss_rate_limit_slots: collection(
      Keep,
      {},
      { [None]: "slot_id, slot_key, holder_instance_id, expires_at" },
    ),
    agboss_rate_limit_window_buckets: collection(
      Keep,
      {},
      { [Amount]: "amount", [None]: "window_key, counted_at" },
    ),
    agboss_rate_limit_pauses: collection(Keep, {}, { [None]: "pause_key, paused_until" }),
  },
};

/** The cost ledger: amounts and opaque scope keys, no payload (`CostLedgerRepository`). */
export const COST_LEDGER_DATA_MAP: DataMap = {
  collections: {
    agboss_cost_counters: collection(
      Keep,
      {},
      { [Amount]: "spent_usd, tokens", [None]: "budget, scope, scope_key, period" },
    ),
    agboss_cost_max_spend: collection(
      Keep,
      {},
      { [Amount]: "max_spend_usd, max_tokens", [None]: "budget, scope, scope_key" },
    ),
    agboss_cost_entries: collection(Keep, {}, { [None]: "ledger_id, made_at" }),
    agboss_cost_entries_pruned: collection(Keep, {}, { [None]: "id, pruned_before" }),
  },
};

/** The child executions' queue (`ChildExecutionQueueRepository`). */
export const CHILD_EXECUTION_QUEUE_DATA_MAP: DataMap = {
  collections: {
    agboss_child_execution_queue: collection(
      Delete,
      { [Tenant]: "tenant_id", [Root]: "root_execution_id", [Execution]: "execution_id" },
      {
        [Payload]: "run, failure",
        [None]:
          "tenant_id, execution_id, root_execution_id, parent_execution_id, root_workflow, workflow, depth, status, queued_at, instance_id, claimed_at, ended_at, placement, exclude_instance_id, build_id, snapshot_hash, build_sequence, entry_key",
      },
    ),
  },
};

/** The agent loop's checkpoints and their pending writes, serialized values inline (`MySqlCheckpointSaver`): tenant, thread and tree keyed. */
export const CHECKPOINT_DATA_MAP: DataMap = {
  collections: {
    agboss_checkpoints: collection(
      Delete,
      { [Tenant]: "tenant_id", [Thread]: "thread_id", [Root]: "root_execution_id" },
      {
        [Payload]: "checkpoint, metadata",
        [None]:
          "tenant_id, root_execution_id, thread_id, thread_hash, checkpoint_ns, ns_hash, checkpoint_id, parent_checkpoint_id, checkpoint_type, metadata_type, step",
      },
    ),
    agboss_checkpoint_writes: collection(
      Delete,
      { [Tenant]: "tenant_id", [Thread]: "thread_id", [Root]: "root_execution_id" },
      {
        [Payload]: "value",
        [None]:
          "tenant_id, root_execution_id, thread_id, thread_hash, checkpoint_ns, ns_hash, checkpoint_id, task_id, idx, channel, value_type",
      },
    ),
  },
};
