import { parsedStoredJson } from "@agboss/core/stores";
import { z } from "zod";

/**
 * The column shapes every store reads back (rows are never trusted, each is parsed with zod): a flag
 * (`TINYINT(1)`, or a computed `0`/`1`), a time (`BIGINT` epoch ms) and JSON kept as text — MySQL's
 * own `JSON` type reorders keys and drops duplicates, so a payload is stored as the text
 * `JSON.stringify` wrote and read back by the core's depth-guarded parser (`MAX_STORED_JSON_DEPTH`,
 * agbossjs/agboss#1230): too deep or not JSON is `StoreError.UnreadableRecord`, never half-read.
 */

/** A flag column: `TINYINT(1)` as a boolean, or a computed `0` / `1`. */
export const Flag = z
  .union([z.boolean(), z.literal(0), z.literal(1)])
  .transform((v) => v === true || v === 1);

/** A time column (epoch ms, `BIGINT`) or any whole number the driver reads as one. */
export const Whole = z.number().int();

/** A time column as a `Date`. */
export const Instant = Whole.transform((ms) => new Date(ms));

/** A nullable time column as a `Date` or `null`. */
export const OptionalInstant = Whole.nullable().transform((ms) =>
  ms === null ? null : new Date(ms),
);

/** A number column (`DOUBLE`): the driver gives a number, a `DECIMAL` text — both read as a number. */
export const Num = z.union([
  z.number(),
  z
    .string()
    .regex(/^-?\d+(\.\d+)?$/u)
    .transform(Number),
]);

/** The JSON text of a value, as a text column keeps it. */
export const jsonOf = (value: unknown): string => JSON.stringify(value);

/** The value a JSON text column keeps; `StoreError.UnreadableRecord` naming `what` and `ids` otherwise. */
export const valueOfJson = (
  what: string,
  text: string,
  ids: Readonly<Record<string, string | undefined>> = {},
): unknown => parsedStoredJson({ what, text, ids });
