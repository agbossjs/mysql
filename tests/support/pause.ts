import { randomUUID } from "node:crypto";
import { createServer } from "node:net";
import { onDatabase, urlOnDatabase } from "./database.js";
import { outputOf } from "./process.js";

/**
 * A server of the stop tests' own (agbossjs/agboss#923, #954): a MySQL container started for the
 * test file, capped (`--cpus 1`, a memory limit), paused with `docker pause` (the server stops
 * answering, its sockets stay open — a hung network, a frozen server) and removed after. Without
 * Docker the tests are skipped. Nothing else shares it, so pausing it disturbs no other test.
 */
const docker = async (...args: string[]): Promise<string> =>
  (await outputOf("docker", args)).trim();

export const HAS_DOCKER = await docker("info").then(
  () => true,
  () => false,
);

/** A free TCP port of the host. */
export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      server.close(() => {
        resolve(port);
      });
    });
  });
}

export const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/** Runs `probe` until it passes (a server booting), up to `tries` seconds. */
async function untilReady(probe: () => Promise<unknown>, tries = 90): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await probe();
      return;
    } catch (error) {
      if (attempt >= tries) throw error;
      await sleep(1000);
    }
  }
}

/** The database of the container, as `testDatabase` makes one: a new server holds none, and the migrations need one. */
const DATABASE = "agboss_stop";

/** The container a test file pauses. */
export interface PausableServer {
  readonly url: string;
  pause(): Promise<void>;
  unpause(): Promise<void>;
  remove(): Promise<void>;
}

/** A MySQL 8.4 in its own container, ready (the entrypoint's temporary server is gone first). */
export async function startMySql(): Promise<PausableServer> {
  const name = `agboss-954-mysql-${randomUUID()}`;
  const port = await freePort();
  await docker(
    ...["run", "-d", "--name", name, "--cpus", process.env.AGBOSS_PAUSE_CPUS ?? "1"],
    ...["--memory", "1g", "-e", "MYSQL_ROOT_PASSWORD=pw", "-p", `127.0.0.1:${String(port)}:3306`],
    "mysql:8.4",
  );
  // the image starts a temporary server on a socket, then the real one on TCP: ping over TCP
  const ping = async (): Promise<void> => {
    await docker(
      "exec",
      name,
      "mysqladmin",
      "ping",
      "-h",
      "127.0.0.1",
      "-uroot",
      "-ppw",
      "--silent",
    );
  };
  await untilReady(ping);
  await sleep(3000);
  await untilReady(ping);
  const server = `mysql://root:pw@127.0.0.1:${String(port)}?allowPublicKeyRetrieval=true`;
  await onDatabase(server, [
    `CREATE DATABASE ${DATABASE} CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin`,
  ]);
  return {
    url: urlOnDatabase(server, DATABASE),
    pause: async () => {
      await docker("pause", name);
    },
    unpause: async () => {
      // not paused: nothing to undo
      await docker("unpause", name).catch(() => undefined);
    },
    remove: async () => {
      // already gone: nothing to remove
      await docker("rm", "-f", name).catch(() => undefined);
    },
  };
}

/** Unhandled rejections seen from now on (the late failure of an abandoned call must not be one). */
export function watchUnhandled(): { readonly seen: unknown[]; stop(): void } {
  const seen: unknown[] = [];
  const onUnhandled = (reason: unknown): void => {
    seen.push(reason);
  };
  process.on("unhandledRejection", onUnhandled);
  return {
    seen,
    stop: () => {
      process.off("unhandledRejection", onUnhandled);
    },
  };
}
