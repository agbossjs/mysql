import { type ExecutionLease, OutboundCallStatus, StoreClock, StoreTimeSource } from "@agboss/core";
import type { EffectKey, EffectKeyFields, OutboundCallIntent } from "@agboss/core/stores";
import { effectKeyForTesting } from "@agboss/core/testing/contracts";
import type { Clock } from "@agboss/core";
import { hours, seconds } from "@agboss/core/units";
import { MySqlExecutionLeaseRepository } from "../../src/stores/mysql-execution-lease.repository.js";
import { MySqlOutboundCallRepository } from "../../src/stores/mysql-outbound-call.repository.js";
import { TestApplicationContext } from "../support/application-context.js";
import { connectionTo } from "../support/record-stores.js";

/** The helpers of the outbound-call store tests: instances on pools of their own, keys, intents, leases. */

/** One application instance's stores. */
export interface Instance {
  readonly calls: MySqlOutboundCallRepository;
  readonly leases: MySqlExecutionLeaseRepository;
}

/** One application instance's outbound-call and lease stores on a pool of its own. */
export function instanceOn(
  url: string,
  clock: Clock,
  index: number,
  time: StoreTimeSource = StoreTimeSource.Test,
): Instance {
  const connection = connectionTo(url);
  const storeClock = new StoreClock(time, clock);
  return {
    calls: new MySqlOutboundCallRepository(connection, storeClock),
    leases: new MySqlExecutionLeaseRepository(
      connection,
      storeClock,
      new TestApplicationContext(`instance-${String(index)}`),
    ),
  };
}

export const keyOf = (lease: ExecutionLease, extra: Partial<EffectKeyFields> = {}): EffectKey =>
  effectKeyForTesting({
    scopeKey: `${lease.tenantId}:${lease.rootExecutionId}`,
    tenantId: lease.tenantId,
    leaseExecutionId: lease.rootExecutionId,
    token: lease.token,
    idempotencyKey: `${lease.rootExecutionId}:charge-action:1`,
    name: "charge",
    ...extra,
  });

export const intentOf = (key: EffectKey, owner = "owner-1"): OutboundCallIntent => ({
  rootExecutionId: key.leaseExecutionId,
  executionId: key.leaseExecutionId,
  workflow: "charge-workflow",
  target: "payments",
  operation: "charge",
  idempotencyKey: `${key.idempotencyKey}:${key.name}`,
  request: '{"orderId":"order-7"}',
  attempt: 1,
  attemptOwner: owner,
  step: { nodeId: "charge-action", visitNumber: 1 },
});

export async function leaseOf(
  stores: Instance,
  root: string,
  length = hours(1),
  tenantId = "default",
): Promise<ExecutionLease> {
  const lease = await stores.leases.acquire(tenantId, root, length);
  if (lease === undefined) throw new Error(`the lease of ${root} is held`);
  return lease;
}

/** A lease that was never taken: its key is refused by the fence. */
export const NO_LEASE: ExecutionLease = {
  tenantId: "default",
  rootExecutionId: "none",
  holderInstanceId: "none",
  token: 1,
  expiresAt: new Date(0),
  remaining: seconds(30),
};

/** What a fresh intent's row is: pending, attempt 1, owned by `owner-1`. */
export const PENDING = { status: OutboundCallStatus.Pending, attempt: 1, attemptOwner: "owner-1" };
