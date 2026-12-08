import type { ItemRecord } from "@tokama/core";
import { describe, expect, it } from "vitest";
import { openQuestions, unsureCount } from "./answer-view.js";

const plan = (unsure: readonly boolean[]) => ({
  choices: unsure.map((flag, index) => ({ open: `Choice ${index + 1}`, picked: "a pick", ...(flag && { unsure: true as const }) })),
  moreChoices: 0,
  reach: [],
  risks: [],
  moreRisks: 0,
});

const waiting = (decision: Record<string, unknown>, said?: unknown, state = "needs_you") =>
  ({
    state,
    decision: { id: "decision_aaaaaaaa-0000-4000-8000-000000000001", stepIndex: 0, question: "?", choices: [], ...decision },
    steps: [{ name: "Plan", attempts: [{ attempt: 1, result: "passed", checks: [], ...(said !== undefined && { said }) }] }],
  }) as unknown as ItemRecord;

const said = (unsure: readonly boolean[]) => ({ source: "headline", headline: "Do it.", points: [], morePoints: 0, bodyBytes: 10, plan: plan(unsure) });

describe("unsureCount", () => {
  it("counts the choices the agent was unsure about", () => {
    expect(unsureCount(plan([true, false, true]))).toBe(2);
    expect(unsureCount(plan([false]))).toBe(0);
  });
});

describe("openQuestions", () => {
  it("counts the Unsure choices of the plan that waits for approval", () => {
    expect(openQuestions(waiting({ kind: "plan_approval" }, said([true, false, true, true])))).toBe(3);
    expect(openQuestions(waiting({ kind: "plan_approval" }, said([false, false])))).toBe(0);
  });

  it("counts the question an agent asks as one", () => {
    expect(openQuestions(waiting({ kind: "agent_question", asks: { questions: [{ title: "Which?", type: "text", options: [], picks: [] }], moreQuestions: 0 } }))).toBe(1);
    expect(openQuestions(waiting({ kind: "agent_question", asks: { questions: [{ title: "A?", type: "text", options: [], picks: [] }, { title: "B?", type: "text", options: [], picks: [] }], moreQuestions: 0 } }))).toBe(2);
    expect(openQuestions(waiting({ kind: "agent_question" }))).toBe(0);
  });

  it("is 0 when nothing waits, for a change approval, for a question that proposes finishing, and for a plan with no lines", () => {
    expect(openQuestions(waiting({ kind: "plan_approval" }, said([true]), "running"))).toBe(0);
    expect(openQuestions(waiting({ kind: "plan_approval", hasDiff: true }, said([true])))).toBe(0);
    expect(openQuestions(waiting({ kind: "plan_approval", proposes: "no_change" }, said([true])))).toBe(0);
    expect(openQuestions(waiting({ kind: "plan_approval" }, { ...said([true]), plan: plan([]) }))).toBe(0);
    expect(openQuestions(waiting({ kind: "plan_approval" }, { ...said([true]), noChange: true }))).toBe(0);
    expect(openQuestions({ state: "needs_you", decision: undefined, steps: [] })).toBe(0);
    expect(openQuestions(waiting({ kind: "findings_ready" }))).toBe(0);
  });

  it("reads the latest attempt only", () => {
    const item = waiting({ kind: "plan_approval" }, said([true, true]));
    const later = { ...item, steps: [{ ...item.steps[0]!, attempts: [...item.steps[0]!.attempts!, { attempt: 2, result: "passed", checks: [], said: said([true]) }] }] } as unknown as ItemRecord;
    expect(openQuestions(later)).toBe(1);
  });
});
