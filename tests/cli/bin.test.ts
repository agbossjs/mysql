import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { freshDatabase } from "../support/migrations.js";

const run = promisify(execFile);
const BIN = new URL("../../bin/agboss-mysql.js", import.meta.url).pathname;
const BUILT = new URL("../../dist/cli.js", import.meta.url).pathname;

describe("the agboss-mysql bin (a Kubernetes Job)", () => {
  it("is built: npm test builds first (pretest)", () => {
    expect(existsSync(BUILT)).toBe(true);
  });

  it("migrates MYSQL_URL, then reports 0 pending; --url is a usage error, exit 2", async () => {
    const url = await freshDatabase();
    const env = { ...process.env, MYSQL_URL: url };

    const first = await run("node", [BIN, "migrate"], { env });
    const second = await run("node", [BIN, "migrate"], { env });
    const usage = await run("node", [BIN, "migrate", "--url", url], { env }).then(
      () => undefined,
      (error: unknown) => error,
    );

    expect(first.stdout).toContain("applied 0001_baseline_0_1_3");
    expect(second.stdout).toMatch(
      /nothing to apply: 0 pending migrations, t_\w+ is at migration 4/u,
    );
    expect(usage).toMatchObject({
      code: 2,
      stderr: expect.stringContaining("--url is not accepted"),
    });
  });
});
