import { EffectErasedError, IdempotencyRunStatus } from "@agboss/core";
import { effectKeyForTesting } from "@agboss/core/testing/contracts";
import { describe, expect, it } from "vitest";
import { testDatabase } from "../support/database.js";
import { waiting } from "./queue-lock-support.js";
import { instanceOn, keyAt, NEIGHBOURS, Step, tenantErasure } from "./rotation-support.js";

/**
 * One fenced effect of one business key while its `idempotencySecret` is replaced instance by instance
 * (agbossjs/agboss#1628): two instances hold its two digests the other way round, and a second run is a second booking.
 */
const database = testDatabase();

describe("a fenced effect of one business key from two steps of a new secret's rollout", () => {
  it.each(NEIGHBOURS)(
    "at the same moment, the first inside its work: the second waits for it and replays (first: %s; then: %s)",
    async (one, other) => {
      const [a, b] = [instanceOn(database.url()), instanceOn(database.url())];
      const order = `race-${one}-${other}`;
      const first = await keyAt(a, one, { root: `${order}-a`, order });
      const second = await keyAt(b, other, { root: `${order}-b`, order });
      const ran: string[] = [];
      const started: { second?: Promise<{ readonly status: IdempotencyRunStatus }> } = {};

      const outcome = await a.effects.runOnce(first, async () => {
        ran.push("first");
        started.second = b.effects.runOnce(second, () => {
          ran.push("second");
          return { by: "second" };
        });
        // the second either waits for this transaction or is through: the server says which, no timer
        await waiting(database.url(), 1, started.second);
        return { by: "first" };
      });

      expect(outcome.status).toBe(IdempotencyRunStatus.Ran);
      expect(await started.second).toMatchObject({
        status: IdempotencyRunStatus.Replayed,
        result: { by: "first" },
      });
      expect(ran).toEqual(["first"]);
    },
  );

  it("many keys at once from both steps: each runs once, and no two instances block each other", async () => {
    const [a, b] = [instanceOn(database.url()), instanceOn(database.url())];
    const orders = Array.from({ length: 12 }, (_, index) => `many-${String(index)}`);
    const pairs = await Promise.all(
      orders.map(async (order) => ({
        first: await keyAt(a, Step.Prepared, { root: `${order}-a`, order }),
        second: await keyAt(b, Step.Rotated, { root: `${order}-b`, order }),
      })),
    );

    const outcomes = await Promise.all(
      pairs.map(({ first, second }) =>
        Promise.all([
          a.effects.runOnce(first, () => ({ by: "first" })),
          b.effects.runOnce(second, () => ({ by: "second" })),
        ]),
      ),
    );

    expect(outcomes.map((pair) => pair.map(({ status }) => status).sort())).toEqual(
      orders.map(() => [IdempotencyRunStatus.Ran, IdempotencyRunStatus.Replayed].sort()),
    );
  });
});

describe("a result stored under the other secret's digest", () => {
  it("replays until its expiry, then runs again", async () => {
    const [a, b] = [instanceOn(database.url()), instanceOn(database.url())];
    const expiresAt = new Date("2026-02-01T00:00:00Z");
    const first = await keyAt(a, Step.Prepared, { root: "expiry-a", order: "expiry" });
    await a.effects.runOnce(effectKeyForTesting(first, { expiresAt }), () => ({ by: "first" }));
    const second = await keyAt(b, Step.Rotated, { root: "expiry-b", order: "expiry" });
    const again = () => b.effects.runOnce(second, () => ({ by: "second" }));

    expect((await again()).status).toBe(IdempotencyRunStatus.Replayed);
    await b.effects.deleteExpired(expiresAt);

    expect((await again()).status).toBe(IdempotencyRunStatus.Ran);
  });

  it("is erased: refused, never run again", async () => {
    const [a, b] = [instanceOn(database.url()), instanceOn(database.url())];
    const [root, order, tenantId] = ["erase-a", "erase", "rotation-effect-erased"];
    const first = await keyAt(a, Step.Prepared, { root, order, tenantId });
    await a.effects.runOnce(first, () => ({ by: "first" }));
    const second = await keyAt(b, Step.Rotated, { root: "erase-b", order, tenantId });

    await b.effects.eraseData(tenantErasure(tenantId));

    await expect(b.effects.runOnce(second, () => ({ by: "second" }))).rejects.toBeInstanceOf(
      EffectErasedError,
    );
  });
});
