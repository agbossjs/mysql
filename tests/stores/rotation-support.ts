import {
  ErasureKind,
  StoreClock,
  StoreTimeSource,
  type ErasureTarget,
  type OutboundCallRecord,
} from "@agboss/core";
import { effectKeyForTesting } from "@agboss/core/testing/contracts";
import type { EffectKey, OutboundCallIntent, OutboundCallState } from "@agboss/core/stores";
import { VirtualClock } from "@agboss/core/testing";
import { hours } from "@agboss/core/units";
import { MySqlExecutionLeaseRepository } from "../../src/stores/mysql-execution-lease.repository.js";
import { MySqlFencedEffectRepository } from "../../src/stores/mysql-fenced-effect.repository.js";
import { MySqlOutboundCallRepository } from "../../src/stores/mysql-outbound-call.repository.js";
import { TestApplicationContext } from "../support/application-context.js";
import { connectionTo } from "../support/record-stores.js";

/**
 * Two instances in the rollout of a new `idempotencySecret` (agbossjs/agboss#1628): each makes the digest of a business
 * key under its current secret and under the previous one, so the two hold the same pair the other way round.
 */

/** Which secret an instance writes under, and which other one it knows. */
export enum Step {
  Before = "writes under the old secret, knows no other",
  Prepared = "writes under the old secret, knows the new one",
  Rotated = "writes under the new secret, knows the old one",
  After = "writes under the new secret, knows no other",
}

/** The two steps that write under different secrets, in both orders: whichever comes first, the other finds its work. */
export const ORDERS: readonly (readonly [Step, Step])[] = [
  [Step.Prepared, Step.Rotated],
  [Step.Rotated, Step.Prepared],
];

/** Every two steps that run side by side in a rollout, in both orders: an instance that knows one secret beside one that knows both. */
export const NEIGHBOURS: readonly (readonly [Step, Step])[] = [
  ...ORDERS,
  [Step.Before, Step.Prepared],
  [Step.Prepared, Step.Before],
  [Step.After, Step.Rotated],
  [Step.Rotated, Step.After],
];

/** The digests an instance at `step` holds of the business key `order`. */
export function digestsAt(
  step: Step,
  order: string,
): { readonly businessKey: string; readonly previousBusinessKey?: string } {
  const [old, next] = [`old-${order}`, `new-${order}`];
  switch (step) {
    case Step.Before:
      return { businessKey: old };
    case Step.Prepared:
      return { businessKey: old, previousBusinessKey: next };
    case Step.Rotated:
      return { businessKey: next, previousBusinessKey: old };
    case Step.After:
      return { businessKey: next };
  }
}

/** One instance's stores. */
export interface Instance {
  readonly calls: MySqlOutboundCallRepository;
  readonly effects: MySqlFencedEffectRepository;
  readonly leases: MySqlExecutionLeaseRepository;
}

/** One instance's stores on the database at `url`, with a pool of its own. */
export function instanceOn(url: string, clock = new VirtualClock()): Instance {
  const connection = connectionTo(url);
  const time = new StoreClock(StoreTimeSource.Test, clock);
  return {
    calls: new MySqlOutboundCallRepository(connection, time),
    effects: new MySqlFencedEffectRepository(connection, time),
    leases: new MySqlExecutionLeaseRepository(connection, time, new TestApplicationContext()),
  };
}

/** The key of business key `order` in the tree `root`, made at `step`, under a lease `instance` takes. */
export async function keyAt(
  instance: Instance,
  step: Step,
  { root, order, tenantId = "default" }: { root: string; order: string; tenantId?: string },
): Promise<EffectKey> {
  const lease = await instance.leases.acquire(tenantId, root, hours(1));
  if (lease === undefined) throw new Error(`the lease of ${root} is held`);
  return effectKeyForTesting({
    // the public format of a scope key: each part URI-encoded, and a root here is named after its steps
    scopeKey: `${encodeURIComponent(tenantId)}:${encodeURIComponent(root)}`,
    tenantId,
    leaseExecutionId: root,
    token: lease.token,
    idempotencyKey: `${root}:charge-action:1`,
    name: "charge",
    ...digestsAt(step, order),
    fingerprint: "print",
    origin: { executionId: root, nodeId: "charge-action", visitNumber: 1 },
  });
}

/** The intent `key`'s step records, owned by its tree. */
export const intentOf = (key: EffectKey): OutboundCallIntent => ({
  rootExecutionId: key.leaseExecutionId,
  executionId: key.leaseExecutionId,
  workflow: "charge-workflow",
  target: "payments",
  operation: "charge",
  idempotencyKey: `${key.idempotencyKey}:${key.name}`,
  request: '{"orderId":"order-7"}',
  attempt: 1,
  attemptOwner: ownerOf(key),
  step: { nodeId: "charge-action", visitNumber: 1 },
});

/** The attempt owner of the intent `key` records. */
export const ownerOf = (key: EffectKey): string => `owner-${key.leaseExecutionId}`;

/** What the state of a call's record is, as a compare-and-set names it. */
export const stateOf = ({
  status,
  attempt,
  attemptOwner,
}: OutboundCallRecord): OutboundCallState => ({
  status,
  attempt,
  attemptOwner,
});

/** The erasure of everything of `tenantId`. */
export const tenantErasure = (tenantId: string): ErasureTarget => ({
  scope: { kind: ErasureKind.Tenant, tenantId },
  keys: () => Promise.resolve({ roots: [], threads: [] }),
});
