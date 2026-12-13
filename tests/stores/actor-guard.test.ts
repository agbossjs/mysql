import { ActorKeyring, type PauseRecord } from "@agboss/core";
import { ActorShape } from "@agboss/core/stores";
import { describe, expect, it } from "vitest";
import type { Session } from "../../src/connection/session.js";
import type { Queryable } from "../../src/connection/query.js";
import {
  lockedExclusiveForActors,
  lockedSharedForActors,
} from "../../src/stores/actors/actor-locks.js";
import { PAUSES_ACTORS } from "../../src/stores/actors/actor-tables.js";
import { anonymisedActor } from "../../src/stores/actors/anonymise.js";
import { guardedValue, guardingOf } from "../../src/stores/actors/mysql-actors.js";
import { guardedPause } from "../../src/stores/actors/pause-actors.js";
import { testDatabase } from "../support/database.js";
import { connectionTo } from "../support/history-stores.js";
import { pauseOf } from "./pause-fixtures.js";

/**
 * The write guard and the actor lock (agbossjs/mysql#3, decision 118): what a write asks of the rewrites and in which
 * order, a value mapped by the rewrite an anonymisation recorded, a `Queryable` the pool did not make left alone, and
 * the exclusive lock's tries.
 */
const database = testDatabase();
const ring = new ActorKeyring({ key: "root" });

/** A session that records each statement and its parameters, keeping the session's actor machinery. */
function recording(session: Session, sent: { sql: string; values: readonly unknown[] }[]) {
  return {
    actors: session.actors,
    run: (sql: string, values: readonly unknown[] = []) => {
      sent.push({ sql: sql.replace(/\s+/gu, " ").trim(), values });
      return session.run(sql, values);
    },
  };
}

describe("the write guard", () => {
  it("asks the tenant's flags and its rewrites with the ring's checks and the ids' hashes, after the shared lock", async () => {
    const connection = connectionTo(database.url());
    connection.pool.actors.keyring = ring;
    const sent: { sql: string; values: readonly unknown[] }[] = [];

    await connection.pool.inTransaction((session) =>
      guardedValue(recording(session, sent), "g1", ActorShape.Transition, "ann"),
    );

    // the lock row is seeded by the pool, outside the write's transaction: the session sends the two reads only
    expect(sent.map(({ sql }) => sql.slice(0, 28))).toEqual([
      "SELECT 1 AS one FROM agboss_",
      "SELECT 1 AS one FROM agboss_",
      "SELECT EXISTS (SELECT 1 FROM",
      "SELECT lookup_hash, pseudony",
    ]);
    expect(sent[2]?.values).toEqual(["g1", "g1", JSON.stringify(ring.keyChecks())]);
    expect(sent[3]?.values).toEqual(["g1", JSON.stringify(ring.lookupHashesOf("g1", "ann"))]);
  });

  it("with no key bound asks with no checks and no hashes; a seeded tenant's lock is one statement", async () => {
    const connection = connectionTo(database.url());
    const sent: { sql: string; values: readonly unknown[] }[] = [];
    await connection.pool.inTransaction((session) =>
      lockedSharedForActors(session, connection.pool, "g2"),
    );

    await connection.pool.inTransaction((session) =>
      guardedValue(recording(session, sent), "g2", ActorShape.Transition, "ann"),
    );

    expect(sent).toHaveLength(3);
    expect(sent[1]?.values).toEqual(["g2", "g2", "[]"]);
    expect(sent[2]?.values).toEqual(["g2", "[]"]);
  });

  it("a Queryable the pool did not make is not guarded and asks nothing", async () => {
    const sent: string[] = [];
    const plain: Queryable = {
      run: (sql) => {
        sent.push(sql);
        return Promise.resolve({ rows: [], affectedRows: 0, insertId: 0 });
      },
    };

    const guarding = await guardingOf(plain, "g3", [[ActorShape.Transition, "ann"]]);

    expect(guarding(ActorShape.Transition, "ann")).toEqual({ value: "ann", ids: ["ann"] });
    expect(sent).toEqual([]);
  });

  it("a pause and its answer are mapped by the rewrite an anonymisation recorded, under both of their shapes", async () => {
    const connection = connectionTo(database.url());
    connection.pool.actors.keyring = ring;
    await anonymisedActor(connection.pool, [PAUSES_ACTORS], {
      tenantId: "g4",
      actorId: "emp-1",
      keyring: ring,
      rewrite: ring.rewritesOf("g4", "emp-1", { pseudonym: "anon:1", anonymiseOrgId: false })[0],
    });
    const pause: PauseRecord = { ...pauseOf("p-1"), tenantId: "g4", assignees: ["emp-1", "kim"] };
    const answered = {
      ...pause,
      answer: { decision: { ok: true }, actor: { id: "emp-1" } },
    } as PauseRecord;

    const [open, done] = await connection.pool.inTransaction(async (session) => [
      await guardedPause(session, pause),
      await guardedPause(session, answered),
    ]);

    expect(open.pause.assignees).toEqual(["anon:1", "kim"]);
    expect(Object.hasOwn(open.pause, "answer")).toBe(false);
    expect(open.ids).toEqual(["anon:1", "kim"]);
    expect(done.pause.answer?.actor).toEqual({ id: "anon:1" });
    expect(done.ids).toEqual(["anon:1", "kim"]);
  });

  it("an answer by someone else adds its actor to the ids", async () => {
    const connection = connectionTo(database.url());
    const pause = {
      ...pauseOf("p-2"),
      tenantId: "g5",
      assignees: ["kim"],
      answer: { decision: { ok: true }, actor: { id: "lee" } },
    } as PauseRecord;

    const guarded = await connection.pool.inTransaction((session) => guardedPause(session, pause));

    expect(guarded.ids).toEqual(["kim", "lee"]);
  });
});

