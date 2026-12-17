import { z } from "zod";
import type { MySqlPool } from "../../connection/pool.js";
import { changesOf, rowsOf } from "../../connection/query.js";

/**
 * `deleteAllByTenantIdAndRootExecutionId` (agbossjs/mysql#4): a tree's children read without a lock, then each deleted
 * by its whole primary key, in one transaction. A `DELETE` locks (and waits for) every row it scans, and by
 * `tenant_id = ? AND root_execution_id = ?` it was answered by a walk of the tenant's whole primary key once the tree's
 * children are a large share of the tenant's: another tree's child another instance was claiming was waited for.
 */
const CHILDREN_OF =
  "SELECT execution_id FROM agboss_child_execution_queue WHERE tenant_id = ? AND root_execution_id = ?";

const DELETE_CHILD =
  "DELETE FROM agboss_child_execution_queue WHERE tenant_id = ? AND execution_id = ? AND root_execution_id = ?";

const ChildRow = z.object({ execution_id: z.string() });

export const deletedChildrenOf = (
  pool: MySqlPool,
  tenantId: string,
  rootExecutionId: string,
): Promise<void> =>
  pool.inTransaction(async (client) => {
    for (const row of await rowsOf(client, CHILDREN_OF, [tenantId, rootExecutionId]))
      await changesOf(client, DELETE_CHILD, [
        tenantId,
        ChildRow.parse(row).execution_id,
        rootExecutionId,
      ]);
  });
