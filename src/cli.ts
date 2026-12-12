import {
  migrateMySql,
  type MigrateMySqlOptions,
  type MySqlMigrationReport,
} from "./migrations/migrate.js";
import { withoutPasswords } from "./redaction.js";

/**
 * `agboss-mysql` — the package's command (agbossjs/mysql#3): `migrate [--table-prefix <p>]
 * [--allow-live-leases]` applies the migrations not yet applied and lists them; a second run lists
 * none. The database is `MYSQL_URL` only: a URL on the command line puts its password in the process
 * list and the shell history, so no flag takes one (M1). Usable as a Kubernetes Job: exit code 0
 * when the schema is current, 1 when the run failed, 2 for a wrong command line.
 */

/** Where the command reads its environment and writes its lines. */
export interface CommandIo {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
}

/** How the command ended. */
export enum ExitCode {
  Ok = 0,
  Failed = 1,
  Usage = 2,
}

export const USAGE = `usage: agboss-mysql migrate [--table-prefix <prefix>] [--allow-live-leases]
  Applies the @agboss/mysql migrations not yet applied to the database MYSQL_URL names (its path:
  mysql://…@host:3306/<database>), on the tables of --table-prefix (the driver's tablePrefix; none
  by default). The URL is read from MYSQL_URL only, never from the command line: there its
  password would be in the process list and the shell history.
  A run interrupted in the middle (MySQL commits each DDL statement on its own) is completed by the
  next run. A schema upgrade is: stop every instance of the old version, migrate, start the new
  version (ADR-0034). When migrations are pending and an execution lease is live, the run refuses
  and applies nothing (mysql.live-leases); --allow-live-leases migrates anyway. An idle old instance
  holds no lease: the check does not see it.
  The flags: --table-prefix, --allow-live-leases, --help (-h).`;

/** The flag that takes a value. */
const TABLE_PREFIX = "--table-prefix";

/** The flag that takes no value (agbossjs/agboss#1104): migrate although an execution lease is live. */
const ALLOW_LIVE_LEASES = "--allow-live-leases";

/** Every flag a usage error may name: the command's own, never what was typed. */
const PRINTABLE_FLAGS: ReadonlySet<string> = new Set([
  TABLE_PREFIX,
  ALLOW_LIVE_LEASES,
  "--help",
  "-h",
]);

/** A flag's name: `--flag=value` without its value, which is never named. */
const nameOf = (arg: string): string =>
  arg.slice(0, arg.includes("=") ? arg.indexOf("=") : undefined);

/** The flags among `rest`: a known one by its name, any other as `<flag>` — never a value. */
const flagNamesOf = (rest: readonly string[]): string =>
  rest
    .filter((arg) => arg.startsWith("-"))
    .map(nameOf)
    .map((name) => (PRINTABLE_FLAGS.has(name) ? name : "<flag>"))
    .join(" ") || "none";

/** An unknown command, never echoed: it may be a URL or a secret typed in the wrong place. */
const UNKNOWN_COMMAND = "unknown command (the commands: migrate)";

/** `--url` in any form: refused by name, its value never printed. */
const URL_REFUSED =
  "--url is not accepted: the URL's password would be in the process list and the shell history — set MYSQL_URL";

/**
 * The value of `--table-prefix <p>` (taken from `queue`) or `--table-prefix=<p>`; `undefined` for
 * none — a value is no flag: `--table-prefix --allow-live-leases` is a usage error (an empty one is
 * refused by `flagsOf`).
 */
function prefixOf(arg: string, queue: string[]): string | undefined {
  const value = arg === TABLE_PREFIX ? queue.shift() : arg.slice(TABLE_PREFIX.length + 1);
  return value?.startsWith("-") ? undefined : value;
}

const isPrefixFlag = (arg: string): boolean =>
  arg === TABLE_PREFIX || arg.startsWith(`${TABLE_PREFIX}=`);

/** What the flags of `rest` ask for; a string → a usage problem. */
function flagsOf(
  rest: readonly string[],
): { readonly prefix: string | undefined; readonly allowLiveLeases: boolean } | string {
  if (rest.some((arg) => arg === "--url" || arg.startsWith("--url="))) return URL_REFUSED;
  const unexpected = `unexpected arguments (flags: ${flagNamesOf(rest)})`;
  const queue = [...rest];
  let prefix: string | undefined;
  let allowLiveLeases = false;
  for (let arg = queue.shift(); arg !== undefined; arg = queue.shift()) {
    if (arg === ALLOW_LIVE_LEASES && !allowLiveLeases) allowLiveLeases = true;
    else if (isPrefixFlag(arg) && prefix === undefined) prefix = prefixOf(arg, queue) ?? "";
    else return unexpected;
    if (prefix === "") return unexpected;
  }
  return { prefix, allowLiveLeases };
}

/** What `migrate`'s arguments ask for; a string → a usage problem. */
function targetOf(args: readonly string[], env: CommandIo["env"]): MigrateMySqlOptions | string {
  const flags = flagsOf(args.slice(1));
  if (typeof flags === "string") return flags;
  const url = env.MYSQL_URL;
  if (url === undefined || url === "") return "MYSQL_URL is not set";
  return {
    url,
    ...(flags.prefix === undefined ? {} : { tablePrefix: flags.prefix }),
    ...(flags.allowLiveLeases ? { allowLiveLeases: true } : {}),
  };
}

/** Where a report says it migrated: the database, and the prefix when there is one. */
const placeOf = (report: MySqlMigrationReport): string =>
  report.tablePrefix === ""
    ? report.database
    : `${report.database}, tables ${report.tablePrefix}agboss_*`;

/** The lines a run prints: what it applied, or that nothing was left. */
function reportLines(report: MySqlMigrationReport): readonly string[] {
  const lines = report.applied.map(
    (migration) =>
      `applied ${String(migration.version).padStart(4, "0")}_${migration.name} (${placeOf(report)})`,
  );
  if (lines.length === 0)
    lines.push(
      `nothing to apply: 0 pending migrations, ${placeOf(report)} is at migration ${String(report.version)}`,
    );
  return lines;
}

/** What runs the migrations: `migrateMySql` (a test gives its own to see the options). */
export type Migrate = (options: MigrateMySqlOptions) => Promise<MySqlMigrationReport>;

/** Runs the command line `args` (without the program name); its exit code. */
export async function runCommand(
  args: readonly string[],
  io: CommandIo,
  migrate: Migrate = migrateMySql,
): Promise<ExitCode> {
  if (args[0] === "--help" || args[0] === "-h") {
    io.out(USAGE);
    return ExitCode.Ok;
  }
  const target = args[0] === "migrate" ? targetOf(args, io.env) : UNKNOWN_COMMAND;
  if (typeof target === "string") {
    io.err(withoutPasswords(`agboss-mysql: ${target}\n${USAGE}`));
    return ExitCode.Usage;
  }
  try {
    for (const line of reportLines(await migrate(target))) io.out(line);
    return ExitCode.Ok;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    io.err(`agboss-mysql: the migration failed — ${withoutPasswords(reason)}`);
    return ExitCode.Failed;
  }
}
