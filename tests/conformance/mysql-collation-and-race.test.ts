import { ExecutionError, HoldReason, InterruptMode } from "@agboss/core";
import { StoreError } from "@agboss/core/stores";
import { effectKeyForTesting } from "@agboss/core/testing/contracts";
import { hours, minutes } from "@agboss/core/units";
import mysql from "mysql2/promise";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { onDatabase, testDatabase } from "../support/database.js";
import { leaseStoresOn, type LeaseStores } from "../support/lease-stores.js";

/**
 * agbossjs/mysql#2 AC2: keys that differ only by case (or by a trailing space) never meet on one row
 * (every text column compares by code point, `utf8mb4_0900_bin`, no padding); concurrent workers,
 * children, a root's renewals, a pause, a hold, a cancel and phase 2 of an erasure on one tree hit no
 * deadlock (the global lock order); a payload nested past 512 levels, or not JSON at all, is refused
 * as `StoreError.UnreadableRecord`; and a child's fenced write never blocks its root's lease.
 */
const database = testDatabase();
let a: LeaseStores;
let b: LeaseStores;

beforeAll(() => {
  a = leaseStoresOn(database, "instance-a", 16);
  b = leaseStoresOn(database, "instance-b", 16);
});

afterAll(async () => {
  await a.close();
  await b.close();
});

const TENANT = "default";

/** The key of effect `name` of a step of `executionId` (a child's when `root` differs), under its lease's token. */
function keyOf(
  lease: { readonly rootExecutionId: string; readonly token: number },
  root: string,
  extra: { readonly businessKey?: string; readonly step?: string } = {},
) {
  return effectKeyForTesting(
    {
      scopeKey: `${encodeURIComponent(TENANT)}:${encodeURIComponent(lease.rootExecutionId)}`,
      tenantId: TENANT,
      leaseExecutionId: lease.rootExecutionId,
      ...(root === lease.rootExecutionId ? {} : { rootExecutionId: root }),
      token: lease.token,
      idempotencyKey: extra.step ?? `${lease.rootExecutionId}:charge:1`,
      name: "charge",
    },
    extra.businessKey === undefined
      ? {}
      : { businessKey: extra.businessKey, withoutFingerprint: true },
  );
}

/** The server's count of deadlocks since it started (InnoDB's `lock_deadlocks` metric). */
async function deadlocks(): Promise<number> {
  const [first] = (await onDatabase(database.url(), [
    "SELECT count FROM information_schema.INNODB_METRICS WHERE name = 'lock_deadlocks'",
  ])) as { count: number }[][];
  return Number(first?.[0]?.count);
}

/** Whether `error`, or a cause of it, is MySQL's deadlock (1213) or a lock wait past its bound. */
function isLockFailure(error: unknown): boolean {
  for (let at: unknown = error; at instanceof Error; at = at.cause)
    if (Reflect.get(at, "errno") === 1213 || at instanceof StoreError.CallTimeout) return true;
  return false;
}

describe("binary-safe IDs (AC2)", () => {
  it("every text column of the schema compares by code point and never pads", async () => {
    const [columns] = (await onDatabase(database.url(), [
      `SELECT table_name AS t, column_name AS c, collation_name AS k FROM information_schema.columns
       WHERE table_schema = DATABASE() AND collation_name IS NOT NULL`,
    ])) as { t: string; c: string; k: string }[][];
    expect(columns?.length).toBeGreaterThan(100);
    expect(columns?.filter((column) => column.k !== "utf8mb4_0900_bin")).toEqual([]);
  });

  it("run_a and run_A are two trees, two leases, two fences — and so are 'run' and 'run '", async () => {
    const trees = ["run_a", "run_A", "run", "run "];
    const leases = await Promise.all(
      trees.map((tree) => a.leases.acquire(TENANT, tree, minutes(5))),
    );
    expect(leases.map((lease) => lease?.token)).toEqual([1, 1, 1, 1]);
    await a.leases.requestCancel({ tenantId: TENANT, rootExecutionId: "run_A" });
    expect(await a.leases.isCancelRequested({ tenantId: TENANT, rootExecutionId: "run_a" })).toBe(
      false,
    );
    await a.leases.requestCancel({ tenantId: TENANT, rootExecutionId: "run " });
    expect(await a.leases.isCancelRequested({ tenantId: TENANT, rootExecutionId: "run" })).toBe(
      false,
    );
  });

  it("business keys order:a and order:A are two effects, each run once", async () => {
    const lease = await a.leases.acquire(TENANT, "case-root", hours(1));
    if (lease === undefined) throw new Error("no lease");
    const runs: string[] = [];
    for (const businessKey of ["order:a", "order:A", "order:a"])
      await a.effects.runOnce(
        keyOf(lease, "case-root", { businessKey, step: `s:${businessKey}` }),
        () => {
          runs.push(businessKey);
          return { charged: businessKey };
        },
      );
    expect(runs).toEqual(["order:a", "order:A"]);
  });
});

