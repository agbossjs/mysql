/**
 * agbossjs/agboss#954 AC3 — an application's stop against a MySQL server gone quiet (`docker
 * pause`: sockets open, nothing answered): an `execute()` blocked in a store call the server never
 * answers settles with `ApplicationStoppingError` (`app.stopping`) by the end of `close({ timeout })`
 * — never pending, never the driver's raw error — and nothing rejects unhandled. The server is a
 * container of the test's own (`tests/support/pause.ts`); without Docker, skipped.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { ApplicationStoppingError, createApp } from "@agboss/core";
import { seconds } from "@agboss/core/units";
import { migrateMySql } from "../../src/index.js";
import { StopApplication, StopBatchStart } from "../fixtures/stop/stop.application.js";
import {
  HAS_DOCKER,
  type PausableServer,
  sleep,
  startMySql,
  watchUnhandled,
} from "../support/pause.js";

let server: PausableServer;
beforeAll(async () => {
  if (!HAS_DOCKER) return;
  server = await startMySql();
  await migrateMySql({ url: server.url });
  process.env.AGBOSS_STOP_DATABASE_URL = server.url;
}, 180_000);
afterEach(async () => {
  if (HAS_DOCKER) await server.unpause();
});
afterAll(async () => {
  if (HAS_DOCKER) await server.remove();
});

describe.skipIf(!HAS_DOCKER)("#954 AC3: an abandoned execute() settles with a typed error", () => {
  it("an execute() blocked in a store call the server never answers settles with ApplicationStoppingError (app.stopping) by the end of close() — never pending, never the driver's raw error", async () => {
    const unhandled = watchUnhandled();
    try {
      const app = await createApp(StopApplication);
      const outcome = app.execute(StopBatchStart, [{ name: "a" }, { name: "b" }] as never).then(
        (): unknown => "resolved",
        (error: unknown): unknown => error,
      );
      await sleep(1500);
      await server.pause();
      await sleep(1000);

      await app.close({ timeout: seconds(5) });
      const settled = await Promise.race([outcome, sleep(500).then((): unknown => "pending")]);

      expect(settled).toBeInstanceOf(ApplicationStoppingError);
      expect(settled).toMatchObject({ code: "app.stopping" });
      expect(unhandled.seen).toEqual([]);
    } finally {
      unhandled.stop();
      await server.unpause();
    }
  }, 90_000);
});
