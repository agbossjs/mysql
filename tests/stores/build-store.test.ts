import { describe, expect, it } from "vitest";
import { lockedOn } from "../../src/stores/builds/build-registration.js";
import { testDatabase } from "../support/database.js";
import { connectionTo, lockWaitSeen, raw, recordsOn } from "../support/record-stores.js";

/**
 * The build and snapshot store on a real MySQL (agbossjs/agboss#1465): ranks are assigned one per build even when two
 * instances register at once, a stamp of a lower rank never replaces a higher one however the two race, the sweep
 * keeps what a live instance names, and the workflow drift of a version is read from the builds' own configs. The
 * application's lock is a row of `agboss_build_locks`: a registration waits for a holder of it.
 */
const database = testDatabase();

const registration = (application: string, buildId: string, snapshotHash = `hash-${buildId}`) => ({
  application,
  buildId,
  snapshotHash,
  snapshotFormatVersion: 2,
  payload: `{"build":"${buildId}"}`,
  workflowConfigs: { desk: { version: "1.0.0", configHash: `config-${buildId}` } },
});

describe("the build store", () => {
  it("two instances registering at once take two ranks, the same build twice keeps its rank", async () => {
    const [one, two] = [recordsOn(database.url()).builds, recordsOn(database.url()).builds];
    const [a, b] = await Promise.all([
      one.registerBuild(registration("race-ranks", "build-a")),
      two.registerBuild(registration("race-ranks", "build-b")),
    ]);

    expect(new Set([a.buildSequence, b.buildSequence])).toEqual(new Set([1, 2]));
    const again = await one.registerBuild(registration("race-ranks", "build-a"));
    expect(again).toMatchObject({ buildSequence: a.buildSequence, isNew: false });
  });

  it("a stamp of a lower rank never replaces a higher one, in either order", async () => {
    const builds = recordsOn(database.url()).builds;
    const low = await builds.registerBuild(registration("race-stamp", "low"));
    const high = await builds.registerBuild(registration("race-stamp", "high"));
    const stamp = (build: typeof low) => ({
      tenantId: "acme",
      rootExecutionId: "root-1",
      application: "race-stamp",
      build,
    });

    const outcomes = await Promise.all([
      builds.stampExecution(stamp(low)),
      builds.stampExecution(stamp(high)),
    ]);

    expect((await builds.executionBuild("acme", "root-1"))?.latest.buildId).toBe("high");
    expect(outcomes.find((outcome) => !outcome.isStamped)?.latest.buildId ?? "high").toBe("high");
  });

  it("activate moves a build to MAX + 1; the drift of a version with another config hash is reported", async () => {
    const builds = recordsOn(database.url()).builds;
    await builds.registerBuild(registration("rollback", "one"));
    await builds.registerBuild(registration("rollback", "two"));

    const activated = await builds.activateBuild("rollback", "one");
    const drifted = await builds.registerBuild(registration("rollback", "three"));

    expect(activated?.buildSequence).toBe(3);
    expect(drifted.drift).toEqual([
      { workflow: "desk", version: "1.0.0", configHash: "config-three" },
    ]);
    expect(await builds.activateBuild("rollback", "nobody")).toBeUndefined();
  });

  it("the sweep keeps the snapshot a live instance names and removes the rest", async () => {
    const builds = recordsOn(database.url()).builds;
    await builds.registerBuild(registration("sweeping", "live"));
    await builds.registerBuild(registration("sweeping", "dead"));
    await builds.heartbeatBuild({
      application: "sweeping",
      instanceId: "i-1",
      buildId: "live",
      snapshotHash: "hash-live",
      at: 1000,
    });

    expect(await builds.sweepSnapshots("sweeping", 500)).toBe(1);
    expect((await builds.listSnapshots("sweeping")).map((one) => one.snapshotHash)).toEqual([
      "hash-live",
    ]);
  });

  it("the sweep keeps the snapshot a queued or a running root names, until the root ended", async () => {
    const builds = recordsOn(database.url()).builds;
    for (const id of ["waits", "works", "ended"])
      await builds.registerBuild(registration("rooted", id));
    await raw(
      database.url(),
      `INSERT INTO agboss_root_execution_queue
         (tenant_id, execution_id, thread_id, workflow, start_name, status, tenant_weight, queued_at, snapshot_hash) VALUES
         ('rooted', 'r-1', 't', 'w', 's', 'queued', 1, 1, 'hash-waits'),
         ('rooted', 'r-2', 't', 'w', 's', 'running', 1, 1, 'hash-works'),
         ('rooted', 'r-3', 't', 'w', 's', 'answered', 1, 1, 'hash-ended'),
         ('rooted', 'r-4', 't', 'w', 's', 'queued', 1, 1, NULL)`,
    );

    expect(await builds.sweepSnapshots("rooted", 500)).toBe(1);
    expect((await builds.listSnapshots("rooted")).map((one) => one.snapshotHash).sort()).toEqual([
      "hash-waits",
      "hash-works",
    ]);
  });
});

