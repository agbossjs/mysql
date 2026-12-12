import { ExecutionError } from "@agboss/core";
import { OutboundCallLeaseState } from "@agboss/core/stores";
import { effectKeyForTesting } from "@agboss/core/testing/contracts";
import { hours, seconds } from "@agboss/core/units";
import { describe, expect, it } from "vitest";
import { testDatabase } from "../support/database.js";
import { rawRows } from "../support/history-stores.js";
import { marksOn } from "../support/mark-stores.js";

/**
 * Each clause of the fence's statements a test proves (agbossjs/agboss#1327): dropping it from the
 * statement, one at a time, fails one of these. Two trees of two tenants share one root id: a
 * statement that names a tree touches no other's.
 */
const database = testDatabase();

const keyOf = (tenantId: string, root: string, token: number, expiresAt?: Date) =>
  effectKeyForTesting({
    scopeKey: `${tenantId}:${root}`,
    tenantId,
    leaseExecutionId: root,
    token,
    idempotencyKey: `${root}:charge-action:1`,
    name: "charge",
    ...(expiresAt === undefined ? {} : { expiresAt }),
  });

describe("the fence of two trees that share a root id", () => {
  it("reads its own tenant's lease: another tenant's live lease does not hold a released one", async () => {
    const { effects, leases } = marksOn(database);
    await leases.acquire("tenant-b", "root-fence", hours(1));
    const own = await leases.acquire("tenant-a", "root-fence", hours(1));
    if (own === undefined) throw new Error("no lease taken");
    await leases.release(own);

    const written = await effects
      .runOnce(keyOf("tenant-a", "root-fence", own.token), () => ({ receipt: "r" }))
      .catch((error: unknown) => error);

    expect(written).toBeInstanceOf(ExecutionError.Fenced);
  });

  it("reads its own tenant's cancel mark: another tenant's cancelled tree does not refuse it", async () => {
    const { effects, leases } = marksOn(database);
    await leases.acquire("tenant-b", "root-cancel", hours(1));
    await leases.requestCancel({ tenantId: "tenant-b", rootExecutionId: "root-cancel" });
    const own = await leases.acquire("tenant-a", "root-cancel", hours(1));

    const written = await effects
      .runOnce(keyOf("tenant-a", "root-cancel", own?.token ?? 0), () => ({ receipt: "r" }))
      .catch((error: unknown) => error);

    expect(written).not.toBeInstanceOf(ExecutionError.CancelFenced);
    expect(written).toMatchObject({ result: { receipt: "r" } });
  });

  it("refreshes the mark's time with every fenced write: a retention keeps a scope in use", async () => {
    const { effects, leases, clock } = marksOn(database);
    const lease = await leases.acquire("tenant-a", "root-mark-time", hours(1));
    const key = keyOf("tenant-a", "root-mark-time", lease?.token ?? 0);
    await effects.runOnce(key, () => ({ receipt: "r" }));
    await clock.advance(seconds(10));

    await effects.runOnce(key, () => ({ receipt: "r" }));

    expect(
      await rawRows(
        database.url(),
        "SELECT stored_at FROM agboss_fenced_effect_marks WHERE scope_key = 'tenant-a:root-mark-time'",
      ),
    ).toEqual([{ stored_at: clock.now().getTime() }]);
  });

  it("the mark's expiry is the latest of every key's: never over any date, a later date over an earlier one", async () => {
    const { effects, leases, clock } = marksOn(database);
    const lease = await leases.acquire("tenant-a", "root-expiry", hours(5));
    const token = lease?.token ?? 0;
    const expiryOf = async () =>
      (
        await rawRows(
          database.url(),
          "SELECT expires_at FROM agboss_fenced_effect_marks WHERE scope_key = 'tenant-a:root-expiry'",
        )
      )[0]?.expires_at;
    const later = new Date(clock.now().getTime() + hours(2));
    const earlier = new Date(clock.now().getTime() + hours(1));
    const keyAt = (name: string, expiresAt?: Date) =>
      effectKeyForTesting({
        scopeKey: "tenant-a:root-expiry",
        tenantId: "tenant-a",
        leaseExecutionId: "root-expiry",
        token,
        idempotencyKey: `root-expiry:${name}`,
        name,
        ...(expiresAt === undefined ? {} : { expiresAt }),
      });

    await effects.runOnce(keyAt("a", later), () => ({ receipt: "r" }));
    await effects.runOnce(keyAt("b", earlier), () => ({ receipt: "r" }));
    expect(Number(await expiryOf())).toBe(later.getTime());
    await effects.runOnce(keyAt("c"), () => ({ receipt: "r" }));
    expect(await expiryOf()).toBeNull();
    await effects.runOnce(keyAt("d", later), () => ({ receipt: "r" }));
    expect(await expiryOf()).toBeNull();
  });

  it("closes the expired lease of its own tenant and no other's, and reads its own state", async () => {
    const { calls, leases, clock } = marksOn(database);
    await leases.acquire("tenant-b", "root-close", seconds(1));
    const own = await leases.acquire("tenant-a", "root-close", seconds(1));
    await clock.advance(seconds(5));
    const state = { tenantId: "tenant-a", leaseExecutionId: "root-close", token: own?.token ?? 0 };

    expect(await calls.leaseStateOf(state)).toBe(OutboundCallLeaseState.LeaseClosed);

    expect(
      await rawRows(
        database.url(),
        "SELECT tenant_id, released, superseded FROM agboss_execution_leases WHERE root_execution_id = 'root-close' ORDER BY tenant_id",
      ),
    ).toEqual([
      { tenant_id: "tenant-a", released: 1, superseded: 1 },
      { tenant_id: "tenant-b", released: 0, superseded: 0 },
    ]);
    expect(await calls.leaseStateOf(state)).toBe(OutboundCallLeaseState.Ended);
  });
});
