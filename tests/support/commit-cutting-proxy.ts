import { createConnection, createServer, type AddressInfo, type Socket } from "node:net";

/**
 * A TCP proxy between a pool and the MySQL server (agbossjs/mysql#4, the core's DatabaseProxy of
 * scenario 23 / 23c on the MySQL wire): it forwards everything, and once armed, on the first link
 * whose client bytes carried `marker` and then a `COMMIT`, it forwards that COMMIT — the server
 * applies it — and keeps the server's answer from the client: the link is ended with nothing
 * (`answer` undefined: the answer lost) or after `answer`'s bytes (an error packet of the proxy's
 * own, with the server's sequence id). Its URL is the server's with its own host and port.
 */
export interface CommitCuttingProxy {
  readonly url: string;
  /**
   * Arms one cut: the next COMMIT after `marker` on a link. `keepLink`: the server's answer is
   * swallowed and `answer` written in its place, the link left open (the client goes on using it).
   */
  arm(marker: string, answer?: (sequence: number) => Buffer, keepLink?: boolean): void;
  /** How many answers it kept from the client. */
  readonly cuts: number;
  close(): Promise<void>;
}

/** A MySQL ERR packet: `0xFF`, the errno, `#`, the SQLSTATE, the message; `sequence` its sequence id. */
export function errPacket(
  sequence: number,
  errno: number,
  sqlState: string,
  message: string,
): Buffer {
  const body = Buffer.concat([
    Buffer.from([0xff, errno & 0xff, errno >> 8]),
    Buffer.from(`#${sqlState}${message}`, "latin1"),
  ]);
  const header = Buffer.from([
    body.length & 0xff,
    (body.length >> 8) & 0xff,
    body.length >> 16,
    sequence,
  ]);
  return Buffer.concat([header, body]);
}

interface Armed {
  readonly marker: string;
  readonly answer: ((sequence: number) => Buffer) | undefined;
  readonly keepLink: boolean;
}

export async function commitCuttingProxy(serverUrl: string): Promise<CommitCuttingProxy> {
  const target = new URL(serverUrl);
  const sockets = new Set<Socket>();
  let armed: Armed | undefined;
  let cuts = 0;
  const server = createServer((client) => {
    const upstream = createConnection({ host: target.hostname, port: Number(target.port) });
    sockets.add(client).add(upstream);
    let sawMarker = false;
    let cutting: Armed | undefined;
    client.on("data", (chunk) => {
      const text = chunk.toString("latin1");
      if (armed !== undefined && text.includes(armed.marker)) sawMarker = true;
      if (armed !== undefined && sawMarker && /COMMIT/iu.test(text)) {
        cutting = armed;
        armed = undefined;
      }
      upstream.write(chunk);
    });
    upstream.on("data", (chunk) => {
      if (cutting === undefined) {
        client.write(chunk);
        return;
      }
      cuts += 1;
      const answer = cutting.answer?.(chunk[3] ?? 1);
      if (cutting.keepLink && answer !== undefined) {
        cutting = undefined;
        sawMarker = false;
        client.write(answer);
        return;
      }
      upstream.destroy();
      if (answer === undefined) client.destroy();
      else client.end(answer);
    });
    const close = (): void => {
      client.destroy();
      upstream.destroy();
    };
    client.on("error", close).on("close", close);
    upstream.on("error", close).on("close", close);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = new URL(serverUrl);
  url.hostname = "127.0.0.1";
  url.port = String((server.address() as AddressInfo).port);
  return {
    url: url.toString(),
    arm: (marker, answer, keepLink = false) => {
      armed = { marker, answer, keepLink };
    },
    get cuts() {
      return cuts;
    },
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) =>
        server.close(() => {
          resolve();
        }),
      );
    },
  };
}
