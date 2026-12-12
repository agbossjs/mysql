import {
  FencedEffectRepository,
  IdempotencyRunStatus,
  Injectable,
  StoreClock,
  type FencedEffectWork,
  type IdempotencyRunOutcome,
  type StoreDescriptor,
} from "@agboss/core";
import type { EffectKey } from "@agboss/core/stores";
import { withAmbientTransaction } from "../connection/ambient.js";
import { MySqlConnection } from "../connection/mysql-connection.js";
import { changesOf, type Queryable } from "../connection/query.js";
import { checkCancel } from "./cancel-fence.js";
import { checkFence } from "./fence.js";
import { insertRowOf, replayOf, storedRowOf } from "./fenced-effects/effect-rows.js";
import { assertKeyAtEntry } from "./key-entry.js";
import { storeNowOf } from "./store-time.js";
import type { DataMap } from "@agboss/core";
import { FENCED_EFFECT_DATA_MAP } from "./data-maps/service-maps.js";
import { erasingOn } from "./erasure/erase-by-map.js";

/** The tables a retention empties of what expired, the marks last (a scope's mark keeps its keys' latest expiry). */
const EXPIRING = [
  "agboss_fenced_effect_results",
  "agboss_fenced_effect_business_results",
  "agboss_fenced_effect_marks",
] as const;

/** A business key's lock row whose key has no result any more. */
const ORPHAN_LOCKS = `DELETE FROM agboss_fenced_effect_business_locks WHERE NOT EXISTS (
    SELECT 1 FROM agboss_fenced_effect_business_results r WHERE r.tenant_id = agboss_fenced_effect_business_locks.tenant_id
      AND r.name = agboss_fenced_effect_business_locks.name AND r.business_key = agboss_fenced_effect_business_locks.business_key)`;

/**
 * `FencedEffectRepository` on MySQL (#500, #482, agbossjs/mysql#2): each scope's mark and each
 * effect's result beside `agboss_execution_leases`. One transaction at `READ COMMITTED` per call, in
 * the order of #500 and the global lock order: the key's name, its lease row `SELECT … FOR UPDATE`
 * (held by its token, not released, not expired — else `ExecutionError.Fenced`), the scope's mark
 * raised to the token (a higher one refuses it before any key is read), a business key's lock row,
 * the key (found → `Replayed`), the tree's fence row `FOR SHARE` (an erased, paused, stopped or
 * cancelled tree refuses a new effect), then the awaited work and its result, the lease checked again
 * before the row is written. The lease row's lock serializes two instances on one tree's effects (one
 * `Ran`, the other `Replayed`); a business key's lock row serializes its writers across trees —
 * another fingerprint is `BusinessKeyConflictError`, a replay from another step names it
 * (`replayedFrom`). The work runs on the transaction's own connection (`requireTransaction()`), so
 * its business rows commit or roll back with the result, and a pool of one never deadlocks. Listed
 * with `MySqlExecutionLeaseRepository`, whose leases it reads.
 */
@Injectable({ deps: [MySqlConnection, StoreClock], effect: "writes-db" })
export class MySqlFencedEffectRepository extends FencedEffectRepository {
  /** What the store keeps of a person (agbossjs/agboss#1470, ADR-0037). */
  static readonly dataMap: DataMap = FENCED_EFFECT_DATA_MAP;

  /** Executes the data map's erasure for the scope (agbossjs/agboss#1471, ADR-0037). */
  readonly eraseData = erasingOn(() => this.connection.pool, FENCED_EFFECT_DATA_MAP);

  /** One transactional backend with the other MySQL stores (agbossjs/agboss#526). */
  static override readonly store: StoreDescriptor = { backend: "mysql" };

  constructor(
    private readonly connection: MySqlConnection,
    private readonly clock: StoreClock,
  ) {
    super();
  }

  ping(): Promise<void> {
    return this.connection.ping();
  }

  protected async runInTransaction<TResult>(
    key: EffectKey,
    work: FencedEffectWork<TResult>,
  ): Promise<IdempotencyRunOutcome<TResult>> {
    // the key's name, business key and fingerprint decision (agbossjs/agboss#508, #538, #825)
    // Stryker disable next-line CallExpression: the core's runOnce checks the key the same way before it calls this; kept for a subclass that calls runInTransaction itself
    assertKeyAtEntry(key);
    return this.connection.pool.inTransaction((session) =>
      // the work writes through `connection.requireTransaction()` — this transaction (#1317c)
      withAmbientTransaction(this.connection, session, () => this.#effect(session, key, work)),
    );
  }

  /**
   * Removes the results and marks whose `expires_at` has come (`<= now`); a row with none
   * (`Ttl.Forever`) is never removed. A scope's mark keeps the latest expiry of its keys. The lock
   * rows of business keys left with no result go too. How many results and marks went.
   */
  async deleteExpired(now: Date): Promise<number> {
    return this.connection.pool.inLongTransaction(async (session) => {
      let removed = 0;
      for (const table of EXPIRING)
        removed += await changesOf(
          session,
          `DELETE FROM ${table} WHERE expires_at IS NOT NULL AND expires_at <= ?`,
          [now.getTime()],
        );
      await changesOf(session, ORPHAN_LOCKS);
      return removed;
    });
  }

  async #effect<TResult>(
    client: Queryable,
    key: EffectKey,
    work: FencedEffectWork<TResult>,
  ): Promise<IdempotencyRunOutcome<TResult>> {
    const now = this.clock.now().getTime();
    await checkFence(client, key, storeNowOf(this.clock));
    const stored = await storedRowOf(client, key);
    if (stored !== undefined) return replayOf(key, stored);
    // agbossjs/agboss#909: no stored result — a new effect after a durable cancel is refused
    await checkCancel(client, key);
    const text = this.storedResultOf(key, await work());
    // the lease's time runs on while the work does: checked again before the row is written
    await checkFence(client, key, storeNowOf(this.clock));
    await insertRowOf(client, key, now, text);
    return {
      status: IdempotencyRunStatus.Ran,
      // the result as a replay gives it: its JSON parsed
      result: JSON.parse(text) as TResult,
      token: key.token,
    };
  }
}
