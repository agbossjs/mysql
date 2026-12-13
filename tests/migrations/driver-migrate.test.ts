import { secret } from "@agboss/core";
import type { ResolvedSettings } from "@agboss/core/stores";
import { describe, expect, it } from "vitest";
import { MySqlDriver, MySqlLiveLeasesError } from "../../src/index.js";
import { migrateWithDriver } from "../../src/driver.js";
import { revealing } from "../support/application-context.js";
import { freshDatabase, historyRowsOf, leaseOf } from "../support/migrations.js";

/** `agboss migrate db` (agbossjs/mysql#3): the driver's migration hook on its resolved settings. */
describe("MySqlDriver's migrate hook", () => {
  const resolvedOf = (url: string, tablePrefix?: string): ResolvedSettings => ({
    kind: "mysql",
    url: revealing(url),
    ...(tablePrefix === undefined ? {} : { tablePrefix }),
  });

  it("is the driver's migrate; it applies the baseline under the prefix, then nothing", async () => {
    const url = await freshDatabase();
    expect(MySqlDriver({ url: secret("MYSQL_URL") }).migrate).toBe(migrateWithDriver);

    const first = await migrateWithDriver(resolvedOf(url, "app_"), { allowLiveLeases: false });
    const second = await migrateWithDriver(resolvedOf(url, "app_"), { allowLiveLeases: false });

    expect(first).toEqual({ applied: ["baseline_0_1_3"] });
    expect(second).toEqual({ applied: [] });
    expect(await historyRowsOf(url, "app_")).toEqual(["1:baseline_0_1_3:applied"]);
  });

  it("passes the command's allowLiveLeases: a live lease with nothing pending refuses nothing", async () => {
    const url = await freshDatabase();
    await migrateWithDriver(resolvedOf(url), { allowLiveLeases: false });
    await leaseOf(url, { root: "run-1", holder: "pod-a" });

    await expect(migrateWithDriver(resolvedOf(url), { allowLiveLeases: true })).resolves.toEqual({
      applied: [],
    });
    expect(MySqlLiveLeasesError.code).toBe("mysql.live-leases");
  });
});