describe("the build store, what it reads and refuses", () => {
  const resting = async (tenant: string, root: string, status: string) => {
    await raw(
      database.url(),
      `INSERT IGNORE INTO agboss_threads (tenant_id, id, workflow, created_at, last_active_at)
       VALUES ('${tenant}', 'th-${root}', 'w', 0, 0)`,
      `INSERT INTO agboss_execution_records (id, run_id, tenant_id, thread_id, workflow, created_at, task, reply_with, status,
         stop_reason, route, steps, cost_usd, prompt_version, model_version)
       VALUES ('${tenant}/${root}', '${root}', '${tenant}', 'th-${root}', 'w', 0, 't', 'r', '${status}', '', '[]', '[]', 0, 'p', 'm')`,
    );
  };

  it("a beat of a build that never registered is refused; beats are counted by build since an instant, an instance retired is not", async () => {
    const builds = recordsOn(database.url()).builds;
    const one = await builds.registerBuild(registration("live-app", "a"));
    const two = await builds.registerBuild(registration("live-app", "b"));
    const beat = (instanceId: string, buildId: string, at: number) => ({
      application: "live-app",
      instanceId,
      buildId,
      snapshotHash: `hash-${buildId}`,
      at,
    });

    await expect(builds.heartbeatBuild(beat("i0", "nobody", 1))).rejects.toThrow(
      "a build beats only after it registered",
    );
    expect(await builds.heartbeatBuild(beat("i1", "a", 100))).toBe(one.buildSequence);
    await builds.heartbeatBuild(beat("i2", "a", 100));
    expect(await builds.heartbeatBuild(beat("i3", "b", 50))).toBe(two.buildSequence);

    expect(await builds.liveBuilds("live-app", 60)).toEqual([{ ...ref(one), instances: 2 }]);
    expect(await builds.liveBuilds("live-app", 0)).toEqual([
      { ...ref(one), instances: 2 },
      { ...ref(two), instances: 1 },
    ]);
    await builds.retireInstance("live-app", "i1");
    expect((await builds.liveBuilds("live-app", 0)).map((live) => live.instances)).toEqual([1, 1]);
    await builds.heartbeatBuild(beat("i2", "b", 200));
    expect((await builds.liveBuilds("live-app", 0)).map((live) => live.buildId)).toEqual(["b"]);
  });

  it("the ranks and the snapshots are read by application, in rank and in hash order, and what is not there is none", async () => {
    const builds = recordsOn(database.url()).builds;
    const first = await builds.registerBuild(registration("read-app", "z-first", "hash-b"));
    const second = await builds.registerBuild(registration("read-app", "a-second", "hash-a"));
    await builds.registerBuild(registration("other-app", "x"));

    expect(
      (await builds.listBuilds("read-app")).map((one) => [one.buildId, one.buildSequence]),
    ).toEqual([
      ["z-first", first.buildSequence],
      ["a-second", second.buildSequence],
    ]);
    expect(typeof (await builds.listBuilds("read-app"))[0]?.registeredAt).toBe("number");
    expect(await builds.buildSequenceOf("read-app", "a-second")).toBe(second.buildSequence);
    expect(await builds.buildSequenceOf("read-app", "nobody")).toBeUndefined();
    expect(await builds.findSnapshot("read-app", "hash-a")).toEqual({
      snapshotHash: "hash-a",
      snapshotFormatVersion: 2,
      payload: '{"build":"a-second"}',
    });
    expect(await builds.findSnapshot("read-app", "hash-none")).toBeUndefined();
    expect(await builds.findSnapshot("other-app", "hash-a")).toBeUndefined();
    expect((await builds.listSnapshots("read-app")).map((one) => one.snapshotHash)).toEqual([
      "hash-a",
      "hash-b",
    ]);
  });

  it("a stamp keeps where the execution started and, when it says why it is unattested, that; the rank only moves up", async () => {
    const builds = recordsOn(database.url()).builds;
    const low = await builds.registerBuild(registration("stamp-app", "low"));
    const high = await builds.registerBuild(registration("stamp-app", "high"));
    const stamp = (root: string, build: typeof low, unattestedReason?: string) => ({
      tenantId: "acme",
      rootExecutionId: root,
      application: "stamp-app",
      build,
      ...(unattestedReason === undefined ? {} : { unattestedReason }),
    });

    const first = await builds.stampExecution(stamp("r-1", low, "restored from a checkpoint"));
    const up = await builds.stampExecution(stamp("r-1", high));
    const down = await builds.stampExecution(stamp("r-1", low));
    await builds.stampExecution(stamp("r-2", low));

    expect(first).toEqual({ isStamped: true, latest: ref(low) });
    expect(up).toEqual({ isStamped: true, latest: ref(high) });
    expect(down).toEqual({ isStamped: false, latest: ref(high) });
    expect(await builds.executionBuild("acme", "r-1")).toEqual({
      application: "stamp-app",
      started: ref(low),
      latest: ref(high),
      unattestedReason: "restored from a checkpoint",
    });
    expect(await builds.executionBuild("acme", "r-2")).not.toHaveProperty("unattestedReason");
    expect(await builds.executionBuild("acme", "r-none")).toBeUndefined();
    expect(await builds.executionBuild("other", "r-1")).toBeUndefined();
  });

  it("the roots resting under a build no instance runs are paged by tenant and root, counted by build and status, and their snapshots kept by the sweep", async () => {
    const builds = recordsOn(database.url()).builds;
    const old = await builds.registerBuild(registration("rest-app", "old"));
    const live = await builds.registerBuild(registration("rest-app", "live"));
    const stamp = (root: string, build: typeof old, tenantId = "acme") =>
      builds.stampExecution({ tenantId, rootExecutionId: root, application: "rest-app", build });
    for (const [root, build, status] of [
      ["s-1", old, "paused"],
      ["s-2", old, "paused"],
      ["s-3", old, "paused"],
      ["s-4", live, "paused"],
      ["s-5", old, "answered"],
      ["s-6", live, "running"],
    ] as const) {
      await stamp(root, build);
      await resting("acme", root, status);
    }
    await stamp("s-1", old, "bcme");
    await resting("bcme", "s-1", "paused");
    const query = {
      application: "rest-app",
      liveSnapshotHashes: [live.snapshotHash],
      highestLiveSequence: live.buildSequence,
    };

    const first = await builds.strandedRoots({ ...query, limit: 2 });
    const second = await builds.strandedRoots({ ...query, limit: 2, after: first.next });
    const exact = await builds.strandedRoots({ ...query, limit: 4 });

    expect(first.items.map((item) => [item.tenantId, item.rootExecutionId])).toEqual([
      ["acme", "s-1"],
      ["acme", "s-2"],
    ]);
    expect(first.items[0]?.latest).toEqual(ref(old));
    expect(first.next).toBe(JSON.stringify(["acme", "s-2"]));
    expect(second.items.map((item) => [item.tenantId, item.rootExecutionId])).toEqual([
      ["acme", "s-3"],
      ["bcme", "s-1"],
    ]);
    expect(second).not.toHaveProperty("next");
    expect(exact.items).toHaveLength(4);
    expect(exact).not.toHaveProperty("next");
    expect(await builds.strandedRoots({ ...query, limit: 0 })).toEqual({ items: [] });
    expect(await builds.restingCounts("rest-app")).toEqual([
      { snapshotHash: live.snapshotHash, status: "paused", count: 1 },
      { snapshotHash: live.snapshotHash, status: "running", count: 1 },
      { snapshotHash: old.snapshotHash, status: "paused", count: 4 },
    ]);
    expect(await builds.sweepSnapshots("rest-app", 0)).toBe(0);
  });

  it("a cursor that is no pair of texts is no cursor", async () => {
    const builds = recordsOn(database.url()).builds;
    const query = {
      application: "cur-app",
      liveSnapshotHashes: [],
      highestLiveSequence: 0,
      limit: 5,
    };

    for (const after of ["not json", '["one"]', '{"a":1}', "[1,2]"])
      await expect(builds.strandedRoots({ ...query, after })).rejects.toThrow(
        new RangeError("the cursor is not one a stranded-roots page gave"),
      );
    expect(await builds.strandedRoots({ ...query, after: '["t","r"]' })).toEqual({ items: [] });
    const refused = await builds
      .strandedRoots({ ...query, after: "not json" })
      .catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(RangeError);
    expect(refused).toHaveProperty("cause");
  });
});

