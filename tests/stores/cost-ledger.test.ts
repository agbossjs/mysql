import { BudgetScope, type CostCounter, type LedgerEntry } from "@agboss/core";
import { StoreError } from "@agboss/core/stores";
import mysql from "mysql2/promise";
import { beforeEach, describe, expect, it } from "vitest";
import { MySqlConnection } from "../../src/connection/mysql-connection.js";
import { MySqlLedgerMarkMissingError } from "../../src/errors.js";
import { MySqlCostLedgerRepository } from "../../src/stores/mysql-cost-ledger.repository.js";
import { testDatabase, truncateAll } from "../support/database.js";
import { raw, rawRows } from "../support/history-stores.js";
import { waitSeen } from "../support/service-locks.js";

/**
 * The clauses the ledger's safety rests on (agbossjs/agboss#727, #771): the pruning mark's share
 * lock (a prune waits for a save in flight), a ledger id longer than its column refused rather than
 * dropped, the mark's seed, a missing mark failing the save.
 */
const database = testDatabase();
const counter: CostCounter = {
  budget: "b",
  scope: BudgetScope.Tenant,
  key: "t",
  period: "2026-12-12",
};
const entry = (ledgerId: string, madeAt = new Date(5000)): LedgerEntry =>
  ({ ledgerId, costUsd: 1.5, inputTokens: 2, outputTokens: 3, madeAt }) as LedgerEntry;

beforeEach(() => truncateAll(database.url(), database.prefix));

const open = () => {
  const connection = new MySqlConnection({ url: database.url(), tablePrefix: "", poolSize: 4 });
  return { connection, ledger: new MySqlCostLedgerRepository(connection) };
};

