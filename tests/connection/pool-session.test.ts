import { StoreError } from "@agboss/core/stores";
import mysql from "mysql2/promise";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  MySqlConnection,
  MySqlConnectionClosedError,
  MySqlUnsupportedVersionError,
} from "../../src/index.js";
import { changesOf, firstRowOf, insertIdOf, rowsOf } from "../../src/connection/query.js";
import { onDatabase, testDatabase } from "../support/database.js";
import { commitCuttingProxy, errPacket } from "../support/commit-cutting-proxy.js";
import { fakeServer } from "../support/fake-server.js";
import { rawRows } from "../support/history-stores.js";
import { freshDatabase, rejectionOf } from "../support/migrations.js";

/**
 * The pool and its sessions on a real server (agbossjs/mysql#4, the `store-bound` mutation shard): what
 * a statement answers, the driver's options, the session set up once per connection, the transaction a
 * session tracks (it decides whether an error is unknown), a connection past trust never used again, a
 * long transaction's own timeout, a rollback on the work's error, and the pool's end.
 */
const database = testDatabase({ migrated: false });
const opened: MySqlConnection[] = [];

const open = (settings: Partial<ConstructorParameters<typeof MySqlConnection>[0]> = {}) => {
  const connection = new MySqlConnection({ url: database.url(), poolSize: 1, ...settings });
  opened.push(connection);
  return connection;
};

beforeAll(async () => {
  await onDatabase(database.url(), [
    "CREATE TABLE t (id INT PRIMARY KEY, v INT NOT NULL, s VARCHAR(16) NULL)",
    "INSERT INTO t VALUES (1, 0, NULL)",
    "CREATE TABLE ai (id BIGINT AUTO_INCREMENT PRIMARY KEY, s VARCHAR(16) NOT NULL)",
    "CREATE TABLE nd (a INT NOT NULL, b INT NOT NULL)",
    "CREATE TABLE flags (f TINYINT(1) NULL, n TINYINT NULL, c VARCHAR(1) NULL)",
    "INSERT INTO flags VALUES (1, 1, '1'), (0, 0, '0'), (NULL, NULL, NULL)",
    "CREATE TABLE agboss_v (w VARCHAR(8) NOT NULL)",
    "INSERT INTO agboss_v VALUES ('plain')",
    "CREATE TABLE p_agboss_v (w VARCHAR(8) NOT NULL)",
    "INSERT INTO p_agboss_v VALUES ('prefixed')",
  ]);
});

afterAll(async () => {
  for (const connection of opened) await connection.onDestroy();
});

const idOf = async (connection: MySqlConnection): Promise<number> =>
  Number(
    (await connection.pool.run("SELECT CONNECTION_ID() AS id")).rows.map(
      (row) => (row as { id: number }).id,
    )[0],
  );

