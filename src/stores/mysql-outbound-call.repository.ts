import { Injectable, StoreClock, type DataMap } from "@agboss/core";
import {
  OutboundCallRepository,
  OutboundCallStatus,
  pendingOutboundCallOf,
  type EffectKey,
  type OutboundCallClaim,
  type OutboundCallFailure,
  type OutboundCallIntent,
  type OutboundCallLease,
  type OutboundCallLeaseState,
  type OutboundCallRecord,
  type OutboundCallState,
  type OutboundCallStatusQuery,
  type Page,
  type StoreDescriptor,
} from "@agboss/core/stores";
import { z } from "zod";
import { MySqlConnection } from "../connection/mysql-connection.js";
import { changesOf, firstRowOf, rowsOf, type Queryable } from "../connection/query.js";
import { checkCancel, checkNotErased } from "./cancel-fence.js";
import { insertedUnlessDuplicate } from "./duplicate.js";
import { checkFence } from "./fence.js";
import { assertKeyAtEntry } from "./key-entry.js";
import { callsPageOf } from "./mysql-outbound-call-pages.js";
import { leaseStateIn } from "./outbound-calls/lease-state.js";
import { foundRowOf } from "./outbound-calls/outbound-call-lookup.js";
import { removedExpiredCalls } from "./outbound-calls/outbound-call-retention.js";
import {
  callRecordOf,
  changedRecordOf,
  saveValuesOf,
  SAVE,
  storedJsonOf,
  whereOf,
  type AsRead,
  type ChangeAt,
} from "./outbound-calls/outbound-call-rows.js";
import { storeNowOf } from "./store-time.js";
import { OUTBOUND_CALL_DATA_MAP } from "./data-maps/service-maps.js";
import { erasingOn } from "./erasure/erase-by-map.js";

/**
 * The lock of the row a move changes: read `FOR UPDATE` by its key, so the row's status, attempt and
 * attempt owner are compared and written under one lock — the compare-and-set also for one business
 * key moved under two leases that no lease lock serializes. A constant of its own, so the mutation
 * shard drops it.
 */
const ROW_LOCK = "FOR UPDATE";

/**
 * The row's state a move requires (`?` status, attempt or none, attempt owner), the erased ones
 * never moved: a clause of its own, so the mutation shard drops it.
 */
const AS_READ = `AND status = ? AND (? IS NULL OR attempt = ?) AND attempt_owner = ? AND erased = 0`;

const MovedRow = z.object({ id: z.string(), record: z.string() });

/**
 * `OutboundCallRepository` on MySQL (agbossjs/agboss#505, #508, agbossjs/mysql#2): one row per intent
 * in `agboss_outbound_calls`, beside `agboss_execution_leases` and the scopes' marks of the fenced
 * effects. Every fenced method is one transaction at `READ COMMITTED`, in the global lock order: the
 * key's name, its lease row `SELECT … FOR UPDATE` (held at its token, not released, not expired —
 * else `ExecutionFencedError`), the scope's mark raised, the tree's fence row `FOR SHARE`, then the
 * call's own row. `saveIfAbsent` is a plain `INSERT` on the unique keys of the key's identity (by
 * step, or by tenant, name and business key): of two savers exactly one inserts, the other meets the
 * duplicate key. Every move locks the row `FOR UPDATE` by its key and status, attempt and attempt
 * owner as the caller read them, then writes it by its id: a compare-and-set that is atomic, also for
 * one business key moved under two leases that no lease lock serializes. `leaseStateOf` locks the
 * lease row and closes an expired one in the same transaction. Listed with
 * `MySqlExecutionLeaseRepository`, whose leases it reads.
 */
@Injectable({ deps: [MySqlConnection, StoreClock], effect: "writes-db" })
export class MySqlOutboundCallRepository extends OutboundCallRepository {
  /** What the store keeps of a person (agbossjs/agboss#1470, ADR-0037). */
  static readonly dataMap: DataMap = OUTBOUND_CALL_DATA_MAP;

  /** Executes the data map's erasure for the scope (agbossjs/agboss#1471, ADR-0037). */
  readonly eraseData = erasingOn(() => this.connection.pool, OUTBOUND_CALL_DATA_MAP);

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

