import { Clock, Injectable, type PauseCancellation, type PauseRecord } from "@agboss/core";
import type {
  PauseAnswer,
  PauseExpiry,
  PauseNoticeFacts,
  PauseNoticeKind,
  PauseReassignmentChange,
  PauseRecipients,
  PauseSeen,
  PauseTimeoutChange,
  PauseUntakenResolution,
} from "@agboss/core/stores";
import { MySqlConnection } from "../connection/mysql-connection.js";
import { PauseChanges } from "./paused/pause-changes.js";
import { reassigned } from "./paused/pause-reassign.js";
import { PauseTimerChanges } from "./paused/pause-timer-changes.js";
import { MySqlPausePollRepository } from "./mysql-pause-polls.repository.js";
import type { DataMap } from "@agboss/core";
import { PAUSED_EXECUTION_DATA_MAP } from "./data-maps/pause-maps.js";
import { erasingOn } from "./erasure/erase-by-map.js";
import { anonymising, bindingKeyring, openingPauses } from "./actors/actor-members.js";
import { PAUSES_ACTORS, NOTICES_ACTORS, PAUSED_RUNS_ACTORS } from "./actors/actor-tables.js";

/**
 * `PausedExecutionRepository` on MySQL, contract v2 (#265, #267 S35, #482, agbossjs/agboss#936):
 * one row per thread of a tenant — the paused run and the versions it paused under — one row per
 * pause, the record as its JSON text with its status, resolution time, deadline, reminder, target, channel and
 * external reference as columns the store writes from the record, and one row per pause and receiver for its
 * notices. Every transition of a pending pause is one transaction — the pause row-locked and read, the core's rule
 * planned over it, then written over the status it was read at (a compare-and-set that stays even under the lock)
 * — of two resumes on two instances exactly one records its decision, and none at or after the deadline — with the
 * notices it writes: a notice is never without its change nor a change without its notice. Delivery claims a
 * mailbox with `FOR UPDATE SKIP LOCKED`, so two instances never claim one. With the checkpoint saver a pause made
 * on one instance is resumed on any. On the application's `@DatabaseStorage({ driver: MySqlDriver({ url }) })`.
 */
@Injectable({ deps: [MySqlConnection, Clock], effect: "writes-db" })
export class MySqlPausedExecutionRepository extends MySqlPausePollRepository {
  /** What the store keeps of a person (agbossjs/agboss#1470, ADR-0037). */
  static readonly dataMap: DataMap = PAUSED_EXECUTION_DATA_MAP;

  /** Executes the data map's erasure for the scope (agbossjs/agboss#1471, ADR-0037). */
  readonly eraseData = erasingOn(() => this.connection.pool, PAUSED_EXECUTION_DATA_MAP);

  /** The key the write guard works under (agbossjs/agboss#1471). */
  readonly bindActorKeyring = bindingKeyring(() => this.connection);

  /** Replaces the actor in the pauses, their mailboxes and the paused runs, found by the `actor_ids` index. */
  readonly anonymiseActor = anonymising(
    () => this.connection,
    [PAUSES_ACTORS, NOTICES_ACTORS, PAUSED_RUNS_ACTORS],
  );

  /** The pending pauses assigned to an actor, and whether it is their one assignee. */
  readonly openPausesOf = openingPauses(() => this.connection);

  markSentByTenantIdAndPauseId(
    tenantId: string,
    pauseId: string,
    recipients: PauseRecipients,
    externalRef?: string,
    nextPollAt?: Date,
  ): Promise<boolean> {
    return new PauseTimerChanges(this.connection.pool).markSent(
      tenantId,
      pauseId,
      recipients,
      externalRef,
      nextPollAt,
    );
  }

  resolveByTenantIdAndPauseId(
    tenantId: string,
    pauseId: string,
    answer: PauseAnswer,
    at: Date,
    recipients: PauseRecipients,
    seen?: PauseSeen,
  ): Promise<PauseRecord | undefined> {
    return new PauseChanges(this.connection.pool).resolve(
      tenantId,
      pauseId,
      answer,
      at,
      recipients,
      seen,
    );
  }

  decideByTenantIdAndPauseId(
    tenantId: string,
    pauseId: string,
    answer: PauseAnswer,
    at: Date,
    seen: PauseSeen,
  ): Promise<boolean> {
    return new PauseChanges(this.connection.pool).decide(tenantId, pauseId, answer, at, seen);
  }

  cancelByTenantIdAndPauseId(
    tenantId: string,
    pauseId: string,
    resolution: PauseCancellation,
    at: Date,
    recipients: PauseRecipients,
  ): Promise<PauseRecord | undefined> {
    return new PauseChanges(this.connection.pool).cancel(
      tenantId,
      pauseId,
      resolution,
      at,
      recipients,
    );
  }

  expireByTenantIdAndPauseId(
    tenantId: string,
    pauseId: string,
    expiry: PauseExpiry,
    at: Date,
    recipients: PauseRecipients,
  ): Promise<PauseRecord | undefined> {
    return new PauseChanges(this.connection.pool).expire(tenantId, pauseId, expiry, at, recipients);
  }

  closeUntakenByTenantIdAndPauseId(
    tenantId: string,
    pauseId: string,
    resolution: PauseUntakenResolution,
    at: Date,
    recipients: PauseRecipients,
  ): Promise<PauseRecord | undefined> {
    return new PauseChanges(this.connection.pool).closeUntaken(
      tenantId,
      pauseId,
      resolution,
      at,
      recipients,
    );
  }

  reassignByTenantIdAndPauseId(
    tenantId: string,
    pauseId: string,
    replacement: PauseReassignmentChange,
    at: Date,
    recipients: PauseRecipients,
  ): Promise<PauseRecord | undefined> {
    return reassigned(this.connection.pool, { tenantId, pauseId }, replacement, at, recipients);
  }

  changeTimeoutByTenantIdAndPauseId(
    tenantId: string,
    pauseId: string,
    change: PauseTimeoutChange,
    at: Date,
    recipients: PauseRecipients,
  ): Promise<PauseRecord | undefined> {
    return new PauseTimerChanges(this.connection.pool).changeTimeout(
      tenantId,
      pauseId,
      change,
      at,
      recipients,
    );
  }

  remindByTenantIdAndPauseId(
    tenantId: string,
    pauseId: string,
    at: Date,
    recipients: PauseRecipients,
  ): Promise<boolean> {
    return new PauseTimerChanges(this.connection.pool).remind(tenantId, pauseId, at, recipients);
  }

  noticeOnceByTenantIdAndPauseId(
    tenantId: string,
    pauseId: string,
    kind: PauseNoticeKind,
    facts: PauseNoticeFacts,
    at: Date,
    recipients: PauseRecipients,
  ): Promise<boolean> {
    return new PauseTimerChanges(this.connection.pool).noticeOnce(
      tenantId,
      pauseId,
      kind,
      facts,
      at,
      recipients,
    );
  }
}
