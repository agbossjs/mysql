import {
  DEFAULT_TENANT_ID,
  rootExecutionIdOf,
  type CheckpointListOptions,
  type CheckpointTuple,
  type RunnableConfig,
} from "@agboss/core/stores";
import { z } from "zod";
import { rowsOf, type Queryable } from "../../connection/query.js";

/**
 * Where a checkpoint is (agbossjs/agboss#1471, decision 61): the keys a saver call reads from its config, the tree it
 * belongs to and the config a stored checkpoint is named by. The rules are the core SQLite saver's, made stricter where
 * a wrong tree would be checked against the erasure fence (agbossjs/agboss#1471): an empty or non-text `tenant_id` fails the
 * call; a read names the config's tenant, else the default one; a write takes its tree from the config, else from the
 * rows its thread already stores, and a thread whose rows sit under more than one tenant is never guessed.
 */

const Configurable = z.object({
  tenant_id: z.string().min(1).optional(),
  root_execution_id: z.string().min(1).optional(),
  thread_id: z.string().min(1).optional(),
  checkpoint_ns: z.string().optional(),
  checkpoint_id: z.string().min(1).optional(),
});

/** What a config names of a checkpoint; the tenant and the root only when it names them. */
export interface CheckpointKey {
  readonly tenantId: string | undefined;
  readonly rootId: string | undefined;
  readonly threadId: string;
  readonly namespace: string;
  /** The checkpoint id (absent = the latest, or for a `put` the parent). */
  readonly checkpointId: string | undefined;
}

/** The key a config names; a missing `thread_id` fails, naming the field. */
export function keyOf(config: RunnableConfig, operation: string): CheckpointKey {
  const configurable = Configurable.parse(config.configurable ?? {});
  if (configurable.thread_id === undefined) {
    throw new Error(
      `MySqlCheckpointSaver.${operation}: the config has no configurable.thread_id — every checkpoint belongs to a thread`,
    );
  }
  return {
    tenantId: configurable.tenant_id,
    rootId: configurable.root_execution_id,
    threadId: configurable.thread_id,
    namespace: configurable.checkpoint_ns ?? "",
    checkpointId: configurable.checkpoint_id,
  };
}

/** The tree a row belongs to. */
export interface CheckpointTree {
  readonly tenantId: string;
  readonly rootExecutionId: string;
}

/** The tenant a config names for a read that needs no thread (`list`, `latestByStep`): its own, else the default one; an empty or non-text one fails. */
export const tenantOfConfig = (config: RunnableConfig): string =>
  Configurable.parse(config.configurable ?? {}).tenant_id ?? DEFAULT_TENANT_ID;

/** What refuses a write whose tree is not known for certain: no text of a config in it. */
export class CheckpointTreeError extends Error {
  constructor(operation: string, problem: string) {
    super(`MySqlCheckpointSaver.${operation}: ${problem}`);
  }
}

/** The thread's text is found by its stored hash, the text compared too (a hash alone is no key). */
const THREAD = "thread_hash = UNHEX(SHA2(?, 256)) AND thread_id = ?";
const STORED_TREES = `SELECT DISTINCT tenant_id, root_execution_id FROM agboss_checkpoints WHERE ${THREAD} LIMIT 2`;
const STORED_TREES_OF_TENANT = `SELECT DISTINCT tenant_id, root_execution_id FROM agboss_checkpoints
  WHERE ${THREAD} AND tenant_id = ? LIMIT 2`;

const StoredTree = z.object({ tenant_id: z.string(), root_execution_id: z.string() });

/** The tenant a read looks in: the config's, else the default one. */
export const tenantOf = (key: Pick<CheckpointKey, "tenantId">): string =>
  key.tenantId ?? DEFAULT_TENANT_ID;

/**
 * The tree of a write: what the config names; else what the thread's rows already store (the config `put` answers
 * carries both when the caller's did, and one from `getTuple` carries both); else — the thread's first `put` only — the
 * default tenant and the root the core derives from the thread id (the core's contract writes with no root). A thread
 * whose rows sit under several tenants, a stored tree the config contradicts and a write of pending writes with no tree
 * to take are refused: the erasure fence is then never read for a guessed tree. Read in the write's transaction, before
 * the fence.
 */
