import {
  A2ATaskRepository,
  A2ATaskSaveStatus,
  type A2AMessageKey,
  type A2AMessageRecord,
  type A2ATaskKey,
  type A2ATaskPage,
  type A2ATaskQuery,
  type A2ATaskRecord,
  type A2ATaskSave,
  type A2ATaskStatus,
  type NewA2ATask,
} from "@agboss/core/stores";
import { Injectable, type StoreDescriptor } from "@agboss/core";
import { MySqlConnection } from "../connection/mysql-connection.js";
import { changesOf, firstRowOf } from "../connection/query.js";
import { assertNotBlocked } from "./erasure/erasure-claim.js";
import { underClaimLock } from "./erasure/erasure-locks.js";
import { pageOf } from "./a2a-tasks/a2a-task-pages.js";
import { MESSAGE_KEY, messageKeyOf, TERMINAL_STATES, taskOf } from "./a2a-tasks/a2a-task-rows.js";
import {
  insertedTask,
  messageAt,
  savedOrKept,
  sweptOrphanMessagesBefore,
  taskAt,
  taskFieldsOf,
} from "./a2a-tasks/a2a-task-statements.js";
import { jsonOf } from "./rows.js";
import type { DataMap } from "@agboss/core";
import { A2A_TASK_DATA_MAP } from "./data-maps/service-maps.js";
import { erasingOn } from "./erasure/erase-by-map.js";

/** `(?, ?, …)` for the terminal states: a finished task is never written over, and only it is swept. */
const TERMINAL_LIST = `(${TERMINAL_STATES.map(() => "?").join(", ")})`;

/** The trailing guard of a status write: a terminal status is never written over. */
const NOT_TERMINAL = `AND state NOT IN ${TERMINAL_LIST}`;

/**
 * `A2ATaskRepository` on MySQL (agbossjs/agboss#824): the A2A tasks an application serves,
 * shared by every instance on the database — a message resent to any pod finds the task it was
 * accepted for, `GetTask` on any pod reads it. A task row and a row per accepted message, the
 * status as JSON text.
 *
 * - `saveIfAbsent` is one transaction at `READ COMMITTED`: the message's plain `INSERT` first — of
 *   two pods accepting one message the second's insert waits for the first's row, then fails with
 *   the duplicate key and reads the task it was accepted for — then the task's; a task id another
 *   message's task has removes the message again, so nothing is saved.
 * - `compareAndSetStatus` is one `UPDATE … WHERE version = ? AND state NOT IN (terminal)`, its row
 *   read back in the same transaction (it holds the row's lock): of two writers at one version
 *   exactly one changes the row; a terminal status is never written over.
 * - `saveMessageIfAbsent` is one insert, or the read of the message kept (inserted again when the
 *   sweep removed it in between: never "saved" for a message not stored); `saveReplyIfAbsent` one
 *   statement.
 * - `list` reads the page and its count in two statements: a task saved in between moves the
 *   count by one, as the next page would show it.
 * - `deleteExpired` removes a finished task's messages and the task, then every message whose task
 *   is gone and whose `saved_at` is before the cutoff (agbossjs/agboss#960: a follow-up saved while
 *   its task was removed), in one transaction, the cutoff the `Clock`'s.
 *
 * Listed in `@Application({ providers })` with a `MySqlDriver` database.
 */
@Injectable({ deps: [MySqlConnection], effect: "writes-db" })
export class MySqlA2ATaskRepository extends A2ATaskRepository {
  /** What the store keeps of a person (agbossjs/agboss#1470, ADR-0037). */
  static readonly dataMap: DataMap = A2A_TASK_DATA_MAP;

  /** Executes the data map's erasure for the scope (agbossjs/agboss#1471, ADR-0037). */
  readonly eraseData = erasingOn(() => this.connection.pool, A2A_TASK_DATA_MAP);

  static override readonly store: StoreDescriptor = { backend: "mysql" };

  constructor(private readonly connection: MySqlConnection) {
    super();
  }

  ping(): Promise<void> {
    return this.connection.ping();
  }

