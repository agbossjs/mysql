import { ActorKeyring } from "@agboss/core";
import { describe, expect, it } from "vitest";
import { PAUSED_RUNS_ACTORS, TRANSITIONS_ACTORS } from "../../src/stores/actors/actor-tables.js";
import { anonymisedActor, lockSqlOf } from "../../src/stores/actors/anonymise.js";
import { testDatabase } from "../support/database.js";
import { connectionTo, raw, rawRows } from "../support/history-stores.js";
import { finish, openTransaction } from "./pause-locks.js";
import { impatient } from "./impatient-pool.js";

/**
 * An actor's anonymisation (agbossjs/mysql#3, decision 118) locks only the rows that name the actor: beside another
 * tenant's rows naming the same id, held by another session, it never waits. On MySQL 8.4 a locking read by
 * `idx_actor_ids` past a cursor (the organisation's pass over the pseudonym, by key, after a full batch) is a range that
 * locks the index entry past its end: the next tenant's row naming the id, or the next actor's.
 */
const database = testDatabase();
const ring = new ActorKeyring({ key: "root" });
const SIZES = [
  { named: 200, others: 30 },
  { named: 30, others: 200 },
];

/** `count` paused runs `th-<i>` of `tenant` whose `actor_ids` name `actor` (their run names none). */
const pausedRuns = (tenant: string, actor: string, count: number, suffix = "") =>
  raw(
    database.url(),
    `INSERT INTO agboss_paused_executions (tenant_id, thread_id, run_id, run, workflow_version, config_hash, paused_at,
       actor_ids)
     WITH RECURSIVE n (i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ${String(count - 1)})
     SELECT '${tenant}', CONCAT('th-', LPAD(i, 4, '0'), '${suffix}'), 'r', '{}', 'v', 'c', 0, JSON_ARRAY('${actor}')
     FROM n`,
  );

const idsOf = async (tenant: string): Promise<readonly unknown[]> =>
  (
    await rawRows(
      database.url(),
      `SELECT DISTINCT CAST(actor_ids AS CHAR) AS ids FROM agboss_paused_executions WHERE tenant_id = '${tenant}'`,
    )
  ).map((row) => row.ids);

describe("an actor's anonymisation beside rows another session holds", () => {
  it.each(SIZES)(
    "goes through $named rows of the pseudonym beside $others of another tenant naming it",
    async ({ named, others }) => {
      const tenant = `an-${String(named)}`;
      await pausedRuns(tenant, "emp-1", 1, "-raw");
      await pausedRuns(tenant, "anon:1", named);
      await pausedRuns(`${tenant}-other`, "anon:1", others);
      await raw(database.url(), "ANALYZE TABLE agboss_paused_executions");
      const holder = await openTransaction(database.url());
      await holder.connection.query(
        `SELECT 1 FROM agboss_paused_executions WHERE tenant_id = '${tenant}-other'
           AND thread_id IN ('th-0000', 'th-0005') FOR UPDATE`,
      );
      const request = {
        tenantId: tenant,
        actorId: "emp-1",
        keyring: ring,
        rewrite: ring.rewritesOf(tenant, "emp-1", { pseudonym: "anon:1", anonymiseOrgId: true })[0],
      };

      let counts: Readonly<Record<string, number>>;
      try {
        counts = await anonymisedActor(
          impatient(connectionTo(database.url()).pool),
          [PAUSED_RUNS_ACTORS],
          request,
        );
      } finally {
        await finish(holder, "ROLLBACK");
      }

      expect(counts).toEqual({ agboss_paused_executions: 1 });
      // every row of the tenant was rewritten (its run names no actor): the pseudonym's pass went through them all
      expect(await idsOf(tenant)).toEqual(["[]"]);
      expect(await idsOf(`${tenant}-other`)).toEqual(['["anon:1"]']);
    },
  );

  it("a row of a batch is locked by its whole primary key", async () => {
    await raw(
      database.url(),
      `INSERT INTO agboss_thread_status_transitions (tenant_id, thread_id, seq, to_status, status_trigger, actor, at,
         actor_ids) VALUES ('acme', 'th', 1, 'paused', 'pause', 'emp-7', 1, JSON_ARRAY('emp-7'))`,
    );
    const sql = lockSqlOf(TRANSITIONS_ACTORS)
      .replace("?", "'acme'")
      .replace("?", "'th'")
      .replace("?", "1")
      .replace("?", "'emp-7'");
    const [plan] = await rawRows(database.url(), `EXPLAIN ${sql}`);
    expect({ key: plan?.key, type: plan?.type }).toEqual({ key: "PRIMARY", type: "const" });
  });
});
