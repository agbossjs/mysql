import { StoreError, StoreOutcomeSource } from "@agboss/core/stores";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MySqlConnection } from "../../src/index.js";
import { isServerAnswer, outcomeOf } from "../../src/connection/outcome.js";
import { onDatabase, testDatabase } from "../support/database.js";
import {
  commitCuttingProxy,
  errPacket,
  type CommitCuttingProxy,
} from "../support/commit-cutting-proxy.js";
import { rawRows } from "../support/history-stores.js";

/**
 * A COMMIT applied whose answer the client never reads (agbossjs/mysql#4; the core's fault scenarios
 * 23 and 23c, agbossjs/agboss#1017, on the MySQL wire): a proxy forwards the COMMIT — InnoDB applies it
 * — and then ends the link with no answer, or with an error packet of its own in place of the
 * server's OK (what a proxy or router sends when its backend link breaks). Both are
 * `StoreError.OutcomeUnknown`: the write committed, and reading either as a definite failure would
 * undo it. Only a server's refusal of the statement itself is known.
 */
const database = testDatabase({ migrated: false });
let proxy: CommitCuttingProxy;
let connection: MySqlConnection;

beforeAll(async () => {
  await onDatabase(database.url(), ["CREATE TABLE charges (id VARCHAR(64) PRIMARY KEY)"]);
  proxy = await commitCuttingProxy(database.url());
  connection = new MySqlConnection({ url: proxy.url, poolSize: 2 });
});

afterAll(async () => {
  await connection.onDestroy();
  await proxy.close();
});

const charged = (id: string) =>
  connection.pool
    .inTransaction((session) => session.run("INSERT INTO charges (id) VALUES (?)", [id]))
    .then(
      () => undefined,
      (error: unknown) => error,
    );

const committed = async (id: string): Promise<boolean> =>
  (await rawRows(database.url(), `SELECT id FROM charges WHERE id = '${id}'`)).length === 1;

describe("a COMMIT applied, its answer kept from the client", () => {
  it("the answer lost (the link ended): StoreError.OutcomeUnknown, the charge committed", async () => {
    proxy.arm("charge:lost");

    const failure = await charged("charge:lost");

    expect(proxy.cuts).toBe(1);
    expect(failure).toBeInstanceOf(StoreError.OutcomeUnknown);
    expect((failure as StoreError.OutcomeUnknown).source).toBe(StoreOutcomeSource.Transport);
    expect(await committed("charge:lost")).toBe(true);
    // the pool lends a sound connection after it
    await expect(connection.ping()).resolves.toBeUndefined();
  });

  it("the answer replaced by a proxy's error of the generic class (HY000): unknown too, never a definite failure", async () => {
    proxy.arm("charge:proxied", (sequence) =>
      errPacket(sequence, 2013, "HY000", "Lost connection to backend server during query"),
    );

    const failure = await charged("charge:proxied");

    expect(proxy.cuts).toBe(2);
    expect(failure).toBeInstanceOf(StoreError.OutcomeUnknown);
    expect(await committed("charge:proxied")).toBe(true);
  });

  it("the answer replaced by an error of the network class (08S01): unknown", async () => {
    proxy.arm("charge:network", (sequence) =>
      errPacket(sequence, 1159, "08S01", "Got timeout reading communication packets"),
    );

    expect(await charged("charge:network")).toBeInstanceOf(StoreError.OutcomeUnknown);
    expect(await committed("charge:network")).toBe(true);
  });

  it("the server's own refusal of a write stays known: a duplicate key outside a transaction", async () => {
    await connection.pool.run("INSERT INTO charges (id) VALUES ('dup')");

    const failure = await connection.pool
      .run("INSERT INTO charges (id) VALUES ('dup')")
      .catch((error: unknown) => error);

    expect(failure).not.toBeInstanceOf(StoreError.OutcomeUnknown);
    expect(Reflect.get(Object(failure), "errno")).toBe(1062);
  });
});

/** A driver error as mysql2 makes one. */
const driverError = (fields: Record<string, unknown>): Error =>
  Object.assign(new Error("server said no"), fields);

describe("which server answers prove a write had no effect", () => {
  it.each([
    ["21000", 1242],
    ["22001", 1406],
    ["23000", 1062],
    ["25006", 1792],
    ["40001", 1213],
    ["42S02", 1146],
    ["44000", 1369],
  ])("SQLSTATE %s (errno %i): a refusal of the statement itself", (sqlState, errno) => {
    expect(isServerAnswer(driverError({ errno, sqlState }))).toBe(true);
  });

  it("a CHECK constraint (3819, class HY000) is a refusal too", () => {
    expect(isServerAnswer(driverError({ errno: 3819, sqlState: "HY000" }))).toBe(true);
  });

  it.each([
    ["HY000", 1180, "ER_ERROR_DURING_COMMIT"],
    ["HY000", 1105, "an unknown error"],
    ["HY000", 2013, "a lost connection"],
    ["08S01", 1158, "a network error"],
    ["XA100", 1402, "another class"],
  ])("SQLSTATE %s (errno %i, %s): proves nothing", (sqlState, errno) => {
    expect(isServerAnswer(driverError({ errno, sqlState }))).toBe(false);
  });

  it("a fatal error, an error without a server errno or without a SQLSTATE proves nothing", () => {
    expect(isServerAnswer(driverError({ errno: 1062, sqlState: "23000", fatal: true }))).toBe(
      false,
    );
    expect(isServerAnswer(driverError({ errno: "1062", sqlState: "23000" }))).toBe(false);
    expect(isServerAnswer(driverError({ errno: 1062 }))).toBe(false);
    expect(isServerAnswer({ errno: 1062, sqlState: "23000" })).toBe(false);
  });

  it("a COMMIT answered HY000 is unknown; inside a transaction before it, the same error is as it is", () => {
    const error = driverError({ errno: 1105, sqlState: "HY000" });
    const statement = { isInTransaction: false, timeout: 1000 };

    expect(outcomeOf(error, { ...statement, sql: "COMMIT" })).toBeInstanceOf(
      StoreError.OutcomeUnknown,
    );
    expect(outcomeOf(error, { ...statement, sql: "UPDATE t SET v = 1" })).toBeInstanceOf(
      StoreError.OutcomeUnknown,
    );
    expect(
      outcomeOf(error, { sql: "UPDATE t SET v = 1", isInTransaction: true, timeout: 1000 }),
    ).toBe(error);
  });
});
