// What the card of an agent's question says, as plain data: its title, the count line from the
// third question of a step, what happens after Send, and how a suggested answer goes into the
// reply box. The card draws it.
import type { Decision, StepRecord } from "@tokama/core";
import { MAX_NOTE_CHARS } from "./DecisionChoices.js";

/** From this many questions of one step on, the card says how often the agent asked (the engine's count, which a type-only import cannot carry into the renderer). */
const QUESTION_COUNT_SHOWN_FROM = 3;

const TEXT = {
  fallbackAgent: "The agent",
  title: (agent: string) => `${agent} asks before it goes on`,
  count: (agent: string, round: number) => `${agent} has asked ${round} times in this step`,
  countNote: "Tokama counted · questions use up no attempt · answer again, or end the item",
  sameSession: (step: string) => `${step} runs again with your answer, in the same session`,
  newSession: (step: string, agent: string) => `${step} runs again in a new session. ${agent} gets its question and your answer.`,
  attempts: (used: number, max: number | undefined) => `a question does not use one up · ${used}${max === undefined ? "" : ` of ${max}`} used`,
  send: (agent: string) => `Send to ${agent}`,
  more: (count: number) => `${count} more suggested ${count === 1 ? "answer was" : "answers were"} left out`,
} as const;

export interface QuestionView {
  readonly title: string;
  readonly question: string;
  readonly options: readonly string[];
  /** The suggestions the agent wrote past the four the card shows, as words; undefined when none. */
  readonly moreOptions: string | undefined;
  /** "Builder has asked 3 times in this step", from the third question on. */
  readonly count: string | undefined;
  readonly countNote: string | undefined;
  /** What Send does, with the session it goes into. */
  readonly then: string;
  readonly attempts: string;
  readonly send: string;
}

/** The card's words for an open question. Undefined when the decision carries no question. */
export function questionView(decision: Pick<Decision, "asks">, step: Pick<StepRecord, "name" | "runs" | "maxAttempts"> | undefined, agent: string | undefined): QuestionView | undefined {
  const asks = decision.asks;
  if (asks === undefined) return undefined;
  const who = agent ?? TEXT.fallbackAgent;
  const stepName = step?.name ?? "The step";
  return {
    title: TEXT.title(who),
    question: asks.question,
    options: asks.options,
    moreOptions: asks.moreOptions > 0 ? TEXT.more(asks.moreOptions) : undefined,
    count: asks.round >= QUESTION_COUNT_SHOWN_FROM ? TEXT.count(who, asks.round) : undefined,
    countNote: asks.round >= QUESTION_COUNT_SHOWN_FROM ? TEXT.countNote : undefined,
    then: asks.session === "same" ? TEXT.sameSession(stepName) : TEXT.newSession(stepName, who),
    attempts: TEXT.attempts(step?.runs ?? 0, step?.maxAttempts),
    send: TEXT.send(who),
  };
}

/**
 * The reply box after a click on a suggested answer: it replaces a box the engineer has not typed
 * in (empty, or filled by an earlier click), and is added to one they typed in. Never longer than
 * the engine takes.
 */
export function withSuggestion(box: string, typed: boolean, suggestion: string): string {
  const next = typed && box.trim() !== "" ? `${box.trimEnd()} ${suggestion}` : suggestion;
  return next.slice(0, MAX_NOTE_CHARS);
}
