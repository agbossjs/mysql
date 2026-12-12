import type { RunnableConfig } from "@langchain/core/runnables";
import {
  emptyCheckpoint,
  type CheckpointTuple,
  type PendingWrite,
} from "@langchain/langgraph-checkpoint";
import { ExecutionError } from "@agboss/core";
import { afterEach, describe, expect, it } from "vitest";
import { MySqlConnection } from "../../src/connection/mysql-connection.js";
import { MySqlCheckpointSaver } from "../../src/stores/mysql-checkpoint-saver.js";
import { onDatabase, testDatabase } from "../support/database.js";
import { blockedBy, holding, type Holder } from "./queue-lock-support.js";

/**
 * The clauses the 2-table saver's safety rests on (agbossjs/agboss#1321, #149, #1471; agbossjs/postgres#152): the rows
 * a write locks, its place in the lock order behind the tree's fence row, the tenant a read looks in, the hashed
 * thread and namespace. Each lock case holds a row open on a second connection and reads the server's lock graph.
 */
const database = testDatabase();

const open: { connections: MySqlConnection[]; holders: Holder[] } = {
  connections: [],
  holders: [],
};
afterEach(async () => {
  for (const holder of open.holders.splice(0)) await holder.end();
  for (const connection of open.connections.splice(0)) await connection.onDestroy();
});

function saverOf(poolSize = 4): MySqlCheckpointSaver {
  const connection = new MySqlConnection({ url: database.url(), tablePrefix: "", poolSize });
  open.connections.push(connection);
  return new MySqlCheckpointSaver(connection);
}

const META = { source: "loop", step: 1, parents: {} } as const;

/** A checkpoint of the thread under the tree `root`, and its config. */
function checkpointOf(
  saver: MySqlCheckpointSaver,
  threadId: string,
  root: string,
  more: Record<string, unknown> = {},
): Promise<RunnableConfig> {
  return saver.put(
    { configurable: { thread_id: threadId, checkpoint_ns: "", root_execution_id: root, ...more } },
    { ...emptyCheckpoint(), id: `c-${threadId}` },
    META,
    {},
  );
}

async function rowsOf(sql: string): Promise<unknown[]> {
  const [rows] = await onDatabase(database.url(), [sql]);
  return rows as unknown[];
}

/** Holds the pending-write rows of a thread's task locked. */
const holdTask = async (thread: string, task: string): Promise<Holder> => {
  const holder = await holding(
    database.url(),
    "SELECT 1 FROM agboss_checkpoint_writes WHERE thread_hash = UNHEX(SHA2(?, 256)) AND thread_id = ? AND task_id = ? FOR UPDATE",
    [thread, thread, task],
  );
  open.holders.push(holder);
  return holder;
};

/** Settles `true` when `write` waited for `holder`, `false` when it ended without; the holder is let go either way. */
async function waitedFor(holder: Holder, write: Promise<unknown>): Promise<boolean> {
  const waited = await blockedBy(database.url(), holder.id, write);
  // a write that waited is let go by the holder's end
  await holder.end();
  open.holders.splice(open.holders.indexOf(holder), 1);
  await write;
  return waited;
}

