import { type A2ATaskPage, type A2ATaskQuery } from "@agboss/core/stores";
import { rowsOf, type Queryable } from "../../connection/query.js";
import { ownerColumnOf, pagePositionOf, pageTokenOf, taskOf, totalOf } from "./a2a-task-rows.js";

/**
 * `list` of `MySqlA2ATaskRepository` (agbossjs/agboss#824): a caller's tasks newest status
 * first (ties by task id, descending, by code point), filtered by context, state and status time, a
 * page after the token's position, and how many the filters match before paging.
 */

/** The filters of `query` as SQL and parameters. */
function filtersOf(query: A2ATaskQuery): { readonly where: string[]; readonly values: unknown[] } {
  const where = ["endpoint = ?", "tenant_id = ?", "owner_id = ?"];
  const values: unknown[] = [query.endpoint, query.tenantId, ownerColumnOf(query.ownerId)];
  if (query.contextId !== undefined) {
    where.push("context_id = ?");
    values.push(query.contextId);
  }
  if (query.state !== undefined) {
    where.push("state = ?");
    values.push(query.state);
  }
  if (query.statusAtAfter !== undefined) {
    where.push("status_at > ?");
    values.push(query.statusAtAfter.getTime());
  }
  return { where, values };
}

/** The page `query` asks for; `InvalidA2APageTokenError` for a token no list gave. */
export async function pageOf(database: Queryable, query: A2ATaskQuery): Promise<A2ATaskPage> {
  const token = query.pageToken ?? "";
  const position = token === "" ? undefined : pagePositionOf(token);
  const { where, values } = filtersOf(query);
  const after = [...where];
  const afterValues = [...values];
  if (position !== undefined) {
    after.push("(status_at < ? OR (status_at = ? AND task_id < ?))");
    const at = position.statusAt.getTime();
    afterValues.push(at, at, position.taskId);
  }
  afterValues.push(query.pageSize + 1);
  const rows = await rowsOf(
    database,
    `SELECT * FROM agboss_a2a_tasks WHERE ${after.join(" AND ")}
     ORDER BY status_at DESC, task_id DESC LIMIT ?`,
    afterValues,
  );
  const [counted] = await rowsOf(
    database,
    `SELECT COUNT(*) AS total FROM agboss_a2a_tasks WHERE ${where.join(" AND ")}`,
    values,
  );
  const tasks = rows.slice(0, query.pageSize).map(taskOf);
  const last = tasks.at(-1);
  return {
    tasks,
    nextPageToken: rows.length > query.pageSize && last !== undefined ? pageTokenOf(last) : "",
    totalSize: totalOf(counted),
  };
}
