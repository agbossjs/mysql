import { StatusTrigger, ThreadStatus } from "@agboss/core";
import { describe, expect, it } from "vitest";
import {
  appendRecordStatus,
  appendStatus,
  forgottenStatus,
  historyOf,
  statusForgotten,
} from "../../src/stores/status-log.js";
import { testDatabase } from "../support/database.js";
import { connectionTo, rawRows } from "../support/history-stores.js";
import { waitSeen } from "../support/service-locks.js";
import mysql from "mysql2/promise";

/**
 * The status history's statements on a real MySQL (agbossjs/agboss#1341d): the row a change writes,
 * every column of it, read back oldest first; the writers of one thread ordered by the thread's lock
 * row, taken first and held to the end of the transaction; a forgotten thread's rows and lock gone.
 */
const database = testDatabase();
const AT = new Date("2026-01-05T09:00:00.000Z");
const THREAD = { tenantId: "acme", threadId: "thread-1" };
const other = (threadId: string, tenantId = "acme") => ({ tenantId, threadId });

const stored = (thread: { tenantId: string; threadId: string }) =>
  rawRows(
    database.url(),
    `SELECT * FROM agboss_thread_status_transitions WHERE tenant_id = '${thread.tenantId}' AND thread_id = '${thread.threadId}' ORDER BY seq`,
  );

describe("the rows a status change writes and reads", () => {
  it("writes every column: the thread, the sequence, both statuses, the trigger, the details and the time", async () => {
    const { pool } = connectionTo(database.url(), database.prefix);

    await pool.inTransaction(async (client) => {
      await appendRecordStatus(client, THREAD, {
        status: "paused",
        context: { reason: "why", actor: "ann", leaseToken: 7 },
        at: AT,
      });
      await appendRecordStatus(client, THREAD, { status: "running", context: undefined, at: AT });
    });

    expect(await stored(THREAD)).toEqual([
      {
        tenant_id: "acme",
        thread_id: "thread-1",
        seq: 1,
        from_status: null,
        to_status: "paused",
        status_trigger: "ask",
        reason: "why",
        actor: "ann",
        lease_token: 7,
        at: AT.getTime(),
        // the actor ids the row names, for the anonymisation's index (agbossjs/mysql#3)
        actor_ids: ["ann"],
      },
      {
        tenant_id: "acme",
        thread_id: "thread-1",
        seq: 2,
        from_status: "paused",
        to_status: "running",
        status_trigger: "resume",
        reason: null,
        actor: null,
        lease_token: null,
        at: AT.getTime(),
        actor_ids: [],
      },
    ]);
  });

  it("a change with no actor asks nothing of the actor guard: no actor lock is taken (agbossjs/mysql#3)", async () => {
    const { pool } = connectionTo(database.url(), database.prefix);

    await pool.inTransaction((client) =>
      appendStatus(
        client,
        {
          tenantId: "no-actor",
          threadId: "t",
          toStatus: ThreadStatus.Running,
          trigger: StatusTrigger.Start,
        },
        AT,
      ),
    );

    expect(
      await rawRows(
        database.url(),
        "SELECT tenant_id FROM agboss_actor_locks WHERE tenant_id = 'no-actor'",
      ),
    ).toEqual([]);
  });

  it("a record status that is no thread status writes nothing, and a repeat of the thread's status none", async () => {
    const { pool } = connectionTo(database.url(), database.prefix);
    const thread = other("thread-repeat");

    await pool.inTransaction(async (client) => {
      await appendRecordStatus(client, thread, { status: "queued", context: undefined, at: AT });
      await appendRecordStatus(client, thread, { status: "running", context: undefined, at: AT });
      await appendRecordStatus(client, thread, { status: "running", context: undefined, at: AT });
    });

    expect((await stored(thread)).map((one) => one.seq)).toEqual([1]);
  });

  it("the last row is of the thread's own tenant and id: another tenant's or thread's rows are not its history", async () => {
    const { pool } = connectionTo(database.url(), database.prefix);
    await pool.inTransaction(async (client) => {
      for (const thread of [
        other("shared", "tenant-a"),
        other("shared", "tenant-b"),
        other("shared-twin", "tenant-a"),
      ])
        await appendRecordStatus(client, thread, { status: "paused", context: undefined, at: AT });
      await appendRecordStatus(client, other("shared", "tenant-a"), {
        status: "running",
        context: undefined,
        at: AT,
      });
    });

    expect((await stored(other("shared", "tenant-a"))).map((one) => one.seq)).toEqual([1, 2]);
    expect((await stored(other("shared", "tenant-b"))).map((one) => one.seq)).toEqual([1]);
    expect((await stored(other("shared-twin", "tenant-a"))).map((one) => one.seq)).toEqual([1]);
  });

  it("appendStatus appends a transition of its own: the next seq after the last row", async () => {
    const { pool } = connectionTo(database.url(), database.prefix);
    const thread = other("thread-append");

    await pool.inTransaction(async (client) => {
      await appendStatus(
        client,
        { ...thread, toStatus: ThreadStatus.Running, trigger: StatusTrigger.Start },
        AT,
      );
      await appendStatus(
        client,
        { ...thread, toStatus: ThreadStatus.Stopping, trigger: StatusTrigger.Stop },
        AT,
      );
    });

    expect((await stored(thread)).map((one) => [one.seq, one.from_status, one.to_status])).toEqual([
      [1, null, "running"],
      [2, "running", "stopping"],
    ]);
  });

  it("forgets a thread's history and its lock row by its tenant and id, and reads the rest back oldest first", async () => {
    const { pool } = connectionTo(database.url(), database.prefix);
    const gone = other("thread-gone");
    const kept = other("thread-gone", "tenant-b");
    const twin = other("thread-gone-twin");
    await pool.inTransaction(async (client) => {
      for (const thread of [gone, kept, twin]) {
        await appendRecordStatus(client, thread, { status: "running", context: undefined, at: AT });
        await appendRecordStatus(client, thread, { status: "paused", context: undefined, at: AT });
      }
    });

    expect((await historyOf(pool, gone)).map((one) => one.seq)).toEqual([1, 2]);
    await forgottenStatus(pool, gone);

    expect(await historyOf(pool, gone)).toEqual([]);
    expect((await historyOf(pool, kept)).map((one) => one.seq)).toEqual([1, 2]);
    expect((await historyOf(pool, twin)).map((one) => one.seq)).toEqual([1, 2]);
    const locks = await rawRows(
      database.url(),
      "SELECT tenant_id, thread_id FROM agboss_thread_locks WHERE thread_id = 'thread-gone'",
    );
    expect(locks).toEqual([{ tenant_id: "tenant-b", thread_id: "thread-gone" }]);
  });
});

