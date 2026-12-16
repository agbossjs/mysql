import {
  ExecutionTreeRepository,
  Injectable,
  type ExecutionTree,
  type ExecutionTreeValue,
} from "@agboss/core";
import { z } from "zod";
import { MySqlConnection } from "../connection/mysql-connection.js";
import { changesOf, firstRowOf, rowsOf } from "../connection/query.js";
import { checkTreeNotErased } from "./cancel-fence.js";
import { jsonOf, valueOfJson } from "./rows.js";
import type { DataMap } from "@agboss/core";
import { EXECUTION_TREE_DATA_MAP } from "./data-maps/record-maps.js";
import { erasingOn } from "./erasure/erase-by-map.js";

/** A stored value as JSON gives it back: what `saveIfAbsentInTree` wrote. */
const TreeValue: z.ZodType<ExecutionTreeValue> = z.lazy(() =>
  z.union([
    z.string(),
    z.number(),
    z.boolean(),
    z.null(),
    z.array(TreeValue),
    z.record(z.string(), TreeValue),
  ]),
);

const ValueRow = z.object({ value: z.string() });

/** MySQL's error number of a duplicate key (`ER_DUP_ENTRY`): the key is already saved. */
const DUPLICATE_ENTRY = 1062;

/**
 * The plain `INSERT`: of two instances saving one key, the second's insert waits for the first's
 * row, then fails with a duplicate key when the first commits (or inserts when it rolled back). Not
 * `INSERT IGNORE`: it would also turn a too-long key into a warning and a cut value.
 */
const INSERT_KEY = `INSERT INTO agboss_execution_tree_keys (tenant_id, root_execution_id, tree_key, value)
  VALUES (?, ?, ?, ?)`;

/**
 * A tree's keys, read without a lock, and one key deleted by the whole primary key (agbossjs/mysql#4): a `DELETE` by
 * `tenant_id = ? AND root_execution_id = ?` locks (and waits for) every row it scans, and it is planned as a scan of
 * the table when the tree's keys outnumber the table's estimate (as a removal that rolled back leaves it): another
 * tree's key another session held was waited for.
 */
const KEYS_OF =
  "SELECT tree_key FROM agboss_execution_tree_keys WHERE tenant_id = ? AND root_execution_id = ?";
const DELETE_KEY =
  "DELETE FROM agboss_execution_tree_keys WHERE tenant_id = ? AND root_execution_id = ? AND tree_key = ?";

const KeyRow = z.object({ tree_key: z.string() });

const isDuplicateEntry = (error: unknown): boolean =>
  Reflect.get(Object(error), "errno") === DUPLICATE_ENTRY;

/**
 * `ExecutionTreeRepository` on MySQL (#265, #482): one row per key of a tree, its value as JSON
 * text. `saveIfAbsentInTree` is one `INSERT` whose duplicate key (`ER_DUP_ENTRY`) is the answer
 * `false`, so of two instances saving one key exactly one gets `true`. Listed in
 * `@Application({ providers })` with a `MySqlDriver` database.
 */
@Injectable({ deps: [MySqlConnection], effect: "writes-db" })
export class MySqlExecutionTreeRepository extends ExecutionTreeRepository {
  /** What the store keeps of a person (agbossjs/agboss#1470, ADR-0037). */
  static readonly dataMap: DataMap = EXECUTION_TREE_DATA_MAP;

  /** Executes the data map's erasure for the scope (agbossjs/agboss#1471, ADR-0037). */
  readonly eraseData = erasingOn(() => this.connection.pool, EXECUTION_TREE_DATA_MAP);

  constructor(private readonly connection: MySqlConnection) {
    super();
  }

  ping(): Promise<void> {
    return this.connection.ping();
  }

  async saveIfAbsentInTree(
    tree: ExecutionTree,
    key: string,
    value: ExecutionTreeValue,
  ): Promise<boolean> {
    // an erased tree refuses the write, read in the write's own transaction (agbossjs/agboss#1471, decision 25)
    return this.connection.pool.inTransaction(async (client) => {
      await checkTreeNotErased(client, tree, "saveInTree");
      try {
        await changesOf(client, INSERT_KEY, [
          tree.tenantId,
          tree.rootExecutionId,
          key,
          jsonOf(value),
        ]);
        return true;
      } catch (error) {
        if (isDuplicateEntry(error)) return false;
        throw error;
      }
    });
  }

  async findByIdInTree(tree: ExecutionTree, key: string): Promise<ExecutionTreeValue | undefined> {
    const row = await firstRowOf(
      this.connection.pool,
      `SELECT value FROM agboss_execution_tree_keys
       WHERE tenant_id = ? AND root_execution_id = ? AND tree_key = ?`,
      [tree.tenantId, tree.rootExecutionId, key],
    );
    if (row === undefined) return undefined;
    const text = ValueRow.parse(row).value;
    return TreeValue.parse(valueOfJson("execution tree key", text, { key, ...tree }));
  }

  /** The tree's keys read without a lock, then each deleted by its whole primary key, in one transaction. */
  deleteAllInTree(tree: ExecutionTree): Promise<void> {
    const of = [tree.tenantId, tree.rootExecutionId];
    return this.connection.pool.inTransaction(async (client) => {
      for (const row of await rowsOf(client, KEYS_OF, of))
        await changesOf(client, DELETE_KEY, [...of, KeyRow.parse(row).tree_key]);
    });
  }
}
