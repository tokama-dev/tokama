// The question wizard's data: which questions an item asks, what an answer is, and the state the wizard
// keeps while you answer (the open screen and the answers so far). The questions are the choices a plan
// marked Unsure and the question an agent asks. Everything an agent wrote is text here; the screen draws
// it as text. Pure functions and one hook, no drawing.
import type { ItemRecord, StepRecord } from "@tokama/core";
import { useCallback, useState, useSyncExternalStore } from "react";
import { answersNote, leadingPlan, PLAN_NOTE_LIMIT, planView, type PlanNote } from "../../shared/plan-summary.js";
import { questionKey, waitingPlan } from "./answer-view.js";
import { questionView } from "./question-view.js";

/** The longest answer typed into "Something else": a few of them fit in one note. */
export const ANSWER_LIMIT = 300;

export interface WizardQuestion {
  /** Stable for the question: `choice 2` for the plan's third choice, `ask` for the agent's question. */
  readonly key: string;
  /** Where the choice stands in what the agent wrote: the note is built by it. Absent for the agent's question. */
  readonly choiceId?: number;
  /** "unsure": a choice the agent was not sure about. "asks": a question the agent put to you. */
  readonly source: "unsure" | "asks";
  readonly title: string;
  /** What the agent picked, when it picked. A question with a pick is answered by keeping it. */
  readonly pick?: string;
  /** Why it matters, in the agent's words. */
  readonly why?: string;
  /** The answers the agent suggests, as text; the pick is the first of a choice. */
  readonly options: readonly string[];
}

/** An answer: one of the options by place, or your own words. */
export type Answer = { readonly kind: "option"; readonly index: number } | { readonly kind: "other"; readonly text: string };

/** The questions of the item's waiting decision, in the order they are asked. None when nothing waits. */
export function wizardQuestions(item: Pick<ItemRecord, "state" | "decision" | "steps">, agent: string | undefined): WizardQuestion[] {
  const decision = item.decision;
  if (item.state !== "needs_you" || decision === undefined) return [];
  if (decision.kind === "agent_question") {
    const step: StepRecord | undefined = item.steps[decision.stepIndex];
    const view = decision.asks === undefined ? undefined : questionView(decision, step, agent);
    return view === undefined ? [] : [{ key: "ask", source: "asks", title: view.question, options: view.options }];
  }
  if (decision.kind !== "plan_approval" || decision.proposes === "no_change" || decision.hasDiff === true) return [];
  const plan = leadingPlan(item.steps[decision.stepIndex]?.attempts?.at(-1)?.said);
  if (plan === undefined) return [];
  return planView(plan, undefined)
    .choices.filter((row) => row.choice.unsure === true)
    .map((row) => ({ key: `choice ${row.id}`, choiceId: row.id, source: "unsure" as const, title: row.choice.open ?? row.choice.picked, pick: row.choice.picked, ...(row.choice.means !== undefined && { why: row.choice.means }), options: [row.choice.picked] }));
}

/** The answer a question shows when you have given none: the agent's pick; a question with no pick has none. */
export const defaultAnswer = (question: WizardQuestion): Answer | undefined => (question.pick === undefined ? undefined : { kind: "option", index: 0 });

/** The words of an answer; undefined when there is none or it is empty. */
export function answerText(question: WizardQuestion, answer: Answer | undefined): string | undefined {
  if (answer === undefined) return undefined;
  const text = answer.kind === "option" ? question.options[answer.index] : answer.text.trim();
  return text === undefined || text === "" ? undefined : text;
}

/** An answer that is not the agent's pick: it changes the plan. */
export const isChange = (question: WizardQuestion, answer: Answer | undefined): boolean => question.pick !== undefined && answer?.kind === "other" && answer.text.trim() !== "";

/** How many questions have an answer you gave (or kept). */
export const answeredCount = (questions: readonly WizardQuestion[], answers: ReadonlyMap<string, Answer>): number => questions.filter((question) => answerText(question, answers.get(question.key)) !== undefined).length;

/** The words of the answers that change the plan's choices, by choice: what the note is made of. */
export function changedChoices(questions: readonly WizardQuestion[], answers: ReadonlyMap<string, Answer>): ReadonlyMap<number, string> {
  const changed = new Map<number, string>();
  for (const question of questions) {
    const answer = answers.get(question.key);
    if (question.choiceId !== undefined && isChange(question, answer)) changed.set(question.choiceId, answerText(question, answer)!);
  }
  return changed;
}

/** The first question with no answer; the last screen's place (the count) when all have one. */
export const firstOpen = (questions: readonly WizardQuestion[], answers: ReadonlyMap<string, Answer>): number => {
  const at = questions.findIndex((question) => answerText(question, answers.get(question.key)) === undefined);
  return at < 0 ? questions.length : at;
};

