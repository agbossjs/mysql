import type { MySqlPool } from "../../src/connection/pool.js";
import type { Answer, Parameters, Session } from "../../src/connection/session.js";

/** One statement a recording transaction sent: its text (spaces collapsed) and its parameters. */
export interface Sent {
  readonly sql: string;
  readonly values: Parameters;
}

/** What a recording transaction answers in place of the server, by a text the statement contains. */
export type Faked = (sql: string) => Answer | undefined;

/** The answer of a statement that read these rows. */
export const rowsAnswer = (rows: readonly unknown[]): Answer => ({
  rows,
  affectedRows: 0,
  insertId: 0,
});

/** A session whose statements are recorded in `sent`; `faked` may answer one in place of the server. */
export function recordingSession(
  session: Session,
  sent: Sent[],
  faked: Faked = () => undefined,
): Session {
  return new Proxy(session, {
    get(target, property) {
      if (property !== "run") return bound(target, property);
      return (sql: string, values: Parameters = []): Promise<Answer> => {
        sent.push({ sql: sql.replace(/\s+/gu, " ").trim(), values });
        const answer = faked(sql);
        return answer === undefined ? target.run(sql, values) : Promise.resolve(answer);
      };
    },
  });
}

/** The pool whose transactions (long ones too) are `recordingSession`s. */
export function recordingPool(
  pool: MySqlPool,
  sent: Sent[],
  faked: Faked = () => undefined,
): MySqlPool {
  return new Proxy(pool, {
    get(target, property) {
      if (property === "inLongTransaction")
        return <T>(work: (session: Session) => Promise<T>): Promise<T> =>
          target.inLongTransaction((session) => work(recordingSession(session, sent, faked)));
      if (property === "inTransaction")
        return <T>(work: (session: Session) => Promise<T>): Promise<T> =>
          target.inTransaction((session) => work(recordingSession(session, sent, faked)));
      return bound(target, property);
    },
  });
}

function bound(target: object, property: string | symbol): unknown {
  const value: unknown = Reflect.get(target, property, target);
  return typeof value === "function" ? value.bind(target) : value;
}
