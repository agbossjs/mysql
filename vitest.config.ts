import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    exclude: ["node_modules/**", "tests/faults/**"],
    // a test that asserts nothing proves nothing (the core's #180)
    expect: { requireAssertions: true },
    // every test file needs AGBOSS_MYSQL_TEST_URL: it fails without it, never skips
    globalSetup: ["./tests/support/global-setup.ts"],
    testTimeout: 20_000,
    hookTimeout: 60_000,
  },
});
