import type { DataMap } from "@agboss/core";
import {
  Amount,
  collection,
  Delete,
  Execution,
  Identity,
  Keep,
  None,
  Owner,
  Payload,
  Root,
  Tenant,
  Thread,
} from "./builders.js";

/**
 * The data maps of the records, the build store, the history, the tree keys and the audit log on MySQL
 * (agbossjs/agboss#1470, ADR-0037, agbossjs/mysql#3): the collections are the tables, a column is classified once — a
 * new column without an entry fails the data map contract. `agboss_threads.owner` is the thread's owner: the one source of truth
 * the owner erasure reads (the SQLite store's `thread_owners`).
 */

/** Records, threads, summaries, pause answers and the thread status history (`ExecutionRecordRepository`). */
export const EXECUTION_RECORD_DATA_MAP: DataMap = {
  collections: {
    agboss_threads: collection(
      Delete,
      { [Tenant]: "tenant_id", [Thread]: "id", [Owner]: "owner" },
      { [None]: "tenant_id, id, workflow, owner, created_at, last_active_at, is_swept" },
    ),
    agboss_execution_records: collection(
      Delete,
      { [Tenant]: "tenant_id", [Thread]: "thread_id", [Execution]: "run_id" },
      {
        [Payload]: "task, reply_with, stop_reason, steps",
        [Amount]: "cost_usd",
        [None]:
          "seq, id, run_id, tenant_id, thread_id, workflow, created_at, status, route, prompt_version, model_version, replay_of, config_version, config_hash",
      },
    ),
    agboss_execution_summaries: collection(
      Delete,
      { [Tenant]: "tenant_id", [Thread]: "thread_id" },
      {
        [Payload]: "text",
        [Amount]: "cost_usd",
        [None]:
          "id, tenant_id, thread_id, workflow, memory, from_record_id, to_record_id, from_seq, to_seq, turns, created_at",
      },
    ),
    // the rows a thread's status writers and an application's rank changes lock (MySQL's stand-ins for advisory locks)
    agboss_thread_locks: collection(
      Delete,
      { [Tenant]: "tenant_id", [Thread]: "thread_id" },
      { [None]: "tenant_id, thread_id" },
    ),
    agboss_build_locks: collection(Keep, {}, { [None]: "application_name" }),
    agboss_snapshots: collection(
      Keep,
      {},
      {
        [None]:
          "application_name, snapshot_hash, snapshot_format_version, payload_json, created_at",
      },
    ),
    agboss_builds: collection(
      Keep,
      {},
      {
        [None]:
          "application_name, build_id, snapshot_hash, build_sequence, snapshot_format_version, registered_at, workflow_configs",
      },
    ),
    agboss_build_instances: collection(
      Keep,
      {},
      { [None]: "application_name, instance_id, build_id, snapshot_hash, beat_at, is_worker" },
    ),
    agboss_execution_builds: collection(
      Delete,
      { [Tenant]: "tenant_id", [Execution]: "root_execution_id" },
      {
        [None]:
          "tenant_id, root_execution_id, application_name, started_build_id, started_snapshot_hash, started_build_sequence, latest_build_id, latest_snapshot_hash, latest_build_sequence, unattested_reason",
      },
    ),
    agboss_pause_answers: collection(
      Delete,
      { [Tenant]: "tenant_id", [Root]: "root_execution_id" },
      {
        [Payload]: "record",
        [Identity]: "actor_ids",
        [None]: "seq, tenant_id, root_execution_id, step_key, asked_at",
      },
      ["record", "actor_ids"],
    ),
    agboss_thread_status_transitions: collection(
      Delete,
      { [Tenant]: "tenant_id", [Thread]: "thread_id" },
      {
        [Identity]: "actor, actor_ids",
        [Payload]: "reason",
        [None]:
          "tenant_id, thread_id, seq, from_status, to_status, status_trigger, lease_token, at",
      },
      ["actor", "actor_ids"],
    ),
  },
};

/** The finished executions' history, with its embedded approvals (`ExecutionHistoryRepository`). */
export const EXECUTION_HISTORY_DATA_MAP: DataMap = {
  collections: {
    agboss_execution_history: collection(
      Delete,
      { [Tenant]: "tenant_id", [Thread]: "thread_id", [Execution]: "execution_id" },
      {
        [Payload]: "record",
        [Identity]: "actor_ids",
        [None]:
          "tenant_id, execution_id, thread_id, started_at, ended_at, workflow, route, route_hash, status, feedback_count, anomaly_count, payload_compacted",
      },
      ["record", "actor_ids"],
    ),
  },
};

/** The keys of a tree (`ExecutionTreeRepository`). */
export const EXECUTION_TREE_DATA_MAP: DataMap = {
  collections: {
    agboss_execution_tree_keys: collection(
      Delete,
      { [Tenant]: "tenant_id", [Root]: "root_execution_id" },
      { [Payload]: "value", [None]: "tenant_id, root_execution_id, tree_key" },
    ),
  },
};

/** The audit log of lease takeovers: opaque identities and tokens only (`ExecutionAuditLogRepository`). */
export const EXECUTION_AUDIT_LOG_DATA_MAP: DataMap = {
  collections: {
    agboss_execution_lease_events: collection(
      Keep,
      { [Tenant]: "tenant_id", [Root]: "root_execution_id" },
      { [None]: "id, tenant_id, root_execution_id, occurred_at, record" },
    ),
  },
};
