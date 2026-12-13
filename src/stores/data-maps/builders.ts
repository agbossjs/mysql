import { DataKey, DataKind, ErasureAction, type DataMapCollection } from "@agboss/core";

/**
 * The shorthand of the data maps (agbossjs/agboss#1470, ADR-0037): the kinds, actions and keys, and a collection whose
 * columns are read from lists by kind. (The core writes its own maps the same way; its builders are not on the store SPI.)
 */
export const { Payload, Identity, Amount, None } = DataKind;
export const { Delete, PayloadTombstone, ClearField, Keep } = ErasureAction;
export const { Tenant, Owner, Thread, Root, Execution } = DataKey;

/** The columns of a collection by kind: `{ [None]: "a, b" }`. */
function columnsOf(
  byKind: Readonly<Partial<Record<DataKind, string>>>,
): Readonly<Record<string, DataKind>> {
  const columns: Record<string, DataKind> = {};
  for (const kind of Object.values(DataKind))
    for (const name of (byKind[kind] ?? "").split(",").map((text) => text.trim()))
      if (name !== "") columns[name] = kind;
  return columns;
}

/** One collection: its action, the column of each key, its columns by kind, and where an actor sits. */
export const collection = (
  erasure: ErasureAction,
  keys: DataMapCollection["keys"],
  byKind: Readonly<Partial<Record<DataKind, string>>>,
  actorColumns?: readonly string[],
): DataMapCollection => ({
  erasure,
  keys,
  columns: columnsOf(byKind),
  ...(actorColumns === undefined ? {} : { actorColumns }),
});
