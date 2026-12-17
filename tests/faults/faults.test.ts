import { faultSuite } from "@agboss/core/testing/faults";
import { mysqlFaultTarget } from "./mysql-target.js";

/**
 * agbossjs/mysql#4 AC1 — every scenario of the core's fault suite on MySQL: real `node` pods on one
 * database, killed, stopped, frozen and cut off it, every invariant checked after each — no tree
 * with two owners, no child or charge twice, no ledger entry lost (`npm run test:faults`, CI's
 * `faults` job).
 */
faultSuite(mysqlFaultTarget());
