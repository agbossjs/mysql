import mysql from "mysql2/promise";

/**
 * agbossjs/mysql#4 (agbossjs/agboss#985 on PostgreSQL) — a fault file's teardown: the sessions a
 * killed or frozen pod left inside a transaction hold the metadata locks of its database's tables,
 * and a `DROP DATABASE` waits for them. So every session on the file's databases (the server's
 * process list, never another database's) is killed first, then each database is dropped under a
 * bounded `lock_wait_timeout`. A drop that fails is reported by name, never thrown: a suite whose
 * tests passed does not fail on its cleanup, and a leak is never silent.
 */

/** One drop's bound, s: the server's `lock_wait_timeout` for the `DROP DATABASE`. */
const DROP_BOUND_S = 20;

/** The most databases a file makes (one per case of the core's suite), for the hook's bound. */
const MOST_DATABASES = 80;

/** The teardown's hook timeout: every drop at its bound, and the kills before them. */
export const FAULT_TEARDOWN_TIMEOUT = MOST_DATABASES * (DROP_BOUND_S + 1) * 1000;

/** Kills every session on `databases` but the caller's; how many. */
async function killSessionsOn(
  connection: mysql.Connection,
  databases: readonly string[],
): Promise<number> {
  const [rows] = await connection.query(
    "SELECT id FROM information_schema.processlist WHERE db IN (?) AND id <> CONNECTION_ID()",
    [databases],
  );
  const ids = (rows as { id: number }[]).map((row) => row.id);
  for (const id of ids) await connection.query(`KILL ${String(id)}`).catch(() => undefined);
  return ids.length;
}

/** Kills the pods' sessions on `databases` and drops them on the server at `url`; leaks are written to stderr. */
export async function dropFaultDatabases(url: string, databases: readonly string[]): Promise<void> {
  if (databases.length === 0) return;
  const connection = await mysql.createConnection({ uri: url });
  const leaked: string[] = [];
  try {
    const killed = await killSessionsOn(connection, databases);
    if (killed > 0) process.stderr.write(`killed ${String(killed)} sessions the pods left open\n`);
    await connection.query(`SET SESSION lock_wait_timeout = ${String(DROP_BOUND_S)}`);
    for (const name of databases) {
      try {
        await connection.query(`DROP DATABASE IF EXISTS ${name}`);
      } catch (error) {
        leaked.push(`  ${name}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  } finally {
    await connection.end();
  }
  if (leaked.length > 0)
    process.stderr.write(
      `${String(leaked.length)} fault databases leaked (not dropped):\n${leaked.join("\n")}\n`,
    );
}
