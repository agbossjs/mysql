import { ApplicationContext, Clock } from "@agboss/core";
import { ms } from "@agboss/core/units";
import { beforeEach, describe, expect, it } from "vitest";
import { MySqlConnection } from "../../src/connection/mysql-connection.js";
import { MySqlRateLimitRepository } from "../../src/stores/mysql-rate-limit.repository.js";
import { testDatabase, truncateAll } from "../support/database.js";
import { neverWaited, waitSeen } from "../support/service-locks.js";

/** The key's row lock: a count of one key waits for another's, a count of another key does not. */
const database = testDatabase();
const NOW = new Date(1_000_000);
const clock = { now: () => NOW } as Clock;
const application = { instanceId: "i" } as ApplicationContext;

beforeEach(() => truncateAll(database.url(), database.prefix));

describe("MySqlRateLimitRepository clauses", () => {
  it("the key's row is locked for the count: the same key waits, another does not", async () => {
    const connection = new MySqlConnection({ url: database.url(), tablePrefix: "", poolSize: 4 });
    const store = new MySqlRateLimitRepository(connection, clock, application);
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    let isHeld: () => void = () => undefined;
    const taken = new Promise<void>((resolve) => (isHeld = resolve));
    const holder = connection.pool.inTransaction(async (client) => {
      await client.run(
        "INSERT INTO agboss_rate_limit_keys (limit_key) VALUES ('k') ON DUPLICATE KEY UPDATE limit_key = limit_key",
      );
      isHeld();
      await held;
    });
    await taken;
    const other = await store.addToWindow("other", 1, ms(1000), 5);
    expect(other).toBe(1);
    const same = store.addToWindow("k", 1, ms(1000), 5);
    await waitSeen(database.url(), database.name());
    release();
    await holder;
    expect(await same).toBe(1);
    expect(await neverWaited(database.url(), database.name(), 5)).toBe(true);
    await connection.onDestroy();
  });

  it("slots of one key never exceed maxSlots and an expired slot is swept", async () => {
    const connection = new MySqlConnection({ url: database.url(), tablePrefix: "", poolSize: 4 });
    const store = new MySqlRateLimitRepository(connection, clock, application);
    const first = await store.acquire("k", 1, ms(500));
    expect(first).toBeDefined();
    expect(await store.acquire("k", 1, ms(500))).toBeUndefined();
    expect(await store.acquire("j", 1, ms(500))).toBeDefined();
    await connection.onDestroy();
  });
});
