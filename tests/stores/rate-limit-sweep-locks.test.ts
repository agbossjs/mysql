import { ApplicationContext, Clock } from "@agboss/core";
import { ms } from "@agboss/core/units";
import { beforeEach, describe, expect, it } from "vitest";
import { MySqlRateLimitRepository } from "../../src/stores/mysql-rate-limit.repository.js";
import { testDatabase, truncateAll } from "../support/database.js";
import { connectionTo, rowsOn } from "./pause-fixtures.js";
import { finish, openTransaction, type Holder } from "./pause-locks.js";
import { impatientConnection } from "./impatient-pool.js";
import { lockWaitSeen } from "../support/history-stores.js";

/**
 * A key's sweeps (`acquire`'s of its expired slots, `addToWindow`'s of the buckets that left its
 * window) lock and remove only the key's rows they name. On MySQL 8.4 a locking range
 * (`slot_key = ? AND expires_at <= ?`, `window_key = ? AND counted_at <= ?`) locks the row past its
 * end — the key's first valid slot or bucket, or another key's first — and a range that is a large
 * share of the table is answered by a scan of it: the sweep waited for a row another session held.
 */
const database = testDatabase();
const NOW = 1_000_000;
const clock = { now: () => new Date(NOW) } as Clock;
const application = { instanceId: "i" } as ApplicationContext;
/** The window of the counts: a bucket at or before `NOW - WINDOW` left it. */
const WINDOW = 60_000;

beforeEach(() => truncateAll(database.url(), database.prefix));

/** `count` slots `<prefix>0000`… of `key`, expiring at `expiresAt + i`. */
const slots = (key: string, prefix: string, count: number, expiresAt: number): Promise<unknown> =>
  rowsOn(
    database.url(),
    `INSERT INTO agboss_rate_limit_slots (slot_id, slot_key, holder_instance_id, expires_at)
     WITH RECURSIVE n (i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
     SELECT CONCAT(?, LPAD(i, 4, '0')), ?, 'other', ? + i FROM n`,
    [count - 1, prefix, key, expiresAt],
  );

/** `count` buckets of `key`, counted at `countedAt + i`, one each. */
const buckets = (key: string, count: number, countedAt: number): Promise<unknown> =>
  rowsOn(
    database.url(),
    `INSERT INTO agboss_rate_limit_window_buckets (window_key, counted_at, amount)
     WITH RECURSIVE n (i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
     SELECT ?, ? + i, 1 FROM n`,
    [count - 1, key, countedAt],
  );

/** Another session holding `sql`'s rows `FOR UPDATE`, after the statistics a settled table has. */
async function holding(
  table: string,
  sql: string,
  values: readonly unknown[] = [],
): Promise<Holder> {
  await rowsOn(database.url(), `ANALYZE TABLE ${table}`);
  const holder = await openTransaction(database.url());
  await holder.connection.query(`${sql} FOR UPDATE`, [...values]);
  return holder;
}

const storeOf = (): MySqlRateLimitRepository =>
  new MySqlRateLimitRepository(
    impatientConnection(connectionTo(database.url())),
    clock,
    application,
  );

const slotIdsOf = async (key: string): Promise<readonly unknown[]> =>
  (
    await rowsOn(
      database.url(),
      "SELECT slot_id FROM agboss_rate_limit_slots WHERE slot_key = ? AND holder_instance_id = 'other' ORDER BY slot_id",
      [key],
    )
  ).map((row) => row.slot_id);

const range = (prefix: string, count: number): readonly string[] =>
  Array.from({ length: count }, (_u, i) => `${prefix}${String(i).padStart(4, "0")}`);

describe("a key's sweep of its expired slots", () => {
  it.each([
    { expired: 200, valid: 30 },
    { expired: 30, valid: 200 },
    { expired: 200, valid: 0 },
  ])(
    "sweeps $expired expired slots beside $valid valid ones without waiting for the rows another session holds",
    async ({ expired, valid }) => {
      await slots("k", "k-e-", expired, NOW - 10_000);
      if (valid > 0) await slots("k", "k-v-", valid, NOW + 1);
      await slots("l", "l-", 30, NOW - 10_000);
      // the key's first valid slot, the next key's first slot (past the range when the key has no valid one),
      // and the slots of the next key next to the key's in slot_id order
      const holder = await holding(
        "agboss_rate_limit_slots",
        "SELECT 1 FROM agboss_rate_limit_slots WHERE slot_id IN ('k-v-0000', 'l-0000', 'l-0001')",
      );

      let lease: unknown;
      try {
        lease = await storeOf().acquire("k", 1000, ms(500));
      } finally {
        await finish(holder, "ROLLBACK");
      }

      expect(lease).toBeDefined();
      expect(await slotIdsOf("k")).toEqual(range("k-v-", valid));
      expect(await slotIdsOf("l")).toEqual(range("l-", 30));
    },
  );

  it("keeps an expired slot another instance extended while the sweep waited for it", async () => {
    await slots("k", "k-e-", 3, NOW - 10_000);
    // another instance's renew (its clock ahead of this one's) extends a slot this one reads as expired
    const holder = await openTransaction(database.url());
    await holder.connection.query(
      "UPDATE agboss_rate_limit_slots SET expires_at = ? WHERE slot_id = 'k-e-0001'",
      [NOW + 5000],
    );
    const store = new MySqlRateLimitRepository(connectionTo(database.url()), clock, application);

    const acquired = store.acquire("k", 1000, ms(500));
    // the sweep waits for the row (a wait on this file's own database), then the holder commits
    await lockWaitSeen(database.url());
    await finish(holder, "COMMIT");

    expect(await acquired).toBeDefined();
    expect(await slotIdsOf("k")).toEqual(["k-e-0001"]);
  });
});

describe("a key's forgetting of the buckets that left its window", () => {
  it.each([
    { old: 200, inWindow: 30 },
    { old: 30, inWindow: 200 },
    { old: 200, inWindow: 0 },
  ])(
    "forgets $old old buckets beside $inWindow in the window without waiting for the rows another session holds",
    async ({ old, inWindow }) => {
      await buckets("k", old, NOW - WINDOW - old + 1);
      if (inWindow > 0) await buckets("k", inWindow, NOW - WINDOW + 1);
      await buckets("l", 30, NOW - WINDOW - 30);
      // the key's first bucket in the window and the next key's first (past the range when the key has none)
      const holder = await holding(
        "agboss_rate_limit_window_buckets",
        `SELECT 1 FROM agboss_rate_limit_window_buckets
         WHERE (window_key = 'k' AND counted_at = ?) OR (window_key = 'l' AND counted_at = ?)`,
        [NOW - WINDOW + 1, NOW - WINDOW - 30],
      );

      let total: number | undefined;
      try {
        total = await storeOf().addToWindow("k", 1, ms(WINDOW), 1_000_000);
      } finally {
        await finish(holder, "ROLLBACK");
      }

      expect(total).toBe(inWindow + 1);
      const left = await rowsOn(
        database.url(),
        "SELECT window_key, COUNT(*) AS n, MIN(counted_at) AS first FROM agboss_rate_limit_window_buckets GROUP BY window_key ORDER BY window_key",
      );
      expect(left.map((row) => [row.window_key, Number(row.n), Number(row.first)])).toEqual([
        ["k", inWindow + 1, inWindow > 0 ? NOW - WINDOW + 1 : NOW],
        ["l", 30, NOW - WINDOW - 30],
      ]);
    },
  );
});
