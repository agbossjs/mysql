import { RandomIdGenerator } from "@agboss/core";
import {
  dataMapContract,
  storeConformance,
  threadPruningContract,
  StoreCapability,
  type FencedEffectTarget,
  type OutboundCallTarget,
  type StoreSet,
} from "@agboss/core/testing/contracts";
import { minutes } from "@agboss/core/units";
import mysql from "mysql2/promise";
import { beforeAll } from "vitest";
import {
  MySqlA2ADirectMessageRepository,
  MySqlA2ATaskRepository,
  MySqlCheckpointSaver,
  MySqlChildExecutionQueueRepository,
  MySqlCostLedgerRepository,
  MySqlExecutionAuditLogRepository,
  MySqlExecutionHistoryRepository,
  MySqlExecutionLeaseRepository,
  MySqlExecutionRecordRepository,
  MySqlExecutionStreamRepository,
  MySqlExecutionTreeRepository,
  MySqlFencedEffectRepository,
  MySqlMeshRequestRepository,
  MySqlOutboundCallRepository,
  MySqlPausedExecutionRepository,
  MySqlRateLimitRepository,
  MySqlRootExecutionQueueRepository,
  MYSQL_STORES,
} from "../../src/index.js";
import { mysqlErasureTarget, schemaOf } from "./erasure-world.js";
import { onDatabase, testDatabase, truncateAll, type TestDatabase } from "../support/database.js";
import { RecordingLogger } from "../support/recording-logger.js";
import { mysqlStore } from "../contracts/mysql-store.js";

/** The fenced-effect set: the effect and lease stores, and the work's business rows (#500). */
function fencedEffectsOn(database: TestDatabase) {
  return mysqlStore(database, async (connection, seam, onClose): Promise<FencedEffectTarget> => {
    // the reads of "another connection", committed rows only
    const reader = await mysql.createConnection({ uri: database.url() });
    onClose(() => reader.end());
    return {
      effects: new MySqlFencedEffectRepository(connection, seam.storeClock),
      leases: new MySqlExecutionLeaseRepository(connection, seam.storeClock, seam.application),
      rows: {
        // the effect's ambient transaction (#1317c)
        insert: async (row) => {
          await connection
            .requireTransaction()
            .query("INSERT INTO contract_rows (row_text) VALUES (?)", [row]);
        },
        committed: async () => {
          const [rows] = await reader.query("SELECT row_text FROM contract_rows ORDER BY seq");
          return (rows as { row_text: string }[]).map((found) => found.row_text);
        },
      },
    };
  });
}

/**
 * Every MySQL store through the core's `storeConformance` (agbossjs/agboss#526, agbossjs/mysql#2
 * AC1): the published contract suites, each as `<contract> (MySQL …)`, and `store set` — the
 * fencing stores declare one backend — with the interleaving explorer on the fencing stores. One
 * database for the file, its tables under `prefix`, emptied before each case. Nothing is left out
 * (`without`). The erasure proof (`erasure:`, agbossjs/agboss#1472, agbossjs/mysql#3): a canary in every field of every
 * row, one scope erased (an actor anonymised), the raw tables read — its crash and recovery cases included; and the data
 * map contract (agbossjs/agboss#1470): every table of the schema declared by a store's data map, 1 to 1.
 */
/** The contracts a mutation shard's mutants are killed by (`scripts/mutation-shards.mjs`); all outside a shard run. */
const CONTRACTS_OF_SHARD: Readonly<Record<string, readonly (keyof StoreSet)[]>> = {
  fencing: ["executionLease", "fencedEffect", "outboundCall", "executionAuditLog"],
  "effects-and-calls": ["executionLease", "fencedEffect", "outboundCall", "executionAuditLog"],
  money: ["costLedger"],
  pauses: ["pausedExecution"],
  "execution-history": ["executionHistory"],
  "root-queue": ["rootExecutionQueue"],
  // the erasure's shards: the stores that keep actors and the jobs, beside the erasure and data map proofs
  erasure: ["executionRecord", "pausedExecution", "executionHistory"],
  actors: ["executionRecord", "pausedExecution", "executionHistory"],
};

/** The shards whose mutants the erasure proof kills (all of it outside a shard run). */
const ERASURE_SHARDS: ReadonlySet<string> = new Set(["erasure", "actors"]);

/** Whether this run proves the erasure: every run but a shard of other stores'. */
const runsErasure = (): boolean => {
  const shard = process.env.MUTATION_SHARD;
  return shard === undefined || ERASURE_SHARDS.has(shard);
};

/** Whether this run proves the thread pruning: outside a mutation shard, and in the shards of the record store. */
const runsPruning = (): boolean => {
  const shard = process.env.MUTATION_SHARD;
  return shard === undefined || ERASURE_SHARDS.has(shard);
};

