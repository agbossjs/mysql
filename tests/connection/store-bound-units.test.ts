import { StoreError, StoreOutcomeSource } from "@agboss/core/stores";
import { describe, expect, it } from "vitest";
import { MySqlParameterError, MySqlSettingsError } from "../../src/index.js";
import { settingsOfResolved, timeoutSettingsOf } from "../../src/connection/driver-settings.js";
import {
  isCommandTimeout,
  isCommit,
  isLostConnection,
  operationOf,
  outcomeOf,
} from "../../src/connection/outcome.js";
import { connectTimeoutOf, DEFAULT_CONNECT_TIMEOUT } from "../../src/connection/pool-options.js";
import { isSupportedVersion, sessionStatementsOf } from "../../src/connection/server-session.js";
import {
  checkedParameters,
  isBegin,
  isEnd,
  MAX_CACHED_STATEMENTS,
  prefixedOf,
} from "../../src/connection/session.js";
import {
  checkedPoolSizeOf,
  checkedTablePrefixOf,
  checkedTimeoutOf,
} from "../../src/connection/settings.js";
import type { Milliseconds } from "@agboss/core/units";

/**
 * The bound of every store call, by its pure parts (agbossjs/mysql#4, the `store-bound` mutation
 * shard): the session's statements, the version check, the URL's connect timeout, the parameters a
 * statement binds, the transaction tracking, which errors are a timeout, a lost connection or an
 * unknown outcome, and the settings with their ranges and messages.
 */

const errorOf = (fields: Record<string, unknown>): Error =>
  Object.assign(new Error("driver"), fields);

