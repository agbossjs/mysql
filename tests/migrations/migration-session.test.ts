import { createConnection, createServer, type Socket } from "node:net";
import { ZodError } from "zod";
import { describe, expect, it } from "vitest";
import { MySqlUnsupportedVersionError } from "../../src/index.js";
import { underLock } from "../../src/migrations/migration-lock.js";
import { MigrationSession } from "../../src/migrations/migration-session.js";
import { fakeServer } from "../support/fake-server.js";
import { connectionTo, freshDatabase, rejectionOf } from "../support/migrations.js";

/**
 * The run's own connection (agbossjs/mysql#3) and the lock it holds: its session as the stores'
 * (collation, one statement per call), its rows refused when a statement answers none, the lock
 * released on it whether the work resolved or failed, and a connection refused at the version check
 * closed, never left open.
 */

const LOCK = { name: "agboss_migrate_session_test", waitSeconds: 1, signal: undefined };

/** Whether the lock is free, seen from another connection. */
async function isFree(url: string): Promise<boolean> {
  const connection = await connectionTo(url);
  try {
    const [rows] = await connection.query("SELECT IS_FREE_LOCK(?) AS free", [LOCK.name]);
    return (rows as { free: number }[])[0]?.free === 1;
  } finally {
    await connection.end();
  }
}

/** `work` on a session to a fresh database, ended after. */
async function onSession(
  work: (session: MigrationSession, url: string) => Promise<void>,
): Promise<void> {
  const url = await freshDatabase();
  const session = await MigrationSession.open(url, "");
  try {
    await work(session, url);
  } finally {
    await session.end();
  }
}

describe("MigrationSession", () => {
  it("is in the stores' collation and sends one statement per call", async () => {
    await onSession(async (session) => {
      expect(await session.rows("SELECT @@collation_connection AS collation")).toEqual([
        { collation: "utf8mb4_0900_bin" },
      ]);
      await expect(session.execute("SELECT 1; SELECT 2")).rejects.toThrow(/syntax/u);
    });
  });

  it("rows of a statement that answers none are refused, never read as no rows", async () => {
    await onSession(async (session) => {
      await expect(session.rows("DO 1")).rejects.toBeInstanceOf(ZodError);
    });
  });

  it("a server refused at the version check: its connection is closed", async () => {
    const server = await fakeServer("8.0.21");
    const open = new Set<Socket>();
    const proxy = createServer((client) => {
      open.add(client);
      const upstream = createConnection(Number(new URL(server.url).port), "127.0.0.1");
      client.pipe(upstream).pipe(client);
      client.on("error", () => undefined);
      upstream.on("error", () => undefined);
      client.on("close", () => {
        open.delete(client);
        upstream.destroy();
      });
    });
    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
    const address = proxy.address();
    const url = new URL(server.url);
    url.port = String(typeof address === "object" && address !== null ? address.port : 0);
    try {
      await expect(MigrationSession.open(url.toString(), "")).rejects.toBeInstanceOf(
        MySqlUnsupportedVersionError,
      );
      for (let look = 0; look < 200 && open.size > 0; look += 1)
        await new Promise((resolve) => setTimeout(resolve, 10));
      expect(open.size).toBe(0);
    } finally {
      for (const socket of open) socket.destroy();
      await new Promise((resolve) => proxy.close(resolve));
      await server.close();
    }
  });
});

describe("underLock", () => {
  it("releases the lock on the same session after the work: the session goes on", async () => {
    await onSession(async (session, url) => {
      expect(await underLock(session, LOCK, async () => isFree(url))).toBe(false);

      expect(await isFree(url)).toBe(true);
      expect(await session.rows("SELECT 1 AS one")).toEqual([{ one: 1 }]);
    });
  });

  it("releases the lock after a work that failed, and rejects with the work's error", async () => {
    await onSession(async (session, url) => {
      const failure = await rejectionOf(
        underLock(session, LOCK, async () => {
          throw new Error("the work failed");
        }),
      );

      expect(String(failure)).toContain("the work failed");
      expect(await isFree(url)).toBe(true);
      expect(await session.rows("SELECT 1 AS one")).toEqual([{ one: 1 }]);
    });
  });

  it("a release that fails after the work fails the run: nothing taken as done that did not end cleanly", async () => {
    await onSession(async (session, url) => {
      const [own] = (await session.rows("SELECT CONNECTION_ID() AS id")) as { id: number }[];
      const killer = await connectionTo(url);
      try {
        const failure = await rejectionOf(
          underLock(session, LOCK, async () => {
            await killer.query(`KILL ${String(own?.id)}`);
          }),
        );
        expect(failure).toBeInstanceOf(Error);
      } finally {
        await killer.end();
      }
      expect(await isFree(url)).toBe(true);
    });
  });
});
