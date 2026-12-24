import { EffectErasedError, OutboundCallStatus } from "@agboss/core";
import { pendingOutboundCallOf, type EffectKey } from "@agboss/core/stores";
import { effectKeyForTesting } from "@agboss/core/testing/contracts";
import { describe, expect, it } from "vitest";
import { onDatabase, testDatabase } from "../support/database.js";
import { LockOwner, lockNamesOf } from "../../src/stores/business-key-digests.js";
import { blockedBefore, finish, openTransaction } from "./pause-locks.js";
import { SAVE, saveValuesOf } from "../../src/stores/outbound-calls/outbound-call-rows.js";
import { holding, waiting } from "./queue-lock-support.js";
import {
  instanceOn,
  intentOf,
  keyAt,
  NEIGHBOURS,
  ORDERS,
  ownerOf,
  stateOf,
  Step,
  tenantErasure,
} from "./rotation-support.js";

/**
 * One outbound call of one business key while its `idempotencySecret` is replaced instance by instance
 * (agbossjs/agboss#1628): two instances hold its two digests the other way round, and a second intent is a second send.
 */
const database = testDatabase();

/** The columns of another step's row under the digest `key` writes. */
const heldValuesOf = (key: EffectKey) =>
  saveValuesOf(
    effectKeyForTesting(key, { scopeKey: "default:held", idempotencyKey: "held:charge-action:1" }),
    pendingOutboundCallOf(key, intentOf(key), new Date("2026-01-05T09:00:00Z")),
    "held",
  );

describe("an outbound call of one business key from two steps of a new secret's rollout", () => {
  it.each(NEIGHBOURS)(
    "both looked and found none, then both record the intent: one does (first: %s; then: %s)",
    async (one, other) => {
      const [a, b] = [instanceOn(database.url()), instanceOn(database.url())];
      const order = `looked-${one}-${other}`;
      const first = await keyAt(a, one, { root: `${order}-a`, order });
      const second = await keyAt(b, other, { root: `${order}-b`, order });
      expect(await a.calls.findByKey(first)).toBeUndefined();
      expect(await b.calls.findByKey(second)).toBeUndefined();

      expect(await a.calls.saveIfAbsent(first, intentOf(first))).toBe(true);
      expect(await b.calls.saveIfAbsent(second, intentOf(second))).toBe(false);

      expect(await b.calls.findByKey(second)).toMatchObject({ attemptOwner: ownerOf(first) });
    },
  );

  it.each(ORDERS)(
    "at the same moment, the first stopped before its row is written: one records (first: %s; then: %s)",
    async (one, other) => {
      const [a, b] = [instanceOn(database.url()), instanceOn(database.url())];
      const order = `race-${one}`;
      const first = await keyAt(a, one, { root: `${order}-a`, order });
      const second = await keyAt(b, other, { root: `${order}-b`, order });
      // a row of the first one's digest, not committed: its insert waits for it, after its own look
      const holder = await holding(database.url(), SAVE, heldValuesOf(first));
      const saves = [a.calls.saveIfAbsent(first, intentOf(first))];
      await waiting(database.url(), 1, Promise.all(saves));
      const late = b.calls.saveIfAbsent(second, intentOf(second));
      // the second waits as well, or is through: the server says which
      await waiting(database.url(), 2, late);
      await holder.end();

      expect(await Promise.all([...saves, late])).toEqual([true, false]);
    },
  );

  it("a save that waits for the retention to remove its key's lock row records its intent, once", async () => {
    const [a, b] = [instanceOn(database.url()), instanceOn(database.url())];
    const order = "swept";
    const first = await keyAt(a, Step.Prepared, { root: "swept-a", order });
    const second = await keyAt(b, Step.Rotated, { root: "swept-b", order });
    const [lock] = lockNamesOf(LockOwner.Call, [`new-${order}`]);
    const row = [first.tenantId, first.name, lock ?? ""];
    await onDatabase(database.url(), [
      `INSERT INTO agboss_fenced_effect_business_locks (tenant_id, name, business_key)
       VALUES (${row.map((text) => `'${text}'`).join(", ")})`,
    ]);
    const sweep = await openTransaction(database.url());
    await sweep.connection.query(
      "DELETE FROM agboss_fenced_effect_business_locks WHERE tenant_id = ? AND name = ? AND business_key = ?",
      row,
    );

    const save = a.calls.saveIfAbsent(first, intentOf(first));
    const hasWaited = await blockedBefore(database.url(), sweep.id, save);
    await finish(sweep, "COMMIT");

    expect(hasWaited).toBe(true);
    expect(await save).toBe(true);
    expect(await b.calls.saveIfAbsent(second, intentOf(second))).toBe(false);
  });

  it("many keys at once from both steps: each recorded once, and no two instances block each other", async () => {
    const [a, b] = [instanceOn(database.url()), instanceOn(database.url())];
    const orders = Array.from({ length: 12 }, (_, index) => `many-${String(index)}`);
    const pairs = await Promise.all(
      orders.map(async (order) => ({
        first: await keyAt(a, Step.Prepared, { root: `${order}-a`, order }),
        second: await keyAt(b, Step.Rotated, { root: `${order}-b`, order }),
      })),
    );

    const saved = await Promise.all(
      pairs.map(({ first, second }) =>
        Promise.all([
          a.calls.saveIfAbsent(first, intentOf(first)),
          b.calls.saveIfAbsent(second, intentOf(second)),
        ]),
      ),
    );

    expect(saved.map((pair) => pair.filter(Boolean).length)).toEqual(orders.map(() => 1));
  });
});

