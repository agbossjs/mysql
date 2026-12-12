import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import mysql from "mysql2/promise";
import { afterAll, beforeAll } from "vitest";

/**
 * The database of one test file: a database of its own (`t_<random>`) on `AGBOSS_MYSQL_TEST_URL`, the
 * baseline schema applied under the file's table prefix, dropped after the file. The schema is the
 * package's `migrations/0001_baseline_0_1_3.sql`, statement by statement, every `agboss_` name under
 * the prefix — what the migration run applies (agbossjs/mysql#3).
 */

const BASELINE = new URL("../../migrations/0001_baseline_0_1_3.sql", import.meta.url);

/** The server's URL (the global setup checked it is set and answers). */
export const serverUrl = (): string => {
  const url = process.env.AGBOSS_MYSQL_TEST_URL;
  if (url === undefined || url === "") throw new Error("AGBOSS_MYSQL_TEST_URL is not set");
  return url;
};

/** `url` on `database`. */
export function urlOnDatabase(url: string, database: string): string {
  const parsed = new URL(url);
  parsed.pathname = `/${database}`;
  return parsed.toString();
}

/** The baseline's statements, every `agboss_` name under `prefix`. */
export function baselineStatements(prefix = ""): readonly string[] {
  return readFileSync(BASELINE, "utf8")
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("--"))
    .join("\n")
    .split(/;\s*\n/u)
    .map((statement) => statement.trim().replace(/;$/u, ""))
    .filter((statement) => statement.length > 0)
    .map((statement) => statement.replace(/\bagboss_/gu, `${prefix}agboss_`));
}

/** Runs `statements` one by one on a connection to `url`, closed after. */
export async function onDatabase(url: string, statements: readonly string[]): Promise<unknown[]> {
  const connection = await mysql.createConnection({ uri: url, charset: "UTF8MB4_0900_BIN" });
  try {
    const answers: unknown[] = [];
    for (const statement of statements) answers.push((await connection.query(statement))[0]);
    return answers;
  } finally {
    await connection.end();
  }
}

/** Applies the baseline to the database at `url` under `prefix`. */
export async function applyBaseline(url: string, prefix = ""): Promise<void> {
  await onDatabase(url, baselineStatements(prefix));
}

/** What a test file's database gives: its URL and name (after `beforeAll`), its prefix. */
export interface TestDatabase {
  readonly url: () => string;
  readonly name: () => string;
  readonly prefix: string;
}

/**
 * The file's database, created (the baseline applied under `prefix`, unless `migrated: false`) before
 * its tests and dropped after them.
 */
export function testDatabase(
  options: { readonly prefix?: string; readonly migrated?: boolean } = {},
): TestDatabase {
  const prefix = options.prefix ?? "";
  let created: string | undefined;
  beforeAll(async () => {
    const name = `t_${randomBytes(6).toString("hex")}`;
    await onDatabase(serverUrl(), [
      `CREATE DATABASE ${name} CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin`,
    ]);
    created = name;
    if (options.migrated ?? true) await applyBaseline(urlOnDatabase(serverUrl(), name), prefix);
  });
  afterAll(async () => {
    if (created !== undefined)
      await onDatabase(serverUrl(), [`DROP DATABASE IF EXISTS ${created}`]);
  });
  const current = (): string => {
    if (created === undefined) throw new Error("the test database is created in beforeAll");
    return created;
  };
  return { url: () => urlOnDatabase(serverUrl(), current()), name: current, prefix };
}

/** The base tables of the database at `url`. */
async function tablesOf(connection: mysql.Connection): Promise<readonly string[]> {
  const [rows] = await connection.query(
    "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = DATABASE() AND table_type = 'BASE TABLE'",
  );
  return (rows as { name: string }[]).map((row) => row.name);
}

/**
 * Every table of the database emptied — a contract case's `reset`: by `DELETE` with the foreign keys
 * off (the explorer resets before every schedule it replays, a `TRUNCATE` per table is DDL), the
 * ledger's pruning mark seeded again as the baseline seeds it.
 */
export async function truncateAll(url: string, prefix = ""): Promise<void> {
  const connection = await mysql.createConnection({ uri: url, multipleStatements: true });
  try {
    const tables = await tablesOf(connection);
    const deletes = tables.map((table) => `DELETE FROM \`${table}\`;`).join(" ");
    await connection.query(
      `SET FOREIGN_KEY_CHECKS = 0; ${deletes} SET FOREIGN_KEY_CHECKS = 1;
       INSERT IGNORE INTO ${prefix}agboss_cost_entries_pruned (id, pruned_before) VALUES (1, -8640000000000000);`,
    );
  } finally {
    await connection.end();
  }
}
