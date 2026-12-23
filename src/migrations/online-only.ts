import { MigrationSafety } from "@agboss/core/stores";
import { MySqlStopRequiredError } from "../errors.js";
import type { MigrationFile } from "./files.js";
import { appliedVersionOf, type RecordedMigration } from "./history.js";
import { stepInfoOf } from "./step-safety.js";

/**
 * `onlineOnly` (agbossjs/agboss#1617): refuses before any step is applied when one of the `pending` migrations is not
 * safe beside the previous build — on a database that has been migrated before. A new database is never refused: nobody
 * reads an older schema there.
 */
export function assertOnlineOnly(
  pending: readonly MigrationFile[],
  history: readonly RecordedMigration[],
): void {
  if (appliedVersionOf(history) === 0) return;
  const steps = pending
    .filter((file) => stepInfoOf(file).safety !== MigrationSafety.OnlineSafe)
    .map((file) => file.name);
  if (steps.length > 0) throw new MySqlStopRequiredError({ steps });
}
