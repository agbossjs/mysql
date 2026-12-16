import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type { MySqlConnection } from "../../src/connection/mysql-connection.js";
import { MySqlMeshRequestRepository } from "../../src/stores/mysql-mesh-request.repository.js";
import { testDatabase, truncateAll } from "../support/database.js";
import { connectionTo, rowsOn } from "./pause-fixtures.js";
import { blockedBefore, finish, openTransaction, type Holder } from "./pause-locks.js";
import { impatientConnection } from "./impatient-pool.js";

/**
 * The mesh requests' retention (`deleteExpired`, agbossjs/mysql#4) locks and removes only the requests it names:
 * a request an attempt holds that has not expired is never waited for. On MySQL 8.4 a `DELETE` by a range of
 * `expires_at` is answered by a scan of the table when the expired requests are a large share of it (it waits
 * for any request held), or by a range that locks the first request past its end.
 */
const database = testDatabase();
const NOW = new Date(50_000);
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

/** `count` answered requests `<prefix>0000`…, expired (at `1000 + i`) or not (at `100000 + i`). */
const requests = (count: number, prefix: string, isFresh: boolean): Promise<unknown> =>
  rowsOn(
    database.url(),
    `INSERT INTO agboss_mesh_requests (tenant_id, peer, idempotency_key, tool, request_hash, attempt_id, created_at,
       expires_at, locked_until, response)
     WITH RECURSIVE n (i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
     SELECT 't', 'p', CONCAT(?, LPAD(i, 4, '0')), 'charge', 'h', 'a1', 0, ${isFresh ? "100000 + i" : "1000 + i"}, 0, '{}'
     FROM n`,
    [count - 1, prefix],
  );

/** A session that changes the request `key` (locked by its key), its transaction left open. */
async function held(key: string, change: string): Promise<Holder> {
  const holder = await openTransaction(database.url());
  await holder.connection.query(
    `UPDATE agboss_mesh_requests SET ${change}
     WHERE tenant_id = 't' AND peer = 'p' AND idempotency_hash = UNHEX(SHA2(?, 256)) AND idempotency_key = ?`,
    [key, key],
  );
  return holder;
}

const keysLeft = async (): Promise<readonly unknown[]> =>
  (
    await rowsOn(
      database.url(),
      "SELECT idempotency_key AS k FROM agboss_mesh_requests ORDER BY idempotency_key",
    )
  ).map((row) => row.k);

const named = (count: number, prefix: string): readonly string[] =>
  Array.from({ length: count }, (_u, i) => `${prefix}${String(i).padStart(4, "0")}`);

describe("the mesh requests' retention beside a request an attempt holds", () => {
  it.each([
    [200, 30],
    [30, 200],
  ])(
    "removes %i expired requests beside %i not expired, the first of them held, without waiting",
    async (expired, fresh) => {
      await requests(expired, "e-", false);
      await requests(fresh, "f-", true);
      await rowsOn(database.url(), "ANALYZE TABLE agboss_mesh_requests");
      // the first request past the range, and a request the scan of the table meets
      const holder = await held("f-0000", "locked_until = locked_until + 1");
      const store = new MySqlMeshRequestRepository(impatientConnection(connect()));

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

  it("waits for a lapsed request an attempt takes over, and keeps it: its lease read again on the locked row", async () => {
    await requests(30, "e-", false);
    await rowsOn(database.url(), "UPDATE agboss_mesh_requests SET response = NULL");
    // the takeover of an unanswered request whose lease lapsed: its lease runs again
    const holder = await held("e-0003", "attempt_id = 'a2', locked_until = 1000000000");
    const store = new MySqlMeshRequestRepository(connect());

    const sweeping = store.deleteExpired(NOW);
    const isBlocked = await blockedBefore(database.url(), holder.id, sweeping);
    await finish(holder, "COMMIT");

    expect(isBlocked).toBe(true);
    expect(await sweeping).toBe(29);
    expect(await keysLeft()).toEqual(["e-0003"]);
  });
});
