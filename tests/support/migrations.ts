import { randomBytes } from "node:crypto";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import mysql from "mysql2/promise";
import { afterAll } from "vitest";
import { PACKAGE_MIGRATIONS } from "../../src/migrations/files.js";
import { onDatabase, serverUrl, urlOnDatabase } from "./database.js";

/**
 * What the migration tests share (agbossjs/mysql#3): a fresh database per test, the folders of
 * migrations a test writes (a copy of the package's, changed), the history and the tables as rows —
 * all removed after the file.
 */

/**
 * The package's migrations, in order (the baseline and 0002 to 0005), and the newest one's version — written out, not
 * read by `migrationsIn` (the code under test): a broken reader then fails inside a test (files.test.ts holds
 * `migrationsIn()` to the same list), never while a migration test file loads.
 */
const PACKAGE_FILES: readonly { readonly version: number; readonly name: string }[] = [
  { version: 1, name: "baseline_0_1_3" },
  { version: 2, name: "0_1_3_steer_fence" },
  { version: 3, name: "0_1_4_build_is_worker" },
  { version: 4, name: "0_1_4_root_execution_queue" },
  { version: 5, name: "0_1_4_execution_stream" },
];
export const NEWEST = PACKAGE_FILES.length;

/** The version of the `n`-th migration a test writes after the package's (1: the next one). */
export const laterVersion = (n = 1): number => NEWEST + n;

/** `NNNN_<name>.sql` of the `n`-th migration a test writes after the package's. */
export const laterFile = (name: string, n = 1): string =>
  `${String(laterVersion(n)).padStart(4, "0")}_${name}.sql`;

/** The history of a database the package migrated, as `historyRowsOf` reads it. */
export const PACKAGE_HISTORY: readonly string[] = PACKAGE_FILES.map(
  (file) => `${String(file.version)}:${file.name}:applied`,
);

/** What a run that applied every migration of the package reports in `applied`. */
export const PACKAGE_APPLIED = PACKAGE_FILES.map(({ version, name }) => ({ version, name }));

/** A history row of a test's later migration: `version:name:status`. */
export const laterRow = (name: string, status = "applied", n = 1): string =>
  `${String(laterVersion(n))}:${name}:${status}`;

const databases: string[] = [];
const folders: string[] = [];

afterAll(async () => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
  const dropped = databases.splice(0).map((name) => `DROP DATABASE IF EXISTS ${name}`);
  if (dropped.length > 0) await onDatabase(serverUrl(), dropped);
});

/** A new empty database (dropped after the file); its URL. */
export async function freshDatabase(): Promise<string> {
  const name = `t_${randomBytes(6).toString("hex")}`;
  await onDatabase(serverUrl(), [
    `CREATE DATABASE ${name} CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin`,
  ]);
  databases.push(name);
  return urlOnDatabase(serverUrl(), name);
}

/** A copy of the package's migrations, with `files` written over it (`null` removes one). */
export function migrationsFolder(files: Readonly<Record<string, string | null>> = {}): string {
  const folder = mkdtempSync(join(tmpdir(), "agboss-mysql-migrations-"));
  folders.push(folder);
  cpSync(PACKAGE_MIGRATIONS, folder, { recursive: true });
  for (const [name, sql] of Object.entries(files)) {
    if (sql === null) rmSync(join(folder, name));
    else writeFileSync(join(folder, name), sql);
  }
  return folder;
}

/** The history under `prefix` as `version:name:status`, oldest first. */
export async function historyRowsOf(url: string, prefix = ""): Promise<readonly string[]> {
  const [rows] = (await onDatabase(url, [
    `SELECT version, name, status FROM ${prefix}agboss_migrations ORDER BY version`,
  ])) as [{ version: number; name: string; status: string }[]];
  return rows.map((row) => `${String(row.version)}:${row.name}:${row.status}`);
}

/** The base tables of the database, by name. */
export async function tablesOf(url: string): Promise<readonly string[]> {
  const [rows] = (await onDatabase(url, [
    "SELECT table_name AS name FROM information_schema.tables WHERE table_schema = DATABASE() AND table_type = 'BASE TABLE' ORDER BY table_name",
  ])) as [{ name: string }[]];
  return rows.map((row) => row.name);
}

