import { ComponentKind, PauseResolution, type PauseAnswerRecord } from "@agboss/core";
import { pauseAnswerRecordOfValue, PauseRespondent, StoreError } from "@agboss/core/stores";
import { describe, expect, it } from "vitest";
import {
  pauseAnswerOfJson,
  pausedRunJsonOf,
  pausedRunOfJson,
} from "../../src/stores/framework-json.js";
import { pausedRun } from "./paused-run.fixture.js";

/**
 * The framework's records as the JSON the stores keep (agbossjs/agboss#906 D4): a resolved pause's
 * log entry read back whole or refused by name, and the numbers JSON has no spelling for.
 */
const ASKED = "2026-01-05T09:00:00.000Z";

const answer: PauseAnswerRecord = pauseAnswerRecordOfValue({
  pauseId: undefined,
  executionId: "run-1",
  step: {
    component: {
      name: "clerk-agent",
      kind: ComponentKind.Agent,
      promptHash: undefined,
      schemaHash: undefined,
    },
    nodeId: "clerk-agent",
    visitNumber: 1,
    idempotencyKey: "run-1:clerk:1",
    callId: "call-1",
    itemIndex: undefined,
    copyNumber: 1,
    toolLoopIteration: 2,
    validationAttempts: 0,
  },
  target: "refund-tool-approval",
  channel: "refund-approval-channel",
  respondent: PauseRespondent.Delegate,
  actor: { id: "manager-17" },
  resolution: PauseResolution.Replied,
  askedAt: ASKED,
  resolvedAt: "2026-01-05T10:00:00.000Z",
  decision: { approved: true },
  input: { text: "10 USD" },
  trail: [
    {
      action: "opened",
      at: ASKED,
      target: "refund-tool-approval",
      channel: "refund-approval-channel",
    },
  ],
});

const failureOf = (work: () => unknown): Error => {
  try {
    work();
  } catch (error) {
    if (error instanceof Error) return error;
  }
  throw new Error("the text was read");
};

describe("a pause's log entry as JSON", () => {
  it("is read back whole: what the core's reader makes of the text a store wrote", () => {
    expect(pauseAnswerOfJson(JSON.stringify(answer))).toEqual(answer);
  });

  it("is refused by name when the text is not JSON, and never quoted", () => {
    const error = failureOf(() => pauseAnswerOfJson("secret-token {"));

    expect(error).toBeInstanceOf(StoreError);
    expect(error.message).toContain("pause answer");
    expect(error.message).not.toContain("secret-token");
  });

  it("is refused when the JSON is no entry", () => {
    expect(failureOf(() => pauseAnswerOfJson("{}"))).toBeInstanceOf(StoreError);
  });
});

describe("the numbers a paused run's JSON cannot spell", () => {
  /** The run with `value` as the value of its first scope slot (where any JSON value may be). */
  const runWith = (value: unknown): Record<string, unknown> => {
    const data = Object(pausedRun.data);
    const slot = Object(Object(data.scope).v1);
    return { ...pausedRun, data: { ...data, scope: { v1: { ...slot, value } } } };
  };
  const scopeValueOf = (run: unknown): unknown =>
    Object(Object(Object(Object(run).data).scope).v1).value;

  it.each([
    ["Infinity", Number.POSITIVE_INFINITY],
    ["-Infinity", Number.NEGATIVE_INFINITY],
    ["NaN", Number.NaN],
  ])("%s is written tagged by its name and read back as itself", (name, value) => {
    const text = pausedRunJsonOf(runWith(value) as never);

    expect(scopeValueOf(JSON.parse(text))).toEqual({ $number: name });
    expect(scopeValueOf(pausedRunOfJson(text))).toEqual(value);
  });

  it("an infinite budget survives the same way, a finite number and another object are left as they are", () => {
    const text = pausedRunJsonOf({
      ...runWith({ $number: "other", n: 1.5 }),
      budgetUsd: Infinity,
    } as never);

    const run = pausedRunOfJson(text);

    expect(run.budgetUsd).toBe(Number.POSITIVE_INFINITY);
    expect(scopeValueOf(run)).toEqual({ $number: "other", n: 1.5 });
  });
});
