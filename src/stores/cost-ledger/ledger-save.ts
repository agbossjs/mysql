import { type CostCounter, BudgetScope, type LedgerEntry } from "@agboss/core";
import { StoreError } from "@agboss/core/stores";
import { z } from "zod";
import { MySqlLedgerMarkMissingError } from "../../errors.js";
import { changesOf, firstRowOf, type Queryable } from "../../connection/query.js";
import { byCodePoint } from "../code-point-order.js";
import { isDuplicateKey } from "../duplicate.js";
import { Whole } from "../rows.js";

/**
 * The statements of `MySqlCostLedgerRepository.saveAll` (agbossjs/agboss#483, #727, #771, #817), all
 * of one transaction at `READ COMMITTED`. The lock order is the transaction's own, the same in every
 * save and prune: the pruning mark, then the entries by id, then the counters by key.
 */

/**
 * The pruning mark's row lock (agbossjs/agboss#771): a save holds it for share, so a prune's `UPDATE`
 * of the mark waits for the save, or the save waits for the prune and reads the new mark (a locking
 * read sees the latest committed version). A constant of its own, so the mutation shard drops it
 * (agbossjs/agboss#1302). The table holds one row: `id` is a primary key that must be 1.
 */
const MARK_LOCK = "FOR SHARE";

/** The mark's row read under its lock. */
const READ_MARK = `SELECT pruned_before FROM agboss_cost_entries_pruned WHERE id = 1 ${MARK_LOCK}`;

/**
 * The entry a save's snapshot holds is a replay, never `expired`, even dated before the mark (a
 * prune that committed while the save waited for the mark deleted it, and its cost was counted
 * before). The lookup is by the entry's id alone.
 */
const HELD_ENTRY = "SELECT 1 FROM agboss_cost_entries WHERE ledger_id = ?";

/**
 * The insert of an entry is a plain one — never `INSERT IGNORE`, which would turn a ledger id longer
 * than its column (or any other error) into a warning and a cost never counted. The only conflict it
 * expects is its ledger id's duplicate key: a replay, adding nothing; the id's primary key is the
 * table's only unique key.
 */
const INSERT_ENTRY = "INSERT INTO agboss_cost_entries (ledger_id, made_at) VALUES (?, ?)";

/**
 * Adds to a counter under its row's lock: the upsert takes the exclusive lock whether it inserts or
 * finds, so two instances' concurrent saves lose nothing. Unqualified columns of the update are the
 * stored row's, `incoming` is the row given.
 */
const ADD_TO_COUNTER = `INSERT INTO agboss_cost_counters (budget, scope, scope_key, period, spent_usd, tokens)
  VALUES (?, ?, ?, ?, ?, ?) AS incoming
  ON DUPLICATE KEY UPDATE spent_usd = agboss_cost_counters.spent_usd + incoming.spent_usd,
    tokens = agboss_cost_counters.tokens + incoming.tokens`;

const MarkRow = z.object({ pruned_before: Whole });

/** An entry of a save: its cost, its tokens (input and output, what a token budget counts), its date. */
interface Spend {
  readonly ledgerId: string;
  readonly costUsd: number;
  readonly tokens: number;
  readonly madeAt: number;
}

/** The scope as stored: one of `BudgetScope`'s values (anything else is refused). */
export const scopeOf = (account: { readonly scope: string }): string =>
  z.enum(BudgetScope).parse(account.scope);

/** The entries of a save, one per `ledgerId` (the first), in the order given. */
function spendsOf(given: readonly LedgerEntry[]): readonly Spend[] {
  const entries = new Map<string, Spend>();
  for (const entry of given)
    if (!entries.has(entry.ledgerId))
      entries.set(entry.ledgerId, {
        ledgerId: entry.ledgerId,
        costUsd: entry.costUsd,
        tokens: entry.inputTokens + entry.outputTokens,
        madeAt: entry.madeAt.getTime(),
      });
  return [...entries.values()];
}

/** The mark under its share lock; the ledger cannot tell a pruned entry without it. */
async function markedAt(client: Queryable): Promise<number> {
  const row = await firstRowOf(client, READ_MARK);
  // without its mark nothing is added (agbossjs/agboss#771)
  if (row === undefined) throw new MySqlLedgerMarkMissingError();
  return MarkRow.parse(row).pruned_before;
}

/** The ids of the entries made before the mark that the table does not hold, in the order given. */
async function expiredOf(
  client: Queryable,
  spends: readonly Spend[],
  mark: number,
): Promise<string[]> {
  const expired: string[] = [];
  for (const spend of spends) {
    if (spend.madeAt >= mark) continue;
    if ((await firstRowOf(client, HELD_ENTRY, [spend.ledgerId])) === undefined)
      expired.push(spend.ledgerId);
  }
  return expired;
}

/** The spend of the entries this save inserted: an entry made before the mark, or a replay, adds nothing. */
async function insertedSpendOf(
  client: Queryable,
  spends: readonly Spend[],
): Promise<{ readonly usd: number; readonly tokens: number }> {
  let [usd, tokens] = [0, 0];
  // an entry made before the mark reaches here only when the table holds it (`expiredOf`): its insert is a replay
  for (const spend of [...spends].sort((a, b) => byCodePoint(a.ledgerId, b.ledgerId))) {
    try {
      await changesOf(client, INSERT_ENTRY, [spend.ledgerId, spend.madeAt]);
    } catch (error) {
      if (isDuplicateKey(error)) continue;
      throw error;
    }
    usd += spend.costUsd;
    tokens += spend.tokens;
  }
  return { usd, tokens };
}

/** The counters of a save, one per key with the times it is given (a counter given twice counts twice), in key order. */
function groupedCounters(counters: readonly CostCounter[]): readonly {
  readonly counter: CostCounter;
  readonly times: number;
}[] {
  const groups = new Map<string, { counter: CostCounter; times: number }>();
  for (const counter of counters) {
    const id = JSON.stringify([counter.budget, scopeOf(counter), counter.key, counter.period]);
    const group = groups.get(id);
    if (group === undefined) groups.set(id, { counter, times: 1 });
    else group.times += 1;
  }
  const key = ({ counter }: { counter: CostCounter }): string =>
    // Stryker disable next-line StringLiteral: any one order of the counters serves (two saves never deadlock while both sort alike); the separator only splits ties of joined texts, never seen by a statement
    [counter.budget, scopeOf(counter), counter.key, counter.period].join("\u0000");
  return [...groups.values()].sort((a, b) => byCodePoint(key(a), key(b)));
}

/**
 * One save, in the client's transaction: the mark read for share, the entries refused when one is
 * expired (`StoreError.LedgerEntryExpired`, nothing written), the new entries inserted by id order,
 * then every counter added the spend of those, in key order.
 */
export async function savedAll(
  client: Queryable,
  counters: readonly CostCounter[],
  entries: readonly LedgerEntry[],
): Promise<void> {
  const mark = await markedAt(client);
  const spends = spendsOf(entries);
  const expired = await expiredOf(client, spends, mark);
  if (expired.length > 0)
    throw new StoreError.LedgerEntryExpired({ ledgerIds: expired, prunedBefore: new Date(mark) });
  const spent = await insertedSpendOf(client, spends);
  for (const { counter, times } of groupedCounters(counters))
    await changesOf(client, ADD_TO_COUNTER, [
      counter.budget,
      scopeOf(counter),
      counter.key,
      counter.period,
      times * spent.usd,
      times * spent.tokens,
    ]);
}