  saveIfAbsent(task: NewA2ATask): Promise<A2ATaskSave> {
    return underClaimLock(
      this.connection.pool,
      task.tenantId,
      async (client): Promise<A2ATaskSave> => {
        await assertNotBlocked(client, {
          tenantId: task.tenantId,
          ownerId: task.ownerId,
          threadId: task.contextId,
        });
        const message: A2AMessageRecord = {
          endpoint: task.endpoint,
          tenantId: task.tenantId,
          ownerId: task.ownerId,
          messageId: task.messageId,
          requestHash: task.requestHash,
          taskId: task.taskId,
          savedAt: task.acceptedAt,
        };
        const kept = await savedOrKept(client, message);
        if (kept !== undefined)
          return {
            status: A2ATaskSaveStatus.MessageTaken,
            message: kept,
            task: await taskAt(client, kept),
          };
        const record: A2ATaskRecord = {
          ...taskFieldsOf(task),
          version: 1,
          statusAt: task.acceptedAt,
        };
        if (!(await insertedTask(client, record))) {
          await changesOf(
            client,
            `DELETE FROM agboss_a2a_messages WHERE ${MESSAGE_KEY}`,
            messageKeyOf(task),
          );
          return { status: A2ATaskSaveStatus.TaskIdTaken };
        }
        return { status: A2ATaskSaveStatus.Saved, task: record };
      },
    );
  }

  async saveMessageIfAbsent(message: A2AMessageRecord): Promise<A2AMessageRecord | undefined> {
    return savedOrKept(this.connection.pool, message);
  }

  async saveReplyIfAbsent(key: A2AMessageKey, reply: unknown): Promise<boolean> {
    const changed = await changesOf(
      this.connection.pool,
      `UPDATE agboss_a2a_messages SET reply = ? WHERE ${MESSAGE_KEY} AND reply IS NULL`,
      [jsonOf(reply), ...messageKeyOf(key)],
    );
    return changed === 1;
  }

  findById(key: A2ATaskKey): Promise<A2ATaskRecord | undefined> {
    return taskAt(this.connection.pool, key);
  }

  findByMessage(key: A2AMessageKey): Promise<A2AMessageRecord | undefined> {
    return messageAt(this.connection.pool, key);
  }

  compareAndSetStatus(
    key: A2ATaskKey,
    expectedVersion: number,
    status: A2ATaskStatus,
    statusAt: Date,
  ): Promise<A2ATaskRecord | undefined> {
    return this.connection.pool.inTransaction(async (client) => {
      const changed = await changesOf(
        client,
        `UPDATE agboss_a2a_tasks SET state = ?, status = ?, version = version + 1, status_at = ?
         WHERE tenant_id = ? AND task_id = ? AND version = ? ${NOT_TERMINAL}`,
        [
          status.state,
          jsonOf(status),
          statusAt.getTime(),
          key.tenantId,
          key.taskId,
          expectedVersion,
          ...TERMINAL_STATES,
        ],
      );
      if (changed === 0) return undefined;
      // the update holds the row's lock: this read is the row as written
      const row = await firstRowOf(
        client,
        "SELECT * FROM agboss_a2a_tasks WHERE tenant_id = ? AND task_id = ?",
        [key.tenantId, key.taskId],
      );
      return row === undefined ? undefined : taskOf(row);
    });
  }

  list(query: A2ATaskQuery): Promise<A2ATaskPage> {
    return pageOf(this.connection.pool, query);
  }

  /**
   * The recovery sweep, endpoint by endpoint, in one transaction (#807, #960, #1320): the endpoint's
   * finished tasks whose status changed before its cutoff with their messages, then every message of
   * the endpoint whose task is gone and whose `saved_at` is before it. A direct message's claim is
   * never one. How many tasks went.
   */
  async deleteExpired(cutoffsByEndpoint: ReadonlyMap<string, Date>): Promise<number> {
    const gone = `t.endpoint = ? AND t.state IN ${TERMINAL_LIST} AND t.status_at < ?`;
    return this.connection.pool.inLongTransaction(async (client) => {
      let removed = 0;
      for (const [endpoint, cutoff] of cutoffsByEndpoint) {
        const at = [endpoint, ...TERMINAL_STATES, cutoff.getTime()];
        await changesOf(
          client,
          `DELETE m FROM agboss_a2a_messages m JOIN agboss_a2a_tasks t
             ON t.tenant_id = m.tenant_id AND t.task_id = m.task_id WHERE ${gone}`,
          at,
        );
        removed += await changesOf(client, `DELETE t FROM agboss_a2a_tasks t WHERE ${gone}`, at);
        await sweptOrphanMessagesBefore(client, endpoint, cutoff);
      }
      return removed;
    });
  }
}
