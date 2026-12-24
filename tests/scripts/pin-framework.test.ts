/**
 * agbossjs/agboss#691 — `scripts/pin-framework.mjs` writes `.agboss-version.json`: a commit of the
 * core between releases (`--sha`), the published core at a release (`--registry`).
 */
import { describe, expect, it } from "vitest";

const repo = new URL("../../", import.meta.url).pathname;

interface Pin {
  readonly repository?: string;
  readonly source: string;
  readonly frameworkSha: string;
  readonly version: string;
}
const pinning = (await import(`${repo}scripts/pin-framework.mjs`)) as {
  readonly pinOf: (
    current: Pin,
    args: readonly string[],
    gitHeadOf: (version: string) => string | undefined,
  ) => Pin;
};

const SHA = "a".repeat(40);
const OTHER = "b".repeat(40);
const releasePin: Pin = { source: "registry", frameworkSha: SHA, version: "0.1.3" };
const commitPin: Pin = { ...releasePin, source: "commit", frameworkSha: OTHER };

describe("the pin", () => {
  it("--registry pins the published version at the commit npm recorded", () => {
    expect(pinning.pinOf(commitPin, ["--registry", "0.1.4"], () => SHA)).toEqual({
      source: "registry",
      frameworkSha: SHA,
      version: "0.1.4",
    });
    expect(pinning.pinOf(commitPin, ["--registry", "0.1.4"], () => undefined).frameworkSha).toBe(
      OTHER,
    );
  });

  it("--sha pins a commit again, keeping the version unless --version is given", () => {
    expect(pinning.pinOf(releasePin, ["--sha", OTHER], () => undefined)).toEqual({
      source: "commit",
      frameworkSha: OTHER,
      version: "0.1.3",
    });
    expect(
      pinning.pinOf(releasePin, ["--sha", OTHER, "--version", "0.1.4"], () => SHA).version,
    ).toBe("0.1.4");
  });

  it("exactly one of the two, each well formed", () => {
    expect(() => pinning.pinOf(commitPin, [], () => SHA)).toThrow(/one of --sha/u);
    expect(() =>
      pinning.pinOf(commitPin, ["--sha", OTHER, "--registry", "0.1.4"], () => SHA),
    ).toThrow(/one of --sha/u);
    expect(() => pinning.pinOf(commitPin, ["--registry", "next"], () => SHA)).toThrow(/x\.y\.z/u);
    expect(() => pinning.pinOf(commitPin, ["--sha", "abc"], () => SHA)).toThrow(/full commit/u);
    expect(() => pinning.pinOf(commitPin, ["--sha", OTHER, "--version", "x"], () => SHA)).toThrow(
      /x\.y\.z/u,
    );
  });
});
