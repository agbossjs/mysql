---
section: Added
issue: 4
---

**The README, the Wiki page Running-on-MySQL and the API report** (agbossjs/mysql#4): the README documents the driver and its settings (the idle bound included), the migrations (`agboss-mysql migrate`, `migrateMySql`, `agboss migrate db`, the live-lease guard), business rows through `requireMySqlTransaction()`, the erasure and actor anonymisation with what the server keeps, unknown commits and the tests; `wiki/Running-on-MySQL.md` is the core's view (copied to the core's Wiki). `npm run check:docs` compiles every `ts` block of both against the built package; `api/mysql.api.md` (api-extractor, `npm run check:api`, `npm run api:update`) makes a change of the public surface a reviewed diff — and the types the public signatures name are now exported (`MySqlParameters`, `MySqlSessionOptions`, `MySqlPoolSettings`, `MySqlQueryable`).
