import { RandomIdGenerator } from "@agboss/core";
import type {
  ErasureContractTarget,
  ErasureWorld,
  RawRow,
  StoreInstanceContext,
} from "@agboss/core/testing/contracts";
import mysql from "mysql2/promise";
import {
  MySqlA2ADirectMessageRepository,
  MySqlA2ATaskRepository,
  MySqlCheckpointSaver,
  MySqlChildExecutionQueueRepository,
  MySqlConnection,
  MySqlExecutionHistoryRepository,
  MySqlExecutionLeaseRepository,
  MySqlExecutionRecordRepository,
  MySqlExecutionStreamRepository,
  MySqlExecutionTreeRepository,
  MySqlFencedEffectRepository,
  MySqlMeshRequestRepository,
  MySqlOutboundCallRepository,
  MySqlPausedExecutionRepository,
  MySqlRootExecutionQueueRepository,
} from "../../src/index.js";
import { RecordingLogger } from "../support/recording-logger.js";
import { truncateAll, type TestDatabase } from "../support/database.js";
import { holdSnapshotSweep } from "../support/held-snapshot-sweep.js";

/**
 * The erasure contract's world on MySQL (agbossjs/agboss#1472, agbossjs/mysql#3): the stores of the package over one
 * connection, and a reader of the raw rows — every table of the test's database under its prefix, read with `SELECT *`
 * on a connection of its own, never through a store, a column as its text (a JSON column as its JSON, bytes as their
 * text). The tables of the migrations' history and of the conformance suite's own business rows are not the package's.
 */
const NOT_DATA: ReadonlySet<string> = new Set(["agboss_migrations", "contract_rows"]);

/**
 * Tables the data map declares that the raw-row sweep leaves out: the cost ledger is no store of the erasure world, and
 * its one seeded row is a pruning instant, no person's data. The data map contract still sees the table.
 */
const NOT_SWEPT: ReadonlySet<string> = new Set(["agboss_cost_entries_pruned"]);

/** One cell as its text: what a sweep for a canary reads. */
function textOf(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (value instanceof Uint8Array) return Buffer.from(value).toString("utf8");
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint")
    return String(value);
  return JSON.stringify(value);
}

/** The data tables of the database under `prefix`, by the data map's names (the prefix taken off). */
export async function dataTablesOf(
  connection: mysql.Connection,
  prefix: string,
): Promise<readonly string[]> {
  const [rows] = await connection.query(
    "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = DATABASE() AND table_type = 'BASE TABLE' ORDER BY table_name",
  );
  return (rows as { name: string }[])
    .map((row) => row.name)
    .filter((name) => name.startsWith(`${prefix}agboss_`) || name === "contract_rows")
    .map((name) => (name === "contract_rows" ? name : name.slice(prefix.length)))
    .filter((name) => !NOT_DATA.has(name));
}

/** Every row of every data table, as the database holds it. */
async function rawRowsOf(database: TestDatabase): Promise<readonly RawRow[]> {
  const connection = await mysql.createConnection({ uri: database.url() });
  try {
    const found: RawRow[] = [];
    for (const table of await dataTablesOf(connection, database.prefix)) {
      if (NOT_SWEPT.has(table)) continue;
      const [rows] = await connection.query(`SELECT * FROM \`${database.prefix}${table}\``);
      for (const row of rows as Record<string, unknown>[])
        found.push({
          collection: table,
          cells: Object.fromEntries(
            Object.entries(row).map(([column, value]) => [column, textOf(value)]),
          ),
        });
    }
    return found;
  } finally {
    await connection.end();
  }
}

/** The target `storeConformance` takes as `erasure`: one connection, every store of the package on it. */
export function mysqlErasureTarget(database: TestDatabase): ErasureContractTarget {
  return {
    name: database.prefix === "" ? "MySQL" : `MySQL, tables ${database.prefix}agboss_*`,
    unplantable: new Map([
      [
        "agboss_pause_notices.problem",
        "the fixed code of the last failure (never a message): set by a failed delivery of a notice, no text a person wrote can be in it",
      ],
    ]),
    reset: () => truncateAll(database.url(), database.prefix),
    world: (seam: StoreInstanceContext): ErasureWorld => {
      const connection = new MySqlConnection({
        url: database.url(),
        tablePrefix: database.prefix,
        poolSize: 4,
      });
      return {
        stores: {
          leases: new MySqlExecutionLeaseRepository(connection, seam.storeClock, seam.application),
          records: new MySqlExecutionRecordRepository(
            connection,
            seam.clock,
            seam.application,
            new RandomIdGenerator(),
          ),
          pausedExecutions: new MySqlPausedExecutionRepository(connection, seam.clock),
          executionTrees: new MySqlExecutionTreeRepository(connection),
          checkpointer: new MySqlCheckpointSaver(connection),
          meshRequests: new MySqlMeshRequestRepository(connection),
          a2aTasks: new MySqlA2ATaskRepository(connection),
          a2aDirectMessages: new MySqlA2ADirectMessageRepository(connection),
          executionHistory: new MySqlExecutionHistoryRepository(connection),
          childQueue: new MySqlChildExecutionQueueRepository(
            connection,
            seam.clock,
            seam.application,
          ),
          executionStreams: new MySqlExecutionStreamRepository(
            connection,
            seam.clock,
            new RecordingLogger(),
          ),
          rootQueue: new MySqlRootExecutionQueueRepository(
            connection,
            seam.clock,
            seam.application,
            new RecordingLogger(),
          ),
          fencedEffects: new MySqlFencedEffectRepository(connection, seam.storeClock),
          outboundCalls: new MySqlOutboundCallRepository(connection, seam.storeClock),
        },
        // a sweep held open for the core's case of a root queued beside it (agbossjs/agboss#1628); a pin before that case ignores it
        ...{
          snapshotSweep: {
            hold: (application: string, since: number) =>
              holdSnapshotSweep(connection, database.url(), application, since),
          },
        },
        rawRows: () => rawRowsOf(database),
        close: () => connection.onDestroy(),
      };
    },
  };
}

/** The columns of every data table, by the data map's names: what the data map contract compares 1 to 1. */
export async function schemaOf(database: TestDatabase): Promise<Map<string, string[]>> {
  const connection = await mysql.createConnection({ uri: database.url() });
  try {
    const tables = await dataTablesOf(connection, database.prefix);
    const columns = new Map<string, string[]>(
      tables.filter((table) => table !== "contract_rows").map((table) => [table, []]),
    );
    const [rows] = await connection.query(
      `SELECT table_name AS t, column_name AS c FROM information_schema.columns
       WHERE table_schema = DATABASE() ORDER BY table_name, ordinal_position`,
    );
    for (const row of rows as { t: string; c: string }[])
      columns.get(row.t.slice(database.prefix.length))?.push(row.c);
    return columns;
  } finally {
    await connection.end();
  }
}
