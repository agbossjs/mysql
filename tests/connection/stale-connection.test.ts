import { afterAll, describe, expect, it } from "vitest";
import { MySqlConnection } from "../../src/index.js";
import { onDatabase, testDatabase } from "../support/database.js";
import { fakeServer } from "../support/fake-server.js";

/**
 * A pooled connection the server ended while the process could not hear it (agbossjs/mysql#4: a pod
 * frozen by SIGSTOP, or an event loop blocked, past the idle bound — the server's `wait_timeout`): on
 * waking, the pool still holds it, and the next statement on it meets the server's inactivity notice
 * (`ER_CLIENT_INTERACTION_TIMEOUT`, 4031), sent before that statement, which the server never ran.
 * The pool lends another connection and runs the work there, once; an error that does not prove the
 * statement never ran is never retried.
 */
const database = testDatabase({ migrated: false });
const opened: MySqlConnection[] = [];

afterAll(async () => {
  for (const connection of opened) await connection.onDestroy();
});

/** The process blocked for `ms`: no I/O is read, as in a frozen pod. */
const blocked = (ms: number): void => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};

const open = (poolSize = 1): MySqlConnection => {
  const connection = new MySqlConnection({
    url: database.url(),
    poolSize,
    idleInTransactionTimeout: 1000,
  });
  opened.push(connection);
  return connection;
};

const idOf = async (connection: MySqlConnection): Promise<number> =>
  ((await connection.pool.run("SELECT CONNECTION_ID() AS id")).rows[0] as { id: number }).id;

describe("a connection the server ended while the process slept", () => {
  it("a read: answered on another connection", async () => {
    const connection = open();
    const before = await idOf(connection);
    blocked(2500);
    expect(await idOf(connection)).not.toBe(before);
  });

  it("a write in a transaction: committed once, on another connection", async () => {
    await onDatabase(database.url(), ["CREATE TABLE once_rows (id INT PRIMARY KEY)"]);
    const connection = open();
    await connection.ping();
    blocked(2500);
    await connection.pool.inTransaction((session) =>
      session.run("INSERT INTO once_rows VALUES (1)"),
    );
    const [rows] = (await onDatabase(database.url(), ["SELECT COUNT(*) AS n FROM once_rows"])) as [
      { n: number }[],
    ];
    expect(rows[0]?.n).toBe(1);
  });

  it("an autocommit write: applied once, on another connection", async () => {
    await onDatabase(database.url(), ["CREATE TABLE auto_rows (id INT PRIMARY KEY)"]);
    const connection = open();
    await connection.ping();
    blocked(2500);
    await connection.pool.run("INSERT INTO auto_rows VALUES (1)");
    const [rows] = (await onDatabase(database.url(), ["SELECT COUNT(*) AS n FROM auto_rows"])) as [
      { n: number }[],
    ];
    expect(rows[0]?.n).toBe(1);
  });

  it("a session whose earlier statement ran is never run again: the notice on a later one rejects, the earlier write stays once", async () => {
    await onDatabase(database.url(), ["CREATE TABLE later_rows (id INT PRIMARY KEY)"]);
    const connection = open();
    let runs = 0;
    const failure = await connection.pool
      .withSession(async (session) => {
        runs += 1;
        await session.run("INSERT INTO later_rows VALUES (1)");
        blocked(2500);
        await session.run("SELECT 1");
      })
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    expect(
      Reflect.get(Object(failure), "errno") ??
        Reflect.get(Object(Reflect.get(Object(failure), "cause")), "errno"),
    ).toBe(4031);
    expect(runs).toBe(1);
    const [rows] = (await onDatabase(database.url(), ["SELECT COUNT(*) AS n FROM later_rows"])) as [
      { n: number }[],
    ];
    expect(rows[0]?.n).toBe(1);
  });

  it("the retry is bounded: a server that answers every try with the notice gets two tries of the work, then its error", async () => {
    const server = await fakeServer("8.4.3", {
      match: /STALE/u,
      errno: 4031,
      message: "The client was disconnected by the server because of inactivity.",
    });
    const connection = new MySqlConnection({ url: server.url, poolSize: 3 });
    try {
      let tries = 0;
      const failure = await connection.pool
        .withSession(async (session) => {
          tries += 1;
          await session.run("SELECT STALE");
        })
        .then(
          () => undefined,
          (error: unknown) => error,
        );
      expect(tries).toBe(2);
      expect(Reflect.get(Object(failure), "errno")).toBe(4031);
      expect(server.statements.filter((sql) => sql.includes("STALE"))).toHaveLength(2);
    } finally {
      await connection.onDestroy();
      await server.close();
    }
  });

  it("a work that fails before any statement is never run again", async () => {
    const connection = open();
    let runs = 0;
    const thrown = new Error("the work's own failure");
    const failure = await connection.pool
      .withSession(async () => {
        runs += 1;
        throw thrown;
      })
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    expect(failure).toBe(thrown);
    expect(runs).toBe(1);
  });
});
