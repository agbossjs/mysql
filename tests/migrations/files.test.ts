import { describe, expect, it } from "vitest";
import {
  checksumOf,
  migrationsIn,
  newestVersionOf,
  statementsOf,
} from "../../src/migrations/files.js";
import { laterFile, laterVersion, migrationsFolder, NEWEST } from "../support/migrations.js";

/** The package's migration files: their order, their checksums, their statements (agbossjs/mysql#3). */
describe("migration files", () => {
  it("the package ships the baseline 0001_baseline_0_1_3, 0002_0_1_3_steer_fence, 0003_0_1_4_build_is_worker, 0004_0_1_4_root_execution_queue and 0005_0_1_4_execution_stream, each checksum the SHA-256 of its text", () => {
    const files = migrationsIn();

    expect(files.map((file) => `${String(file.version)}:${file.name}`)).toEqual([
      "1:baseline_0_1_3",
      "2:0_1_3_steer_fence",
      "3:0_1_4_build_is_worker",
      "4:0_1_4_root_execution_queue",
      "5:0_1_4_execution_stream",
    ]);
    for (const file of files) {
      expect(file.checksum).toMatch(/^[0-9a-f]{64}$/u);
      expect(file.checksum).toBe(checksumOf(file.sql));
    }
  });

  it("0002 asks information_schema under the prefix, and its session variables and statements keep their names", () => {
    const steer = migrationsIn()[1];
    const statements = statementsOf(steer?.sql ?? "", "p_");

    expect(statements).toHaveLength(8);
    expect(statements[0]).toContain(
      "'ALTER TABLE p_agboss_tree_fences ADD COLUMN pending_steer LONGTEXT NULL'",
    );
    expect(statements[0]).toContain(
      "table_name = 'p_agboss_tree_fences' AND column_name = 'pending_steer'",
    );
    expect(statements[1]).toBe("PREPARE steer_column FROM @steer_column");
    expect(statements[4]).toContain(
      "'CREATE INDEX p_agboss_pauses_by_pause_id ON p_agboss_pauses (pause_id, seq)'",
    );
    expect(statements[4]).toContain("index_name = 'p_agboss_pauses_by_pause_id'");
  });

  it("a Windows checkout (CRLF) has the same checksum and statements", () => {
    const sql = "CREATE TABLE agboss_a (id INT);\nCREATE TABLE agboss_b (id INT);\n";
    const crlf = sql.replaceAll("\n", "\r\n");

    expect(checksumOf(crlf)).toBe(checksumOf(sql));
    expect(statementsOf(crlf)).toEqual(statementsOf(sql));
  });

  it("statementsOf: comment lines dropped, split at a ; ending a line, every agboss_ name under the prefix", () => {
    const sql = [
      "-- a comment; with a semicolon",
      "CREATE TABLE IF NOT EXISTS agboss_a (",
      "  id INT, -- an inline note",
      "  CONSTRAINT agboss_a_check CHECK (id >= 0)",
      ") ENGINE=InnoDB;",
      "",
      "  -- an indented comment",
      "INSERT IGNORE INTO agboss_a (id) VALUES (1);",
      "SELECT 'x;y' AS idx_agboss_kept;",
    ].join("\n");

    expect(statementsOf(sql, "p_")).toEqual([
      "CREATE TABLE IF NOT EXISTS p_agboss_a (\n  id INT, -- an inline note\n  CONSTRAINT p_agboss_a_check CHECK (id >= 0)\n) ENGINE=InnoDB",
      "INSERT IGNORE INTO p_agboss_a (id) VALUES (1)",
      "SELECT 'x;y' AS idx_agboss_kept",
    ]);
    expect(statementsOf(sql)[1]).toBe("INSERT IGNORE INTO agboss_a (id) VALUES (1)");
  });

  it("the checksum is of the file, not of the prefixed statements", () => {
    const [baseline] = migrationsIn();

    expect(baseline?.checksum).toBe(checksumOf(baseline?.sql ?? ""));
    expect(statementsOf(baseline?.sql ?? "", "p_").join("")).not.toContain(" agboss_");
  });

  it("a gap in the versions fails before anything is applied; other files are ignored", () => {
    const gap = migrationsFolder({ [laterFile("skipped_one", 2)]: "SELECT 1;\n" });
    const ignored = migrationsFolder({
      "README.md": "notes",
      "2_short.sql": "SELECT 1;\n",
      // a name with something before its version, or after its extension, is no migration
      [`a${laterFile("prefixed")}`]: "SELECT 1;\n",
      [`${laterFile("backup")}.orig`]: "SELECT 1;\n",
    });

    expect(() => migrationsIn(gap)).toThrow(
      `has version ${String(laterVersion(2))}, expected ${String(laterVersion())}`,
    );
    expect(migrationsIn(ignored)).toHaveLength(NEWEST);
  });

  it("a ; with spaces after it ends its statement; the last statement needs no line end", () => {
    // blank lines and indentation between statements are not part of them
    expect(statementsOf("SELECT 1;\n\n  SELECT 2;\n\n")).toEqual(["SELECT 1", "SELECT 2"]);
    expect(statementsOf("SELECT 1;   \nSELECT 2;\t\nSELECT 3;")).toEqual([
      "SELECT 1",
      "SELECT 2",
      "SELECT 3",
    ]);
  });

  it("the newest version of no migrations is 0", () => {
    expect(newestVersionOf([])).toBe(0);
    expect(newestVersionOf(migrationsIn())).toBe(5);
  });
});
