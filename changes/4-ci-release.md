---
section: Added
issue: 4
---

**CI and the release workflow** (agbossjs/mysql#4): `ci.yml` runs the check (static checks, the API report, the docs check, the tests) and the fault suite in three shards on a `mysql:8.4` service, and the mutation shards incrementally; `mutation-nightly.yml` runs every shard cold. `release.yml` publishes `@agboss/mysql` on a tag `mysql-vX.Y.Z` with the `NPM_TOKEN` secret of the `npm` environment — `actions/setup-node@v5` with `registry-url`, `NODE_AUTH_TOKEN`, `id-token: write` for the provenance, `npm publish --provenance --access public` — after the release plan (the tag is the version, the core it is tested on is on npm and is the peer, the package not private) and a green CI on that exact commit; pull requests that touch it run `npm publish --dry-run`.
