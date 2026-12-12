import { RandomIdGenerator, StoreClock, StoreTimeSource } from "@agboss/core";
import { VirtualClock } from "@agboss/core/testing";
import type { MySqlConnection } from "../../src/connection/mysql-connection.js";
import { MySqlExecutionLeaseRepository } from "../../src/stores/mysql-execution-lease.repository.js";
import { MySqlExecutionRecordRepository } from "../../src/stores/mysql-execution-record.repository.js";
import { MySqlFencedEffectRepository } from "../../src/stores/mysql-fenced-effect.repository.js";
import { MySqlOutboundCallRepository } from "../../src/stores/mysql-outbound-call.repository.js";
import { TestApplicationContext } from "./application-context.js";
import type { TestDatabase } from "./database.js";
import { connectionTo } from "./history-stores.js";

/**
 * One application instance's lease, record, effect and call stores on the test database, by a test's
 * clock (`StoreTimeSource.Test`): the clock moves, the stores' lease times follow it.
 */
export interface MarkStores {
  readonly clock: VirtualClock;
  readonly connection: MySqlConnection;
  readonly leases: MySqlExecutionLeaseRepository;
  readonly records: MySqlExecutionRecordRepository;
  readonly effects: MySqlFencedEffectRepository;
  readonly calls: MySqlOutboundCallRepository;
}

export function marksOn(
  database: TestDatabase,
  instanceId = "instance-1",
  clock: VirtualClock = new VirtualClock(),
): MarkStores {
  const connection = connectionTo(database.url(), database.prefix);
  const store = new StoreClock(StoreTimeSource.Test, clock);
  const context = new TestApplicationContext(instanceId);
  return {
    clock,
    connection,
    leases: new MySqlExecutionLeaseRepository(connection, store, context),
    records: new MySqlExecutionRecordRepository(
      connection,
      clock,
      context,
      new RandomIdGenerator(),
    ),
    effects: new MySqlFencedEffectRepository(connection, store),
    calls: new MySqlOutboundCallRepository(connection, store),
  };
}
