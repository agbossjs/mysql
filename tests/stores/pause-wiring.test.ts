import { ActorKeyring, ErasureKind } from "@agboss/core";
import { StoreError } from "@agboss/core/stores";
import { describe, expect, it } from "vitest";
import { testDatabase } from "../support/database.js";
import { RECIPIENTS, instanceOn, pauseOf, rowsOn } from "./pause-fixtures.js";
import { pausedRun } from "./paused-run.fixture.js";

/**
 * What the pause store hands the shared actor and erasure machinery (agbossjs/mysql#3): the tables
 * its anonymisation walks, the key it binds, the pauses it lists for an actor, the data map it
 * erases by — and a paused run that is refused for a time it cannot keep.
 */
const database = testDatabase();
const ring = new ActorKeyring({ key: "wire-root" });
const TENANT = "wire";

const rewriteOf = (actorId: string) =>
  ring.rewritesOf(TENANT, actorId, { pseudonym: `anon:${actorId}`, anonymiseOrgId: false })[0];

describe("the pause store's actor and erasure members", () => {
  it("anonymises the actor in its pauses, mailboxes and paused runs, each counted by its table", async () => {
    const store = instanceOn(database.url());
    store.bindActorKeyring(ring);
    await store.findOrCreateByStepKey({
      ...pauseOf("p-1"),
      tenantId: TENANT,
      assignees: ["emp-7", "emp-8"],
    });
    await store.markSentByTenantIdAndPauseId(TENANT, "p-1", RECIPIENTS);
    await store.resolveByTenantIdAndPauseId(
      TENANT,
      "p-1",
      { decision: { approved: true }, actor: { id: "emp-7" } },
      new Date("2026-01-05T09:10:00.000Z"),
      RECIPIENTS,
    );
    await store.save({
      run: {
        ...pausedRun,
        tenantId: TENANT,
        threadId: "th-w",
        runId: "run-w",
        pending: [{ ...Object(Object(pausedRun.pending)[0]), assignees: ["emp-7"] }],
      } as never,
      workflowVersion: "1.0.0",
      configHash: "hash",
    });

    const counts = await store.anonymiseActor({
      tenantId: TENANT,
      actorId: "emp-7",
      keyring: ring,
      rewrite: rewriteOf("emp-7"),
    });

    expect(counts).toEqual({
      agboss_pauses: 1,
      agboss_pause_notices: 0,
      agboss_paused_executions: 1,
    });
    const rows = await rowsOn(
      database.url(),
      "SELECT assignees FROM agboss_pauses WHERE tenant_id = ?",
      [TENANT],
    );
    expect(rows).toEqual([{ assignees: ["anon:emp-7", "emp-8"] }]);
  });

  it("lists the pending pauses of an actor and whether it is their one assignee", async () => {
    const store = instanceOn(database.url());
    const tenantId = "open-for";
    await store.findOrCreateByStepKey({ ...pauseOf("both"), tenantId, assignees: ["a", "b"] });
    await store.findOrCreateByStepKey({ ...pauseOf("alone"), tenantId, assignees: ["a"] });
    await store.findOrCreateByStepKey({ ...pauseOf("other"), tenantId, assignees: ["b"] });

    expect(await store.openPausesOf(tenantId, "a")).toEqual([
      { pauseId: "both", isSoleAssignee: false },
      { pauseId: "alone", isSoleAssignee: true },
    ]);
  });

  it("erases by its own data map, on its own pool: a report by its collections", async () => {
    const scope = { kind: ErasureKind.Tenant, tenantId: "nobody-here" } as const;
    const target = { scope, keys: () => Promise.resolve({ roots: [], threads: [] }) };

    const report = await instanceOn(database.url()).eraseData(target);

    expect(Object.keys({ ...report.erased, ...report.tombstoned })).toEqual(
      expect.arrayContaining(["agboss_pauses", "agboss_pause_notices", "agboss_paused_executions"]),
    );
  });
});

describe("the pause store's own calls", () => {
  it("pings its connection: the answer is a promise of the server's", async () => {
    const answer = instanceOn(database.url()).ping();

    expect(answer).toBeInstanceOf(Promise);
    await expect(answer).resolves.toBeUndefined();
  });

  it("refuses a paused run whose pending pause has an Invalid Date deadline, naming the field", async () => {
    const run = {
      ...pausedRun,
      pending: [{ ...Object(Object(pausedRun.pending)[0]), expiresAt: new Date(Number.NaN) }],
    };

    const thrown: unknown = await instanceOn(database.url())
      .save({ run: run as never, workflowVersion: "1.0.0", configHash: "hash" })
      .then(
        () => undefined,
        (error: unknown) => error,
      );

    expect(thrown).toBeInstanceOf(StoreError);
    expect(String(Object(thrown).message)).toContain("pending[0].expiresAt");
    expect(String(Object(thrown).message)).toContain("paused run");
  });
});
