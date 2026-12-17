import type { ActorAnonymisation } from "@agboss/core";
import { anonymisingMap, type ActorMap } from "@agboss/core/stores";
import { z } from "zod";
import type { MySqlPool } from "../../connection/pool.js";
import { changesOf, firstRowOf, rowsOf, type Queryable } from "../../connection/query.js";
import { recordedRewrites } from "../erasure/erasure-actors.js";
import { jsonOf } from "../rows.js";
import { ACTOR_LOCK_TRIES, lockedExclusiveForActors } from "./actor-locks.js";
import type { ActorColumn, ActorTable } from "./actor-tables.js";
import { rewrittenMailbox } from "./anonymise-mailbox.js";

/**
 * The anonymisation of one actor in the tables of MySQL (agbossjs/agboss#1471, decisions 61, 118, 122;
 * agbossjs/mysql#3): the rows the multi-valued index `idx_actor_ids` finds (`tenant_id = ? AND ? MEMBER OF
 * (actor_ids)`), rewritten in batches of one transaction each, the pool free between them — so a big anonymisation never
 * holds a lock for its length. A batch's keys are read without a lock; each row is then locked by its whole key while it
 * still names the id (agbossjs/mysql#4), read, its columns mapped by their shapes (the core's walkers: only
 * `actor` and `assignees`, never a payload), written back with the columns mirrored from them and its `actor_ids` made
 * again. The same semantics as the core's SQLite store: the rewrite is recorded first, then the raw id goes once
 * through by key, which leaves nothing naming it, and when the organisation is asked for, the pseudonym goes so too.
 */

/** How many rows one transaction rewrites. */
export const ANONYMISE_BATCH = 200;

/**
 * The multi-valued index the batch reads by, forced: the optimizer would rather read the tenant's rows by the primary
 * key's prefix, a scan of every row of the tenant.
 */
export const BY_ACTOR = "FORCE INDEX (idx_actor_ids)";

/** The row lock of a batch's row: a constant of its own, so the mutation shard drops it. */
const ROW_LOCK = "FOR UPDATE";

/**
 * What a pass looks for: the actor's raw id (drained: its rows are counted) or its pseudonym (once through). Both go
 * through the index once, by key: no row comes to name the raw id once its rewrite is recorded (every write that read
 * the rewrites before has ended, every later one reads it), so the rows that name it only ever go, and one pass by key
 * finds each of them; a batch that rewrote none never makes the pass read the same keys again.
 */
interface Pass {
  readonly id: string;
  readonly isDrain: boolean;
}

export type Row = Readonly<Record<string, unknown>>;

/** The value of a column as the walkers read it (a JSON text through the core's depth-guarded parser); `undefined` for a null. */
function readOf(table: string, column: ActorColumn, raw: unknown): unknown {
  const text = z.string().nullable().parse(raw);
  return text === null ? undefined : column.stored.read(text, `${table}.${column.name}`);
}

/** The `SET` of one row: each column's new value and its mirrors, then `actor_ids` made from what they name now. */
function setsOf(table: ActorTable, row: Row, map: ActorMap): { sets: string[]; values: unknown[] } {
  const sets: string[] = [];
  const values: unknown[] = [];
  const ids = new Set<string>();
  for (const column of table.columns) {
    const read = readOf(table.name, column, row[column.name]);
    if (read === undefined) continue;
    const next = column.walk(read, map);
    for (const id of column.ids(next)) ids.add(id);
    sets.push(`${column.name} = ?`);
    values.push(column.stored.write(next));
    for (const [mirror, value] of column.mirrors?.(next) ?? []) {
      sets.push(`${mirror} = ?`);
      values.push(value);
    }
  }
  // a mailbox's recipient is an actor id too: it stays in the ids the row is found by, the notices rewritten or not
  if (table.isMailbox) ids.add(z.string().parse(row.recipient));
  sets.push("actor_ids = ?");
  values.push(jsonOf([...ids]));
  return { sets, values };
}

/** One row rewritten in place. */
async function rewrittenRow(
  client: Queryable,
  table: ActorTable,
  tenantId: string,
  row: Row,
  map: ActorMap,
): Promise<void> {
  if (table.isMailbox === true && (await rewrittenMailbox(client, tenantId, row, map))) return;
  const { sets, values } = setsOf(table, row, map);
  const where = ["tenant_id = ?", ...table.keys.map((key) => `${key} = ?`)];
  const changed = await changesOf(
    client,
    `UPDATE ${table.name} SET ${sets.join(", ")} WHERE ${where.join(" AND ")}`,
    [...values, tenantId, ...table.keys.map((key) => row[key])],
  );
  if (changed !== 1)
    throw new Error(`the ${table.name} row of an anonymised actor could not be written`);
}

/** The columns a batch rewrites: each actor column, and a mailbox's count of delivered notices. */
const columnsOf = (table: ActorTable): string =>
  [
    ...table.columns.map((column) => column.name),
    ...(table.isMailbox === true ? ["delivered"] : []),
  ].join(", ");