  findByKey(key: EffectKey): Promise<OutboundCallRecord | undefined> {
    return this.#fenced(key, {}, async (client, now) => {
      const row = await foundRowOf(client, key);
      return row === undefined ? undefined : { ...callRecordOf(row), readAt: now.toISOString() };
    });
  }

  saveIfAbsent(key: EffectKey, intent: OutboundCallIntent): Promise<boolean> {
    // a new intent is a new send (agbossjs/agboss#909): refused after the tree's cancel
    return this.#fenced(key, { isSend: true }, (client, now) => {
      const startedAt = now.toISOString();
      const record = {
        ...pendingOutboundCallOf(key, intent, this.clock.now()),
        attemptStartedAt: startedAt,
        firstAttemptStartedAt: startedAt,
      };
      return insertedUnlessDuplicate(
        client,
        SAVE,
        saveValuesOf(key, record, intent.rootExecutionId),
      );
    });
  }

  markPending(
    key: EffectKey,
    expected: OutboundCallState,
    claim: OutboundCallClaim,
  ): Promise<boolean> {
    const status = OutboundCallStatus.Pending;
    const claimed: ChangeAt = (now) => ({
      status,
      ...claim,
      fields: { status, ...claim, attemptStartedAt: now.toISOString() },
    });
    return this.#moved(key, expected, claimed, { isSend: true });
  }

  markCompleted(
    key: EffectKey,
    attemptOwner: string,
    result: string,
    expiresAt: Date | null,
  ): Promise<boolean> {
    const status = OutboundCallStatus.Completed;
    const endedAt = this.clock.now().toISOString();
    return this.#moved(
      key,
      { status: OutboundCallStatus.Pending, attemptOwner },
      () => ({ status, expiresAt, fields: { status, result, endedAt } }),
      { isPayload: true },
    );
  }

  markFailed(
    key: EffectKey,
    attemptOwner: string,
    failure: OutboundCallFailure,
    expiresAt: Date | null,
  ): Promise<boolean> {
    const status = OutboundCallStatus.Failed;
    const endedAt = this.clock.now().toISOString();
    const { name, code, message } = failure;
    return this.#moved(
      key,
      { status: OutboundCallStatus.Pending, attemptOwner },
      () => ({ status, expiresAt, fields: { status, failure: { name, code, message }, endedAt } }),
      { isPayload: true },
    );
  }

  async findAllByTenantIdAndRootExecutionId(
    tenantId: string,
    rootExecutionId: string,
  ): Promise<readonly OutboundCallRecord[]> {
    const rows = await rowsOf(
      this.connection.pool,
      "SELECT record FROM agboss_outbound_calls WHERE tenant_id = ? AND root_execution_id = ? ORDER BY id",
      [tenantId, rootExecutionId],
    );
    return rows.map(callRecordOf);
  }

  /** A page of a tenant's calls in `status` (agbossjs/agboss#825): keyset on the auto-increment `id`. */
  findAllByTenantIdAndStatus(query: OutboundCallStatusQuery): Promise<Page<OutboundCallRecord>> {
    return callsPageOf(this.connection.pool, query);
  }

  /**
   * Removes the ended calls whose `expires_at` has come (`<= now`); a call with none (`Ttl.Forever`,
   * or still pending) is never removed. How many went.
   */
  deleteExpired(now: Date): Promise<number> {
    // each call by its id, its expiry read again on the locked row (`outbound-call-retention.ts`, agbossjs/mysql#4)
    return this.connection.pool.inLongTransaction((session) =>
      removedExpiredCalls(session, now.getTime()),
    );
  }

  leaseStateOf(lease: OutboundCallLease): Promise<OutboundCallLeaseState> {
    return this.connection.pool.inTransaction((session) =>
      leaseStateIn(session, lease, storeNowOf(this.clock)),
    );
  }

  /**
   * The compare-and-set of `key`'s row, fenced: `changeAt(now)` — `now` the store's time the fence
   * decided by — written under the key's lease and token only while the row is still `from`. The row
   * is locked by its key and state, its record rewritten, then updated by its id; `true` when it
   * changed the row.
   */
  #moved(
    key: EffectKey,
    from: AsRead,
    changeAt: ChangeAt,
    kind: { readonly isSend?: boolean; readonly isPayload?: boolean } = {},
  ): Promise<boolean> {
    return this.#fenced(key, kind, async (client, now) => {
      const change = changeAt(now);
      const fields = { ...change.fields, token: key.token, leaseExecutionId: key.leaseExecutionId };
      const [where, values] = whereOf(key);
      const found = await firstRowOf(
        client,
        `SELECT CAST(id AS CHAR) AS id, record FROM agboss_outbound_calls
         WHERE ${where} ${AS_READ} ${ROW_LOCK}`,
        [...values, from.status, from.attempt ?? null, from.attempt ?? null, from.attemptOwner],
      );
      if (found === undefined) return false;
      const row = MovedRow.parse(found);
      const record = changedRecordOf(callRecordOf(row), fields);
      // the row was found locked by its key and state above: its update by id always counts it
      await changesOf(
        client,
        `UPDATE agboss_outbound_calls SET record = ?, status = ?, attempt = COALESCE(?, attempt),
           attempt_owner = COALESCE(?, attempt_owner), expires_at = ?
         WHERE id = CAST(? AS UNSIGNED)`,
        [
          storedJsonOf(record),
          change.status,
          change.attempt ?? null,
          change.attemptOwner ?? null,
          change.expiresAt?.getTime() ?? null,
          row.id,
        ],
      );
      return true;
    });
  }

  /**
   * `work` after the fencing checks (the lease row locked, the mark raised) and, for a method that
   * starts a send (`isSend`), the tree's cancel (agbossjs/agboss#909), in one transaction.
   */
  async #fenced<TValue>(
    key: EffectKey,
    kind: { readonly isSend?: boolean; readonly isPayload?: boolean },
    work: (client: Queryable, now: Date) => Promise<TValue>,
  ): Promise<TValue> {
    assertKeyAtEntry(key);
    return this.connection.pool.inTransaction(async (session) => {
      const now = await checkFence(session, key, storeNowOf(this.clock));
      if (kind.isSend === true) await checkCancel(session, key);
      else if (kind.isPayload === true) await checkNotErased(session, key);
      return work(session, now);
    });
  }
}
