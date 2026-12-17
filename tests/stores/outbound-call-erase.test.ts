import { ErasureKind, StoreClock, StoreTimeSource } from "@agboss/core";
import { describe, expect, it } from "vitest";
import { MySqlFencedEffectRepository, MySqlOutboundCallRepository } from "../../src/index.js";
import { testDatabase } from "../support/database.js";
import { connectionTo } from "../support/history-stores.js";

/**
 * The fencing stores' erasure on their own connection (agbossjs/mysql#3, #4): `eraseData` of the
 * fenced-effect and the outbound-call store runs their data map on the store's pool and reports by
 * collection. The data maps themselves are proved by the erasure proof of the store conformance;
 * this is the `effects-and-calls` mutation shard's look at the two stores' wiring.
 */
const database = testDatabase();
const scope = { kind: ErasureKind.Tenant, tenantId: "nobody-here" } as const;
const target = { scope, keys: () => Promise.resolve({ roots: [], threads: [] }) };

describe("the fencing stores' eraseData", () => {
  it("each runs its own data map on its pool: a report by its collections", async () => {
    const connection = connectionTo(database.url());
    const clock = new StoreClock(StoreTimeSource.Database);
    const effects = await new MySqlFencedEffectRepository(connection, clock).eraseData(target);
    const calls = await new MySqlOutboundCallRepository(connection, clock).eraseData(target);

    expect(Object.keys({ ...effects.erased, ...effects.tombstoned })).toEqual(
      expect.arrayContaining([
        "agboss_fenced_effect_results",
        "agboss_fenced_effect_business_results",
      ]),
    );
    expect(Object.keys({ ...calls.erased, ...calls.tombstoned })).toEqual(
      expect.arrayContaining(["agboss_outbound_calls"]),
    );
  });
});
