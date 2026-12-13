import type { DriverTimeouts, ResolvedSettings } from "@agboss/core/stores";
import { SchemaSetup } from "@agboss/core/stores";
import { z } from "zod";
import { MySqlSettingsError } from "../errors.js";
import {
  checkedPoolSizeOf,
  checkedTablePrefixOf,
  checkedTimeoutOf,
  type MySqlConnectionSettings,
} from "./settings.js";

/**
 * The settings `MySqlDriver` resolved: its options with the `secret(…)` of the URL revealed and the
 * `env(…)` of the prefix read, the durations in `Milliseconds` (`DriverTimeouts`), read once at
 * start. What `MySqlConnection` makes its pool of.
 */

/** A `Secret` of the resolved settings: only `reveal()` gives its value. */
const Revealing = z.custom<{ reveal(): string }>(
  (value) =>
    typeof value === "object" &&
    value !== null &&
    "reveal" in value &&
    typeof value.reveal === "function",
  { error: "the driver's url must be a secret(…)" },
);

const Resolved = z.object({
  kind: z.literal("mysql"),
  url: Revealing,
  tablePrefix: z.string().optional(),
  poolSize: z.number().optional(),
  schemaSetup: z.enum(SchemaSetup).optional(),
  commandTimeout: z.number().optional(),
  idleInTransactionTimeout: z.number().optional(),
});

/** The timeouts of the driver's options the connection uses, as settings fields. */
export const timeoutSettingsOf = (
  timeouts: DriverTimeouts | undefined,
): Record<string, number> => ({
  ...(timeouts?.commandTimeout === undefined ? {} : { commandTimeout: timeouts.commandTimeout }),
  ...(timeouts?.idleInTransactionTimeout === undefined
    ? {}
    : { idleInTransactionTimeout: timeouts.idleInTransactionTimeout }),
});

/** The connection settings of a driver's resolved settings; `MySqlSettingsError` for one that is none. */
export function settingsOfResolved(resolved: ResolvedSettings): MySqlConnectionSettings {
  const parsed = Resolved.safeParse(resolved);
  if (!parsed.success)
    throw new MySqlSettingsError({
      message: `the MySQL driver's settings are wrong — ${parsed.error.issues.map((issue) => issue.message).join("; ")}`,
    });
  const url = parsed.data.url.reveal();
  if (url.length === 0) throw new MySqlSettingsError({ message: "the driver's url is empty" });
  return {
    url,
    tablePrefix: checkedTablePrefixOf(parsed.data.tablePrefix),
    poolSize: checkedPoolSizeOf(parsed.data.poolSize),
    schemaSetup: parsed.data.schemaSetup,
    commandTimeout: checkedTimeoutOf("commandTimeout", parsed.data.commandTimeout),
    idleInTransactionTimeout: checkedTimeoutOf(
      "idleInTransactionTimeout",
      parsed.data.idleInTransactionTimeout,
    ),
  };
}
