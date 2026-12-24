import { MigrationSafety } from "@agboss/core/stores";
import { MySqlStopRequiredError } from "../errors.js";
import type { MigrationFile } from "./files.js";
import { appliedVersionOf, type RecordedMigration } from "./history.js";
import { stepInfoOf } from "./step-safety.js";

/**
 * The names of the `pending` migrations that are not safe beside the previous build, on a database that has been migrated
 * before: what stops an `onlineOnly` run and what the live leases are looked at for (agbossjs/agboss#1104). None on a new
 * database: nobody reads an older schema there.
 */
export function stoppingSteps(
  pending: readonly MigrationFile[],
  history: readonly RecordedMigration[],
): readonly string[] {
  if (appliedVersionOf(history) === 0) return [];
  return pending
    .filter((file) => stepInfoOf(file).safety !== MigrationSafety.OnlineSafe)
    .map((file) => file.name);
}

/** `onlineOnly` (agbossjs/agboss#1617): refuses, before any step is applied, a run with a step the previous build does not survive. */
export function assertOnlineOnly(
  pending: readonly MigrationFile[],
  history: readonly RecordedMigration[],
): void {
  const steps = stoppingSteps(pending, history);
  if (steps.length > 0) throw new MySqlStopRequiredError({ steps });
}
