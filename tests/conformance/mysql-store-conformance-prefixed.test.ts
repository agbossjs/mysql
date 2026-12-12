import { mysqlStoreConformance } from "./store-set.js";

/** agbossjs/mysql#2 AC1: every store again, tables `billing_agboss_*` (a `tablePrefix`). */
mysqlStoreConformance("billing_");
