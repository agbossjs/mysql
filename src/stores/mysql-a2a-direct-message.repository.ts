import { Injectable, type StoreDescriptor } from "@agboss/core";
import {
  DIRECT_MESSAGE_CLAIM,
  A2ADirectMessageRepository,
  A2ADirectMessageState,
  type A2ADirectMessageAttempt,
  type A2ADirectMessageKey,
  type A2ADirectMessageRecord,
  type A2ADirectMessageReply,
  type A2ADirectMessageSave,
  type NewA2ADirectMessage,
} from "@agboss/core/stores";
import { MySqlConnection } from "../connection/mysql-connection.js";
import { changesOf, rowsOf } from "../connection/query.js";
import { assertNotBlocked } from "./erasure/erasure-claim.js";
import { underClaimLock } from "./erasure/erasure-locks.js";
import { MESSAGE_KEY, messageKeyOf } from "./a2a-tasks/a2a-task-rows.js";
import { checkedLimit, directMessageOf } from "./a2a-direct-messages/a2a-direct-message-rows.js";
import {
  directMessageAt,
  freedClaims,
  inKeys,
  savedDirectOnce,
} from "./a2a-direct-messages/a2a-direct-message-statements.js";
import { jsonOf } from "./rows.js";
import type { DataMap } from "@agboss/core";
import { A2A_DIRECT_MESSAGE_DATA_MAP } from "./data-maps/service-maps.js";
import { erasingOn } from "./erasure/erase-by-map.js";

/** How often a save whose conflicting row vanished before it was read tries again. */
const SAVE_ATTEMPTS = 2;

/** A message as `saveIfAbsent` keeps it: `InFlight`, its first attempt. */
const savedOf = (message: NewA2ADirectMessage): A2ADirectMessageRecord => ({
  endpoint: message.endpoint,
  tenantId: message.tenantId,
  ownerId: message.ownerId,
  messageId: message.messageId,
  requestHash: message.requestHash,
  skill: message.skill,
  contextId: message.contextId,
  state: A2ADirectMessageState.InFlight,
  attemptId: message.attemptId,
  startedAt: message.startedAt,
  expiresAt: message.expiresAt,
  callsModel: message.callsModel,
  createdAt: message.createdAt,
  ...(message.callerPeer === undefined ? {} : { callerPeer: message.callerPeer }),
  ...(message.meshBodyHash === undefined ? {} : { meshBodyHash: message.meshBodyHash }),
});

/** The message's row while `InFlight` under the attempt: the state, then the attempt. */
const IN_FLIGHT_UNDER = `${MESSAGE_KEY} AND state = ? AND attempt_id = ?`;

const READ_ROW = `SELECT * FROM agboss_a2a_direct_messages WHERE ${MESSAGE_KEY}`;

/**
 * `A2ADirectMessageRepository` on MySQL (agbossjs/agboss#860): the direct replies an application
 * serves, shared by every instance on the database — a message resent to any pod gets the reply
 * its first run made. A row per message in `agboss_a2a_direct_messages`, its id claimed in the A2A
 * task store's `agboss_a2a_messages` (a claim of no task, `task_id` `''`) in the same transaction:
 * both reply modes insert into that table's primary key, so a task message and a direct message of
 * one id are never both kept.
 *
 * - `saveIfAbsent` is one transaction at `READ COMMITTED`: the claim's plain `INSERT` first — of two
 *   pods accepting one message the second's insert waits for the first's claim — else the claim
 *   kept, read `FOR SHARE`; then the row kept, a claim of another message (`Taken`), or the row's
 *   insert.
 * - `completeIfInFlight`, `retakeIfExpired` and `deleteIfInFlight` are one compare-and-set
 *   `UPDATE` / `DELETE` each (`WHERE state = 'in-flight' AND attempt_id = ?`, and `expires_at <= now`
 *   for a retake), the row read back in the transaction that holds its lock: of two writers exactly
 *   one changes the row; a completed reply never changes.
 * - `deleteExpired` is one transaction: the oldest completed rows before the cutoff — never one in
 *   flight, a live attempt's (agbossjs/agboss#860 D2) — locked, deleted, then the claims left
 *   without a row, locked `FOR UPDATE` before they are deleted.
 *
 * Times are the caller's (the application's `Clock`), as epoch ms parameters. Listed in
 * `@Application({ providers })` beside `MySqlA2ATaskRepository`, with a `MySqlDriver` database.
 */
@Injectable({ deps: [MySqlConnection], effect: "writes-db" })
export class MySqlA2ADirectMessageRepository extends A2ADirectMessageRepository {
  /** What the store keeps of a person (agbossjs/agboss#1470, ADR-0037). */
  static readonly dataMap: DataMap = A2A_DIRECT_MESSAGE_DATA_MAP;

  /** Executes the data map's erasure for the scope (agbossjs/agboss#1471, ADR-0037). */
  readonly eraseData = erasingOn(() => this.connection.pool, A2A_DIRECT_MESSAGE_DATA_MAP);

  static override readonly store: StoreDescriptor = { backend: "mysql" };

  constructor(private readonly connection: MySqlConnection) {
    super();
  }

  ping(): Promise<void> {
    return this.connection.ping();
  }

