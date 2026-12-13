import { ActorKeyring } from "@agboss/core";
import { describe, expect, it } from "vitest";
import type { Queryable } from "../../src/connection/query.js";
import {
  ANSWERS_ACTORS,
  NOTICES_ACTORS,
  PAUSES_ACTORS,
  TRANSITIONS_ACTORS,
  type ActorTable,
} from "../../src/stores/actors/actor-tables.js";
import { anonymisedActor, anonymisedBatch } from "../../src/stores/actors/anonymise.js";
import { MySqlPausedExecutionRepository } from "../../src/stores/mysql-paused-execution.repository.js";
import { VirtualClock } from "@agboss/core/testing";
import { testDatabase } from "../support/database.js";
import { connectionTo, lockWaitSeen, raw, rawRows } from "../support/history-stores.js";
import { pauseOf } from "./pause-fixtures.js";

/**
 * An actor's anonymisation on MySQL (agbossjs/mysql#3, decision 118), table by table: the drain of the raw id in batches
 * until nothing names it, the organisation's pass over the pseudonym by key, a mailbox moved or merged, a null or an
 * unreadable column, and the row locks of a batch and of a merge's target.
 */
const database = testDatabase();
const ring = new ActorKeyring({ key: "root" });
const W = "2026-01-05T09:00:00.000Z";

const request = (tenantId: string, actorId: string, pseudonym: string, anonymiseOrgId = false) => ({
  tenantId,
  actorId,
  keyring: ring,
  rewrite: ring.rewritesOf(tenantId, actorId, { pseudonym, anonymiseOrgId })[0],
});

const run = (tables: readonly ActorTable[], req: ReturnType<typeof request>, tries?: number) =>
  anonymisedActor(connectionTo(database.url()).pool, tables, req, tries);

/** `count` status rows of `thread` naming `actor` (`actor_ids` as the store writes it). */
const transitions = (tenant: string, thread: string, actor: string, count: number) =>
  raw(
    database.url(),
    `INSERT INTO agboss_thread_status_transitions
       (tenant_id, thread_id, seq, to_status, status_trigger, actor, at, actor_ids)
     WITH RECURSIVE n (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${String(count)})
     SELECT '${tenant}', '${thread}', i, 'paused', 'pause', '${actor}', 1, JSON_ARRAY('${actor}') FROM n`,
  );

const answer = (tenant: string, step: string, record: object | string, ids: readonly string[]) =>
  raw(
    database.url(),
    `INSERT INTO agboss_pause_answers (tenant_id, root_execution_id, step_key, asked_at, record, actor_ids)
     VALUES ('${tenant}', 'root', '${step}', '${W}', '${typeof record === "string" ? record : JSON.stringify(record)}', '${JSON.stringify(ids)}')`,
  );

const mailbox = (
  tenant: string,
  recipient: string,
  notices: readonly object[],
  delivered: number,
  ids: readonly string[],
) =>
  raw(
    database.url(),
    `INSERT INTO agboss_pause_notices (tenant_id, pause_id, recipient, notices, delivered, attempts,
       next_attempt_at, head_written_at, is_dead, actor_ids)
     VALUES ('${tenant}', 'p-1', '${recipient}', '${JSON.stringify(notices)}', ${String(delivered)}, 0, 1, 1, 0,
       '${JSON.stringify(ids)}')`,
  );

const notice = (seq: number, actor?: string) => ({
  seq,
  kind: actor === undefined ? "opened" : "timeout-changed",
  writtenAt: W,
  ...(actor === undefined ? {} : { actor: { id: actor } }),
});

