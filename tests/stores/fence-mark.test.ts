import { ExecutionError } from "@agboss/core";
import { effectKeyForTesting } from "@agboss/core/testing/contracts";
import { hours } from "@agboss/core/units";
import { describe, expect, it } from "vitest";
import { onDatabase, testDatabase } from "../support/database.js";
import { marksOn } from "../support/mark-stores.js";

/**
 * The scope's mark is a fence of its own (#500): a key whose lease row holds its token is still
 * refused when a newer token wrote its scope — a lease row restored from a backup, or set back by
 * hand, never lets an older token write again.
 */
const database = testDatabase();

describe("the scope's mark", () => {
  it("a mark above the key's token refuses it: ExecutionError.Fenced naming the mark, nothing runs", async () => {
    const { effects, leases } = marksOn(database);
    const lease = await leases.acquire("default", "root-mark", hours(1));
    const token = lease?.token ?? 0;
    // a newer token of this scope wrote before the lease row was set back to `token`
    await onDatabase(database.url(), [
      `INSERT INTO agboss_fenced_effect_marks (scope_key, highest_token, stored_at) VALUES ('default:root-mark', ${String(token + 5)}, 1)`,
    ]);
    let runs = 0;

    const error = await effects
      .runOnce(
        effectKeyForTesting({
          scopeKey: "default:root-mark",
          tenantId: "default",
          leaseExecutionId: "root-mark",
          token,
          idempotencyKey: "root-mark:charge-action:1:charge",
          name: "charge",
        }),
        () => {
          runs += 1;
          return { receipt: "r1" };
        },
      )
      .catch((reason: unknown) => reason);

    expect(error).toBeInstanceOf(ExecutionError.Fenced);
    expect(error).toMatchObject({ scopeKey: "default:root-mark", token, observedToken: token + 5 });
    expect(runs).toBe(0);
  });
});
