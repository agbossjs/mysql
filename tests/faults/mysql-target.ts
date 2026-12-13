import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import type { FaultSuiteOptions } from "@agboss/core/testing/faults";
import { afterAll } from "vitest";
import { migrateMySql } from "../../src/index.js";
import { onDatabase, serverUrl, urlOnDatabase } from "../support/database.js";
import { dropFaultDatabases, FAULT_TEARDOWN_TIMEOUT } from "../support/fault-databases.js";
import { FAULT_BUSINESS_ROWS_DDL } from "./mysql.fault-stores.js";

/**
 * agbossjs/mysql#4 — the fault suite's MySQL target (as agbossjs/postgres's): before each scenario a
 * database of its own on `AGBOSS_MYSQL_TEST_URL` (`f_<uuid>`: two runs on one server never share
 * one), migrated by the package's own `migrateMySql`, with the fixture's business table; after the
 * file every session the pods left on those databases is killed and the databases dropped. The pods
 * reach the database through a proxy each (its URL has a host and a port).
 *
 * Time is the real clock (agbossjs/agboss#607): MySQL decides a lease's expiry by its own
 * `SYSDATE(3)` (src/stores/store-time.ts), at the real rate, so the pods run at 1 and CI shards the
 * scenarios over parallel jobs (`AGBOSS_FAULT_SHARD`, `k/n`) to fit.
 */

/** The store set's module, imported by every pod. */
export const MYSQL_FAULT_STORES = fileURLToPath(
  new URL("./mysql.fault-stores.ts", import.meta.url),
);

/**
 * The scenario's URL as the pods get it: mysql2 3.26 sends every COM_QUERY with the query-attributes
 * prefix (`0x03 0x00 0x01` then the statement) to a server that supports it (8.0.23+), and the core's
 * frame matcher of a COMMIT (`commitBytesOf`, agbossjs/agboss#1594) wants the statement right after
 * `0x03`: it never sees the charge's COMMIT, and scenarios 23 and 23c deliver no fault. Off for the
 * pods until the core's matcher takes the prefix — the store's reading of a lost COMMIT answer is the
 * same either way (tests/connection/commit-answer.test.ts).
 */
export const podUrlOf = (url: string): string => {
  const parsed = new URL(url);
  parsed.searchParams.set("flags", "-CLIENT_QUERY_ATTRIBUTES");
  return parsed.toString();
};

/** The fault suite's options on fresh databases of this file's own, on the real clock. */
export function mysqlFaultTarget(): FaultSuiteOptions {
  const databases: string[] = [];
  let url = "";
  afterAll(async () => {
    await dropFaultDatabases(serverUrl(), databases);
  }, FAULT_TEARDOWN_TIMEOUT);
  return {
    name: "MySQL",
    storesModule: MYSQL_FAULT_STORES,
    // the pods and MySQL's SYSDATE(3) at one rate: the lease and its margin are the core's own
    timeScale: 1,
    // CI's parallel jobs: AGBOSS_FAULT_SHARD=k/n, read by the suite — the sabotages included
    shard: "env",
    database: {
      get url() {
        return url;
      },
      reset: async () => {
        const name = `f_${randomUUID().replaceAll("-", "")}`;
        await onDatabase(serverUrl(), [
          `CREATE DATABASE ${name} CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin`,
        ]);
        databases.push(name);
        const created = urlOnDatabase(serverUrl(), name);
        await migrateMySql({ url: created });
        await onDatabase(created, [FAULT_BUSINESS_ROWS_DDL]);
        url = podUrlOf(created);
      },
    },
  };
}
