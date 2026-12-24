import { describe, expect, it, vi } from "vitest";
import { migrationsIn } from "../../src/migrations/files.js";
import { laterFile, laterVersion, migrationsFolder, NEWEST } from "../support/migrations.js";

/**
 * The folder's listing order is the file system's (APFS sorts by name, ext4 by hash): the migrations
 * are ordered by version whatever it is. Here the listing comes back reversed.
 */
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return { ...fs, readdirSync: (folder: string) => fs.readdirSync(folder).reverse() };
});

describe("the package's migration files, listed out of order", () => {
  it("are applied by version, not in the order the folder lists them", () => {
    const folder = migrationsFolder({
      [laterFile("next")]: "SELECT 1;\n",
      [laterFile("after_it", 2)]: "SELECT 1;\n",
    });

    expect(migrationsIn(folder).map((file) => file.version)).toEqual([
      ...Array.from({ length: NEWEST }, (_, at) => at + 1),
      laterVersion(1),
      laterVersion(2),
    ]);
  });
});
