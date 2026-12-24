import { DataKey, DataKind, ErasureAction, ErasureKind, type DataMap } from "@agboss/core";
import { beforeAll, describe, expect, it } from "vitest";
import { erasedByMap } from "../../src/stores/erasure/erase-by-map.js";
import { reachOf, wheresOf, type Reach } from "../../src/stores/erasure/erase-select.js";
import { testDatabase } from "../support/database.js";
import { connectionTo, raw, rawRows } from "../support/history-stores.js";

/**
 * The erasure by a data map on MySQL (agbossjs/mysql#3, agbossjs/agboss#1471, D116, D139): which rows a scope reaches —
 * the lists read from the fence rows, the execution ids and the thread owners — and what each action does to them:
 * deleted, tombstoned once, cleared once, counted where the report says; a collection that cannot be reached named.
 */
const database = testDatabase();
const { Tenant, Owner, Thread, Root, Execution } = DataKey;

beforeAll(async () => {
  await raw(
    database.url(),
    `CREATE TABLE t_rows (seq BIGINT AUTO_INCREMENT PRIMARY KEY, tenant_id VARCHAR(64), owner_id VARCHAR(64), thread_id VARCHAR(64), root_id VARCHAR(64),
       exec_id VARCHAR(64), note TEXT NULL, other TEXT NULL, label VARCHAR(64) NULL, erased TINYINT(1) NOT NULL DEFAULT 0)`,
    `INSERT INTO agboss_tree_fences (tenant_id, root_execution_id, owner_id, thread_id) VALUES
       ('a', 'r1', 'ann', 'th-1'), ('a', 'r2', 'ann', NULL), ('a', 'r3', 'bob', 'th-3'), ('a', 'r4', NULL, 'th-1'),
       ('b', 'r1', 'ann', 'th-1')`,
    `INSERT INTO agboss_execution_ids (execution_id, tenant_id, root_execution_id) VALUES
       ('a/r1', 'a', 'r1'), ('a/r1c', 'a', 'r1'), ('a/r2', 'a', 'r2'), ('a/r3', 'a', 'r3'), ('a/r4', 'a', 'r4'),
       ('b/r1', 'b', 'r1')`,
    `INSERT INTO agboss_threads (tenant_id, id, workflow, owner, created_at, last_active_at) VALUES
       ('a', 'th-own', 'w', 'ann', 1, 1), ('a', 'th-1', 'w', 'ann', 1, 1), ('a', 'th-3', 'w', 'bob', 1, 1),
       ('b', 'th-x', 'w', 'ann', 1, 1)`,
  );
});

const OWNER = { kind: ErasureKind.Owner, tenantId: "a", ownerId: "ann" } as const;
const THREAD = { kind: ErasureKind.Thread, tenantId: "a", threadId: "th-1" } as const;

describe("reachOf", () => {
  it("an owner's roots, their executions, and its threads from the fence rows and the records, nothing of another tenant", async () => {
    const reach = await reachOf(connectionTo(database.url()).pool, OWNER);

    expect([...reach.roots].sort()).toEqual(["r1", "r2"]);
    expect([...reach.executions].sort()).toEqual(["a/r1", "a/r1c", "a/r2"]);
    expect([...reach.threads].sort()).toEqual(["th-1", "th-own"]);
    expect(reach.scope).toEqual(OWNER);
  });

  it("a thread's roots and executions, and the thread alone", async () => {
    const reach = await reachOf(connectionTo(database.url()).pool, THREAD);

    expect([...reach.roots].sort()).toEqual(["r1", "r4"]);
    expect([...reach.executions].sort()).toEqual(["a/r1", "a/r1c", "a/r4"]);
    expect(reach.threads).toEqual(["th-1"]);
  });
});

const col = (
  keys: Partial<Record<DataKey, string>>,
  erasure = ErasureAction.Delete,
  payloads: readonly string[] = [],
) => ({
  erasure,
  keys,
  columns: Object.fromEntries([
    ["tenant_id", DataKind.None],
    ...payloads.map((name) => [name, DataKind.Payload]),
  ]),
});

