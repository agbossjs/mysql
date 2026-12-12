import { ExecutionError, IdempotencyError, OutboundCallStatus } from "@agboss/core";
import { OutboundCallLeaseState } from "@agboss/core/stores";
import { VirtualClock } from "@agboss/core/testing";
import { seconds } from "@agboss/core/units";
import { describe, expect, it } from "vitest";
import { raw, rawRows } from "../support/record-stores.js";
import { testDatabase } from "../support/database.js";
import {
  instanceOn,
  intentOf,
  keyOf,
  leaseOf,
  NO_LEASE,
  PENDING,
  type Instance,
} from "./outbound-call-support.js";

/**
 * `MySqlOutboundCallRepository` beyond the contract (agbossjs/agboss#505, #508): many connections
 * racing on one business key, one intent and one lease, round after round — more callers than the
 * contract's two; a check-then-write port beside it, which the same race catches; control characters
 * in the matched columns; a pool of one; a row that is not a record.
 */
const database = testDatabase();
const url = () => database.url();

/** Racers per round, and rounds per race: each racer an instance with a pool of its own. */
const RACERS = 6;
const ROUNDS = 15;

const instancesOn = (clock: VirtualClock): Instance[] =>
  Array.from({ length: RACERS }, (_, index) => instanceOn(url(), clock, index));

/** Each instance with the lease of a tree of its own, `<prefix>-<index>`. */
const withLeases = (instances: Instance[], prefix: string) =>
  Promise.all(
    instances.map(async (stores, index) => ({
      ...stores,
      lease: await leaseOf(stores, `${prefix}-${String(index)}`),
    })),
  );

describe("MySqlOutboundCallRepository: many connections racing", () => {
  it("#508: six executions on six instances saving one business key at once, round after round: one intent", async () => {
    const instances = await withLeases(instancesOn(new VirtualClock()), "save");

    for (let round = 0; round < ROUNDS; round += 1) {
      const businessKey = `order:${String(round)}`;
      const saves = await Promise.all(
        instances.map((stores) => {
          const key = keyOf(stores.lease, { businessKey, fingerprint: "f" });
          return stores.calls.saveIfAbsent(key, intentOf(key));
        }),
      );

      expect(saves.filter(Boolean)).toHaveLength(1);
    }
    const rows = await rawRows(
      url(),
      "SELECT COUNT(*) AS n FROM agboss_outbound_calls WHERE business_key LIKE 'order:%'",
    );
    expect(rows).toEqual([{ n: ROUNDS }]);
  });

  it("#508: six executions saving one step's key at once: one intent", async () => {
    const [first, ...others] = instancesOn(new VirtualClock());
    if (first === undefined) throw new Error("six instances");
    const lease = await leaseOf(first, "step-race");
    const key = keyOf(lease);

    const saves = await Promise.all(
      [first, ...others].map((stores) => stores.calls.saveIfAbsent(key, intentOf(key))),
    );

    expect(saves.filter(Boolean)).toHaveLength(1);
  });

  it("#508: six instances moving one business key's intent from one read under six leases: exactly one wins", async () => {
    const instances = await withLeases(instancesOn(new VirtualClock()), "move");
    const keyAt = (index: number, round: number) =>
      keyOf((instances[index] ?? instances[0])?.lease ?? NO_LEASE, {
        businessKey: `move:${String(round)}`,
        fingerprint: "f",
      });

    for (let round = 0; round < ROUNDS; round += 1) {
      await instances[0]?.calls.saveIfAbsent(keyAt(0, round), intentOf(keyAt(0, round)));
      const moves = await Promise.all(
        instances.map((stores, index) =>
          index % 2 === 0
            ? stores.calls.markPending(keyAt(index, round), PENDING, {
                attempt: 2,
                attemptOwner: `owner-${String(index)}`,
              })
            : stores.calls.markCompleted(
                keyAt(index, round),
                "owner-1",
                `"by-${String(index)}"`,
                null,
              ),
        ),
      );

      expect(moves.filter(Boolean)).toHaveLength(1);
      const winner = moves.indexOf(true);
      const found = await instances[1]?.calls.findByKey(keyAt(1, round));
      expect(found).toMatchObject({ leaseExecutionId: `move-${String(winner)}` });
    }
  });

  it("#508: leaseStateOf on five instances racing the holder's renewal of its expired lease: renewed and Live everywhere, or one LeaseClosed and the rest Ended", async () => {
    const clock = new VirtualClock();
    const [holder, ...checkers] = instancesOn(clock);
    if (holder === undefined) throw new Error("six instances");

    for (let round = 0; round < ROUNDS; round += 1) {
      const root = `state-${String(round)}`;
      const lease = await leaseOf(holder, root, seconds(30));
      await clock.advance(seconds(31));
      const state = { tenantId: "default", leaseExecutionId: root, token: lease.token };

      const [isRenewed, ...states] = await Promise.all([
        holder.leases.renew(lease, seconds(30)),
        ...checkers.map((stores) => stores.calls.leaseStateOf(state)),
      ]);

      const { Live, Ended, LeaseClosed } = OutboundCallLeaseState;
      const superseded = states.filter((found) => found === LeaseClosed);
      if (isRenewed) expect(states.every((found) => found === Live)).toBe(true);
      else {
        expect(superseded).toHaveLength(1);
        expect(states.filter((found) => found === Ended)).toHaveLength(states.length - 1);
      }
      expect(await holder.leases.renew(lease, seconds(30))).toBe(isRenewed);
    }
  });

  it("a check-then-write port of markPending (read, then write by id) lets two racers both win — what the store's compare-and-set prevents", async () => {
    const instances = instancesOn(new VirtualClock());
    const [first] = instances;
    if (first === undefined) throw new Error("six instances");
    const lease = await leaseOf(first, "naive");
    const key = keyOf(lease);
    await first.calls.saveIfAbsent(key, intentOf(key));
    const naiveMove = async (owner: string): Promise<boolean> => {
      const [row] = await rawRows(
        url(),
        `SELECT id, attempt_owner FROM agboss_outbound_calls WHERE root_execution_id = 'naive'`,
      );
      if (row?.attempt_owner !== "owner-1") return false;
      await rawRows(url(), "SELECT SLEEP(0.2)");
      await raw(
        url(),
        `UPDATE agboss_outbound_calls SET attempt_owner = '${owner}' WHERE id = ${String(row.id)}`,
      );
      return true;
    };

    const naive = await Promise.all([naiveMove("naive-a"), naiveMove("naive-b")]);
    await raw(url(), "UPDATE agboss_outbound_calls SET attempt_owner = 'owner-1'");
    const stored = await Promise.all(
      instances.map((stores, index) =>
        stores.calls.markPending(key, PENDING, { attempt: 2, attemptOwner: `o-${String(index)}` }),
      ),
    );

    expect(naive).toEqual([true, true]);
    expect(stored.filter(Boolean)).toHaveLength(1);
  });
});

