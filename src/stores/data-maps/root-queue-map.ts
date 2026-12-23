import type { DataMap } from "@agboss/core";
import {
  collection,
  None,
  Owner,
  Payload,
  PayloadTombstone,
  Root,
  Tenant,
  Thread,
} from "./builders.js";

/**
 * The root executions' queue (`RootExecutionQueueRepository`, agbossjs/agboss#1614). A row with a business key is
 * tombstoned (`payload` nulled, `erased` raised, the key kept until `idempotency_expires_at` so a replay is refused rather
 * than served); a row without one is deleted outright — the repository's `eraseData` does both.
 */
export const ROOT_EXECUTION_QUEUE_DATA_MAP: DataMap = {
  collections: {
    agboss_root_execution_queue: collection(
      PayloadTombstone,
      {
        [Tenant]: "tenant_id",
        [Root]: "execution_id",
        [Owner]: "owner_id",
        [Thread]: "thread_id",
      },
      {
        [Payload]: "payload",
        [None]:
          "tenant_id, execution_id, thread_id, owner_id, workflow, start_name, status, tenant_weight, queued_at, instance_id, claimed_at, ended_at, build_id, snapshot_hash, build_sequence, idempotency_key_digest, fingerprint, idempotency_expires_at, schedule_slot_key, target_build_id, target_profile, experiment_id, variant_id, is_shadow_dry_run, erased, payload_codec",
      },
    ),
  },
};
