import { OutboundCallStatus } from "@agboss/core";
import { VirtualClock } from "@agboss/core/testing";
import { describe, expect, it } from "vitest";
import { onDatabase, testDatabase } from "../support/database.js";
import { instanceOn, intentOf, keyOf, leaseOf } from "./outbound-call-support.js";

/**
 * The paged listing's arguments (agbossjs/agboss#825) checked before any statement: a cursor is
 * the text of a page's last id, a whole number from 1 — any other text is no cursor of this store.
 */
const database = testDatabase();
const callsOf = () => instanceOn(database.url(), new VirtualClock(), 0).calls;

describe("findAllByTenantIdAndStatus: the cursor", () => {
  it.each(["", "0", "01", "-1", "1.5", "abc", "1 ", "12345678901234567890"])(
    "%j is no cursor of this store: a RangeError naming what to pass",
    async (cursor) => {
      const page = callsOf().findAllByTenantIdAndStatus({
        tenantId: "default",
        status: OutboundCallStatus.Pending,
        limit: 10,
        cursor,
      });

      await expect(page).rejects.toThrow(
        new RangeError("the cursor is not one this store gave: pass the next of one of its pages"),
      );
    },
  );

  it("a cursor of this store's form lists the calls after it", async () => {
    const page = await callsOf().findAllByTenantIdAndStatus({
      tenantId: "default",
      status: OutboundCallStatus.Pending,
      limit: 10,
      cursor: "9223372036854775807",
    });

    expect(page).toEqual({ items: [] });
  });

  it.each([0, 1.5, Number.NaN, -1])(
    "#1367: a limit of %j is a RangeError that says what a limit is",
    async (limit) => {
      const page = callsOf().findAllByTenantIdAndStatus({
        tenantId: "default",
        status: OutboundCallStatus.Pending,
        limit,
      });

      await expect(page).rejects.toThrow(
        new RangeError(`a page's limit is a whole number of calls from 1, got ${String(limit)}`),
      );
    },
  );

  it("pages of two walk every call once, in id order, the last page with no cursor", async () => {
    const stores = instanceOn(database.url(), new VirtualClock(), 0);
    const lease = await leaseOf(stores, "paged");
    for (const step of ["1", "2", "3", "4", "5"]) {
      const key = keyOf(lease, { idempotencyKey: `paged:${step}` });
      await stores.calls.saveIfAbsent(key, intentOf(key));
    }
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await stores.calls.findAllByTenantIdAndStatus({
        tenantId: "default",
        status: OutboundCallStatus.Pending,
        limit: 2,
        ...(cursor === undefined ? {} : { cursor }),
      });
      seen.push(...page.items.map((call) => call.idempotencyKey));
      cursor = page.nextCursor;
    } while (cursor !== undefined);

    expect(seen).toEqual(["1", "2", "3", "4", "5"].map((step) => `paged:${step}:charge`));
  });

  it("#1628: ids that cross a power of ten are still walked in the order of their numbers, each call once", async () => {
    const stores = instanceOn(database.url(), new VirtualClock(), 0);
    const lease = await leaseOf(stores, "crossing", undefined, "tenant-crossing");
    // the earlier calls of this file have ids far below: these five take 98 to 102
    await onDatabase(database.url(), ["ALTER TABLE agboss_outbound_calls AUTO_INCREMENT = 98"]);
    const steps = ["at-98", "at-99", "at-100", "at-101", "at-102"];
    for (const step of steps) {
      const key = keyOf(lease, { idempotencyKey: step });
      expect(await stores.calls.saveIfAbsent(key, intentOf(key))).toBe(true);
    }

    const walked: string[][] = [];
    let cursor: string | undefined;
    do {
      const page = await stores.calls.findAllByTenantIdAndStatus({
        tenantId: "tenant-crossing",
        status: OutboundCallStatus.Pending,
        limit: 2,
        ...(cursor === undefined ? {} : { cursor }),
      });
      walked.push(page.items.map((call) => call.idempotencyKey));
      cursor = page.nextCursor;
    } while (cursor !== undefined);

    expect(walked).toEqual([
      ["at-98:charge", "at-99:charge"],
      ["at-100:charge", "at-101:charge"],
      ["at-102:charge"],
    ]);
  });
});
