import { changesOf, firstRowOf, type Queryable } from "../../connection/query.js";
import { z } from "zod";
import { CheckpointTreeError, type CheckpointTree } from "./checkpoint-keys.js";
import {
  CHECKPOINT_TREE,
  placeValuesOf,
  PUT_CHECKPOINT,
  PUT_REGULAR_WRITE,
  PUT_SPECIAL_WRITE,
  WRITE_EXISTS,
  WRITE_TREE,
  writeKeyOf,
} from "./checkpoint-sql.js";

/**
 * The writes of `MySqlCheckpointSaver`, each in the caller's transaction after the tree's fence row was read
 * `FOR SHARE` (the global lock order: the fence row, then these rows). MySQL has no `RETURNING` and an `ON DUPLICATE
 * KEY UPDATE` counts a matched row alike whoever's it is, so a row of another tree is found by reading the tree of
 * the row the statement just wrote or locked — the transaction holds it, nobody changes it in between.
 */

const TreeRow = z.object({ root_execution_id: z.string() });

/** `ER_DUP_ENTRY`: the key the `INSERT` wrote was written by another transaction first. */
const DUPLICATE_ENTRY = 1062;

/** One dumped value of a pending write. */
export interface DumpedWrite {
  readonly channel: string;
  readonly type: string;
  readonly bytes: Uint8Array;
}

/** Where a pending write goes: the tree and the checkpoint's place. */
export interface WritePlace {
  readonly tree: CheckpointTree;
  readonly threadId: string;
  readonly namespace: string;
  readonly checkpointId: string;
  readonly taskId: string;
}

/** The checkpoint row `put` writes, as its statement takes it. */
export interface PutRow {
  readonly tree: CheckpointTree;
  readonly threadId: string;
  readonly namespace: string;
  readonly checkpointId: string;
  readonly parentId: string | null;
  readonly checkpoint: { readonly type: string; readonly bytes: Uint8Array };
  readonly metadata: { readonly type: string; readonly bytes: Uint8Array };
  readonly step: number;
}

/** Writes the checkpoint under its id, or writes it again; a row of another tree there is refused. */
export async function putCheckpointRow(client: Queryable, row: PutRow): Promise<void> {
  const { tree } = row;
  await changesOf(client, PUT_CHECKPOINT, [
    ...[tree.tenantId, tree.rootExecutionId, row.threadId, row.namespace, row.checkpointId],
    ...[row.parentId, row.checkpoint.type, bufferOf(row.checkpoint.bytes)],
    ...[row.metadata.type, bufferOf(row.metadata.bytes), row.step],
  ]);
  const stored = TreeRow.parse(
    await firstRowOf(client, CHECKPOINT_TREE, [
      ...placeValuesOf(tree.tenantId, row.threadId, row.namespace),
      row.checkpointId,
    ]),
  );
  // the checkpoint stored under this id belongs to another tree: nothing was replaced
  if (stored.root_execution_id !== tree.rootExecutionId)
    throw new CheckpointTreeError("put", "a checkpoint of another tree is stored under this id");
}

/** The bytes the serde dumped, as the driver binds them (a `Buffer`, over the same memory). */
const bufferOf = (bytes: Uint8Array): Buffer =>
  Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);

const isDuplicate = (error: unknown): boolean =>
  error instanceof Error && Reflect.get(error, "errno") === DUPLICATE_ENTRY;

const writeValuesOf = (place: WritePlace, index: number, write: DumpedWrite): unknown[] => [
  ...[place.tree.tenantId, place.tree.rootExecutionId, place.threadId, place.namespace],
  ...[place.checkpointId, place.taskId, index, write.channel, write.type, bufferOf(write.bytes)],
];

const keyOfWrite = (place: WritePlace, index: number): readonly (string | number)[] =>
  writeKeyOf(
    place.tree.tenantId,
    place.threadId,
    place.namespace,
    place.checkpointId,
    place.taskId,
    index,
  );

/**
 * A regular write: kept as first written, locking nothing it leaves alone. The row is read without a lock; only an
 * absent one is inserted, and an insert that met another writer's row (`ER_DUP_ENTRY`) leaves that one, as first
 * written.
 */
export async function putRegularWrite(
  client: Queryable,
  place: WritePlace,
  index: number,
  write: DumpedWrite,
): Promise<void> {
  if ((await firstRowOf(client, WRITE_EXISTS, keyOfWrite(place, index))) !== undefined) return;
  try {
    await changesOf(client, PUT_REGULAR_WRITE, writeValuesOf(place, index, write));
  } catch (error) {
    if (!isDuplicate(error)) throw error;
  }
}

/** A special write: replaces its own row (locked, waiting for its holder); a row of another tree is refused. */
export async function putSpecialWrite(
  client: Queryable,
  place: WritePlace,
  index: number,
  write: DumpedWrite,
): Promise<void> {
  await changesOf(client, PUT_SPECIAL_WRITE, writeValuesOf(place, index, write));
  const stored = TreeRow.parse(await firstRowOf(client, WRITE_TREE, keyOfWrite(place, index)));
  if (stored.root_execution_id !== place.tree.rootExecutionId)
    throw new CheckpointTreeError("putWrites", "a pending write of another tree is stored here");
}
