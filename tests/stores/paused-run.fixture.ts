import { readFileSync } from "node:fs";

/** A paused run (`paused-run.json`): `turnId`, a pending approval, a launch's group by `targets`. */
export const pausedRun: Record<string, unknown> = JSON.parse(
  readFileSync(new URL("./paused-run.json", import.meta.url), "utf8"),
);
