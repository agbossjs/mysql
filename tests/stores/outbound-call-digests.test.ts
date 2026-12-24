import { effectKeyForTesting } from "@agboss/core/testing/contracts";
import { describe, expect, it } from "vitest";
import type { Queryable } from "../../src/connection/query.js";
import {
  digestsOf,
  lockDigests,
  LockOwner,
  lockNamesOf,
} from "../../src/stores/business-key-digests.js";
import { freedLocks, type Transactions } from "../../src/stores/fenced-effects/effect-retention.js";
import { isRecordedBefore } from "../../src/stores/outbound-calls/outbound-call-lookup.js";

/** Which digests of a business key are looked up, and in which order they are locked, with no database (agbossjs/agboss#1628). */
const KEY = effectKeyForTesting({
  scopeKey: "default:run-1",
  tenantId: "default",
  leaseExecutionId: "run-1",
  token: 1,
  idempotencyKey: "run-1:charge:1",
  name: "charge",
});

/** A session that answers `rows` to a `SELECT` and records what it was sent. */
function recording(rows: readonly object[] = []) {
  const sent: { readonly sql: string; readonly values: readonly unknown[] }[] = [];
  const client: Queryable = {
    run: (sql, values = []) => {
      sent.push({ sql, values });
      return Promise.resolve({
        rows: sql.startsWith("SELECT") ? rows : [],
        affectedRows: 1,
        insertId: 0,
      });
    },
  };
  return { client, sent };
}

describe("digestsOf", () => {
  it("the current digest first, then the previous one; one of each; none without a business key", () => {
    expect(digestsOf("b", "a")).toEqual(["b", "a"]);
    expect(digestsOf("a", "b")).toEqual(["a", "b"]);
    expect(digestsOf("a", "a")).toEqual(["a"]);
    expect(digestsOf("a", undefined)).toEqual(["a"]);
    expect(digestsOf(undefined, undefined)).toEqual([]);
  });
});

describe("lockDigests", () => {
  it.each([
    ["a", "b"],
    ["b", "a"],
  ])(
    "locks both digests in one order, whichever is the current one (%s, %s)",
    async (...digests) => {
      const { client, sent } = recording();

      await lockDigests(client, KEY, digests);

      expect(sent.map(({ values }) => values)).toEqual([
        ["default", "charge", "a"],
        ["default", "charge", "b"],
      ]);
      expect(sent.every(({ sql }) => sql.includes("ON DUPLICATE KEY UPDATE"))).toBe(true);
    },
  );
});

describe("lockNamesOf", () => {
  it("a call's, a root's and an effect's lock of one digest are three rows that fit their column", () => {
    const long = "k".repeat(200);
    const [call] = lockNamesOf(LockOwner.Call, [long]);
    const [root] = lockNamesOf(LockOwner.Root, [long]);

    expect(call).toMatch(/^call:[0-9a-f]{64}$/u);
    expect(root).toMatch(/^root:[0-9a-f]{64}$/u);
    expect(lockNamesOf(LockOwner.Call, ["a", "b"])).toHaveLength(2);
  });
});

describe("isRecordedBefore", () => {
  it("a step's key and a business key with one digest send nothing: the insert decides", async () => {
    const { client, sent } = recording([{ found: 1 }]);

    expect(await isRecordedBefore(client, KEY)).toBe(false);
    expect(await isRecordedBefore(client, effectKeyForTesting(KEY, { businessKey: "a" }))).toBe(
      false,
    );
    expect(sent).toEqual([]);
  });

  it("in a rotation: both digests locked, then the previous one looked up", async () => {
    const key = effectKeyForTesting(KEY, { businessKey: "new", previousBusinessKey: "old" });
    const [found, none] = [recording([{ found: 1 }]), recording()];

    expect(await isRecordedBefore(found.client, key)).toBe(true);
    expect(await isRecordedBefore(none.client, key)).toBe(false);
    for (const { sent } of [found, none]) {
      expect(sent.map(({ sql }) => sql.split(" ")[0])).toEqual(["INSERT", "INSERT", "SELECT"]);
      expect(sent[2]?.values).toEqual(["default", "charge", "old"]);
    }
  });
});

describe("the retention of the lock rows", () => {
  it("takes each orphan in a transaction of its own: a writer waits for one row, never for the whole run", async () => {
    const orphans = ["call:1", "call:2", "root:1"].map((business_key) => ({
      tenant_id: "default",
      name: "charge",
      business_key,
    }));
    const taken: unknown[][] = [];
    const inTransaction: Transactions["inTransaction"] = async (work) => {
      const { client, sent } = recording([{ tenant_id: "default" }]);
      const result = await work(client);
      taken.push(
        sent.filter(({ sql }) => sql.includes("SKIP LOCKED")).map(({ values }) => values[2]),
      );
      return result;
    };

    await freedLocks({
      inTransaction,
      inLongTransaction: (work) => work(recording(orphans).client),
    });

    expect(taken).toEqual([["call:1"], ["call:2"], ["root:1"]]);
  });
});