export async function treeOf(
  database: Queryable,
  key: CheckpointKey,
  write: { readonly operation: string; readonly isFirstWrite: boolean },
): Promise<CheckpointTree> {
  if (key.tenantId !== undefined && key.rootId !== undefined)
    return { tenantId: key.tenantId, rootExecutionId: key.rootId };
  const stored = await storedTreesOf(database, key);
  if (stored.length > 1)
    throw new CheckpointTreeError(
      write.operation,
      "the thread has checkpoints under more than one tenant: name the tenant",
    );
  const [found] = stored;
  if (found === undefined) {
    if (!write.isFirstWrite)
      throw new CheckpointTreeError(
        write.operation,
        "the config names no tenant and root and the thread has none stored",
      );
    return {
      tenantId: tenantOf(key),
      rootExecutionId: key.rootId ?? rootExecutionIdOf({ thread_id: key.threadId }) ?? key.threadId,
    };
  }
  if (key.rootId !== undefined && key.rootId !== found.root_execution_id)
    throw new CheckpointTreeError(
      write.operation,
      "the thread belongs to another tree than the config's root",
    );
  return { tenantId: found.tenant_id, rootExecutionId: found.root_execution_id };
}

/** The distinct trees the thread's rows carry (two at most: one is the answer, two are ambiguous), in the tenant a config names. */
async function storedTreesOf(
  database: Queryable,
  key: CheckpointKey,
): Promise<readonly z.infer<typeof StoredTree>[]> {
  const rows = await rowsOf(
    database,
    key.tenantId === undefined ? STORED_TREES : STORED_TREES_OF_TENANT,
    key.tenantId === undefined
      ? [key.threadId, key.threadId]
      : [key.threadId, key.threadId, key.tenantId],
  );
  return rows.map((row) => StoredTree.parse(row));
}

/** The config that names one stored checkpoint; a tenant or root the caller named stays in it, for the call that follows. */
export const configOf = (
  key: Pick<CheckpointKey, "tenantId" | "rootId" | "threadId" | "namespace">,
  checkpointId: string,
): RunnableConfig => ({
  configurable: {
    thread_id: key.threadId,
    checkpoint_ns: key.namespace,
    checkpoint_id: checkpointId,
    ...(key.tenantId === undefined ? {} : { tenant_id: key.tenantId }),
    ...(key.rootId === undefined ? {} : { root_execution_id: key.rootId }),
  },
});

/** The filter of `list(config, { before })`: a thread (or every thread), a namespace, an id, and the ids before one. */
export interface ListFilter {
  readonly threadId: string | undefined;
  readonly namespace: string | undefined;
  readonly checkpointId: string | undefined;
  readonly before: string | undefined;
}

export function listFilterOf(config: RunnableConfig, options: CheckpointListOptions): ListFilter {
  const filter = Configurable.parse(config.configurable ?? {});
  const before =
    options.before === undefined
      ? undefined
      : Configurable.parse(options.before.configurable ?? {});
  return {
    threadId: filter.thread_id,
    namespace: filter.checkpoint_ns,
    checkpointId: filter.checkpoint_id,
    before: before?.checkpoint_id,
  };
}

/** Whether a checkpoint's metadata has every field `list`'s `filter` asks for. */
export const matchesMetadata = (
  tuple: CheckpointTuple,
  options: CheckpointListOptions,
): boolean => {
  const metadata: Readonly<Record<string, unknown>> = tuple.metadata ?? {};
  return Object.entries(options.filter ?? {}).every(([key, value]) => metadata[key] === value);
};

/**
 * Special channels (errors, scheduled, interrupts, resumes) get fixed negative indexes: LangGraph's map, as the core's
 * SQLite saver restates it (agbossjs/agboss#1553: no `@langchain/*` import outside `@agboss/core/stores`).
 */
const SPECIAL_WRITE_INDEXES: Readonly<Record<string, number>> = {
  __error__: -1,
  __scheduled__: -2,
  __interrupt__: -3,
  __resume__: -4,
};

/** The index of the `position`-th write of a task to `channel` (special channels: LangGraph's map, negative). */
export const writeIndexOf = (channel: string, position: number): number =>
  SPECIAL_WRITE_INDEXES[channel] ?? position;
