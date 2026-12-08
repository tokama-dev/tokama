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
  endAsked: "End without answering",
  replyAsked: (agent: string) => `Your reply to ${agent}`,
  emptyTitle: (agent: string) => `${agent} changed nothing`,
  emptyThen: (step: string) => `${step} runs again with your note.`,
  emptyAttempts: (used: number, max: number | undefined) => `an attempt that changed nothing does not use one up · ${used}${max === undefined ? "" : ` of ${max}`} used`,
  emptyEnd: "End without a change",
  emptyReply: (agent: string) => `Your note to ${agent}`,
  more: (count: number) => `${count} more ${count === 1 ? "question was" : "questions were"} left out`,
} as const;

/** "2 more questions were left out": the line under the questions when the agent wrote more ASK lines than the engine carries. */
export const moreQuestionsLine = (count: number): string => TEXT.more(count);

export interface QuestionView {
  readonly title: string;
  /** The titles of the questions, in order; none for an attempt that changed nothing. */
  readonly questions: readonly string[];
  /** The answers a lone pick or multi question suggests: they fill the reply box. None for several questions and for a text question. */
  readonly options: readonly string[];
  /** The questions the agent wrote past the ones carried, as words; undefined when none. */
  readonly moreQuestions: string | undefined;
  /** "Builder has asked 3 times in this step", from the third question on. */
  readonly count: string | undefined;
  readonly countNote: string | undefined;
  /** What Send does, with the session it goes into. */
  readonly then: string;
  readonly attempts: string;
  readonly send: string;
  /** The label of the reply box, and of the answer that ends the item. */
  readonly replyLabel: string;
  readonly end: string;
}

/** The card's words for an open question, or for an attempt that changed nothing. Undefined when the decision carries neither. */
export function questionView(decision: Partial<Pick<Decision, "asks" | "kind">>, step: Pick<StepRecord, "name" | "runs" | "maxAttempts"> | undefined, agent: string | undefined): QuestionView | undefined {
  const asks = decision.asks;
  const who = agent ?? TEXT.fallbackAgent;
  const stepName = step?.name ?? "The step";
  if (decision.kind === "nothing_changed") {
    return {
      title: TEXT.emptyTitle(who),
      questions: [],
      options: [],
      moreQuestions: undefined,
      count: undefined,
      countNote: undefined,
      then: TEXT.emptyThen(stepName),
      attempts: TEXT.emptyAttempts(step?.runs ?? 0, step?.maxAttempts),
      send: TEXT.send(who),
      replyLabel: TEXT.emptyReply(who),
      end: TEXT.emptyEnd,
    };
  }
  if (asks === undefined) return undefined;
  return {
    replyLabel: TEXT.replyAsked(who),
    end: TEXT.endAsked,
    title: TEXT.title(who),
    questions: asks.questions.map((question) => question.title),
    options: asks.questions.length === 1 && asks.questions[0]!.type !== "text" ? asks.questions[0]!.options : [],
    moreQuestions: asks.moreQuestions > 0 ? TEXT.more(asks.moreQuestions) : undefined,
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