describe("wheresOf", () => {
  const reach: Reach = {
    scope: OWNER,
    roots: ["r1"],
    executions: ["a/r1"],
    threads: ["th-1"],
  };
  const map: DataMap = {
    collections: {
      t_all: col({
        [Tenant]: "tenant_id",
        [Root]: "root_id",
        [Execution]: "exec_id",
        [Owner]: "owner_id",
        [Thread]: "thread_id",
      }),
      t_thread: col({ [Tenant]: "tenant_id", [Thread]: "thread_id" }),
      t_none: col({ [Tenant]: "tenant_id" }),
      t_untenanted: col({ [Root]: "root_id" }),
      agboss_a2a_tasks: col({ [Tenant]: "tenant_id", [Root]: "task_id" }),
      agboss_a2a_messages: col({ [Tenant]: "tenant_id" }),
      agboss_pause_notices: col({ [Tenant]: "tenant_id" }),
    },
  };

  it("a collection with every key: by its root, any execution, the owner — and by the owner's threads only a row that names no owner", () => {
    expect(wheresOf("t_all", map, OWNER, reach)).toEqual([
      {
        sql: expect.stringMatching(
          /^tenant_id = \? AND \(root_id IN \(SELECT .*\) OR exec_id IN \(SELECT .*\) OR owner_id = \? OR \(thread_id IN \(SELECT .*\) AND COALESCE\(owner_id, ''\) = ''\)\)$/u,
        ),
        values: ["a", '["r1"]', '["a/r1"]', "ann", '["th-1"]'],
      },
    ]);
  });

  it("a collection that carries no owner is reached by the owner's threads; by a thread scope, by the thread itself", () => {
    expect(wheresOf("t_thread", map, OWNER, reach)?.[0]?.values).toEqual(["a", '["th-1"]']);
    expect(wheresOf("t_thread", map, THREAD, { ...reach, scope: THREAD })).toEqual([
      { sql: "tenant_id = ? AND (thread_id = ?)", values: ["a", "th-1"] },
    ]);
  });

  it("no shared key, no tenant, no such collection: not reached; a tenant's erasure reaches a tenanted one whole", () => {
    expect(wheresOf("t_none", map, OWNER, reach)).toBeUndefined();
    expect(wheresOf("t_untenanted", map, OWNER, reach)).toBeUndefined();
    expect(wheresOf("t_missing", map, OWNER, reach)).toBeUndefined();
    expect(
      wheresOf("t_untenanted", map, { kind: ErasureKind.Tenant, tenantId: "a" }, undefined),
    ).toBeUndefined();
    expect(wheresOf("t_none", map, { kind: ErasureKind.Tenant, tenantId: "a" }, undefined)).toEqual(
      [{ sql: "tenant_id = ?", values: ["a"] }],
    );
  });

  it("a child is reached through its parent by every column of the link; without its parent in the map, not at all", () => {
    expect(wheresOf("agboss_a2a_messages", map, OWNER, reach)).toEqual([
      {
        sql: expect.stringMatching(
          /^\(tenant_id, task_id\) IN \(SELECT \* FROM \(SELECT tenant_id, task_id FROM agboss_a2a_tasks WHERE tenant_id = \? AND \(task_id IN .*\)\) AS parent_rows\)$/u,
        ),
        values: ["a", '["r1"]'],
      },
    ]);
    expect(wheresOf("agboss_pause_notices", map, OWNER, reach)).toBeUndefined();
    const parentUnreached: DataMap = {
      collections: {
        agboss_a2a_tasks: col({ [Tenant]: "tenant_id" }),
        agboss_a2a_messages: col({ [Tenant]: "tenant_id" }),
      },
    };
    expect(wheresOf("agboss_a2a_messages", parentUnreached, OWNER, reach)).toBeUndefined();
  });
});

