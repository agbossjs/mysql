import { describe, expect, it } from "vitest";
import { ExitCode, runCommand, USAGE, type CommandIo } from "../../src/cli.js";
import type { MigrateMySqlOptions } from "../../src/index.js";
import { migrationsIn } from "../../src/migrations/files.js";
import { migrateWith } from "../../src/migrations/migrate.js";
import { serverUrl } from "../support/database.js";
import {
  freshDatabase,
  historyRowsOf,
  laterFile,
  laterVersion,
  leaseOf,
  migrationsFolder,
  PACKAGE_HISTORY,
} from "../support/migrations.js";

/** A command's io: the environment given, its lines kept. */
function ioOf(
  env: CommandIo["env"] = {},
): CommandIo & { readonly lines: string[]; readonly errors: string[] } {
  const lines: string[] = [];
  const errors: string[] = [];
  return { env, lines, errors, out: (line) => lines.push(line), err: (line) => errors.push(line) };
}

const NEXT = migrationsIn(
  migrationsFolder({ [laterFile("later")]: "CREATE TABLE IF NOT EXISTS agboss_later (id INT);\n" }),
);

describe("agboss-mysql migrate (agbossjs/mysql#3 M1)", () => {
  it("M1: the first run lists the baseline applied, the second 0 pending, both exit 0", async () => {
    const url = await freshDatabase();
    const [first, second] = [ioOf({ MYSQL_URL: url }), ioOf({ MYSQL_URL: url })];

    expect(await runCommand(["migrate"], first)).toBe(ExitCode.Ok);
    expect(await runCommand(["migrate"], second)).toBe(ExitCode.Ok);

    expect(first.lines).toEqual([
      expect.stringMatching(/^applied 0001_baseline_0_1_3 \(t_\w+\)$/u),
      expect.stringMatching(/^applied 0002_0_1_3_steer_fence \(t_\w+\)$/u),
      expect.stringMatching(/^applied 0003_0_1_4_build_is_worker \(t_\w+\)$/u),
      expect.stringMatching(/^applied 0004_0_1_4_root_execution_queue \(t_\w+\)$/u),
      expect.stringMatching(/^applied 0005_0_1_4_execution_stream \(t_\w+\)$/u),
    ]);
    expect(second.lines).toEqual([
      expect.stringMatching(/^nothing to apply: 0 pending migrations, t_\w+ is at migration 5$/u),
    ]);
    expect([...first.errors, ...second.errors]).toEqual([]);
  });

  it("--table-prefix and --table-prefix=: the tables of that prefix", async () => {
    const url = await freshDatabase();
    const io = ioOf({ MYSQL_URL: url });

    expect(await runCommand(["migrate", "--table-prefix", "a_"], io)).toBe(ExitCode.Ok);
    expect(await runCommand(["migrate", "--table-prefix=b_"], io)).toBe(ExitCode.Ok);

    expect(io.lines[0]).toMatch(/\(t_\w+, tables a_agboss_\*\)$/u);
    expect(await historyRowsOf(url, "a_")).toEqual(PACKAGE_HISTORY);
    expect(await historyRowsOf(url, "b_")).toEqual(PACKAGE_HISTORY);
  });

  it("M1: --url is refused in any form, its value never printed; nothing runs", async () => {
    for (const args of [
      ["migrate", "--url", "mysql://u:s3cret-pw@h/db"],
      ["migrate", "--url=mysql://u:s3cret-pw@h/db"],
      ["migrate", "--table-prefix", "a_", "--url", "s3cret-pw"],
    ]) {
      const io = ioOf({ MYSQL_URL: "mysql://root:pw@127.0.0.1:1/db" });

      expect(await runCommand(args, io)).toBe(ExitCode.Usage);
      expect(io.errors.join("\n")).toContain("--url is not accepted");
      expect(io.errors.join("\n")).not.toContain("s3cret-pw");
    }
  });

  it("MYSQL_URL unset or empty: a usage error, exit code 2", async () => {
    for (const env of [{}, { MYSQL_URL: "" }, { DATABASE_URL: serverUrl() }]) {
      const io = ioOf(env);
      expect(await runCommand(["migrate"], io)).toBe(ExitCode.Usage);
      expect(io.errors.join("\n")).toContain("MYSQL_URL is not set");
      expect(io.errors.join("\n")).toContain(USAGE);
    }
  });

  it.each([
    [["migrate", "--table-prefix"]],
    [["migrate", "--table-prefix", ""]],
    [["migrate", "--table-prefix="]],
    [["migrate", "--table-prefix", "--allow-live-leases"]],
    [["migrate", "--table-prefix", "a_", "--table-prefix", "b_"]],
    [["migrate", "--prefix", "a_"]],
    [["migrate", "extra"]],
    [["migrate", "--allow-live-leases=true"]],
    [["migrate", "--allow-live-leases", "--allow-live-leases"]],
  ])("wrong arguments %j: a usage error", async (args) => {
    const io = ioOf({ MYSQL_URL: "mysql://root:pw@127.0.0.1:1/db" });

    expect(await runCommand(args, io)).toBe(ExitCode.Usage);
    expect(io.errors[0]).toContain("unexpected arguments");
  });

  it("an unknown flag's value is never printed, only the command's flags by name", async () => {
    const io = ioOf();

    await runCommand(["migrate", "--table-prefix=", "--unknown=s3cret-pw"], io);

    expect(io.errors[0]).toContain("unexpected arguments (flags: --table-prefix <flag>)");
    expect(io.errors.join("\n")).not.toContain("s3cret-pw");
  });

  it("an unknown command, or none: a usage error that never echoes it", async () => {
    for (const args of [["upgrade"], [], ["mysql://u:s3cret-pw@h/db"]]) {
      const io = ioOf();
      expect(await runCommand(args, io)).toBe(ExitCode.Usage);
      expect(io.errors[0]).toContain("unknown command");
      expect(io.errors.join("\n")).not.toContain("s3cret-pw");
    }
  });

  it("--help prints the usage", async () => {
    for (const flag of ["--help", "-h"]) {
      const io = ioOf();
      expect(await runCommand([flag], io)).toBe(ExitCode.Ok);
      expect(io.lines).toEqual([USAGE]);
    }
  });

  it("a failed run: exit code 1 and why, the URL's password masked", async () => {
    const url = await freshDatabase();
    await migrateWith({ url }, NEXT);
    const tooNew = ioOf({ MYSQL_URL: url });
    const unreachable = ioOf({ MYSQL_URL: "mysql://app:s3cret-pw@127.0.0.1:1/app" });

    expect(await runCommand(["migrate"], tooNew)).toBe(ExitCode.Failed);
    expect(await runCommand(["migrate"], unreachable)).toBe(ExitCode.Failed);

    expect(tooNew.errors[0]).toMatch(
      `agboss-mysql: the migration failed — the MySQL schema is at migration ${String(laterVersion())}`,
    );
    expect(unreachable.errors[0]).toContain("the migration failed");
    expect([...unreachable.lines, ...unreachable.errors].join("\n")).not.toContain("s3cret-pw");
  });

  it("#1104: a live lease with nothing pending exits 0; --allow-live-leases is accepted", async () => {
    const url = await freshDatabase();
    await migrateWith({ url }, migrationsIn());
    await leaseOf(url, { root: "run-1", holder: "pod-a" });
    const [plain, allowed] = [ioOf({ MYSQL_URL: url }), ioOf({ MYSQL_URL: url })];

    expect(await runCommand(["migrate"], plain)).toBe(ExitCode.Ok);
    expect(await runCommand(["migrate", "--allow-live-leases"], allowed)).toBe(ExitCode.Ok);
    expect(plain.lines[0]).toMatch(/^nothing to apply: /u);
    expect(allowed.lines[0]).toMatch(/^nothing to apply: /u);
  });

  it("the usage names MYSQL_URL as the only source of the URL", () => {
    expect(USAGE).toContain("read from MYSQL_URL only");
    expect(USAGE).not.toContain("--url");
  });

  it("the flags reach the run as given: the prefix, the live-lease switch, nothing more", async () => {
    const seen: MigrateMySqlOptions[] = [];
    const migrate = async (options: MigrateMySqlOptions) => {
      seen.push(options);
      return { database: "db", tablePrefix: "", applied: [], version: 1 };
    };
    const env = { MYSQL_URL: "mysql://root:pw@127.0.0.1:1/db" };

    await runCommand(["migrate"], ioOf(env), migrate);
    await runCommand(
      ["migrate", "--table-prefix", "a_", "--allow-live-leases"],
      ioOf(env),
      migrate,
    );
    await runCommand(["migrate", "--allow-live-leases", "--table-prefix=b_"], ioOf(env), migrate);

    expect(seen).toStrictEqual([
      { url: env.MYSQL_URL },
      { url: env.MYSQL_URL, tablePrefix: "a_", allowLiveLeases: true },
      { url: env.MYSQL_URL, tablePrefix: "b_", allowLiveLeases: true },
    ]);
  });

  it("a usage error names the command's flags by name, and none when there are only words", async () => {
    for (const [args, named] of [
      [["migrate", "extra", "words"], "(flags: none)"],
      [["migrate", "--help"], "(flags: --help)"],
      [["migrate", "-h", "x"], "(flags: -h)"],
      [
        ["migrate", "--allow-live-leases", "--allow-live-leases"],
        "(flags: --allow-live-leases --allow-live-leases)",
      ],
      [["migrate", "--table-prefix=", "--help=x"], "(flags: --table-prefix --help)"],
    ] as const) {
      const io = ioOf({ MYSQL_URL: "mysql://root:pw@127.0.0.1:1/db" });
      expect(await runCommand(args, io)).toBe(ExitCode.Usage);
      expect(io.errors[0]).toContain(`unexpected arguments ${named}`);
    }
  });
});
