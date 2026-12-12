import mysql from "mysql2/promise";

/**
 * Every test of this repository runs against a real MySQL: `AGBOSS_MYSQL_TEST_URL` names it (a user
 * that may create and drop databases). Without it — or when it does not answer — the run fails here,
 * before any test, saying how to start one; a test is never skipped.
 */
const HOW_TO = `start one and export its URL, e.g.
  docker run -d --name agboss-mysql-test --cpus 2 --memory 2g -e MYSQL_ROOT_PASSWORD=pw -p 33306:3306 mysql:8.4
  export AGBOSS_MYSQL_TEST_URL=mysql://root:pw@127.0.0.1:33306`;

export default async function requireMySql(): Promise<void> {
  const url = process.env.AGBOSS_MYSQL_TEST_URL;
  if (url === undefined || url === "")
    throw new Error(`AGBOSS_MYSQL_TEST_URL is not set: the tests need a MySQL — ${HOW_TO}`);
  let connection: mysql.Connection | undefined;
  try {
    connection = await mysql.createConnection({ uri: url });
    await connection.query("SELECT 1");
  } catch (error) {
    throw new Error(`AGBOSS_MYSQL_TEST_URL does not answer (${String(error)}) — ${HOW_TO}`);
  } finally {
    await connection?.end().catch(() => undefined);
  }
}
