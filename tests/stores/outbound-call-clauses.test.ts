import { OutboundCallStatus } from "@agboss/core";
import { OutboundCallLeaseState } from "@agboss/core/stores";
import { VirtualClock } from "@agboss/core/testing";
import mysql from "mysql2/promise";
import { describe, expect, it } from "vitest";
import { testDatabase } from "../support/database.js";
import { holding } from "./queue-lock-support.js";
import { blockedBy } from "./queue-lock-support.js";
import { raw, rawRows } from "../support/record-stores.js";
import { instanceOn, intentOf, keyOf, leaseOf, PENDING } from "./outbound-call-support.js";

/**
 * The clauses the outbound-call store's safety rests on, each proved against a real MySQL: the lease
 * row's lock in `leaseStateOf`, the call row's lock and re-check in a move, the erased and tenant
 * predicates (two tenants that share every id).
 */
const database = testDatabase();
const url = () => database.url();
const stores = () => instanceOn(url(), new VirtualClock(), 0);

describe("the lease row's lock", () => {
  it("leaseStateOf waits for a holder of the lease row, then answers what the holder left", async () => {
    const { calls, leases } = stores();
    const lease = await leaseOf({ calls, leases }, "state-lock");
    const holder = await holding(
      url(),
      "SELECT 1 FROM agboss_execution_leases WHERE tenant_id = 'default' AND root_execution_id = 'state-lock' FOR UPDATE",
    );

    const state = calls.leaseStateOf({
      tenantId: "default",
      leaseExecutionId: "state-lock",
      token: lease.token,
    });
    const isBlocked = await blockedBy(url(), holder.id, state);
    await holder.end();

    expect(isBlocked).toBe(true);
    expect(await state).toBe(OutboundCallLeaseState.Live);
  });
});

describe("a move locks the call's row and compares on the locked row", () => {
  /** Another transaction changes the row's owner and holds it; the move waits, then finds it changed. */
  async function movedWhileOwnerChanges() {
    const { calls, leases } = stores();
    const lease = await leaseOf({ calls, leases }, "cas-lock");
    const key = keyOf(lease);
    await calls.saveIfAbsent(key, intentOf(key));
    const other = await mysql.createConnection({ uri: url() });
    await other.query("SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED");
    await other.query("START TRANSACTION");
    await other.query(
      "UPDATE agboss_outbound_calls SET attempt_owner = 'taken' WHERE root_execution_id = 'cas-lock'",
    );
    const [ids] = await other.query("SELECT CONNECTION_ID() AS id");
    const move = calls.markPending(key, PENDING, { attempt: 2, attemptOwner: "late" });
    const isBlocked = await blockedBy(url(), (ids as { id: number }[])[0]?.id ?? -1, move);
    await other.query("COMMIT");
    await other.end();
    return { isBlocked, isMoved: await move };
  }

  it("a move waits for the row's holder and, the owner changed meanwhile, writes nothing", async () => {
    const { isBlocked, isMoved } = await movedWhileOwnerChanges();

    expect(isBlocked).toBe(true);
    expect(isMoved).toBe(false);
    expect(
      await rawRows(
        url(),
        "SELECT attempt_owner FROM agboss_outbound_calls WHERE root_execution_id = 'cas-lock'",
      ),
    ).toEqual([{ attempt_owner: "taken" }]);
  });

  it("an attempt other than the caller read is not moved", async () => {
    const { calls, leases } = stores();
    const lease = await leaseOf({ calls, leases }, "cas-attempt");
    const key = keyOf(lease);
    await calls.saveIfAbsent(key, intentOf(key));

    expect(
      await calls.markPending(key, { ...PENDING, attempt: 5 }, { attempt: 6, attemptOwner: "o" }),
    ).toBe(false);
    expect(await calls.markPending(key, PENDING, { attempt: 2, attemptOwner: "o" })).toBe(true);
  });

  it("an erased row is never moved or completed", async () => {
    const { calls, leases } = stores();
    const lease = await leaseOf({ calls, leases }, "erased-row");
    const key = keyOf(lease);
    await calls.saveIfAbsent(key, intentOf(key));
    await raw(
      url(),
      "UPDATE agboss_outbound_calls SET erased = 1 WHERE root_execution_id = 'erased-row'",
    );

    expect(await calls.markCompleted(key, "owner-1", '"done"', null)).toBe(false);
    expect(await calls.markPending(key, PENDING, { attempt: 2, attemptOwner: "o" })).toBe(false);
  });
});

describe("a statement is its tenant's own", () => {
  it("listings and the lease's state never cross tenants that share every id", async () => {
    const { calls, leases } = stores();
    for (const tenantId of ["tenant-a", "tenant-b"]) {
      const lease = await leaseOf({ calls, leases }, "shared-root", undefined, tenantId);
      const key = keyOf(lease, { businessKey: "shared-order", fingerprint: "f" });
      await calls.saveIfAbsent(key, intentOf(key, `owner-${tenantId}`));
    }

    const a = await calls.findAllByTenantIdAndRootExecutionId("tenant-a", "shared-root");
    const page = await calls.findAllByTenantIdAndStatus({
      tenantId: "tenant-b",
      status: OutboundCallStatus.Pending,
    });

    expect(a.map((call) => call.attemptOwner)).toEqual(["owner-tenant-a"]);
    expect(page.items.map((call) => call.attemptOwner)).toEqual(["owner-tenant-b"]);
    expect(
      await calls.leaseStateOf({ tenantId: "tenant-a", leaseExecutionId: "shared-root", token: 1 }),
    ).toBe(OutboundCallLeaseState.Live);
    expect(
      await calls.leaseStateOf({ tenantId: "tenant-c", leaseExecutionId: "shared-root", token: 1 }),
    ).toBe(OutboundCallLeaseState.Ended);
  });

  it("one business key under two tenants is two intents", async () => {
    const { calls, leases } = stores();
    const saved: boolean[] = [];
    for (const tenantId of ["tenant-d", "tenant-e"]) {
      const lease = await leaseOf({ calls, leases }, "tenant-bk", undefined, tenantId);
      const key = keyOf(lease, { businessKey: "one-order", fingerprint: "f" });
      saved.push(await calls.saveIfAbsent(key, intentOf(key)));
    }

    expect(saved).toEqual([true, true]);
  });
});
