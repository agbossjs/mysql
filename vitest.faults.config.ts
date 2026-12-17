import { defineConfig } from "vitest/config";

/**
 * agbossjs/mysql#4 — the fault suite (`npm run test:faults`): real pods on the test server, one file
 * at a time, its scenarios one after another. Not in `npm test`: it runs in CI's `faults` job.
 */
export default defineConfig({
  test: {
    include: ["tests/faults/**/*.test.ts"],
    expect: { requireAssertions: true },
    globalSetup: ["./tests/support/global-setup.ts"],
    fileParallelism: false,
    hookTimeout: 60_000,
  },
});
