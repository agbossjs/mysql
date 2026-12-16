import { ActorKeyring } from "@agboss/core";
import { describe, expect, it } from "vitest";
import type { MySqlPool } from "../../src/connection/pool.js";
import type { Parameters, Session } from "../../src/connection/session.js";
import { TRANSITIONS_ACTORS } from "../../src/stores/actors/actor-tables.js";
import { anonymisedActor, batchSqlOf, lockSqlOf } from "../../src/stores/actors/anonymise.js";
import { testDatabase } from "../support/database.js";
import { connectionTo, raw, rawRows } from "../support/history-stores.js";

/**
 * A pass of an anonymisation ends by its keys, never by what it rewrote (agbossjs/mysql#4): each batch reads past the
 * last key the one before read. Here every row a batch reads has stopped naming the actor by the time it is locked (the
 * pool hands the lock another id), so no batch rewrites anything: a pass that started over after such a batch would
 * read the same keys forever. The pool refuses a batch read past the ones the rows need, so a pass that does not
 * advance fails here instead of hanging.
 */
const database = testDatabase();
const ring = new ActorKeyring({ key: "root" });
const ROWS = 250;

/** The batch reads a pass may make over `ROWS` rows: a full batch, then the rest. */
const MOST_READS = 2;

/** A pool whose row locks look for an id no row names, and which records each batch read's parameters. */
function unmoved(pool: MySqlPool, reads: Parameters[]): MySqlPool {
  const reading = new Set([
    batchSqlOf(TRANSITIONS_ACTORS, false),
    batchSqlOf(TRANSITIONS_ACTORS, true),
  ]);
  const locking = lockSqlOf(TRANSITIONS_ACTORS);
  const sessionOf = (session: Session): Session =>
    new Proxy(session, {
      get(target, property) {
        if (property === "run")
          return (sql: string, parameters: Parameters = []) => {
            if (reading.has(sql)) {
              reads.push(parameters);
              if (reads.length > MOST_READS) throw new Error("the pass read its keys again");
            }
            const asked = sql === locking ? [...parameters.slice(0, -1), "nobody"] : parameters;
            return target.run(sql, asked);
          };
        const value: unknown = Reflect.get(target, property, target);
        return typeof value === "function" ? (value.bind(target) as unknown) : value;
      },
    });
  return new Proxy(pool, {
    get(target, property) {
      if (property === "inTransaction")
        return <T>(work: (session: Session) => Promise<T>): Promise<T> =>
          target.inTransaction((session) => work(sessionOf(session)));
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === "function" ? (value.bind(target) as unknown) : value;
    },
  });
}

describe("an anonymisation's pass ends by its keys", () => {
  it("a drain whose batches rewrite nothing reads past each batch and ends, its rows left as they are", async () => {
    await raw(
      database.url(),
      `INSERT INTO agboss_thread_status_transitions
         (tenant_id, thread_id, seq, to_status, status_trigger, actor, at, actor_ids)
       WITH RECURSIVE n (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${String(ROWS)})
       SELECT 'still', 'th', i, 'paused', 'pause', 'emp-1', 1, JSON_ARRAY('emp-1') FROM n`,
    );
    const reads: Parameters[] = [];
    const request = {
      tenantId: "still",
      actorId: "emp-1",
      keyring: ring,
      rewrite: ring.rewritesOf("still", "emp-1", { pseudonym: "anon:1", anonymiseOrgId: false })[0],
    };

    const counts = await anonymisedActor(
      unmoved(connectionTo(database.url()).pool, reads),
      [TRANSITIONS_ACTORS],
      request,
    );

    expect(counts).toEqual({ agboss_thread_status_transitions: 0 });
    expect(reads).toEqual([
      ["still", "emp-1"],
      ["still", "emp-1", "th", 200],
    ]);
    expect(
      await rawRows(
        database.url(),
        "SELECT actor, COUNT(*) AS n FROM agboss_thread_status_transitions WHERE tenant_id = 'still' GROUP BY actor",
      ),
    ).toEqual([{ actor: "emp-1", n: ROWS }]);
  });
});