describe("erasedByMap", () => {
  const reset = (rows: string) =>
    raw(
      database.url(),
      "DELETE FROM t_rows",
      `INSERT INTO t_rows (tenant_id, owner_id, thread_id, note, other, label) VALUES ${rows}`,
    );
  const rows = () =>
    rawRows(
      database.url(),
      "SELECT tenant_id, owner_id, note, other, label, erased FROM t_rows ORDER BY tenant_id, owner_id",
    );
  const SEED =
    "('a', 'ann', 'th-1', 'n1', 'o1', 'l1'), ('a', 'bob', 'th-3', 'n2', 'o2', 'l2'), ('b', 'ann', 'th-1', 'n3', 'o3', 'l3')";
  const keys = { [Tenant]: "tenant_id", [Owner]: "owner_id" };

  it("deletes the owner's rows only, and counts them as erased", async () => {
    await reset(SEED);
    const map: DataMap = { collections: { t_rows: col(keys) } };

    const report = await erasedByMap(connectionTo(database.url()).pool, map, OWNER);

    expect(report).toEqual({ erased: { t_rows: 1 }, tombstoned: {}, cleared: {}, notSelected: [] });
    expect((await rows()).map((row) => `${String(row.tenant_id)}/${String(row.owner_id)}`)).toEqual(
      ["a/bob", "b/ann"],
    );
  });

  it("deletes a row that names no owner in the owner's thread; another owner's there and one elsewhere stay", async () => {
    await reset(
      `('a', NULL, 'th-own', 'null', NULL, NULL), ('a', '', 'th-1', 'empty', NULL, NULL),
       ('a', 'bob', 'th-own', 'bob', NULL, NULL), ('a', NULL, 'th-3', 'elsewhere', NULL, NULL),
       ('b', NULL, 'th-own', 'tenant', NULL, NULL)`,
    );
    const map: DataMap = { collections: { t_rows: col({ ...keys, [Thread]: "thread_id" }) } };

    const report = await erasedByMap(connectionTo(database.url()).pool, map, OWNER);

    expect(report.erased).toEqual({ t_rows: 2 });
    expect((await rows()).map((row) => row.note).sort()).toEqual(["bob", "elsewhere", "tenant"]);
  });

  it("a tombstone raises erased once (counted once, never again); a clear nulls every payload column once", async () => {
    await reset(SEED);
    const pool = connectionTo(database.url()).pool;
    const tomb: DataMap = {
      collections: { t_rows: col(keys, ErasureAction.PayloadTombstone, ["note"]) },
    };
    const clear: DataMap = {
      collections: { t_rows: col(keys, ErasureAction.ClearField, ["note", "other"]) },
    };

    expect(await erasedByMap(pool, tomb, OWNER)).toEqual({
      erased: {},
      tombstoned: { t_rows: 1 },
      cleared: {},
      notSelected: [],
    });
    expect((await erasedByMap(pool, tomb, OWNER)).tombstoned).toEqual({ t_rows: 0 });
    expect(await erasedByMap(pool, clear, OWNER)).toEqual({
      erased: {},
      tombstoned: {},
      cleared: { t_rows: 1 },
      notSelected: [],
    });
    expect((await erasedByMap(pool, clear, OWNER)).cleared).toEqual({ t_rows: 0 });
    expect(await rows()).toEqual([
      { tenant_id: "a", owner_id: "ann", note: null, other: null, label: "l1", erased: 1 },
      { tenant_id: "a", owner_id: "bob", note: "n2", other: "o2", label: "l2", erased: 0 },
      { tenant_id: "b", owner_id: "ann", note: "n3", other: "o3", label: "l3", erased: 0 },
    ]);
  });

  it("a row with one payload left is cleared and counted; a kept collection is skipped, an unreachable one named", async () => {
    await reset("('a', 'ann', 'th-1', NULL, 'o1', 'l1')");
    const map: DataMap = {
      collections: {
        t_rows: col(keys, ErasureAction.ClearField, ["note", "other"]),
        t_kept: col(keys, ErasureAction.Keep),
        t_unreached: col({ [Tenant]: "tenant_id" }),
      },
    };

    const report = await erasedByMap(connectionTo(database.url()).pool, map, OWNER);

    expect(report).toEqual({
      erased: {},
      tombstoned: {},
      cleared: { t_rows: 1 },
      notSelected: ["t_unreached"],
    });
  });

  it("two selections of one collection add up; the rewrite table goes with its tenant only, never with an owner", async () => {
    await reset(SEED);
    await raw(
      database.url(),
      "INSERT INTO agboss_actor_rewrites (tenant_id, lookup_hash, pseudonym, anonymise_org_id, key_checks) VALUES ('a', 'h', 'anon', 0, '[]')",
    );
    const pool = connectionTo(database.url()).pool;
    const map: DataMap = {
      collections: {
        agboss_actor_rewrites: col({ [Tenant]: "tenant_id" }),
        agboss_a2a_tasks: col({ [Tenant]: "tenant_id", [Owner]: "owner_id" }),
        agboss_a2a_messages: col({ [Tenant]: "tenant_id", [Owner]: "owner_id" }),
      },
    };
    await raw(
      database.url(),
      `INSERT INTO agboss_a2a_tasks (endpoint, tenant_id, task_id, owner_id, context_id, skill, state, status, version, accepted_at, status_at)
       VALUES ('e', 'a', 'task-1', 'ann', 'c', 's', 'working', '{}', 1, 1, 1)`,
      `INSERT INTO agboss_a2a_messages (endpoint, tenant_id, owner_id, message_id, request_hash, task_id, saved_at, reply)
       VALUES ('e', 'a', 'ann', 'm1', 'h', 'task-1', 1, '{}'), ('e', 'a', 'kim', 'm2', 'h', 'task-1', 1, '{}')`,
    );

    const byOwner = await erasedByMap(pool, map, OWNER);
    const byTenant = await erasedByMap(pool, map, { kind: ErasureKind.Tenant, tenantId: "a" });

    expect(byOwner).toEqual({
      erased: { agboss_a2a_messages: 2, agboss_a2a_tasks: 1 },
      tombstoned: {},
      cleared: {},
      notSelected: [],
    });
    expect(byTenant.erased).toEqual({
      agboss_a2a_messages: 0,
      agboss_a2a_tasks: 0,
      agboss_actor_rewrites: 1,
    });
  });
});