describe("what a statement answers", () => {
  it("rows for a read, counts for a write, the insert's id; a '?' in a literal stays when no parameter is given", async () => {
    const { pool } = open();
    expect((await pool.run("SELECT 'a?b' AS x")).rows).toEqual([{ x: "a?b" }]);
    const write = await pool.run("UPDATE t SET s = 'a?b' WHERE id = 1");
    expect(write).toEqual({ rows: [], affectedRows: 1, insertId: 0 });
    const inserted = await pool.run("INSERT INTO ai (s) VALUES ('x')");
    expect(inserted.insertId).toBeGreaterThan(0);
    expect(await rowsOf(pool, "SELECT 'a?b' AS x")).toEqual([{ x: "a?b" }]);
    expect(await firstRowOf(pool, "SELECT 'a?b' AS x")).toEqual({ x: "a?b" });
    expect(await changesOf(pool, "UPDATE t SET s = 'c?d' WHERE id = 1")).toBe(1);
    expect(await insertIdOf(pool, "INSERT INTO ai (s) VALUES ('e?f')")).toBeGreaterThan(
      inserted.insertId,
    );
    expect(await rawRows(database.url(), "SELECT s FROM t WHERE id = 1")).toEqual([{ s: "c?d" }]);
    // no parameter given: none is bound, the placeholder reaches the server and is refused there
    for (const unbound of [
      pool.run("SELECT ? AS x"),
      rowsOf(pool, "SELECT ? AS x"),
      firstRowOf(pool, "SELECT ? AS x"),
      changesOf(pool, "UPDATE t SET v = ? WHERE id = 1"),
      insertIdOf(pool, "INSERT INTO ai (s) VALUES (?)"),
      pool.withSession((session) => session.run("SELECT ? AS x")),
      pool.withSession((session) => session.runVerbatim("SELECT ? AS x")),
    ])
      expect(Reflect.get(Object(await rejectionOf(unbound)), "errno")).toBe(1064);
    await pool.withSession(async (session) => {
      expect((await session.run("SELECT 'a?b' AS x")).rows).toEqual([{ x: "a?b" }]);
      expect((await session.runVerbatim("SELECT 'a?b' AS x")).rows).toEqual([{ x: "a?b" }]);
    });
  });

  it("flags as booleans, other tiny integers and text as they are; big integers exact; times as text; one statement at a time", async () => {
    const { pool } = open();
    expect((await pool.run("SELECT f, n, c FROM flags ORDER BY f IS NULL, f DESC")).rows).toEqual([
      { f: true, n: 1, c: "1" },
      { f: false, n: 0, c: "0" },
      { f: null, n: null, c: null },
    ]);
    expect((await pool.run("SELECT CAST(9007199254740993 AS SIGNED) AS big")).rows).toEqual([
      { big: "9007199254740993" },
    ]);
    expect((await pool.run("SELECT CAST('2026-01-05 09:00:00' AS DATETIME) AS d")).rows).toEqual([
      { d: "2026-01-05 09:00:00" },
    ]);
    await expect(pool.run("SELECT 1; SELECT 2")).rejects.toThrow(/syntax/iu);
  });

  it("a prefixed pool runs the schema's names on its prefix; a verbatim statement as it is written", async () => {
    const { pool } = open({ tablePrefix: "p_" });
    expect(pool.tablePrefix).toBe("p_");
    expect(pool.prefixed("SELECT w FROM agboss_v")).toBe("SELECT w FROM p_agboss_v");
    expect((await pool.run("SELECT w FROM agboss_v")).rows).toEqual([{ w: "prefixed" }]);
    await pool.withSession(async (session) => {
      expect((await session.runVerbatim("SELECT w FROM agboss_v")).rows).toEqual([{ w: "plain" }]);
    });
  });
});

describe("a session set up once per connection", () => {
  it("the setup's statements run on a connection's first loan only", async () => {
    const connection = open();
    const setOptions = async (): Promise<number> =>
      Number(
        (
          (await connection.pool.run("SHOW SESSION STATUS LIKE 'Com_set_option'")).rows[0] as {
            Value: string;
          }
        ).Value,
      );
    const first = await setOptions();
    for (let loan = 0; loan < 3; loan += 1) await connection.ping();
    expect(await setOptions()).toBe(first);
  });

  it("a connection whose setup fails is destroyed, never kept", async () => {
    const server = await fakeServer("8.0.21");
    try {
      const connection = new MySqlConnection({ url: server.url, poolSize: 1 });
      opened.push(connection);
      await expect(connection.ping()).rejects.toBeInstanceOf(MySqlUnsupportedVersionError);
      for (let look = 0; look < 200 && server.open > 0; look += 1)
        await new Promise((resolve) => setImmediate(resolve));
      expect(server.open).toBe(0);
    } finally {
      await server.close();
    }
  });
});

