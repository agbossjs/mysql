import { StoreClock, StoreTimeSource } from "@agboss/core";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type { MySqlConnection } from "../../src/connection/mysql-connection.js";
import { MySqlOutboundCallRepository } from "../../src/stores/mysql-outbound-call.repository.js";
import { testDatabase, truncateAll } from "../support/database.js";
import { connectionTo, rowsOn } from "./pause-fixtures.js";
import { blockedBefore, finish, openTransaction, type Holder } from "./pause-locks.js";
import { impatientConnection } from "./impatient-pool.js";

/**
 * The outbound calls' retention (`deleteExpired`, agbossjs/mysql#4) locks and removes only the calls it names: a
 * call a move holds that has not expired is never waited for. On MySQL 8.4 a `DELETE` by a range of `expires_at`
 * is answered by a scan of the table when the expired calls are a large share of it (it waits for any call held),
 * or by a range that locks the first call past its end.
 */
const database = testDatabase();
const NOW = new Date(50_000);
const clock = new StoreClock(StoreTimeSource.Database);
const connections: MySqlConnection[] = [];

const connect = (): MySqlConnection => {
  const connection = connectionTo(database.url(), 4);
  connections.push(connection);
  return connection;
};

beforeEach(() => truncateAll(database.url()));

afterAll(async () => {
  for (const connection of connections) await connection.onDestroy();
});

/** `count` ended calls `<prefix>0000`…, expired (at `1000 + i`) or not (at `100000 + i`, the first past `NOW`). */
const calls = (count: number, prefix: string, isFresh: boolean): Promise<unknown> =>
  rowsOn(
    database.url(),
    `INSERT INTO agboss_outbound_calls (scope_key, idempotency_key, name, tenant_id, root_execution_id, status,
       attempt, attempt_owner, expires_at, record)
     WITH RECURSIVE n (i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
     SELECT 't:root', CONCAT(?, LPAD(i, 4, '0')), 'charge', 't', 'root', 'failed', 1, 'owner-1', ${isFresh ? "100000 + i" : "1000 + i"}, '{}'
     FROM n`,
    [count - 1, prefix],
  );

/** A session that holds the call `key` as a move does: locked by its key, then changed by its id. */
async function held(key: string, change: string): Promise<Holder> {
  const holder = await openTransaction(database.url());
  await holder.connection.query(
    "SELECT id FROM agboss_outbound_calls WHERE idempotency_key = ? FOR UPDATE",
    [key],
  );
  await holder.connection.query(
    `UPDATE agboss_outbound_calls SET ${change} WHERE idempotency_key = ?`,
    [key],
  );
  return holder;
}

const keysLeft = async (): Promise<readonly unknown[]> =>
  (
    await rowsOn(
      database.url(),
      "SELECT idempotency_key AS k FROM agboss_outbound_calls ORDER BY idempotency_key",
    )
  ).map((row) => row.k);

const named = (count: number, prefix: string): readonly string[] =>
  Array.from({ length: count }, (_u, i) => `${prefix}${String(i).padStart(4, "0")}`);

describe("the outbound calls' retention beside a call a move holds", () => {
  it.each([
    [200, 30],
    [30, 200],
  ])(
    "removes %i expired calls beside %i not expired, the first of them held, without waiting",
    async (expired, fresh) => {
      await calls(expired, "e-", false);
      await calls(fresh, "f-", true);
      await rowsOn(database.url(), "ANALYZE TABLE agboss_outbound_calls");
      // the first call past the range, and a call the scan of the table meets
      const holder = await held("f-0000", "attempt = attempt + 1");
      const store = new MySqlOutboundCallRepository(impatientConnection(connect()), clock);

      let removed: number;
      try {
        removed = await store.deleteExpired(NOW);
      } finally {
        await finish(holder, "ROLLBACK");
      }

      expect(removed).toBe(expired);
      expect(await keysLeft()).toEqual(named(fresh, "f-"));
    },
  );

  it("waits for an expired call a move claims again, and keeps it: its expiry read again on the locked row", async () => {
    await calls(30, "e-", false);
    // a failed call claimed again for a new attempt: pending, no expiry
    const holder = await held("e-0003", "status = 'pending', expires_at = NULL");
    const store = new MySqlOutboundCallRepository(connect(), clock);

    const sweeping = store.deleteExpired(NOW);
    const isBlocked = await blockedBefore(database.url(), holder.id, sweeping);
    await finish(holder, "COMMIT");

    expect(isBlocked).toBe(true);
    expect(await sweeping).toBe(29);
    expect(await keysLeft()).toEqual(["e-0003"]);
  });
});
