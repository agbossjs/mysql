---
section: Added
issue: 4
---

**The core's fault suite on MySQL 8.4** (agbossjs/mysql#4): `npm run test:faults` runs `@agboss/core/testing/faults` on the full store set — real `node` pods, a database of their own per scenario (`f_<uuid>`), each pod through a TCP proxy, killed, stopped (`SIGSTOP`), frozen and cut off it, every invariant checked after each (one owner per tree, every child and charge once, no ledger entry lost), its sabotages included; and the store-time declaration (`FaultStoreTime.Database`, `SYSDATE(3)`) checked at five times the pods' speed. CI runs it in three shards on every pull request, push to `main` and nightly.
