import type { PauseRecord } from "@agboss/core";
import type { PauseFilter, PausePage, PauseScanAfter } from "@agboss/core/stores";
import { z } from "zod";
import type { MySqlPool } from "../../connection/pool.js";
import { rowsOf } from "../../connection/query.js";
import { assertInstants } from "./pause-instants.js";
import { recordOfRow } from "./pause-rows.js";

/**
 * The scans of `MySqlPausedExecutionRepository` (agbossjs/agboss#935, #910 rules 9, 10, 14): the deadline and
 * reminder looks on their indexes, the pages by `seq` — the `AUTO_INCREMENT` insertion sequence, never a reusable
 * id, so the cursor (its text) skips nothing when a removal comes between two pages, and a deleted maximum is not
 * given again — and the filters. The retention's look and delete are in `pause-retention.ts`.
 */

/** The largest page a scan returns. */
export const MAX_SCAN_LIMIT = 1000;

/** Throws unless `limit` is a whole number from 1 to 1000. */
export function assertScanLimit(limit: number): void {
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_SCAN_LIMIT)
    throw new RangeError(
      `a pause scan's limit is a whole number from 1 to ${String(MAX_SCAN_LIMIT)}, not ${String(limit)}`,
    );
}

/** Throws unless the filter names at least one status. */
export function assertPauseFilter(filter: PauseFilter): void {
  if (filter.statuses.length === 0) throw new TypeError("a pause filter names at least one status");
}

/** The insertion sequence a cursor continues after (text of digits); no cursor: from the start. */
export function seqOfCursor(cursor: string | undefined): string {
  // Stryker disable next-line StringLiteral: the text of no cursor is read as a number, and "" is 0 as "0" is
  if (cursor === undefined) return "0";
  if (!/^\d+$/.test(cursor) || !Number.isSafeInteger(Number(cursor)))
    throw new TypeError(`${JSON.stringify(cursor)} is not a pause page cursor`);
  return cursor;
}

const SequencedRow = z.object({ seq: z.union([z.number(), z.string()]), record: z.string() });

/** The page of the first `limit` of `rows` (read with one more); `next` only when more follow. */
export function pageOf(rows: readonly unknown[], limit: number): PausePage {
  const sequenced = rows.map((row) => SequencedRow.parse(row));
  const page = sequenced.slice(0, limit);
  const last = sequenced.length > limit ? page.at(-1) : undefined;
  return {
    pauses: page.map(recordOfRow),
    ...(last === undefined ? {} : { next: String(last.seq) }),
  };
}

/**
 * The keyset (agbossjs/agboss#1070): past the last pause of the page before, in the scan's order
 * `(column, tenant, pause)`. Written out (MySQL's row comparison reads no index range) — the values, in the
 * order of the placeholders, follow.
 */
const PAST = (column: string): string =>
  `AND (${column} > ? OR (${column} = ? AND (tenant_id > ? OR (tenant_id = ? AND pause_id > ?))))`;

/** The values of `PAST`'s placeholders for `after` and the time it names. */
const pastValues = (after: PauseScanAfter, time: number): readonly unknown[] => [
  time,
  time,
  after.tenantId,
  after.tenantId,
  after.pauseId,
];

export class PauseScans {
  constructor(private readonly pool: MySqlPool) {}

  /** `Pending` pauses with `column ≤ at`, by `(column, tenant, id)`, on the column's index. */
  async pendingDue(
    column: "expires_at" | "remind_at",
    at: Date,
    limit: number,
    after?: PauseScanAfter,
  ): Promise<readonly PauseRecord[]> {
    assertInstants("pause scan", { at, after: after?.at });
    const rows = await rowsOf(
      this.pool,
      `SELECT record FROM agboss_pauses WHERE status = 'pending' AND ${column} IS NOT NULL
         AND ${column} <= ? ${after === undefined ? "" : PAST(column)}
         ORDER BY ${column}, tenant_id, pause_id LIMIT ?`,
      [at.getTime(), ...(after === undefined ? [] : pastValues(after, after.at.getTime())), limit],
    );
    return rows.map(recordOfRow);
  }

  /**
   * The pending pauses whose channel's poll is due at `at` (agbossjs/agboss#1492): scheduled at or
   * before `at`, unclaimed or with its claim over, open (no deadline, or one after `at`: from its
   * deadline a pause is the expiry's alone), by `(next_poll_at, tenant, pause)` on the index
   * of the pending polls, past the keyset when given. `LIMIT`, never an offset.
   */
  async duePolls(at: Date, limit: number, after?: PauseScanAfter): Promise<readonly PauseRecord[]> {
    assertInstants("pause scan", { at, after: after?.at });
    const now = at.getTime();
    const rows = await rowsOf(
      this.pool,
      `SELECT record FROM agboss_pauses WHERE status = 'pending' AND next_poll_at IS NOT NULL
         AND next_poll_at <= ? AND (poll_claimed_until IS NULL OR poll_claimed_until <= ?)
         AND (expires_at IS NULL OR expires_at > ?) ${after === undefined ? "" : PAST("next_poll_at")}
         ORDER BY next_poll_at, tenant_id, pause_id LIMIT ?`,
      [now, now, now, ...(after === undefined ? [] : pastValues(after, after.at.getTime())), limit],
    );
    return rows.map(recordOfRow);
  }

