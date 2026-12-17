import { afterAll, describe, expect, it } from "vitest";
import { lockedForOpening, underClaimLock } from "../../src/stores/erasure/erasure-locks.js";
import { testDatabase } from "../support/database.js";
import { connectionTo, lockWaitSeen, lockWaits, rawRows } from "../support/history-stores.js";
import { leaseStoresOn } from "../support/lease-stores.js";
import { rejectionOf } from "../support/migrations.js";

/**
 * The tenant's erasure lock on the claim's side (agbossjs/mysql#4, a leftover of #3): a claim holds the tenant's row
 * shared to its commit, an erasure opening takes it exclusive. The row of a brand-new tenant is seeded by an
 * autocommit insert outside the claim's transaction — an insert inside it held the row's exclusive lock to the
 * claim's commit, and every other claim of the new tenant waited for it — and with one connection at a time, so a
 * pool of one claims too.
 */
const database = testDatabase();

/** A promise and the function that settles it: a step of a test held open by the test itself. */
function gate(): { readonly opened: Promise<void>; readonly open: () => void } {
  let open = (): void => undefined;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { opened, open };
}

const identity = (executionId: string, tenantId: string) => ({
  executionId,
  tenantId,
  ownerId: "ann",
  threadId: `thread-${executionId}`,
});

describe("the claim's side of the tenant's erasure lock", () => {
  it("two claims of a brand-new tenant never wait for each other: the second commits while the first is open", async () => {
    const { pool } = connectionTo(database.url());
    const stores = leaseStoresOn(database, "instance-1");
    afterAll(() => stores.close());
    const held = gate();
    const release = gate();
    const first = underClaimLock(pool, "brand-new", async () => {
      held.open();
      await release.opened;
    });
    await held.opened;

    const claimed = await stores.leases.claimExecutionId(identity("e-2", "brand-new"));
    const waits = await lockWaits(database.url());
    release.open();
    await first;

    expect(claimed).toBe(true);
    expect(waits).toBe(0);
    expect(
      await rawRows(
        database.url(),
        "SELECT tenant_id FROM agboss_erasure_tenant_locks WHERE tenant_id = 'brand-new'",
      ),
    ).toEqual([{ tenant_id: "brand-new" }]);
  });

  it("a pool of one claims for a brand-new tenant: the seed never waits for a second connection", async () => {
    const stores = leaseStoresOn(database, "instance-one", 1);
    afterAll(() => stores.close());

    expect(await stores.leases.claimExecutionId(identity("e-one", "fresh-for-one"))).toBe(true);
    expect(await stores.leases.claimExecutionId(identity("e-one", "fresh-for-one"))).toBe(false);
  });

  it("a claim in flight holds the row shared: an erasure opening waits for its commit", async () => {
    const { pool } = connectionTo(database.url());
    const held = gate();
    const release = gate();
    const claim = underClaimLock(pool, "opened-tenant", async () => {
      held.open();
      await release.opened;
      return "claimed";
    });
    await held.opened;
    let isOpened = false;
    const opening = pool
      .inTransaction((session) => lockedForOpening(session, "opened-tenant"))
      .then(() => {
        isOpened = true;
      });

    await lockWaitSeen(database.url());
    const openedBeforeCommit = isOpened;
    release.open();

    expect(await claim).toBe("claimed");
    await opening;
    expect(openedBeforeCommit).toBe(false);
  });

  it("a row gone again after its seed fails the claim closed: the work never runs without the lock", async () => {
    const { pool } = connectionTo(database.url());
    let ran = 0;
    // the seed is lost (a reset between the seed and the read): no row to hold
    const seedless = {
      inTransaction: pool.inTransaction.bind(pool),
      run: async () => ({ rows: [], affectedRows: 0, insertId: 0 }),
    };

    const error = await rejectionOf(
      underClaimLock(seedless, "never-seeded", async () => {
        ran += 1;
      }),
    );

    expect(String(error)).toContain("the erasure lock row of tenant never-seeded is gone");
    expect(ran).toBe(0);
  });
});
