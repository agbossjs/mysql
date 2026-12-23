import { MigrationSafety, type MigrationStepInfo } from "@agboss/core/stores";
import type { MigrationFile } from "./files.js";

/**
 * How a migration step stands to the previous build (agbossjs/agboss#1617, ADR-0034): the core's `MigrationSafety` and the
 * `minReaderVersion` an N-1 build must expect. A file says it in a header line of its own,
 * `-- agboss:safety online-safe min-reader 2` (0003 and later); the two files of 0.1.3 cannot be edited — their checksum is
 * in every migrated database — so theirs are written here. A step that says nothing is `stop-required` (fail-closed): the
 * instances stop before it is applied.
 */

const HEADER = /^-- agboss:safety (online-safe|stop-required) min-reader (\d+)$/mu;

/** The files of 0.1.3, by version: the baseline creates a database (nobody reads an older schema), 0002 only adds. */
const SHIPPED: ReadonlyMap<
  number,
  Pick<MigrationStepInfo, "safety" | "minReaderVersion">
> = new Map([
  [1, { safety: MigrationSafety.StopRequired, minReaderVersion: 0 }],
  [2, { safety: MigrationSafety.OnlineSafe, minReaderVersion: 1 }],
]);

/** The step a file is: its version, name and what the previous build survives of it. */
export function stepInfoOf(file: MigrationFile): MigrationStepInfo {
  const header = HEADER.exec(file.sql);
  const known =
    header === null
      ? SHIPPED.get(file.version)
      : {
          safety:
            header[1] === "online-safe" ? MigrationSafety.OnlineSafe : MigrationSafety.StopRequired,
          minReaderVersion: Number(header[2]),
        };
  return {
    version: file.version,
    name: file.name,
    ...(known ?? { safety: MigrationSafety.StopRequired, minReaderVersion: file.version }),
  };
}
