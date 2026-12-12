import { rawRows } from "./history-stores.js";

/** How many statements of the database wait for a lock now (only this test file's own database). */
export async function waitsOn(url: string, schema: string): Promise<number> {
  const [row] = await rawRows(
    url,
    `SELECT COUNT(*) AS n FROM performance_schema.data_lock_waits w
     JOIN performance_schema.data_locks l ON l.ENGINE_LOCK_ID = w.REQUESTING_ENGINE_LOCK_ID
     WHERE l.OBJECT_SCHEMA = '${schema}'`,
  );
  return Number(row?.n);
}

/** Resolves once a statement of the database waits for a lock (each look is a query, no timer). */
export async function waitSeen(url: string, schema: string, attempts = 5000): Promise<void> {
  for (let look = 0; look < attempts; look += 1) if ((await waitsOn(url, schema)) > 0) return;
  throw new Error("no statement waited for a lock");
}

/** Looks `attempts` times and says whether no statement waited at any look. */
export async function neverWaited(url: string, schema: string, attempts = 200): Promise<boolean> {
  for (let look = 0; look < attempts; look += 1) if ((await waitsOn(url, schema)) > 0) return false;
  return true;
}
