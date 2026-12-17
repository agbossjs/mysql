import type { AddressInfo } from "node:net";
import mysql from "mysql2";

/**
 * A server that speaks the MySQL protocol and answers as `version` (its handshake banner and
 * `SELECT VERSION()`), every other statement with an OK: what a MariaDB or an old MySQL looks like
 * to the driver, without one running. Its URL, and a close.
 */
export interface FakeServer {
  readonly url: string;
  /** The statements the server was sent, in order. */
  readonly statements: readonly string[];
  /** How many client connections are open now. */
  readonly open: number;
  close(): Promise<void>;
}

const VERSION_COLUMN = {
  catalog: "def",
  schema: "",
  table: "",
  orgTable: "",
  name: "version",
  orgName: "",
  characterSet: 33,
  columnLength: 384,
  columnType: 253,
  flags: 0,
  decimals: 0,
};

/** A statement the server answers with an error instead of an OK: `match`ed by its text, `errno` the error's number. */
export interface FakeFailure {
  readonly match: RegExp;
  readonly errno: number;
  readonly message: string;
}

export async function fakeServer(version: string, failure?: FakeFailure): Promise<FakeServer> {
  const statements: string[] = [];
  let open = 0;
  const server = mysql.createServer((connection) => {
    open += 1;
    (Reflect.get(connection, "stream") as NodeJS.EventEmitter).once("close", () => {
      open -= 1;
    });
    connection.serverHandshake({
      protocolVersion: 10,
      serverVersion: version,
      connectionId: 1,
      statusFlags: 2,
      characterSet: 8,
      capabilityFlags: 0xffffff ^ 0x800 ^ 0x8000000,
      authCallback: (_params: unknown, done: (error: null) => void) => {
        done(null);
      },
    });
    connection.on("query", (sql: string) => {
      statements.push(sql);
      if (/VERSION\(\)/iu.test(sql))
        connection.writeTextResult([{ version }], [VERSION_COLUMN] as never);
      else if (failure?.match.test(sql) === true)
        connection.writeError({ code: failure.errno, message: failure.message });
      else connection.writeOk();
    });
    connection.on("error", () => undefined);
  });
  const inner = Reflect.get(server, "_server") as {
    address(): AddressInfo;
    listen(port: number, host: string, done: () => void): void;
  };
  await new Promise<void>((resolve) => {
    inner.listen(0, "127.0.0.1", resolve);
  });
  const { port } = inner.address();
  return {
    url: `mysql://root:pw@127.0.0.1:${String(port)}/app`,
    statements,
    get open() {
      return open;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      }),
  };
}
