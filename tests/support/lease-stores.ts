import { StoreClock, StoreTimeSource } from "@agboss/core";
import { MySqlConnection } from "../../src/connection/mysql-connection.js";
import { MySqlExecutionLeaseRepository } from "../../src/stores/mysql-execution-lease.repository.js";
import { MySqlFencedEffectRepository } from "../../src/stores/mysql-fenced-effect.repository.js";
import { TestApplicationContext } from "./application-context.js";
import type { TestDatabase } from "./database.js";

/** One application instance's lease and fenced-effect stores on the test database, by the database's time. */
export interface LeaseStores {
  readonly connection: MySqlConnection;
  readonly leases: MySqlExecutionLeaseRepository;
  readonly effects: MySqlFencedEffectRepository;
  close(): Promise<void>;
}

export function leaseStoresOn(
  database: TestDatabase,
  instanceId: string,
  poolSize = 8,
): LeaseStores {
  const connection = new MySqlConnection({
    url: database.url(),
    tablePrefix: database.prefix,
    poolSize,
  });
  const clock = new StoreClock(StoreTimeSource.Database);
  return {
    connection,
    leases: new MySqlExecutionLeaseRepository(
      connection,
      clock,
      new TestApplicationContext(instanceId),
    ),
    effects: new MySqlFencedEffectRepository(connection, clock),
    close: () => connection.onDestroy(),
  };
}