  saveIfAbsent(message: NewA2ADirectMessage): Promise<A2ADirectMessageSave> {
    const saved = savedOf(message);
    return underClaimLock(this.connection.pool, message.tenantId, async (client) => {
      await assertNotBlocked(client, {
        tenantId: message.tenantId,
        ownerId: message.ownerId,
        threadId: message.contextId,
      });
      for (let attempt = 1; attempt <= SAVE_ATTEMPTS; attempt += 1) {
        const answer = await savedDirectOnce(client, message, saved);
        if (answer !== undefined) return answer;
      }
      throw new Error(
        "a direct A2A message's rows conflicted, then were gone, twice: nothing is saved",
      );
    });
  }

  findByKey(key: A2ADirectMessageKey): Promise<A2ADirectMessageRecord | undefined> {
    return directMessageAt(this.connection.pool, key);
  }

  completeIfInFlight(
    key: A2ADirectMessageKey,
    attemptId: string,
    reply: A2ADirectMessageReply,
    completedAt: Date,
  ): Promise<A2ADirectMessageRecord | undefined> {
    return this.#changed(
      key,
      `UPDATE agboss_a2a_direct_messages SET state = ?, reply = ?, completed_at = ?
       WHERE ${IN_FLIGHT_UNDER}`,
      [
        A2ADirectMessageState.Completed,
        jsonOf(reply),
        completedAt.getTime(),
        ...messageKeyOf(key),
        A2ADirectMessageState.InFlight,
        attemptId,
      ],
    );
  }

  retakeIfExpired(
    key: A2ADirectMessageKey,
    expiredAttemptId: string,
    next: A2ADirectMessageAttempt,
    now: Date,
  ): Promise<A2ADirectMessageRecord | undefined> {
    const startedAt = next.startedAt.getTime();
    return this.#changed(
      key,
      // accepted anew (agbossjs/agboss#860 D2): its retention counts from the takeover
      `UPDATE agboss_a2a_direct_messages
       SET attempt_id = ?, started_at = ?, expires_at = ?, created_at = ?
       WHERE ${IN_FLIGHT_UNDER} AND expires_at <= ?`,
      [
        next.attemptId,
        startedAt,
        next.expiresAt.getTime(),
        startedAt,
        ...messageKeyOf(key),
        A2ADirectMessageState.InFlight,
        expiredAttemptId,
        now.getTime(),
      ],
    );
  }

  /** One compare-and-set `UPDATE`, its row read back under the lock the update holds. */
  #changed(
    key: A2ADirectMessageKey,
    update: string,
    parameters: readonly unknown[],
  ): Promise<A2ADirectMessageRecord | undefined> {
    return this.connection.pool.inTransaction(async (client) => {
      if ((await changesOf(client, update, parameters)) === 0) return undefined;
      const [row] = await rowsOf(client, READ_ROW, messageKeyOf(key));
      return row === undefined ? undefined : directMessageOf(row);
    });
  }

  async deleteIfInFlight(key: A2ADirectMessageKey, attemptId: string): Promise<boolean> {
    const removed = await changesOf(
      this.connection.pool,
      `DELETE FROM agboss_a2a_direct_messages WHERE ${IN_FLIGHT_UNDER}`,
      [...messageKeyOf(key), A2ADirectMessageState.InFlight, attemptId],
    );
    return removed === 1;
  }

  async findAllInFlightByExpiresAtBefore(
    now: Date,
    limit: number,
  ): Promise<readonly A2ADirectMessageRecord[]> {
    const rows = await rowsOf(
      this.connection.pool,
      `SELECT * FROM agboss_a2a_direct_messages WHERE state = ? AND expires_at <= ?
       ORDER BY expires_at, tenant_id, owner_id, message_id LIMIT ?`,
      [A2ADirectMessageState.InFlight, now.getTime(), checkedLimit(limit)],
    );
    return rows.map(directMessageOf);
  }

  /**
   * Per endpoint, in one transaction: at most `limit` completed messages whose reply was kept before
   * the endpoint's cutoff — never one in flight —, the oldest first, with their ids' claims, then
   * at most `limit` claims more left by messages of the endpoint removed before. How many
   * messages went.
   */
  async deleteExpired(
    cutoffsByEndpoint: ReadonlyMap<string, Date>,
    limit: number,
  ): Promise<number> {
    const page = checkedLimit(limit);
    return this.connection.pool.inLongTransaction(async (client) => {
      let removed = 0;
      for (const [endpoint, cutoff] of cutoffsByEndpoint) {
        const rows = await rowsOf(
          client,
          `SELECT * FROM agboss_a2a_direct_messages
           WHERE endpoint = ? AND state = ? AND completed_at < ?
           ORDER BY completed_at, tenant_id, owner_id, message_id LIMIT ? FOR UPDATE`,
          [endpoint, A2ADirectMessageState.Completed, cutoff.getTime(), page],
        );
        const gone = rows.map(directMessageOf);
        if (gone.length > 0) {
          const keys = inKeys(gone.map(messageKeyOf));
          await changesOf(
            client,
            `DELETE FROM agboss_a2a_direct_messages WHERE ${keys.sql}`,
            keys.values,
          );
          await changesOf(
            client,
            `DELETE FROM agboss_a2a_messages WHERE ${keys.sql} AND task_id = ? AND NOT EXISTS (
               SELECT 1 FROM agboss_a2a_direct_messages d WHERE d.tenant_id = agboss_a2a_messages.tenant_id
                 AND d.owner_id = agboss_a2a_messages.owner_id
                 AND d.message_id = agboss_a2a_messages.message_id)`,
            [...keys.values, DIRECT_MESSAGE_CLAIM],
          );
        }
        await freedClaims(client, endpoint, cutoff, page);
        removed += gone.length;
      }
      return removed;
    });
  }
}
