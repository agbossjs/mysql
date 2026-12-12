import { A2ATaskSaveStatus, A2ATaskState, type NewA2ATask } from "@agboss/core/stores";
import { beforeEach, describe, expect, it } from "vitest";
import { MySqlConnection } from "../../src/connection/mysql-connection.js";
import { MySqlA2ATaskRepository } from "../../src/stores/mysql-a2a-task.repository.js";
import { testDatabase, truncateAll } from "../support/database.js";

/**
 * The clauses the A2A task store's safety rests on (agbossjs/agboss#824): a task is the tenant's
 * (two tenants share every id), a message accepted once names its first task, the version and the
 * terminal guard of the compare-and-set.
 */
const database = testDatabase();
const T0 = new Date(1_000_000);

const taskOf = (tenantId: string, messageId = "m", taskId = "t"): NewA2ATask => ({
  endpoint: "e",
  tenantId,
  taskId,
  ownerId: "o",
  contextId: "c",
  skill: "s",
  status: { state: A2ATaskState.Submitted, pendingPauses: [] },
  acceptedAt: T0,
  messageId,
  requestHash: "h",
});

beforeEach(() => truncateAll(database.url(), database.prefix));

const open = () => {
  const connection = new MySqlConnection({ url: database.url(), tablePrefix: "", poolSize: 4 });
  return { connection, store: new MySqlA2ATaskRepository(connection) };
};

describe("MySqlA2ATaskRepository clauses", () => {
  it("two tenants share a task id and a message id without sharing the rows", async () => {
    const { connection, store } = open();
    expect((await store.saveIfAbsent(taskOf("a"))).status).toBe(A2ATaskSaveStatus.Saved);
    expect((await store.saveIfAbsent(taskOf("b"))).status).toBe(A2ATaskSaveStatus.Saved);
    const done = { state: A2ATaskState.Completed, pendingPauses: [] };
    const changed = await store.compareAndSetStatus({ tenantId: "a", taskId: "t" }, 1, done, T0);
    expect(changed?.version).toBe(2);
    expect((await store.findById({ tenantId: "b", taskId: "t" }))?.version).toBe(1);
    await connection.onDestroy();
  });

  it("a second save of one message names the first task; another message's task id is refused", async () => {
    const { connection, store } = open();
    await store.saveIfAbsent(taskOf("a"));
    const again = await store.saveIfAbsent(taskOf("a", "m", "t2"));
    expect(again.status).toBe(A2ATaskSaveStatus.MessageTaken);
    const taken = await store.saveIfAbsent(taskOf("a", "m2", "t"));
    expect(taken.status).toBe(A2ATaskSaveStatus.TaskIdTaken);
    expect(
      await store.findByMessage({ tenantId: "a", ownerId: "o", messageId: "m2" }),
    ).toBeUndefined();
    await connection.onDestroy();
  });

  it("a stale version and a terminal status are never written over", async () => {
    const { connection, store } = open();
    await store.saveIfAbsent(taskOf("a"));
    const key = { tenantId: "a", taskId: "t" };
    const working = { state: A2ATaskState.Working, pendingPauses: [] };
    const done = { state: A2ATaskState.Completed, pendingPauses: [] };
    expect(await store.compareAndSetStatus(key, 7, working, T0)).toBeUndefined();
    expect((await store.compareAndSetStatus(key, 1, done, T0))?.version).toBe(2);
    expect(await store.compareAndSetStatus(key, 2, working, T0)).toBeUndefined();
    await connection.onDestroy();
  });
});
