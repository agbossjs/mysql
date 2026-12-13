---
section: Added
issue: 4
---

**CI and the OIDC release workflow** (agbossjs/mysql#4, agbossjs/agboss#1484): `ci.yml` runs the check (static checks, the API report, the docs check, the tests) and the fault suite in three shards on a `mysql:8.4` service, and the mutation shards incrementally; `mutation-nightly.yml` runs every shard cold. `release.yml` publishes `@agboss/mysql` on a tag `mysql-vX.Y.Z` by npm OIDC Trusted Publishing alone — `actions/checkout@v5` and `actions/setup-node@v5` without `registry-url`, npm >= 11.5.1, `id-token: write`, no `NPM_TOKEN`, `npm publish --provenance --access public` — after the release plan (the tag is the version, the core it is tested on is on npm and is the peer, the package not private) and a green CI on that exact commit; pull requests that touch it run `npm publish --dry-run`.
