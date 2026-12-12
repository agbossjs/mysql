import type { MeshRequestKey, MeshRequestRecord } from "@agboss/core";
import { beforeEach, describe, expect, it } from "vitest";
import { MySqlConnection } from "../../src/connection/mysql-connection.js";
import { MySqlMeshRequestRepository } from "../../src/stores/mysql-mesh-request.repository.js";
import { testDatabase, truncateAll } from "../support/database.js";

/**
 * The clauses a mesh request's safety rests on (agbossjs/agboss#398): the tenant, the peer and the
 * key's text are the identity (two tenants share every other id), a takeover needs the same tool
 * and arguments and a lapsed unanswered lease, and only the attempt that holds a request changes it.
 */
const database = testDatabase();
const NINE = Date.parse("2026-01-05T09:00:00.000Z");
const iso = (ms: number): string => new Date(ms).toISOString();

const requestOf = (tenantId: string, attemptId: string, at = NINE): MeshRequestRecord => ({
  tenantId,
  peer: "p",
  idempotencyKey: "k",
  tool: "charge",
  requestHash: "h",
  attemptId,
  createdAt: iso(at),
  expiresAt: iso(at + 86_400_000),
  lockedUntil: iso(at + 30_000),
});

const keyOf = (tenantId: string): MeshRequestKey => ({ tenantId, peer: "p", idempotencyKey: "k" });

beforeEach(() => truncateAll(database.url(), database.prefix));

const open = () => {
  const connection = new MySqlConnection({ url: database.url(), tablePrefix: "", poolSize: 4 });
  return { connection, store: new MySqlMeshRequestRepository(connection) };
};

describe("MySqlMeshRequestRepository clauses", () => {
  it("two tenants with the same peer and key are two requests", async () => {
    const { connection, store } = open();
    expect(await store.saveIfAbsent(requestOf("a", "a1"))).toBe(true);
    expect(await store.saveIfAbsent(requestOf("b", "b1"))).toBe(true);
    expect(await store.saveResponse(keyOf("a"), "a1", { done: "a" })).toBe(true);
    expect((await store.findByKey(keyOf("b")))?.response).toBeUndefined();
    expect(await store.deleteByKey(keyOf("b"), "a1")).toBe(false);
    await connection.onDestroy();
  });

  it("only an unanswered request whose lease lapsed is taken over", async () => {
    const { connection, store } = open();
    await store.saveIfAbsent(requestOf("a", "a1"));
    expect(await store.saveIfAbsent(requestOf("a", "a2", NINE + 1000))).toBe(false);
    expect(await store.saveIfAbsent(requestOf("a", "a2", NINE + 30_000))).toBe(true);
    expect((await store.findByKey(keyOf("a")))?.attemptId).toBe("a2");
    expect(await store.saveResponse(keyOf("a"), "a1", 1)).toBe(false);
    expect(await store.saveResponse(keyOf("a"), "a2", null)).toBe(true);
    expect((await store.findByKey(keyOf("a")))?.response).toBeNull();
    expect(await store.saveIfAbsent(requestOf("a", "a3", NINE + 90_000))).toBe(false);
    await connection.onDestroy();
  });

  it("a takeover with other arguments is refused", async () => {
    const { connection, store } = open();
    await store.saveIfAbsent(requestOf("a", "a1"));
    const other = { ...requestOf("a", "a2", NINE + 40_000), requestHash: "other" };
    expect(await store.saveIfAbsent(other)).toBe(false);
    await connection.onDestroy();
  });

  it("two instances admitting one key: exactly one wins", async () => {
    const one = open();
    const two = open();
    const results = await Promise.all([
      one.store.saveIfAbsent(requestOf("a", "a1")),
      two.store.saveIfAbsent(requestOf("a", "a2")),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
    await one.connection.onDestroy();
    await two.connection.onDestroy();
  });
});
