import { InterruptMode } from "@agboss/core";
import { seconds } from "@agboss/core/units";
import { describe, expect, it } from "vitest";
import type { Queryable } from "../../src/connection/query.js";
import {
  heldFence,
  inheritFence,
  lockedFence,
  rootTokenOf,
  seedFence,
  SHARE_LOCK,
  WRITE_LOCK,
} from "../../src/stores/tree-fence.js";
import { testDatabase } from "../support/database.js";
import { rawRows } from "../support/history-stores.js";
import { marksOn } from "../support/mark-stores.js";
import { waitSeen } from "../support/service-locks.js";
import mysql from "mysql2/promise";

/**
 * The tree's fence row on a real MySQL (agbossjs/agboss#1336): the marks are on `agboss_tree_fences`,
 * not on the root's lease row, so a pause's fence follows the root lease's token whichever of the two
 * writes comes first — an `Immediate` pause raises it to the token as it is, a lease taken back
 * under the pause inherits it in its own transaction, and the two racing in either order never leave
 * the new token unfenced.
 */
const database = testDatabase();
const tree = (root: string, tenantId = "acme") => ({ tenantId, rootExecutionId: root });

const fenceOf = async (root: string) =>
  (
    await rawRows(
      database.url(),
      `SELECT fenced_through_token, is_externally_paused FROM agboss_tree_fences WHERE tenant_id = 'acme' AND root_execution_id = '${root}'`,
    )
  )[0];

describe("the fence of a pause follows the root lease's token", () => {
  it("a pause fences the token the root holds; a reclaim under it inherits the fence at the new token", async () => {
    const { leases } = marksOn(database);
    const held = await leases.acquire("acme", "fence-1", seconds(60));
    await leases.requestPause(tree("fence-1"), { mode: InterruptMode.Immediate });
    expect((await fenceOf("fence-1"))?.fenced_through_token).toBe(held?.token);

    const reclaimed = held === undefined ? undefined : await leases.reclaim(held, seconds(60));

    expect(reclaimed?.token).toBe((held?.token ?? 0) + 1);
    expect((await fenceOf("fence-1"))?.fenced_through_token).toBe(reclaimed?.token);
  });

  it("an after-step pause fences nothing, and a reclaim does not raise a fence there is none of", async () => {
    const { leases } = marksOn(database);
    const held = await leases.acquire("acme", "fence-2", seconds(60));
    await leases.requestPause(tree("fence-2"), { mode: InterruptMode.AfterStep });
    if (held !== undefined) await leases.reclaim(held, seconds(60));

    expect((await fenceOf("fence-2"))?.fenced_through_token).toBeNull();
  });

  it("a reclaim of a tree that has no fence row seeds one with no mark: nothing is fenced", async () => {
    const { leases } = marksOn(database);
    const held = await leases.acquire("acme", "fence-none", seconds(60));
    if (held === undefined) throw new Error("no lease");

    await leases.reclaim(held, seconds(60));

    // the row a pause seeding it a moment later would wait on (agbossjs/mysql#3): seeded, never marked
    expect(await fenceOf("fence-none")).toMatchObject({
      fenced_through_token: null,
      is_externally_paused: 0,
    });
  });

  it("a pause racing a reclaim, in either order, leaves the reclaimed token fenced", async () => {
    for (let round = 0; round < 10; round += 1) {
      const root = `fence-race-${String(round)}`;
      const { leases } = marksOn(database);
      const held = await leases.acquire("acme", root, seconds(60));
      if (held === undefined) throw new Error("the lease was not taken");
      const [, reclaimed] = await Promise.all([
        marksOn(database, "instance-2").leases.requestPause(tree(root), {
          mode: InterruptMode.Immediate,
        }),
        leases.reclaim(held, seconds(60)),
      ]);

      expect((await fenceOf(root))?.fenced_through_token).toBeGreaterThanOrEqual(
        reclaimed?.token ?? held.token,
      );
    }
  });

  it("a cancel before the first take seeds the fence row only: the first take is token 1, no takeover", async () => {
    const { leases } = marksOn(database);
    await leases.requestCancel(tree("fence-3"));

    const taken = await leases.acquire("acme", "fence-3", seconds(60));

    expect(taken?.token).toBe(1);
    expect(taken?.takenOverFrom).toBeUndefined();
    expect(await leases.isCancelRequested(tree("fence-3"))).toBe(true);
  });
});