describe("MySqlCheckpointSaver.putWrites locks its own task's rows only", () => {
  it("another task's rows held locked are not waited for", async () => {
    const saver = saverOf();
    const config = await checkpointOf(saver, "tree-a", "tree-a");
    await saver.putWrites(config, [["a", 1]], "task-1");
    const holder = await holdTask("tree-a", "task-1");

    expect(await waitedFor(holder, saver.putWrites(config, [["a", 2]], "task-2"))).toBe(false);

    expect(
      await rowsOf(
        "SELECT task_id FROM agboss_checkpoint_writes WHERE thread_id = 'tree-a' ORDER BY 1",
      ),
    ).toEqual([{ task_id: "task-1" }, { task_id: "task-2" }]);
  });

  it("its own regular rows already there are left alone: a replay held open elsewhere is not waited for", async () => {
    const saver = saverOf();
    const config = await checkpointOf(saver, "tree-b", "tree-b");
    await saver.putWrites(config, [["a", 1]], "task-1");
    const holder = await holdTask("tree-b", "task-1");

    expect(await waitedFor(holder, saver.putWrites(config, [["a", 9]], "task-1"))).toBe(false);

    expect((await saver.getTuple(config))?.pendingWrites).toEqual([["task-1", "a", 1]]);
  });

  it("a special write replaces its own row and waits for that row's holder, nobody else's", async () => {
    const saver = saverOf();
    const config = await checkpointOf(saver, "tree-c", "tree-c");
    await saver.putWrites(config, [["__error__", "first"]], "task-1");
    const holder = await holdTask("tree-c", "task-1");

    expect(
      await waitedFor(holder, saver.putWrites(config, [["__error__", "again"]], "task-1")),
    ).toBe(true);

    expect((await saver.getTuple(config))?.pendingWrites).toEqual([
      ["task-1", "__error__", "again"],
    ]);
  });

  it("one task's rows written at once by many writers, each in its own order, end with no deadlock (1213)", async () => {
    const saver = saverOf(12);
    const config = await checkpointOf(saver, "tree-d", "tree-d");
    const orders = [
      [
        ["__error__", "e"],
        ["__interrupt__", "i"],
        ["a", 1],
        ["b", 2],
      ],
      [
        ["b", 2],
        ["a", 1],
        ["__interrupt__", "i"],
        ["__error__", "e"],
      ],
      [
        ["__interrupt__", "i"],
        ["b", 2],
        ["__error__", "e"],
        ["a", 1],
      ],
    ] satisfies PendingWrite[][];

    const ends = await Promise.allSettled(
      Array.from({ length: 24 }, (_unused, round) =>
        saver.putWrites(config, [...(orders[round % orders.length] ?? [])], "task-1"),
      ),
    );

    expect(ends.filter((end) => end.status === "rejected")).toEqual([]);
    expect((await saver.getTuple(config))?.pendingWrites).toHaveLength(6);
  });
});

describe("a checkpoint write and the tree's erasure fence (agbossjs/agboss#1471, D25)", () => {
  it("a put waits for a phase 2 that holds the tree's fence row (read FOR SHARE), and goes through when it rolls back", async () => {
    const saver = saverOf();
    await checkpointOf(saver, "tree-e", "tree-e");
    const holder = await holding(
      database.url(),
      "UPDATE agboss_tree_fences SET erased_at = 1 WHERE tenant_id = 'default' AND root_execution_id = 'tree-e'",
    );
    open.holders.push(holder);

    const write = saver.put(
      { configurable: { thread_id: "tree-e", checkpoint_ns: "", root_execution_id: "tree-e" } },
      { ...emptyCheckpoint(), id: "c-late" },
      { ...META, step: 2 },
      {},
    );
    const refused = write.then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(await blockedBy(database.url(), holder.id, refused)).toBe(true);
    await holder.end();
    open.holders.splice(0);
    // the holder rolled back: the tree is not erased, the write goes through
    expect(await refused).toBeUndefined();
  });

  it("a committed erased_at refuses the put and the pending writes, nothing written", async () => {
    const saver = saverOf();
    const config = await checkpointOf(saver, "tree-f", "tree-f");
    await onDatabase(database.url(), [
      "UPDATE agboss_tree_fences SET erased_at = 1 WHERE tenant_id = 'default' AND root_execution_id = 'tree-f'",
    ]);

    await expect(
      saver.put(config, { ...emptyCheckpoint(), id: "c-2" }, { ...META, step: 2 }, {}),
    ).rejects.toBeInstanceOf(ExecutionError.Erased);
    await expect(saver.putWrites(config, [["a", 1]], "task-1")).rejects.toBeInstanceOf(
      ExecutionError.Erased,
    );

    expect(
      await rowsOf(`SELECT (SELECT COUNT(*) FROM agboss_checkpoints WHERE thread_id = 'tree-f') AS checkpoints,
        (SELECT COUNT(*) FROM agboss_checkpoint_writes WHERE thread_id = 'tree-f') AS writes`),
    ).toEqual([{ checkpoints: 1, writes: 0 }]);
  });
});

