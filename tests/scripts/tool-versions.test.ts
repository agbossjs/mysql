/**
 * agbossjs/agboss#1628 — the development tools are exact versions, the ones the lockfile holds.
 * `install:packed` and `install:published` resolve the ranges of package.json and do not read the
 * lockfile, so behind a range a new release of a linter or a formatter turns CI red with no change
 * in this repository. A tool moves in a pull request, in package.json and the lockfile together.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

interface Manifest {
  readonly devDependencies: Readonly<Record<string, string>>;
}
interface Lockfile {
  readonly packages: Readonly<Record<string, { readonly version?: string } | undefined>>;
}
const read = (file: string): unknown =>
  JSON.parse(readFileSync(new URL(`../../${file}`, import.meta.url), "utf8"));

const { devDependencies } = read("package.json") as Manifest;
const { packages } = read("package-lock.json") as Lockfile;

describe("the development tools do not move by themselves", () => {
  it.each(Object.entries(devDependencies))("%s %s is exact, as in the lockfile", (name, asked) => {
    expect(asked).toMatch(/^\d+\.\d+\.\d+(?:-[\w.]+)?$/u);
    expect(asked).toBe(packages[`node_modules/${name}`]?.version);
  });
});
