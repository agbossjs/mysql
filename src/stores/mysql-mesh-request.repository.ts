import {
  Injectable,
  MeshRequestRepository,
  type MeshRequestKey,
  type MeshRequestRecord,
} from "@agboss/core";
import { MySqlConnection } from "../connection/mysql-connection.js";
import { changesOf, firstRowOf } from "../connection/query.js";
import { COLUMNS, KEY, keyOf, recordOf } from "./mesh-requests/mesh-request-rows.js";
import { assertNotBlocked } from "./erasure/erasure-claim.js";
import { underClaimLock } from "./erasure/erasure-locks.js";
import { removedExpiredRequests } from "./mesh-requests/mesh-request-retention.js";
import { savedIfAbsent } from "./mesh-requests/mesh-request-save.js";
import { jsonOf } from "./rows.js";
import type { DataMap } from "@agboss/core";
import { MESH_REQUEST_DATA_MAP } from "./data-maps/service-maps.js";
import { erasingOn } from "./erasure/erase-by-map.js";

/** Only the attempt that holds an unanswered request renews or answers it: a trailing guard of its own. */
const OWN_ATTEMPT = "AND attempt_id = ?";
const UNANSWERED = "AND response IS NULL";

/**
 * `MeshRequestRepository` on MySQL (agbossjs/agboss#483, #398): one row per trusted mesh
 * request, by the receiver's tenant, the peer and the caller's idempotency key (found by its
 * SHA-256) — its tool, the hash of its arguments, its lease (`attempt_id`, `locked_until`) and its
 * answer as JSON text. `saveIfAbsent` is one transaction at `READ COMMITTED` (see
 * `mesh-requests/mesh-request-save.ts`): of two instances admitting one key — a request retried
 * against another pod — exactly one inserts it, or takes it over when its unanswered lease lapsed
 * (the same tool and arguments only), and runs it; the other is refused. Only the attempt that
 * holds a request renews it, answers it or forgets it: each is one statement conditional on the
 * owner token, so a stale attempt never overwrites the answer of the one that took over. The
 * retention sweep removes what expired and was answered or lapsed. Listed in
 * `@Application({ providers })` with a `MySqlDriver` database.
 */
@Injectable({ deps: [MySqlConnection], effect: "writes-db" })
export class MySqlMeshRequestRepository extends MeshRequestRepository {
  /** What the store keeps of a person (agbossjs/agboss#1470, ADR-0037). */
  static readonly dataMap: DataMap = MESH_REQUEST_DATA_MAP;

  /** Executes the data map's erasure for the scope (agbossjs/agboss#1471, ADR-0037). */
  readonly eraseData = erasingOn(() => this.connection.pool, MESH_REQUEST_DATA_MAP);

  constructor(private readonly connection: MySqlConnection) {
    super();
  }

  ping(): Promise<void> {
    return this.connection.ping();
  }

  saveIfAbsent(record: MeshRequestRecord): Promise<boolean> {
    // the tenant's erasure block is read in the write's own transaction (agbossjs/agboss#1471, D25)
    return savedIfAbsent(
      (work) =>
        underClaimLock(this.connection.pool, record.tenantId, async (client) => {
          await assertNotBlocked(client, { tenantId: record.tenantId });
          return work(client);
        }),
      record,
    );
  }

  async findByKey(key: MeshRequestKey): Promise<MeshRequestRecord | undefined> {
    const row = await firstRowOf(
      this.connection.pool,
      `SELECT ${COLUMNS} FROM agboss_mesh_requests WHERE ${KEY}`,
      keyOf(key),
    );
    return row === undefined ? undefined : recordOf(row);
  }

  async renewLease(key: MeshRequestKey, attemptId: string, lockedUntil: string): Promise<boolean> {
    const renewed = await changesOf(
      this.connection.pool,
      `UPDATE agboss_mesh_requests SET locked_until = ?
       WHERE ${KEY} ${OWN_ATTEMPT} ${UNANSWERED}`,
      [Date.parse(lockedUntil), ...keyOf(key), attemptId],
    );
    return renewed === 1;
  }

  async saveResponse(key: MeshRequestKey, attemptId: string, response: unknown): Promise<boolean> {
    const saved = await changesOf(
      this.connection.pool,
      `UPDATE agboss_mesh_requests SET response = ?
       WHERE ${KEY} ${OWN_ATTEMPT} ${UNANSWERED}`,
      [jsonOf(response), ...keyOf(key), attemptId],
    );
    return saved === 1;
  }

  async deleteByKey(key: MeshRequestKey, attemptId: string): Promise<boolean> {
    const deleted = await changesOf(
      this.connection.pool,
      `DELETE FROM agboss_mesh_requests WHERE ${KEY} ${OWN_ATTEMPT}`,
      [...keyOf(key), attemptId],
    );
    return deleted === 1;
  }

  /** Removes every request that expired at or before `now` and is answered or whose lease lapsed; how many went. */
  deleteExpired(now: Date): Promise<number> {
    // each request by its key, its condition read again on the locked row (`mesh-request-retention.ts`, agbossjs/mysql#4)
    return this.connection.pool.inLongTransaction((client) =>
      removedExpiredRequests(client, now.getTime()),
    );
  }
}