/** `stores` narrowed to the contracts of `MUTATION_SHARD`, or all of them outside a shard run. */
function storesOfShard(stores: StoreSet): StoreSet {
  const shard = process.env.MUTATION_SHARD;
  const keep = shard === undefined ? undefined : CONTRACTS_OF_SHARD[shard];
  if (keep === undefined) return stores;
  return Object.fromEntries(
    Object.entries(stores).filter(([key]) => keep.some((kept) => kept === key)),
  );
}

export function mysqlStoreConformance(prefix: string): void {
  const database = testDatabase({ prefix });
  beforeAll(async () => {
    await onDatabase(database.url(), [
      "CREATE TABLE contract_rows (seq BIGINT AUTO_INCREMENT PRIMARY KEY, row_text TEXT NOT NULL)",
    ]);
  });
  storeConformance({
    name: prefix === "" ? "MySQL" : `MySQL, tables ${prefix}agboss_*`,
    interleavings: { depth: 4, walks: 50, timeLimit: minutes(15) },
    reset: async () => {
      await truncateAll(database.url(), database.prefix);
    },
    ...(runsErasure() ? { erasure: mysqlErasureTarget(database) } : {}),
    stores: storesOfShard({
      a2aDirectMessage: mysqlStore(database, (connection) => ({
        messages: new MySqlA2ADirectMessageRepository(connection),
        tasks: new MySqlA2ATaskRepository(connection),
      })),
      a2aTask: mysqlStore(database, (connection) => new MySqlA2ATaskRepository(connection)),
      checkpointSaver: {
        ...mysqlStore(database, (connection) => new MySqlCheckpointSaver(connection)),
        capabilities: [StoreCapability.LatestByStep],
      },
      childExecutionQueue: mysqlStore(
        database,
        (connection, seam) =>
          new MySqlChildExecutionQueueRepository(connection, seam.clock, seam.application),
      ),
      costLedger: mysqlStore(database, (connection) => new MySqlCostLedgerRepository(connection)),
      executionAuditLog: mysqlStore(
        database,
        (connection) => new MySqlExecutionAuditLogRepository(connection),
      ),
      executionHistory: mysqlStore(
        database,
        (connection) => new MySqlExecutionHistoryRepository(connection),
      ),
      executionLease: mysqlStore(
        database,
        (connection, seam) =>
          new MySqlExecutionLeaseRepository(connection, seam.storeClock, seam.application),
      ),
      executionRecord: mysqlStore(
        database,
        (connection, seam) =>
          new MySqlExecutionRecordRepository(
            connection,
            seam.clock,
            seam.application,
            new RandomIdGenerator(),
          ),
      ),
      executionStream: mysqlStore(
        database,
        (connection, seam) =>
          new MySqlExecutionStreamRepository(connection, seam.clock, new RecordingLogger()),
      ),
      executionTree: mysqlStore(
        database,
        (connection) => new MySqlExecutionTreeRepository(connection),
      ),
      rootExecutionQueue: mysqlStore(
        database,
        (connection, seam) =>
          new MySqlRootExecutionQueueRepository(
            connection,
            seam.clock,
            seam.application,
            new RecordingLogger(),
          ),
      ),
      fencedEffect: fencedEffectsOn(database),
      meshRequest: mysqlStore(database, (connection) => new MySqlMeshRequestRepository(connection)),
      outboundCall: mysqlStore(database, (connection, seam): OutboundCallTarget => ({
        calls: new MySqlOutboundCallRepository(connection, seam.storeClock),
        leases: new MySqlExecutionLeaseRepository(connection, seam.storeClock, seam.application),
      })),
      pausedExecution: mysqlStore(
        database,
        (connection, seam) => new MySqlPausedExecutionRepository(connection, seam.clock),
      ),
      rateLimit: mysqlStore(
        database,
        (connection, seam) =>
          new MySqlRateLimitRepository(connection, seam.clock, seam.application),
      ),
    }),
  });
  // not part of `storeConformance`: the sliding window of an active thread (agbossjs/agboss#1661, #1689) is a contract a
  // record store of its own runs by name; the shards of mutation testing that do not prune leave it out
  if (runsPruning())
    threadPruningContract({
      name: prefix === "" ? "MySQL" : `MySQL, tables ${prefix}agboss_*`,
      reset: async () => {
        await truncateAll(database.url(), database.prefix);
      },
      ...mysqlStore(
        database,
        (connection, seam) =>
          new MySqlExecutionRecordRepository(
            connection,
            seam.clock,
            seam.application,
            new RandomIdGenerator(),
          ),
      ),
    });
  dataMapContract({
    name: prefix === "" ? "MySQL" : `MySQL, tables ${prefix}agboss_*`,
    stores: MYSQL_STORES,
    schema: () => schemaOf(database),
  });
}
