import { PauseResolution, PauseStatus } from "@agboss/core";
import { StoreError } from "@agboss/core/stores";
import { describe, expect, it } from "vitest";
import { testDatabase } from "../support/database.js";
import { isStepKeyTaken } from "../../src/stores/paused/pause-rows.js";
import {
  LATER,
  MID,
  RECIPIENTS,
  expiringPauseOf,
  instanceOn,
  pauseOf,
  rowsOn,
} from "./pause-fixtures.js";

/**
 * What the pause store does with a row that is not what its own writes leave (damage), and with
 * the calls on a pause that is not there: loud and by name, never a half-written change.
 */
const database = testDatabase();
const store = (): ReturnType<typeof instanceOn> => instanceOn(database.url());

const statusOf = async (pauseId: string): Promise<unknown> =>
  (
    await rowsOn(database.url(), "SELECT status FROM agboss_pauses WHERE pause_id = ?", [pauseId])
  )[0]?.status;

describe("a pause whose status column and record disagree", () => {
  it("a change that finds the status moved under its lock fails by name, writing nothing", async () => {
    await store().findOrCreateByStepKey(pauseOf("split"));
    await rowsOn(
      database.url(),
      "UPDATE agboss_pauses SET status = 'taken' WHERE pause_id = 'split'",
    );

    await expect(
      store().cancelByTenantIdAndPauseId(
        "default",
        "split",
        PauseResolution.Cancelled,
        MID,
        RECIPIENTS,
      ),
    ).rejects.toThrow(
      "unreachable: 0 rows changed by a write of the pause split of default, read first under its row lock",
    );

    expect(await statusOf("split")).toBe("taken");
  });

  it("the channel asked fails the same way, with no notice written", async () => {
    await store().findOrCreateByStepKey(pauseOf("split-sent"));
    await rowsOn(
      database.url(),
      "UPDATE agboss_pauses SET status = 'taken' WHERE pause_id = 'split-sent'",
    );

    await expect(
      store().markSentByTenantIdAndPauseId("default", "split-sent", RECIPIENTS),
    ).rejects.toThrow(
      "unreachable: 0 rows changed by a write of the pause split-sent of default, read first under its row lock",
    );

    expect(
      await rowsOn(
        database.url(),
        "SELECT 1 FROM agboss_pause_notices WHERE pause_id = 'split-sent'",
      ),
    ).toEqual([]);
  });
});

describe("the channel asked", () => {
  it("of a pause that is not there is false, and writes nothing", async () => {
    expect(await store().markSentByTenantIdAndPauseId("default", "nobody", RECIPIENTS)).toBe(false);
    expect(await rowsOn(database.url(), "SELECT 1 FROM agboss_pause_notices")).toEqual([]);
  });

  it("twice writes its notices once: the second finds the pause sent", async () => {
    await store().findOrCreateByStepKey(expiringPauseOf("twice"));
    expect(await store().markSentByTenantIdAndPauseId("default", "twice", RECIPIENTS)).toBe(true);
    const mailboxes = await rowsOn(
      database.url(),
      "SELECT recipient, notices FROM agboss_pause_notices WHERE pause_id = 'twice' ORDER BY recipient",
    );

    expect(await store().markSentByTenantIdAndPauseId("default", "twice", RECIPIENTS)).toBe(true);

    expect(
      await rowsOn(
        database.url(),
        "SELECT recipient, notices FROM agboss_pause_notices WHERE pause_id = 'twice' ORDER BY recipient",
      ),
    ).toEqual(mailboxes);
  });
});

describe("the channel asked of a pause that was asked already", () => {
  it("changes nothing of it: not its reference, not its first poll, not its record", async () => {
    await store().findOrCreateByStepKey(expiringPauseOf("asked"));
    await store().markSentByTenantIdAndPauseId("default", "asked", RECIPIENTS, "ref-1", MID);
    const stored = () =>
      rowsOn(
        database.url(),
        "SELECT record, external_ref, next_poll_at FROM agboss_pauses WHERE pause_id = 'asked'",
      );
    const first = await stored();

    expect(
      await store().markSentByTenantIdAndPauseId("default", "asked", RECIPIENTS, "ref-2", LATER),
    ).toBe(true);

    expect(first).toMatchObject([{ external_ref: "ref-1", next_poll_at: MID.getTime() }]);
    expect(await stored()).toEqual(first);
  });
});

describe("marking a resolved pause taken", () => {
  it("of a pause that is not there changes nothing and does not fail", async () => {
    await expect(
      store().markTakenByTenantIdAndPauseId("default", "nobody"),
    ).resolves.toBeUndefined();
  });

  it("leaves a pause that is not resolved as it is", async () => {
    await store().findOrCreateByStepKey(pauseOf("still-pending"));

    await store().markTakenByTenantIdAndPauseId("default", "still-pending");

    expect(await statusOf("still-pending")).toBe(PauseStatus.Pending);
  });

  it("refuses a record whose status is none of the core's, naming the zod error", async () => {
    await store().findOrCreateByStepKey(pauseOf("odd-status"));
    await rowsOn(
      database.url(),
      "UPDATE agboss_pauses SET record = JSON_SET(record, '$.status', 'bogus') WHERE pause_id = 'odd-status'",
    );

    await expect(store().markTakenByTenantIdAndPauseId("default", "odd-status")).rejects.toThrow();
  });

  it("refuses a record that is not JSON, as a stored pause", async () => {
    await store().findOrCreateByStepKey(pauseOf("not-json"));
    await rowsOn(
      database.url(),
      "UPDATE agboss_pauses SET record = 'nope' WHERE pause_id = 'not-json'",
    );

    const thrown: unknown = await store()
      .markTakenByTenantIdAndPauseId("default", "not-json")
      .then(
        () => undefined,
        (error: unknown) => error,
      );

    expect(thrown).toBeInstanceOf(StoreError);
    expect(String(Object(thrown).message)).toContain("a stored pause is not readable");
  });
});

describe("a record read back", () => {
  it("that is not JSON is refused as a stored pause", async () => {
    await store().findOrCreateByStepKey(pauseOf("damaged"));
    await rowsOn(
      database.url(),
      "UPDATE agboss_pauses SET record = '{' WHERE pause_id = 'damaged'",
    );

    await expect(store().findByTenantIdAndPauseId("default", "damaged")).rejects.toThrow(
      "a stored pause is not readable: the text is not valid JSON",
    );
  });
});

describe("the step key's duplicate", () => {
  const taken = (errno: number, message: string): Error =>
    Object.assign(new Error(message), { errno });

  it("is a duplicate entry of the step key's unique index, and nothing else", () => {
    expect(
      isStepKeyTaken(taken(1062, "Duplicate entry 'x' for key 'agboss_pauses_step_key'")),
    ).toBe(true);
    expect(isStepKeyTaken(taken(1062, "Duplicate entry 'x' for key 'PRIMARY'"))).toBe(false);
    expect(isStepKeyTaken(taken(1048, "agboss_pauses_step_key"))).toBe(false);
    expect(isStepKeyTaken(new Error("agboss_pauses_step_key"))).toBe(false);
  });

  it("is never what is not an Error", () => {
    expect(isStepKeyTaken("agboss_pauses_step_key")).toBe(false);
    expect(isStepKeyTaken(undefined)).toBe(false);
    expect(isStepKeyTaken({ errno: 1062, message: "agboss_pauses_step_key" })).toBe(false);
  });
});
