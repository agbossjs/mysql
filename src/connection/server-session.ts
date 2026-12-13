import { MySqlUnsupportedVersionError } from "../errors.js";

/**
 * The session every connection of the package is in (agbossjs/mysql#2): `READ COMMITTED` — no gap
 * locks, so two workers seeding neighbouring lease or fence rows never deadlock on a gap, and a
 * locking read or an `UPDATE` reads the latest committed row after its lock wait — UTC, a strict
 * `sql_mode` (a value too long for its column is refused, never cut), and the command timeout as
 * the server's bounds: a row-lock wait (`innodb_lock_wait_timeout`, whole seconds, rounded up) and
 * a read (`max_execution_time`); and the idle bound (agbossjs/mysql#4) as `wait_timeout` (whole
 * seconds, rounded up): a session that sends nothing for that long is ended by the server and its
 * transaction rolled back, so a frozen holder's row locks are freed.
 */

/** The `sql_mode` of every session: strict, no zero dates, nothing substituted silently. */
export const SQL_MODE =
  "STRICT_TRANS_TABLES,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION";

/** The statements that set a new connection's session up, before it is lent. */
export function sessionStatementsOf(
  commandTimeout: number,
  idleTimeout: number,
): readonly string[] {
  const lockWait = Math.max(1, Math.ceil(commandTimeout / 1000));
  const idle = Math.max(1, Math.ceil(idleTimeout / 1000));
  return [
    "SET SESSION TRANSACTION ISOLATION LEVEL READ COMMITTED",
    `SET SESSION time_zone = '+00:00', sql_mode = '${SQL_MODE}', innodb_lock_wait_timeout = ${String(lockWait)}, max_execution_time = ${String(commandTimeout)}, wait_timeout = ${String(idle)}`,
  ];
}

/** The oldest MySQL the stores run on: 8.0.22 (agbossjs/mysql#1 constraint). */
const OLDEST: readonly [number, number, number] = [8, 0, 22];

const VERSION = /^(\d+)\.(\d+)\.(\d+)/u;

/** Whether `version` (`VERSION()`) is a MySQL this package runs on. */
export function isSupportedVersion(version: string): boolean {
  if (/mariadb/iu.test(version)) return false;
  const parts = VERSION.exec(version);
  if (parts === null) return false;
  const found = [Number(parts[1]), Number(parts[2]), Number(parts[3])];
  for (const [index, oldest] of OLDEST.entries()) {
    const part = found[index] ?? 0;
    if (part !== oldest) return part > oldest;
  }
  return true;
}

/** `MySqlUnsupportedVersionError` for a server this package does not run on. */
export function assertSupportedVersion(version: string): void {
  if (!isSupportedVersion(version)) throw new MySqlUnsupportedVersionError({ version });
}
