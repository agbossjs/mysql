import mysql, { type Connection } from "mysql2/promise";
import { z } from "zod";
import { MySqlSettingsError } from "../errors.js";
import { connectTimeoutOf, typeCast } from "../connection/pool-options.js";
import { assertSupportedVersion, SQL_MODE } from "../connection/server-session.js";
import { checkedParameters, prefixedOf } from "../connection/session.js";
import type { Statements } from "./history.js";

/**
 * The one connection of a migration run (agbossjs/mysql#3): its own, never one of the stores' pool —
 * the advisory lock it takes (`GET_LOCK`) belongs to it, and it is released on it. Checked as the
 * pool checks a connection (`VERSION()`: `MySqlUnsupportedVersionError` before any other statement)
 * and set up as the stores' sessions are (UTC, the strict `sql_mode`, `utf8mb4_0900_bin`), but with
 * no command timeout: a DDL statement on a large table takes the time it takes.
 */

const VersionRow = z.object({ version: z.string() });
const DatabaseRow = z.object({ name: z.string().nullable() });

/** The session's setup: UTC, the stores' strict `sql_mode`, no bound on a statement's run time. */
const SESSION_SETUP = `SET SESSION time_zone = '+00:00', sql_mode = '${SQL_MODE}', max_execution_time = 0`;

/** What a write answered: how many rows it matched. */
const Header = z.object({ affectedRows: z.number() });

/** What a read answered: its rows. */
const Rows = z.array(z.unknown());

export class MigrationSession implements Statements {
  readonly #connection: Connection;
  readonly #prefixed: (sql: string) => string;

  private constructor(connection: Connection, prefix: string) {
    this.#connection = connection;
    this.#prefixed = prefixedOf(prefix);
  }

  /** A checked, set-up connection to `url`; its statements' `agboss_` names under `prefix`. */
  static async open(url: string, prefix: string): Promise<MigrationSession> {
    const connection = await mysql.createConnection({
      uri: url,
      // the stores' collation: a literal of a statement compares as the schema's keys do
      charset: "UTF8MB4_0900_BIN",
      connectTimeout: connectTimeoutOf(url),
      // one statement per call: a file's statements are split by `statementsOf`, never sent as one
      multipleStatements: false,
      typeCast,
    });
    try {
      const [rows] = await connection.query("SELECT VERSION() AS version");
      assertSupportedVersion(VersionRow.parse(Rows.parse(rows)[0]).version);
      await connection.query(SESSION_SETUP);
    } catch (error) {
      connection.destroy();
      throw error;
    }
    return new MigrationSession(connection, prefix);
  }

  /** The database the URL names; a URL that names none fails the run, saying so. */
  async database(): Promise<string> {
    const [row] = await this.rows("SELECT DATABASE() AS name");
    const { name } = DatabaseRow.parse(row);
    if (name === null)
      throw new MySqlSettingsError({
        message:
          "the MySQL URL names no database (its path: mysql://…@host:3306/<database>): the migrations need one",
      });
    return name;
  }

  /** `sql` with its `agboss_` names under the run's prefix. */
  prefixed(sql: string): string {
    return this.#prefixed(sql);
  }

  /** The rows of `sql` (its `agboss_` names under the prefix). */
  async rows(sql: string, parameters?: readonly unknown[]): Promise<readonly unknown[]> {
    return Rows.parse(await this.#answerOf(sql, parameters));
  }

  /** How many rows the write `sql` (its `agboss_` names under the prefix) matched. */
  async write(sql: string, parameters?: readonly unknown[]): Promise<number> {
    return Header.parse(await this.#answerOf(sql, parameters)).affectedRows;
  }

  /** A statement of a migration file, already under the prefix (`statementsOf`): sent as it is. */
  async execute(statement: string): Promise<void> {
    await this.#connection.query(statement);
  }

  /** Closes the connection: the server ends its session and releases what it held. */
  async end(): Promise<void> {
    await this.#connection.end();
  }

  /** What `sql` (under the prefix) answered, its parameters checked; none given → none sent. */
  async #answerOf(sql: string, parameters: readonly unknown[] | undefined): Promise<unknown> {
    const sent = this.#prefixed(sql);
    const [answer] =
      parameters === undefined
        ? await this.#connection.query(sent)
        : await this.#connection.query(sent, checkedParameters(parameters));
    return answer;
  }
}
