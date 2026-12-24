import type { MySqlConnection } from "../../src/connection/mysql-connection.js";
import { firstRowOf, type Queryable } from "../../src/connection/query.js";
import { sweptSnapshots } from "../../src/stores/builds/build-executions.js";
import { blockedBy } from "../stores/queue-lock-support.js";

/** The seams of the `ensureSnapshot` tests (agbossjs/agboss#1628): the server's lock graph says who waits, no timer. */

/** A sweep of the snapshots held open: it has read the queues and removed what nothing named, and is not committed. */
export interface HeldSnapshotSweep {
  /** Resolves once another call waits for the sweep's lock; never when the sweep commits first. */
  readonly blocked: () => Promise<void>;
  /** Commits the sweep; resolves when it has. */
  readonly commit: () => Promise<void>;
}

/** `work` in a transaction of `connection`, its transaction held open once the work is done, until `commit`. */
export async function heldOpen(
  connection: MySqlConnection,
  url: string,
  work: (client: Queryable) => Promise<unknown>,
): Promise<HeldSnapshotSweep> {
  let commit = (): void => undefined;
  const committed = new Promise<void>((resolve) => {
    commit = resolve;
  });
  let entered: (id: number) => void = () => undefined;
  const session = new Promise<number>((resolve) => {
    entered = resolve;
  });
  const over = connection.pool.inTransaction(async (client) => {
    await work(client);
    const row = await firstRowOf(client, "SELECT CONNECTION_ID() AS id", []);
    entered(Number(Reflect.get(Object(row), "id")));
    await committed;
  });
  const id = await Promise.race([
    session,
    over.then(() => {
      throw new Error("the transaction ended before it was held");
    }),
  ]);
  return {
    blocked: async () => {
      if (!(await blockedBy(url, id, committed))) await new Promise(() => undefined);
    },
    commit: async () => {
      commit();
      await over;
    },
  };
}

/** The store's own sweep of `application`, held open. */
export const holdSnapshotSweep = (
  connection: MySqlConnection,
  url: string,
  application: string,
  since: number,
): Promise<HeldSnapshotSweep> =>
  heldOpen(connection, url, (client) => sweptSnapshots(client, application, since));
