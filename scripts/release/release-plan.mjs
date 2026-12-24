#!/usr/bin/env node
// The release plan of @agboss/mysql (agbossjs/mysql#4), after agbossjs/postgres's (agbossjs/agboss#691):
// what a release may publish, checked before anything is. The tag `mysql-vX.Y.Z` is the package's
// version; the train's order holds — the `@agboss/core` the package is built and tested against (its
// devDependency, an exact version from npm: this repository installs the published core, never a
// commit of it) is on npm and is the one the peer dependency names (`^X.Y.Z`); and the package is not
// `private` (npm refuses to publish one). A publish refuses on any problem; a dry run (`--dry-run`, on
// pull requests) prints them and stops only on those that do not depend on the release moment.
//   node scripts/release/release-plan.mjs --tag mysql-v0.1.3   # the publish job
//   node scripts/release/release-plan.mjs --dry-run            # the dry run
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const VERSION = /^\d+\.\d+\.\d+$/u;

/** The tag prefix of a package's releases: `mysql-v` for `@agboss/mysql`. */
export function tagPrefixOf(name) {
  return `${name.replace(/^@agboss\//u, "")}-v`;
}

/** The version a tag of package `name` names, or `undefined` when it is no release tag of it. */
export function versionOfTag(tag, name) {
  const prefix = tagPrefixOf(name);
  if (!tag.startsWith(prefix)) return undefined;
  const version = tag.slice(prefix.length);
  return VERSION.test(version) ? version : undefined;
}

/**
 * Every problem of a release: `{ problem, isReleaseMoment }` — the second when it is expected before
 * the release moment (a dry run reports it and goes on). `tag` is `undefined` in a dry run.
 */
export function releaseProblemsOf({ tag, pkg, pin, publishedCoreVersions }) {
  const problems = [];
  const add = (problem, isReleaseMoment = false) => problems.push({ problem, isReleaseMoment });
  if (!VERSION.test(pkg.version)) add(`package.json version ${pkg.version} is not X.Y.Z`);
  if (tag !== undefined && versionOfTag(tag, pkg.name) !== pkg.version)
    add(`the tag ${tag} is not ${tagPrefixOf(pkg.name)}${pkg.version}, the package's version`);
  coreProblemsOf(pkg, publishedCoreVersions, add);
  pinProblemsOf(pkg, pin, add);
  if (pkg.private === true) add("package.json says private: true: npm refuses to publish it", true);
  return problems;
}

/** The core's problems: an exact published devDependency, the one the peer dependency names. */
function coreProblemsOf(pkg, publishedCoreVersions, add) {
  const core = pkg.devDependencies?.["@agboss/core"];
  if (core === undefined || !VERSION.test(core))
    add(`the devDependency @agboss/core is ${String(core)}, not an exact X.Y.Z from npm`);
  const peer = pkg.peerDependencies?.["@agboss/core"];
  if (peer !== `^${String(core)}`)
    add(
      `the peer dependency @agboss/core is ${String(peer)}, not ^${String(core)} (the core it is tested on)`,
      true,
    );
  if (core !== undefined && !publishedCoreVersions.includes(core))
    add(`@agboss/core@${core} is not on npm: publish the core first`, true);
}

/** The pin (`.agboss-version.json`) is the published core the package is tested on, not a commit. */
function pinProblemsOf(pkg, pin, add) {
  const core = pkg.devDependencies?.["@agboss/core"];
  if (pin.source !== "registry")
    add(
      `.agboss-version.json takes @agboss/core from ${pin.source ?? "a commit"}: pin the published core first (node scripts/pin-framework.mjs --registry ${String(core)})`,
      true,
    );
  else if (pin.version !== core)
    add(`.agboss-version.json pins @agboss/core ${String(pin.version)}, not ${String(core)}`, true);
}

/** The problems that stop this run: all of them for a publish, only the timeless ones for a dry run. */
export function blockingProblemsOf(problems, { isDryRun }) {
  return isDryRun ? problems.filter((found) => !found.isReleaseMoment) : problems;
}

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

/** The versions of `@agboss/core` on npm (none when the registry does not know it). */
function publishedCoreVersions() {
  try {
    const out = execFileSync("npm", ["view", "@agboss/core", "versions", "--json"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    const versions = JSON.parse(out);
    return Array.isArray(versions) ? versions : [versions];
  } catch {
    return [];
  }
}

function main(args) {
  const isDryRun = args.includes("--dry-run");
  const at = args.indexOf("--tag");
  const tag = at === -1 ? undefined : args[at + 1];
  if (!isDryRun && tag === undefined) throw new Error("--tag mysql-vX.Y.Z or --dry-run");
  const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  const pin = JSON.parse(readFileSync(join(ROOT, ".agboss-version.json"), "utf8"));
  const problems = releaseProblemsOf({
    tag,
    pkg,
    pin,
    publishedCoreVersions: publishedCoreVersions(),
  });
  for (const { problem, isReleaseMoment } of problems)
    console.log(
      `[release-plan] ${isDryRun && isReleaseMoment ? "at release:" : "problem:"} ${problem}`,
    );
  if (blockingProblemsOf(problems, { isDryRun }).length > 0) return 1;
  console.log(
    `[release-plan] ${pkg.name}@${pkg.version} (${tagPrefixOf(pkg.name)}${pkg.version}) on @agboss/core@${pkg.devDependencies["@agboss/core"]}: ${isDryRun ? "the dry run goes on" : "ready to publish"}`,
  );
  return 0;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(`[release-plan] ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