/** A connection of a test's own to `url` (the caller ends it). */
export const connectionTo = (url: string): Promise<mysql.Connection> =>
  mysql.createConnection({ uri: url, charset: "UTF8MB4_0900_BIN" });

/** How many sessions wait (`PENDING`) for the user-level lock `name`. */
async function waitersOf(observer: mysql.Connection, name: string): Promise<number> {
  const [rows] = await observer.query(
    "SELECT COUNT(*) AS waiting FROM performance_schema.metadata_locks WHERE OBJECT_TYPE = 'USER LEVEL LOCK' AND OBJECT_NAME = ? AND LOCK_STATUS = 'PENDING'",
    [name],
  );
  return (rows as { waiting: number }[])[0]?.waiting ?? 0;
}

/**
 * Returns once `count` sessions wait for the user-level lock `name` (`performance_schema`): the
 * server says they wait, no timer guesses it. The database paces the looks (`SLEEP`); a bound of
 * looks fails the test rather than hanging it.
 */
export async function untilWaiting(
  observer: mysql.Connection,
  name: string,
  count: number,
): Promise<void> {
  for (let look = 0; look < 400; look += 1) {
    if ((await waitersOf(observer, name)) === count) return;
    await observer.query("DO SLEEP(0.05)");
  }
  throw new Error(`${String(count)} session(s) never waited for the lock ${name}`);
}

/** The connection id of the one session waiting for the user-level lock `name`. */
export async function waiterOf(observer: mysql.Connection, name: string): Promise<number> {
  const [rows] = await observer.query(
    "SELECT t.PROCESSLIST_ID AS id FROM performance_schema.metadata_locks m JOIN performance_schema.threads t ON t.THREAD_ID = m.OWNER_THREAD_ID WHERE m.OBJECT_TYPE = 'USER LEVEL LOCK' AND m.OBJECT_NAME = ? AND m.LOCK_STATUS = 'PENDING'",
    [name],
  );
  const id = (rows as { id: number }[])[0]?.id;
  if (id === undefined) throw new Error(`no session waits for the lock ${name}`);
  return id;
}

/** A live lease row (its holder an instance of the version being replaced), `expires` ms from the database's now. */
export async function leaseOf(
  url: string,
  lease: {
    readonly root: string;
    readonly holder: string;
    readonly expiresInMs?: number;
    readonly released?: boolean;
    readonly finished?: boolean;
    readonly superseded?: boolean;
    readonly prefix?: string;
  },
): Promise<void> {
  const connection = await connectionTo(url);
  try {
    await connection.query(
      `INSERT INTO ${lease.prefix ?? ""}agboss_execution_leases
         (tenant_id, root_execution_id, holder_instance_id, token, expires_at, released, finished, superseded)
       VALUES ('default', ?, ?, 1, CAST(FLOOR(UNIX_TIMESTAMP(SYSDATE(3)) * 1000) AS SIGNED) + ?, ?, ?, ?)`,
      [
        lease.root,
        lease.holder,
        lease.expiresInMs ?? 3_600_000,
        lease.released ?? false,
        lease.finished ?? false,
        lease.superseded ?? false,
      ],
    );
  } finally {
    await connection.end();
  }
}

/** The rejection of `call`; a resolution fails the test. */
export const rejectionOf = async (call: Promise<unknown>): Promise<unknown> =>
  call.then(
    () => {
      throw new Error("resolved: it should have failed");
    },
    (error: unknown) => error,
  );

/**
 * Returns once no session but the observer's own is connected to the database at `url` (the server's
 * process list): a run's connection ended. A bound of looks fails the test rather than hanging it.
 */
export async function untilNoOtherSession(url: string): Promise<void> {
  const observer = await connectionTo(url);
  try {
    for (let look = 0; look < 100; look += 1) {
      const [rows] = await observer.query(
        "SELECT COUNT(*) AS others FROM information_schema.processlist WHERE db = DATABASE() AND id <> CONNECTION_ID()",
      );
      if ((rows as { others: number }[])[0]?.others === 0) return;
      await observer.query("DO SLEEP(0.05)");
    }
  } finally {
    await observer.end();
  }
  throw new Error("a session to the database was left open");
}