describe("MySqlOutboundCallRepository: edges", () => {
  it("#521: a NUL character in the step's idempotency key and the attempt owner: found, matched and moved", async () => {
    const stores = instanceOn(url(), new VirtualClock(), 0);
    const lease = await leaseOf(stores, "nul");
    const key = keyOf(lease, { idempotencyKey: "nul:\u0000step:1" });
    await stores.calls.saveIfAbsent(key, intentOf(key, "owner\u0000a"));

    const isMoved = await stores.calls.markPending(
      key,
      { ...PENDING, attemptOwner: "owner\u0000a" },
      { attempt: 2, attemptOwner: "owner\u0000b" },
    );

    expect(isMoved).toBe(true);
    expect(await stores.calls.markCompleted(key, "owner\u0000b", '"done"', null)).toBe(true);
    expect(await stores.calls.findByKey(key)).toMatchObject({
      idempotencyKey: "nul:\u0000step:1:charge",
      attemptOwner: "owner\u0000b",
      status: OutboundCallStatus.Completed,
    });
  });

  it("two step keys that share their first thousands of characters are two intents, found each by its own", async () => {
    const stores = instanceOn(url(), new VirtualClock(), 0);
    const lease = await leaseOf(stores, "long-keys");
    const long = "x".repeat(5000);
    const keys = ["a", "b"].map((tail) => keyOf(lease, { idempotencyKey: `${long}${tail}` }));

    const saved = await Promise.all(
      keys.map((key) => stores.calls.saveIfAbsent(key, intentOf(key))),
    );

    expect(saved).toEqual([true, true]);
    expect(await stores.calls.saveIfAbsent(keys[0] ?? NO_KEY, intentOf(keys[0] ?? NO_KEY))).toBe(
      false,
    );
    expect((await stores.calls.findByKey(keys[1] ?? NO_KEY))?.idempotencyKey).toBe(
      `${long}b:charge`,
    );
  });

  it("#1367: a move to a new attempt writes the attempt to its column, not only to the record", async () => {
    const stores = instanceOn(url(), new VirtualClock(), 0);
    const lease = await leaseOf(stores, "attempt-column");
    const key = keyOf(lease);
    await stores.calls.saveIfAbsent(key, intentOf(key));

    await stores.calls.markPending(key, PENDING, { attempt: 2, attemptOwner: "owner-2" });

    expect(
      await rawRows(
        url(),
        "SELECT attempt, attempt_owner FROM agboss_outbound_calls WHERE root_execution_id = 'attempt-column'",
      ),
    ).toEqual([{ attempt: 2, attempt_owner: "owner-2" }]);
  });

  it("a pool of one: every fenced method runs its checks and its statement on one connection", async () => {
    const stores = instanceOn(url(), new VirtualClock(), 0);
    const lease = await leaseOf(stores, "pool-one");
    const key = keyOf(lease);

    await stores.calls.saveIfAbsent(key, intentOf(key));
    const calls = await Promise.all([
      stores.calls.findByKey(key),
      stores.calls.markFailed(key, "owner-1", { name: "E", code: "E", message: "no" }, null),
      stores.calls.leaseStateOf({ tenantId: "default", leaseExecutionId: "pool-one", token: 1 }),
    ]);

    expect(calls[2]).toBe(OutboundCallLeaseState.Live);
    expect((await stores.calls.findByKey(key))?.status).toBe(OutboundCallStatus.Failed);
  });

  it("a lease closed by leaseStateOf stays superseded when its holder releases it late: the next take still names it", async () => {
    const clock = new VirtualClock();
    const [holder, other] = [instanceOn(url(), clock, 0), instanceOn(url(), clock, 1)];
    const lease = await leaseOf(holder, "late-release", seconds(30));
    await clock.advance(seconds(31));
    const state = { tenantId: "default", leaseExecutionId: "late-release", token: 1 };
    expect(await other.calls.leaseStateOf(state)).toBe(OutboundCallLeaseState.LeaseClosed);

    await holder.leases.release(lease);
    const taken = await leaseOf(other, "late-release");

    expect(taken.takenOverFrom).toEqual({ holderInstanceId: "instance-0", token: 1 });
    expect(await leaseOf(holder, "late-release").catch(() => "held")).toBe("held");
    expect(await other.calls.leaseStateOf({ ...state, token: 2 })).toBe(
      OutboundCallLeaseState.Live,
    );
  });

  it("a stored row that is not a record is refused when read, never half-read", async () => {
    const stores = instanceOn(url(), new VirtualClock(), 0);
    const lease = await leaseOf(stores, "corrupt");
    const key = keyOf(lease);
    await stores.calls.saveIfAbsent(key, intentOf(key));
    await raw(
      url(),
      `UPDATE agboss_outbound_calls SET record = JSON_REMOVE(record, '$.attempt') WHERE root_execution_id = 'corrupt'`,
    );

    await expect(stores.calls.findByKey(key)).rejects.toThrow(/attempt/);
    await expect(
      stores.calls.findAllByTenantIdAndRootExecutionId("default", "corrupt"),
    ).rejects.toThrow(/attempt/);
  });

  it("a lease row of the key missing: refused, ExecutionError.Fenced with no observed token", async () => {
    const stores = instanceOn(url(), new VirtualClock(), 0);
    const key = keyOf({ ...NO_LEASE, rootExecutionId: "never-taken" });

    const refused = await stores.calls
      .saveIfAbsent(key, intentOf(key))
      .catch((error: unknown) => error);

    expect(refused).toBeInstanceOf(ExecutionError.Fenced);
    expect(refused).toMatchObject({ token: 1, observedToken: undefined });
  });

  it("agbossjs/agboss#825: a business key without its fingerprint decision is refused at the entry, nothing written", async () => {
    const stores = instanceOn(url(), new VirtualClock(), 0);
    const lease = await leaseOf(stores, "unfingerprinted");
    const key = keyOf(lease, { businessKey: "order:825" });

    await expect(stores.calls.saveIfAbsent(key, intentOf(key))).rejects.toBeInstanceOf(
      IdempotencyError.FingerprintRequired,
    );
    expect(
      await stores.calls.findAllByTenantIdAndRootExecutionId("default", "unfingerprinted"),
    ).toEqual([]);
  });
});

const NO_KEY = keyOf(NO_LEASE);
