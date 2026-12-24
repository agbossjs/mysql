/**
 * agbossjs/mysql#4 (agbossjs/agboss#691) — the release workflow publishes `@agboss/mysql` only on
 * its own tag, at its own version, on the published core its peer dependency names, never a private
 * package, and only after CI passed on a push of that exact commit (`scripts/release/release-plan.mjs`,
 * `scripts/release/ci-gate.mjs`). The workflow publishes with the `NPM_TOKEN` secret of the `npm` environment.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const repo = new URL("../../", import.meta.url).pathname;

interface Problem {
  readonly problem: string;
  readonly isReleaseMoment: boolean;
}
interface Pkg {
  readonly name: string;
  readonly version: string;
  readonly private?: boolean;
  readonly peerDependencies?: Record<string, string>;
  readonly devDependencies?: Record<string, string>;
}
interface Pin {
  readonly source?: string;
  readonly frameworkSha: string;
  readonly version: string;
}
interface Release {
  readonly releaseProblemsOf: (input: {
    readonly tag: string | undefined;
    readonly pkg: Pkg;
    readonly pin: Pin;
    readonly publishedCoreVersions: readonly string[];
  }) => readonly Problem[];
  readonly blockingProblemsOf: (
    problems: readonly Problem[],
    options: { readonly isDryRun: boolean },
  ) => readonly Problem[];
  readonly versionOfTag: (tag: string, name: string) => string | undefined;
}
interface Gate {
  readonly ciVerdictOf: (
    runs: readonly { head_sha: string; event: string; status: string; conclusion: string | null }[],
    sha: string,
  ) => string;
}

const plan = (await import(`${repo}scripts/release/release-plan.mjs`)) as Release;
const gate = (await import(`${repo}scripts/release/ci-gate.mjs`)) as Gate;

const releasePin: Pin = { source: "registry", frameworkSha: "a".repeat(40), version: "0.1.3" };
const ready: Pkg = {
  name: "@agboss/mysql",
  version: "0.1.3",
  peerDependencies: { "@agboss/core": "^0.1.3" },
  devDependencies: { "@agboss/core": "0.1.3" },
};

describe("the release plan", () => {
  it("a release tag names the package's own version", () => {
    expect(plan.versionOfTag("mysql-v0.1.3", "@agboss/mysql")).toBe("0.1.3");
    expect(plan.versionOfTag("postgres-v0.1.3", "@agboss/mysql")).toBeUndefined();
    expect(plan.versionOfTag("mysql-v0.1", "@agboss/mysql")).toBeUndefined();
  });

  it("a package on its published core, at the tag's version, is ready", () => {
    expect(
      plan.releaseProblemsOf({
        tag: "mysql-v0.1.3",
        pkg: ready,
        pin: releasePin,
        publishedCoreVersions: ["0.1.3"],
      }),
    ).toEqual([]);
  });

  it("refuses another tag, an unpublished core, a peer of another core and a private package", () => {
    const problems = plan.releaseProblemsOf({
      tag: "mysql-v0.1.4",
      pkg: { ...ready, private: true, peerDependencies: { "@agboss/core": "0.1.3" } },
      pin: releasePin,
      publishedCoreVersions: ["0.1.2"],
    });
    expect(problems.map((found) => found.problem)).toEqual([
      "the tag mysql-v0.1.4 is not mysql-v0.1.3, the package's version",
      "the peer dependency @agboss/core is 0.1.3, not ^0.1.3 (the core it is tested on)",
      "@agboss/core@0.1.3 is not on npm: publish the core first",
      "package.json says private: true: npm refuses to publish it",
    ]);
    // a dry run stops only on the timeless problem; a publish on all of them
    expect(plan.blockingProblemsOf(problems, { isDryRun: true })).toHaveLength(1);
    expect(plan.blockingProblemsOf(problems, { isDryRun: false })).toHaveLength(4);
  });

  it("refuses a core that is no exact version (a range, a commit)", () => {
    const problems = plan.releaseProblemsOf({
      tag: undefined,
      pkg: { ...ready, devDependencies: { "@agboss/core": "^0.1.3" } },
      pin: releasePin,
      publishedCoreVersions: ["0.1.3"],
    });
    expect(problems[0]?.problem).toBe(
      "the devDependency @agboss/core is ^0.1.3, not an exact X.Y.Z from npm",
    );
    expect(problems[0]?.isReleaseMoment).toBe(false);
  });
});

describe("the pin", () => {
  it("a commit pin, or a pin of another core, is a problem of the release moment only", () => {
    const problemsOf = (pin: Pin) =>
      plan.releaseProblemsOf({
        tag: undefined,
        pkg: ready,
        pin,
        publishedCoreVersions: ["0.1.3"],
      });
    expect(problemsOf({ ...releasePin, source: "commit" })).toEqual([
      {
        problem: expect.stringMatching(/takes @agboss\/core from commit.*--registry 0\.1\.3/u),
        isReleaseMoment: true,
      },
    ]);
    expect(problemsOf({ ...releasePin, version: "0.1.4" })).toEqual([
      {
        problem: ".agboss-version.json pins @agboss/core 0.1.4, not 0.1.3",
        isReleaseMoment: true,
      },
    ]);
  });
});

describe("the CI gate", () => {
  const sha = "a".repeat(40);
  it("only a successful push run of the exact commit passes; a running one waits", () => {
    const run = (status: string, conclusion: string | null, event = "push", head = sha) => ({
      head_sha: head,
      event,
      status,
      conclusion,
    });
    expect(gate.ciVerdictOf([run("completed", "success")], sha)).toBe("passed");
    expect(gate.ciVerdictOf([run("in_progress", null)], sha)).toBe("pending");
    expect(gate.ciVerdictOf([run("completed", "failure")], sha)).toBe("failed");
    expect(gate.ciVerdictOf([run("completed", "success", "pull_request")], sha)).toBe("missing");
    expect(gate.ciVerdictOf([run("completed", "success", "push", "b".repeat(40))], sha)).toBe(
      "missing",
    );
  });
});

describe("the release workflow", () => {
  // its steps, not its comments
  const workflow = readFileSync(`${repo}.github/workflows/release.yml`, "utf8")
    .split("\n")
    .filter((line) => !/^\s*#/u.test(line))
    .join("\n");
  it("publishes with the npm environment's NPM_TOKEN: registry-url, NODE_AUTH_TOKEN, provenance", () => {
    expect(workflow).toMatch(/environment: npm\n/u);
    expect(workflow).toMatch(/registry-url: https:\/\/registry\.npmjs\.org/u);
    expect(workflow).toMatch(/NODE_AUTH_TOKEN: \$\{\{ secrets\.NPM_TOKEN \}\}/u);
    expect(workflow).toMatch(/id-token: write/u);
    expect(workflow).toMatch(/npm publish --provenance --access public/u);
    expect(workflow).not.toMatch(/OIDC|11\.5\.1/u);
  });

  it("builds the dry run on the pinned core, a commit of it too, before the package is built", () => {
    const dryRun = workflow.slice(
      workflow.indexOf("\n  dry-run:"),
      workflow.indexOf("\n  publish:"),
    );
    const steps = ["ref: ${{ steps.pin.outputs.sha }}", "npm ci", "npm run pack:framework"];
    const order = [...steps, "npm run install:packed", "run: npm run build"].map((step) =>
      dryRun.indexOf(step),
    );
    expect(order).not.toContain(-1);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });
});