describe("the fence row's seed and locks", () => {
  it("seedFence seeds the row of a tree with none, and keeps the row a tree has", async () => {
    const { connection } = marksOn(database);

    await connection.pool.inTransaction((client) => seedFence(client, tree("seeded")));
    await rawRows(
      database.url(),
      "UPDATE agboss_tree_fences SET hold_epoch = 5 WHERE root_execution_id = 'seeded'",
    );
    await connection.pool.inTransaction((client) => seedFence(client, tree("seeded")));

    expect(
      await rawRows(
        database.url(),
        "SELECT tenant_id, hold_epoch FROM agboss_tree_fences WHERE root_execution_id = 'seeded'",
      ),
    ).toEqual([{ tenant_id: "acme", hold_epoch: 5 }]);
  });

  it("a shared read seeds the row of a tree with none and answers it; a tree is its tenant's own", async () => {
    const { connection } = marksOn(database);
    await rawRows(
      database.url(),
      "INSERT INTO agboss_tree_fences (tenant_id, root_execution_id, hold_epoch) VALUES ('other', 'shared-seed', 9)",
    );

    const row = await connection.pool.inTransaction((client) =>
      lockedFence(client, tree("shared-seed"), "tenant_id, hold_epoch", SHARE_LOCK),
    );

    expect(row).toEqual({ tenant_id: "acme", hold_epoch: 0 });
  });

  it("a write lock read waits for another's write lock, and a share lock read for a write lock", async () => {
    const { connection } = marksOn(database);
    for (const lock of [WRITE_LOCK, SHARE_LOCK]) {
      const root = `locked-${lock}`;
      await connection.pool.inTransaction((client) => seedFence(client, tree(root)));
      const holder = await mysql.createConnection({ uri: database.url() });
      await holder.query("START TRANSACTION");
      await holder.query(
        `SELECT 1 FROM agboss_tree_fences WHERE root_execution_id = '${root}' FOR UPDATE`,
      );

      const read = connection.pool.inTransaction((client) =>
        lockedFence(client, tree(root), "1 AS one", lock),
      );
      await waitSeen(database.url(), database.name());
      await holder.query("COMMIT");
      await holder.end();

      expect(await read).toEqual({ one: 1 });
    }
  });

  it("the root lease's token is the tenant's own root's, and 0 for a root with no lease", async () => {
    const { connection, leases } = marksOn(database);
    await leases.acquire("other", "root-token", seconds(60));
    const mine = await leases.acquire("acme", "root-token", seconds(60));
    if (mine !== undefined) await leases.release(mine);
    await leases.acquire("acme", "root-token", seconds(60));

    expect(await rootTokenOf(connection.pool, tree("root-token"))).toBe(2);
    expect(await rootTokenOf(connection.pool, tree("root-token", "other"))).toBe(1);
    expect(await rootTokenOf(connection.pool, tree("root-no-lease"))).toBe(0);
  });
});

/** `client` that records each statement it is sent, then runs it. */
const recording = (client: Queryable, sent: string[]): Queryable => ({
  run: (sql, parameters) => {
    sent.push(sql.replace(/\s+/gu, " ").trim());
    return client.run(sql, parameters);
  },
});

