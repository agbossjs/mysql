import type { PauseActor, PauseRecord } from "@agboss/core";
import {
  holdShiftChange,
  type HoldShift,
  type PauseAnswer,
  type PauseRecipients,
  type PauseScanAfter,
  type PollSchedule,
} from "@agboss/core/stores";
import { PausePollChanges } from "./paused/pause-poll-changes.js";
import { assertScanLimit, PauseScans } from "./paused/pause-scans.js";
import { transitioned } from "./paused/pause-transition.js";
import { MySqlPauseQueryRepository } from "./mysql-pause-queries.repository.js";

/**
 * The poll of a pause's channel and the shift of its deadlines at a hold's lift on MySQL
 * (agbossjs/agboss#1492, #1458): each change one row-locked compare-and-set over the core's rule
 * (`paused/pause-poll-changes.ts`, `transitioned`); the due scan a keyset on the pending polls' index.
 */
export abstract class MySqlPausePollRepository extends MySqlPauseQueryRepository {
  /**
   * The open pause's deadlines moved later at a framework hold's lift (agbossjs/agboss#1458), once per
   * hold epoch: the core's rule over the pause row-locked and read, written over its status with the
   * epoch it records (`shiftedHoldEpoch`) — a lift retried after a crash finds it recorded and
   * changes nothing. No notice.
   */
  shiftForHoldByTenantIdAndPauseId(
    tenantId: string,
    pauseId: string,
    shift: HoldShift,
  ): Promise<PauseRecord | undefined> {
    return transitioned(this.connection.pool, { tenantId, pauseId }, (pause) =>
      holdShiftChange(pause, shift),
    );
  }

  async findDuePolls(
    at: Date,
    limit: number,
    after?: PauseScanAfter,
  ): Promise<readonly PauseRecord[]> {
    assertScanLimit(limit);
    return new PauseScans(this.connection.pool).duePolls(at, limit, after);
  }

  claimPoll(
    tenantId: string,
    pauseId: string,
    now: Date,
    claimUntil: Date,
    claimToken: string,
  ): Promise<PauseRecord | undefined> {
    return new PausePollChanges(this.connection.pool).claim(
      tenantId,
      pauseId,
      now,
      claimUntil,
      claimToken,
    );
  }

  reschedulePoll(
    tenantId: string,
    pauseId: string,
    claimToken: string,
    schedule: PollSchedule,
  ): Promise<boolean> {
    return new PausePollChanges(this.connection.pool).reschedule(
      tenantId,
      pauseId,
      claimToken,
      schedule,
    );
  }

  releasePoll(tenantId: string, pauseId: string, claimToken: string): Promise<boolean> {
    return new PausePollChanges(this.connection.pool).release(tenantId, pauseId, claimToken);
  }

  resolveOnPollByTenantIdAndPauseId(
    tenantId: string,
    pauseId: string,
    answer: PauseAnswer,
    at: Date,
    recipients: PauseRecipients,
    claimToken: string,
    actor?: PauseActor,
  ): Promise<PauseRecord | undefined> {
    return new PausePollChanges(this.connection.pool).resolve(
      { tenantId, pauseId },
      answer,
      at,
      recipients,
      { claimToken, actor },
    );
  }
}
