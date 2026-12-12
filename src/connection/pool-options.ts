import type { TypeCast } from "mysql2";

/**
 * How long a new connection may take to open when the URL names no `connectTimeout`
 * (agbossjs/agboss#989): 10 s, under the framework's own bounds, so a database that does not
 * answer fails the start or the call with the driver's error.
 */
export const DEFAULT_CONNECT_TIMEOUT = 10_000;

/** The URL's `connectTimeout` in ms when it names a positive whole one, else the default. */
export function connectTimeoutOf(url: string): number {
  let named: string | null = null;
  try {
    named = new URL(url).searchParams.get("connectTimeout");
  } catch {
    return DEFAULT_CONNECT_TIMEOUT;
  }
  const value = named === null ? Number.NaN : Number(named);
  return Number.isInteger(value) && value > 0 ? value : DEFAULT_CONNECT_TIMEOUT;
}

/**
 * The columns the stores keep as `TINYINT(1)` (a flag) come back as booleans, `NULL` as `null`;
 * every other column as the driver reads it (a `BIGINT` as a number while it is safe, text as text).
 */
export const typeCast: TypeCast = (field, next) => {
  if (field.type !== "TINY" || field.length !== 1) return next();
  const text = field.string();
  return text === null ? null : text === "1";
};
