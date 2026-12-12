import type { Answer, Parameters } from "./session.js";

/**
 * The statements of the stores: rows as `unknown` (each store validates them with zod — rows are
 * never trusted) and the count of rows a write matched. MySQL has no `RETURNING`: a write that must
 * answer what it wrote locks its row first and reads it in the same transaction.
 */

export type { Parameters } from "./session.js";

/** The pool (one statement on a connection of its own) or a transaction's session. */
export interface Queryable {
  run(sql: string, parameters?: Parameters): Promise<Answer>;
}

/** The rows `sql` gives. */
export async function rowsOf(
  database: Queryable,
  sql: string,
  parameters: Parameters = [],
): Promise<readonly unknown[]> {
  return (await database.run(sql, parameters)).rows;
}

/** The first row `sql` gives; `undefined` when none. */
export async function firstRowOf(
  database: Queryable,
  sql: string,
  parameters: Parameters = [],
): Promise<unknown> {
  const [first] = await rowsOf(database, sql, parameters);
  return first;
}

/**
 * How many rows `sql` matched (the connection reports found rows, not changed ones: an `UPDATE`
 * that writes the values a row already has still counts it); an `INSERT … ON DUPLICATE KEY UPDATE`
 * counts 1 for an insert and 2 for an update.
 */
export async function changesOf(
  database: Queryable,
  sql: string,
  parameters: Parameters = [],
): Promise<number> {
  return (await database.run(sql, parameters)).affectedRows;
}

/** The `AUTO_INCREMENT` id an `INSERT` of one row gave it. */
export async function insertIdOf(
  database: Queryable,
  sql: string,
  parameters: Parameters = [],
): Promise<number> {
  return (await database.run(sql, parameters)).insertId;
}