describe("the drain and the organisation's pass", () => {
  it("drains more than a batch: every row naming the raw id, batch after batch, counted", async () => {
    await transitions("drain", "th", "emp-1", 450);

    const counts = await run([TRANSITIONS_ACTORS], request("drain", "emp-1", "anon:1"));

    expect(counts).toEqual({ agboss_thread_status_transitions: 450 });
    expect(
      await rawRows(
        database.url(),
        "SELECT actor, COUNT(*) AS n FROM agboss_thread_status_transitions WHERE tenant_id = 'drain' GROUP BY actor",
      ),
    ).toEqual([{ actor: "anon:1", n: 450 }]);
  });

  it("with the organisation: the pseudonym's rows of more than a batch are passed once by key, not counted", async () => {
    const org = ring.orgPseudonymOf("org", "org-1");
    for (let at = 0; at < 230; at += 1)
      await answer(
        "org",
        `pseudo-${String(at).padStart(3, "0")}`,
        { actor: { id: "anon:2", orgId: "org-1" } },
        ["anon:2"],
      );
    await answer("org", "raw", { actor: { id: "emp-2", orgId: "org-1" } }, ["emp-2"]);

    const counts = await run([ANSWERS_ACTORS], request("org", "emp-2", "anon:2", true));

    expect(counts).toEqual({ agboss_pause_answers: 1 });
    const records = await rawRows(
      database.url(),
      "SELECT record FROM agboss_pause_answers WHERE tenant_id = 'org'",
    );
    expect(records).toHaveLength(231);
    for (const { record } of records)
      expect(JSON.parse(String(record))).toEqual({ actor: { id: "anon:2", orgId: org } });
  });

  it("a row whose column is null leaves the index with no id; another tenant's row of the same id is not touched", async () => {
    await raw(
      database.url(),
      `INSERT INTO agboss_thread_status_transitions (tenant_id, thread_id, seq, to_status, status_trigger, actor, at, actor_ids)
       VALUES ('nul', 'th', 1, 'paused', 'pause', NULL, 1, '["emp-3"]'), ('other', 'th', 1, 'paused', 'pause', 'emp-3', 1, '["emp-3"]')`,
    );

    expect(await run([TRANSITIONS_ACTORS], request("nul", "emp-3", "anon:3"))).toEqual({
      agboss_thread_status_transitions: 1,
    });
    expect(
      await rawRows(
        database.url(),
        "SELECT tenant_id, actor, actor_ids FROM agboss_thread_status_transitions WHERE tenant_id IN ('nul', 'other') ORDER BY tenant_id",
      ),
    ).toEqual([
      { tenant_id: "nul", actor: null, actor_ids: [] },
      { tenant_id: "other", actor: "emp-3", actor_ids: ["emp-3"] },
    ]);
  });

  it("a record that is not JSON is refused naming its table and column; nothing of the batch is written", async () => {
    await answer("bad", "k", "not json", ["emp-4"]);

    await expect(run([ANSWERS_ACTORS], request("bad", "emp-4", "anon:4"))).rejects.toThrow(
      /agboss_pause_answers\.record/u,
    );
  });

  it("a write that matches no row fails the batch loudly (its transaction rolls back)", async () => {
    await transitions("lost", "th", "emp-5", 1);
    const { pool } = connectionTo(database.url());

    const failed = pool.inTransaction((session) => {
      const dropping: Queryable = {
        run: async (sql, parameters) =>
          sql.startsWith("UPDATE")
            ? { rows: [], affectedRows: 0, insertId: 0 }
            : session.run(sql, parameters),
      };
      return anonymisedBatch(
        dropping,
        TRANSITIONS_ACTORS,
        request("lost", "emp-5", "anon:5"),
        { id: "emp-5", isDrain: true },
        undefined,
      );
    });

    await expect(failed).rejects.toThrow(
      "the agboss_thread_status_transitions row of an anonymised actor could not be written",
    );
  });

  it("a pause's record and its mirrored assignees are rewritten together", async () => {
    const connection = connectionTo(database.url());
    const pauses = new MySqlPausedExecutionRepository(connection, new VirtualClock(new Date(W)));
    await pauses.findOrCreateByStepKey({
      ...pauseOf("p-a"),
      tenantId: "pz",
      assignees: ["emp-6", "kim"],
    });

    expect(await run([PAUSES_ACTORS], request("pz", "emp-6", "anon:6"))).toEqual({
      agboss_pauses: 1,
    });
    const [row] = await rawRows(
      database.url(),
      "SELECT assignees, actor_ids, record FROM agboss_pauses WHERE tenant_id = 'pz'",
    );
    expect(row?.assignees).toEqual(["anon:6", "kim"]);
    expect(row?.actor_ids).toEqual(["anon:6", "kim"]);
    expect(JSON.parse(String(row?.record)).assignees).toEqual(["anon:6", "kim"]);
  });
});