describe("the transaction a session tracks", () => {
  // `nd.b` has no default: an insert without it is refused with 1364 (HY000), no refusal of the
  // whitelist — unknown outside a transaction, as it is inside one (the transaction rolls back)
  const refused = "INSERT INTO nd (a) VALUES (1)";

  it("unknown outside a transaction, known inside one, unknown again after its COMMIT and after its ROLLBACK", async () => {
    const { pool } = open();
    expect(await rejectionOf(pool.run(refused))).toBeInstanceOf(StoreError.OutcomeUnknown);
    const inside = await rejectionOf(pool.inTransaction((session) => session.run(refused)));
    expect(Reflect.get(Object(inside), "errno")).toBe(1364);
    await pool.inTransaction((session) => session.run("SELECT 1"));
    expect(await rejectionOf(pool.run(refused))).toBeInstanceOf(StoreError.OutcomeUnknown);
    await pool.withSession(async (session) => {
      await session.run("BEGIN");
      await session.run("SELECT 1");
      expect(Reflect.get(Object(await rejectionOf(session.run(refused))), "errno")).toBe(1364);
      expect(Reflect.get(Object(await rejectionOf(session.run(refused))), "errno")).toBe(1364);
      await session.run("ROLLBACK");
      expect(await rejectionOf(session.run(refused))).toBeInstanceOf(StoreError.OutcomeUnknown);
    });
  });

  it("a COMMIT the server refused ends the tracked transaction too", async () => {
    const proxy = await commitCuttingProxy(database.url());
    try {
      const { pool } = open({ url: proxy.url });
      const id = await idOf({ pool } as MySqlConnection);
      proxy.arm(
        "refused:commit",
        (sequence) => errPacket(sequence, 1213, "40001", "Deadlock found when trying to get lock"),
        true,
      );
      const failure = await rejectionOf(
        pool.inTransaction((session) => session.run("SELECT 'refused:commit' AS x")),
      );
      expect(Reflect.get(Object(failure), "errno")).toBe(1213);
      // the same connection, out of the transaction: the refused insert is unknown again
      expect(await idOf({ pool } as MySqlConnection)).toBe(id);
      expect(await rejectionOf(pool.run(refused))).toBeInstanceOf(StoreError.OutcomeUnknown);
      // the same with no ROLLBACK after it: the refused COMMIT itself ended the transaction
      proxy.arm(
        "refused:alone",
        (sequence) => errPacket(sequence, 1213, "40001", "Deadlock found when trying to get lock"),
        true,
      );
      await pool.withSession(async (session) => {
        await session.run("BEGIN");
        await session.run("SELECT 'refused:alone' AS x");
        expect(Reflect.get(Object(await rejectionOf(session.run("COMMIT"))), "errno")).toBe(1213);
        expect(await rejectionOf(session.run(refused))).toBeInstanceOf(StoreError.OutcomeUnknown);
      });
    } finally {
      await proxy.close();
    }
  });

  it("a known error keeps the connection; an unknown outcome, even with the link sound, destroys it", async () => {
    const connection = open();
    const before = await idOf(connection);
    await rejectionOf(connection.pool.run("INSERT INTO t VALUES (1, 0, NULL)"));
    expect(await idOf(connection)).toBe(before);
    expect(await rejectionOf(connection.pool.run(refused))).toBeInstanceOf(
      StoreError.OutcomeUnknown,
    );
    expect(await idOf(connection)).not.toBe(before);
  });
});

describe("a connection past trust", () => {
  it("killed under a statement: the session is broken, every later statement on it rejects with the same error", async () => {
    const connection = open();
    const killer = open();
    await connection.pool.withSession(async (session) => {
      expect(session.isBroken).toBe(false);
      const id = Number(
        (await session.run("SELECT CONNECTION_ID() AS id")).rows.map(
          (row) => (row as { id: number }).id,
        )[0],
      );
      await killer.pool.run(`KILL CONNECTION ${String(id)}`);
      const first = await rejectionOf(session.run("UPDATE t SET v = v + 1 WHERE id = 1"));
      expect(first).toBeInstanceOf(StoreError.OutcomeUnknown);
      expect(session.isBroken).toBe(true);
      expect(await rejectionOf(session.run("SELECT 1"))).toBe(first);
    });
    await expect(connection.ping()).resolves.toBeUndefined();
  });

  it("stuck past the client's timeout: StoreError.CallTimeout, the connection destroyed and the pool of one lends a new one", async () => {
    const connection = open({ commandTimeout: 1000 });
    const before = await idOf(connection);
    expect(await rejectionOf(connection.pool.run("DO SLEEP(3)"))).toBeInstanceOf(
      StoreError.CallTimeout,
    );
    expect(await idOf(connection)).not.toBe(before);
  });
});

describe("a transaction's timeout and its rollback", () => {
  it("a long transaction's statements may run past the command timeout; the next transaction is bounded again", async () => {
    const connection = open({ commandTimeout: 1000 });
    await expect(
      connection.pool.inLongTransaction((session) => session.run("DO SLEEP(2.5)")),
    ).resolves.toEqual({
      rows: [],
      affectedRows: 0,
      insertId: 0,
    });
    expect(
      await rejectionOf(connection.pool.inTransaction((session) => session.run("DO SLEEP(2.5)"))),
    ).toBeInstanceOf(StoreError.CallTimeout);
  });

  it("the work's error rolls the transaction back before the connection goes back to the pool", async () => {
    const { pool } = open();
    const thrown = new Error("the work failed");
    expect(
      await rejectionOf(
        pool.inTransaction(async (session) => {
          await session.run("INSERT INTO ai (s) VALUES ('undone')");
          throw thrown;
        }),
      ),
    ).toBe(thrown);
    // the same pooled connection: it sees no row of the rolled back transaction
    expect((await pool.run("SELECT COUNT(*) AS n FROM ai WHERE s = 'undone'")).rows).toEqual([
      { n: 0 },
    ]);
  });
});