describe("unreadable payloads fail closed (AC2)", () => {
  async function storedReplay(text: string): Promise<unknown> {
    const lease = await a.leases.acquire(TENANT, `json-${String(text.length)}`, hours(1));
    if (lease === undefined) throw new Error("no lease");
    const key = keyOf(lease, lease.rootExecutionId);
    await a.effects.runOnce(key, () => ({ ok: true }));
    await onDatabase(database.url(), [
      `UPDATE agboss_fenced_effect_results SET result = ${mysql.escape(text)} WHERE name = 'charge' AND scope_key = ${mysql.escape(key.scopeKey)}`,
    ]);
    return a.effects.runOnce(key, () => ({ ok: false })).catch((error: unknown) => error);
  }

  it("a result nested 513 levels deep is StoreError.UnreadableRecord", async () => {
    const deep = `${"[".repeat(513)}${"]".repeat(513)}`;
    expect(await storedReplay(deep)).toBeInstanceOf(StoreError.UnreadableRecord);
  });

  it("a result that is not JSON is StoreError.UnreadableRecord, never quoted", async () => {
    const failure = await storedReplay('{"card":"4111 1111", oops');
    expect(failure).toBeInstanceOf(StoreError.UnreadableRecord);
    expect((failure as Error).message).not.toContain("4111");
  });
});

describe("zero lock-order deadlocks (AC2)", () => {
  /** How many children's writes landed in each round (the others were refused by a fence of the tree). */
  const ran: number[] = [];
  afterAll(() => {
    // across the rounds some writes landed before the fences and some were refused after them
    expect(ran.reduce((sum, count) => sum + count, 0)).toBeGreaterThan(0);
  });
  it.each([1, 2, 3, 4, 5])(
    "round %i: 32 children's fenced writes, the root's renewals and reclaim, a pause, a hold, a cancel and markErased on one tree: no deadlock, no lock timeout",
    async (round) => {
      const root = `stress-root-${String(round)}`;
      const tree = { tenantId: TENANT, rootExecutionId: root };
      const rootLease = await a.leases.acquire(TENANT, root, hours(1));
      if (rootLease === undefined) throw new Error("no root lease");
      const children = await Promise.all(
        Array.from({ length: 32 }, (_, index) =>
          b.leases.acquire(TENANT, `stress-child-${String(round)}-${String(index)}`, hours(1)),
        ),
      );
      const before = await deadlocks();
      const writes = children.map((lease, index) =>
        (index % 2 === 0 ? a : b).effects.runOnce(
          keyOf(
            lease ?? rootLease,
            root,
            index % 4 === 0 ? { businessKey: `order:${String(index)}` } : {},
          ),
          () => ({ child: index }),
        ),
      );
      let held = rootLease;
      const rootSide = (async () => {
        for (let round = 0; round < 6; round += 1) {
          await a.leases.renew(held, hours(1));
          held = (await a.leases.reclaim(held, hours(1))) ?? held;
        }
      })();
      const marks = [
        b.leases.requestPause(tree, { mode: InterruptMode.Immediate, reason: "stress" }),
        a.leases.raiseFrameworkHold(tree, { reason: HoldReason.NoCompatibleBuild }),
        b.leases.requestCancel(tree),
        a.leases.markErased({ ...tree, ownerId: "owner-1", threadId: "thread-1" }),
        b.leases.requestStop(tree, InterruptMode.AfterStep),
      ];
      const outcomes = await Promise.allSettled([...writes, rootSide, ...marks]);
      ran.push(outcomes.slice(0, writes.length).filter((o) => o.status === "fulfilled").length);
      const failures = outcomes.flatMap((outcome) =>
        outcome.status === "rejected" ? [outcome.reason as unknown] : [],
      );
      expect(failures.filter(isLockFailure)).toEqual([]);
      // the root's side and markErased always land; a mark lands, or — after markErased — is refused
      // as the erased tree's (agbossjs/agboss#1604), never lost to a lock
      const [rootDone, pause, hold, cancel, erased, stop] = outcomes.slice(writes.length);
      expect([rootDone?.status, erased?.status]).toEqual(["fulfilled", "fulfilled"]);
      for (const mark of [pause, hold, cancel, stop])
        if (mark?.status === "rejected") expect(mark.reason).toBeInstanceOf(ExecutionError.Erased);
      expect(await deadlocks()).toBe(before);
      expect((await a.leases.markedOf(tree)).isCancelRequested).toBe(
        cancel?.status === "fulfilled",
      );
    },
  );
});

describe("the root token's read takes no lock (decision 85, regression)", () => {
  it("a child's fenced write held open never blocks its root's renewal, release or take", async () => {
    const root = "open-root";
    const rootLease = await a.leases.acquire(TENANT, root, hours(1));
    const child = await b.leases.acquire(TENANT, "open-child", hours(1));
    if (rootLease === undefined || child === undefined) throw new Error("no lease");
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered: () => void = () => undefined;
    const inWork = new Promise<void>((resolve) => {
      entered = resolve;
    });
    // the child's transaction holds its lease row, its mark and its root's fence row FOR SHARE
    const write = b.effects.runOnce(keyOf(child, root), async () => {
      entered();
      await gate;
      return { child: true };
    });
    await inWork;
    // the root's lease row is never locked by the child: renewed, given up and taken by the other instance at once
    expect(await a.leases.renew(rootLease, hours(1))).toBeGreaterThan(0);
    await a.leases.release(rootLease);
    const taken = await b.leases.acquire(TENANT, root, hours(1));
    expect(taken?.token).toBe(rootLease.token + 1);
    release();
    await expect(write).resolves.toMatchObject({ status: "ran" });
  });
});