const messageOf = (call: () => unknown): string => {
  try {
    call();
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error("it did not throw");
};

describe("the session's statements", () => {
  it("the command timeout as the lock wait (whole seconds, rounded up, 1 at least) and the read bound; the idle bound as wait_timeout", () => {
    expect(sessionStatementsOf(2500, 10_000)).toEqual([
      "SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED",
      "SET SESSION time_zone = '+00:00', sql_mode = 'STRICT_TRANS_TABLES,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION', innodb_lock_wait_timeout = 3, max_execution_time = 2500, wait_timeout = 10",
    ]);
    expect(sessionStatementsOf(100, 100)[1]).toContain(
      "innodb_lock_wait_timeout = 1, max_execution_time = 100, wait_timeout = 1",
    );
  });
});

describe("the version check", () => {
  it.each([
    ["8.0.22", true],
    ["8.4.3", true],
    ["8.10.0", true],
    ["10.0.0", true],
    ["9.1.0-commercial", true],
    ["8.0.21", false],
    ["5.7.44-log", false],
    ["MySQL 8.4.0", false],
    ["8.4.0-MariaDB", false],
    ["11.4.2-MariaDB-log", false],
    ["8.4", false],
  ])("%s → %s", (version, supported) => {
    expect(isSupportedVersion(version)).toBe(supported);
  });
});

describe("the URL's connect timeout", () => {
  it("a positive whole connectTimeout; else the default", () => {
    expect(DEFAULT_CONNECT_TIMEOUT).toBe(10_000);
    expect(connectTimeoutOf("mysql://u:p@h:3306/db?connectTimeout=2500")).toBe(2500);
    expect(connectTimeoutOf("mysql://u:p@h:3306/db?connectTimeout=1")).toBe(1);
    expect(connectTimeoutOf("mysql://u:p@h:3306/db")).toBe(DEFAULT_CONNECT_TIMEOUT);
    for (const bad of ["0", "-5", "1.5", "abc", ""])
      expect(connectTimeoutOf(`mysql://u:p@h:3306/db?connectTimeout=${bad}`)).toBe(
        DEFAULT_CONNECT_TIMEOUT,
      );
    expect(connectTimeoutOf("not a url")).toBe(DEFAULT_CONNECT_TIMEOUT);
  });
});

describe("the prefix's rewrite and its cache", () => {
  it("no prefix: the statement as it is, nothing cached", () => {
    const cache = new Map<string, string>();
    const prefixed = prefixedOf("", cache);
    expect(prefixed("SELECT a FROM agboss_t")).toBe("SELECT a FROM agboss_t");
    expect(cache.size).toBe(0);
  });

  it("a prefix: every schema name rewritten, the same answer from the cache, which keeps at most its bound", () => {
    const cache = new Map<string, string>();
    const prefixed = prefixedOf("p_", cache);
    expect(prefixed("SELECT a FROM agboss_t JOIN agboss_u")).toBe(
      "SELECT a FROM p_agboss_t JOIN p_agboss_u",
    );
    expect(cache.size).toBe(1);
    expect(prefixed("SELECT a FROM agboss_t JOIN agboss_u")).toBe(
      "SELECT a FROM p_agboss_t JOIN p_agboss_u",
    );
    for (let n = 0; n < MAX_CACHED_STATEMENTS + 5; n += 1)
      expect(prefixed(`SELECT ${String(n)} FROM agboss_t`)).toBe(
        `SELECT ${String(n)} FROM p_agboss_t`,
      );
    expect(MAX_CACHED_STATEMENTS).toBe(1000);
    expect(cache.size).toBe(MAX_CACHED_STATEMENTS);
  });
});

describe("the parameters a statement binds", () => {
  it("plain values pass as they are", () => {
    const buffer = Buffer.from("x");
    expect(checkedParameters([null, "s", "", true, false, 1, 0, -2.5, 3n, buffer])).toEqual([
      null,
      "s",
      "",
      true,
      false,
      1,
      0,
      -2.5,
      3n,
      buffer,
    ]);
  });

  it.each([
    [undefined, "undefined"],
    [[1], "an array"],
    [{ a: 1 }, "object"],
    [new Date(0), "object"],
    [Number.NaN, "NaN"],
    [Number.POSITIVE_INFINITY, "Infinity"],
    [() => 1, "function"],
    [Symbol("s"), "symbol"],
  ])("refuses %s, naming its place and kind", (value, kind) => {
    const error = (() => {
      try {
        checkedParameters(["ok", value]);
      } catch (thrown) {
        return thrown;
      }
      return undefined;
    })();
    expect(error).toBeInstanceOf(MySqlParameterError);
    expect((error as Error).message).toContain("2");
    expect((error as Error).message).toContain(kind);
  });
});

describe("the transaction tracking", () => {
  it("a statement that begins or ends a transaction, by its first word only", () => {
    for (const begin of ["START TRANSACTION", "  start   transaction", "BEGIN", "\nbegin work"])
      expect(isBegin(begin)).toBe(true);
    for (const other of ["SELECT 'begin'", "xbegin", "startXtransaction", "STARTTRANSACTION"])
      expect(isBegin(other)).toBe(false);
    for (const end of ["COMMIT", "  commit", "ROLLBACK", "\trollback"])
      expect(isEnd(end)).toBe(true);
    for (const other of ["SELECT 'commit'", "recommit", "xrollback", "UPDATE t SET c = 'commit'"])
      expect(isEnd(other)).toBe(false);
    for (const commit of ["COMMIT", "  commit"]) expect(isCommit(commit)).toBe(true);
    for (const other of ["ROLLBACK", "recommit", "SELECT 'commit'"])
      expect(isCommit(other)).toBe(false);
  });
});

describe("which errors are a timeout, a lost connection or an unknown outcome", () => {
  const clientTimeout = errorOf({ code: "PROTOCOL_SEQUENCE_TIMEOUT" });

  it("a timeout: the client's own, the server's lock wait or read bound", () => {
    expect(isCommandTimeout(clientTimeout)).toBe(true);
    expect(isCommandTimeout(errorOf({ errno: 1205 }))).toBe(true);
    expect(isCommandTimeout(errorOf({ errno: 3024 }))).toBe(true);
    expect(isCommandTimeout(errorOf({ errno: 1062, code: "ER_DUP_ENTRY" }))).toBe(false);
  });

  it("a connection past use: fatal, stuck on a client timeout (or caused by one), or of unknown outcome", () => {
    expect(isLostConnection(errorOf({ fatal: true }))).toBe(true);
    expect(isLostConnection(clientTimeout)).toBe(true);
    expect(isLostConnection(errorOf({ cause: clientTimeout }))).toBe(true);
    expect(
      isLostConnection(
        new StoreError.OutcomeUnknown({
          store: "s",
          operation: "o",
          source: StoreOutcomeSource.Transport,
        }),
      ),
    ).toBe(true);
    expect(isLostConnection(errorOf({ fatal: false, errno: 4031 }))).toBe(true);
    expect(isLostConnection(errorOf({ fatal: false, errno: 1062 }))).toBe(false);
    expect(isLostConnection(errorOf({ cause: errorOf({ fatal: true }) }))).toBe(false);
    expect(isLostConnection({ fatal: true })).toBe(false);
  });

  it("the operation's name: the first three words, at most 60 characters", () => {
    expect(operationOf("  UPDATE   agboss_t\n SET v = 1 WHERE id = 2")).toBe("UPDATE agboss_t SET");
    expect(operationOf("x".repeat(100))).toBe("x".repeat(60));
  });

  it("a timeout of any statement is StoreError.CallTimeout, named and bounded", () => {
    const timeout = outcomeOf(clientTimeout, {
      sql: "SELECT a FROM t",
      isInTransaction: false,
      timeout: 1500,
    });
    expect(timeout).toBeInstanceOf(StoreError.CallTimeout);
    expect(timeout).toMatchObject({
      store: "MySqlConnection",
      operation: "SELECT a FROM",
      source: StoreOutcomeSource.Command,
    });
  });

  it("a lost write outside a transaction is unknown; a lost read or session command is as it is", () => {
    const lost = errorOf({ fatal: true, code: "PROTOCOL_CONNECTION_LOST" });
    const outside = { isInTransaction: false, timeout: 1000 };
    const unknown = outcomeOf(lost, { ...outside, sql: "RESET PERSIST" });
    expect(unknown).toBeInstanceOf(StoreError.OutcomeUnknown);
    expect(unknown).toMatchObject({ store: "MySqlConnection", operation: "RESET PERSIST" });
    expect(outcomeOf(lost, { ...outside, sql: "INSERT INTO t VALUES (1)" })).toBeInstanceOf(
      StoreError.OutcomeUnknown,
    );
    for (const read of [
      "SELECT 1",
      "  show tables",
      "SET @a = 1",
      "START TRANSACTION",
      "BEGIN",
      "ROLLBACK",
      "DO 1",
    ])
      expect(outcomeOf(lost, { ...outside, sql: read })).toBe(lost);
    expect(
      outcomeOf(lost, { sql: "INSERT INTO t VALUES (1)", isInTransaction: true, timeout: 1 }),
    ).toBe(lost);
  });
});

describe("the settings and their ranges", () => {
  it("a table prefix, a timeout, a pool size: the edges accepted, past them refused with what is wrong", () => {
    expect(checkedTimeoutOf("commandTimeout", 100)).toBe(100);
    expect(checkedTimeoutOf("commandTimeout", 30_000)).toBe(30_000);
    expect(checkedPoolSizeOf(1)).toBe(1);
    expect(checkedPoolSizeOf(100)).toBe(100);
    expect(messageOf(() => checkedTablePrefixOf("Bad"))).toBe(
      "the table prefix must be at most 32 lowercase letters, digits and _ (e.g. billing_)",
    );
    expect(messageOf(() => checkedTimeoutOf("idleInTransactionTimeout", 30_001))).toBe(
      "idleInTransactionTimeout must be a whole number of milliseconds from 100 to 30000, got 30001",
    );
    expect(messageOf(() => checkedPoolSizeOf(101))).toBe(
      "poolSize must be a whole number from 1 to 100, got 101",
    );
    expect(() => checkedPoolSizeOf(0)).toThrow(MySqlSettingsError);
  });

  it("the driver's timeouts as settings fields: only those given", () => {
    expect(Object.keys(timeoutSettingsOf(undefined))).toEqual([]);
    expect(timeoutSettingsOf({ commandTimeout: 2000 as Milliseconds })).toStrictEqual({
      commandTimeout: 2000,
    });
    expect(timeoutSettingsOf({ idleInTransactionTimeout: 3000 as Milliseconds })).toStrictEqual({
      idleInTransactionTimeout: 3000,
    });
  });

  it("the resolved settings: the url a secret, every field checked, each refusal saying what is wrong", () => {
    const url = { reveal: () => "mysql://u:p@h/db" };
    for (const notSecret of ["mysql://u:p@h/db", null, {}, { reveal: "mysql://u:p@h/db" }])
      expect(messageOf(() => settingsOfResolved({ kind: "mysql", url: notSecret }))).toBe(
        "the MySQL driver's settings are wrong — the driver's url must be a secret(…)",
      );
    expect(messageOf(() => settingsOfResolved({ kind: "redis", url: "plain" }))).toMatch(
      /^the MySQL driver's settings are wrong — .+; the driver's url must be a secret\(…\)$/u,
    );
    expect(messageOf(() => settingsOfResolved({ kind: "mysql", url: { reveal: () => "" } }))).toBe(
      "the driver's url is empty",
    );
    expect(
      messageOf(() => settingsOfResolved({ kind: "mysql", url, commandTimeout: 50 })),
    ).toContain("commandTimeout must be a whole number");
    expect(
      messageOf(() => settingsOfResolved({ kind: "mysql", url, idleInTransactionTimeout: 50 })),
    ).toContain("idleInTransactionTimeout must be a whole number");
  });
});
