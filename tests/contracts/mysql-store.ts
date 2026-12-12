import type { ContractTarget, StoreInstanceContext } from "@agboss/core/testing/contracts";
import { MySqlConnection } from "../../src/connection/mysql-connection.js";
import type { TestDatabase } from "../support/database.js";

/**
 * A MySQL store as one entry of `storeConformance` (agbossjs/agboss#526): each instance on a pool of
 * its own — two application instances on one database, as two pods are — on the test database's
 * tables under its prefix. The set's `reset` empties the tables before each case.
 */

/** What a test registers to be closed with its store (a connection it holds). */
export type OnClose = (close: () => Promise<void> | void) => void;

/** How a test builds one instance's store on that instance's connection. */
export type MySqlStoreFactory<TStore> = (
  connection: MySqlConnection,
  seam: StoreInstanceContext,
  onClose: OnClose,
) => TStore | Promise<TStore>;

export function mysqlStore<TStore extends object>(
  database: TestDatabase,
  make: MySqlStoreFactory<TStore>,
): Omit<ContractTarget<TStore>, "name"> {
  const closers = new WeakMap<TStore, (() => Promise<void> | void)[]>();
  return {
    instance: async (seam) => {
      const connection = new MySqlConnection({
        url: database.url(),
        tablePrefix: database.prefix,
        poolSize: 4,
      });
      const closes: (() => Promise<void> | void)[] = [];
      const store = await make(connection, seam, (close) => closes.push(close));
      closes.push(() => connection.onDestroy());
      closers.set(store, closes);
      return store;
    },
    close: async (store) => {
      for (const close of closers.get(store) ?? []) await close();
    },
  };
}