describe("MySqlCostLedgerRepository clauses", () => {
  it("a prune waits for a save that holds the mark for share", async () => {
    const { connection, ledger } = open();
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    let shared: () => void = () => undefined;
    const isShared = new Promise<void>((resolve) => (shared = resolve));
    const locked = connection.pool.inTransaction(async (client) => {
      await client.run(
        "SELECT pruned_before FROM agboss_cost_entries_pruned WHERE id = 1 FOR SHARE",
      );
      shared();
      await held;
    });
    // the save's share lock is held before the prune starts: the prune is what waits
    await isShared;
    const prune = ledger.deleteByMadeAtBefore(new Date(10_000));
    await waitSeen(database.url(), database.name());
    release();
    await Promise.all([locked, prune]);
    const [row] = await rawRows(
      database.url(),
      "SELECT pruned_before AS p FROM agboss_cost_entries_pruned",
    );
    expect(Number(row?.p)).toBe(10_000);
    await connection.onDestroy();
  });

  it("a ledger id longer than its column fails the save and counts nothing", async () => {
    const { connection, ledger } = open();
    await expect(ledger.saveAll([counter], [entry("x".repeat(256))])).rejects.toThrow();
    expect((await ledger.findUsageByCounter(counter)).spent).toBe(0);
    await connection.onDestroy();
  });

  it("a replayed entry adds nothing, a new one adds once", async () => {
    const { connection, ledger } = open();
    await ledger.saveAll([counter], [entry("a")]);
    await ledger.saveAll([counter], [entry("a"), entry("b")]);
    expect(await ledger.findUsageByCounter(counter)).toEqual({ spent: 3, tokens: 10 });
    await connection.onDestroy();
  });

  it("an entry made before the mark and not held refuses the whole save", async () => {
    const { connection, ledger } = open();
    await ledger.deleteByMadeAtBefore(new Date(9000));
    await expect(
      ledger.saveAll([counter], [entry("a", new Date(1)), entry("b", new Date(9500))]),
    ).rejects.toBeInstanceOf(StoreError.LedgerEntryExpired);
    expect((await ledger.findUsageByCounter(counter)).spent).toBe(0);
    await connection.onDestroy();
  });

  it("without its mark row a save fails and adds nothing", async () => {
    const { connection, ledger } = open();
    await raw(database.url(), "DELETE FROM agboss_cost_entries_pruned");
    await expect(ledger.saveAll([counter], [entry("a")])).rejects.toBeInstanceOf(
      MySqlLedgerMarkMissingError,
    );
    expect((await ledger.findUsageByCounter(counter)).spent).toBe(0);
    await connection.onDestroy();
  });

  it("a save waits for a prune that holds the mark, then reads the mark it raised", async () => {
    const { connection, ledger } = open();
    const holder = await mysql.createConnection({ uri: database.url() });
    await holder.query("START TRANSACTION");
    await holder.query("UPDATE agboss_cost_entries_pruned SET pruned_before = 10000 WHERE id = 1");
    const save = ledger
      .saveAll([counter], [entry("late", new Date(5000))])
      .catch((e: unknown) => e);
    await waitSeen(database.url(), database.name());
    await holder.query("COMMIT");
    await holder.end();
    expect(await save).toBeInstanceOf(StoreError.LedgerEntryExpired);
    expect((await ledger.findUsageByCounter(counter)).spent).toBe(0);
    await connection.onDestroy();
  });

  it("an entry made before the mark that the table still holds is a replay, adding nothing", async () => {
    const { connection, ledger } = open();
    await raw(
      database.url(),
      "INSERT INTO agboss_cost_entries (ledger_id, made_at) VALUES ('old', 1000)",
    );
    await raw(
      database.url(),
      "UPDATE agboss_cost_entries_pruned SET pruned_before = 5000 WHERE id = 1",
    );
    await ledger.saveAll([counter], [entry("old", new Date(1000)), entry("new", new Date(6000))]);
    expect(await ledger.findUsageByCounter(counter)).toEqual({ spent: 1.5, tokens: 5 });
    await connection.onDestroy();
  });

  it("one id given twice in a save counts once, by its first entry", async () => {
    const { connection, ledger } = open();
    const second = { ...entry("a"), costUsd: 9, inputTokens: 100 } as LedgerEntry;
    await ledger.saveAll([counter], [entry("a"), second]);
    expect(await ledger.findUsageByCounter(counter)).toEqual({ spent: 1.5, tokens: 5 });
    await connection.onDestroy();
  });

  it("a counter given twice in a save counts twice", async () => {
    const { connection, ledger } = open();
    await ledger.saveAll([counter, counter], [entry("a")]);
    expect(await ledger.findUsageByCounter(counter)).toEqual({ spent: 3, tokens: 10 });
    await connection.onDestroy();
  });

  it("a save with no entries writes nothing, not even a counter at zero", async () => {
    const { connection, ledger } = open();
    await ledger.saveAll([counter], []);
    expect(await rawRows(database.url(), "SELECT * FROM agboss_cost_counters")).toEqual([]);
    await connection.onDestroy();
  });

  it("concurrent saves of the same entries and counters given in opposite orders never deadlock", async () => {
    const a = open();
    const b = open();
    const other: CostCounter = { ...counter, key: "u" };
    for (let round = 0; round < 25; round += 1) {
      const [x, y] = [entry(`x-${String(round)}`), entry(`y-${String(round)}`)];
      await Promise.all([
        a.ledger.saveAll([counter, other], [x, y]),
        b.ledger.saveAll([other, counter], [y, x]),
      ]);
    }
    expect((await a.ledger.findUsageByCounter(counter)).spent).toBe(75);
    await a.connection.onDestroy();
    await b.connection.onDestroy();
  });

  it("concurrent saves of different entries adding to the same counters in opposite orders never deadlock", async () => {
    const a = open();
    const b = open();
    const counters = ["k1", "k2", "k3", "k4"].map((key): CostCounter => ({ ...counter, key }));
    for (let round = 0; round < 25; round += 1)
      await Promise.all([
        a.ledger.saveAll(counters, [entry(`a-${String(round)}`)]),
        b.ledger.saveAll([...counters].reverse(), [entry(`b-${String(round)}`)]),
      ]);
    expect((await a.ledger.findUsageByCounter(counters[0] ?? counter)).spent).toBe(75);
    await a.connection.onDestroy();
    await b.connection.onDestroy();
  });

  it("ping answers on an open connection and rejects on a closed one", async () => {
    const { connection, ledger } = open();
    await expect(ledger.ping()).resolves.toBeUndefined();
    await connection.onDestroy();
    await expect(ledger.ping()).rejects.toThrow(/closed/u);
  });
});
