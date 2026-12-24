import {
  Clock,
  ExecutionStreamRepository,
  Injectable,
  Logger,
  type DataMap,
  type EndedTree,
  type ExecutionStreamAppendOptions,
  type ExecutionStreamSlice,
  type ExecutionStreamTreeKey,
  type ExecutionTree,
  type SequencedExecutionEvent,
} from "@agboss/core";
import { MySqlConnection } from "../connection/mysql-connection.js";
import { EXECUTION_STREAM_DATA_MAP } from "./data-maps/stream-map.js";
import { erasingOn } from "./erasure/erase-by-map.js";
import { finishedStreams } from "./erasure/erase-late.js";
import { holdingOn } from "./erasure/holds-data.js";
import { appendedBatch } from "./stream/stream-append.js";
import { sliceAfter } from "./stream/stream-read.js";
import { deletedExpired } from "./stream/stream-sweep.js";

/** A cursor or a page size, checked: a whole number of `least` or more (the contract's own words). */
function checkedCount(name: string, value: number, least: number): number {
  if (!Number.isSafeInteger(value) || value < least)
    throw new RangeError(`${name} is a whole number of ${String(least)} or more`);
  return value;
}

/**
 * `ExecutionStreamRepository` on MySQL (agbossjs/agboss#1613; agbossjs/mysql#10): a head row per tree and one row per event,
 * the event as JSON text beside the columns an erasure and a reader select by. `appendBatch` is one transaction — the erased
 * check, the head row seeded and locked (two writers of one tree take turns on it, so they never get one sequence), the
 * inserts, the ring's trim and the head — and `readAfter` is one statement over the head and the events, so they agree.
 * MySQL has no `LISTEN`: there is no `watchTree`, a reader polls on its `Clock`. Listed in `@Application({ providers })`
 * with the `MySqlDriver`.
 */
@Injectable({ deps: [MySqlConnection, Clock, Logger], effect: "writes-db" })
export class MySqlExecutionStreamRepository extends ExecutionStreamRepository {
  /** What the store keeps of a person (agbossjs/agboss#1470, ADR-0037). */
  static readonly dataMap: DataMap = EXECUTION_STREAM_DATA_MAP;

  /** Executes the data map's erasure for the scope (agbossjs/agboss#1471). */
  readonly eraseData = erasingOn(() => this.connection.pool, EXECUTION_STREAM_DATA_MAP);

  /** Whether the tables still hold data of an ended tree (agbossjs/agboss#1689): the data map's keys, one read each. */
  readonly holdsDataOf = holdingOn(() => this.connection.pool, EXECUTION_STREAM_DATA_MAP);

  constructor(
    private readonly connection: MySqlConnection,
    private readonly clock: Clock,
    private readonly logger: Logger,
  ) {
    super();
  }

  ping(): Promise<void> {
    return this.connection.ping();
  }

  async appendBatch(
    tree: ExecutionStreamTreeKey,
    events: readonly Omit<SequencedExecutionEvent, "sequence">[],
    options: ExecutionStreamAppendOptions,
  ): Promise<number> {
    const max = checkedCount("maxEventsPerTree", options.maxEventsPerTree, 1);
    return this.connection.pool.inTransaction((client) =>
      appendedBatch(client, tree, events, { ...options, maxEventsPerTree: max }),
    );
  }

  async readAfter(
    tree: ExecutionTree,
    afterSequence: number,
    limit: number,
  ): Promise<ExecutionStreamSlice | undefined> {
    checkedCount("afterSequence", afterSequence, 0);
    checkedCount("limit", limit, 1);
    return sliceAfter(this.connection.pool, tree, afterSequence, limit);
  }

  /** The sweep: first what an older version's erasure left here (`erase-late.ts`), whatever the cutoff; then the expired streams. */
  async deleteExpired(cutoff: Date, isEnded: EndedTree): Promise<number> {
    const late = await finishedStreams(this.connection.pool, this.logger, this.clock);
    return late + (await deletedExpired(this.connection.pool, cutoff, isEnded));
  }
}