/** The server's id of a raw connection's session. */
async function rawIdOf(connection: mysql.Connection): Promise<number> {
  const [rows] = await connection.query("SELECT CONNECTION_ID() AS id");
  return Number((rows as { id: unknown }[])[0]?.id);
}

/** Whether a statement waits now for a row lock the session `holder` holds. */
async function isWaitedOn(holder: number): Promise<boolean> {
  const [rows] = (await onDatabase(database.url(), [
    `SELECT COUNT(*) AS waiting FROM performance_schema.data_lock_waits w
     JOIN performance_schema.threads t ON t.THREAD_ID = w.BLOCKING_THREAD_ID
     WHERE t.PROCESSLIST_ID = ${String(holder)}`,
  ])) as [{ waiting: unknown }[]];
  return Number(rows[0]?.waiting) > 0;
}

describe("the pool's end", () => {
  it("waits for every connection to close: none is on the server when it resolves", async () => {
    const url = await freshDatabase();
    const connection = new MySqlConnection({ url, poolSize: 2 });
    await Promise.all([
      connection.ping(),
      connection.ping(),
      connection.pool.seeder.run("SELECT 1"),
    ]);
    await connection.onDestroy();
    const [rows] = (await onDatabase(url, [
      "SELECT COUNT(*) AS n FROM information_schema.processlist WHERE db = DATABASE() AND id <> CONNECTION_ID()",
    ])) as [{ n: number }[]];
    expect(rows[0]?.n).toBe(0);
  });

  it.each(["main", "side"] as const)(
    "waits for the %s pool's statement in flight: it resolves only after that statement's connection ends",
    async (which) => {
      const connection = new MySqlConnection({ url: database.url(), poolSize: 1 });
      const holder = await mysql.createConnection({ uri: database.url() });
      await holder.query("START TRANSACTION");
      await holder.query("SELECT v FROM t WHERE id = 1 FOR UPDATE");
      const holderId = await rawIdOf(holder);
      const pool = which === "main" ? connection.pool : connection.pool.seeder;
      const blocked = pool.run("UPDATE t SET v = v WHERE id = 1");
      while (!(await isWaitedOn(holderId))) {
        // the statement is not at the lock yet: ask the server again
      }
      const state = { isEnded: false };
      const ending = connection.onDestroy().then(() => {
        state.isEnded = true;
      });
      // a round trip to the server: an end that did not wait for the pool has resolved by now
      const isStillWaited = await isWaitedOn(holderId);
      const isEndedEarly = state.isEnded;
      await holder.query("ROLLBACK");
      await holder.end();
      await Promise.all([blocked, ending]);

      expect(isStillWaited).toBe(true);
      expect(isEndedEarly).toBe(false);
      expect(state.isEnded).toBe(true);
    },
  );

  it("an idle connection the server ended (the idle bound) leaves the pool quietly; the next statement opens another", async () => {
    const connection = open({ idleInTransactionTimeout: 1000 });
    const before = await idOf(connection);
    await rawRows(database.url(), "DO SLEEP(2.5)");
    expect(await idOf(connection)).not.toBe(before);
  });

  it("an error event on a pooled connection, even a second one after mysql2's own listener, never crashes the process", async () => {
    const connection = open();
    await connection.pool.withSession(async (session) => {
      const driver = session.connection.connection;
      const failure = new Error("the link failed");
      expect(() => {
        driver.emit("error", failure);
        driver.emit("error", failure);
      }).not.toThrow();
    });
    await expect(connection.ping()).resolves.toBeUndefined();
  });

  it("ends both pools; a statement after it is MySqlConnectionClosedError", async () => {
    const connection = new MySqlConnection({ url: database.url(), poolSize: 1 });
    await connection.ping();
    await connection.pool.seeder.run("SELECT 1");
    await connection.onDestroy();
    await connection.onDestroy();
    expect(await rejectionOf(connection.pool.run("SELECT 1"))).toBeInstanceOf(
      MySqlConnectionClosedError,
    );
    expect(await rejectionOf(connection.pool.seeder.run("SELECT 1"))).toBeInstanceOf(
      MySqlConnectionClosedError,
    );
  });
});
