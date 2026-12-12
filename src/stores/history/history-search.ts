import type { ExecutionHistorySearch } from "@agboss/core/stores";
import { historyLimitOf, historyPositionOf } from "@agboss/core/stores";
import type { Parameters } from "../../connection/query.js";

/**
 * The `WHERE` of a history search (agbossjs/agboss#1030) over the columns and indexes of
 * `agboss_execution_history`, and the keyset past a cursor — `(started_at, tenant_id, execution_id)`
 * as a row comparison over code-point ordered (`utf8mb4_0900_bin`) columns, the order of the core's
 * contract. Only the filters a search names are in the statement, so each reads its own index.
 */
export interface SearchStatement {
  readonly sql: string;
  readonly parameters: Parameters;
  /** The page size asked (the statement reads one more to know whether a next page exists). */
  readonly limit: number;
}

/** No status asked for: no row matches. */
const NO_STATUS = "1 = 0";

/** The route is found by its hash (the index) and compared whole (a hash is no proof). */
const ROUTE = "route_hash = UNHEX(SHA2(?, 256)) AND route = ?";

/** The keyset's row comparison: strictly after the cursor's position. */
const AFTER_CURSOR = "(started_at, tenant_id, execution_id) > (?, ?, ?)";

/** What a search adds to the `WHERE`: its clauses and the values they bind, in order. */
interface Filters {
  readonly clauses: string[];
  readonly values: unknown[];
}

/** The filters on a column: tenant, workflow, route signature, status. */
function columnFiltersOf(search: ExecutionHistorySearch, into: Filters): void {
  const add = (clause: string, ...bound: unknown[]): void => {
    into.clauses.push(clause);
    into.values.push(...bound);
  };
  if (search.tenantId !== undefined) add("tenant_id = ?", search.tenantId);
  if (search.workflow !== undefined) add("workflow = ?", search.workflow);
  if (search.routeSignature !== undefined) add(ROUTE, search.routeSignature, search.routeSignature);
  if (search.status !== undefined) {
    const statuses = [...search.status];
    add(
      statuses.length === 0 ? NO_STATUS : `status IN (${statuses.map(() => "?").join(", ")})`,
      ...statuses,
    );
  }
}

/** The filters on the counts of feedback and anomaly marks. */
function countFiltersOf(search: ExecutionHistorySearch, into: Filters): void {
  if (search.hasFeedback !== undefined)
    into.clauses.push(search.hasFeedback ? "feedback_count > 0" : "feedback_count = 0");
  if (search.hasAnomaly !== undefined)
    into.clauses.push(search.hasAnomaly ? "anomaly_count > 0" : "anomaly_count = 0");
}

/** The statement of a search. A cursor no page gave, or a bad limit, is a `RangeError`. */
export function searchStatementOf(search: ExecutionHistorySearch): SearchStatement {
  const limit = historyLimitOf(search);
  const filters: Filters = {
    clauses: ["started_at >= ?", "started_at < ?"],
    values: [search.from.getTime(), search.to.getTime()],
  };
  columnFiltersOf(search, filters);
  countFiltersOf(search, filters);
  if (search.cursor !== undefined) {
    const after = historyPositionOf(search.cursor);
    filters.clauses.push(AFTER_CURSOR);
    filters.values.push(after.startedMilliseconds, after.tenantId, after.executionId);
  }
  filters.values.push(limit + 1);
  return {
    sql: `SELECT record FROM agboss_execution_history WHERE ${filters.clauses.join(" AND ")}
      ORDER BY started_at, tenant_id, execution_id LIMIT ?`,
    parameters: filters.values,
    limit,
  };
}
