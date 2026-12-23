---
section: Changed
issue: 10
---

**The core is pinned in `.agboss-version.json`** (agbossjs/mysql#10, agbossjs/agboss#1628): `npm run pack:framework` and `npm run install:packed` build and test the package on a commit of agbossjs/agboss between releases (`node scripts/pin-framework.mjs --sha <sha>`), or on the published core (`--registry <x.y.z>`), as agbossjs/postgres does; CI runs both steps in every job. The release plan refuses a tag while the pin is a commit. No change for users.
