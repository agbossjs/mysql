import {
  CostLedgerRepository,
  Injectable,
  type BudgetAccount,
  type BudgetLimit,
  type BudgetUsage,
  type CostCounter,
  type LedgerEntry,
} from "@agboss/core";
import { assertLedgerCutoff, assertLedgerEntries } from "@agboss/core/stores";
import { usd } from "@agboss/core/units";
import { z } from "zod";
import { MySqlConnection } from "../connection/mysql-connection.js";
import { changesOf, firstRowOf } from "../connection/query.js";
import { scopeOf, savedAll } from "./cost-ledger/ledger-save.js";
import { Num } from "./rows.js";
import type { DataMap } from "@agboss/core";
import { COST_LEDGER_DATA_MAP } from "./data-maps/service-maps.js";

/**
 * Prunes the entries (agbossjs/agboss#771): the mark raised to `?` (never lowered) under its row's
 * exclusive lock — a save holding it `FOR SHARE` finishes first. A constant of its own, so the
 * mutation shard drops it (agbossjs/agboss#1302).
 */
const RAISE_MARK = `UPDATE agboss_cost_entries_pruned SET pruned_before = GREATEST(pruned_before, ?)
  WHERE id = 1`;

/** The mark as it stands, read by the transaction that holds its lock. */
const READ_MARK = "SELECT pruned_before FROM agboss_cost_entries_pruned WHERE id = 1";

const DELETE_PRUNED = "DELETE FROM agboss_cost_entries WHERE made_at < ?";

const MarkRow = z.object({ pruned_before: z.number().int() });
const UsageRow = z.object({ spent_usd: Num, tokens: Num });
const LimitRow = z.object({ max_spend_usd: Num.nullable(), max_tokens: Num.nullable() });

/** What a counter that was never written holds. */
const NO_USAGE: BudgetUsage = { spent: usd(0), tokens: 0 };

/**
 * `CostLedgerRepository` on MySQL (agbossjs/agboss#483): one row per counter — budget, scope,
 * scope key and period — so the instances of an application share a tenant's day. `saveAll` takes
 * ledger entries only (agbossjs/agboss#817: anything else refused by `assertLedgerEntries` first)
 * and is one transaction at `READ COMMITTED` (`cost-ledger/ledger-save.ts`): the pruning mark read
 * `FOR SHARE` (a prune waits for the save, or the save reads the new mark), an entry made before
 * the mark and not held refusing the whole save (agbossjs/agboss#771), the entries' ids inserted
 * into `agboss_cost_entries` (a repeated one adds nothing, agbossjs/agboss#727: the primary key makes
 * the later save wait for the earlier one), then `INSERT … ON DUPLICATE KEY UPDATE spent_usd =
 * spent_usd + …` of every counter it is given: an addition under the row's own lock, so two
 * instances' concurrent saves lose nothing. Entries and counters are locked in key order, so two
 * saves never deadlock. No other locking: as on SQLite, the core accepts a small overrun of
 * executions racing past one check (nothing is reserved). A read is one `SELECT` of the counter's
 * row (`usd(0)` when none). The period is the core's (the `Clock`'s UTC day, week or month), passed
 * as text. Listed in `@Application({ providers })` with a `MySqlDriver` database.
 */
@Injectable({ deps: [MySqlConnection], effect: "writes-db" })
export class MySqlCostLedgerRepository extends CostLedgerRepository {
  /** What the store keeps of a person (agbossjs/agboss#1470, ADR-0037). */
  static readonly dataMap: DataMap = COST_LEDGER_DATA_MAP;

  constructor(private readonly connection: MySqlConnection) {
    super();
  }

  ping(): Promise<void> {
    return this.connection.ping();
  }

  async findUsageByCounter(counter: CostCounter): Promise<BudgetUsage> {
    const row = await firstRowOf(
      this.connection.pool,
      `SELECT spent_usd, tokens FROM agboss_cost_counters
       WHERE budget = ? AND scope = ? AND scope_key = ? AND period = ?`,
      [counter.budget, scopeOf(counter), counter.key, counter.period],
    );
    if (row === undefined) return NO_USAGE;
    const held = UsageRow.parse(row);
    return { spent: usd(held.spent_usd), tokens: held.tokens };
  }

  async saveAll(counters: readonly CostCounter[], entries: readonly LedgerEntry[]): Promise<void> {
    // a JS caller's record without an identity is refused before anything (agbossjs/agboss#817)
    assertLedgerEntries(entries);
    if (counters.length === 0 || entries.length === 0) return;
    await this.connection.pool.inTransaction((client) => savedAll(client, counters, entries));
  }

  async deleteByMadeAtBefore(cutoff: Date): Promise<void> {
    // a cutoff that is no date would lower the mark: refused with the ledger's code,
    // store.ledger-cutoff-invalid (agbossjs/agboss#817, agbossjs/agboss#869)
    assertLedgerCutoff(cutoff);
    await this.connection.pool.inLongTransaction(async (client) => {
      // no mark row, nothing to prune by
      if ((await changesOf(client, RAISE_MARK, [cutoff.getTime()])) === 0) return;
      const mark = MarkRow.parse(await firstRowOf(client, READ_MARK));
      await changesOf(client, DELETE_PRUNED, [mark.pruned_before]);
    });
  }

  async findLimitByAccount(account: BudgetAccount): Promise<BudgetLimit | undefined> {
    const row = await firstRowOf(
      this.connection.pool,
      `SELECT max_spend_usd, max_tokens FROM agboss_cost_max_spend
       WHERE budget = ? AND scope = ? AND scope_key = ?`,
      [account.budget, scopeOf(account), account.key],
    );
    if (row === undefined) return undefined;
    const held = LimitRow.parse(row);
    return {
      ...(held.max_spend_usd === null ? {} : { maxSpend: usd(held.max_spend_usd) }),
      ...(held.max_tokens === null ? {} : { maxTokens: held.max_tokens }),
    };
  }

  async saveLimit(account: BudgetAccount, limit: BudgetLimit): Promise<void> {
    await changesOf(
      this.connection.pool,
      `INSERT INTO agboss_cost_max_spend (budget, scope, scope_key, max_spend_usd, max_tokens)
       VALUES (?, ?, ?, ?, ?) AS incoming
       ON DUPLICATE KEY UPDATE max_spend_usd = incoming.max_spend_usd,
         max_tokens = incoming.max_tokens`,
      [
        account.budget,
        scopeOf(account),
        account.key,
        limit.maxSpend ?? null,
        limit.maxTokens ?? null,
      ],
    );
  }
}
