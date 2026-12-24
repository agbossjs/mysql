import { DataKey, DataKind, type DataMap } from "@agboss/core";
import { describe, expect, it } from "vitest";
import { MYSQL_STORES } from "../../src/index.js";

/**
 * The keys of the MySQL data maps (agbossjs/mysql#3, agbossjs/agboss#1470): the data map contract proves every key is a
 * real column; this proves no key a table carries is left out — a key left out cannot select the rows (an erasure by it,
 * a `describe`, would not reach them), kept collections included.
 */
const maps = MYSQL_STORES.map((store): unknown => Reflect.get(store, "dataMap")).filter(
  (map): map is DataMap => map !== undefined,
);
const collections = maps.flatMap((map) => Object.entries(map.collections));

/** The columns that are a key wherever a table has them, by the key they carry. */
const KEY_COLUMNS: readonly (readonly [string, DataKey])[] = [
  ["tenant_id", DataKey.Tenant],
  ["owner_id", DataKey.Owner],
  ["thread_id", DataKey.Thread],
];

describe("the data maps' keys", () => {
  it("every store of the package declares one", () => {
    expect(maps).toHaveLength(MYSQL_STORES.length);
  });

  it.each(collections)("%s declares every key column it has", (name, collection) => {
    expect(Object.values(collection.keys).every((column) => column in collection.columns)).toBe(
      true,
    );
    for (const [column, key] of KEY_COLUMNS)
      if (column in collection.columns) expect(collection.keys[key]).toBe(column);
    if ("root_execution_id" in collection.columns)
      expect([collection.keys[DataKey.Root], collection.keys[DataKey.Execution]]).toContain(
        "root_execution_id",
      );
    if (!("execution_id" in collection.columns)) return;
    if (name === "agboss_execution_stream_events") {
      // who of the tree published the event: a stream is erased by its tree, thread or owner, as the core's map says
      expect(Object.values(collection.keys)).not.toContain("execution_id");
      expect(collection.keys[DataKey.Root]).toBe("root_execution_id");
      return;
    }
    // a queued root is a tree of its own: its execution id is the tree's root, as the core's map says
    const ownId = name === "agboss_root_execution_queue" ? DataKey.Root : DataKey.Execution;
    expect(collection.keys[ownId]).toBe("execution_id");
  });

  it("a collection that holds no actor says nothing of actor columns", () => {
    const withoutActors = collections.filter(
      ([, collection]) => !Object.values(collection.columns).includes(DataKind.Identity),
    );
    expect(withoutActors.length).toBeGreaterThan(0);
    for (const [, collection] of withoutActors) expect("actorColumns" in collection).toBe(false);
  });
});
