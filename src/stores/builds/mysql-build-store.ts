import type { BuildStore } from "@agboss/core";
import type { MySqlPool } from "../../connection/pool.js";
import { activateBuild, registerBuild } from "./build-registration.js";
import { executionsOf } from "./build-executions.js";
import { livenessOf, readsOf } from "./build-reads.js";

/**
 * The build and snapshot store on MySQL (agbossjs/agboss#1465, ADR-0043): registration and rank in
 * `build-registration.ts`, liveness and reads in `build-reads.ts`, the builds of executions, the resting reads and
 * the sweep in `build-executions.ts`. `pool` is read at each call (the connection opens it at start); the instant of
 * a registration is the `Clock`'s.
 */
export function mysqlBuildStore(pool: () => MySqlPool, clock: { now(): Date }): BuildStore {
  return {
    registerBuild: (registration) =>
      pool().inTransaction((client) => registerBuild(client, registration, clock.now())),
    activateBuild: (application, buildId) =>
      pool().inTransaction((client) => activateBuild(client, application, buildId)),
    ...livenessOf(pool),
    ...readsOf(pool),
    ...executionsOf(pool),
  };
}