describe("the mailboxes", () => {
  it("a mailbox of the actor moves to the pseudonym when it has none", async () => {
    await mailbox("mv", "emp-7", [notice(1, "emp-7")], 0, ["emp-7"]);

    expect(await run([NOTICES_ACTORS], request("mv", "emp-7", "anon:7"))).toEqual({
      agboss_pause_notices: 1,
    });
    const rows = await rawRows(
      database.url(),
      "SELECT recipient, notices, actor_ids FROM agboss_pause_notices WHERE tenant_id = 'mv'",
    );
    expect(rows).toEqual([
      {
        recipient: "anon:7",
        notices: JSON.stringify([notice(1, "anon:7")]),
        actor_ids: ["anon:7"],
      },
    ]);
  });

  it("merges into the pseudonym's mailbox: the delivered ones of each first, every notice kept, numbered from 1", async () => {
    await mailbox("mg", "anon:8", [notice(1), notice(2)], 1, ["anon:8", "kim"]);
    await mailbox("mg", "emp-8", [notice(1), notice(2, "emp-8"), notice(3)], 2, ["emp-8"]);

    expect(await run([NOTICES_ACTORS], request("mg", "emp-8", "anon:8"))).toEqual({
      agboss_pause_notices: 1,
    });
    const rows = await rawRows(
      database.url(),
      "SELECT recipient, notices, delivered, actor_ids FROM agboss_pause_notices WHERE tenant_id = 'mg'",
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.recipient).toBe("anon:8");
    expect(rows[0]?.delivered).toBe(3);
    expect(rows[0]?.actor_ids).toEqual(["anon:8", "kim"]);
    expect(JSON.parse(String(rows[0]?.notices))).toEqual([
      { ...notice(1), seq: 1 },
      { ...notice(1), seq: 2 },
      { ...notice(2, "anon:8"), seq: 3 },
      { ...notice(2), seq: 4 },
      { ...notice(3), seq: 5 },
    ]);
  });

  it("a mailbox of someone else naming the actor in a notice is rewritten in place, its recipient kept", async () => {
    await mailbox("in", "boss", [notice(1, "emp-9")], 0, ["emp-9", "boss"]);

    await run([NOTICES_ACTORS], request("in", "emp-9", "anon:9"));

    expect(
      await rawRows(
        database.url(),
        "SELECT recipient, notices, actor_ids FROM agboss_pause_notices WHERE tenant_id = 'in'",
      ),
    ).toEqual([
      {
        recipient: "boss",
        notices: JSON.stringify([notice(1, "anon:9")]),
        actor_ids: ["anon:9", "boss"],
      },
    ]);
  });
});

describe("unreadable or odd mailboxes", () => {
  it("a moving mailbox whose notices are not JSON is refused, naming the mailbox and its pause", async () => {
    await raw(
      database.url(),
      `INSERT INTO agboss_pause_notices (tenant_id, pause_id, recipient, notices, delivered, attempts,
         next_attempt_at, head_written_at, is_dead, actor_ids)
       VALUES ('odd', 'p-odd', 'emp-13', 'not json', 0, 0, 1, 1, 0, '["emp-13"]')`,
    );

    const failure = await run([NOTICES_ACTORS], request("odd", "emp-13", "anon:13")).catch(
      (error: unknown) => error,
    );

    expect(String(failure)).toMatch(/pause mailbox/u);
    expect(String(failure)).toMatch(/p-odd/u);
  });

  it("a moving mailbox whose notices are no list moves with none", async () => {
    await raw(
      database.url(),
      `INSERT INTO agboss_pause_notices (tenant_id, pause_id, recipient, notices, delivered, attempts,
         next_attempt_at, head_written_at, is_dead, actor_ids)
       VALUES ('obj', 'p-1', 'emp-14', '{}', 0, 0, 1, 1, 0, '["emp-14"]')`,
    );

    await run([NOTICES_ACTORS], request("obj", "emp-14", "anon:14"));

    expect(
      await rawRows(
        database.url(),
        "SELECT recipient, notices FROM agboss_pause_notices WHERE tenant_id = 'obj'",
      ),
    ).toEqual([{ recipient: "anon:14", notices: "[]" }]);
  });
});