export interface Wizard {
  readonly open: boolean;
  /** The screen: a question's place, or the number of questions for the last screen. */
  readonly at: number;
  /** After "Change" on the last screen: the next screen goes back to it. */
  readonly fromEnd: boolean;
  readonly answers: ReadonlyMap<string, Answer>;
  readonly show: (at: number, fromEnd?: boolean) => void;
  readonly later: () => void;
  readonly setAt: (at: number) => void;
  readonly answer: (key: string, answer: Answer | undefined) => void;
}

// The answers you gave, kept for each decision until it is resolved: closing the full view or leaving the page does not
// lose them, and every Approve of that decision (drawer, Needs you row, bar) sends them. The key is `questionKey(item)`.
const kept = new Map<string, ReadonlyMap<string, Answer>>();
const listeners = new Set<() => void>();
const NONE: ReadonlyMap<string, Answer> = new Map();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};
const changed = () => listeners.forEach((listener) => listener());

/** The answers kept for a decision; re-reads when they change. */
export function useKeptAnswers(storeKey: string | undefined): ReadonlyMap<string, Answer> {
  return useSyncExternalStore(subscribe, () => (storeKey === undefined ? NONE : (kept.get(storeKey) ?? NONE)));
}

/** Forgets the answers of a decision: it was resolved. Without a key it forgets all (for tests). */
export function dropAnswers(storeKey?: string): void {
  if (storeKey === undefined) kept.clear();
  else kept.delete(storeKey);
  changed();
}

/** What Approve of this item's decision sends with the answers you changed: no text when none changed. */
export function pendingAnswers(item: Pick<ItemRecord, "id" | "state" | "decision" | "steps">, answers: ReadonlyMap<string, Answer>): PlanNote {
  const plan = waitingPlan(item);
  if (plan === undefined) return { text: "", changes: 0, tooLong: false };
  return answersNote(plan.choices, changedChoices(wizardQuestions(item, undefined), answers));
}

/** Forgets the answers of every decision that an update of the items shows is gone: resolved, or replaced by another. */
export function pruneAnswers(items: readonly Pick<ItemRecord, "id" | "decision">[]): void {
  const current = new Map(items.map((item) => [item.id as string, questionKey(item)]));
  for (const key of [...kept.keys()]) {
    const now = current.get(key.split(" ")[0]!);
    if (now !== undefined && now !== key) kept.delete(key);
  }
  changed();
}

/** How many characters the answers kept for this decision are over what one note can carry; 0 when they fit. */
export function answersOver(item: Pick<ItemRecord, "id" | "state" | "decision" | "steps">, answers: ReadonlyMap<string, Answer>): number {
  const pending = pendingAnswers(item, answers);
  return pending.tooLong ? pending.text.length - PLAN_NOTE_LIMIT : 0;
}

/** Whether Approve of this decision must wait: the kept answers are too long to send. */
export const approveBlocked = (item: Pick<ItemRecord, "id" | "state" | "decision" | "steps">): boolean => answersOver(item, kept.get(questionKey(item)) ?? NONE) > 0;

/** The note an Approve sends: the one given, or else the kept answers you changed. Never called while `approveBlocked`. */
export function approveNote(item: Pick<ItemRecord, "id" | "state" | "decision" | "steps">, choice: string, note: string | undefined): string | undefined {
  if (choice !== "approve" || note !== undefined) return note;
  const pending = pendingAnswers(item, kept.get(questionKey(item)) ?? NONE);
  return pending.changes > 0 ? pending.text : undefined;
}

/**
 * The wizard's state for one question: it starts closed, and a new question (another decision) starts again.
 * The answers are kept apart (above), so Later, a closed view and another page leave them.
 */
export function useWizard(resetKey: string | undefined): Wizard {
  interface State {
    readonly key: string | undefined;
    readonly open: boolean;
    readonly at: number;
    readonly fromEnd: boolean;
  }
  const fresh = (key: string | undefined): State => ({ key, open: false, at: 0, fromEnd: false });
  const [stored, setState] = useState<State>(() => fresh(resetKey));
  // What was kept for another question is not this one's: it reads as new at once, with no render in between.
  const state = stored.key === resetKey ? stored : fresh(resetKey);
  const update = useCallback((change: (was: State) => Partial<State>) => setState((was) => ({ ...(was.key === resetKey ? was : fresh(resetKey)), ...change(was.key === resetKey ? was : fresh(resetKey)) })), [resetKey]);
  const show = useCallback((at: number, fromEnd = false) => update(() => ({ open: true, at, fromEnd })), [update]);
  const later = useCallback(() => update(() => ({ open: false, fromEnd: false })), [update]);
  const setAt = useCallback((at: number) => update(() => ({ at, fromEnd: false })), [update]);
  const answers = useKeptAnswers(resetKey);
  const answer = useCallback(
    (key: string, given: Answer | undefined) => {
      if (resetKey === undefined) return;
      const next = new Map(kept.get(resetKey) ?? NONE);
      if (given === undefined) next.delete(key);
      else next.set(key, given);
      kept.set(resetKey, next);
      changed();
    },
    [resetKey],
  );
  return { open: state.open, at: state.at, fromEnd: state.fromEnd, answers, show, later, setAt, answer };
}
