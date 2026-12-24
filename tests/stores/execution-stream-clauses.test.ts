import {
  ExecutionError,
  type ExecutionStreamTreeKey,
  type SequencedExecutionEvent,
} from "@agboss/core";
import { VirtualClock } from "@agboss/core/testing";
import mysql from "mysql2/promise";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MySqlConnection } from "../../src/connection/mysql-connection.js";
import { MySqlExecutionStreamRepository } from "../../src/stores/mysql-execution-stream.repository.js";
import { onDatabase, testDatabase, truncateAll } from "../support/database.js";
import { RecordingLogger } from "../support/recording-logger.js";
import { blockedBy, type Holder } from "./queue-lock-support.js";

/**
 * Each clause of the stream's statements a test proves (agbossjs/agboss#1613): two writers of one tree take turns on its
 * head row, a tree erased in between is never written or read, the ring's trim and the sweep touch their own tree only (two
 * tenants and two roots that share every id), a sweep never removes a stream whose time moved after it was looked at, and
 * what the data map says of a tree is what `holdsDataOf` finds.
 */
const database = testDatabase();
beforeEach(() => truncateAll(database.url()));

const open: { connections: MySqlConnection[]; holders: Holder[] } = {
  connections: [],
  holders: [],
};
afterEach(async () => {
  for (const holder of open.holders.splice(0)) await holder.end();
  for (const connection of open.connections.splice(0)) await connection.onDestroy();
});

function streamOf(): MySqlExecutionStreamRepository {
  const connection = new MySqlConnection({ url: database.url(), tablePrefix: "", poolSize: 4 });
  open.connections.push(connection);
  return new MySqlExecutionStreamRepository(connection, new VirtualClock(), new RecordingLogger());
}

const TREE: ExecutionStreamTreeKey = {
  tenantId: "default",
  rootExecutionId: "root-1",
  threadId: "thread-1",
  ownerId: "owner-1",
};
const MAX = { maxEventsPerTree: 1000 };

const event = (
  tree: ExecutionStreamTreeKey,
  text: string,
): Omit<SequencedExecutionEvent, "sequence"> => ({
  at: "2026-01-05T09:00:00.000Z",
  tenantId: tree.tenantId,
  rootExecutionId: tree.rootExecutionId,
  executionId: tree.rootExecutionId,
  workflow: "desk-workflow",
  event: {
    kind: "text-delta",
    step: { agent: "a", visit: 1, branch: "b", attempt: 1 },
    delta: text,
  },
});

const rowsOf = async (sql: string): Promise<Record<string, unknown>[]> =>
  (await onDatabase(database.url(), [sql]))[0] as Record<string, unknown>[];

/** A transaction of its own holding `statement`'s locks until `commit`; the server's id of its connection. */
async function transaction(statement: string): Promise<{
  readonly id: number;
  readonly commit: () => Promise<void>;
}> {
  const connection = await mysql.createConnection({
    uri: database.url(),
    charset: "UTF8MB4_0900_BIN",
  });
  await connection.query("SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED");
  await connection.query("START TRANSACTION");
  await connection.query(statement);
  const [rows] = await connection.query("SELECT CONNECTION_ID() AS id");
  const [first] = rows as { id: number }[];
  open.holders.push({ id: first?.id ?? -1, end: () => connection.end() });
  return {
    id: first?.id ?? -1,
    commit: async () => {
      await connection.query("COMMIT");
    },
  };
}

