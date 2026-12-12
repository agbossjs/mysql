import type { PauseRecord } from "@agboss/core";
import type {
  PauseFilter,
  PauseNoticeClaim,
  PauseNoticeCounts,
  PausePage,
  PauseScanAfter,
  SetAsideMailbox,
} from "@agboss/core/stores";
import type { Milliseconds } from "@agboss/core/units";
import * as mailboxes from "./paused/pause-delivery-rows.js";
import { claimDue, setAsideStale } from "./paused/pause-claims.js";
import { closedBefore, deleteClosedBefore } from "./paused/pause-retention.js";
import {
  assertPauseFilter,
  assertScanLimit,
  PauseScans,
  seqOfCursor,
} from "./paused/pause-scans.js";
import { MySqlPausedRunRepository } from "./mysql-paused-runs.repository.js";

/**
 * The second layer of `MySqlPausedExecutionRepository`: the scans, the retention's look and
 * delete, and the delivery of notices. A refused argument rejects the promise, never throws.
 */
export abstract class MySqlPauseQueryRepository extends MySqlPausedRunRepository {
  async findPendingByExpiresAtBefore(
    at: Date,
    limit: number,
    after?: PauseScanAfter,
  ): Promise<readonly PauseRecord[]> {
    assertScanLimit(limit);
    return new PauseScans(this.connection.pool).pendingDue("expires_at", at, limit, after);
  }

  async findPendingByRemindAtBefore(
    at: Date,
    limit: number,
    after?: PauseScanAfter,
  ): Promise<readonly PauseRecord[]> {
    assertScanLimit(limit);
    return new PauseScans(this.connection.pool).pendingDue("remind_at", at, limit, after);
  }

  async findOpenAfter(after: string | undefined, limit: number): Promise<PausePage> {
    assertScanLimit(limit);
    return new PauseScans(this.connection.pool).open(seqOfCursor(after), limit);
  }

  async findPageByTenantId(
    tenantId: string,
    filter: PauseFilter,
    limit: number,
    after?: string,
  ): Promise<PausePage> {
    assertScanLimit(limit);
    assertPauseFilter(filter);
    return new PauseScans(this.connection.pool).ofTenant(
      tenantId,
      filter,
      seqOfCursor(after),
      limit,
    );
  }

  async findPageOfAllTenants(
    filter: PauseFilter,
    limit: number,
    after?: string,
  ): Promise<PausePage> {
    assertScanLimit(limit);
    assertPauseFilter(filter);
    return new PauseScans(this.connection.pool).ofAllTenants(filter, seqOfCursor(after), limit);
  }

  async findClosedByResolvedAtBefore(
    cutoff: Date,
    limit: number,
    after?: string,
  ): Promise<PausePage> {
    assertScanLimit(limit);
    return closedBefore(this.connection.pool, cutoff, seqOfCursor(after), limit);
  }

  deleteByResolvedAtBefore(cutoff: Date): Promise<void> {
    return deleteClosedBefore(this.connection.pool, cutoff);
  }

  async findPendingUnsentReassignedBefore(
    cutoff: Date,
    limit: number,
    after?: PauseScanAfter,
  ): Promise<readonly PauseRecord[]> {
    assertScanLimit(limit);
    return new PauseScans(this.connection.pool).reassignedUnsentBefore(cutoff, limit, after);
  }

  async claimNoticesDue(
    at: Date,
    limit: number,
    claimFor: Milliseconds,
    recipients: readonly string[],
  ): Promise<readonly PauseNoticeClaim[]> {
    assertScanLimit(limit);
    return claimDue(this.connection.pool, at, limit, claimFor, recipients);
  }

  ackNotice(claim: PauseNoticeClaim, at: Date): Promise<PauseNoticeClaim | undefined> {
    return mailboxes.ackHead(this.connection.pool, claim, at);
  }

  renewNotice(
    claim: PauseNoticeClaim,
    at: Date,
    claimFor: Milliseconds,
  ): Promise<PauseNoticeClaim | undefined> {
    return mailboxes.renewHead(this.connection.pool, claim, at, claimFor);
  }

  retryNotice(claim: PauseNoticeClaim, nextAttemptAt: Date, problem: string): Promise<boolean> {
    return mailboxes.retryHead(this.connection.pool, claim, nextAttemptAt, problem);
  }

  setAsideNotices(claim: PauseNoticeClaim, _at: Date, problem: string): Promise<boolean> {
    return mailboxes.setAside(this.connection.pool, claim, problem);
  }

  async setAsideStaleNoticesBefore(
    writtenBefore: Date,
    at: Date,
    problem: string,
    limit: number,
  ): Promise<readonly SetAsideMailbox[]> {
    assertScanLimit(limit);
    return setAsideStale(this.connection.pool, writtenBefore, at, problem, limit);
  }

  countNotices(): Promise<PauseNoticeCounts> {
    return mailboxes.countNotices(this.connection.pool);
  }
}
