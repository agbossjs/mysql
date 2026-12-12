import { mysqlStoreConformance } from "./store-set.js";

/** agbossjs/mysql#2 AC1: every store, tables `agboss_*` (the default, no prefix). */
mysqlStoreConformance("");