describe("a checkpoint of another tree under one key", () => {
  it("a put under an id another tree stored leaves that checkpoint as it is and is refused", async () => {
    const saver = saverOf();
    await checkpointOf(saver, "shared", "tree-1");

    await expect(checkpointOf(saver, "shared", "tree-2")).rejects.toThrow(/another tree/u);

    expect(
      await rowsOf(
        "SELECT root_execution_id, step FROM agboss_checkpoints WHERE thread_id = 'shared'",
      ),
    ).toEqual([{ root_execution_id: "tree-1", step: 1 }]);
  });

  it("a special write over a row of another tree leaves it and is refused", async () => {
    const saver = saverOf();
    const config = await checkpointOf(saver, "shared-w", "tree-1");
    await saver.putWrites(config, [["__error__", "mine"]], "task-1");
    const other: RunnableConfig = {
      configurable: { ...config.configurable, root_execution_id: "tree-2" },
    };

    await expect(saver.putWrites(other, [["__error__", "theirs"]], "task-1")).rejects.toThrow(
      /another tree/u,
    );

    expect((await saver.getTuple(config))?.pendingWrites).toEqual([
      ["task-1", "__error__", "mine"],
    ]);
  });
});

describe("the tenant, the hashed thread and namespace", () => {
  it("two tenants share a thread id and never see each other's checkpoints", async () => {
    const saver = saverOf();
    await checkpointOf(saver, "one", "tree-x", { tenant_id: "acme" });
    await checkpointOf(saver, "one", "tree-y", { tenant_id: "globex" });

    const acme = await saver.getTuple({ configurable: { thread_id: "one", tenant_id: "acme" } });
    const none = await saver.getTuple({ configurable: { thread_id: "one" } });

    expect(acme?.config.configurable?.root_execution_id).toBe("tree-x");
    expect(none).toBeUndefined();
    const listed: CheckpointTuple[] = [];
    for await (const tuple of saver.list({ configurable: { tenant_id: "globex" } }))
      listed.push(tuple);
    expect(listed.map((tuple) => String(tuple.config.configurable?.root_execution_id))).toEqual([
      "tree-y",
    ]);
  });

  it("a thread and a namespace longer than a key's width are stored whole and found by their hashes", async () => {
    const saver = saverOf();
    const thread = `t/${"é".repeat(2000)}`;
    const namespace = `ns:${"𝒳".repeat(1500)}`;
    const config = await saver.put(
      {
        configurable: { thread_id: thread, checkpoint_ns: namespace, root_execution_id: "tree-l" },
      },
      { ...emptyCheckpoint(), id: "c-long" },
      META,
      {},
    );

    expect((await saver.getTuple(config))?.config.configurable?.thread_id).toBe(thread);
    expect(
      await saver.getTuple({ configurable: { thread_id: thread, checkpoint_ns: `${namespace}x` } }),
    ).toBeUndefined();
  });

  it("latestByStep and the thread lookup walk their indexes, no scan", async () => {
    const [plan] = await onDatabase(database.url(), [
      `EXPLAIN SELECT * FROM agboss_checkpoints WHERE tenant_id = 'default'
         AND thread_hash = UNHEX(SHA2('t', 256)) AND thread_id = 't' AND ns_hash = UNHEX(SHA2('', 256)) AND checkpoint_ns = ''
         ORDER BY step DESC, checkpoint_id DESC LIMIT 1`,
    ]);

    expect(plan).toMatchObject([{ key: "agboss_checkpoints_latest_by_step" }]);
  });
});