describe("a call recorded under the other secret's digest", () => {
  const recorded = async (order: string, tenantId = "default") => {
    const [a, b] = [instanceOn(database.url()), instanceOn(database.url())];
    const first = await keyAt(a, Step.Prepared, { root: `${order}-a`, order, tenantId });
    await a.calls.saveIfAbsent(first, intentOf(first));
    const second = await keyAt(b, Step.Rotated, { root: `${order}-b`, order, tenantId });
    return { calls: b.calls, first, second };
  };

  it("is completed, and goes at its expiry", async () => {
    const { calls, first, second } = await recorded("complete");
    const expiresAt = new Date("2026-02-01T00:00:00Z");

    expect(await calls.markCompleted(second, ownerOf(first), '"paid"', expiresAt)).toBe(true);

    expect(await calls.findByKey(second)).toMatchObject({
      status: OutboundCallStatus.Completed,
      result: '"paid"',
    });
    expect(await calls.deleteExpired(expiresAt)).toBe(1);
    expect(await calls.findByKey(second)).toBeUndefined();
  });

  it("is failed, then pending again for a new attempt", async () => {
    const { calls, first, second } = await recorded("fail");
    const failure = { name: "Declined", code: "declined", message: "no" };

    expect(await calls.markFailed(second, ownerOf(first), failure, null)).toBe(true);
    const failed = await calls.findByKey(second);
    if (failed === undefined) throw new Error("the failed call is gone");
    expect(failed).toMatchObject({ status: OutboundCallStatus.Failed, failure });
    const claim = { attempt: 2, attemptOwner: "owner-new" };
    expect(await calls.markPending(second, stateOf(failed), claim)).toBe(true);

    expect(await calls.findByKey(second)).toMatchObject({
      status: OutboundCallStatus.Pending,
      ...claim,
    });
  });

  it("is erased: neither replayed nor recorded again", async () => {
    const { calls, second } = await recorded("erase", "rotation-erased");

    await calls.eraseData(tenantErasure("rotation-erased"));

    await expect(calls.findByKey(second)).rejects.toBeInstanceOf(EffectErasedError);
    expect(await calls.saveIfAbsent(second, intentOf(second))).toBe(false);
  });
});