describe("a batch is written under its tree's head row", () => {
  it("a second writer waits for the first's transaction, then takes the next sequences", async () => {
    const stream = streamOf();
    await stream.appendBatch(TREE, [event(TREE, "a")], MAX);
    const writer = await transaction(
      "SELECT 1 FROM agboss_execution_stream_heads WHERE tenant_id = 'default' AND root_execution_id = 'root-1' FOR UPDATE",
    );
    const appended = stream.appendBatch(TREE, [event(TREE, "b"), event(TREE, "c")], MAX);

    expect(await blockedBy(database.url(), writer.id, appended)).toBe(true);
    await writer.commit();

    expect(await appended).toBe(3);
  });

  it("an append waits for a holder of its tree's fence row (an erasure marking it), then is refused and writes nothing", async () => {
    const stream = streamOf();
    await onDatabase(database.url(), [
      "INSERT INTO agboss_tree_fences (tenant_id, root_execution_id) VALUES ('default', 'root-1')",
    ]);
    const erasure = await transaction(
      "UPDATE agboss_tree_fences SET erased_at = 1 WHERE tenant_id = 'default' AND root_execution_id = 'root-1'",
    );
    const appended = stream.appendBatch(TREE, [event(TREE, "late")], MAX).then(
      () => "written",
      (error: unknown) => error,
    );

    expect(await blockedBy(database.url(), erasure.id, appended)).toBe(true);
    await erasure.commit();

    expect(await appended).toBeInstanceOf(ExecutionError.Erased);
    expect(await rowsOf("SELECT 1 FROM agboss_execution_stream_events")).toEqual([]);
    expect(await rowsOf("SELECT 1 FROM agboss_execution_stream_heads")).toEqual([]);
  });

  it("a read of an erased tree is refused, whatever the stream holds", async () => {
    const stream = streamOf();
    await stream.appendBatch(TREE, [event(TREE, "a")], MAX);
    await onDatabase(database.url(), [
      "UPDATE agboss_tree_fences SET erased_at = 1 WHERE tenant_id = 'default' AND root_execution_id = 'root-1'",
    ]);

    await expect(stream.readAfter(TREE, 0, 10)).rejects.toBeInstanceOf(ExecutionError.Erased);
  });
});

describe("a tree's stream is its own", () => {
  const other: ExecutionStreamTreeKey = { ...TREE, tenantId: "acme" };

  it("the ring's trim cuts the tree's own events only: another tenant's, another root's of the same sequences stay", async () => {
    const stream = streamOf();
    const sibling = { ...TREE, rootExecutionId: "root-2" };
    for (const tree of [TREE, other, sibling])
      await stream.appendBatch(
        tree,
        [1, 2, 3, 4].map((at) => event(tree, `e${String(at)}`)),
        MAX,
      );

    await stream.appendBatch(TREE, [event(TREE, "e5")], { maxEventsPerTree: 2 });

    expect((await stream.readAfter(TREE, 0, 10))?.events.map((one) => one.sequence)).toEqual([
      4, 5,
    ]);
    for (const tree of [other, sibling])
      expect((await stream.readAfter(tree, 0, 10))?.events).toHaveLength(4);
  });

  it("the sweep removes the expired stream of its own tree, never the other tenant's of the same root and time", async () => {
    const stream = streamOf();
    const done = { ...MAX, isTerminal: true, expiresAt: new Date(1) };
    await stream.appendBatch(TREE, [event(TREE, "a")], done);
    await stream.appendBatch(other, [event(other, "a")], done);

    const removed = await stream.deleteExpired(new Date(5), (tree) =>
      Promise.resolve(tree.tenantId === "default"),
    );

    expect(removed).toBe(1);
    expect(await stream.readAfter(TREE, 0, 10)).toBeUndefined();
    expect((await stream.readAfter(other, 0, 10))?.events).toHaveLength(1);
  });

  it("the sweep leaves a stream whose time moved after it was looked at", async () => {
    const stream = streamOf();
    await stream.appendBatch(TREE, [event(TREE, "a")], {
      ...MAX,
      isTerminal: true,
      expiresAt: new Date(1),
    });

    const removed = await stream.deleteExpired(new Date(5), async () => {
      // the tree was written again, its stream's time moved on, while the sweep asked whether it ended
      await stream.appendBatch(TREE, [event(TREE, "b")], { ...MAX, expiresAt: new Date(100) });
      return true;
    });

    expect(removed).toBe(0);
    expect((await stream.readAfter(TREE, 0, 10))?.events).toHaveLength(2);
  });

  it("holds the data of a tree by its root and its thread, in its tenant only", async () => {
    const stream = streamOf();
    await stream.appendBatch(TREE, [event(TREE, "a")], MAX);
    const tree = { tenantId: "default", rootExecutionId: "root-1", executionIds: [] };

    expect(await stream.holdsDataOf(tree)).toBe(true);
    expect(await stream.holdsDataOf({ ...tree, tenantId: "acme" })).toBe(false);
    expect(await stream.holdsDataOf({ ...tree, rootExecutionId: "root-9" })).toBe(false);
    expect(
      await stream.holdsDataOf({ ...tree, rootExecutionId: "root-9", threadId: "thread-1" }),
    ).toBe(true);
    expect(
      await stream.holdsDataOf({ ...tree, rootExecutionId: "root-9", threadId: "thread-9" }),
    ).toBe(false);
  });
});
