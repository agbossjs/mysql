import { StoreError, StoreOutcomeSource } from "@agboss/core/stores";
import mysql from "mysql2/promise";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MySqlConnection } from "../../src/index.js";
import { onDatabase, testDatabase } from "../support/database.js";

/**
 * agbossjs/agboss#928, #1017 on MySQL: a statement past the command timeout is
 * `StoreError.CallTimeout`; a write whose answer was lost is `StoreError.OutcomeUnknown` and its
 * connection is never lent again; a server's refusal of a write is the driver's own error, known.
 */
const database = testDatabase({ migrated: false });
let holder: mysql.Connection;

beforeAll(async () => {
  await onDatabase(database.url(), [
    "CREATE TABLE t (id INT PRIMARY KEY, v INT NOT NULL)",
    "INSERT INTO t VALUES (1, 0)",
  ]);
  holder = await mysql.createConnection({ uri: database.url() });
});

afterAll(async () => {
  await holder.end();
});

describe("store errors of a statement", () => {
  it("a row-lock wait past the command timeout is StoreError.CallTimeout (source Command), the transaction rolled back", async () => {
    await holder.query("START TRANSACTION");
    await holder.query("SELECT * FROM t WHERE id = 1 FOR UPDATE");
    const connection = new MySqlConnection({ url: database.url(), commandTimeout: 1000 });
    try {
      const failure = await connection.pool
        .inTransaction((session) => session.run("UPDATE t SET v = v + 1 WHERE id = 1"))
        .catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(StoreError.CallTimeout);
      expect((failure as StoreError.CallTimeout).source).toBe(StoreOutcomeSource.Command);
    } finally {
      await holder.query("ROLLBACK");
      await connection.onDestroy();
    }
  });

  it("an autocommit write whose connection is killed under it is StoreError.OutcomeUnknown (source Transport)", async () => {
    const connection = new MySqlConnection({ url: database.url(), poolSize: 1 });
    try {
      const [[{ id }]] = (await connection.pool.withSession((session) =>
        session.run("SELECT CONNECTION_ID() AS id").then((answer) => [answer.rows]),
      )) as [[{ id: number }]];
      const write = connection.pool
        .run("UPDATE t SET v = v + SLEEP(5) WHERE id = 1")
        .catch((error: unknown) => error);
      await waitForQuery(id);
      await holder.query(`KILL CONNECTION ${String(id)}`);
      const failure = await write;
      expect(failure).toBeInstanceOf(StoreError.OutcomeUnknown);
      expect((failure as StoreError.OutcomeUnknown).source).toBe(StoreOutcomeSource.Transport);
      // the pool lends a new connection: the next statement answers
      await expect(connection.ping()).resolves.toBeUndefined();
    } finally {
      await connection.onDestroy();
    }
  });

  it("a write the server refuses (a duplicate key) is the driver's error, its outcome known", async () => {
    const connection = new MySqlConnection({ url: database.url() });
    try {
      const failure = await connection.pool
        .run("INSERT INTO t VALUES (1, 1)")
        .catch((error: unknown) => error);
      expect(failure).not.toBeInstanceOf(StoreError.OutcomeUnknown);
      expect(Reflect.get(Object(failure), "errno")).toBe(1062);
    } finally {
      await connection.onDestroy();
    }
  });
});

/** Until connection `id` is running a statement (`information_schema.processlist`), no timer. */
async function waitForQuery(id: number): Promise<void> {
  for (;;) {
    const [rows] = await holder.query(
      "SELECT 1 FROM information_schema.processlist WHERE id = ? AND command = 'Query'",
      [id],
    );
    if ((rows as unknown[]).length > 0) return;
  }
}
