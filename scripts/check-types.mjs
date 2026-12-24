#!/usr/bin/env node
/**
 * The `check:types` step: `agboss check` (the pinned `@agboss/cli`, `npm run install:packed`) on
 * the stop tests' application, which writes `.agboss/types.d.ts` — the flow types its workflows
 * compile against (`tsconfig.processes.json`). Never committed; run before lint and typecheck, as
 * the core's own `check:types`. The check assembles the application only: the database URL its
 * storage names is a placeholder, nothing connects.
 */
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cli = createRequire(join(ROOT, "package.json")).resolve("@agboss/cli/bin/agboss.js");
execFileSync(
  process.execPath,
  [cli, "check", "--application", "tests/fixtures/stop/stop.application.ts"],
  {
    cwd: ROOT,
    stdio: ["ignore", "ignore", "inherit"],
    env: {
      ...process.env,
      AGBOSS_STOP_DATABASE_URL: "mysql://placeholder@localhost:3306/placeholder",
    },
  },
);
console.log("check:types: wrote .agboss/types.d.ts");
