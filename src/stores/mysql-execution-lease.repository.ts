import {
  ApplicationContext,
  Injectable,
  StoreClock,
  type ExecutionLease,
  type StoreDescriptor,
} from "@agboss/core";
import type { Milliseconds } from "@agboss/core/units";
import { MySqlConnection } from "../connection/mysql-connection.js";
import {
  closedLease,
  reclaimedLease,
  RELEASE,
  renewedLease,
  RETIRE,
  takenLease,
  yieldedLease,
} from "./leases/lease-takes.js";
import { MySqlSteerLeases } from "./mysql-steer-leases.repository.js";
import { storeNowOf } from "./store-time.js";
import type { DataMap } from "@agboss/core";
import { EXECUTION_LEASE_DATA_MAP } from "./data-maps/lease-maps.js";
import { erasingOn } from "./erasure/erase-by-map.js";

/**
 * `ExecutionLeaseRepository` on MySQL (#265, #482, agbossjs/mysql#2): one row per tree with its
 * latest lease. Every take, renewal, yield and reclaim is one transaction at `READ COMMITTED` that
 * locks the tree's lease row first (`SELECT … FOR UPDATE`), reads the store's time after the lock,
 * decides and writes — so of two instances exactly one takes a free lease, and a renewal racing a
 * takeover never wins it; `release` and `retire` are one `UPDATE` matching the holder and the token.
 * Times are the database's (agbossjs/agboss#533: `SYSDATE(3)` read after the row's lock; a test's
 * clock when one is injected), and every take and renewal answers the time the lease has left. The
 * marks, the framework hold, the cluster mirror, the erasure state and the pending steer are its
 * bases' (`MySqlLeaseMarks`, `MySqlErasureLeases`, `MySqlSteerLeases`). Listed in `@Application({ providers })` with
 * `MySqlConnection`; a lost connection rejects the call, and the core's holder hands the tree over.
 */
@Injectable({ deps: [MySqlConnection, StoreClock, ApplicationContext], effect: "writes-db" })
export class MySqlExecutionLeaseRepository extends MySqlSteerLeases {
  /** What the store keeps of a person (agbossjs/agboss#1470, ADR-0037). */
  static readonly dataMap: DataMap = EXECUTION_LEASE_DATA_MAP;

  /** Executes the data map's erasure for the scope (agbossjs/agboss#1471, ADR-0037). */
  readonly eraseData = erasingOn(() => this.connection.pool, EXECUTION_LEASE_DATA_MAP);

  /** One transactional backend with the other MySQL stores (agbossjs/agboss#526). */
  static override readonly store: StoreDescriptor = { backend: "mysql" };

  constructor(
    connection: MySqlConnection,
    clock: StoreClock,
    private readonly applicationContext: ApplicationContext,
  ) {
    super(connection, clock);
  }

  ping(): Promise<void> {
    return this.connection.ping();
  }

  acquire(
    tenantId: string,
    rootExecutionId: string,
    duration: Milliseconds,
  ): Promise<ExecutionLease | undefined> {
    const take = {
      ...{ tenantId, rootExecutionId, duration },
      holderInstanceId: this.applicationContext.instanceId,
      now: storeNowOf(this.clock),
    };
    return this.connection.pool.inTransaction((session) => takenLease(session, take));
  }

  renew(held: ExecutionLease, duration: Milliseconds): Promise<Milliseconds | undefined> {
    const write = { duration, now: storeNowOf(this.clock) };
    return this.connection.pool.inTransaction((session) => renewedLease(session, held, write));
  }

  async release(held: ExecutionLease): Promise<void> {
    await closedLease(this.connection.pool, RELEASE, held);
  }

  async retire(held: ExecutionLease): Promise<void> {
    await closedLease(this.connection.pool, RETIRE, held);
  }

  yield(held: ExecutionLease): Promise<Milliseconds | undefined> {
    const now = storeNowOf(this.clock);
    return this.connection.pool.inTransaction((session) => yieldedLease(session, held, now));
  }

  reclaim(held: ExecutionLease, duration: Milliseconds): Promise<ExecutionLease | undefined> {
    const write = { duration, now: storeNowOf(this.clock) };
    return this.connection.pool.inTransaction((session) => reclaimedLease(session, held, write));
  }
}
