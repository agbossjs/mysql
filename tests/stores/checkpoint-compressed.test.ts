import { gzipSync } from "node:zlib";
import { emptyCheckpoint, type RunnableConfig } from "@agboss/core/stores";
import { afterAll, describe, expect, it } from "vitest";
import { MySqlConnection } from "../../src/connection/mysql-connection.js";
import { MySqlCheckpointSaver } from "../../src/stores/mysql-checkpoint-saver.js";
import { testDatabase } from "../support/database.js";

/**
 * Payload compression (agbossjs/agboss#1661, #1689): the core compresses a checkpoint's channel values and pending writes
 * above the codec's `minBytes` before they reach the store — the store keeps a plain JSON value
 * `{ "$agboss-compressed": 1, "d": "agboss:cmp:v1:<codec>:<bytes>:<base64url>" }` and gives it back as it was. The store
 * has no contract case for it: this is the one round trip of the envelope's text through the saver.
 */
const database = testDatabase();
const open: MySqlConnection[] = [];
afterAll(async () => {
  for (const connection of open) await connection.onDestroy();
});

/** The envelope the core's gzip codec writes for `value`'s JSON text, wrapped as the compressing saver stores it. */
function compressed(value: unknown): { "$agboss-compressed": 1; d: string } {
  const bytes = Buffer.from(JSON.stringify(value));
  const packed = gzipSync(bytes).toString("base64url");
  return { "$agboss-compressed": 1, d: `agboss:cmp:v1:gzip:${String(bytes.length)}:${packed}` };
}

describe("a compressed payload's envelope", () => {
  it("a channel value and a pending write come back exactly as they were put, and a plain value beside them untouched", async () => {
    const connection = new MySqlConnection({ url: database.url(), tablePrefix: "", poolSize: 4 });
    open.push(connection);
    const saver = new MySqlCheckpointSaver(connection);
    const config: RunnableConfig = {
      configurable: { thread_id: "cmp-thread", checkpoint_ns: "", root_execution_id: "cmp-root" },
    };
    const big = compressed({ history: "x".repeat(4000), unicode: "ключ ✓ \u{1F600}" });
    const write = compressed({ queued: "y".repeat(4000) });

    const saved = await saver.put(
      config,
      { ...emptyCheckpoint(), id: "c-cmp", channel_values: { big, plain: { n: 1 } } },
      { source: "loop", step: 1, parents: {} },
      {},
    );
    await saver.putWrites(saved, [["queue", write]], "task-1");
    const tuple = await saver.getTuple(saved);

    expect(tuple?.checkpoint.channel_values).toEqual({ big, plain: { n: 1 } });
    expect(tuple?.pendingWrites).toEqual([["task-1", "queue", write]]);
  });
});