describe("the actor tables' walkers", () => {
  const column = PAUSES_ACTORS.columns[0];

  it("a pause record with no answer is walked as it is (no answer key added); its assignees mirrored, or null", () => {
    const map = { id: (id: string) => (id === "ann" ? "anon" : id), org: (org: string) => org };
    const record = { assignees: ["ann"], trail: [] };

    expect(column?.walk(record, map)).toStrictEqual({ assignees: ["anon"], trail: [] });
    expect(column?.mirrors?.({ assignees: ["anon"] })).toEqual([["assignees", '["anon"]']]);
    expect(column?.mirrors?.({})).toEqual([["assignees", null]]);
  });

  it("a value that is no object names no actor and is never read into", () => {
    expect(column?.ids(null)).toEqual([]);
    expect(column?.ids("text")).toEqual([]);
    expect(column?.ids({ answer: { actor: { id: "ann" } } })).toEqual(["ann"]);
    expect(
      column?.walk(
        { assignees: [], answer: { actor: { id: "ann" } } },
        { id: (id: string) => `x-${id}`, org: (org: string) => org },
      ),
    ).toStrictEqual({ assignees: [], answer: { actor: { id: "x-ann" } } });
  });
});

describe("the actor lock", () => {
  it("the exclusive try refused by a holder sleeps between its tries and gives up after them", async () => {
    const connection = connectionTo(database.url());
    const { pool } = connection;
    let release = (): void => undefined;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    let ready = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      ready = resolve;
    });
    const holder = pool.inTransaction(async (session) => {
      await lockedSharedForActors(session, pool, "l1");
      ready();
      await released;
    });
    await held;
    const sent: { sql: string; values: readonly unknown[] }[] = [];

    const got = await pool.inTransaction((session) =>
      lockedExclusiveForActors(recording(session, sent), pool, "l1", 2),
    );
    release();
    await holder;

    expect(got).toBe(false);
    expect(sent.filter(({ sql }) => sql.startsWith("SELECT SLEEP"))).toEqual([
      { sql: "SELECT SLEEP(?) AS slept", values: [0.05] },
      { sql: "SELECT SLEEP(?) AS slept", values: [0.05] },
    ]);
  });

  it("another failure of the try is no refusal: it rejects as it is", async () => {
    const failure = Object.assign(new Error("the server went away"), { errno: 2013 });
    // the try fails; a sleep would answer, so a failure read as a refusal would end in `false`, not reject
    const failing: Queryable = {
      run: (sql) =>
        sql.includes("NOWAIT")
          ? Promise.reject(failure)
          : Promise.resolve({ rows: [{ slept: 0 }], affectedRows: 0, insertId: 0 }),
    };

    await expect(lockedExclusiveForActors(failing, failing, "l2", 3)).rejects.toBe(failure);
  });

  it("a lock row that is gone again after its seed fails the write closed", async () => {
    const empty: Queryable = {
      run: () => Promise.resolve({ rows: [], affectedRows: 1, insertId: 0 }),
    };

    await expect(lockedSharedForActors(empty, empty, "l3")).rejects.toThrow(
      "the actor lock row of tenant l3 is gone: the write is refused",
    );
  });
});
