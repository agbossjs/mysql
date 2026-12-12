import { z } from "zod";
import {
  MySqlMigrationChangedError,
  MySqlSchemaIncompatibleError,
  MySqlSchemaTooNewError,
} from "../errors.js";
import { newestVersionOf, type MigrationFile } from "./files.js";

/**
 * The schema history, `<prefix>agboss_migrations`: one row per migration begun. MySQL commits every
 * DDL statement on its own (no transactional DDL), so a migration is a state machine — its row is
 * written `applying` before its first statement and flipped to `applied` after its last; a row left
 * `applying` is a run interrupted in the middle, which the next run completes.
 */

/** The history table (its name under the prefix when it runs). */
export const HISTORY_TABLE = `CREATE TABLE IF NOT EXISTS agboss_migrations (
    version INT NOT NULL PRIMARY KEY,
    name VARCHAR(255) NOT NULL,
    checksum CHAR(64) NOT NULL,
    status ENUM('applying', 'applied') NOT NULL,
    started_at BIGINT NOT NULL,
    applied_at BIGINT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_bin`;

/** The state of a migration in the history. */
export enum MigrationStatus {
  /** Begun: some of its statements may be applied, maybe all, maybe none. */
  Applying = "applying",
  /** Every statement applied. */
  Applied = "applied",
}

/** Where the history is read: rows as `unknown`, parsed here. */
export interface Statements {
  rows(sql: string, parameters?: readonly unknown[]): Promise<readonly unknown[]>;
}

/** MySQL's `ER_NO_SUCH_TABLE`: the history does not exist yet. */
const NO_SUCH_TABLE = 1146;

const HistoryRow = z.object({
  version: z.number().int(),
  name: z.string(),
  checksum: z.string(),
  status: z.enum(MigrationStatus),
});

/** A migration as the history keeps it. */
export type RecordedMigration = z.infer<typeof HistoryRow>;

/** Whether the database refused a statement because its table does not exist (yet). */
export const isNoSuchTable = (error: unknown): boolean =>
  error instanceof Error && Reflect.get(error, "errno") === NO_SUCH_TABLE;

/** Every migration of the history, oldest first (the table must exist). */
export async function historyOf(database: Statements): Promise<readonly RecordedMigration[]> {
  const rows = await database.rows(
    "SELECT version, name, checksum, status FROM agboss_migrations ORDER BY version",
  );
  return rows.map((row) => HistoryRow.parse(row));
}

/** The history, empty when its table does not exist; any other failure is the caller's. */
export async function historyIfAnyOf(database: Statements): Promise<readonly RecordedMigration[]> {
  try {
    return await historyOf(database);
  } catch (error) {
    if (isNoSuchTable(error)) return [];
    throw error;
  }
}

/**
 * The history checked against the package's files: a database a newer package migrated
 * (`MySqlSchemaTooNewError`), another release's baseline (`MySqlSchemaIncompatibleError`), a row
 * whose name or checksum is not its file's — applied or begun (`MySqlMigrationChangedError`).
 */
export function assertHistoryOf(
  files: readonly MigrationFile[],
  history: readonly RecordedMigration[],
): void {
  const expected = newestVersionOf(files);
  const newest = history.at(-1)?.version ?? 0;
  if (newest > expected) throw new MySqlSchemaTooNewError({ applied: newest, expected });
  assertSameBaseline(files, history);
  for (const done of history) {
    const file = files[done.version - 1];
    if (file?.name !== done.name || file.checksum !== done.checksum)
      throw new MySqlMigrationChangedError({ version: done.version, migration: done.name });
  }
}

/**
 * The package's migrations a run applies, in order: the ones with no row, and the ones begun and
 * interrupted (`applying`), which are applied again. The history is checked first (`assertHistoryOf`).
 */
export function pendingMigrations(
  files: readonly MigrationFile[],
  history: readonly RecordedMigration[],
): readonly MigrationFile[] {
  assertHistoryOf(files, history);
  const applied = new Set(
    history.filter((done) => done.status === MigrationStatus.Applied).map((done) => done.version),
  );
  return files.filter((file) => !applied.has(file.version));
}

/** The newest version whose migration is applied (0 when none is). */
export const appliedVersionOf = (history: readonly RecordedMigration[]): number =>
  history.filter((done) => done.status === MigrationStatus.Applied).at(-1)?.version ?? 0;

/**
 * The first migration recorded is the package's baseline by name: a database another release made
 * is no schema this package reads, and nothing migrates it (`MySqlSchemaIncompatibleError`).
 */
export function assertSameBaseline(
  files: readonly MigrationFile[],
  history: readonly RecordedMigration[],
): void {
  const found = history.find((done) => done.version === 1)?.name;
  const expected = files[0]?.name;
  if (found !== undefined && expected !== undefined && found !== expected)
    throw new MySqlSchemaIncompatibleError({ found, expected });
}