const ref = (build: { buildId: string; snapshotHash: string; buildSequence: number }) => ({
  buildId: build.buildId,
  snapshotHash: build.snapshotHash,
  buildSequence: build.buildSequence,
});

describe("the application's lock", () => {
  /** Holds the application's lock row while `start`'s statement is seen waiting for it. */
  async function whileLocked<TResult>(
    application: string,
    start: () => Promise<TResult>,
  ): Promise<TResult> {
    // the holder's own transaction: the lock row seeded and locked as the store does
    return connectionTo(database.url())
      .pool.inTransaction(async (client) => {
        await lockedOn(client, application);
        const pending = start();
        await lockWaitSeen(database.url());
        return { pending };
      })
      .then(({ pending }) => pending);
  }

  it("a registration, a rollback and a sweep of the application wait for its lock", async () => {
    const builds = recordsOn(database.url()).builds;
    await builds.registerBuild(registration("lock-app", "one"));

    await whileLocked("lock-app", () => builds.registerBuild(registration("lock-app", "two")));
    await whileLocked("lock-app", () => builds.activateBuild("lock-app", "one"));
    await whileLocked("lock-app", () => builds.sweepSnapshots("lock-app", 0));

    expect((await builds.listBuilds("lock-app")).map((one) => one.buildId)).toEqual(["two", "one"]);
  });

  it("a workflow named with quotes, backslashes and dots is found by its drift", async () => {
    const builds = recordsOn(database.url()).builds;
    const named = (buildId: string, hash: string) => ({
      ...registration("odd-names", buildId),
      workflowConfigs: {
        'a "quoted" \\ name.with.dots': { version: "1", configHash: hash },
        "plain workflow": { version: "1", configHash: hash },
      },
    });
    await builds.registerBuild(named("first", "h1"));

    const drifted = await builds.registerBuild(named("second", "h2"));

    expect(drifted.drift.map((one) => one.workflow).sort()).toEqual([
      'a "quoted" \\ name.with.dots',
      "plain workflow",
    ]);
    expect((await builds.registerBuild(named("second", "h2"))).drift).toHaveLength(2);
    const alone = { ...named("only", "h1"), application: "odd-alone" };
    expect((await builds.registerBuild(alone)).drift).toEqual([]);
  });
});
