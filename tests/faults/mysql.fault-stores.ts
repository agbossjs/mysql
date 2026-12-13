import { secret } from "@agboss/core";
import { FaultStoreTime, type FaultStoreSet } from "@agboss/core/testing/faults";
import {
  MySqlA2ADirectMessageRepository,
  MySqlA2ATaskRepository,
  MySqlCheckpointSaver,
  MySqlChildExecutionQueueRepository,
  MySqlConnection,
  MySqlCostLedgerRepository,
  MySqlExecutionAuditLogRepository,
  MySqlExecutionHistoryRepository,
  MySqlExecutionLeaseRepository,
  MySqlExecutionRecordRepository,
  MySqlExecutionTreeRepository,
  MySqlFencedEffectRepository,
  MySqlOutboundCallRepository,
  MySqlPausedExecutionRepository,
  requireMySqlTransaction,
} from "../../src/index.js";

/**
 * agbossjs/mysql#4 — the MySQL store set under the core's fault suite (as agbossjs/postgres's): every
 * pod imports this module (outside vitest: types only from `@agboss/core/testing/faults`) and lists
 * every store of the package on the scenario's database (`AGBOSS_FAULT_DATABASE_URL`, through the
 * pod's proxy). The fixture's charge writes its business row in the fenced effect's transaction,
 * through `requireMySqlTransaction()` — the effect's ambient transaction, as an application's
 * repository does.
 */

/** The table of the fixture's business rows, created by each scenario's reset (`row` is a keyword of MySQL 8). */
export const FAULT_BUSINESS_ROWS_DDL =
  "CREATE TABLE fault_business_rows (seq BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY, body TEXT NOT NULL) ENGINE=InnoDB";

export const faultStores: FaultStoreSet = {
  // a lease expires by the database's SYSDATE(3), at the real rate (src/stores/store-time.ts): the
  // fault suite reads the history on it, whatever the pods' timeScale
  storeTime: FaultStoreTime.Database,
  providers: [
    MySqlConnection,
    MySqlA2ADirectMessageRepository,
    MySqlA2ATaskRepository,
    MySqlCheckpointSaver,
    MySqlChildExecutionQueueRepository,
    MySqlCostLedgerRepository,
    MySqlExecutionHistoryRepository,
    MySqlExecutionAuditLogRepository,
    MySqlExecutionLeaseRepository,
    MySqlExecutionRecordRepository,
    MySqlExecutionTreeRepository,
    MySqlFencedEffectRepository,
    MySqlOutboundCallRepository,
    MySqlPausedExecutionRepository,
  ],
  // the database the pod's @DatabaseStorage names: the scenario's own, a small pool per pod
  storage: {
    backend: "mysql",
    settings: { kind: "mysql", url: secret("AGBOSS_FAULT_DATABASE_URL"), poolSize: 4 },
  },
  businessRows: {
    // the effect's ambient transaction (agboss#1317c, mysql#3)
    insert: async (row) => {
      await requireMySqlTransaction().query("INSERT INTO fault_business_rows (body) VALUES (?)", [
        row,
      ]);
    },
    committed: async (app) => {
      const { rows } = await app
        .resolve(MySqlConnection)
        .pool.run("SELECT body FROM fault_business_rows ORDER BY seq");
      return (rows as readonly { readonly body: string }[]).map((found) => found.body);
    },
  },
};
