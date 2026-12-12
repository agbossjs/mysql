import { EffectErasedError } from "@agboss/core";
import { VirtualClock } from "@agboss/core/testing";
import { describe, expect, it } from "vitest";
import { testDatabase } from "../support/database.js";
import { raw } from "../support/record-stores.js";
import { instanceOn, intentOf, keyOf, leaseOf } from "./outbound-call-support.js";

/**
 * Which row an outbound call's lookup finds (agbossjs/agboss#1317d): a step's key by its step; a
 * business key by its identity and, after a rotation of the idempotency secret, by the digest the
 * previous secret made — the previous one only when the current finds none; an erased row is refused.
 */
const database = testDatabase();

describe("findByKey", () => {
  it("after a rotation: none under the new digest, the row under the previous one", async () => {
    const stores = instanceOn(database.url(), new VirtualClock(), 0);
    const lease = await leaseOf(stores, "rotation");
    const old = keyOf(lease, { businessKey: "digest-old", fingerprint: "f" });
    await stores.calls.saveIfAbsent(old, intentOf(old));

    const rotated = keyOf(lease, {
      businessKey: "digest-new",
      previousBusinessKey: "digest-old",
      fingerprint: "f",
    });
    const unrelated = keyOf(lease, { businessKey: "digest-other", fingerprint: "f" });

    expect((await stores.calls.findByKey(rotated))?.businessKey).toBe("digest-old");
    expect(await stores.calls.findByKey(unrelated)).toBeUndefined();
  });

  it("the row under the new digest wins over the previous one", async () => {
    const stores = instanceOn(database.url(), new VirtualClock(), 0);
    const lease = await leaseOf(stores, "rotation-new");
    for (const businessKey of ["digest-old-2", "digest-new-2"]) {
      const key = keyOf(lease, { businessKey, fingerprint: "f" });
      await stores.calls.saveIfAbsent(key, intentOf(key));
    }

    const found = await stores.calls.findByKey(
      keyOf(lease, {
        businessKey: "digest-new-2",
        previousBusinessKey: "digest-old-2",
        fingerprint: "f",
      }),
    );

    expect(found?.businessKey).toBe("digest-new-2");
  });

  it("an erased row is refused, never replayed", async () => {
    const stores = instanceOn(database.url(), new VirtualClock(), 0);
    const lease = await leaseOf(stores, "erased-lookup");
    const key = keyOf(lease);
    await stores.calls.saveIfAbsent(key, intentOf(key));
    await raw(
      database.url(),
      "UPDATE agboss_outbound_calls SET erased = 1 WHERE root_execution_id = 'erased-lookup'",
    );

    await expect(stores.calls.findByKey(key)).rejects.toBeInstanceOf(EffectErasedError);
  });
});
