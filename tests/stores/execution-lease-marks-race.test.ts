import { InterruptMode } from "@agboss/core";
import { describe, expect, it } from "vitest";
import { PAUSE, STOP } from "../../src/stores/lease-marks.js";
import { testDatabase } from "../support/database.js";
import { marksOn } from "../support/mark-stores.js";

/**
 * The marks only escalate, in the statement itself: a locking read of a row that does not exist yet
 * locks nothing, so two first requests raced and an after-step one could overwrite an immediate one.
 * Each request here runs on a connection of its own.
 */
const database = testDatabase();

const TREE = (root: string) => ({ tenantId: "default", rootExecutionId: root });

describe("the marks' statements", () => {
  it("escalate in the SQL: a stop mode and a pause mode never fall back from immediate", () => {
    expect(STOP).toContain("stop_mode = CASE WHEN stop_mode = 'immediate' THEN 'immediate'");
    expect(STOP).toContain("stop_requested_at = COALESCE(stop_requested_at,");
    expect(PAUSE).toContain("external_pause_mode = 'immediate'");
    expect(PAUSE).toContain("GREATEST(COALESCE(fenced_through_token, 0),");
  });
});

describe("two concurrent stops of a tree with no row", () => {
  it.each([
    [InterruptMode.AfterStep, InterruptMode.Immediate],
    [InterruptMode.Immediate, InterruptMode.AfterStep],
  ])("%s and %s, in either order, always end immediate", async (first, second) => {
    for (let round = 0; round < 10; round += 1) {
      const tree = TREE(`race-stop-${first}-${String(round)}`);
      await Promise.all([
        marksOn(database, "instance-1").leases.requestStop(tree, first),
        marksOn(database, "instance-2").leases.requestStop(tree, second),
      ]);
      expect(await marksOn(database, "instance-3").leases.stopOf(tree)).toEqual({
        mode: InterruptMode.Immediate,
      });
    }
  });
});

describe("two concurrent pauses of a tree with no row", () => {
  it("after-step and immediate always end immediate", async () => {
    for (let round = 0; round < 10; round += 1) {
      const tree = TREE(`race-pause-${String(round)}`);
      await Promise.all([
        marksOn(database, "instance-1").leases.requestPause(tree, {
          mode: InterruptMode.AfterStep,
        }),
        marksOn(database, "instance-2").leases.requestPause(tree, {
          mode: InterruptMode.Immediate,
        }),
      ]);
      const marks = await marksOn(database, "instance-3").leases.markedOf(tree);
      expect(marks.pause?.mode).toBe(InterruptMode.Immediate);
    }
  });
});