describe("the thread's lock orders its writers", () => {
  it("an append waits for the holder of the thread's lock row, and is not lost", async () => {
    const { pool } = connectionTo(database.url(), database.prefix);
    const thread = other("thread-locked");
    await pool.inTransaction((client) =>
      appendRecordStatus(client, thread, { status: "running", context: undefined, at: AT }),
    );
    const holder = await mysql.createConnection({ uri: database.url() });
    await holder.query("START TRANSACTION");
    await holder.query(
      "SELECT 1 FROM agboss_thread_locks WHERE tenant_id = 'acme' AND thread_id = 'thread-locked' FOR UPDATE",
    );

    const appended = pool.inTransaction((client) =>
      appendRecordStatus(client, thread, { status: "paused", context: undefined, at: AT }),
    );
    await waitSeen(database.url(), database.name());
    expect(await stored(thread)).toHaveLength(1);
    await holder.query("COMMIT");
    await holder.end();
    await appended;

    expect((await stored(thread)).map((one) => one.to_status)).toEqual(["running", "paused"]);
  });

  it("the thread's writers hold its lock to the end of their transaction: a second waits for the first's commit", async () => {
    const { pool } = connectionTo(database.url(), database.prefix);
    const thread = other("thread-turns");
    let second: Promise<void> | undefined;

    await pool.inTransaction(async (client) => {
      await appendRecordStatus(client, thread, { status: "running", context: undefined, at: AT });
      second = pool.inTransaction((other2) =>
        appendRecordStatus(other2, thread, { status: "paused", context: undefined, at: AT }),
      );
      await waitSeen(database.url(), database.name());
    });
    await second;

    expect((await stored(thread)).map((one) => [one.seq, one.to_status])).toEqual([
      [1, "running"],
      [2, "paused"],
    ]);
  });

  it("forgetting a thread waits for a writer that holds its lock, and removes the row that writer appended", async () => {
    const { pool } = connectionTo(database.url(), database.prefix);
    const thread = other("thread-forgotten");
    await pool.inTransaction((client) =>
      appendRecordStatus(client, thread, { status: "running", context: undefined, at: AT }),
    );
    let forgotten: Promise<void> | undefined;

    await pool.inTransaction(async (client) => {
      await appendRecordStatus(client, thread, { status: "paused", context: undefined, at: AT });
      forgotten = statusForgotten(pool, thread);
      await waitSeen(database.url(), database.name());
    });
    await forgotten;

    // the rows are read under the thread's lock: the one appended meanwhile is read and removed too
    expect(await stored(thread)).toEqual([]);
    const locks = await rawRows(
      database.url(),
      "SELECT thread_id FROM agboss_thread_locks WHERE thread_id = 'thread-forgotten'",
    );
    expect(locks).toEqual([]);
  });

  it("racing writers of one thread number its rows one by one, none twice", async () => {
    const { pool } = connectionTo(database.url(), database.prefix);
    const thread = other("thread-race");
    // six distinct thread statuses: whichever order they run in, each is a change of the last
    const statuses = ["running", "paused", "answered", "failed", "stopped", "cancelled"];

    await Promise.all(
      statuses.map((status) =>
        pool.inTransaction((client) =>
          appendRecordStatus(client, thread, { status, context: undefined, at: AT }),
        ),
      ),
    );

    const rows = await stored(thread);
    expect(rows.map((one) => one.seq)).toEqual([1, 2, 3, 4, 5, 6]);
    for (const [at, one] of rows.entries())
      expect(one.from_status).toBe(at === 0 ? null : rows[at - 1]?.to_status);
  });
});
