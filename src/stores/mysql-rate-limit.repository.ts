import { randomUUID } from "node:crypto";
import {
  ApplicationContext,
  Clock,
  Injectable,
  RateLimitRepository,
  type RateLimitLease,
} from "@agboss/core";
import type { Milliseconds } from "@agboss/core/units";
import { z } from "zod";
import { MySqlConnection } from "../connection/mysql-connection.js";
import { changesOf, firstRowOf } from "../connection/query.js";
import {
  countInBucket,
  forgetBefore,
  lockKey,
  OF_SLOT,
  PAUSE,
  RENEW_SLOT,
  tookSlot,
  windowTotal,
} from "./rate-limits/rate-limit-statements.js";
import { Whole } from "./rows.js";
import type { DataMap } from "@agboss/core";
import { RATE_LIMIT_DATA_MAP } from "./data-maps/service-maps.js";

const PauseRow = z.object({ paused_until: Whole });

/**
 * `RateLimitRepository` on MySQL (agbossjs/agboss#483): a provider's `maxConcurrentCalls`,
 * per-minute windows, 429 pause and circuit breaker shared by every instance of the application.
 *
 * - **Slots** are rows with a lease. `acquire` is one transaction: the key's row taken by an
 *   upsert that changes nothing (made first when new; it takes the row's exclusive lock either
 *   way), then the key's expired slots swept and the new one inserted under the count of the valid
 *   ones — so two instances never hold more than `maxSlots` together. `renew` extends only a slot
 *   still valid (`expires_at > now`); `release` deletes it. Both are one statement.
 * - **Windows** are counted in buckets of one `Clock` millisecond. `addToWindow` locks the key's
 *   row as `acquire` does, forgets the buckets that left the window, sums the rest and adds to the
 *   bucket of now only when the limit allows; a plain read (`amount` 0, no limit) is one `SELECT`
 *   of the window, without the lock.
 * - **Pauses** (a 429, an open breaker) are rows; `pauseUntil` keeps the later one (`GREATEST`).
 *
 * Times are the framework `Clock`'s, passed as epoch ms parameters. `READ COMMITTED` throughout.
 * Listed in `@Application({ providers })` with a `MySqlDriver` database.
 */
@Injectable({ deps: [MySqlConnection, Clock, ApplicationContext], effect: "writes-db" })
export class MySqlRateLimitRepository extends RateLimitRepository {
  /** What the store keeps of a person (agbossjs/agboss#1470, ADR-0037). */
  static readonly dataMap: DataMap = RATE_LIMIT_DATA_MAP;

  constructor(
    private readonly connection: MySqlConnection,
    private readonly clock: Clock,
    private readonly applicationContext: ApplicationContext,
  ) {
    super();
  }

  ping(): Promise<void> {
    return this.connection.ping();
  }

  acquire(key: string, maxSlots: number, lease: Milliseconds): Promise<RateLimitLease | undefined> {
    const now = this.clock.now().getTime();
    const slot: RateLimitLease = {
      key,
      slotId: randomUUID(),
      holderInstanceId: this.applicationContext.instanceId,
      expiresAt: new Date(now + lease),
    };
    return this.connection.pool.inTransaction(async (client) => {
      await lockKey(client, key);
      const taken = await tookSlot(
        client,
        { ...slot, expiresAt: slot.expiresAt.getTime() },
        maxSlots,
        now,
      );
      return taken ? slot : undefined;
    });
  }

  async renew(rateLimitLease: RateLimitLease, lease: Milliseconds): Promise<boolean> {
    const now = this.clock.now().getTime();
    const renewed = await changesOf(this.connection.pool, RENEW_SLOT, [
      now + lease,
      rateLimitLease.slotId,
      now,
    ]);
    return renewed === 1;
  }

  async release(rateLimitLease: RateLimitLease): Promise<void> {
    await changesOf(this.connection.pool, `DELETE FROM agboss_rate_limit_slots ${OF_SLOT}`, [
      rateLimitLease.slotId,
    ]);
  }

  addToWindow(
    key: string,
    amount: number,
    window: Milliseconds,
    limit?: number,
  ): Promise<number | undefined> {
    const now = this.clock.now().getTime();
    const since = now - window;
    if (amount === 0 && limit === undefined) return windowTotal(this.connection.pool, key, since);
    return this.connection.pool.inTransaction(async (client) => {
      await lockKey(client, key);
      await forgetBefore(client, key, since);
      const total = (await windowTotal(client, key, since)) + amount;
      // no limit: any total is counted
      if (total > (limit ?? Number.POSITIVE_INFINITY)) return undefined;
      if (amount !== 0) await countInBucket(client, key, now, amount);
      return total;
    });
  }

  async clearWindow(key: string): Promise<void> {
    await changesOf(
      this.connection.pool,
      "DELETE FROM agboss_rate_limit_window_buckets WHERE window_key = ?",
      [key],
    );
  }

  async pauseUntil(key: string, until: Date): Promise<void> {
    await changesOf(this.connection.pool, PAUSE, [key, until.getTime()]);
  }

  async pausedUntil(key: string): Promise<Date | undefined> {
    const row = await firstRowOf(
      this.connection.pool,
      "SELECT paused_until FROM agboss_rate_limit_pauses WHERE pause_key = ?",
      [key],
    );
    if (row === undefined) return undefined;
    const until = PauseRow.parse(row).paused_until;
    return until > this.clock.now().getTime() ? new Date(until) : undefined;
  }
}