describe("the row locks", () => {
  /** Holds `statements` in a transaction of its own until `commit` is called. */
  async function holding(statements: readonly string[]) {
    const { pool } = connectionTo(database.url());
    let commit = (): void => undefined;
    const released = new Promise<void>((resolve) => {
      commit = resolve;
    });
    let ready = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      ready = resolve;
    });
    const done = pool.inTransaction(async (session) => {
      for (const sql of statements) await session.run(sql);
      ready();
      await released;
    });
    await held;
    return { commit, done };
  }

  it("a batch reads its rows FOR UPDATE: a writer that changed the row meanwhile is read after its commit, never overwritten", async () => {
    await transitions("lock", "th", "emp-10", 1);
    const writer = await holding([
      "SELECT seq FROM agboss_thread_status_transitions WHERE tenant_id = 'lock' FOR UPDATE",
      `UPDATE agboss_thread_status_transitions SET actor = 'kim', actor_ids = '["kim"]' WHERE tenant_id = 'lock'`,
    ]);

    const anonymising = run([TRANSITIONS_ACTORS], request("lock", "emp-10", "anon:10"));
    await lockWaitSeen(database.url());
    writer.commit();
    await writer.done;

    expect(await anonymising).toEqual({ agboss_thread_status_transitions: 0 });
    expect(
      await rawRows(
        database.url(),
        "SELECT actor FROM agboss_thread_status_transitions WHERE tenant_id = 'lock'",
      ),
    ).toEqual([{ actor: "kim" }]);
  });

  it("a merge locks the pseudonym's mailbox: a notice appended to it meanwhile is kept in the merge", async () => {
    await mailbox("tl", "anon:11", [notice(1)], 0, ["anon:11"]);
    await mailbox("tl", "emp-11", [notice(1)], 0, ["emp-11"]);
    const appender = await holding([
      "SELECT 1 FROM agboss_pause_notices WHERE tenant_id = 'tl' AND recipient = 'anon:11' FOR UPDATE",
      `UPDATE agboss_pause_notices SET notices = '${JSON.stringify([notice(1), notice(2)])}' WHERE tenant_id = 'tl' AND recipient = 'anon:11'`,
    ]);

    const anonymising = run([NOTICES_ACTORS], request("tl", "emp-11", "anon:11"));
    await lockWaitSeen(database.url());
    appender.commit();
    await appender.done;
    await anonymising;

    const [row] = await rawRows(
      database.url(),
      "SELECT notices FROM agboss_pause_notices WHERE tenant_id = 'tl'",
    );
    expect(JSON.parse(String(row?.notices))).toHaveLength(3);
  });

  it("an anonymisation whose actor lock stays taken by a write in flight gives up and is retried later", async () => {
    const writer = await holding(["INSERT INTO agboss_actor_locks (tenant_id) VALUES ('busy')"]);

    await expect(
      run([TRANSITIONS_ACTORS], request("busy", "emp-12", "anon:12"), 1),
    ).rejects.toThrow(
      "the actor lock of the tenant stayed taken by writes in flight: the anonymisation is retried",
    );
    writer.commit();
    await writer.done;
    expect(
      await rawRows(
        database.url(),
        "SELECT COUNT(*) AS n FROM agboss_actor_rewrites WHERE tenant_id = 'busy'",
      ),
    ).toEqual([{ n: 0 }]);
  });
});
