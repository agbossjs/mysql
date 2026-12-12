import { StoreClock, StoreTimeSource } from "@agboss/core";
import { VirtualClock } from "@agboss/core/testing";
import { describe, expect, it } from "vitest";
import { dateOfMs, msOf, optionalDateOfMs, storeNowOf } from "../../src/stores/store-time.js";

/** The time columns' conversions (epoch ms) and the store's time parameter. */
describe("the epoch-ms columns", () => {
  it("a time column is the Date of its ms, and a Date the ms of its column", () => {
    expect(dateOfMs(1_700_000_000_123)).toEqual(new Date(1_700_000_000_123));
    expect(msOf(new Date(1_700_000_000_123))).toBe(1_700_000_000_123);
    expect(msOf(dateOfMs(0))).toBe(0);
  });

  it("a nullable time column is a Date, or undefined for null (0 is a time)", () => {
    expect(optionalDateOfMs(null)).toBeUndefined();
    expect(optionalDateOfMs(5)).toEqual(new Date(5));
    expect(optionalDateOfMs(0)).toEqual(new Date(0));
  });
});

describe("the store's time parameter", () => {
  it("is null for the database's time and the test clock's ms otherwise", () => {
    const virtual = new VirtualClock();

    expect(storeNowOf(new StoreClock(StoreTimeSource.Database, virtual))).toBeNull();
    expect(storeNowOf(new StoreClock(StoreTimeSource.Test, virtual))).toBe(virtual.now().getTime());
  });
});
