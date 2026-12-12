import type {
  BaseCheckpointSaver,
  Checkpoint,
  CheckpointMetadata,
  CheckpointTuple,
} from "@langchain/langgraph-checkpoint";
import { z } from "zod";
import { rowsOf, type Queryable } from "../../connection/query.js";
import { configOf } from "./checkpoint-keys.js";
import { placeValuesOf, WRITES_OF } from "./checkpoint-sql.js";

/**
 * The rows of `MySqlCheckpointSaver` read back (agbossjs/agboss#1471, decision 61): every row parsed with zod, the
 * values loaded by the saver's serde with their stored type.
 */

const Bytes = z.instanceof(Uint8Array);

const CheckpointRow = z.object({
  tenant_id: z.string(),
  root_execution_id: z.string(),
  thread_id: z.string(),
  checkpoint_ns: z.string(),
  checkpoint_id: z.string(),
  parent_checkpoint_id: z.string().nullable(),
  checkpoint_type: z.string(),
  checkpoint: Bytes,
  metadata_type: z.string(),
  metadata: Bytes,
});
type CheckpointRow = z.infer<typeof CheckpointRow>;

const WriteRow = z.object({
  task_id: z.string(),
  channel: z.string(),
  value_type: z.string(),
  value: Bytes,
});

type PendingWrites = NonNullable<CheckpointTuple["pendingWrites"]>;

export const checkpointRowOf = (row: unknown): CheckpointRow => CheckpointRow.parse(row);

const LoadedCheckpoint = z.looseObject({
  v: z.number(),
  id: z.string(),
  ts: z.string(),
  channel_values: z.record(z.string(), z.unknown()),
  channel_versions: z.record(z.string(), z.union([z.number(), z.string()])),
  versions_seen: z.record(z.string(), z.record(z.string(), z.union([z.number(), z.string()]))),
});

const isCheckpoint = (value: unknown): value is Checkpoint =>
  LoadedCheckpoint.safeParse(value).success;

/** A loaded checkpoint, checked: what `put` dumped. */
function checkpointOf(loaded: unknown): Checkpoint {
  if (!isCheckpoint(loaded))
    throw new Error("MySqlCheckpointSaver: a stored checkpoint is not readable");
  return loaded;
}

const isMetadata = (value: unknown): value is CheckpointMetadata =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Loaded metadata, checked: an object. */
function metadataOf(loaded: unknown): CheckpointMetadata {
  if (!isMetadata(loaded)) throw new Error("MySqlCheckpointSaver: stored metadata is not readable");
  return loaded;
}

/** A checkpoint's pending writes, read after its row. */
async function pendingWritesOf(
  database: Queryable,
  serde: BaseCheckpointSaver["serde"],
  row: CheckpointRow,
): Promise<PendingWrites> {
  const found = await rowsOf(database, WRITES_OF, [
    ...placeValuesOf(row.tenant_id, row.thread_id, row.checkpoint_ns),
    row.checkpoint_id,
  ]);
  return Promise.all(
    found.map(async (stored): Promise<PendingWrites[number]> => {
      const write = WriteRow.parse(stored);
      return [write.task_id, write.channel, await serde.loadsTyped(write.value_type, write.value)];
    }),
  );
}

/** The tuple of a stored row: the checkpoint and metadata the serde loads, the writes read with them. */
export async function tupleOf(
  database: Queryable,
  serde: BaseCheckpointSaver["serde"],
  row: CheckpointRow,
): Promise<CheckpointTuple> {
  const here = {
    tenantId: row.tenant_id,
    rootId: row.root_execution_id,
    threadId: row.thread_id,
    namespace: row.checkpoint_ns,
  };
  const tuple: CheckpointTuple = {
    config: configOf(here, row.checkpoint_id),
    checkpoint: checkpointOf(await serde.loadsTyped(row.checkpoint_type, row.checkpoint)),
    metadata: metadataOf(await serde.loadsTyped(row.metadata_type, row.metadata)),
    pendingWrites: await pendingWritesOf(database, serde, row),
  };
  return row.parent_checkpoint_id === null
    ? tuple
    : { ...tuple, parentConfig: configOf(here, row.parent_checkpoint_id) };
}
