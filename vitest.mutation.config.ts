import { defineConfig } from "vitest/config";
import { chosenShard } from "./scripts/mutation-shards.mjs";

/**
 * The tests Stryker runs on one shard (`MUTATION_SHARD`, `scripts/mutation-shards.mjs`): that shard's
 * own, against `AGBOSS_MYSQL_TEST_URL`, pinned by the same global setup.
 */
const shard = chosenShard();

export default defineConfig({
  test: {
    include: [...shard.tests],
    exclude: ["node_modules/**"],
    expect: { requireAssertions: true },
    globalSetup: ["./tests/support/global-setup.ts"],
    testTimeout: 20_000,
    hookTimeout: 60_000,
  },
});
