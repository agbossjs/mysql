import { faultSuite } from "@agboss/core/testing/faults";
import { mysqlFaultTarget } from "./mysql-target.js";

/**
 * agbossjs/agboss#971 AC2 on MySQL — the store-time declaration, checked on every run of CI's
 * `faults` job: one scenario (1, the cheapest) with the shipped MySQL stores and the pods running 5
 * times faster. At scale 5 the suite's probe measures the stores' clock against the pods': a
 * `storeTime` the stores contradict — `Host` on a set that decides by the database's `SYSDATE(3)`,
 * or the reverse — fails `[fault-suite.store-time-mismatch]` before the scenario starts.
 */
faultSuite({
  ...mysqlFaultTarget(),
  timeScale: 5,
  // the one scenario in every shard of CI's job (AGBOSS_FAULT_SHARD would leave two of three with none)
  shard: { index: 1, count: 1 },
  scenarios: ["s01-sigterm-drains"],
  sabotages: false,
});
