import { describe, expect, it } from "vitest";
import { MySqlMigrationChangedError, MySqlSchemaIncompatibleError } from "../../src/index.js";
import { migrationsIn, type MigrationFile } from "../../src/migrations/files.js";
import {
  appliedVersionOf,
  assertHistoryOf,
  assertSameBaseline,
  MigrationStatus,
  type RecordedMigration,
  type Statements,
} from "../../src/migrations/history.js";
import { waitForLeasesToLapse } from "../../src/migrations/live-leases.js";
import { takeLock } from "../../src/migrations/migration-lock.js";

/**
 * The decisions of the migrations on given rows (agbossjs/mysql#3): the history against the files,
 * the lease wait's counted looks, the lock's answers — the cases a real database does not give on
 * demand (a `GET_LOCK` that answers `NULL`, a history row of no file).
 */

/** The package's baseline, read in a test: a broken reader fails the test, not the file's load. */
function baseline(): MigrationFile {
  const [first] = migrationsIn();
  if (first === undefined) throw new Error("the package has no migration");
  return first;
}

const row = (
  version: number,
  name: string,
  status = MigrationStatus.Applied,
  checksum = baseline().checksum,
): RecordedMigration => ({ version, name, checksum, status });

/** Statements that answer `answer(sql)` and keep every statement asked. */
function scripted(answer: (sql: string) => readonly unknown[]): Statements & { sent: string[] } {
  const sent: string[] = [];
  return {
    sent,
    rows: async (sql) => {
      sent.push(sql);
      return answer(sql);
    },
  };
}

describe("the history against the files", () => {
  it("a row of no file of the package (version 0) is a changed history, never a crash", () => {
    expect(() => {
      assertHistoryOf([baseline()], [row(0, "ghost")]);
    }).toThrow(MySqlMigrationChangedError);
  });

  it("the applied version counts applied rows only, never one begun", () => {
    expect(appliedVersionOf([row(1, "a"), row(2, "b", MigrationStatus.Applying)])).toBe(1);
    expect(appliedVersionOf([row(1, "a", MigrationStatus.Applying)])).toBe(0);
    expect(appliedVersionOf([])).toBe(0);
  });

  it("the baseline is version 1's name: no files, no version 1 or the same name pass; another name is refused", () => {
    expect(() => {
      assertSameBaseline([], [row(1, "anything")]);
    }).not.toThrow();
    expect(() => {
      assertSameBaseline([baseline()], [row(2, "other")]);
    }).not.toThrow();
    expect(() => {
      assertSameBaseline([baseline()], [row(1, baseline().name)]);
    }).not.toThrow();
    const refused = ((): unknown => {
      try {
        assertSameBaseline([baseline()], [row(1, "baseline_0_1_2")]);
        return undefined;
      } catch (error) {
        return error;
      }
    })();
    expect(refused).toBeInstanceOf(MySqlSchemaIncompatibleError);
    expect(refused).toMatchObject({ found: "baseline_0_1_2", expected: baseline().name });
  });
});

describe("the lease wait's looks", () => {
  /** A lease table whose live count is `live` at every look. */
  const leases = (live: number) =>
    scripted((sql) =>
      sql.includes("COUNT(*)")
        ? [{ count: live, remaining: 0 }]
        : sql.includes("DISTINCT")
          ? live > 0
            ? [{ holder: "pod" }]
            : []
          : [{ slept: 0 }],
    );

  it("no live lease: no wait at all", async () => {
    const database = leases(0);

    await waitForLeasesToLapse(database, { maxMs: 1_000, pollMs: 100 });

    expect(database.sent.filter((sql) => sql.includes("SLEEP"))).toEqual([]);
  });

  it("a lease that stays live: exactly the counted looks, then MySqlLiveLeasesError", async () => {
    const database = leases(1);

    await expect(
      waitForLeasesToLapse(database, { maxMs: 300, pollMs: 100, capMs: 300 }),
    ).rejects.toMatchObject({ code: "mysql.live-leases", count: 1, holders: ["pod"] });

    expect(database.sent.filter((sql) => sql.includes("SLEEP"))).toHaveLength(3);
  });
});

describe("the lock's answers", () => {
  const request = { name: "agboss_migrate_x", waitSeconds: 1, signal: undefined };

  it("NULL is the server's failure: the run fails at once, naming the lock", async () => {
    const database = scripted(() => [{ got: null }]);

    await expect(takeLock(database, request)).rejects.toThrow(
      "GET_LOCK('agboss_migrate_x') failed on the server: the run applied nothing",
    );
    expect(database.sent).toHaveLength(1);
  });

  it("0 is a wait that timed out: asked again until 1", async () => {
    const answers = [0, 0, 1];
    const database = scripted(() => [{ got: answers.shift() }]);

    await takeLock(database, request);

    expect(database.sent).toHaveLength(3);
  });
});