describe("the statements of the fence row's locked read", () => {
  const COLUMNS = "hold_epoch";

  it.each([WRITE_LOCK, SHARE_LOCK])(
    "a row that is there is read once under %s and nothing is seeded",
    async (lock) => {
      const { connection } = marksOn(database);
      const root = `stmts-there-${lock}`;
      await connection.pool.inTransaction((client) => seedFence(client, tree(root)));
      const sent: string[] = [];

      await connection.pool.inTransaction((client) =>
        lockedFence(recording(client, sent), tree(root), COLUMNS, lock),
      );

      expect(sent).toEqual([
        `SELECT ${COLUMNS} FROM agboss_tree_fences WHERE tenant_id = ? AND root_execution_id = ? ${lock}`,
      ]);
    },
  );

  it("a row that is not there is seeded for writing by the insert that locks it, then read again", async () => {
    const { connection } = marksOn(database);
    const sent: string[] = [];

    const row = await connection.pool.inTransaction((client) =>
      lockedFence(recording(client, sent), tree("stmts-missing-write"), COLUMNS, WRITE_LOCK),
    );

    expect(row).toEqual({ hold_epoch: 0 });
    expect(sent.map((sql) => sql.split(" ").slice(0, 3).join(" "))).toEqual([
      "SELECT hold_epoch FROM",
      "INSERT INTO agboss_tree_fences",
      "SELECT hold_epoch FROM",
    ]);
    expect(sent[1]).toContain("ON DUPLICATE KEY UPDATE");
    expect(sent[2]).toMatch(/FOR UPDATE$/u);
  });

  it("a row that is not there is seeded for sharing by a plain insert, then read again for share", async () => {
    const { connection } = marksOn(database);
    const sent: string[] = [];

    const row = await connection.pool.inTransaction((client) =>
      lockedFence(recording(client, sent), tree("stmts-missing-share"), COLUMNS, SHARE_LOCK),
    );

    expect(row).toEqual({ hold_epoch: 0 });
    expect(sent).toHaveLength(3);
    expect(sent[1]).toBe(
      "INSERT INTO agboss_tree_fences (tenant_id, root_execution_id) VALUES (?, ?)",
    );
    expect(sent[2]).toMatch(/FOR SHARE$/u);
  });

  it("a fence held for a write that is no claim is read shared, and one that is not there is locked by its key and left out", async () => {
    const { connection, leases } = marksOn(database);
    await leases.requestPause(tree("held-there"), { mode: InterruptMode.Immediate });
    const sent: string[] = [];
    const held = (root: string) =>
      connection.pool.inTransaction((client) =>
        heldFence(recording(client, sent), tree(root), "is_externally_paused"),
      );

    expect(await held("held-there")).toEqual({ is_externally_paused: true });
    expect(await fenceOf("held-there")).toBeDefined();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatch(/FOR SHARE$/u);
    sent.length = 0;
    expect(await held("held-none")).toBeUndefined();
    expect(sent.map((sql) => sql.split(" ").slice(0, 3).join(" "))).toEqual([
      "SELECT is_externally_paused FROM",
      "INSERT INTO agboss_tree_fences",
      "DELETE FROM agboss_tree_fences",
    ]);
    expect(await fenceOf("held-none")).toBeUndefined();
  });

  it("the inheritance of a tree with no fence row seeds it locked, then raises nothing (no mark)", async () => {
    const { connection } = marksOn(database);
    const sent: string[] = [];

    await connection.pool.inTransaction((client) =>
      inheritFence(recording(client, sent), tree("stmts-inherit-none"), 4),
    );

    expect(sent.map((sql) => sql.split(" ").slice(0, 3).join(" "))).toEqual([
      "SELECT 1 AS",
      "INSERT INTO agboss_tree_fences",
      "SELECT 1 AS",
      "UPDATE agboss_tree_fences SET",
    ]);
    expect(sent[1]).toContain("ON DUPLICATE KEY UPDATE");
    expect(sent[2]).toMatch(/FOR UPDATE$/u);
    expect(sent[3]).toContain("external_pause_mode = 'immediate') OR hold_reason IS NOT NULL");
    expect(await fenceOf("stmts-inherit-none")).toEqual({
      fenced_through_token: null,
      is_externally_paused: 0,
    });
  });

  it("the inheritance of a tree with a fence row raises the fence only under an immediate pause or a hold", async () => {
    const { connection, leases } = marksOn(database);
    await leases.requestPause(tree("inherit-paused"), { mode: InterruptMode.Immediate });
    await leases.requestPause(tree("inherit-after"), { mode: InterruptMode.AfterStep });

    for (const root of ["inherit-paused", "inherit-after"])
      await connection.pool.inTransaction((client) => inheritFence(client, tree(root), 7));

    expect((await leases.pauseOf(tree("inherit-paused"))).fencedThroughToken).toBe(7);
    expect((await leases.pauseOf(tree("inherit-after"))).fencedThroughToken).toBeUndefined();
  });
});