/**
 * The read of one batch: the keys of the rows naming `id` after the cursor, in key order, without a lock (agbossjs/mysql#4):
 * a locking read by the index locks the entry past its range too — with a cursor it is a range, and the entry past it
 * the next actor's row or another tenant's, which another session holds — so each row is locked by its key instead.
 */
export function batchSqlOf(table: ActorTable, hasCursor: boolean): string {
  const keys = table.keys.join(", ");
  const cursor = hasCursor ? `AND (${keys}) > (${table.keys.map(() => "?").join(", ")})` : "";
  return `SELECT ${keys} FROM ${table.name} ${BY_ACTOR}
    WHERE tenant_id = ? AND ? MEMBER OF (actor_ids) ${cursor}
    ORDER BY ${keys} LIMIT ${String(ANONYMISE_BATCH)}`;
}

/** One row of a batch locked by its whole key while it still names `id`: its columns as they are now. */
export function lockSqlOf(table: ActorTable): string {
  const key = table.keys.map((column) => `${column} = ?`).join(" AND ");
  return `SELECT ${table.keys.join(", ")}, ${columnsOf(table)} FROM ${table.name}
    WHERE tenant_id = ? AND ${key} AND ? MEMBER OF (actor_ids) ${ROW_LOCK}`;
}

/** What a batch read (the keys of its rows, in key order) and how many of them it rewrote. */
export interface Batch {
  readonly read: readonly (readonly unknown[])[];
  readonly rewritten: number;
}

/**
 * One batch: the rows the actor is named in (after the cursor, in key order), each locked by its key and rewritten when
 * it still names the actor.
 */
export async function anonymisedBatch(
  client: Queryable,
  table: ActorTable,
  request: ActorAnonymisation,
  pass: Pass,
  after: readonly unknown[] | undefined,
): Promise<Batch> {
  const rows = await rowsOf(
    client,
    batchSqlOf(table, after !== undefined),
    after === undefined ? [request.tenantId, pass.id] : [request.tenantId, pass.id, ...after],
  );
  const map = anonymisingMap(request.keyring, request.tenantId, {
    id: request.actorId,
    pseudonym: request.rewrite.pseudonym,
    anonymiseOrgId: request.rewrite.anonymiseOrgId,
  });
  const read = (rows as readonly Row[]).map((row) => table.keys.map((key) => row[key]));
  let rewritten = 0;
  for (const key of read) {
    const row = await firstRowOf(client, lockSqlOf(table), [request.tenantId, ...key, pass.id]);
    if (row === undefined) continue;
    await rewrittenRow(client, table, request.tenantId, row as Row, map);
    rewritten += 1;
  }
  return { read, rewritten };
}

/** The passes of a request: the raw id, counted; then — when the organisation is asked for — the pseudonym, not counted. */
const passesOf = (request: ActorAnonymisation): readonly Pass[] => {
  const raw = { id: request.actorId, isDrain: true };
  return request.rewrite.anonymiseOrgId
    ? [raw, { id: request.rewrite.pseudonym, isDrain: false }]
    : [raw];
};

/** Every batch of one pass over one table; the rows the pass rewrote. */
async function anonymisedPass(
  pool: MySqlPool,
  table: ActorTable,
  request: ActorAnonymisation,
  pass: Pass,
): Promise<number> {
  let count = 0;
  let after: readonly unknown[] | undefined;
  for (;;) {
    const batch = await pool.inTransaction((client) =>
      anonymisedBatch(client, table, request, pass, after),
    );
    count += batch.rewritten;
    // by key, both passes: the next batch reads past the last key read, so a pass ends whatever its batches rewrote
    after = batch.read[batch.read.length - 1];
    if (batch.read.length < ANONYMISE_BATCH) return count;
  }
}

/**
 * A store's `anonymiseActor` on its pool: the rewrite recorded (under the tenant's actor lock, exclusive: every write that
 * read the rewrite table before it has ended), then each table in batches. The rows the drain rewrote, by collection.
 */
export async function anonymisedActor(
  pool: MySqlPool,
  tables: readonly ActorTable[],
  request: ActorAnonymisation,
  tries = ACTOR_LOCK_TRIES,
): Promise<Readonly<Record<string, number>>> {
  await pool.inTransaction(async (client) => {
    if (!(await lockedExclusiveForActors(client, pool, request.tenantId, tries)))
      throw new Error(
        "the actor lock of the tenant stayed taken by writes in flight: the anonymisation is retried",
      );
    await recordedRewrites(
      client,
      request.tenantId,
      request.keyring.rewritesOf(request.tenantId, request.actorId, request.rewrite),
    );
  });
  const counts: Record<string, number> = {};
  for (const table of tables) {
    let drained = 0;
    for (const pass of passesOf(request)) {
      const rewritten = await anonymisedPass(pool, table, request, pass);
      if (pass.isDrain) drained += rewritten;
    }
    counts[table.name] = drained;
  }
  return counts;
}