  /**
   * The replacements of a reassignment still `Pending` and unsent, asked before `cutoff`, by
   * `(askedAt, tenant, pause)` with the keyset (agbossjs/agboss#946), on the index of the re-send look: the
   * columns `is_reassignment`, `is_sent` and `asked_at` mirror the record's `reassignedFrom`, `isSent` and `askedAt`.
   */
  async reassignedUnsentBefore(
    cutoff: Date,
    limit: number,
    after?: PauseScanAfter,
  ): Promise<readonly PauseRecord[]> {
    assertInstants("pause scan", { cutoff, after: after?.at });
    const rows = await rowsOf(
      this.pool,
      `SELECT record FROM agboss_pauses
       WHERE status = 'pending' AND is_reassignment = 1 AND is_sent = 0 AND asked_at < ?
         ${after === undefined ? "" : PAST("asked_at")}
       ORDER BY asked_at, tenant_id, pause_id LIMIT ?`,
      [
        cutoff.getTime(),
        ...(after === undefined ? [] : pastValues(after, after.at.getTime())),
        limit,
      ],
    );
    return rows.map(recordOfRow);
  }

  /** The open pauses (`Pending`, `Resolved`) after the cursor, on `agboss_pauses_by_status`. */
  async open(after: string, limit: number): Promise<PausePage> {
    const rows = await rowsOf(
      this.pool,
      `SELECT record, seq FROM agboss_pauses WHERE seq > ?
         AND status IN ('pending', 'resolved') ORDER BY seq LIMIT ?`,
      [Number(after), limit + 1],
    );
    return pageOf(rows, limit);
  }

  /** One tenant's pauses `filter` selects, after the cursor. */
  ofTenant(
    tenantId: string,
    filter: PauseFilter,
    after: string,
    limit: number,
  ): Promise<PausePage> {
    return this.#page(tenantId, filter, after, limit);
  }

  /** Every tenant's pauses `filter` selects, after the cursor (`app.listPauses({ allTenants: true })`). */
  ofAllTenants(filter: PauseFilter, after: string, limit: number): Promise<PausePage> {
    return this.#page(undefined, filter, after, limit);
  }

  /**
   * The page of the pauses `filter` selects — of `tenantId`, or (none given) of every tenant — by
   * `seq`. Only the conditions the filter names are in the statement, so each reads its own index:
   * the tenant's by `agboss_pauses_by_tenant`, an assignee by the multi-valued index on the record's
   * `assignees` (`MEMBER OF`: any member of a pool matches), an external reference, a channel and an id by theirs, a
   * status alone by `agboss_pauses_by_status`.
   */
  async #page(
    tenantId: string | undefined,
    filter: PauseFilter,
    after: string,
    limit: number,
  ): Promise<PausePage> {
    assertInstants("pause filter", { expiresBefore: filter.expiresBefore });
    const values: unknown[] = [Number(after)];
    const clauses = ["seq > ?"];
    const add = (clause: string, ...value: unknown[]): void => {
      values.push(...value);
      clauses.push(clause);
    };
    if (tenantId !== undefined) add("tenant_id = ?", tenantId);
    add(`status IN (${filter.statuses.map(() => "?").join(", ")})`, ...filter.statuses);
    if (filter.target !== undefined) add("target = ?", filter.target);
    if (filter.expiresBefore !== undefined)
      add("expires_at IS NOT NULL AND expires_at < ?", filter.expiresBefore.getTime());
    if (filter.channel !== undefined) add("channel = ?", filter.channel);
    if (filter.assignee !== undefined) add("? MEMBER OF (assignees)", filter.assignee);
    if (filter.externalRef !== undefined) add("external_ref = ?", filter.externalRef);
    // agbossjs/agboss#1520: a channel transport learns a pause's tenant from its id, on `agboss_pauses_by_pause_id`
    if (filter.pauseId !== undefined) add("pause_id = ?", filter.pauseId);
    values.push(limit + 1);
    const rows = await rowsOf(
      this.pool,
      `SELECT record, seq FROM agboss_pauses WHERE ${clauses.join(" AND ")} ORDER BY seq LIMIT ?`,
      values,
    );
    return pageOf(rows, limit);
  }
}
